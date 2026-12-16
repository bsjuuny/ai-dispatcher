/**
 * Offline walkthrough of the Harness workflow with scripted agents.
 *
 *   pnpm demo
 *
 * Real: routing rules, git worktrees, the quality gate (runs an actual Node check),
 * the review/final-gate logic and the commit. Fake: the architect, implementer and
 * reviewers, including a loopback privacy fixture for the temporary repo only.
 * No AI CLI, API key, Herdr, GitHub or external network access is used.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentRuntime, HarnessAgentRequest } from '../src/harness/agent-runtime.js';
import { ArtifactStore } from '../src/harness/artifact-store.js';
import { BudgetManager } from '../src/harness/budget-manager.js';
import { parseHarnessConfig } from '../src/harness/config.js';
import { JevFinalGate } from '../src/harness/final-gate.js';
import { HarnessGitManager } from '../src/harness/git-manager.js';
import { GitHubManager } from '../src/harness/github-manager.js';
import type { JevDecisionClient } from '../src/harness/jev-client.js';
import { JevRouter } from '../src/harness/jev-router.js';
import { DeterministicQualityGate } from '../src/harness/quality-gate.js';
import { ResumeEnvelopeStore } from '../src/harness/resume-envelope.js';
import { HarnessTaskLog } from '../src/harness/task-log.js';
import { HarnessTaskManager } from '../src/harness/task-manager.js';
import { TelemetryManager } from '../src/harness/telemetry.js';
import { HarnessWorkflow } from '../src/harness/workflow.js';
import { WorkflowLeaseManager } from '../src/harness/workflow-lease.js';
import { openDatabase } from '../src/history/db.js';
import { HistoryRepository } from '../src/history/repository.js';
import { runProcess } from '../src/process/process-runner.js';

const REQUIREMENT = 'Add a discount helper used by the dashboard';

const WRONG = 'export const applyDiscount = (price, percent) => price - percent;\n';
const UNBOUNDED = 'export const applyDiscount = (price, percent) => price * (1 - percent / 100);\n';
const BOUNDED = 'export const applyDiscount = (price, percent) => price * (1 - Math.min(Math.max(percent, 0), 100) / 100);\n';

// Exercise the real client without consulting the operator's model. Only the demo's
// fixed source files and synthetic identity can be reviewed by this fixture.
async function demoReviewer(repo: string) {
  const id = 'demo-' + randomUUID();
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ data: [{ id }] }));
      return;
    }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 16_384) throw new Error();
      }
      const input = JSON.parse(body);
      const { records, stage } = JSON.parse(input.messages[1].content);
      if (request.url !== '/v1/chat/completions' || input.model !== id ||
          !['staged', 'commit'].includes(stage) ||
          !records.some((item: { text: string }) => item.text === 'Mock Demo <demo@example.invalid>') ||
          !records.every(({ label, text }: { label: string; text: string }) =>
            ['AUTHOR', 'COMMITTER', 'branch', 'message'].includes(label) ||
            text === 'discount.mjs' || text.trimEnd() === BOUNDED.trimEnd() || text.trimEnd() === UNBOUNDED.trimEnd())) throw new Error();
      const content = JSON.stringify({ verdict: 'PASS', findings: [] });
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Demo reviewer could not start');
    writeFileSync(join(repo, '.git', 'dispatcher-privacy.json'), JSON.stringify({ reviewModel: id, reviewPort: address.port }));
    return server;
  } catch (cause) {
    server.close();
    throw cause;
  }
}

const CHECK = `import { applyDiscount } from './discount.mjs';
const actual = applyDiscount(200, 10);
if (actual !== 180) { console.error('expected 180, got ' + actual); process.exit(1); }
`;

export interface DemoRun {
  phase: string;
  status: string;
  errorCode?: string;
  /** Files committed on the task branch on top of the base branch. */
  committed: string[];
  reviewPrompts: string[];
}

export interface DemoResult {
  blocked: DemoRun;
  reviewed: DemoRun;
}

export async function runMockDemo(log: (line: string) => void): Promise<DemoResult> {
  log('=== Scenario 1: the implementer never passes the quality gate ===');
  const blocked = await scenario(log, 'never-fixes');
  log('');
  log('=== Scenario 2: quality failure, repair, review rejection, retry, approval ===');
  const reviewed = await scenario(log, 'converges');
  return { blocked, reviewed };
}

async function scenario(log: (line: string) => void, behaviour: 'never-fixes' | 'converges'): Promise<DemoRun> {
  const root = mkdtempSync(join(tmpdir(), 'harness-demo-'));
  const repo = join(root, 'repo');
  const worktrees = join(root, 'worktrees');
  mkdirSync(repo);
  mkdirSync(worktrees);
  const state = new HistoryRepository(openDatabase(':memory:'));
  let reviewer: Awaited<ReturnType<typeof demoReviewer>> | undefined;
  try {
    await git(repo, 'init', '-b', 'main');
    await git(repo, 'config', 'user.email', 'demo@example.invalid');
    await git(repo, 'config', 'user.name', 'Mock Demo');
    writeFileSync(join(repo, 'check.mjs'), CHECK);
    await git(repo, 'add', 'check.mjs');
    await git(repo, 'commit', '-m', 'add acceptance check');
    reviewer = await demoReviewer(repo);

    const config = parseHarnessConfig({
      git: { base_branch: 'main', worktree_directory: worktrees },
      pull_request: { auto_create: false },
      quality: { test: [process.execPath, 'check.mjs'] },
    });
    const reviewPrompts: string[] = [];
    const offline: JevDecisionClient = {
      isConfigured: () => false,
      decide: async () => { throw new Error('The demo is offline.'); },
    };
    const gate = new DeterministicQualityGate();
    const quality = Object.assign(new DeterministicQualityGate(), {
      run: async (input: Parameters<DeterministicQualityGate['run']>[0]) => {
        const result = await gate.run(input);
        log(`  [quality gate] ${result.passed ? 'PASS' : `FAIL (${result.failedStages.join(', ')})`}`);
        return result;
      },
    });
    const workflow = new HarnessWorkflow({
      projectRoot: repo,
      config,
      tasks: new HarnessTaskManager(state, config.budget.task.max_retries),
      telemetry: new TelemetryManager(state),
      jev: new JevRouter(offline, new BudgetManager(config.budget)),
      finalGate: new JevFinalGate(offline),
      runtime: scriptedAgents(log, behaviour, reviewPrompts),
      quality,
      artifacts: new ArtifactStore(repo),
      git: new HarnessGitManager(repo, worktrees),
      githubFactory: (path) => new GitHubManager(path),
      log: new HarnessTaskLog(repo),
      resumeEnvelopes: new ResumeEnvelopeStore(repo),
      workflowLeases: new WorkflowLeaseManager(repo),
    });

    log(`Requirement: ${REQUIREMENT}`);
    const task = await workflow.start(REQUIREMENT);
    const route = task.metadata['route'] as { complexity: string; risk: string; source: string; needReviewer: boolean };
    log(`  [routing] complexity=${route.complexity} risk=${route.risk} reviewer=${route.needReviewer} (${route.source})`);
    const committed = (await git(repo, 'diff', '--name-only', `main...ai/${task.id}/integration`)).split(/\r?\n/).filter(Boolean);
    log(`  [result] status=${task.status} phase=${task.phase}${task.errorCode ? ` error=${task.errorCode}` : ''}`);
    log(`  [result] committed on the task branch: ${committed.join(', ') || 'nothing'} (main is untouched)`);
    return { phase: task.phase, status: task.status, errorCode: task.errorCode, committed, reviewPrompts };
  } finally {
    reviewer?.close();
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function scriptedAgents(log: (line: string) => void, behaviour: 'never-fixes' | 'converges', reviewPrompts: string[]): AgentRuntime {
  return {
    run: async (request: HarnessAgentRequest) => {
      const [action, output] = respond(request);
      log(`  [fake ${request.kind}] ${action}`);
      return { name: request.name, state: 'done', output, workspaceId: 'demo', paneId: 'demo' };
    },
  };

  function respond(request: HarnessAgentRequest): [string, string] {
    const write = (content: string) => writeFileSync(join(request.workingDirectory, 'discount.mjs'), content);
    if (request.prompt.startsWith('You are the Claude Architect')) {
      return ['architect: one task, owns discount.mjs', JSON.stringify({
        summary: 'Add a discount helper.',
        tasks: [{ id: 'T1', title: 'Discount helper', description: 'Add applyDiscount(price, percent).', files: ['discount.mjs'] }],
      })];
    }
    if (request.prompt.startsWith('You are the independent Claude Reviewer')) {
      reviewPrompts.push(request.prompt);
      return request.prompt.includes('Math.min')
        ? ['reviewer: APPROVE', '{"verdict":"APPROVE","issues":[]}']
        : ['reviewer: REVISE (a percent above 100 yields a negative price)',
            '{"verdict":"REVISE","issues":[{"severity":"medium","category":"correctness","message":"Clamp percent to 0..100."}]}'];
    }
    if (behaviour === 'converges' && request.prompt.startsWith('Retry implementation')) {
      write(BOUNDED);
      return ['implementer: clamps the percentage', 'done'];
    }
    if (behaviour === 'converges' && request.prompt.startsWith('Repair DAG task')) {
      write(UNBOUNDED);
      return ['implementer: fixes the arithmetic', 'done'];
    }
    write(WRONG);
    return ['implementer: writes subtraction instead of a percentage', 'done'];
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess({ file: 'git', args, cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runMockDemo((line) => console.log(line));
}
