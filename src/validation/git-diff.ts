import { runProcess } from '../process/process-runner.js';
import type { GitDiffSummary } from '../models/validation.js';
import { DispatcherError } from '../models/error.js';
import { lstat, open, readlink } from 'node:fs/promises';
import { join } from 'node:path';

/** Upper bound on what is collected at all. Reviewers receive it in parts. */
const MAX_PATCH_BYTES = 5_000_000;
/** The dispatcher's own state, which appears in the tree when isolation is off. */
const OWN_STATE = /^\.dispatcher\/(history\.sqlite|runs\/)/;

/**
 * Diffs the working tree against HEAD (uncommitted changes made by a provider
 * execution) using `git diff --name-status` and `git status --porcelain` (for
 * untracked new files, which `git diff` alone does not show).
 */
export async function computeGitDiff(cwd: string, protectedPaths: string[] = []): Promise<GitDiffSummary> {
  const diffOutcome = await runProcess({
    file: 'git',
    args: ['diff', '--name-status', '-z', 'HEAD'],
    cwd,
    timeoutMs: 15_000,
  });
  if (diffOutcome.exitCode !== 0) {
    throw new DispatcherError({
      code: 'VALIDATION_FAILED',
      message: `git diff failed: ${diffOutcome.stderr.trim()}`,
      retryable: false,
    });
  }

  const statusOutcome = await runProcess({
    file: 'git',
    args: ['status', '--porcelain', '-z', '--untracked-files=all'],
    cwd,
    timeoutMs: 15_000,
  });
  if (statusOutcome.exitCode !== 0) {
    throw new DispatcherError({
      code: 'VALIDATION_FAILED',
      message: `git status failed: ${statusOutcome.stderr.trim()}`,
      retryable: false,
    });
  }

  const changedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const addedFiles: string[] = [];

  const entries = diffOutcome.stdout.split('\0').filter(Boolean);
  for (let index = 0; index < entries.length;) {
    const status = entries[index++]!;
    // Renames and copies list two paths; both matter to the protected-path check.
    const paths = entries.slice(index, (index += /^[RC]/.test(status) ? 2 : 1));
    changedFiles.push(...paths);
    if (status === 'D') deletedFiles.push(...paths);
  }

  const statusEntries = statusOutcome.stdout.split('\0').filter(Boolean);
  for (let index = 0; index < statusEntries.length; index += 1) {
    const entry = statusEntries[index]!;
    if (/^[RC]/.test(entry)) index += 1; // the original path follows as its own field
    const path = entry.slice(3);
    if (!entry.startsWith('??') || OWN_STATE.test(path)) continue;
    addedFiles.push(path);
    changedFiles.push(path);
  }

  const allTouched = [...new Set(changedFiles)];
  const protectedPathsTouched = allTouched.filter((file) =>
    protectedPaths.some((protectedPath) => file === protectedPath || file.startsWith(protectedPath)),
  );

  const patchOutcome = await runProcess({
    file: 'git',
    args: ['diff', '--no-ext-diff', '--no-textconv', '--unified=3', 'HEAD'],
    cwd,
    timeoutMs: 30_000,
  });
  if (patchOutcome.exitCode !== 0) {
    throw new DispatcherError({
      code: 'VALIDATION_FAILED',
      message: `git diff patch generation failed: ${patchOutcome.stderr.trim()}`,
      retryable: false,
    });
  }

  const sections = [patchOutcome.stdout];
  let patchBytes = Buffer.byteLength(patchOutcome.stdout);
  let patchTruncated = patchBytes > MAX_PATCH_BYTES;
  for (const file of addedFiles) {
    if (patchTruncated) break;
    const section = await readUntrackedFile(cwd, file, MAX_PATCH_BYTES - patchBytes);
    sections.push(section.text);
    patchBytes += Buffer.byteLength(section.text);
    patchTruncated = !section.complete || patchBytes > MAX_PATCH_BYTES;
  }
  // `patchTruncated` means some changed content is absent, which blocks the review.
  const patchText = sections.filter(Boolean).join('\n');

  return {
    changedFiles: allTouched,
    addedFiles,
    deletedFiles,
    protectedPathsTouched,
    patchText,
    patchTruncated,
  };
}

async function readUntrackedFile(cwd: string, relativePath: string, maxBytes: number): Promise<{ text: string; complete: boolean }> {
  const header = `diff --git a/${relativePath} b/${relativePath}\nnew file (untracked)`;
  try {
    const path = join(cwd, relativePath);
    const info = await lstat(path);
    // A link is reported as its target; following it could read outside the repository.
    if (info.isSymbolicLink()) return { text: `${header}\nsymbolic link to ${await readlink(path)}`, complete: true };
    if (info.size > maxBytes) return { text: `${header}\n[untracked file too large to include]`, complete: false };
    const handle = await open(path, 'r');
    try {
      const content = await handle.readFile();
      if (content.includes(0)) return { text: `${header}\nBinary files /dev/null and b/${relativePath} differ`, complete: true };
      const added = content.toString('utf8').replace(/\n$/, '').split('\n').map((line) => `+${line}`).join('\n');
      return { text: `${header}\n--- /dev/null\n+++ b/${relativePath}\n${added}`, complete: true };
    } finally {
      await handle.close();
    }
  } catch {
    return { text: `${header}\n[untracked file could not be read]`, complete: false };
  }
}
