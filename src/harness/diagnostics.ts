import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { scrubSecrets } from '../logging/redaction.js';
import { runProcess } from '../process/process-runner.js';
import type { HarnessConfig } from './config.js';
import type { AgentUsageSummary, TraceSpanRecord } from './telemetry.js';
import type { HarnessTaskRecord } from './types.js';

export interface DiagnosticBundleInput {
  projectRoot: string;
  task: HarnessTaskRecord;
  timeline: TraceSpanRecord[];
  usage: AgentUsageSummary;
  config: HarnessConfig;
  logs?: string;
  outputPath?: string;
}

export interface DiagnosticBundleResult {
  taskId: string;
  path: string;
  policy: string;
}

export async function exportDiagnosticBundle(input: DiagnosticBundleInput): Promise<DiagnosticBundleResult> {
  const outputPath = resolveOutputPath(input.projectRoot, input.task.id, input.outputPath);
  const git = await readGitStatus(input.projectRoot);
  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    privacy: {
      rawRequestIncluded: false,
      rawAgentResponseIncluded: false,
      environmentValuesIncluded: false,
      projectRoot: '<PROJECT_ROOT>',
    },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    task: diagnosticTask(input.task),
    timeline: input.timeline,
    usage: input.usage,
    configuration: diagnosticConfig(input.config),
    git,
    logs: bounded(scrubSecrets(input.logs ?? '')),
  };
  mkdirSync(dirname(outputPath), { recursive: true, mode: 0o700 });
  writeFileSync(outputPath, `${scrubSecrets(JSON.stringify(payload, null, 2))}\n`, { encoding: 'utf8', mode: 0o600 });
  return {
    taskId: input.task.id,
    path: outputPath,
    policy: 'Raw requests, raw agent responses, environment values, and project-root paths are excluded.',
  };
}

function resolveOutputPath(projectRoot: string, taskId: string, requested?: string): string {
  const root = resolve(projectRoot);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const candidate = requested
    ? resolve(root, requested)
    : resolve(root, '.ai-harness', 'diagnostics', `${taskId}-${timestamp}.json`);
  const rel = relative(root, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Diagnostic output must stay inside the project root.');
  return candidate;
}

async function readGitStatus(projectRoot: string): Promise<Record<string, unknown>> {
  try {
    const result = await runProcess({
      file: 'git',
      args: ['status', '--short', '--branch'],
      cwd: projectRoot,
      timeoutMs: 10_000,
    });
    return {
      available: result.exitCode === 0,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      ...summarizeGitStatus(result.stdout),
    };
  } catch {
    return { available: false, reasonCode: 'GIT_STATUS_UNAVAILABLE' };
  }
}

function diagnosticTask(task: HarnessTaskRecord): Record<string, unknown> {
  const route = objectValue(task.metadata['route']);
  const quality = objectValue(task.metadata['quality']);
  const review = objectValue(task.metadata['review']);
  const finalGate = objectValue(task.metadata['finalGate']);
  const delivery = objectValue(task.metadata['delivery']);
  return {
    id: task.id,
    status: task.status,
    phase: task.phase,
    lastSafePhase: task.lastSafePhase,
    retry: task.retry,
    maxRetry: task.maxRetry,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    errorCode: task.errorCode ?? null,
    requestLength: task.requestLength,
    route: pick(route, ['complexity', 'risk', 'source', 'needArchitect', 'needReviewer', 'needSpecialist', 'parallel', 'codexWorkers']),
    changedFiles: stringArray(task.metadata['changedFiles']),
    quality: {
      passed: booleanOrNull(quality['passed']),
      failedStages: stringArray(quality['failedStages']),
      durationMs: numberOrNull(quality['durationMs']),
      errorCode: stringOrNull(quality['errorCode']),
    },
    review: {
      verdict: stringOrNull(review['verdict']),
      issueCount: Array.isArray(review['issues']) ? review['issues'].length : 0,
    },
    finalGate: pick(finalGate, ['decision', 'source']),
    delivery: pick(delivery, ['state']),
  };
}

function diagnosticConfig(config: HarnessConfig): Record<string, unknown> {
  return {
    herdr: { enabled: config.herdr.enabled },
    jev: {
      enabled: config.jev.enabled,
      model: config.jev.model,
      configured: Boolean(process.env[config.jev.api_key_env]),
    },
    budget: config.budget,
    qualityStages: Object.keys(config.quality),
    pullRequest: { autoCreate: config.pull_request.auto_create, autoMerge: config.pull_request.auto_merge },
    timeouts: config.timeouts,
  };
}

function pick(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.flatMap((key) => value[key] === undefined ? [] : [[key, value[key]]]));
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string').slice(0, 500) : [];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 128) : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function bounded(value: string): string {
  const max = 20_000;
  if (value.length <= max) return value;
  return `${value.slice(0, max / 2)}\n...[truncated]...\n${value.slice(-max / 2)}`;
}

function summarizeGitStatus(stdout: string): Record<string, unknown> {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  const changes = lines.filter((line) => !line.startsWith('##'));
  return {
    branchMetadataAvailable: lines.some((line) => line.startsWith('##')),
    dirty: changes.length > 0,
    changedFileCount: changes.length,
    stagedCount: changes.filter((line) => line[0] && line[0] !== ' ' && line[0] !== '?').length,
    unstagedCount: changes.filter((line) => line[1] && line[1] !== ' ' && line[1] !== '?').length,
    untrackedCount: changes.filter((line) => line.startsWith('??')).length,
  };
}
