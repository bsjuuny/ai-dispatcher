import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, HarnessAgentRequest, HarnessAgentResult } from '../../src/harness/agent-runtime.js';
import { ArtifactStore } from '../../src/harness/artifact-store.js';
import { BudgetManager } from '../../src/harness/budget-manager.js';
import { parseHarnessConfig } from '../../src/harness/config.js';
import { JevFinalGate } from '../../src/harness/final-gate.js';
import { HarnessGitManager } from '../../src/harness/git-manager.js';
import { GitHubManager } from '../../src/harness/github-manager.js';
import type { JevDecisionClient } from '../../src/harness/jev-client.js';
import { JevRouter } from '../../src/harness/jev-router.js';
import { DeterministicQualityGate } from '../../src/harness/quality-gate.js';
import { HarnessTaskManager } from '../../src/harness/task-manager.js';
import { TelemetryManager } from '../../src/harness/telemetry.js';
import { HarnessWorkflow } from '../../src/harness/workflow.js';
import { HarnessTaskLog } from '../../src/harness/task-log.js';
import { ResumeEnvelopeStore } from '../../src/harness/resume-envelope.js';
import { WorkflowLeaseManager } from '../../src/harness/workflow-lease.js';
import { openDatabase } from '../../src/history/db.js';
import { HistoryRepository } from '../../src/history/repository.js';
import type { ProcessOutcome } from '../../src/process/process-runner.js';
import { mockPrivacyReviewer } from './privacy-fixture.js';

mockPrivacyReviewer();

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class EditingRuntime implements AgentRuntime {
  async run(request: HarnessAgentRequest): Promise<HarnessAgentResult> {
    if (request.kind === 'codex') {
      writeFileSync(join(request.workingDirectory, 'feature.txt'), request.prompt.startsWith('Repair DAG task') ? 'implemented\n' : 'broken\n');
    }
    return { name: request.name, state: 'done', output: 'ok', workspaceId: 'workspace', paneId: 'pane' };
  }
}

const unavailableJev: JevDecisionClient = {
  isConfigured: () => false,
  decide: async () => { throw new Error('not configured'); },
};

describe('HarnessWorkflow', () => {
  it('resumes from persisted DAG success without repeating routing, architecture, or Codex work', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-resume-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const worktrees = join(root, 'worktrees');
    mkdirSync(repo);
    mkdirSync(worktrees);
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'harness@example.invalid']);
    git(repo, ['config', 'user.name', 'Harness Test']);
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git(repo, ['add', 'base.txt']);
    git(repo, ['commit', '-m', 'initial']);
    const config = parseHarnessConfig({
      git: { base_branch: 'master', worktree_directory: worktrees },
      pull_request: { auto_create: false, auto_merge: false },
      quality: { test: [process.execPath, '-e', 'process.exit(0)'] },
    });
    const state = new HistoryRepository(openDatabase(':memory:'));
    const tasks = new HarnessTaskManager(state, 2);
    const telemetry = new TelemetryManager(state);
    const gitManager = new HarnessGitManager(repo, worktrees);
    const runtime = { run: vi.fn() } as unknown as AgentRuntime;
    const workflow = new HarnessWorkflow({
      projectRoot: repo,
      config,
      tasks,
      telemetry,
      jev: new JevRouter(unavailableJev, new BudgetManager(config.budget)),
      finalGate: new JevFinalGate(unavailableJev),
      runtime,
      quality: new DeterministicQualityGate(),
      artifacts: new ArtifactStore(repo),
      git: gitManager,
      githubFactory: (path) => new GitHubManager(path),
      log: new HarnessTaskLog(repo),
      resumeEnvelopes: new ResumeEnvelopeStore(repo),
      workflowLeases: new WorkflowLeaseManager(repo),
    });
    const task = workflow.create('Resume important task');
    const integration = await gitManager.createTaskWorktree(task.id, 'master');
    const subtask = await gitManager.createSubtaskWorktree(integration, 'T1');
    writeFileSync(join(subtask.path, 'feature.txt'), 'done\n');
    await gitManager.commitSubtask(subtask, 'feat: completed before crash');
    await gitManager.mergeSubtask(integration, subtask);
    const route = { complexity: 'complex', risk: 'medium', source: 'deterministic-fallback', needArchitect: true, needReviewer: false, needSpecialist: false, codexWorkers: 1, parallel: false } as const;
    const plan = { summary: 'Persisted plan', risks: [], testStrategy: [], tasks: [{ id: 'T1', title: 'Feature', description: 'Already completed', dependencies: [], worker: 'codex', files: ['feature.txt'], risk: 'medium' }] } as const;
    tasks.recordRoute(task.id, route);
    tasks.recordMetadata(task.id, { integration, worktrees: [subtask], plan, dag: [{ ...plan.tasks[0], state: 'SUCCESS', workerName: 'codex-1' }] });
    tasks.fail(task.id, 'PROCESS_EXIT_ERROR');

    const resumed = await workflow.resume(task.id);
    expect(resumed).toMatchObject({ status: 'WAITING', phase: 'WAITING_HUMAN' });
    expect(runtime.run).not.toHaveBeenCalled();
    expect(telemetry.summary(task.id)).toMatchObject({ jevCalls: 1, codexCalls: 0, claudeCalls: 0 });
    state.close();
  });

  it('runs a trivial task through isolated implementation, quality, final gate, and commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-workflow-'));
    roots.push(root);
    const repo = join(root, 'repo');
    const worktrees = join(root, 'worktrees');
    mkdirSync(repo);
    mkdirSync(worktrees);
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'harness@example.invalid']);
    git(repo, ['config', 'user.name', 'Harness Test']);
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git(repo, ['add', 'base.txt']);
    git(repo, ['commit', '-m', 'initial']);

    const config = parseHarnessConfig({
      git: { base_branch: 'master', worktree_directory: worktrees },
      pull_request: { auto_create: false, auto_merge: false },
      quality: { test: [process.execPath, '-e', "const fs=require('node:fs');process.exit(fs.readFileSync('feature.txt','utf8').includes('implemented')?0:1)"] },
    });
    const state = new HistoryRepository(openDatabase(':memory:'));
    const tasks = new HarnessTaskManager(state, config.budget.task.max_retries);
    const telemetry = new TelemetryManager(state);
    const router = new JevRouter(unavailableJev, new BudgetManager(config.budget));
    let deliveryMode: 'native' | 'ci' | 'merged' = 'native';
    const checkExecutor = vi.fn().mockImplementation(async (plan): Promise<ProcessOutcome> => ({
      exitCode: 0,
      stdout: deliveryMode === 'merged' && plan.args.includes('view')
        ? JSON.stringify({ number: 7, url: 'https://github.test/pr/7', state: 'MERGED', headRefName: `ai/${result.id}/integration`, baseRefName: 'master', headRefOid: 'abc123' })
        : JSON.stringify([{ name: 'build', state: 'SUCCESS', bucket: 'pass' }]),
      stderr: '', timedOut: false, durationMs: 1,
    }));
    const workflow = new HarnessWorkflow({
      projectRoot: repo,
      config,
      tasks,
      telemetry,
      jev: router,
      finalGate: new JevFinalGate(unavailableJev),
      runtime: new EditingRuntime(),
      quality: new DeterministicQualityGate(),
      artifacts: new ArtifactStore(repo),
      git: new HarnessGitManager(repo, worktrees),
      githubFactory: (path) => new GitHubManager(path, deliveryMode === 'native' ? undefined : checkExecutor),
      log: new HarnessTaskLog(repo),
      resumeEnvelopes: new ResumeEnvelopeStore(repo),
      workflowLeases: new WorkflowLeaseManager(repo),
    });

    const result = await workflow.start('Fix typo');
    expect(result.status).toBe('WAITING');
    expect(result.phase).toBe('WAITING_HUMAN');
    expect(result.metadata['maxParallelObserved']).toBe(1);
    expect(result.metadata['quality']).toMatchObject({ passed: true });
    expect(git(join(worktrees, result.id, 'integration'), ['branch', '--show-current'])).toBe(`ai/${result.id}/integration`);
    expect(git(join(worktrees, result.id, 'integration'), ['show', 'HEAD:feature.txt'])).toBe('implemented');
    expect(result.metadata['subtaskRetryCount']).toBe(1);
    // A trivial task has no reviewer; that must be recorded as skipped, not approved.
    expect(result.metadata['review']).toMatchObject({ verdict: 'SKIPPED', reason: expect.stringContaining('trivial') });
    expect(result.metadata['finalGate']).toMatchObject({ decision: 'PASS', reason: expect.stringContaining('skipped') });
    expect(telemetry.summary(result.id)).toMatchObject({ codexCalls: 2, jevCalls: 2 });
    expect(readFileSync(join(repo, '.ai-harness', 'artifacts', result.id, 'plan.json'), 'utf8')).not.toContain('Fix typo');
    expect(JSON.stringify(result.metadata)).not.toContain('Fix typo');
    expect(git(join(worktrees, result.id, 'integration'), ['log', '--format=%B'])).not.toContain('Fix typo');

    const origin = join(root, 'empty.git');
    git(repo, ['init', '--bare', origin]);
    git(repo, ['remote', 'add', 'origin', origin]);
    writeFileSync(join(repo, '.git', 'dispatcher-privacy.json'), JSON.stringify({ blockedTerms: ['implemented'] }));
    tasks.fail(result.id, 'GIT_COMMAND_FAILED');
    expect(await workflow.resume(result.id)).toMatchObject({ status: 'BLOCKED', phase: 'PUSH', errorCode: 'PRIVACY_BLOCKED' });
    expect(git(repo, ['--git-dir=' + origin, 'for-each-ref'])).toBe('');

    deliveryMode = 'ci';
    tasks.recordMetadata(result.id, {
      delivery: { branch: `ai/${result.id}/integration`, integrationPath: join(worktrees, result.id, 'integration'), revision: 'abc123', baseBranch: 'master', state: 'PR_CREATED' },
      pullRequest: { number: 7, url: 'https://github.test/pr/7', state: 'OPEN' },
    });
    tasks.fail(result.id, 'CI_CHECK_PENDING');
    const resumed = await workflow.resume(result.id);
    expect(resumed.phase).toBe('WAITING_HUMAN');
    expect(resumed.metadata['ci']).toEqual([{ name: 'build', state: 'SUCCESS', bucket: 'pass' }]);
    expect(checkExecutor).toHaveBeenCalledOnce();

    tasks.recordMetadata(result.id, { mergeIntent: { revision: 'abc123', requestedAt: new Date().toISOString() } });
    deliveryMode = 'merged';
    const recovered = await workflow.resume(result.id);
    expect(recovered).toMatchObject({ phase: 'DONE', status: 'COMPLETED' });
    expect(recovered.metadata['delivery']).toMatchObject({ state: 'MERGED', revision: 'abc123' });
    state.close();
  });

  it('shows the reviewer the retry edit that is about to be committed', async () => {
    const reviewPrompts: string[] = [];
    const { workflow, repo, worktrees, state } = reviewedWorkflow({
      run: async (request) => {
        if (request.kind === 'codex') {
          const retry = request.prompt.startsWith('Retry implementation');
          writeFileSync(join(request.workingDirectory, retry ? 'late.txt' : 'feature.txt'), retry ? 'added by retry\n' : 'first pass\n');
          return agentResult(request, 'ok');
        }
        reviewPrompts.push(request.prompt);
        return agentResult(request, reviewPrompts.length === 1
          ? '{"verdict":"REVISE","issues":[{"severity":"medium","category":"correctness","message":"add the missing file"}]}'
          : '{"verdict":"APPROVE","issues":[]}');
      },
    });

    const result = await workflow.start('Add a feature');
    expect(result.phase).toBe('WAITING_HUMAN');
    expect(reviewPrompts).toHaveLength(2);
    expect(reviewPrompts[1]).toContain('+added by retry');
    expect(result.metadata['changedFiles']).toEqual(['feature.txt', 'late.txt']);
    expect(git(join(worktrees, result.id, 'integration'), ['show', 'HEAD:late.txt'])).toBe('added by retry');
    expect(git(repo, ['status', '--porcelain', '--', 'late.txt'])).toBe('');
    state.close();
  });

  it('refuses to commit content that changed after the review', async () => {
    const { workflow, worktrees, state } = reviewedWorkflow({
      run: async (request) => {
        if (request.kind === 'codex') writeFileSync(join(request.workingDirectory, 'feature.txt'), 'reviewed\n');
        else writeFileSync(join(request.workingDirectory, 'unreviewed.txt'), 'written during review\n');
        return agentResult(request, '{"verdict":"APPROVE","issues":[]}');
      },
    });

    const result = await workflow.start('Add a feature');
    expect(result).toMatchObject({ status: 'FAILED', errorCode: 'SAFETY_POLICY_VIOLATION' });
    expect(git(join(worktrees, result.id, 'integration'), ['ls-tree', '--name-only', 'HEAD'])).not.toContain('unreviewed.txt');
    state.close();
  });
});

describe('HarnessWorkflow protected paths', () => {
  it('fails a task whose change touches a default protected path, without delivering it', async () => {
    const { workflow, worktrees, state } = reviewedWorkflow({
      run: async (request) => {
        if (request.kind === 'codex') {
          mkdirSync(join(request.workingDirectory, '.github'), { recursive: true });
          writeFileSync(join(request.workingDirectory, '.github', 'ci.yml'), 'on: push\n');
        }
        return agentResult(request, '{"verdict":"APPROVE","issues":[]}');
      },
    });

    const result = await workflow.start('Add a workflow');
    expect(result).toMatchObject({ status: 'FAILED', errorCode: 'SAFETY_POLICY_VIOLATION' });
    expect(result.metadata['failureDetail']).toContain('.github/ci.yml');
    expect(result.metadata['delivery']).toBeUndefined();
    expect(git(join(worktrees, result.id, 'integration'), ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('base.txt');
    state.close();
  });
});

describe('HarnessWorkflow large diffs', () => {
  it('blocks as incomplete, committing nothing, when the diff exceeds the remaining reviewer calls', async () => {
    let reviews = 0;
    const { workflow, worktrees, state } = reviewedWorkflow({
      run: async (request) => {
        if (request.kind === 'codex') writeFileSync(join(request.workingDirectory, 'big.txt'), 'a line of generated content\n'.repeat(4_000));
        else reviews += 1;
        return agentResult(request, '{"verdict":"APPROVE","issues":[]}');
      },
    });

    const result = await workflow.start('Add a feature');
    expect(result).toMatchObject({ status: 'BUDGET_BLOCKED', errorCode: 'REVIEW_INCOMPLETE' });
    expect(result.metadata['review']).toMatchObject({ verdict: 'INCOMPLETE' });
    expect(result.metadata['failureDetail']).toContain('budget.claude.max_calls');
    expect(result.metadata['delivery']).toBeUndefined();
    expect(reviews).toBe(0);
    // The subtask merge holds the file; no delivery commit was added on top of it.
    expect(git(join(worktrees, result.id, 'integration'), ['log', '-1', '--format=%P']).split(' ')).toHaveLength(2);
    state.close();
  });
});

function agentResult(request: HarnessAgentRequest, output: string): HarnessAgentResult {
  return { name: request.name, state: 'done', output, workspaceId: 'workspace', paneId: 'pane' };
}

function reviewedWorkflow(runtime: AgentRuntime, routeOverrides: { needReviewer?: boolean } = {}, review?: { force_on_sensitive_change: 'off' | 'warn' | 'enforce' }) {
  const root = mkdtempSync(join(tmpdir(), 'harness-review-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const worktrees = join(root, 'worktrees');
  mkdirSync(repo);
  mkdirSync(worktrees);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'harness@example.invalid']);
  git(repo, ['config', 'user.name', 'Harness Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', 'base.txt']);
  git(repo, ['commit', '-m', 'initial']);
  const config = parseHarnessConfig({
    git: { base_branch: 'master', worktree_directory: worktrees },
    pull_request: { auto_create: false, auto_merge: false },
    quality: { test: [process.execPath, '-e', 'process.exit(0)'] },
    ...(review ? { review } : {}),
  });
  const state = new HistoryRepository(openDatabase(':memory:'));
  const route = { complexity: 'normal', risk: 'medium', source: 'deterministic-fallback', needArchitect: false, needReviewer: true, needSpecialist: false, codexWorkers: 1, parallel: false, ...routeOverrides } as const;
  const workflow = new HarnessWorkflow({
    projectRoot: repo,
    config,
    tasks: new HarnessTaskManager(state, config.budget.task.max_retries),
    telemetry: new TelemetryManager(state),
    jev: { route: async () => route } as unknown as JevRouter,
    finalGate: new JevFinalGate(unavailableJev),
    runtime,
    quality: new DeterministicQualityGate(),
    artifacts: new ArtifactStore(repo),
    git: new HarnessGitManager(repo, worktrees),
    githubFactory: (path) => new GitHubManager(path),
    log: new HarnessTaskLog(repo),
    resumeEnvelopes: new ResumeEnvelopeStore(repo),
    workflowLeases: new WorkflowLeaseManager(repo),
  });
  return { workflow, repo, worktrees, state };
}

describe('HarnessWorkflow sensitive change without a routed reviewer', () => {
  // The default must call the reviewer exactly as often as before the setting existed: not at all here.
  it.each([
    ['default', undefined, 0, true],
    ['warn', 'warn', 0, true],
    ['enforce', 'enforce', 1, false],
    ['off', 'off', 0, false],
  ] as const)('%s', async (_label, mode, expectedReviews, warns) => {
    let reviews = 0;
    const { workflow, repo, state } = reviewedWorkflow({
      run: async (request) => {
        if (request.kind === 'codex') writeFileSync(join(request.workingDirectory, 'permissions.txt'), 'everyone\n');
        else reviews += 1;
        return { name: request.name, state: 'done', output: '{"verdict":"APPROVE","issues":[]}', workspaceId: 'w', paneId: 'p' };
      },
    }, { needReviewer: false }, mode && { force_on_sensitive_change: mode });
    const result = await workflow.start('Tidy the list');
    expect(result.phase).toBe('WAITING_HUMAN');
    expect(reviews).toBe(expectedReviews);
    const log = new HarnessTaskLog(repo).read(result.id);
    expect(log.includes('review.missing-for-sensitive-change')).toBe(warns);
    if (warns) {
      expect(result.metadata['reviewWarning']).toContain('permissions.txt');
      expect(result.metadata['review']).toMatchObject({ verdict: 'SKIPPED', warning: expect.stringContaining('WITHOUT REVIEW') });
    } else {
      expect(result.metadata['reviewWarning']).toBeNull();
    }
    state.close();
  });
});

describe('HarnessWorkflow retry while the same request is running', () => {
  it('refuses and leaves the task as it was', async () => {
    const { workflow, repo, state } = reviewedWorkflow({ run: async () => { throw new Error('not expected'); } });
    const tasks = new HarnessTaskManager(state, 2);
    // Created outside the workflow, so only the other run holds the request lease.
    const task = tasks.create('Tidy the list', repo);
    tasks.fail(task.id, 'QUALITY_FAILED');
    new WorkflowLeaseManager(repo).acquireRequest(task.requestHash!);
    await expect(workflow.retry(task.id)).rejects.toMatchObject({ code: 'DUPLICATE_TASK' });
    expect(tasks.get(task.id)).toMatchObject({ status: 'FAILED', retry: 0 });
    state.close();
  });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
