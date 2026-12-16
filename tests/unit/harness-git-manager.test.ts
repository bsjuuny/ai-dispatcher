import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessGitManager, projectWorktreeRoot } from '../../src/harness/git-manager.js';
import type { ProcessExecutor } from '../../src/harness/herdr-adapter.js';
import { mockPrivacyReviewer } from './privacy-fixture.js';

mockPrivacyReviewer();

interface Fixture {
  root: string;
  repo: string;
  worktrees: string;
}

const fixtures: Fixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture.root, { recursive: true, force: true });
});

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'harness-git-'));
  const repo = join(root, 'repo');
  const worktrees = join(root, 'worktrees');
  mkdirSync(repo);
  mkdirSync(worktrees);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'harness@example.invalid']);
  git(repo, ['config', 'user.name', 'Harness Test']);
  writeFileSync(join(repo, 'app.txt'), 'base\n');
  git(repo, ['add', 'app.txt']);
  git(repo, ['commit', '-m', 'initial']);
  const value = { root, repo, worktrees };
  fixtures.push(value);
  return value;
}

describe('HarnessGitManager', () => {
  it('refuses to start from a dirty user working tree', async () => {
    const test = fixture();
    writeFileSync(join(test.repo, 'app.txt'), 'user edit\n');
    await expect(new HarnessGitManager(test.repo, test.worktrees).createTaskWorktree('TASK-099', 'master'))
      .rejects.toMatchObject({ code: 'DIRTY_WORKING_TREE' });
  });

  it('namespaces the default worktree base per project', () => {
    expect(projectWorktreeRoot('C:/repo-a', '../worktrees')).not.toBe(projectWorktreeRoot('C:/repo-b', '../worktrees'));
  });

  it('reuses a registered task and subtask worktree after restart', async () => {
    const test = fixture();
    const first = new HarnessGitManager(test.repo, test.worktrees);
    const task = await first.createTaskWorktree('TASK-009', 'master');
    const subtask = await first.createSubtaskWorktree(task, 'T1');
    const restarted = new HarnessGitManager(test.repo, test.worktrees);
    await expect(restarted.createTaskWorktree('TASK-009', 'master')).resolves.toEqual(task);
    await expect(restarted.createSubtaskWorktree(task, 'T1')).resolves.toEqual(subtask);
  });

  it('blocks test deletion, skip injection, and files outside declared DAG ownership', async () => {
    const test = fixture();
    writeFileSync(join(test.repo, 'app.test.ts'), 'test("works", () => {})\n');
    git(test.repo, ['add', 'app.test.ts']);
    git(test.repo, ['commit', '-m', 'add test']);
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-010', 'master');
    const deleted = await manager.createSubtaskWorktree(task, 'DELETE');
    rmSync(join(deleted.path, 'app.test.ts'));
    await expect(manager.commitSubtask(deleted, 'bad')).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });

    const skipped = await manager.createSubtaskWorktree(task, 'SKIP');
    writeFileSync(join(skipped.path, 'app.test.ts'), 'test.skip("works", () => {})\n');
    await expect(manager.commitSubtask(skipped, 'bad')).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });

    const unrelated = await manager.createSubtaskWorktree(task, 'SCOPE');
    writeFileSync(join(unrelated.path, 'other.txt'), 'unexpected\n');
    await expect(manager.commitSubtask(unrelated, 'bad', ['app.txt'])).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });
  });

  it('treats a rename as deletion plus addition so test and ownership checks cannot be bypassed', async () => {
    const test = fixture();
    writeFileSync(join(test.repo, 'legacy.test.ts'), 'test("works", () => {})\n');
    git(test.repo, ['add', 'legacy.test.ts']);
    git(test.repo, ['commit', '-m', 'add legacy test']);
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-012', 'master');
    const renamed = await manager.createSubtaskWorktree(task, 'RENAME');
    renameSync(join(renamed.path, 'legacy.test.ts'), join(renamed.path, 'app.txt'));
    await expect(manager.commitSubtask(renamed, 'bad', ['app.txt']))
      .rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });
  });

  it('rechecks remediation changes in the integration worktree before final commit', async () => {
    const test = fixture();
    writeFileSync(join(test.repo, 'app.test.ts'), 'test("works", () => {})\n');
    git(test.repo, ['add', 'app.test.ts']);
    git(test.repo, ['commit', '-m', 'add test']);
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-011', 'master');
    writeFileSync(join(task.integrationPath, 'app.test.ts'), 'test.skip("works", () => {})\n');
    await expect(manager.assertSafeIntegrationChanges(task)).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });
  });


  it('refuses to commit a subtask that touches a protected path, including by rename', async () => {
    const test = fixture();
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-014', 'master');
    const added = await manager.createSubtaskWorktree(task, 'ADD');
    mkdirSync(join(added.path, 'auth'));
    writeFileSync(join(added.path, 'auth', 'session.ts'), 'export const open = true;\n');
    const head = git(added.path, ['rev-parse', 'HEAD']);
    await expect(manager.commitSubtask(added, 'bad', [], ['auth/**'])).rejects.toMatchObject({
      code: 'SAFETY_POLICY_VIOLATION',
      message: expect.stringContaining('auth/session.ts'),
    });
    expect(git(added.path, ['rev-parse', 'HEAD'])).toBe(head);

    const moved = await manager.createSubtaskWorktree(task, 'MOVE');
    renameSync(join(moved.path, 'app.txt'), join(moved.path, 'moved.txt'));
    await expect(manager.commitSubtask(moved, 'bad', [], ['app.txt'])).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });

    const allowed = await manager.createSubtaskWorktree(task, 'OK');
    writeFileSync(join(allowed.path, 'authors.txt'), 'not protected\n');
    await expect(manager.commitSubtask(allowed, 'ok', [], ['auth/**'])).resolves.toMatch(/^[a-f0-9]{40}$/);
  });

  it('blocks protected paths already committed on the integration branch or left uncommitted', async () => {
    const test = fixture();
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-015', 'master');
    mkdirSync(join(task.integrationPath, 'infra'));
    writeFileSync(join(task.integrationPath, 'infra', 'main.tf'), 'resource\n');
    await expect(manager.assertSafeIntegrationChanges(task, [], ['infra/**'])).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });
    git(task.integrationPath, ['commit', '-m', 'agent committed on its own']);
    await expect(manager.assertSafeIntegrationChanges(task, [], ['infra/**'])).rejects.toMatchObject({ code: 'SAFETY_POLICY_VIOLATION' });
    await expect(manager.assertSafeIntegrationChanges(task, [], [])).resolves.toBeUndefined();
  });

  it('creates isolated integration/subtask branches and merges a committed subtask', async () => {
    const test = fixture();
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-001', 'main');
    const subtask = await manager.createSubtaskWorktree(task, 'T1');

    expect(task.baseRef).toBe('master');
    expect(task.integrationBranch).toBe('ai/TASK-001/integration');
    expect(subtask.branch).toBe('ai/TASK-001/T1');
    writeFileSync(join(subtask.path, 'feature.txt'), 'implemented\n');
    expect(await manager.commitSubtask(subtask, 'feat(T1): implement feature')).toMatch(/^[a-f0-9]{40}$/);
    expect((await manager.mergeSubtask(task, subtask)).status).toBe('MERGED');
    expect(await manager.diff(task)).toContain('implemented');

    await manager.removeWorktree(subtask.path);
    await manager.removeWorktree(task.integrationPath);
  });

  it('does not stage anything when only asked to show the committed diff', async () => {
    const test = fixture();
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-013', 'master');
    writeFileSync(join(task.integrationPath, 'scratch.txt'), 'work in progress\n');
    expect(await manager.diff(task)).toBe('');
    expect(await manager.changedFiles(task)).toEqual([]);
    expect(git(task.integrationPath, ['status', '--porcelain'])).toBe('?? scratch.txt');
  });

  it('aborts an ambiguous merge conflict instead of resolving it automatically', async () => {
    const test = fixture();
    const manager = new HarnessGitManager(test.repo, test.worktrees);
    const task = await manager.createTaskWorktree('TASK-002', 'master');
    const first = await manager.createSubtaskWorktree(task, 'T1');
    const second = await manager.createSubtaskWorktree(task, 'T2');
    writeFileSync(join(first.path, 'app.txt'), 'first\n');
    writeFileSync(join(second.path, 'app.txt'), 'second\n');
    await manager.commitSubtask(first, 'feat(T1): first change');
    await manager.commitSubtask(second, 'feat(T2): second change');
    expect((await manager.mergeSubtask(task, first)).status).toBe('MERGED');
    expect((await manager.mergeSubtask(task, second)).status).toBe('CONFLICT');
    expect(git(task.integrationPath, ['status', '--porcelain'])).toBe('');

    await manager.removeWorktree(first.path);
    await manager.removeWorktree(second.path);
    await manager.removeWorktree(task.integrationPath);
  });

  it('rejects cleanup outside the configured worktree root', async () => {
    const test = fixture();
    await expect(new HarnessGitManager(test.repo, test.worktrees).removeWorktree(test.repo)).rejects.toMatchObject({
      code: 'SAFETY_POLICY_VIOLATION',
    });
  });

  it('serializes concurrent merges into the same integration worktree', async () => {
    let active = 0;
    let maxActive = 0;
    const execute: ProcessExecutor = async ({ args }) => {
      if (args.includes('MERGE_HEAD')) return { exitCode: 1, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { exitCode: 0, stdout: 'merged', stderr: '', timedOut: false, durationMs: 10 };
    };
    const manager = new HarnessGitManager('C:/repo', 'C:/worktrees', execute);
    const task = { taskId: 'TASK-001', integrationBranch: 'ai/TASK-001/integration', integrationPath: '/worktrees/TASK-001/integration', baseRef: 'main' };
    await Promise.all([
      manager.mergeSubtask(task, { taskId: task.taskId, subtaskId: 'T1', branch: 'ai/TASK-001/T1', path: '/worktrees/TASK-001/T1' }),
      manager.mergeSubtask(task, { taskId: task.taskId, subtaskId: 'T2', branch: 'ai/TASK-001/T2', path: '/worktrees/TASK-001/T2' }),
    ]);
    expect(maxActive).toBe(1);
  });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
