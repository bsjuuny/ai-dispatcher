import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { DispatcherError } from '../models/error.js';

/**
 * Settings that widen what a repository may do. They are read only from the user's
 * home directory, never from repository files, which are untrusted input.
 */
const UserTrustSchema = z
  .object({
    jev: z
      .object({
        allowedEndpointOrigins: z.array(z.string().url()).default([]),
        allowedKeyEnvs: z.array(z.string().min(1)).default([]),
      })
      .strict()
      .default({ allowedEndpointOrigins: [], allowedKeyEnvs: [] }),
    /** Extra variable names that quality/validation commands may see. */
    commandEnv: z.array(z.string().min(1)).default([]),
    /** 'cli-default' restores the previous behaviour: Harness agents get no permission flags. */
    agentPermissions: z.enum(['restricted', 'cli-default']).default('restricted'),
    /** Mask personal data in text sent to cloud providers. Secrets are masked either way. */
    maskPersonalData: z.boolean().default(true),
    /** When set, run records older than this are removed at startup. Unset keeps everything. */
    retentionDays: z.number().int().positive().optional(),
  })
  .strict();

export type UserTrust = z.infer<typeof UserTrustSchema>;

export function userDataDirectory(): string {
  return process.env['AI_DISPATCHER_HOME'] ?? join(homedir(), '.ai-dispatcher');
}

export function loadUserTrust(): UserTrust {
  const path = join(userDataDirectory(), 'user.json');
  let text = '{}';
  try {
    text = readFileSync(path, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw invalid(path, cause);
  }
  try {
    return UserTrustSchema.parse(JSON.parse(text.replace(/^\uFEFF/, '')));
  } catch (cause) {
    throw invalid(path, cause);
  }
}

function invalid(path: string, cause: unknown): DispatcherError {
  return new DispatcherError({
    code: 'CONFIG_INVALID',
    message: `Invalid user settings ${path}: ${(cause as Error).message}`,
    cause,
    retryable: false,
  });
}
