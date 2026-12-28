import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defaultHarnessStateDbPath, defaultHistoryDbPath, openDatabase } from './db.js';
import { HistoryRepository } from './repository.js';

export interface PruneResult {
  runDirectories: number;
  historyTasks: number;
  harnessTasks: number;
}

/** Counts, and with `apply` removes, finished run records older than `days`. */
export function pruneProject(projectRoot: string, days: number, apply: boolean, now = Date.now()): PruneResult {
  const cutoffMs = now - days * 24 * 60 * 60_000;
  const cutoff = new Date(cutoffMs).toISOString();
  const result: PruneResult = { runDirectories: 0, historyTasks: 0, harnessTasks: 0 };

  const runs = join(projectRoot, '.dispatcher', 'runs');
  if (existsSync(runs)) {
    for (const entry of readdirSync(runs, { withFileTypes: true })) {
      if (!entry.isDirectory() || statSync(join(runs, entry.name)).mtimeMs >= cutoffMs) continue;
      result.runDirectories += 1;
      if (apply) rmSync(join(runs, entry.name), { recursive: true, force: true });
    }
  }

  const historyPath = defaultHistoryDbPath(projectRoot);
  if (existsSync(historyPath)) {
    const db = openDatabase(historyPath);
    try {
      const rows = db.prepare('SELECT task_id FROM tasks WHERE COALESCE(ended_at, started_at) < ?').all(cutoff) as Array<{ task_id: string }>;
      result.historyTasks = rows.length;
      if (apply) {
        for (const { task_id } of rows) {
          db.prepare('DELETE FROM executions WHERE task_id = ?').run(task_id);
          db.prepare('DELETE FROM audit_events WHERE task_id = ?').run(task_id);
          db.prepare('DELETE FROM tasks WHERE task_id = ?').run(task_id);
        }
      }
    } finally {
      db.close();
    }
  }

  const statePath = defaultHarnessStateDbPath(projectRoot);
  if (existsSync(statePath)) {
    const db = openDatabase(statePath);
    try {
      // Unfinished tasks may still be resumed, so only finished ones expire.
      const rows = db.prepare("SELECT task_id FROM harness_tasks WHERE status IN ('COMPLETED', 'ABORTED', 'FAILED') AND updated_at < ?")
        .all(cutoff) as Array<{ task_id: string }>;
      result.harnessTasks = rows.length;
      if (apply) {
        const repository = new HistoryRepository(db);
        for (const { task_id } of rows) {
          repository.delete(task_id);
          if (!/^TASK-[A-Za-z0-9-]+$/.test(task_id)) continue;
          rmSync(join(projectRoot, '.ai-harness', 'artifacts', task_id), { recursive: true, force: true });
          rmSync(join(projectRoot, '.ai-harness', 'logs', task_id), { recursive: true, force: true });
        }
      }
    } finally {
      db.close();
    }
  }
  return result;
}
