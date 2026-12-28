import { resolve } from 'node:path';
import { defaultHarnessStateDbPath, openDatabase } from '../history/db.js';
import { HistoryRepository } from '../history/repository.js';
import { loadHarnessConfig } from './config.js';
import { loadUserTrust } from '../config/user-trust.js';
import { isApproved, requireApproval, requireRunApproval } from '../safety/command-approval.js';
import { pruneProject } from '../history/retention.js';
import { DEFAULT_HERDR_EXECUTABLE, HARNESS_APPROVAL_SCOPE, harnessApprovalItems, resolveJevAccess } from './trust.js';
import { HarnessTaskManager } from './task-manager.js';
import { HttpJevDecisionClient } from './jev-client.js';
import { JevRouter } from './jev-router.js';
import { BudgetManager } from './budget-manager.js';
import { TelemetryManager } from './telemetry.js';
import { HerdrAdapter } from './herdr-adapter.js';
import { HerdrAgentRuntime } from './agent-runtime.js';
import { ArtifactStore } from './artifact-store.js';
import { HarnessGitManager, projectWorktreeRoot } from './git-manager.js';
import { DeterministicQualityGate } from './quality-gate.js';
import { JevFinalGate } from './final-gate.js';
import { GitHubManager } from './github-manager.js';
import { HarnessWorkflow } from './workflow.js';
import { HarnessTaskLog } from './task-log.js';
import { ResumeEnvelopeStore } from './resume-envelope.js';
import { WorkflowLeaseManager } from './workflow-lease.js';

export function createHarnessContext(projectRoot: string): {
  projectRoot: string;
  state: HistoryRepository;
  tasks: HarnessTaskManager;
  config: ReturnType<typeof loadHarnessConfig>;
  jev: JevRouter;
  telemetry: TelemetryManager;
  workflow: HarnessWorkflow;
} {
  const root = resolve(projectRoot);
  const config = loadHarnessConfig(root);
  const state = new HistoryRepository(openDatabase(defaultHarnessStateDbPath(root)));
  const tasks = new HarnessTaskManager(state, config.budget.task.max_retries);
  const trust = loadUserTrust();
  if (trust.retentionDays !== undefined) pruneProject(root, trust.retentionDays, true);
  const access = resolveJevAccess(config.jev, trust);
  if (access.rejected) process.stderr.write(`Warning: ${access.rejected}\n`);
  const jevClient = new HttpJevDecisionClient({
    endpoint: access.endpoint,
    allowedOrigins: access.allowedOrigins,
    apiKey: access.apiKey,
    model: config.jev.model,
    timeoutMs: config.jev.timeout_ms,
  });
  const jev = new JevRouter(jevClient, new BudgetManager(config.budget));
  const telemetry = new TelemetryManager(state);
  const approvalItems = (directory: string) => harnessApprovalItems(config, directory);
  const approveHint = `harness approve --project "${root}"`;
  const requireCommandApproval = () =>
    requireApproval(root, HARNESS_APPROVAL_SCOPE, approvalItems(root), approveHint);
  // A repository-chosen executable is not started before it is approved.
  const executable = isApproved(root, HARNESS_APPROVAL_SCOPE, approvalItems(root))
    ? config.herdr.executable
    : DEFAULT_HERDR_EXECUTABLE;
  const herdr = new HerdrAdapter({
    executable,
    session: config.herdr.session,
    commandTimeoutMs: config.herdr.command_timeout_ms,
    agentStartupTimeoutMs: config.herdr.agent_startup_timeout_ms,
  });
  const runtime = new HerdrAgentRuntime(herdr);
  const workflow = new HarnessWorkflow({
    requireCommandApproval,
    stopAgent: (workingDirectory, name) => runtime.stop(workingDirectory, name),
    projectRoot: root,
    config,
    tasks,
    telemetry,
    jev,
    finalGate: new JevFinalGate(jevClient),
    runtime,
    quality: new DeterministicQualityGate(undefined, (cwd) =>
      requireRunApproval(root, HARNESS_APPROVAL_SCOPE, approvalItems, cwd, approveHint)),
    artifacts: new ArtifactStore(root),
    git: new HarnessGitManager(root, projectWorktreeRoot(root, config.git.worktree_directory)),
    githubFactory: (integrationPath) => new GitHubManager(integrationPath),
    log: new HarnessTaskLog(root),
    resumeEnvelopes: new ResumeEnvelopeStore(root),
    workflowLeases: new WorkflowLeaseManager(root),
  });
  return { projectRoot: root, state, tasks, config, jev, telemetry, workflow };
}
