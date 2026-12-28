import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { userDataDirectory } from '../config/user-trust.js';
import { DispatcherError } from '../models/error.js';
import { changedSince, type RunDefinition } from './run-definition.js';

/**
 * Commands and privilege settings that come from repository files run only after a
 * person approved exactly that content. Records live in the user's home directory,
 * so a repository cannot approve itself. This is not a sandbox: it does not cover
 * test sources or what an approved command does once it runs.
 */
export type ApprovalItems = Record<string, unknown>;

export function approvalHash(items: ApprovalItems): string {
  return createHash('sha256').update(stable(items)).digest('hex');
}

export function isApproved(projectRoot: string, scope: string, items: ApprovalItems): boolean {
  if (Object.keys(items).length === 0) return true;
  return (readRecords()[recordKey(projectRoot, scope)] ?? '').split(' ').includes(approvalHash(items));
}

export function approve(projectRoot: string, scope: string, items: ApprovalItems): string {
  const records = readRecords();
  const hash = approvalHash(items);
  const key = recordKey(projectRoot, scope);
  // Earlier approvals stay valid, so approving a worktree does not revoke the project.
  records[key] = [...new Set([...(records[key]?.split(' ') ?? []), hash])].slice(-20).join(' ');
  mkdirSync(userDataDirectory(), { recursive: true });
  const temporary = `${approvalPath()}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, approvalPath());
  return hash;
}

export function requireApproval(projectRoot: string, scope: string, items: ApprovalItems, how: string): void {
  if (isApproved(projectRoot, scope, items)) return;
  throw new DispatcherError({
    code: 'COMMAND_APPROVAL_REQUIRED',
    message: `Commands defined by this repository are new or changed and have not been approved. Review them with: ${how}`,
    retryable: false,
  });
}

/** `approve` command body: shows the content, and records it only when the shown hash is repeated back. */
export function runApproval(
  projectRoot: string,
  scope: string,
  items: ApprovalItems,
  confirm: string | undefined,
  command: string,
): { text: string; exitCode: number } {
  if (Object.keys(items).length === 0) return { text: 'Nothing to approve.\n', exitCode: 0 };
  const short = approvalHash(items).slice(0, 12);
  const shown = `${JSON.stringify(items, null, 2)}\n`;
  if (confirm === short) {
    approve(projectRoot, scope, items);
    return { text: `${shown}Approved ${short}.\n`, exitCode: 0 };
  }
  if (isApproved(projectRoot, scope, items)) return { text: `${shown}Already approved.\n`, exitCode: 0 };
  return { text: `${shown}Not approved. If you trust exactly this content, run: ${command} --confirm ${short}\n`, exitCode: 1 };
}

function approvalPath(): string {
  return join(userDataDirectory(), 'approvals.json');
}

function readRecords(): Record<string, string> {
  try {
    const value = JSON.parse(readFileSync(approvalPath(), 'utf8')) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, string>) : {};
  } catch {
    // Missing or unreadable records mean nothing is approved.
    return {};
  }
}

function recordKey(projectRoot: string, scope: string): string {
  let path = resolve(projectRoot);
  try {
    path = realpathSync(path);
  } catch {
    // A missing directory keeps its resolved form.
  }
  return `${scope}:${process.platform === 'win32' ? path.toLowerCase() : path}`;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Checked immediately before commands run in `directory` (the project or one of its
 * worktrees). It passes when exactly this content was approved, or when the project
 * is approved and `directory` defines nothing new or different.
 */
export function requireRunApproval(
  projectRoot: string,
  scope: string,
  itemsFor: (directory: string) => ApprovalItems,
  directory: string,
  how: string,
): void {
  const current = itemsFor(directory);
  if (isApproved(projectRoot, scope, current)) return;
  if (resolve(directory) === resolve(projectRoot)) return requireApproval(projectRoot, scope, current, how);
  const approved = itemsFor(projectRoot);
  requireApproval(projectRoot, scope, approved, how);
  const empty = { files: {} };
  const changed = changedSince((approved['definition'] as RunDefinition) ?? empty, (current['definition'] as RunDefinition) ?? empty);
  if (changed.length === 0) return;
  throw new DispatcherError({
    code: 'COMMAND_APPROVAL_REQUIRED',
    message: `Nothing was run: ${changed.slice(0, 10).join(', ')} in ${directory} differ from what was approved. Review and approve with: ${how} --from "${directory}"`,
    retryable: false,
  });
}
