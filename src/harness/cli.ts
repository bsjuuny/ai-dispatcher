import { Command } from 'commander';
import { resolve } from 'node:path';
import { createHarnessContext } from './context.js';
import { isDispatcherError } from '../models/error.js';
import { startDashboard } from './dashboard-server.js';
import { HarnessGitManager, projectWorktreeRoot, type SubtaskWorktree, type TaskWorktrees } from './git-manager.js';
import { HarnessTaskLog } from './task-log.js';
import { runHarnessDoctor } from './doctor.js';
import { buildHarnessRequirement } from './context-input.js';
import { exportDiagnosticBundle } from './diagnostics.js';
import type { TraceSpanRecord } from './telemetry.js';
import { registerPrivacy } from './privacy-cli.js';
import { loadHarnessConfig } from './config.js';
import { runApproval } from '../safety/command-approval.js';
import { HARNESS_APPROVAL_SCOPE, harnessApprovalItems } from './trust.js';

const program = new Command();
program.name('harness').description('Resumable AI Development Control Center.');
registerPrivacy(program);

program
  .command('run <task>')
  .option('--project <path>', 'Project root', '.')
  .option('--context-file <path>', 'Read untrusted reference context from a project file')
  .option('--context-stdin', 'Read untrusted reference context from stdin')
  .option('--json', 'Output JSON')
  .action(async (request: string, options) => {
    const projectRoot = resolve(options.project);
    const ctx = createHarnessContext(projectRoot);
    const requirement = await buildHarnessRequirement(request, {
      projectRoot,
      contextFile: options.contextFile,
      contextStdin: Boolean(options.contextStdin),
    });
    const task = await ctx.workflow.start(requirement);
    print(task, Boolean(options.json));
  });

program
  .command('approve')
  .description('Show the commands this repository defines and approve exactly that content.')
  .option('--project <path>', 'Project root', '.')
  .option('--confirm <hash>', 'Hash printed by the previous run')
  .option('--from <path>', 'Read the scripts and settings files from this worktree of the project')
  .action((options) => {
    const root = resolve(options.project);
    const from = options.from ? resolve(options.from) : root;
    const items = harnessApprovalItems(loadHarnessConfig(root), from);
    const result = runApproval(root, HARNESS_APPROVAL_SCOPE, items, options.confirm, `harness approve --project "${root}"${from === root ? '' : ` --from "${from}"`}`);
    process.stdout.write(result.text);
    process.exitCode = result.exitCode;
  });

program
  .command('list')
  .option('--project <path>', 'Project root', '.')
  .option('--json', 'Output JSON')
  .action((options) => {
    const ctx = createHarnessContext(resolve(options.project));
    print(ctx.tasks.list(), Boolean(options.json));
  });

for (const command of ['status', 'retry', 'abort', 'finish'] as const) {
  program
    .command(`${command} <taskId>`)
    .option('--project <path>', 'Project root', '.')
    .option('--json', 'Output JSON')
    .action(async (taskId: string, options) => {
      const ctx = createHarnessContext(resolve(options.project));
      const task =
        command === 'status'
          ? ctx.tasks.get(taskId)
          : command === 'retry'
              ? await ctx.workflow.retry(taskId)
              : command === 'abort'
                ? await ctx.workflow.abort(taskId)
                : ctx.tasks.finish(taskId);
      print(task, Boolean(options.json));
    });
}

program
  .command('resume <taskId>')
  .option('--project <path>', 'Project root', '.')
  .option('--json', 'Output JSON')
  .action(async (taskId: string, options) => {
    const ctx = createHarnessContext(resolve(options.project));
    print(await ctx.workflow.resume(taskId), Boolean(options.json));
  });

program
  .command('diff <taskId>')
  .option('--project <path>', 'Project root', '.')
  .action(async (taskId: string, options) => {
    const ctx = createHarnessContext(resolve(options.project));
    const integration = integrationMetadata(ctx.tasks.get(taskId).metadata);
    const manager = new HarnessGitManager(ctx.projectRoot, projectWorktreeRoot(ctx.projectRoot, ctx.config.git.worktree_directory));
    process.stdout.write(await manager.diff(integration));
  });

program
  .command('logs <taskId>')
  .option('--project <path>', 'Project root', '.')
  .action((taskId: string, options) => {
    const root = resolve(options.project);
    createHarnessContext(root).tasks.get(taskId);
    process.stdout.write(new HarnessTaskLog(root).read(taskId));
  });

program
  .command('inspect <taskId>')
  .option('--project <path>', 'Project root', '.')
  .option('--timeline', 'Print the unified task timeline')
  .option('--json', 'Output JSON')
  .action((taskId: string, options) => {
    const ctx = createHarnessContext(resolve(options.project));
    const inspection = {
      task: ctx.tasks.get(taskId),
      usage: ctx.telemetry.summary(taskId),
      timeline: ctx.telemetry.timeline(taskId),
    };
    if (options.json) process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`);
    else printInspection(inspection, Boolean(options.timeline));
  });

program
  .command('diagnose <taskId>')
  .option('--project <path>', 'Project root', '.')
  .option('--output <path>', 'JSON output path inside the project root')
  .option('--json', 'Output JSON')
  .action(async (taskId: string, options) => {
    const ctx = createHarnessContext(resolve(options.project));
    const task = ctx.tasks.get(taskId);
    const logs = readTaskLogs(ctx.projectRoot, taskId);
    const result = await exportDiagnosticBundle({
      projectRoot: ctx.projectRoot,
      task,
      timeline: ctx.telemetry.timeline(taskId),
      usage: ctx.telemetry.summary(taskId),
      config: ctx.config,
      logs,
      outputPath: options.output,
    });
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`Diagnostic bundle: ${result.path}\n${result.policy}\n`);
  });

program
  .command('cleanup <taskId>')
  .option('--project <path>', 'Project root', '.')
  .action(async (taskId: string, options) => {
    const ctx = createHarnessContext(resolve(options.project));
    const task = ctx.tasks.get(taskId);
    const integration = integrationMetadata(task.metadata);
    const manager = new HarnessGitManager(ctx.projectRoot, projectWorktreeRoot(ctx.projectRoot, ctx.config.git.worktree_directory));
    for (const worktree of subtaskMetadata(task.metadata).reverse()) await manager.removeWorktree(worktree.path);
    await manager.removeWorktree(integration.integrationPath);
    print(ctx.tasks.recordMetadata(taskId, { cleanedAt: new Date().toISOString() }), false);
  });

program
  .command('doctor')
  .option('--project <path>', 'Project root', '.')
  .option('--json', 'Output JSON')
  .action(async (options) => {
    const ctx = createHarnessContext(resolve(options.project));
    const checks = await runHarnessDoctor(ctx.projectRoot, ctx.config);
    if (options.json) process.stdout.write(`${JSON.stringify(checks, null, 2)}\n`);
    else {
      process.stdout.write('Harness Doctor\n');
      for (const check of checks) process.stdout.write(`${check.status === 'PASS' ? '✓' : check.status === 'WARN' ? '!' : '✗'} ${check.name}: ${check.detail}\n`);
      process.stdout.write(checks.some((check) => check.status === 'FAIL') ? 'Not ready.\n' : 'Ready.\n');
    }
  });

program
  .command('dashboard')
  .option('--project <path>', 'Project root', '.')
  .option('--port <number>', 'Dashboard port', '4321')
  .action(async (options) => {
    const handle = await startDashboard(resolve(options.project), Number(options.port));
    process.stdout.write(`AI Development Control Center\nOne-time access link: http://127.0.0.1:${handle.port}/?code=${handle.accessCode}\n`);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = isDispatcherError(error)
    ? `Error [${error.code}]: ${error.message}`
    : `Unexpected error: ${(error as Error).message}`;
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});

function print(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (Array.isArray(value)) {
    for (const task of value as Array<{ id: string; status: string; phase: string; title: string }>) {
      process.stdout.write(`${task.id}\t${task.status}\t${task.phase}\t${task.title}\n`);
    }
    return;
  }
  const task = value as { id: string; status: string; phase: string; retry: number; maxRetry: number; metadata?: Record<string, unknown> };
  process.stdout.write(`${task.id} ${task.status} ${task.phase} retry=${task.retry}/${task.maxRetry}${reviewSuffix(task.metadata)}\n`);
  printReviewWarning(task.metadata);
}

function printReviewWarning(metadata: Record<string, unknown> | undefined): void {
  const warning = metadata?.['reviewWarning'];
  if (typeof warning === 'string') process.stdout.write(`WARNING: ${warning}\n`);
}

function reviewSuffix(metadata: Record<string, unknown> | undefined): string {
  const review = metadata?.['review'] as { verdict?: unknown } | undefined;
  return typeof review?.verdict === 'string' ? ` review=${review.verdict}` : '';
}

function printInspection(
  inspection: { task: { id: string; status: string; phase: string; metadata?: Record<string, unknown> }; usage: unknown; timeline: TraceSpanRecord[] },
  includeTimeline: boolean,
): void {
  process.stdout.write(`${inspection.task.id} ${inspection.task.status} ${inspection.task.phase}\n`);
  printReviewWarning(inspection.task.metadata);
  process.stdout.write(`Usage: ${JSON.stringify(inspection.usage)}\n`);
  if (!includeTimeline) return;
  process.stdout.write('Timeline:\n');
  for (const span of inspection.timeline) {
    const duration = span.durationMs === undefined ? '-' : `${span.durationMs}ms`;
    const parent = span.parentSpanId ? ` parent=${span.parentSpanId.slice(0, 8)}` : '';
    const reason = span.reasonCode ? ` reason=${span.reasonCode}` : '';
    process.stdout.write(`  ${span.startedAt} ${span.kind.padEnd(9)} ${span.status.padEnd(7)} ${duration.padStart(8)} ${span.name}${parent}${reason}\n`);
  }
}

function readTaskLogs(projectRoot: string, taskId: string): string {
  try {
    return new HarnessTaskLog(projectRoot).read(taskId);
  } catch {
    return '';
  }
}

function integrationMetadata(metadata: Record<string, unknown>): TaskWorktrees {
  const value = metadata['integration'];
  if (!value || typeof value !== 'object') throw new Error('Task has no integration worktree metadata.');
  const candidate = value as Partial<TaskWorktrees>;
  if (!candidate.taskId || !candidate.integrationBranch || !candidate.integrationPath || !candidate.baseRef) throw new Error('Integration worktree metadata is incomplete.');
  return candidate as TaskWorktrees;
}

function subtaskMetadata(metadata: Record<string, unknown>): SubtaskWorktree[] {
  const value = metadata['worktrees'];
  return Array.isArray(value) ? value.filter((item): item is SubtaskWorktree => Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>)['path'] === 'string')) : [];
}
