/**
 * Тесты скоупа и аудитории записи (ADR-160 Ф6).
 *
 * Правила записи:
 * - `audience` по умолчанию — `agentMemory.enabled ? defaultAudience : 'shared'`
 *   (S2: `agent`); `agent`-факт всегда `instance`-скоуп (S10), `agentRole` —
 *   из контекста хода (S3, не параметр модели);
 * - `scope` по умолчанию: сессия в проекте → `project`, без проекта → `instance`;
 * - `scope: 'projects'` требует непустой `projectIds`;
 * - `scope: 'project'` без проекта сессии → ошибка валидации; в проекте
 *   аргумент модели `projectId` игнорируется;
 * - `shared` + `instance` при `allowInstanceWrite: false` → ошибка;
 * - теги нормализуются и проверяются (`tags.max`), при `tags.enabled: false`
 *   не принимаются (игнорируются).
 */
import type { StorageContext } from '@itphx/synth-core';
import { describe, expect, it } from 'vitest';

import { MemoryProviderLite } from './provider.js';
import { createMemoryWriteTool } from './tools/write.js';
import { createTestFacade, createTestStorage, toolCtx } from './test-support.js';

/** Тул записи над настоящим in-memory хранилищем (фасад — тестовый). */
function makeWriteTool(settings?: Record<string, unknown>): {
  write: ReturnType<typeof createMemoryWriteTool>;
  storage: StorageContext;
} {
  const storage = createTestStorage();
  const { facade } = createTestFacade({ storage, ...(settings ? { settings } : {}) });
  return { write: createMemoryWriteTool(new MemoryProviderLite(facade)), storage };
}

/** Прочитать записанный факт из хранилища по id. */
async function readFact(storage: StorageContext, factId: string) {
  const fact = await storage.memoryFacts.get(factId);
  if (!fact) throw new Error(`факт ${factId} не найден`);
  return fact;
}

describe('память: аудитория и скоуп записи (ADR-160)', () => {
  it('дефолт записи — audience agent, scope instance, agentRole из контекста', async () => {
    const { write, storage } = makeWriteTool();

    const written = await write.execute({ text: 'Деплой идёт через Fleet' }, toolCtx('s1', 'pA'));
    expect(written.isError).toBeUndefined();

    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.audience).toBe('agent');
    expect(fact.scope).toBe('instance');
    expect(fact.agentRole).toBe('assistant');
    // S10: agent-факт — инстансный, проект сессии к нему не привязывается.
    expect(fact.projectId).toBeUndefined();
  });

  it('agentRole модели не задаётся параметром (в схеме его нет)', async () => {
    const { write, storage } = makeWriteTool();
    const written = await write.execute(
      { text: 'Факт', audience: 'agent', agentRole: 'devops' } as Record<string, unknown>,
      toolCtx('s1', 'pA', 'assistant'),
    );
    expect(written.isError).toBeUndefined();
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.agentRole).toBe('assistant');
  });

  it('shared в проекте → scope project и projectId проекта сессии', async () => {
    const { write, storage } = makeWriteTool();

    const written = await write.execute(
      { text: 'Деплой идёт через Fleet', audience: 'shared' },
      toolCtx('s1', 'pA'),
    );
    expect(written.isError).toBeUndefined();

    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.audience).toBe('shared');
    expect(fact.scope).toBe('project');
    expect(fact.projectId).toBe('pA');
  });

  it('в проекте аргумент модели projectId игнорируется (shared)', async () => {
    const { write, storage } = makeWriteTool();

    const written = await write.execute(
      { text: 'Релиз только по тегу', audience: 'shared', projectId: 'pB' },
      toolCtx('s1', 'pA'),
    );
    expect(written.isError).toBeUndefined();

    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.projectId).toBe('pA');
  });

  it('дефолт defaultAudience=shared → запись в проекте shared/project', async () => {
    const { write, storage } = makeWriteTool({
      agentMemory: { defaultAudience: 'shared' },
    });
    const written = await write.execute({ text: 'Общий факт' }, toolCtx('s1', 'pA'));
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.audience).toBe('shared');
    expect(fact.scope).toBe('project');
  });

  it('сессия без проекта: дефолт scope instance, аргумент projectId не делает project', async () => {
    const { write, storage } = makeWriteTool();

    const written = await write.execute(
      { text: 'Общее утверждение', audience: 'shared', projectId: 'pB' },
      toolCtx('s1'),
    );
    expect(written.isError).toBeUndefined();
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.scope).toBe('instance');
    expect(fact.projectId).toBeUndefined();
  });

  it('scope: project без проекта сессии → ошибка валидации', async () => {
    const { write, storage } = makeWriteTool();
    const result = await write.execute(
      { text: 'Факт', audience: 'shared', scope: 'project' },
      toolCtx('s1'),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('scope: project');
    expect(await storage.memoryFacts.list()).toHaveLength(0);
  });

  it('audience: agent принудительно становится scope instance (явный scope игнорируется)', async () => {
    const { write, storage } = makeWriteTool();
    const written = await write.execute(
      { text: 'Личное знание', audience: 'agent', scope: 'project' },
      toolCtx('s1', 'pA'),
    );
    expect(written.isError).toBeUndefined();
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.scope).toBe('instance');
    expect(fact.agentRole).toBe('assistant');
  });

  it('scope: projects требует непустой projectIds; иначе ошибка', async () => {
    const { write } = makeWriteTool();
    const result = await write.execute(
      { text: 'Факт', audience: 'shared', scope: 'projects' },
      toolCtx('s1', 'pA'),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('projectIds');
  });

  it('scope: projects с projectIds сохраняет список (без дублей)', async () => {
    const { write, storage } = makeWriteTool();
    const written = await write.execute(
      { text: 'Факт для dev и ops', audience: 'shared', scope: 'projects', projectIds: ['dev', 'ops', 'dev'] },
      toolCtx('s1', 'pA'),
    );
    expect(written.isError).toBeUndefined();
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.scope).toBe('projects');
    expect(fact.projectIds).toEqual(['dev', 'ops']);
    expect(fact.projectId).toBeUndefined();
  });

  it('shared + instance при allowInstanceWrite=false → ошибка; agent — можно', async () => {
    const { write } = makeWriteTool({
      agentMemory: { allowInstanceWrite: false },
    });

    const shared = await write.execute(
      { text: 'Общее', audience: 'shared', scope: 'instance' },
      toolCtx('s1', 'pA'),
    );
    expect(shared.isError).toBe(true);
    expect(shared.content).toContain('allowInstanceWrite');

    const agent = await write.execute({ text: 'Личное' }, toolCtx('s1', 'pA'));
    expect(agent.isError).toBeUndefined();
  });

  it('agentMemory.enabled=false: явный audience: agent → ошибка, дефолт — shared', async () => {
    const { write, storage } = makeWriteTool({ agentMemory: { enabled: false } });

    const explicit = await write.execute(
      { text: 'Факт', audience: 'agent' },
      toolCtx('s1', 'pA'),
    );
    expect(explicit.isError).toBe(true);
    expect(explicit.content).toContain('отключена');

    const fallback = await write.execute({ text: 'Факт' }, toolCtx('s1', 'pA'));
    expect(fallback.isError).toBeUndefined();
    const fact = await readFact(storage, String(fallback.metadata?.factId));
    expect(fact.audience).toBe('shared');
    expect(fact.scope).toBe('project');
  });
});

describe('память: теги записи (ADR-160)', () => {
  it('теги нормализуются (lowercase/trim, дедупликация) и сохраняются', async () => {
    const { write, storage } = makeWriteTool();
    const written = await write.execute(
      { text: 'Факт', audience: 'shared', tags: ['  Fleet ', 'deploy', 'FLEET'] },
      toolCtx('s1', 'pA'),
    );
    expect(written.isError).toBeUndefined();
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.tags).toEqual(['fleet', 'deploy']);
  });

  it('невалидный тег → isError с понятным текстом, факт не записан', async () => {
    const { write, storage } = makeWriteTool();
    const result = await write.execute(
      { text: 'Факт', audience: 'shared', tags: ['Плохой Тег'] },
      toolCtx('s1', 'pA'),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Некорректные теги');
    expect(await storage.memoryFacts.list()).toHaveLength(0);
  });

  it('превышение tags.max → isError', async () => {
    const { write } = makeWriteTool({ tags: { max: 2 } });
    const result = await write.execute(
      { text: 'Факт', audience: 'shared', tags: ['a', 'b', 'c'] },
      toolCtx('s1', 'pA'),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Некорректные теги');
  });

  it('tags.enabled=false → теги игнорируются (факт записан без тегов)', async () => {
    const { write, storage } = makeWriteTool({ tags: { enabled: false } });
    const written = await write.execute(
      { text: 'Факт', audience: 'shared', tags: ['fleet', 'Плохой Тег'] },
      toolCtx('s1', 'pA'),
    );
    expect(written.isError).toBeUndefined();
    const fact = await readFact(storage, String(written.metadata?.factId));
    expect(fact.tags).toBeUndefined();
  });
});
