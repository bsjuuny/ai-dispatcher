import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { scrubSecrets } from '../logging/redaction.js';
import { DispatcherError, isDispatcherError } from '../models/error.js';
import type { HarnessConfig } from './config.js';

export type UsageSource = 'ACTUAL' | 'ESTIMATED' | 'UNAVAILABLE';
export type BillingMode = 'SUBSCRIPTION' | 'API' | 'UNKNOWN';
export type AgentProvider = 'claude' | 'codex' | 'jev';

export interface AgentCallRecord {
  callId: string;
  taskId: string;
  agent: string;
  provider: AgentProvider;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'success' | 'failed' | 'blocked' | 'timeout';
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  actualCost?: number;
  source: UsageSource;
  billingMode: BillingMode;
}

export interface ActiveAgentCall {
  callId: string;
  taskId: string;
  agent: string;
  provider: AgentProvider;
  startedAt: string;
  leaseExpiresAt: string;
}

export interface AgentCallLimits {
  providerMax: number;
  agentMax?: number;
}

export interface AgentLastStatus {
  agent: string;
  status: AgentCallRecord['status'];
  finishedAt: string;
}

export interface AgentUsageSummary {
  taskId: string;
  totalCalls: number;
  totalDurationMs: number;
  claudeCalls: number;
  codexCalls: number;
  jevCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  actualCost: number | null;
}

export interface AgentUsageWindow {
  calls: number;
  durationMs: number;
  claudeCalls: number;
  codexCalls: number;
  jevCalls: number;
  actualCost: number | null;
}

export type TraceSpanKind = 'workflow' | 'phase' | 'operation' | 'agent';
export type TraceSpanStatus = 'running' | 'success' | 'failed' | 'blocked' | 'timeout';

export interface TraceSpanRecord {
  spanId: string;
  taskId: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  status: TraceSpanStatus;
  reasonCode?: string;
  attributes: Record<string, string | number | boolean | null>;
}

export interface TraceSpanHandle {
  spanId: string;
  taskId: string;
  parentSpanId?: string;
  kind: TraceSpanKind;
  name: string;
  startedAt: string;
  startedMs: number;
  attributes: TraceSpanRecord['attributes'];
}

export interface HarnessTelemetryStore {
  recordAgentCall(record: AgentCallRecord): void;
  reserveAgentCall(call: ActiveAgentCall, limits: AgentCallLimits): boolean;
  completeAgentCall(record: AgentCallRecord): void;
  getActiveAgentCalls(taskId?: string, now?: string): ActiveAgentCall[];
  getAgentUsageSummary(taskId: string): AgentUsageSummary;
  getLatestAgentStatuses(): AgentLastStatus[];
  getAgentUsageSince(since: string): AgentUsageWindow;
  startTraceSpan(record: TraceSpanRecord): void;
  finishTraceSpan(record: TraceSpanRecord): void;
  getTraceTimeline(taskId: string, now?: string): TraceSpanRecord[];
}

export class TelemetryManager {
  private readonly traceContext = new AsyncLocalStorage<{ taskId: string; spanId: string }>();

  constructor(
    private readonly store: HarnessTelemetryStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(taskId: string, agent: string, provider: AgentProvider): AgentCallHandle {
    return this.reserve(taskId, agent, provider, { providerMax: Number.POSITIVE_INFINITY }, provider === 'jev' ? 10 : 65);
  }

  startSpan(
    taskId: string,
    name: string,
    kind: TraceSpanKind,
    attributes: TraceSpanRecord['attributes'] = {},
  ): TraceSpanHandle {
    const started = this.now();
    const context = this.traceContext.getStore();
    const handle: TraceSpanHandle = {
      spanId: randomUUID(),
      taskId,
      parentSpanId: context?.taskId === taskId ? context.spanId : undefined,
      kind,
      name,
      startedAt: started.toISOString(),
      startedMs: started.getTime(),
      attributes: sanitizeAttributes(attributes),
    };
    this.store.startTraceSpan({
      spanId: handle.spanId,
      taskId,
      parentSpanId: handle.parentSpanId,
      kind,
      name,
      startedAt: handle.startedAt,
      status: 'running',
      attributes: handle.attributes,
    });
    return handle;
  }

  finishSpan(
    handle: TraceSpanHandle,
    status: Exclude<TraceSpanStatus, 'running'>,
    options: { reasonCode?: string; attributes?: TraceSpanRecord['attributes'] } = {},
  ): TraceSpanRecord {
    const finished = this.now();
    const record: TraceSpanRecord = {
      spanId: handle.spanId,
      taskId: handle.taskId,
      parentSpanId: handle.parentSpanId,
      kind: handle.kind,
      name: handle.name,
      startedAt: handle.startedAt,
      finishedAt: finished.toISOString(),
      durationMs: Math.max(0, finished.getTime() - handle.startedMs),
      status,
      reasonCode: options.reasonCode,
      attributes: sanitizeAttributes({ ...handle.attributes, ...(options.attributes ?? {}) }),
    };
    this.store.finishTraceSpan(record);
    return record;
  }

  async trace<T>(
    taskId: string,
    name: string,
    kind: TraceSpanKind,
    attributes: TraceSpanRecord['attributes'],
    action: () => Promise<T>,
    classifyResult?: (result: T) => {
      status: Exclude<TraceSpanStatus, 'running'>;
      reasonCode?: string;
      attributes?: TraceSpanRecord['attributes'];
    },
  ): Promise<T> {
    const handle = this.startSpan(taskId, name, kind, attributes);
    return this.traceContext.run({ taskId, spanId: handle.spanId }, async () => {
      let result: T;
      try {
        result = await action();
      } catch (cause) {
        const reasonCode = isDispatcherError(cause) ? cause.code : 'INTERNAL_LOGIC_ERROR';
        this.tryFinishSpan(handle, traceFailureStatus(reasonCode), { reasonCode });
        throw cause;
      }
      const completion = classifyResult?.(result) ?? { status: 'success' as const };
      this.tryFinishSpan(handle, completion.status, completion);
      return result;
    });
  }

  timeline(taskId: string): TraceSpanRecord[] {
    return this.store.getTraceTimeline(taskId, this.now().toISOString());
  }

  startWithBudget(
    taskId: string,
    agent: string,
    provider: AgentProvider,
    budget: HarnessConfig['budget'],
  ): AgentCallHandle {
    const providerMax = provider === 'codex'
      ? budget.codex.max_calls
      : provider === 'claude'
        ? budget.claude.max_calls
        : Number.POSITIVE_INFINITY;
    const agentMax = agent === 'claude-specialist' ? budget.specialist.max_calls : undefined;
    return this.reserve(taskId, agent, provider, { providerMax, agentMax }, budget.task.max_duration_minutes + 5);
  }

  active(taskId?: string): ActiveAgentCall[] {
    return this.store.getActiveAgentCalls(taskId, this.now().toISOString());
  }

  private reserve(
    taskId: string,
    agent: string,
    provider: AgentProvider,
    limits: AgentCallLimits,
    leaseMinutes: number,
  ): AgentCallHandle {
    const started = this.now();
    const handle = {
      callId: randomUUID(),
      taskId,
      agent,
      provider,
      startedAt: started.toISOString(),
      leaseExpiresAt: new Date(started.getTime() + leaseMinutes * 60_000).toISOString(),
      startedMs: started.getTime(),
    };
    if (!this.store.reserveAgentCall(handle, limits)) {
      throw new DispatcherError({
        code: 'BUDGET_EXCEEDED',
        message: `${agent} call budget exhausted.`,
        retryable: false,
        taskId,
      });
    }
    const context = this.traceContext.getStore();
    this.store.startTraceSpan({
      spanId: handle.callId,
      taskId,
      parentSpanId: context?.taskId === taskId ? context.spanId : undefined,
      kind: 'agent',
      name: agent,
      startedAt: handle.startedAt,
      status: 'running',
      attributes: { agent, provider },
    });
    return handle;
  }

  finish(
    handle: AgentCallHandle,
    input: Omit<AgentCallRecord, 'callId' | 'taskId' | 'agent' | 'provider' | 'startedAt' | 'finishedAt' | 'durationMs'>,
  ): AgentCallRecord {
    const finished = this.now();
    const record: AgentCallRecord = {
      callId: handle.callId,
      taskId: handle.taskId,
      agent: handle.agent,
      provider: handle.provider,
      startedAt: handle.startedAt,
      finishedAt: finished.toISOString(),
      durationMs: Math.max(0, finished.getTime() - handle.startedMs),
      ...input,
    };
    this.store.completeAgentCall(record);
    this.store.finishTraceSpan({
      spanId: handle.callId,
      taskId: handle.taskId,
      kind: 'agent',
      name: handle.agent,
      startedAt: handle.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.durationMs,
      status: input.status === 'timeout' ? 'timeout' : input.status,
      reasonCode: input.status === 'success' ? undefined : `AGENT_${input.status.toUpperCase()}`,
      attributes: {
        agent: handle.agent,
        provider: handle.provider,
        source: input.source,
        billingMode: input.billingMode,
      },
    });
    return record;
  }

  summary(taskId: string): AgentUsageSummary {
    return this.store.getAgentUsageSummary(taskId);
  }

  latestStatuses(): AgentLastStatus[] {
    return this.store.getLatestAgentStatuses();
  }

  totalsSince(since: Date): AgentUsageWindow {
    return this.store.getAgentUsageSince(since.toISOString());
  }

  private tryFinishSpan(
    handle: TraceSpanHandle,
    status: Exclude<TraceSpanStatus, 'running'>,
    options: { reasonCode?: string; attributes?: TraceSpanRecord['attributes'] } = {},
  ): void {
    try {
      this.finishSpan(handle, status, options);
    } catch {
      // Trace finalization must never replace the workflow's real result or error.
    }
  }
}

export interface AgentCallHandle {
  callId: string;
  taskId: string;
  agent: string;
  provider: AgentProvider;
  startedAt: string;
  startedMs: number;
}

export function checkCallBudget(
  provider: AgentProvider,
  summary: AgentUsageSummary,
  budget: HarnessConfig['budget'],
): { allowed: boolean; reason?: string } {
  const used = provider === 'codex' ? summary.codexCalls : provider === 'jev' ? summary.jevCalls : summary.claudeCalls;
  const limit = provider === 'codex' ? budget.codex.max_calls : provider === 'claude' ? budget.claude.max_calls : Number.POSITIVE_INFINITY;
  return used < limit ? { allowed: true } : { allowed: false, reason: `${provider} call budget exhausted (${used}/${limit}).` };
}

function traceFailureStatus(reasonCode: string): Exclude<TraceSpanStatus, 'running'> {
  if (reasonCode.includes('TIMEOUT')) return 'timeout';
  if (reasonCode.includes('BLOCKED') || reasonCode === 'BUDGET_EXCEEDED') return 'blocked';
  return 'failed';
}

function sanitizeAttributes(attributes: TraceSpanRecord['attributes']): TraceSpanRecord['attributes'] {
  const sanitized: TraceSpanRecord['attributes'] = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) continue;
    if (typeof value === 'string') sanitized[key] = scrubSecrets(value).slice(0, 256);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) sanitized[key] = value;
  }
  return sanitized;
}
