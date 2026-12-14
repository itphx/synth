/**
 * Тесты видимости agent-фактов в индексе `facts` и в поиске по индексу
 * (ADR-160 Ф6, §«Хранение и запросы»: индекс facts — только видимые факты;
 * чужие agent-факты не утекают ни при сборке корпуса, ни в выдаче).
 */
import type { StorageContext } from '@itphx/synth-core';
import { describe, expect, it } from 'vitest';

import { MemoryProviderLite } from './provider.js';
import { createMemorySearchTool } from './tools/search.js';
import {
  createTestFacade,
  createTestStorage,
  TEST_PLUGIN_NAME,
  toolCtx,
} from './test-support.js';

const NAMESPACE = `plugin:${TEST_PLUGIN_NAME}`;

async function seedFact(
  storage: StorageContext,
  over: {
    id: string;
    text: string;
    projectId?: string;
    audience?: 'agent' | 'shared';
    scope?: 'project' | 'projects' | 'instance';
    agentRole?: string;
  },
): Promise<void> {
  await storage.memoryFacts.save({
    id: over.id,
    namespace: NAMESPACE,
    version: 1,
    text: over.text,
    kind: 'observation',
    ...(over.projectId ? { projectId: over.projectId } : {}),
    provenance: { sourceKind: 'session', sourceId: 's1', capturedAt: '2026-10-20T10:00:00.000Z' },
    confidence: 0.9,
    status: 'active',
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-20T10:00:00.000Z',
    ...(over.audience ? { audience: over.audience } : {}),
    ...(over.scope ? { scope: over.scope } : {}),
    ...(over.agentRole ? { agentRole: over.agentRole } : {}),
  });
}

async function seedAll(storage: StorageContext): Promise<void> {
  await seedFact(storage, {
    id: 'mem_shared',
    text: 'Деплой shared проекта идёт через Fleet',
    audience: 'shared',
    scope: 'project',
    projectId: 'p1',
  });
  await seedFact(storage, {
    id: 'mem_agent_assistant',
    text: 'Секрет assistant: деплой через Fleet',
    audience: 'agent',
    scope: 'instance',
    agentRole: 'assistant',
  });
  await seedFact(storage, {
    id: 'mem_agent_devops',
    text: 'Секрет devops: деплой через Fleet',
    audience: 'agent',
    scope: 'instance',
    agentRole: 'devops',
  });
}

/** Тексты чанков индекса (поколение 1). */
async function chunkTexts(storage: StorageContext, indexId: string): Promise<string[]> {
  const chunks = await storage.memoryIndexes.listChunks(indexId, { generation: 1 });
  return chunks.map((chunk) => chunk.text);
}

describe('индекс facts: сборка корпуса по видимости', () => {
  it('корпус включает shared и agent-факты запрашивающей роли, но не чужие agent-факты', async () => {
    const storage = createTestStorage();
    await seedAll(storage);
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);

    const created = await provider.createIndex({
      source: { kind: 'facts' },
      projectId: 'p1',
      agentRole: 'assistant',
    });
    await provider.indexManager.whenIdle();

    const status = await provider.getIndex(created.index.id);
    expect(status!.state).toBe('ready');
    expect(status!.index.stats.documents).toBe(2);

    const texts = await chunkTexts(storage, created.index.id);
    expect(texts.join('\n')).toContain('Деплой shared проекта');
    expect(texts.join('\n')).toContain('Секрет assistant');
    expect(texts.join('\n')).not.toContain('Секрет devops');
  });

  it('без роли (например, портал) в корпус попадают только shared-факты', async () => {
    const storage = createTestStorage();
    await seedAll(storage);
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);

    const created = await provider.createIndex({
      source: { kind: 'facts' },
      projectId: 'p1',
    });
    await provider.indexManager.whenIdle();

    const status = await provider.getIndex(created.index.id);
    expect(status!.index.stats.documents).toBe(1);
    const texts = await chunkTexts(storage, created.index.id);
    expect(texts.join('\n')).toContain('Деплой shared проекта');
    expect(texts.join('\n')).not.toContain('Секрет');
  });

  it('инстансный индекс по фактам: shared всех проектов + свои agent, без чужих', async () => {
    const storage = createTestStorage();
    await seedAll(storage);
    await seedFact(storage, {
      id: 'mem_p2',
      text: 'Деплой shared проекта p2 через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p2',
    });
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);

    const created = await provider.createIndex({
      source: { kind: 'facts' },
      scope: 'instance',
      agentRole: 'devops',
    });
    await provider.indexManager.whenIdle();

    const status = await provider.getIndex(created.index.id);
    // shared p1 + shared p2 + agent devops; agent assistant отсечён.
    expect(status!.index.stats.documents).toBe(3);
    const texts = await chunkTexts(storage, created.index.id);
    expect(texts.join('\n')).toContain('Секрет devops');
    expect(texts.join('\n')).not.toContain('Секрет assistant');
  });
});

describe('поиск по индексу facts: выдача фильтруется видимостью', () => {
  it('чужой agent-факт не утекает из индекса, собранного другой ролью', async () => {
    const storage = createTestStorage();
    await seedAll(storage);
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);
    const search = createMemorySearchTool(provider);

    // Корпус собран devops: в чанках есть его agent-факт и shared.
    await provider.createIndex({
      source: { kind: 'facts' },
      projectId: 'p1',
      agentRole: 'devops',
    });
    await provider.indexManager.whenIdle();

    const found = await search.execute(
      { query: 'деплой Fleet', limit: 20 },
      toolCtx('s1', 'p1', 'assistant'),
    );
    expect(found.isError).toBeUndefined();
    expect(found.content).toContain('Деплой shared проекта');
    // Фрагмент-факт чужой роли отброшен проверкой видимости по id.
    expect(found.content).not.toContain('Секрет devops');
  });

  it('своя роль видит свой agent-факт в индексе', async () => {
    const storage = createTestStorage();
    await seedAll(storage);
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);
    const search = createMemorySearchTool(provider);

    await provider.createIndex({
      source: { kind: 'facts' },
      projectId: 'p1',
      agentRole: 'assistant',
    });
    await provider.indexManager.whenIdle();

    const found = await search.execute(
      { query: 'деплой Fleet', limit: 20 },
      toolCtx('s1', 'p1', 'assistant'),
    );
    expect(found.content).toContain('Секрет assistant');
    expect(found.content).not.toContain('Секрет devops');
  });
});
