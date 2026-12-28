import { DispatcherError, isDispatcherError } from '../models/error.js';
import { loadUserTrust } from '../config/user-trust.js';
import type { HerdrAdapter, HerdrAgentKind } from './herdr-adapter.js';

export interface HarnessAgentRequest {
  name: string;
  runtimeKey?: string;
  kind: HerdrAgentKind;
  workingDirectory: string;
  prompt: string;
  timeoutMs: number;
  nativeArgs?: string[];
}

export interface HarnessAgentResult {
  name: string;
  state: 'idle' | 'working' | 'blocked' | 'done' | 'failed' | 'unknown';
  output: string;
  workspaceId: string;
  paneId: string;
}

export interface AgentRuntime {
  run(request: HarnessAgentRequest): Promise<HarnessAgentResult>;
}

/**
 * Permission flags per role. Every Claude role (architect, reviewer, specialist)
 * only reads; every Codex role writes inside its worktree and never escalates.
 * Flag names match the providers/claude and providers/codex command builders.
 */
export function roleNativeArgs(kind: HerdrAgentKind): string[] {
  return kind === 'claude' ? ['--permission-mode', 'plan'] : ['-a', 'never', '-s', 'workspace-write'];
}

export class HerdrAgentRuntime implements AgentRuntime {
  constructor(private readonly herdr: HerdrAdapter) {}

  async run(request: HarnessAgentRequest): Promise<HarnessAgentResult> {
    const existing = await this.herdr.findAgent(request.workingDirectory, request.name);
    if (existing) {
      if (existing.state === 'working') {
        const settled = await this.stoppingOnTimeout(request.workingDirectory, existing.paneId ?? 'restored', () =>
          this.herdr.wait(request.workingDirectory, request.name, request.timeoutMs));
        return this.readSettled(request, settled, existing.paneId ?? 'restored');
      }
      return this.promptSettled(request, existing, existing.paneId ?? 'restored');
    }
    const workspace = await this.herdr.createWorkspace(request.workingDirectory, request.name);
    await this.herdr.startAgent(request.workingDirectory, {
      name: request.name,
      kind: request.kind,
      paneId: workspace.rootPaneId,
      timeoutMs: request.timeoutMs,
      nativeArgs: request.nativeArgs ?? (loadUserTrust().agentPermissions === 'restricted' ? roleNativeArgs(request.kind) : undefined),
    });
    return this.promptSettled(request, undefined, workspace.rootPaneId, workspace.workspaceId);
  }

  private async promptSettled(
    request: HarnessAgentRequest,
    existing: Awaited<ReturnType<HerdrAdapter['getAgent']>> | undefined,
    paneId: string,
    workspaceId = paneId.includes(':p') ? paneId.split(':p', 1)[0]! : 'restored',
  ): Promise<HarnessAgentResult> {
    if (existing?.state === 'blocked') {
      throw new DispatcherError({ code: 'AGENT_BLOCKED', message: `${request.name} requires user action.`, retryable: false });
    }
    if (existing && !['idle', 'done'].includes(existing.state)) {
      throw new DispatcherError({ code: 'AGENT_FAILED', message: `${request.name} cannot be resumed from ${existing.state}.`, retryable: true });
    }
    const settled = await this.stoppingOnTimeout(request.workingDirectory, paneId, () => this.herdr.prompt(
      request.workingDirectory,
      request.name,
      request.prompt,
      request.timeoutMs,
    ));
    return this.readSettled(request, settled, paneId, workspaceId);
  }

  /** Ends a named agent by closing its pane. Returns false when it could not be closed. */
  async stop(workingDirectory: string, name: string): Promise<boolean> {
    try {
      const agent = await this.herdr.findAgent(workingDirectory, name);
      if (!agent) return true;
      return agent.paneId ? await this.closePane(workingDirectory, agent.paneId) : false;
    } catch {
      return false;
    }
  }

  /** A timeout ends only the `herdr` command; the agent keeps running until its pane is closed. */
  private async stoppingOnTimeout<T>(workingDirectory: string, paneId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (cause) {
      if (isDispatcherError(cause) && cause.code === 'HERDR_TIMEOUT') await this.closePane(workingDirectory, paneId);
      throw cause;
    }
  }

  private async closePane(workingDirectory: string, paneId: string): Promise<boolean> {
    if (paneId === 'restored') return false;
    try {
      await this.herdr.closePane(workingDirectory, paneId);
      return true;
    } catch {
      return false;
    }
  }

  private async readSettled(
    request: HarnessAgentRequest,
    settled: Awaited<ReturnType<HerdrAdapter['getAgent']>>,
    paneId: string,
    workspaceId = paneId.includes(':p') ? paneId.split(':p', 1)[0]! : 'restored',
  ): Promise<HarnessAgentResult> {
    if (settled.state === 'blocked') {
      throw new DispatcherError({
        code: 'AGENT_BLOCKED',
        message: `${request.name} requires user action.`,
        retryable: false,
      });
    }
    if (settled.state === 'failed') {
      throw new DispatcherError({
        code: 'AGENT_FAILED',
        message: `${request.name} failed.`,
        retryable: true,
      });
    }
    if (settled.state === 'working' || settled.state === 'unknown') {
      // Still running after the wait: stop it so it cannot keep editing or spending.
      if (settled.state === 'working') await this.closePane(request.workingDirectory, paneId);
      throw new DispatcherError({
        code: 'AGENT_FAILED',
        message: `${request.name} did not reach a settled completion state (${settled.state}).`,
        retryable: true,
      });
    }
    const output = await this.herdr.readAgent(request.workingDirectory, request.name);
    return {
      name: request.name,
      state: settled.state,
      output,
      workspaceId,
      paneId,
    };
  }
}
