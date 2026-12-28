import { z } from 'zod';
import { scrubSecrets } from '../logging/redaction.js';
import { maskOutbound } from '../logging/outbound.js';
import { DispatcherError } from '../models/error.js';
import type { AgentRuntime } from './agent-runtime.js';
import type { QualityGateResult } from './quality-gate.js';
import { DATA_NOTICE, dataBlock } from '../safety/data-block.js';
import { binaryFilesIn, splitPatch } from '../review/diff-parts.js';

// Herdr passes the prompt through argv and rejects anything over 16 KiB.
const MAX_PROMPT_BYTES = 15_000;
const MAX_REQUIREMENT_BYTES = 5_000;
const MAX_FILE_LIST_BYTES = 1_500;
/** Shared by all failing stages, so check output cannot crowd out the diff. */
const MAX_QUALITY_OUTPUT_BYTES = 1_500;

const ReviewSchema = z.object({
  verdict: z.enum(['APPROVE', 'REVISE']),
  issues: z.array(z.object({
    severity: z.enum(['low', 'medium', 'high', 'critical']),
    category: z.enum(['requirement', 'correctness', 'regression', 'security', 'concurrency', 'error-handling', 'maintainability', 'complexity', 'tests', 'unrelated']),
    message: z.string().min(1),
    file: z.string().optional(),
  })).default([]),
});

export interface ReviewCoverage {
  parts: number;
  /** Changed files whose content is not in any part. */
  unreviewedBinaryFiles: string[];
  requirementTruncated: boolean;
}

export type ClaudeReview = z.infer<typeof ReviewSchema> & { coverage?: ReviewCoverage };

/** Routing did not ask for a reviewer. Deliberately not an APPROVE: nobody reviewed the change. */
export interface SkippedReview {
  verdict: 'SKIPPED';
  issues: ClaudeReview['issues'];
  reason: string;
  /** Set when a sensitive change went unreviewed. */
  warning?: string;
}

export type HarnessReview = ClaudeReview | SkippedReview;

export class ClaudeReviewerService {
  constructor(private readonly runtime: AgentRuntime) {}

  /**
   * Reviews the whole diff, in several calls when it does not fit one prompt. If
   * it needs more calls than `maxCalls`, nothing is sent and REVIEW_INCOMPLETE is
   * thrown: a verdict on part of a change is not a review of the change.
   */
  async review(input: {
    requirement: string;
    diff: string;
    changedFiles: string[];
    quality: QualityGateResult;
    workingDirectory: string;
    timeoutMs: number;
    maxCalls?: number;
  }): Promise<ClaudeReview> {
    const requirement = scrubSecrets(input.requirement);
    const clippedRequirement = clip(requirement, MAX_REQUIREMENT_BYTES);
    const failing = input.quality.stages.filter((stage) => stage.outputExcerpt !== undefined).length;
    const excerptBytes = Math.floor(MAX_QUALITY_OUTPUT_BYTES / Math.max(failing, 1));
    const quality = {
      passed: input.quality.passed,
      stages: input.quality.stages.map((stage) => ({
        stage: stage.stage,
        status: stage.status,
        output: stage.outputExcerpt === undefined ? undefined : clip(stage.outputExcerpt, excerptBytes),
      })),
    };
    // Masked before splitting: masking can make text longer than it was.
    const head = maskOutbound([
      'You are the independent Claude Reviewer. Do not modify files.',
      'Return only JSON: {"verdict":"APPROVE|REVISE","issues":[{"severity":"low|medium|high|critical","category":"requirement|correctness|regression|security|concurrency|error-handling|maintainability|complexity|tests|unrelated","message":string,"file"?:string}]}',
      'Review requirement coverage, correctness, regression risk, security, concurrency, error handling, maintainability, unnecessary complexity, missing tests, and unrelated changes.',
      `Requirement: ${clippedRequirement}${clippedRequirement === requirement ? '' : ' [requirement truncated]'}`,
      `Changed files (${input.changedFiles.length}): ${fileList(input.changedFiles)}`,
      `Quality:\n${dataBlock('check-output', JSON.stringify(quality))}`,
      DATA_NOTICE,
    ].join('\n'));

    const diff = maskOutbound(input.diff);
    // 400 bytes are reserved for the part notice and labels.
    const parts = splitPatch(diff, MAX_PROMPT_BYTES - Buffer.byteLength(head) - 400);
    if (parts.length > 1 && input.maxCalls !== undefined && parts.length > input.maxCalls) {
      throw new DispatcherError({
        code: 'REVIEW_INCOMPLETE',
        message: `Review incomplete: the diff needs ${parts.length} reviewer calls but only ${Math.max(input.maxCalls, 0)} Claude calls remain (budget.claude.max_calls). Nothing was reviewed or committed.`,
        retryable: false,
      });
    }

    let verdict: ClaudeReview['verdict'] = 'APPROVE';
    const issues: ClaudeReview['issues'] = [];
    for (const [index, part] of parts.entries()) {
      const notice = parts.length > 1
        ? `This is part ${index + 1} of ${parts.length} of one diff. Do not report code as missing only because it is in another part.\n`
        : '';
      const result = await this.runtime.run({
        name: 'claude-reviewer',
        // A separate session per extra part keeps one answer from being read as another's.
        runtimeKey: index === 0 ? undefined : `claude-reviewer-part-${index + 1}`,
        kind: 'claude',
        workingDirectory: input.workingDirectory,
        timeoutMs: input.timeoutMs,
        prompt: `${head}\n${notice}Diff:\n${dataBlock('diff', part)}`,
      });
      const review = parseReview(result.output);
      if (review.verdict === 'REVISE') verdict = 'REVISE';
      issues.push(...review.issues);
    }
    return {
      verdict,
      issues,
      coverage: {
        parts: parts.length,
        unreviewedBinaryFiles: binaryFilesIn(diff),
        requirementTruncated: clippedRequirement !== requirement,
      },
    };
  }
}

function clip(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  // A character cut in half decodes to U+FFFD; drop it.
  return Buffer.from(text).subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

function fileList(files: string[]): string {
  let shown = 0;
  let bytes = 2;
  while (shown < files.length) {
    bytes += Buffer.byteLength(JSON.stringify(files[shown])) + 1;
    if (bytes > MAX_FILE_LIST_BYTES) break;
    shown += 1;
  }
  const rest = files.length - shown;
  return `${JSON.stringify(files.slice(0, shown))}${rest > 0 ? ` (+${rest} more; every file appears in the diff)` : ''}`;
}

export function parseReview(screen: string): ClaudeReview {
  // The screen may still show the prompt; JSON quoted inside its data blocks is not the answer.
  const echoed = screen.lastIndexOf('<<<END_DATA>>>');
  let output = echoed < 0 ? screen : screen.slice(echoed + '<<<END_DATA>>>'.length);
  // A block that opens and never closes is the prompt still on screen, not an answer.
  if (/<<<BEGIN_DATA [\w-]+>>>/.test(output)) output = '';
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  try {
    if (start < 0 || end <= start) throw new Error('No JSON object found.');
    const review = ReviewSchema.parse(JSON.parse(output.slice(start, end + 1)));
    if (review.verdict === 'REVISE' && review.issues.length === 0) throw new Error('REVISE requires actionable issues.');
    return review;
  } catch (cause) {
    throw new DispatcherError({
      code: 'AGENT_OUTPUT_INVALID',
      message: `Claude reviewer returned invalid output: ${(cause as Error).message}`,
      cause,
      retryable: true,
    });
  }
}
