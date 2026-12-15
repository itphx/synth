/**
 * Тесты видимости фактов, сортировки блока, agent-кэпа, тегов и тулов
 * `search`/`forget` (ADR-160 Ф6, S1–S13).
 *
 * Матрица осей: `audience` (agent/shared) × `scope` (project/projects/instance);
 * чужие agent-факты не видны, свои — видны; сессия без проекта видит только
 * `instance` (и свои agent-факты); теги — retrieval, не видимость и не приоритет.
 */
import type { MemoryFactRecord, StorageContext } from '@itphx/synth-core';
import { describe, expect, it } from 'vitest';

import { createFactsBlock } from './blocks/facts-block.js';
import {
  factAudience,
  factScope,
  isFactVisible,
  MemoryProviderLite,
} from './provider.js';
import { createMemoryForgetTool } from './tools/forget.js';
import { createMemorySearchTool } from './tools/search.js';
import {
  blockCtx,
  createTestFacade,
  createTestStorage,
  TEST_PLUGIN_NAME,
  toolCtx,
} from './test-support.js';

const NAMESPACE = `plugin:${TEST_PLUGIN_NAME}`;

/** Текст блока из результата `load()` (у блока фактов — объект `{ content, meta }`). */
function contentOf(loaded: unknown): string {
  if (typeof loaded === 'string') return loaded;
  if (loaded !== null && typeof loaded === 'object' && 'content' in loaded) {
    return String((loaded as { content: unknown }).content);
  }
  return '';
}

/** Параметры факта, который тест кладёт в порт. */
interface SeedFact {
  id: string;
  text: string;
  projectId?: string;
  audience?: 'agent' | 'shared';
  scope?: 'project' | 'projects' | 'instance';
  projectIds?: string[];
  agentRole?: string;
  tags?: string[];
  confidence?: number;
  updatedAt?: string;
}

/** Положить активный факт в порт памяти плагина. */
async function seedFact(storage: StorageContext, over: SeedFact): Promise<void> {
  const updatedAt = over.updatedAt ?? '2026-10-20T10:00:00.000Z';
  await storage.memoryFacts.save({
    id: over.id,
    namespace: NAMESPACE,
    version: 1,
    text: over.text,
    kind: 'observation',
    ...(over.projectId ? { projectId: over.projectId } : {}),
    provenance: { sourceKind: 'session', sourceId: 's42', capturedAt: updatedAt },
    confidence: over.confidence ?? 0.8,
    status: 'active',
    createdAt: updatedAt,
    updatedAt,
    ...(over.audience ? { audience: over.audience } : {}),
    ...(over.scope ? { scope: over.scope } : {}),
    ...(over.projectIds ? { projectIds: over.projectIds } : {}),
    ...(over.agentRole ? { agentRole: over.agentRole } : {}),
    ...(over.tags ? { tags: over.tags } : {}),
  });
}

function makeFact(over: Partial<MemoryFactRecord> = {}): MemoryFactRecord {
  return {
    id: 'mem_x',
    namespace: NAMESPACE,
    version: 1,
    text: 'Факт',
    kind: 'observation',
    provenance: { sourceKind: 'session', sourceId: 's1', capturedAt: '2026-10-20T10:00:00.000Z' },
    confidence: 0.8,
    status: 'active',
    createdAt: '2026-10-20T10:00:00.000Z',
    updatedAt: '2026-10-20T10:00:00.000Z',
    ...over,
  };
}

describe('видимость факта: isFactVisible (матрица)', () => {
  it('shared × project/projects/instance', () => {
    const sharedProject = makeFact({ id: 'p', audience: 'shared', scope: 'project', projectId: 'p1' });
    const sharedProjects = makeFact({
      id: 'ps',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
    });
    const sharedInstance = makeFact({ id: 'i', audience: 'shared', scope: 'instance' });

    expect(isFactVisible(sharedProject, { projectId: 'p1' })).toBe(true);
    expect(isFactVisible(sharedProject, { projectId: 'p2' })).toBe(false);
    expect(isFactVisible(sharedProject, {})).toBe(false);

    expect(isFactVisible(sharedProjects, { projectId: 'p1' })).toBe(true);
    expect(isFactVisible(sharedProjects, { projectId: 'p2' })).toBe(true);
    expect(isFactVisible(sharedProjects, { projectId: 'p3' })).toBe(false);
    expect(isFactVisible(sharedProjects, {})).toBe(false);

    expect(isFactVisible(sharedInstance, {})).toBe(true);
    expect(isFactVisible(sharedInstance, { projectId: 'p1' })).toBe(true);
  });

  it('agent: виден только своей роли; чужая роль и отсутствие роли → не виден', () => {
    const own = makeFact({
      id: 'a',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
    });
    expect(isFactVisible(own, { agentRole: 'devops' })).toBe(true);
    expect(isFactVisible(own, { agentRole: 'assistant' })).toBe(false);
    expect(isFactVisible(own, {})).toBe(false);
    expect(isFactVisible(own, { projectId: 'p1' })).toBe(false);
    // Своя agent-память видна и в проекте (agent-факт — instance, S10).
    expect(isFactVisible(own, { projectId: 'p1', agentRole: 'devops' })).toBe(true);
  });

  it('agent-факт без agentRole не виден никому', () => {
    const orphan = makeFact({ audience: 'agent', scope: 'instance' });
    expect(isFactVisible(orphan, { agentRole: 'devops' })).toBe(false);
  });

  it('легаси-факт без полей: shared + project/instance по projectId', () => {
    const legacyProject = makeFact({ projectId: 'p1' });
    const legacyGlobal = makeFact();
    expect(factAudience(legacyProject)).toBe('shared');
    expect(factScope(legacyProject)).toBe('project');
    expect(factAudience(legacyGlobal)).toBe('shared');
    expect(factScope(legacyGlobal)).toBe('instance');

    expect(isFactVisible(legacyProject, { projectId: 'p1' })).toBe(true);
    expect(isFactVisible(legacyProject, { projectId: 'p2' })).toBe(false);
    expect(isFactVisible(legacyProject, {})).toBe(false);
    expect(isFactVisible(legacyGlobal, {})).toBe(true);
    expect(isFactVisible(legacyGlobal, { projectId: 'p2' })).toBe(true);
  });
});

describe('видимость в выборке провайдера (candidates)', () => {
  async function seedMatrix(): Promise<StorageContext> {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'sh_p1',
      text: 'shared p1',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
    });
    await seedFact(storage, {
      id: 'sh_p2',
      text: 'shared p2',
      audience: 'shared',
      scope: 'project',
      projectId: 'p2',
    });
    await seedFact(storage, {
      id: 'sh_multi',
      text: 'shared multi p1p2',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
    });
    await seedFact(storage, {
      id: 'sh_other',
      text: 'shared other p2p3',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p2', 'p3'],
    });
    await seedFact(storage, { id: 'sh_inst', text: 'shared instance', audience: 'shared', scope: 'instance' });
    await seedFact(storage, {
      id: 'ag_dev',
      text: 'agent devops',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
    });
    await seedFact(storage, {
      id: 'ag_asst',
      text: 'agent assistant',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'assistant',
    });
    return storage;
  }

  function providerOf(storage: StorageContext): MemoryProviderLite {
    const { facade } = createTestFacade({ storage });
    return new MemoryProviderLite(facade);
  }

  it('проект p1 + devops: shared в скоупе + свои agent, без чужих', async () => {
    const provider = providerOf(await seedMatrix());
    const ids = (await provider.candidates({ projectId: 'p1', agentRole: 'devops' }))
      .map((fact) => fact.id)
      .sort();
    expect(ids).toEqual(['ag_dev', 'sh_inst', 'sh_multi', 'sh_p1']);
  });

  it('проект p1 + assistant: видит свою agent-память, но не devops', async () => {
    const provider = providerOf(await seedMatrix());
    const ids = (await provider.candidates({ projectId: 'p1', agentRole: 'assistant' }))
      .map((fact) => fact.id)
      .sort();
    expect(ids).toEqual(['ag_asst', 'sh_inst', 'sh_multi', 'sh_p1']);
  });

  it('проект p1 без роли: agent-факты не видны', async () => {
    const provider = providerOf(await seedMatrix());
    const ids = (await provider.candidates({ projectId: 'p1' })).map((fact) => fact.id).sort();
    expect(ids).toEqual(['sh_inst', 'sh_multi', 'sh_p1']);
  });

  it('сессия без проекта: только instance (и свои agent)', async () => {
    const provider = providerOf(await seedMatrix());

    const devops = (await provider.candidates({ agentRole: 'devops' }))
      .map((fact) => fact.id)
      .sort();
    expect(devops).toEqual(['ag_dev', 'sh_inst']);

    const anonymous = (await provider.candidates({})).map((fact) => fact.id).sort();
    expect(anonymous).toEqual(['sh_inst']);
  });
});

describe('блок фактов: специфичность, кэп agent-фактов и маркер [agent]', () => {
  it('порядок по специфичности: agent → project → projects → instance', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_agent',
      text: 'agent факт',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'assistant',
      confidence: 0.1,
    });
    await seedFact(storage, {
      id: 'mem_project',
      text: 'project факт',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      confidence: 0.5,
    });
    await seedFact(storage, {
      id: 'mem_projects',
      text: 'projects факт',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_instance',
      text: 'instance факт',
      audience: 'shared',
      scope: 'instance',
      confidence: 0.99,
    });
    const { facade } = createTestFacade({ storage });
    const block = createFactsBlock(new MemoryProviderLite(facade));
    const content = contentOf(await block.load(blockCtx({ projectId: 'p1' })));
    const lines = content.split('\n').slice(1);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('agent факт');
    expect(lines[1]).toContain('project факт');
    expect(lines[2]).toContain('projects факт');
    expect(lines[3]).toContain('instance факт');
    // Маркер [agent] — только у agent-факта.
    expect(lines[0]).toContain('- [agent] agent факт');
    expect(lines[1]).not.toContain('[agent]');
  });

  it('agentFactsLimit: agent-факты не голодают общие (дефолт 3 при factsLimit 6)', async () => {
    const storage = createTestStorage();
    for (let i = 0; i < 5; i += 1) {
      await seedFact(storage, {
        id: `mem_agent_${i}`,
        text: `agent факт ${i}`,
        audience: 'agent',
        scope: 'instance',
        agentRole: 'assistant',
      });
    }
    for (let i = 0; i < 5; i += 1) {
      await seedFact(storage, {
        id: `mem_shared_${i}`,
        text: `shared факт ${i}`,
        audience: 'shared',
        scope: 'project',
        projectId: 'p1',
      });
    }
    const { facade } = createTestFacade({ storage });
    const block = createFactsBlock(new MemoryProviderLite(facade));
    const content = contentOf(await block.load(blockCtx({ projectId: 'p1' })));
    const lines = content.split('\n').slice(1);
    expect(lines).toHaveLength(6);
    expect(lines.filter((line) => line.includes('[agent]'))).toHaveLength(3);
    expect(lines.filter((line) => !line.includes('[agent]'))).toHaveLength(3);
  });

  it('agentFactsLimit=0 скрывает agent-факты, agentFactsLimit настраивается', async () => {
    const storage = createTestStorage();
    for (let i = 0; i < 2; i += 1) {
      await seedFact(storage, {
        id: `mem_agent_${i}`,
        text: `agent факт ${i}`,
        audience: 'agent',
        scope: 'instance',
        agentRole: 'assistant',
      });
    }
    await seedFact(storage, {
      id: 'mem_shared',
      text: 'shared факт',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
    });
    const { facade } = createTestFacade({
      storage,
      settings: { agentMemory: { agentFactsLimit: 0 } },
    });
    const content = contentOf(
      await createFactsBlock(new MemoryProviderLite(facade)).load(blockCtx({ projectId: 'p1' })),
    );
    expect(content).toContain('shared факт');
    expect(content).not.toContain('agent факт');
  });

  it('чужие agent-факты не попадают в блок', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_dev',
      text: 'Секрет DevOps',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
    });
    const { facade } = createTestFacade({ storage });
    const block = createFactsBlock(new MemoryProviderLite(facade));
    expect(await block.load(blockCtx({ projectId: 'p1', agentRole: 'assistant' }))).toBeNull();
    const own = contentOf(await block.load(blockCtx({ projectId: 'p1', agentRole: 'devops' })));
    expect(own).toContain('Секрет DevOps');
  });

  it('теги не влияют на приоритет фактов в блоке', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_high',
      text: 'Уверенный без тегов',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      confidence: 0.9,
    });
    await seedFact(storage, {
      id: 'mem_low',
      text: 'Неуверенный с тегом',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      confidence: 0.4,
      tags: ['fleet'],
    });
    const { facade } = createTestFacade({ storage });
    const content = contentOf(
      await createFactsBlock(new MemoryProviderLite(facade)).load(
        blockCtx({ projectId: 'p1', query: 'fleet' }),
      ),
    );
    const lines = content.split('\n').slice(1);
    expect(lines[0]).toContain('Уверенный без тегов');
    expect(lines[1]).toContain('Неуверенный с тегом');
  });
});

describe('recall: boost тегов', () => {
  it('совпал тег с темой хода → факт выше (даже при равном keyword-скоре)', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_z',
      text: 'Деплой идёт через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      tags: ['release'],
    });
    await seedFact(storage, {
      id: 'mem_a',
      text: 'Деплой идёт через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
    });
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);
    const candidates = await provider.candidates({ projectId: 'p1', agentRole: 'assistant' });
    const recalled = await provider.recall(candidates, 'деплой release');
    expect(recalled[0]?.id).toBe('mem_z');
  });

  it('boost поднимает факт через порог minScore', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_tagged',
      text: 'Деплой идёт через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      tags: ['release'],
    });
    await seedFact(storage, {
      id: 'mem_plain',
      text: 'Деплой идёт через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
    });
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);
    const candidates = await provider.candidates({ projectId: 'p1', agentRole: 'assistant' });
    // 1 из 3 токенов = 0.333 < minScore(0.34); тег release даёт +0.2 → 0.533.
    const recalled = await provider.recall(candidates, 'деплой release теперь');
    expect(recalled.map((fact) => fact.id)).toEqual(['mem_tagged']);
  });

  it('теги не делают факт видимым: невидимый по скоупу не попадает даже с совпавшим тегом', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_foreign',
      text: 'Деплой проекта B через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p2',
      tags: ['fleet'],
    });
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);
    const candidates = await provider.candidates({ projectId: 'p1', agentRole: 'assistant' });
    expect(candidates).toHaveLength(0);
    expect(await provider.recall(candidates, 'деплой fleet')).toHaveLength(0);
  });
});

describe('тул search: видимость и фильтры audience/scope/tags/agentRole', () => {
  async function makeSearch() {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_p1',
      text: 'Деплой проекта A через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p1',
      tags: ['fleet', 'deploy'],
    });
    await seedFact(storage, {
      id: 'mem_inst',
      text: 'Деплой инстанса через Fleet',
      audience: 'shared',
      scope: 'instance',
      tags: ['deploy'],
    });
    await seedFact(storage, {
      id: 'mem_multi',
      text: 'Межпроектный деплой через Fleet',
      audience: 'shared',
      scope: 'projects',
      projectIds: ['p1', 'p2'],
      tags: ['fleet'],
    });
    await seedFact(storage, {
      id: 'mem_agent_assistant',
      text: 'Личный деплой ассистента через Fleet',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'assistant',
      tags: ['fleet'],
    });
    await seedFact(storage, {
      id: 'mem_agent_devops',
      text: 'Чужой деплой devops через Fleet',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
      tags: ['fleet'],
    });
    await seedFact(storage, {
      id: 'mem_p2',
      text: 'Чужой проект B деплой через Fleet',
      audience: 'shared',
      scope: 'project',
      projectId: 'p2',
      tags: ['fleet'],
    });
    const { facade } = createTestFacade({ storage });
    const provider = new MemoryProviderLite(facade);
    return { search: createMemorySearchTool(provider) };
  }

  function idsOf(content: string): string[] {
    return [...content.matchAll(/id: (mem_[a-z0-9_]+)/g)].map((match) => match[1]!);
  }

  it('видимость запроса: чужие agent-факты и чужие проекты не видны', async () => {
    const { search } = await makeSearch();
    const found = await search.execute({ query: 'деплой', limit: 20 }, toolCtx('s1', 'p1'));
    expect(found.isError).toBeUndefined();
    expect(found.content).toContain('Личный деплой ассистента');
    expect(found.content).not.toContain('Чужой деплой devops');
    expect(found.content).not.toContain('Чужой проект B');
    // Маркер [agent] у своего agent-факта.
    expect(found.content).toContain('- [agent] Личный деплой ассистента');
  });

  it('фильтр audience', async () => {
    const { search } = await makeSearch();
    const agent = await search.execute(
      { query: 'деплой', limit: 20, audience: 'agent' },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(agent.content)).toEqual(['mem_agent_assistant']);

    const shared = await search.execute(
      { query: 'деплой', limit: 20, audience: 'shared' },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(shared.content).sort()).toEqual(['mem_inst', 'mem_multi', 'mem_p1']);
  });

  it('фильтр scope', async () => {
    const { search } = await makeSearch();
    const project = await search.execute(
      { query: 'деплой', limit: 20, scope: 'project' },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(project.content)).toEqual(['mem_p1']);

    const projects = await search.execute(
      { query: 'деплой', limit: 20, scope: 'projects' },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(projects.content)).toEqual(['mem_multi']);

    const instance = await search.execute(
      { query: 'деплой', limit: 20, scope: 'instance' },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(instance.content).sort()).toEqual(['mem_agent_assistant', 'mem_inst']);
  });

  it('фильтр tags: содержит все перечисленные; невалидный тег → isError', async () => {
    const { search } = await makeSearch();
    const one = await search.execute(
      { query: 'деплой', limit: 20, tags: ['fleet'] },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(one.content).sort()).toEqual([
      'mem_agent_assistant',
      'mem_multi',
      'mem_p1',
    ]);

    const both = await search.execute(
      { query: 'деплой', limit: 20, tags: ['fleet', 'deploy'] },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(both.content)).toEqual(['mem_p1']);

    const invalid = await search.execute(
      { query: 'деплой', tags: ['Плохой'] },
      toolCtx('s1', 'p1'),
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toContain('tags');
  });

  it('фильтр agentRole не открывает чужие agent-факты', async () => {
    const { search } = await makeSearch();
    const own = await search.execute(
      { query: 'деплой', limit: 20, agentRole: 'assistant' },
      toolCtx('s1', 'p1'),
    );
    expect(idsOf(own.content)).toEqual(['mem_agent_assistant']);

    const foreign = await search.execute(
      { query: 'деплой', limit: 20, agentRole: 'devops' },
      toolCtx('s1', 'p1'),
    );
    expect(foreign.content).not.toContain('Чужой деплой devops');
    expect(idsOf(foreign.content)).toEqual([]);
  });
});

describe('тул forget: невидимый факт ведёт себя как «не найдено»', () => {
  it('чужая роль не может отозвать/заменить agent-факт', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_dev',
      text: 'Личный факт DevOps',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
    });
    const { facade } = createTestFacade({ storage });
    const forget = createMemoryForgetTool(new MemoryProviderLite(facade));

    const foreign = await forget.execute(
      { factId: 'mem_dev', mode: 'retract' },
      toolCtx('s1', undefined, 'assistant'),
    );
    expect(foreign.isError).toBe(true);
    expect(foreign.content).toBe('Факт не найден');
    // Факт не тронут.
    expect((await storage.memoryFacts.get('mem_dev'))?.status).toBe('active');

    const own = await forget.execute(
      { factId: 'mem_dev', mode: 'retract' },
      toolCtx('s1', undefined, 'devops'),
    );
    expect(own.isError).toBeUndefined();
    expect((await storage.memoryFacts.get('mem_dev'))?.status).toBe('retracted');
  });

  it('supersede сохраняет audience/scope/agentRole/tags факта', async () => {
    const storage = createTestStorage();
    await seedFact(storage, {
      id: 'mem_src',
      text: 'Личный факт',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'assistant',
      tags: ['fleet'],
    });
    const { facade } = createTestFacade({ storage });
    const forget = createMemoryForgetTool(new MemoryProviderLite(facade));
    const result = await forget.execute(
      { factId: 'mem_src', mode: 'supersede', text: 'Личный факт (уточнён)' },
      toolCtx('s1', undefined, 'assistant'),
    );
    expect(result.isError).toBeUndefined();
    const newFact = await storage.memoryFacts.get(String(result.metadata?.factId));
    expect(newFact!.audience).toBe('agent');
    expect(newFact!.scope).toBe('instance');
    expect(newFact!.agentRole).toBe('assistant');
    expect(newFact!.tags).toEqual(['fleet']);
  });
});
