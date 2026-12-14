/**
 * Тесты консолидации внутри группы `(audience, scope, projectId, projectIds,
 * agentRole)` (ADR-160 Ф6).
 *
 * Нельзя сливать: agent-факт с общим; факты разных скоупов (project vs
 * instance vs projects); факты с разными projectIds/agentRole.
 */
import type { StorageContext } from '@itphx/synth-core';
import { describe, expect, it } from 'vitest';

import { consolidationGroupKey, consolidateFacts } from './engine/consolidate.js';
import { MemoryProviderLite } from './provider.js';
import {
  createTestFacade,
  createTestStorage,
  fakeNgramEmbed,
  TEST_PLUGIN_NAME,
  toolCtx,
} from './test-support.js';
import { createMemoryConsolidateTool } from './tools/consolidate.js';

const NAMESPACE = `plugin:${TEST_PLUGIN_NAME}`;

interface SeedFact {
  id: string;
  text: string;
  audience?: 'agent' | 'shared';
  scope?: 'project' | 'projects' | 'instance';
  projectId?: string;
  projectIds?: string[];
  agentRole?: string;
  confidence?: number;
}

async function seedFact(storage: StorageContext, over: SeedFact): Promise<void> {
  await storage.memoryFacts.save({
    id: over.id,
    namespace: NAMESPACE,
    version: 1,
    text: over.text,
    kind: 'observation',
    ...(over.projectId ? { projectId: over.projectId } : {}),
    provenance: { sourceKind: 'agent', sourceId: 's1', capturedAt: '2026-10-24T10:00:00.000Z' },
    confidence: over.confidence ?? 0.7,
    status: 'active',
    createdAt: '2026-10-24T10:00:00.000Z',
    updatedAt: '2026-10-24T10:00:00.000Z',
    ...(over.audience ? { audience: over.audience } : {}),
    ...(over.scope ? { scope: over.scope } : {}),
    ...(over.projectIds ? { projectIds: over.projectIds } : {}),
    ...(over.agentRole ? { agentRole: over.agentRole } : {}),
  });
}

function makeMemory() {
  const storage = createTestStorage();
  const { facade } = createTestFacade({ storage, embed: fakeNgramEmbed });
  return { storage, provider: new MemoryProviderLite(facade) };
}

async function statusOf(storage: StorageContext, id: string): Promise<string | undefined> {
  return (await storage.memoryFacts.get(id))?.status;
}

describe('консолидация: группы скоупа', () => {
  it('agent-факт не сливается с общим shared даже при почти одинаковом тексте', async () => {
    const { storage, provider } = makeMemory();
    await seedFact(storage, {
      id: 'mem_shared',
      text: 'Деплой в test идёт через Fleet',
      audience: 'shared',
      scope: 'instance',
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_agent',
      text: 'Деплой в test идёт через Fleet.',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'assistant',
      confidence: 0.5,
    });

    const report = await consolidateFacts({ provider }, { agentRole: 'assistant' });
    expect(report.clusters).toBe(0);
    expect(await statusOf(storage, 'mem_shared')).toBe('active');
    expect(await statusOf(storage, 'mem_agent')).toBe('active');
  });

  it('факты разных скоупов (project vs instance) не сливаются', async () => {
    const { storage, provider } = makeMemory();
    await seedFact(storage, {
      id: 'mem_instance',
      text: 'Деплой в test идёт через Fleet',
      audience: 'shared',
      scope: 'instance',
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_project',
      text: 'Деплой в test идёт через Fleet.',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      confidence: 0.5,
    });

    const report = await consolidateFacts({ provider }, { projectId: 'p1', agentRole: 'assistant' });
    expect(report.clusters).toBe(0);
    expect(await statusOf(storage, 'mem_project')).toBe('active');
  });

  it('projects с разными projectIds не сливаются; с одинаковыми — сливаются', async () => {
    const { storage, provider } = makeMemory();
    await seedFact(storage, {
      id: 'mem_a',
      text: 'Деплой в test идёт через Fleet',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_b',
      text: 'Деплой в test идёт через Fleet.',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p3'],
      confidence: 0.5,
    });

    const none = await consolidateFacts(
      { provider },
      { projectId: 'p1', agentRole: 'assistant', dryRun: true },
    );
    expect(none.clusters).toBe(0);

    // Второй факт с тем же набором проектов (порядок не важен) — та же группа.
    await seedFact(storage, {
      id: 'mem_c',
      text: 'Деплой в test идёт через Fleet!',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p2', 'p1'],
      confidence: 0.4,
    });
    const merged = await consolidateFacts(
      { provider },
      { projectId: 'p1', agentRole: 'assistant', dryRun: true },
    );
    expect(merged.clusters).toBe(1);
    expect(merged.items[0]!.keptId).toBe('mem_a');
    expect(merged.items[0]!.supersededIds).toEqual(['mem_c']);
  });

  it('agent-факты разных ролей — разные группы; видны только свои', async () => {
    const { storage, provider } = makeMemory();
    await seedFact(storage, {
      id: 'mem_dev_1',
      text: 'Деплой в test идёт через Fleet',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_dev_2',
      text: 'Деплой в test идёт через Fleet.',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
      confidence: 0.5,
    });

    // Чужая роль не видит и не консолидирует agent-факты devops.
    const foreign = await consolidateFacts({ provider }, { agentRole: 'assistant' });
    expect(foreign.clusters).toBe(0);
    expect(await statusOf(storage, 'mem_dev_2')).toBe('active');

    // Своя роль — та же группа, сливаются.
    const own = await consolidateFacts({ provider }, { agentRole: 'devops' });
    expect(own.clusters).toBe(1);
    expect(own.items[0]!.keptId).toBe('mem_dev_1');
    expect(own.items[0]!.supersededIds).toEqual(['mem_dev_2']);
  });

  it('тул consolidate передаёт роль хода и не трогает чужие agent-факты', async () => {
    const storage = createTestStorage();
    const { facade } = createTestFacade({ storage, embed: fakeNgramEmbed });
    const tool = createMemoryConsolidateTool(new MemoryProviderLite(facade));
    await seedFact(storage, {
      id: 'mem_dev_1',
      text: 'Деплой в test идёт через Fleet',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_dev_2',
      text: 'Деплой в test идёт через Fleet.',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
      confidence: 0.5,
    });

    const foreign = await tool.execute({}, toolCtx('s1', 'p1', 'assistant'));
    expect(foreign.isError).toBeUndefined();
    expect(foreign.metadata?.clusters).toBe(0);
    expect(await statusOf(storage, 'mem_dev_2')).toBe('active');

    const own = await tool.execute({}, toolCtx('s1', 'p1', 'devops'));
    expect(own.isError).toBeUndefined();
    expect(own.metadata?.clusters).toBe(1);
    expect(own.metadata?.superseded).toBe(1);
  });

  it('consolidationGroupKey различает оси', () => {
    const base = {
      id: 'mem_1',
      namespace: NAMESPACE,
      version: 1,
      text: 'x',
      kind: 'observation',
      provenance: { sourceKind: 'session', sourceId: 's1', capturedAt: '2026-10-24T10:00:00.000Z' },
      confidence: 0.7,
      status: 'active' as const,
      createdAt: '2026-10-24T10:00:00.000Z',
      updatedAt: '2026-10-24T10:00:00.000Z',
    };
    const keys = new Set([
      consolidationGroupKey({ ...base, audience: 'shared', scope: 'instance' }),
      consolidationGroupKey({ ...base, audience: 'agent', scope: 'instance', agentRole: 'a' }),
      consolidationGroupKey({ ...base, audience: 'shared', scope: 'project', projectId: 'p1' }),
      consolidationGroupKey({ ...base, audience: 'shared', scope: 'projects', projectIds: ['p1'] }),
    ]);
    expect(keys.size).toBe(4);
    // Порядок projectIds не важен.
    expect(
      consolidationGroupKey({ ...base, scope: 'projects', projectIds: ['p2', 'p1'] }),
    ).toBe(consolidationGroupKey({ ...base, scope: 'projects', projectIds: ['p1', 'p2'] }));
  });
});
