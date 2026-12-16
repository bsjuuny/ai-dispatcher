import { findProtectedPaths } from '../safety/protected-paths.js';
import { DispatcherError } from '../models/error.js';
import { runProcess } from '../process/process-runner.js';
import type { ProcessExecutor } from './herdr-adapter.js';
import { PrivacyGate } from './privacy-gate.js';
import { requirePrivacyPass } from './privacy-policy.js';

export interface PullRequestInfo {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
}

export interface CiCheck {
  name: string;
  state: string;
  bucket: 'pass' | 'fail' | 'pending' | 'cancel' | 'skipping' | string;
  link?: string;
}

export interface CreatePullRequestInput {
  taskId: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
}

export class GitHubManager {
  constructor(
    private readonly projectRoot: string,
    private readonly execute: ProcessExecutor = runProcess,
  ) {}

  async assertAuthenticated(): Promise<void> {
    const outcome = await this.command('gh', ['auth', 'status'], 15_000);
    if (outcome.exitCode !== 0) {
      throw error('GITHUB_NOT_AUTHENTICATED', outcome.stderr || outcome.stdout, false);
    }
  }

  async commitIntegration(taskId: string, title: string): Promise<string> {
    const branch = await this.currentBranch();
    this.assertTaskBranch(taskId, branch);
    const status = await this.git(['status', '--porcelain']);
    if (status.stdout.trim()) {
      await this.requireGit(['add', '--all']);
      const message = conventionalTitle(title);
      requirePrivacyPass(await new PrivacyGate(this.projectRoot, this.execute).staged(message));
      await this.requireGit(['commit', '-m', message], 60_000);
    }
    return (await this.requireGit(['rev-parse', 'HEAD'])).stdout.trim();
  }

  async pushIntegration(taskId: string, expectedRevision?: string): Promise<string> {
    const branch = await this.currentBranch();
    this.assertTaskBranch(taskId, branch);
    const tip = await new PrivacyGate(this.projectRoot, this.execute).integration(branch, expectedRevision);
    const outcome = await this.git(['push', '--no-follow-tags', 'origin', tip + ':refs/heads/' + branch], 120_000);
    if (outcome.exitCode !== 0 || outcome.timedOut) {
      throw error('GIT_COMMAND_FAILED', 'Push failed. Verify the target and Git hook status locally.', false);
    }
    // 해시로 고정해 전송한 뒤 기존 브랜치 추적 설정을 복원한다.
    const tracking = await this.git(['branch', '--set-upstream-to=origin/' + branch, branch]);
    if (tracking.exitCode !== 0) return 'Pushed. Upstream tracking could not be configured.';
    return outcome.stdout.trim();
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequestInfo> {
    this.assertTaskBranch(input.taskId, input.branch);
    if (isProtectedBranch(input.branch)) {
      throw error('SAFETY_POLICY_VIOLATION', `Refusing to create a PR from protected branch ${input.branch}.`, false);
    }
    const title = conventionalTitle(input.title);
    requirePrivacyPass(await new PrivacyGate(this.projectRoot, this.execute).message([input.branch, input.baseBranch, title, input.body].join('\n')));
    await this.assertAuthenticated();
    const create = await this.command('gh', [
      'pr', 'create', '--base', input.baseBranch, '--head', input.branch,
      '--title', title, '--body', input.body,
    ], 60_000);
    if (create.exitCode !== 0) throw error('PR_CREATION_FAILED', create.stderr || create.stdout, true);
    return this.pullRequest(input.branch);
  }

  async pullRequest(branch: string): Promise<PullRequestInfo> {
    const outcome = await this.command('gh', [
      'pr', 'view', branch, '--json', 'number,url,state,headRefName,baseRefName,headRefOid',
    ], 30_000);
    if (outcome.exitCode !== 0) throw error('PR_CREATION_FAILED', outcome.stderr || outcome.stdout, true);
    return parsePullRequest(parseJson<unknown>(outcome.stdout, 'GitHub PR response'));
  }

  async requiredChecks(branch: string): Promise<CiCheck[]> {
    const outcome = await this.command('gh', [
      'pr', 'checks', branch, '--required', '--json', 'name,state,bucket,link',
    ], 30_000);
    return parseChecksOutcome(outcome);
  }

  async waitForRequiredChecks(branch: string, timeoutMs: number): Promise<CiCheck[]> {
    const outcome = await this.command('gh', [
      'pr', 'checks', branch, '--required', '--watch', '--interval', '10', '--json', 'name,state,bucket,link',
    ], timeoutMs);
    if (outcome.timedOut) {
      throw error('CI_CHECK_PENDING', `Required checks did not finish within ${timeoutMs}ms.`, true);
    }
    return parseChecksOutcome(outcome);
  }

  async verifiedPullRequest(branch: string, expectedRevision: string, expectedBase?: string): Promise<PullRequestInfo> {
    const pullRequest = await this.pullRequest(branch);
    if (
      pullRequest.headRefName !== branch ||
      pullRequest.headRefOid !== expectedRevision ||
      (expectedBase && pullRequest.baseRefName !== expectedBase)
    ) {
      throw error('SAFETY_POLICY_VIOLATION', 'Pull request head, base, or reviewed revision changed after verification.', false);
    }
    return pullRequest;
  }

  async mergeAfterHumanApproval(taskId: string, branch: string, expectedRevision: string, expectedBase?: string): Promise<void> {
    this.assertTaskBranch(taskId, branch);
    const current = await this.verifiedPullRequest(branch, expectedRevision, expectedBase);
    if (current.state === 'MERGED') return;
    if (current.state !== 'OPEN') {
      throw error('SAFETY_POLICY_VIOLATION', `Pull request is not open or already verified as merged: ${current.state}.`, false);
    }
    const checks = await this.requiredChecks(branch);
    const failed = checks.filter((check) => check.bucket === 'fail' || check.bucket === 'cancel');
    if (failed.length > 0) {
      throw error('CI_CHECK_FAILED', `Required checks failed: ${failed.map((check) => check.name).join(', ')}`, false);
    }
    const pending = checks.filter((check) => check.bucket !== 'pass' && check.bucket !== 'skipping');
    if (pending.length > 0) {
      throw error('CI_CHECK_PENDING', `Required checks are not complete: ${pending.map((check) => check.name).join(', ')}`, true);
    }
    const pullRequest = await this.verifiedPullRequest(branch, expectedRevision, expectedBase);
    if (pullRequest.state !== 'OPEN') {
      throw error('SAFETY_POLICY_VIOLATION', 'Pull request state changed after CI verification.', false);
    }
    const outcome = await this.command('gh', ['pr', 'merge', branch, '--merge', '--match-head-commit', expectedRevision], 60_000);
    if (outcome.exitCode !== 0) throw error('CI_CHECK_FAILED', outcome.stderr || outcome.stdout, false);
    const merged = await this.pullRequest(branch);
    if (merged.state !== 'MERGED' || merged.headRefOid !== expectedRevision || merged.headRefName !== branch) {
      throw error('CI_CHECK_FAILED', 'GitHub did not confirm the reviewed pull request revision as merged.', true);
    }
  }

  static permitsAutoMerge(changedFiles: string[], protectedGlobs: string[]): boolean {
    return findProtectedPaths(changedFiles, protectedGlobs).length === 0;
  }

  private async currentBranch(): Promise<string> {
    return (await this.requireGit(['branch', '--show-current'])).stdout.trim();
  }

  private assertTaskBranch(taskId: string, branch: string): void {
    if (isProtectedBranch(branch) || branch !== `ai/${taskId}/integration`) {
      throw error('SAFETY_POLICY_VIOLATION', 'Expected the task integration branch.', false);
    }
  }

  private async requireGit(args: string[], timeoutMs = 30_000) {
    const outcome = await this.git(args, timeoutMs);
    if (outcome.exitCode !== 0) throw error('GIT_COMMAND_FAILED', outcome.stderr || outcome.stdout, true);
    return outcome;
  }

  private git(args: string[], timeoutMs = 30_000) {
    if (args.includes('--force') || args.includes('-f')) {
      throw error('SAFETY_POLICY_VIOLATION', 'Force push is prohibited.', false);
    }
    return this.command('git', args, timeoutMs);
  }

  private command(file: string, args: string[], timeoutMs: number) {
    return this.execute({ file, args, cwd: this.projectRoot, timeoutMs });
  }
}

function conventionalTitle(title: string): string {
  const trimmed = title.trim().replace(/[\r\n]+/g, ' ');
  return /^(feat|fix|docs|refactor|test|chore|perf|build|ci)(\(.+\))?!?: /i.test(trimmed)
    ? trimmed.slice(0, 120)
    : `feat: ${trimmed}`.slice(0, 120);
}

function isProtectedBranch(branch: string): boolean {
  return branch === 'main' || branch === 'master';
}

function parseJson<T>(source: string, label: string): T {
  try {
    return JSON.parse(source) as T;
  } catch (cause) {
    throw error('CI_CHECK_FAILED', `${label} is invalid JSON: ${(cause as Error).message}`, true);
  }
}

function parseCheck(value: unknown): CiCheck {
  if (!value || typeof value !== 'object') throw error('CI_CHECK_FAILED', 'Invalid GitHub check entry.', true);
  const check = value as Record<string, unknown>;
  if (typeof check['name'] !== 'string' || typeof check['state'] !== 'string' || typeof check['bucket'] !== 'string') {
    throw error('CI_CHECK_FAILED', 'GitHub check entry is missing name, state, or bucket.', true);
  }
  return {
    name: check['name'],
    state: check['state'],
    bucket: check['bucket'],
    link: typeof check['link'] === 'string' ? check['link'] : undefined,
  };
}

function parsePullRequest(value: unknown): PullRequestInfo {
  if (!value || typeof value !== 'object') throw error('PR_CREATION_FAILED', 'Invalid GitHub pull request response.', true);
  const pullRequest = value as Record<string, unknown>;
  if (
    typeof pullRequest['number'] !== 'number' || typeof pullRequest['url'] !== 'string' ||
    typeof pullRequest['state'] !== 'string' || typeof pullRequest['headRefName'] !== 'string' ||
    typeof pullRequest['baseRefName'] !== 'string' || typeof pullRequest['headRefOid'] !== 'string'
  ) throw error('PR_CREATION_FAILED', 'GitHub pull request response is missing required fields.', true);
  return pullRequest as unknown as PullRequestInfo;
}

function parseChecksOutcome(outcome: Awaited<ReturnType<ProcessExecutor>>): CiCheck[] {
  const source = outcome.stdout.trim();
  if (source) {
    try {
      const checks = JSON.parse(source) as unknown;
      if (Array.isArray(checks)) return checks.map(parseCheck);
    } catch {
      // The command error below includes stderr/stdout without pretending invalid output is an empty check set.
    }
  }
  if (/no (?:required )?checks? (?:reported|found)/i.test(`${outcome.stderr}\n${outcome.stdout}`)) return [];
  if (outcome.exitCode === 0 && !source) return [];
  throw error('CI_CHECK_FAILED', outcome.stderr || outcome.stdout || `GitHub checks exited with code ${outcome.exitCode}.`, true);
}

function error(
  code: 'GITHUB_NOT_AUTHENTICATED' | 'PR_CREATION_FAILED' | 'CI_CHECK_FAILED' | 'CI_CHECK_PENDING' | 'GIT_COMMAND_FAILED' | 'SAFETY_POLICY_VIOLATION',
  message: string,
  retryable: boolean,
): DispatcherError {
  return new DispatcherError({ code, message: message.trim() || code, retryable });
}
