/**
 * Тесты тула `write` (явная запись факта).
 *
 * Проверяется контракт валидации аргументов: невалидные аргументы дают
 * `isError` с понятным текстом, а не падение хода (ADR-090).
 */
import { describe, expect, it } from 'vitest';
import { detectSecrets } from '@itphx/synth-core';
import type { PluginFacade } from '@itphx/synth-core';

import { MemoryProviderLite } from '../provider.js';
import { createTestFacade, createTestStorage, toolCtx } from '../test-support.js';
import { createMemoryWriteTool, MEMORY_WRITE_TOOL_NAME } from './write.js';

/** Фейковый сервис секретов фасада для тестов защиты памяти (ADR-160 Ф7). */
function fakeSecrets(over: Partial<NonNullable<PluginFacade['secrets']>> = {}) {
  return {
    containsSecrets: (text: string) => detectSecrets(text).length > 0,
    obfuscate: async (_sessionId: string, text: string) => text,
    deobfuscate: async (_sessionId: string, text: string) => text,
    ...over,
  };
}

describe('тул write', () => {
  it('имя тула и capability — как в манифесте', () => {
    const { facade } = createTestFacade();
    const tool = createMemoryWriteTool(new MemoryProviderLite(facade));
    expect(tool.name).toBe(MEMORY_WRITE_TOOL_NAME);
    expect(tool.capabilities).toEqual(['memory']);
  });

  it('невалидные аргументы → isError с понятным текстом', async () => {
    const { facade } = createTestFacade();
    const tool = createMemoryWriteTool(new MemoryProviderLite(facade));

    const result = await tool.execute({ text: '' }, toolCtx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Некорректные аргументы');
    expect(result.content).toContain('text');
  });

  it('неизвестный вид факта → isError', async () => {
    const { facade } = createTestFacade();
    const tool = createMemoryWriteTool(new MemoryProviderLite(facade));

    const result = await tool.execute({ text: 'факт', kind: 'unknown' }, toolCtx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Некорректные аргументы');
    expect(result.content).toContain('kind');
  });

  it('валидные аргументы → факт записан', async () => {
    const { facade } = createTestFacade();
    const tool = createMemoryWriteTool(new MemoryProviderLite(facade));

    const result = await tool.execute(
      { text: 'Деплой идёт через Fleet', kind: 'decision', confidence: 0.9 },
      toolCtx(),
    );
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain('Факт сохранён в память');
  });
});

describe('тул write — секреты в памяти (ADR-160 Ф7, S13)', () => {
  it('токен-паттерн → isError MEMORY_SECRET_REJECTED, в хранилище пусто', async () => {
    const storage = createTestStorage();
    const { facade } = createTestFacade({ storage, secrets: fakeSecrets() });
    const tool = createMemoryWriteTool(new MemoryProviderLite(facade));

    const result = await tool.execute(
      { text: 'Ключ доступа: sk-abcdefghijklmnopqrstuvwxyz012345' },
      toolCtx(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('MEMORY_SECRET_REJECTED');
    expect(await storage.memoryFacts.count()).toBe(0);
  });

  it('известный секрет сессии → в сохранённом тексте плейсхолдер, не значение', async () => {
    const storage = createTestStorage();
    const secretValue = 'hunter2-fixture-value';
    const placeholder = '⟦SYNTH_SECRET_1⟧';
    const { facade } = createTestFacade({
      storage,
      secrets: fakeSecrets({
        containsSecrets: () => false,
        obfuscate: async (_sessionId, text) =>
          text.split(secretValue).join(placeholder),
      }),
    });
    const tool = createMemoryWriteTool(new MemoryProviderLite(facade));

    const result = await tool.execute(
      { text: `Пароль от админки: ${secretValue}` },
      toolCtx(),
    );

    expect(result.isError).toBeUndefined();
    const facts = await storage.memoryFacts.list();
    expect(facts).toHaveLength(1);
    expect(facts[0]?.text).toContain(placeholder);
    expect(facts[0]?.text).not.toContain(secretValue);
  });
});
