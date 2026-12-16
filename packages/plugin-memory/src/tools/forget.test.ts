/**
 * ADR-160 Ф7 (S13 п2–3): `forget` в режиме `supersede` применяет ту же
 * защиту текста, что и `write` (паттерн секрета → `MEMORY_SECRET_REJECTED`,
 * новая версия факта не создаётся).
 */
import { describe, expect, it } from 'vitest';
import { detectSecrets } from '@itphx/synth-core';

import { MemoryProviderLite } from '../provider.js';
import { createTestFacade, createTestStorage, toolCtx } from '../test-support.js';
import { createMemoryForgetTool } from './forget.js';

describe('тул forget — секреты в supersede-тексте (ADR-160 Ф7)', () => {
  it('токен-паттерн в новом тексте → isError MEMORY_SECRET_REJECTED, новая версия не пишется', async () => {
    const storage = createTestStorage();
    await storage.memoryFacts.save({
      id: 'fact-1',
      namespace: 'plugin:synth-memory',
      version: 1,
      text: 'исходный факт без секрета',
      kind: 'observation',
      provenance: { sourceKind: 'agent', sourceId: 's1', capturedAt: '2026-01-01T00:00:00.000Z' },
      confidence: 0.7,
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const { facade } = createTestFacade({
      storage,
      secrets: {
        containsSecrets: (text) => detectSecrets(text).length > 0,
        obfuscate: async (_sessionId, text) => text,
        deobfuscate: async (_sessionId, text) => text,
      },
    });
    const tool = createMemoryForgetTool(new MemoryProviderLite(facade));

    const result = await tool.execute(
      {
        factId: 'fact-1',
        mode: 'supersede',
        text: `Ключ: ${['sk', 'abcdefghijklmnopqrstuvwxyz012345'].join('-')}`,
      },
      toolCtx(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('MEMORY_SECRET_REJECTED');
    // Факт остался прежним — новая версия не создана.
    expect(await storage.memoryFacts.count()).toBe(1);
    expect((await storage.memoryFacts.get('fact-1'))?.status).toBe('active');
  });
});
