import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Orchestrator } from '../../src/core/orchestrator.js';
import { ProviderRegistry } from '../../src/providers/types.js';
import type { AIProvider, ModelIdentity } from '../../src/providers/types.js';
import { LocalProvider } from '../../src/providers/local/local-provider.js';
import { OllamaRuntimeAdapter } from '../../src/providers/local/ollama-runtime.js';
import type { LocalModelInfo, LocalRuntimeAdapter } from '../../src/models/local.js';
import type { ProviderDataResidency, ProviderId } from '../../src/models/provider.js';
import { InMemoryUsageStore } from '../../src/routing/usage-store.js';
import { AuditLogger, InMemoryAuditSink } from '../../src/logging/audit.js';
import { parseConfig } from '../../src/config/schema.js';

// No model, CLI or network is touched: pickReviewer() is exercised directly.

function fake(id: ProviderId, residency?: ProviderDataResidency, identity?: ModelIdentity): AIProvider {
  return {
    id,
    dataResidency: residency,
    capabilities: () => ['review'],
    modelIdentity: residency === 'local' ? async () => identity : undefined,
    checkHealth: async () => ({
      provider: id,
      checkedAt: 'now',
      installed: true,
      authenticated: true,
      reachable: true,
      rateLimited: false,
      ready: true,
    }),
    buildCommand: () => {
      throw new Error('not used');
    },
    parseOutcome: () => {
      throw new Error('not used');
    },
  };
}

const A: ModelIdentity = { name: 'qwen3:8b', weights: ['sha-a'], lineage: 'qwen3/8B' };
const B: ModelIdentity = { name: 'gemma3:4b', weights: ['sha-b'], lineage: 'gemma3/4B' };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'independence-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pick(implementer: AIProvider, ...others: AIProvider[]) {
  const registry = new ProviderRegistry();
  for (const provider of [implementer, ...others]) registry.register(provider);
  const orchestrator = new Orchestrator({
    providers: registry,
    usageStore: new InMemoryUsageStore(),
    auditLogger: new AuditLogger(new InMemoryAuditSink()),
    config: parseConfig({}),
  });
  return (
    orchestrator as unknown as {
      pickReviewer(id: ProviderId): Promise<{ reviewerId: ProviderId; independentReview: boolean }>;
    }
  ).pickReviewer(implementer.id);
}

describe('review independence between local models', () => {
  const implementer = fake('local-impl', 'local', A);

  it.each<[string, ModelIdentity | undefined, boolean]>([
    ['two profiles of one model', A, false],
    ['an alias or variant sharing the weights', { ...B, weights: ['sha-a'] }, false],
    ['the same name with other weights', { ...B, name: A.name }, false],
    ['another quantization of one model', { ...B, lineage: A.lineage }, false],
    ['a runtime that cannot identify its model', undefined, false],
    ['a different model', B, true],
  ])('%s', async (_label, identity, independentReview) => {
    const result = await pick(implementer, fake('local-rev', 'local', identity));
    expect(result).toEqual({ reviewerId: 'local-rev', independentReview });
  });

  it('is not independent when the implementer cannot be identified', async () => {
    const result = await pick(fake('local-impl', 'local'), fake('local-rev', 'local', B));
    expect(result.independentReview).toBe(false);
  });

  it('skips a same-model reviewer registered before a different one', async () => {
    const result = await pick(implementer, fake('local-same', 'local', A), fake('local-other', 'local', B));
    expect(result).toEqual({ reviewerId: 'local-other', independentReview: true });
  });

  it('keeps a cloud reviewer independent', async () => {
    const result = await pick(implementer, fake('claude'));
    expect(result).toEqual({ reviewerId: 'claude', independentReview: true });
  });
});

describe('LocalProvider.modelIdentity', () => {
  function provider(listModels: () => Promise<LocalModelInfo[]>, model = 'qwen3') {
    const runtime = { kind: 'ollama', listModels, weightHashes: async () => ['blob-a'] } as unknown as LocalRuntimeAdapter;
    return new LocalProvider({ name: 'p', runtime: 'ollama', model }, runtime, 'http://127.0.0.1:11434');
  }
  const listed = (extra: Partial<LocalModelInfo>) => async () => [
    { runtime: 'ollama' as const, name: 'qwen3:latest', family: 'qwen3', parameterSize: '8B', ...extra },
  ];

  it('returns the weights and lineage of the configured model', async () => {
    await expect(provider(listed({})).modelIdentity()).resolves.toMatchObject({ weights: ['blob-a'], lineage: 'qwen3/8B' });
  });

  it.each<[string, Partial<LocalModelInfo>]>([
    ['the family is unknown', { family: undefined }],
    ['an upstream host serves it', { remote: true }],
  ])('returns undefined when %s', async (_label, extra) => {
    await expect(provider(listed(extra)).modelIdentity()).resolves.toBeUndefined();
  });

  it('returns undefined when the model is missing or the inventory fails', async () => {
    await expect(provider(listed({}), 'other').modelIdentity()).resolves.toBeUndefined();
    await expect(
      provider(async () => {
        throw new Error('down');
      }).modelIdentity(),
    ).resolves.toBeUndefined();
  });

  it('reads weight hashes from the FROM lines of /api/show only', async () => {
    const blob = 'a'.repeat(64);
    const modelfile = `# FROM qwen3:8b\nFROM C:\\models\\blobs\\sha256-${blob}\nSYSTEM "be terse"\n`;
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ modelfile })));
    try {
      await expect(new OllamaRuntimeAdapter().weightHashes('http://127.0.0.1:11434', 'qwen3:8b')).resolves.toEqual([blob]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('marks Ollama cloud entries as remote', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({
          models: [
            { name: 'a:cloud', digest: 'd1', remote_model: 'a', remote_host: 'https://example.test' },
            { name: 'b:4b', digest: 'd2' },
          ],
        }),
      ),
    );
    try {
      const models = await new OllamaRuntimeAdapter().listModels('http://127.0.0.1:11434');
      expect(models.map((model) => model.remote)).toEqual([true, undefined]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
