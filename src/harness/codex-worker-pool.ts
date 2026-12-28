import type { AgentRuntime } from './agent-runtime.js';
import { isDispatcherError } from '../models/error.js';
import { DATA_NOTICE, dataBlock } from '../safety/data-block.js';
import { DagScheduler, type DagTask, type DagTaskSnapshot } from './dag-scheduler.js';

export interface CodexWorkAssignment {
  task: DagTask;
  workerName: string;
  runtimeKey: string;
  workingDirectory: string;
}

export interface CodexWorkerPoolResult {
  tasks: DagTaskSnapshot[];
  succeeded: boolean;
  maxParallelObserved: number;
}

export class CodexWorkerPool {
  constructor(private readonly runtime: AgentRuntime) {}

  async execute(input: {
    tasks: DagTask[];
    workerCount: number;
    timeoutMs: number;
    resolveWorkingDirectory: (task: DagTask) => string | Promise<string>;
    onTaskSucceeded?: (assignment: CodexWorkAssignment) => void | Promise<void>;
    onUpdate?: (tasks: DagTaskSnapshot[]) => void;
    completedTaskIds?: string[];
  }): Promise<CodexWorkerPoolResult> {
    const scheduler = new DagScheduler(input.tasks, input.completedTaskIds);
    let maxParallelObserved = 0;
    let fatalError: unknown;
    while (!scheduler.isComplete()) {
      const ready = scheduler.ready(input.workerCount);
      if (ready.length === 0) break;
      maxParallelObserved = Math.max(maxParallelObserved, ready.length);
      await Promise.all(
        ready.map(async (task, index) => {
          const workerName = `codex-${index + 1}`;
          const runtimeKey = `${workerName}-${task.id}`;
          scheduler.start(task.id, workerName);
          input.onUpdate?.(scheduler.snapshot());
          try {
            const workingDirectory = await input.resolveWorkingDirectory(task);
            await this.runtime.run({
              name: workerName,
              runtimeKey,
              kind: 'codex',
              workingDirectory,
              timeoutMs: input.timeoutMs,
              prompt: buildCodexPrompt(task),
            });
            await input.onTaskSucceeded?.({ task, workerName, runtimeKey, workingDirectory });
            scheduler.succeed(task.id);
          } catch (cause) {
            scheduler.fail(task.id, cause instanceof Error ? cause.message : String(cause));
            if (isDispatcherError(cause) && !cause.retryable) fatalError ??= cause;
          }
          input.onUpdate?.(scheduler.snapshot());
        }),
      );
      if (fatalError) throw fatalError;
    }
    return {
      tasks: scheduler.snapshot(),
      succeeded: !scheduler.hasFailures() && scheduler.isComplete(),
      maxParallelObserved,
    };
  }
}

function buildCodexPrompt(task: DagTask): string {
  return [
    `Implement DAG task ${task.id}.`,
    dataBlock('subtask', [
      `Title: ${task.title}`,
      task.description,
      `Expected files: ${task.files.length ? task.files.join(', ') : 'discover the minimal relevant files'}`,
    ].join('\n')),
    DATA_NOTICE,
    'Work only in this assigned worktree. Do not change architecture decisions, disable tests, or make unrelated changes.',
    'Add or update tests appropriate to this subtask and report the commands run.',
  ].join('\n');
}
