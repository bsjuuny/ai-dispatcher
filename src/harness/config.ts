import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { z } from 'zod';
import { DispatcherError } from '../models/error.js';

/** Files that decide which commands run; an agent's change to them needs a person. */
const SETTINGS_FILES = ['harness.config.yml', 'harness.config.yaml', '.ai-dispatcher.yml', '.ai-dispatcher.yaml'];

const CommandSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

const HarnessConfigSchema = z.object({
  project: z.object({ name: z.string().optional() }).default({}),
  herdr: z.object({
    enabled: z.boolean().default(true),
    executable: z.string().min(1).default('herdr'),
    session: z.string().min(1).default('ai-harness'),
    command_timeout_ms: z.number().int().positive().default(30_000),
    agent_startup_timeout_ms: z.number().int().positive().default(30_000),
  }).default({
    enabled: true,
    executable: 'herdr',
    session: 'ai-harness',
    command_timeout_ms: 30_000,
    agent_startup_timeout_ms: 30_000,
  }),
  jev: z.object({
    enabled: z.boolean().default(true),
    endpoint: z.string().url().default('https://www.jevai.org/api/v1/decisions'),
    api_key_env: z.string().min(1).default('TYPESAFE_API_KEY'),
    model: z.string().min(1).default('typesafe-ai/jev'),
    timeout_ms: z.number().int().positive().default(5_000),
  }).default({
    enabled: true,
    endpoint: 'https://www.jevai.org/api/v1/decisions',
    api_key_env: 'TYPESAFE_API_KEY',
    model: 'typesafe-ai/jev',
    timeout_ms: 5_000,
  }),
  budget: z.object({
    task: z.object({
      max_retries: z.number().int().min(0).default(2),
      max_parallel_agents: z.number().int().min(1).max(3).default(3),
      max_duration_minutes: z.number().int().positive().default(60),
    }).default({ max_retries: 2, max_parallel_agents: 3, max_duration_minutes: 60 }),
    claude: z.object({ max_calls: z.number().int().min(0).default(3) }).default({ max_calls: 3 }),
    codex: z.object({ max_workers: z.number().int().min(1).max(3).default(3), max_calls: z.number().int().min(0).default(10) }).default({ max_workers: 3, max_calls: 10 }),
    specialist: z.object({ enabled: z.boolean().default(true), max_calls: z.number().int().min(0).max(1).default(1) }).default({ enabled: true, max_calls: 1 }),
  }).default({
    task: { max_retries: 2, max_parallel_agents: 3, max_duration_minutes: 60 },
    claude: { max_calls: 3 },
    codex: { max_workers: 3, max_calls: 10 },
    specialist: { enabled: true, max_calls: 1 },
  }),
  quality: z.object({
    lint: CommandSchema.optional(),
    typecheck: CommandSchema.optional(),
    test: CommandSchema.optional(),
    integration: CommandSchema.optional(),
    build: CommandSchema.optional(),
    security: CommandSchema.optional(),
  }).default({}),
  git: z.object({ base_branch: z.string().default('main'), worktree_directory: z.string().default('../.ai-harness-worktrees') }).default({ base_branch: 'main', worktree_directory: '../.ai-harness-worktrees' }),
  pull_request: z.object({
    auto_create: z.boolean().default(true),
    auto_merge: z.boolean().default(false),
    protected_paths: z.array(z.string().min(1)).default([
      '.github/**', 'infra/**', 'terraform/**', 'database/migrations/**',
      'security/**', 'auth/**', 'payment/**', ...SETTINGS_FILES,
    ]),
  }).default({
    auto_create: true,
    auto_merge: false,
    protected_paths: ['.github/**', 'infra/**', 'terraform/**', 'database/migrations/**', 'security/**', 'auth/**', 'payment/**', ...SETTINGS_FILES],
  }),
  review: z.object({
    // A change to authentication, permission, payment or secret code that routing gave no reviewer:
    // 'warn' records it without any model call, 'enforce' calls the reviewer, 'off' ignores it.
    force_on_sensitive_change: z.enum(['off', 'warn', 'enforce']).default('warn'),
  }).default({ force_on_sensitive_change: 'warn' }),
  timeouts: z.object({
    claude_minutes: z.number().int().positive().default(15),
    codex_minutes: z.number().int().positive().default(15),
    quality_minutes: z.number().int().positive().default(15),
    ci_minutes: z.number().int().positive().default(30),
  }).default({ claude_minutes: 15, codex_minutes: 15, quality_minutes: 15, ci_minutes: 30 }),
}).superRefine((config, context) => {
  if (config.pull_request.auto_merge) {
    context.addIssue({
      code: 'custom',
      path: ['pull_request', 'auto_merge'],
      message: 'V4 requires an explicit human merge gate; auto_merge must remain false.',
    });
  }
});

export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;

export function parseHarnessConfig(raw: unknown): HarnessConfig {
  return HarnessConfigSchema.parse(raw ?? {});
}

export function loadHarnessConfig(root: string): HarnessConfig {
  const path = ['harness.config.yml', 'harness.config.yaml'].map((name) => join(root, name)).find(existsSync);
  if (!path) return parseHarnessConfig({});
  try {
    return parseHarnessConfig(loadYaml(readFileSync(path, 'utf8')));
  } catch (cause) {
    throw new DispatcherError({
      code: 'CONFIG_INVALID',
      message: `Invalid harness configuration ${path}: ${(cause as Error).message}`,
      cause,
      retryable: false,
    });
  }
}

export function saveHarnessConfig(root: string, raw: unknown): HarnessConfig {
  const config = parseHarnessConfig(raw);
  const path = join(root, 'harness.config.yaml');
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, dumpYaml(config, { noRefs: true, lineWidth: 120 }), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
  return config;
}
