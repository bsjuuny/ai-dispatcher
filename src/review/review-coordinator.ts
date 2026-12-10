import type { DispatcherTask } from '../models/task.js';
import type { GitDiffSummary } from '../models/validation.js';
import type { ReviewFinding, ReviewResult, ReviewVerdict } from '../models/review.js';
import type { ProviderId } from '../models/provider.js';
import type { TaskResult } from '../models/result.js';
import { parseReviewResponse } from './review-schema.js';
import { binaryFilesIn, splitPatch } from './diff-parts.js';

const MAX_PART_BYTES = 200_000;
const DEFAULT_MAX_PARTS = 5;
const VERDICT_ORDER: ReviewVerdict[] = ['approve', 'approve_with_warning', 'request_changes', 'critical'];

const REVIEW_DIMENSIONS = [
  'Correctness',
  'Requirement Compliance',
  'Regression',
  'Security',
  'Concurrency',
  'Null Handling',
  'Error Handling',
  'Resource Leak',
  'Performance',
  'Maintainability',
  'Test Coverage',
  'Unrelated Change',
  'Architecture Consistency',
] as const;

export function buildReviewPrompt(task: DispatcherTask, diff: GitDiffSummary, part?: { index: number; total: number }): string {
  return [
    `You are an independent code reviewer. Review the following change made in response to this task:`,
    ``,
    `## Original Task`,
    task.specification.rawDescription,
    ``,
    `## Files Changed`,
    diff.changedFiles.map((f) => `- ${f}`).join('\n') || '(none reported)',
    ``,
    part
      ? `## Patch (part ${part.index} of ${part.total})\nThe other parts are reviewed separately; do not report code as missing only because it is not in this part.`
      : `## Patch`,
    diff.patchText || '(no patch content reported)',
    ``,
    `## Review Dimensions`,
    REVIEW_DIMENSIONS.map((d) => `- ${d}`).join('\n'),
    ``,
    `Respond with your reasoning, then end with EXACTLY ONE fenced json block matching this shape:`,
    '```json',
    JSON.stringify(
      {
        verdict: 'approve | approve_with_warning | request_changes | critical',
        findings: [
          {
            severity: 'info | warning | error | critical',
            file: 'optional path',
            line: 'optional number',
            category: 'short category name',
            message: 'what is wrong and why',
            recommendation: 'optional suggested fix',
          },
        ],
      },
      null,
      2,
    ),
    '```',
  ].join('\n');
}

export interface RunReviewOptions {
  task: DispatcherTask;
  implementer: ProviderId;
  reviewer: ProviderId;
  independentReview: boolean;
  diff: GitDiffSummary;
  cycle: number;
  dispatchReview: (reviewPromptText: string) => Promise<TaskResult>;
  /** Most reviewer calls one review may make for a large patch. */
  maxParts?: number;
  maxPartBytes?: number;
}

/**
 * `independentReview` is recorded explicitly (spec section 59) rather than assumed -
 * when only one provider is Ready, the caller passes independentReview: false and
 * uses the same provider as both implementer and reviewer (self-review), which is
 * strictly worse but better than blocking entirely.
 */
export async function runReview(options: RunReviewOptions): Promise<ReviewResult> {
  const startedAt = Date.now();
  const patch = options.diff.patchText ?? '';
  const parts = splitPatch(patch, options.maxPartBytes ?? MAX_PART_BYTES);
  const maxParts = options.maxParts ?? DEFAULT_MAX_PARTS;
  const base = () => ({
    taskId: options.task.id,
    reviewer: options.reviewer,
    implementer: options.implementer,
    independentReview: options.independentReview,
    cycle: options.cycle,
    durationMs: Date.now() - startedAt,
  });

  // Reviewing a fraction and reporting its verdict would approve unseen content.
  if (options.diff.patchTruncated || parts.length > maxParts) {
    const why = options.diff.patchTruncated
      ? 'some changed content could not be included in the patch'
      : `the patch needs ${parts.length} parts and review.maxDiffParts is ${maxParts}`;
    return {
      ...base(),
      verdict: 'critical',
      incomplete: true,
      parts: 0,
      findings: [{ severity: 'critical', category: 'review-incomplete', message: `Review not performed: ${why}.` }],
    };
  }

  let verdict: ReviewVerdict = 'approve';
  const findings: ReviewFinding[] = [];
  for (const [index, patchText] of parts.entries()) {
    const part = parts.length > 1 ? { index: index + 1, total: parts.length } : undefined;
    const result = await options.dispatchReview(buildReviewPrompt(options.task, { ...options.diff, patchText }, part));

    // The reviewer's dispatch can fail outright (provider error, timeout, ...) rather
    // than merely return a badly-formatted response - found live (2026-08-22) when the
    // configured Codex CLI couldn't run at all (unsupported model), yet the review step
    // silently reported approve_with_warning because result.text was empty, same as a
    // real reviewer's formatting slip. Treated the same, a fully-broken reviewer would
    // let any change through review, defeating the whole point of the safety gate once
    // safety.autoApply.enabled is on. A dispatch failure is fail-closed here (verdict
    // 'critical', which hasBlockingFindings() below already treats as blocking) instead
    // of being routed into parseReviewResponse()'s "assume it's just unparseable text"
    // fallback, which exists for the different case of a reviewer that DID run.
    if (result.status !== 'success' && result.status !== 'success_with_warning') {
      return {
        ...base(),
        verdict: 'critical',
        parts: index,
        findings: [
          ...findings,
          {
            severity: 'critical',
            category: 'review-execution-failed',
            message: `Reviewer (${options.reviewer}) failed to execute (status=${result.status}): ${result.error?.message ?? 'no error detail'}`,
          },
        ],
      };
    }

    const parsed = parseReviewResponse(result.text ?? result.summary ?? '');
    if (VERDICT_ORDER.indexOf(parsed.verdict) > VERDICT_ORDER.indexOf(verdict)) verdict = parsed.verdict;
    findings.push(...parsed.findings);
  }

  const binary = binaryFilesIn(patch);
  if (binary.length > 0) {
    findings.push({
      severity: 'warning',
      category: 'review-not-covered',
      message: `Binary content was not reviewed: ${binary.join(', ')}`,
    });
  }

  return { ...base(), verdict, findings, parts: parts.length };
}

export function hasBlockingFindings(review: ReviewResult): boolean {
  return review.verdict === 'request_changes' || review.verdict === 'critical';
}
