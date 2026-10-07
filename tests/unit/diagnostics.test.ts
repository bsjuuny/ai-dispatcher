import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportDiagnosticBundle } from '../../src/harness/diagnostics.js';
import { parseHarnessConfig } from '../../src/harness/config.js';
import { openDatabase } from '../../src/history/db.js';
import { HistoryRepository } from '../../src/history/repository.js';
import { HarnessTaskManager } from '../../src/harness/task-manager.js';

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('diagnostic bundle', () => {
  it('exports bounded operational evidence without raw requests, secrets, or the project-root path', async () => {
    root = await mkdtemp(join(tmpdir(), 'ai-harness-diagnostics-'));
    const history = new HistoryRepository(openDatabase(':memory:'));
    const task = new HarnessTaskManager(history, 2).create('private customer request', root);
    const result = await exportDiagnosticBundle({
      projectRoot: root,
      task,
      timeline: [],
      usage: {
        taskId: task.id,
        totalCalls: 0,
        totalDurationMs: 0,
        claudeCalls: 0,
        codexCalls: 0,
        jevCalls: 0,
        inputTokens: null,
        outputTokens: null,
        cachedTokens: null,
        actualCost: null,
      },
      config: parseHarnessConfig({}),
      logs: 'Authorization: Bearer secret-value-that-must-not-survive',
    });

    const content = await readFile(result.path, 'utf8');
    expect(content).toContain('[REDACTED]');
    expect(content).not.toContain('private customer request');
    expect(content).not.toContain('secret-value-that-must-not-survive');
    expect(content).not.toContain(root.replaceAll('\\', '\\\\'));
    expect(JSON.parse(content).privacy).toMatchObject({ rawRequestIncluded: false, environmentValuesIncluded: false });
  });

  it('rejects an output path outside the project root', async () => {
    root = await mkdtemp(join(tmpdir(), 'ai-harness-diagnostics-'));
    const history = new HistoryRepository(openDatabase(':memory:'));
    const task = new HarnessTaskManager(history, 2).create('task', root);
    await expect(exportDiagnosticBundle({
      projectRoot: root,
      task,
      timeline: [],
      usage: {
        taskId: task.id, totalCalls: 0, totalDurationMs: 0, claudeCalls: 0,
        codexCalls: 0, jevCalls: 0, inputTokens: null, outputTokens: null,
        cachedTokens: null, actualCost: null,
      },
      config: parseHarnessConfig({}),
      outputPath: join(root, '..', 'outside.json'),
    })).rejects.toThrow(/inside the project root/);
  });
});
