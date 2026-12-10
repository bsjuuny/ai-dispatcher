export type ValidationStageName = 'git-diff' | 'typecheck' | 'lint' | 'build' | 'test';

export interface ValidationStageResult {
  stage: ValidationStageName;
  passed: boolean;
  /** No command was configured or detected, so nothing was executed. */
  skipped?: boolean;
  command?: string[];
  exitCode?: number | null;
  durationMs: number;
  outputExcerpt?: string;
}

export interface GitDiffSummary {
  changedFiles: string[];
  addedFiles: string[];
  deletedFiles: string[];
  protectedPathsTouched: string[];
  /** Patch supplied to reviewers that cannot inspect the filesystem. */
  patchText?: string;
  /** Some changed content is missing from `patchText`, so it cannot be fully reviewed. */
  patchTruncated?: boolean;
}

export interface ValidationResult {
  taskId: string;
  passed: boolean;
  stages: ValidationStageResult[];
  failedStage?: ValidationStageName;
  gitDiff?: GitDiffSummary;
  fixLoopIterations: number;
  fixLoopExhausted: boolean;
  durationMs: number;
}

export type ValidationStatus = 'passed' | 'failed' | 'not_run';

/**
 * `ValidationResult.passed` only means "nothing failed". A run in which no check
 * command was executed is 'not_run' and must never be presented as verified. The
 * git-diff stage inspects paths only and does not count as a check.
 */
export function validationStatus(result: ValidationResult): ValidationStatus {
  if (!result.passed) return 'failed';
  return result.stages.some((stage) => stage.stage !== 'git-diff' && !stage.skipped) ? 'passed' : 'not_run';
}
