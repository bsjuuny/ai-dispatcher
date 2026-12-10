import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentRuntime, HarnessAgentRequest } from '../../src/harness/agent-runtime.js';
import type { QualityGateResult } from '../../src/harness/quality-gate.js';
import { ClaudeReviewerService } from '../../src/harness/review-service.js';
import type { TaskResult } from '../../src/models/result.js';
import type { DispatcherTask } from '../../src/models/task.js';
import type { GitDiffSummary } from '../../src/models/validation.js';
import { runProcess } from '../../src/process/process-runner.js';
import { binaryFilesIn, splitPatch } from '../../src/review/diff-parts.js';
import { runReview } from '../../src/review/review-coordinator.js';
import { computeGitDiff } from '../../src/validation/git-diff.js';

const lines = Array.from({ length: 3_000 }, (_, index) => `+const value${index} = '한글 ${index}';`);
const bigPatch = `diff --git a/big.ts b/big.ts\n${lines.join('\n')}\n+LAST_LINE_MARKER\n`;

describe('splitPatch', () => {
  it('keeps every line, stays within the byte limit, and repeats the file header', () => {
    const parts = splitPatch(bigPatch, 4_000);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(4_000);
    expect(parts[1]).toMatch(/^\[continued\] diff --git a\/big\.ts/);
    expect(parts.map((part) => part.replace(/^\[continued\] .*\n/, '')).join('')).toBe(bigPatch);
  });

  it('splits a single line that is larger than a part', () => {
    const line = '가'.repeat(1_000);
    const parts = splitPatch(line, 100);
    expect(parts.join('')).toBe(line);
    for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(100);
  });

  it('names binary files, which have no reviewable lines', () => {
    expect(binaryFilesIn('Binary files a/logo.png and b/logo.png differ\nBinary files a/old.bin and /dev/null differ\n+Binary files x and y differ\n'))
      .toEqual(['logo.png', 'old.bin']);
  });
});

const quality: QualityGateResult = { passed: true, stages: [], failedStages: [], durationMs: 1 };

function reviewerRuntime(answer: (prompt: string) => string) {
  const requests: HarnessAgentRequest[] = [];
  const runtime: AgentRuntime = {
    run: async (request) => {
      requests.push(request);
      return { name: request.name, state: 'done', output: answer(request.prompt), workspaceId: 'w', paneId: 'p' };
    },
  };
  return { requests, runtime };
}

const input = { requirement: 'r'.repeat(9_000), diff: bigPatch, changedFiles: Array.from({ length: 400 }, (_, i) => `src/file-${i}.ts`), quality, workingDirectory: '.', timeoutMs: 1_000 };

describe('Harness review of a large diff', () => {
  it('sends the whole diff in prompts that fit Herdr and rejects when any part is rejected', async () => {
    const { requests, runtime } = reviewerRuntime((prompt) => prompt.includes('LAST_LINE_MARKER')
      ? '{"verdict":"REVISE","issues":[{"severity":"high","category":"correctness","message":"last part"}]}'
      : '{"verdict":"APPROVE","issues":[]}');

    const review = await new ClaudeReviewerService(runtime).review(input);
    expect(requests.length).toBeGreaterThan(1);
    expect(review).toMatchObject({ verdict: 'REVISE', coverage: { parts: requests.length, requirementTruncated: true } });
    for (const request of requests) expect(Buffer.byteLength(request.prompt)).toBeLessThanOrEqual(16 * 1024);
    for (const line of [lines[0]!, lines[1_500]!, lines[2_999]!]) {
      expect(requests.some((request) => request.prompt.includes(line))).toBe(true);
    }
    expect(new Set(requests.map((request) => request.runtimeKey)).size).toBe(requests.length);
  });

  it('keeps long requirements and failed-check output from crowding out the diff', async () => {
    const { requests, runtime } = reviewerRuntime(() => '{"verdict":"APPROVE","issues":[]}');
    const noisy: QualityGateResult = {
      ...quality,
      passed: false,
      stages: (['lint', 'typecheck', 'test', 'integration', 'build', 'security'] as const).map((stage) => ({
        stage, status: 'FAIL', durationMs: 1, outputExcerpt: 'error\n'.repeat(700),
      })),
    };
    const review = await new ClaudeReviewerService(runtime).review({ ...input, requirement: `Title\n${'긴'.repeat(5_000)}`, quality: noisy, diff: 'diff --git a/a b/a\n+x\n' });
    expect(review.coverage?.parts).toBe(1);
    expect(requests[0]!.prompt).toContain('긴긴긴');
    expect(Buffer.byteLength(requests[0]!.prompt)).toBeLessThanOrEqual(15_000);
  });

  it('sends nothing and reports the review incomplete when the parts exceed the remaining calls', async () => {
    const { requests, runtime } = reviewerRuntime(() => '{"verdict":"APPROVE","issues":[]}');
    await expect(new ClaudeReviewerService(runtime).review({ ...input, maxCalls: 2 }))
      .rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' });
    expect(requests).toHaveLength(0);
  });
});

function task(): DispatcherTask {
  const now = new Date().toISOString();
  return { id: 't1', command: 'fix', specification: { rawDescription: 'change', attachments: [], sourcePaths: [] }, workingDirectory: '.', status: 'created', createdAt: now, updatedAt: now };
}

function dispatcherReview(diff: Partial<GitDiffSummary>, answer: (prompt: string) => string, maxParts = 100) {
  const prompts: string[] = [];
  const result = runReview({
    task: task(),
    implementer: 'codex',
    reviewer: 'claude',
    independentReview: true,
    cycle: 1,
    maxParts,
    maxPartBytes: 4_000,
    diff: { changedFiles: ['big.ts'], addedFiles: [], deletedFiles: [], protectedPathsTouched: [], ...diff },
    dispatchReview: async (prompt): Promise<TaskResult> => {
      prompts.push(prompt);
      return { taskId: 't1', executionId: 'e', provider: 'claude', status: 'success', durationMs: 1, text: answer(prompt) };
    },
  });
  return { prompts, result };
}

const approve = () => '```json\n{"verdict":"approve","findings":[]}\n```';

describe('dispatcher review of a large diff', () => {
  it('reviews every part and keeps the worst verdict', async () => {
    const { prompts, result } = dispatcherReview({ patchText: bigPatch }, (prompt) => prompt.includes('LAST_LINE_MARKER')
      ? '```json\n{"verdict":"request_changes","findings":[{"severity":"error","category":"c","message":"m"}]}\n```'
      : approve());
    const review = await result;
    expect(prompts.length).toBeGreaterThan(1);
    expect(review).toMatchObject({ verdict: 'request_changes', parts: prompts.length });
    expect(prompts.some((prompt) => prompt.includes(lines[1_500]!))).toBe(true);
  });

  it.each([
    ['needs more parts than allowed', { patchText: bigPatch }, 2],
    ['is missing content', { patchText: 'diff --git a/x b/x\n+1\n', patchTruncated: true }, 100],
  ])('is incomplete, not approved, when the patch %s', async (_name, diff, maxParts) => {
    const { prompts, result } = dispatcherReview(diff, approve, maxParts);
    await expect(result).resolves.toMatchObject({ verdict: 'critical', incomplete: true });
    expect(prompts).toHaveLength(0);
  });

  it('warns that binary content was not reviewed', async () => {
    const { result } = dispatcherReview({ patchText: 'Binary files a/logo.png and b/logo.png differ\n' }, approve);
    await expect(result).resolves.toMatchObject({ findings: [{ category: 'review-not-covered' }] });
  });
});

describe('computeGitDiff collects all changed content', () => {
  it('includes large new files, files in new directories, binaries and non-ASCII names', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'ai-dispatcher-largediff-'));
    const git = (...args: string[]) => runProcess({ file: 'git', args, cwd: repo, timeoutMs: 10_000 });
    try {
      await git('init', '-q');
      await git('config', 'user.email', 'test@example.com');
      await git('config', 'user.name', 'Test');
      await writeFile(join(repo, 'old.txt'), 'content\n');
      await git('add', '.');
      await git('commit', '-q', '-m', 'initial');
      await git('mv', 'old.txt', 'renamed.txt');
      await mkdir(join(repo, 'new-dir'));
      await writeFile(join(repo, 'new-dir', 'big.txt'), `${'x'.repeat(100_000)}\nTAIL_OF_BIG_FILE\n`);
      await writeFile(join(repo, '파일.txt'), 'NON_ASCII_CONTENT\n');
      await writeFile(join(repo, 'blob.bin'), Buffer.from([1, 0, 2]));

      const diff = await computeGitDiff(repo, ['new-dir/', 'renamed.txt']);
      expect(diff.patchTruncated).toBe(false);
      expect(diff.patchText).toContain('TAIL_OF_BIG_FILE');
      expect(diff.patchText).toContain('NON_ASCII_CONTENT');
      expect(binaryFilesIn(diff.patchText!)).toEqual(['blob.bin']);
      expect(diff.protectedPathsTouched.sort()).toEqual(['new-dir/big.txt', 'renamed.txt']);

      await writeFile(join(repo, 'huge.txt'), 'y'.repeat(5_100_000));
      expect((await computeGitDiff(repo)).patchTruncated).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
