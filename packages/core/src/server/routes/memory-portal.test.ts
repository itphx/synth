/**
 * ADR-160 Ф8: портал памяти — провайдеры, статистика, очистка данных,
 * фильтры фактов и правка видимости факта.
 *
 * Проверяем контракт и границы:
 * - `GET /providers` — активные провайдеры реестра + `missing` из проектов;
 * - `GET /providers/:name/stats` — счётчики по namespace (статусы/аудитория/скоуп,
 *   состояния индексов); при `projectId` — видимое в проекте; 404 на неизвестного;
 * - `DELETE /providers/:name/data` — права (владелец проекта/ADMIN, `EDITOR` → 403;
 *   `scope=instance` только ADMIN), 400 на некорректный адрес, счётчики удаления,
 *   аудит `scope:'memory'` (`clear`/`purge`, без текстов фактов), событие
 *   `memory.updated` с `provider` при удалении > 0;
 * - `GET /facts` — фильтры `audience`/`scope`/`agentRole`/`tags` (мусор → 400);
 * - `PATCH /facts/:id` — строгая валидация, нормализация тегов, права, событие.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { SecurityAuditEntry } from '@itphx/synth-shared';
import { createMemoryStorage } from '../../storage/storage-context.js';
import type { StorageContext } from '../../storage/storage-context.js';
import type { MemoryFactRecord } from '../../storage/ports/memory-fact-repository.js';
import type { MemoryIndexRecord } from '../../storage/ports/memory-index-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { MemoryProviderInfo } from '../../engine/memory/providers.js';
import type { MemoryChangedInfo } from '../../events/memory-events.js';
import { createMemoryRoutes } from './memory.js';
import type {
  MemoryProviderDataClearResult,
  MemoryProviderStatsView,
  MemoryProvidersView,
} from './memory.js';

const MEMORY_PROVIDER = 'synth-memory';
const OTHER_PROVIDER = 'other-memory';
const MEMORY_NAMESPACE = `plugin:${MEMORY_PROVIDER}`;
const OTHER_NAMESPACE = `plugin:${OTHER_PROVIDER}`;

const requireAuth = async (_c: Context, next: Next) => { await next(); };
const deny = async (c: Context) => c.json({ error: { code: 'FORBIDDEN', message: 'deny' } }, 403);

function makeFact(overrides: Partial<MemoryFactRecord> & { id: string }): MemoryFactRecord {
  return {
    namespace: MEMORY_NAMESPACE,
    version: 1,
    text: 'Деплой в test идёт через Fleet',
    kind: 'decision',
    provenance: { sourceKind: 'session', sourceId: 's-42', capturedAt: '2026-10-12T00:00:00.000Z' },
    confidence: 0.9,
    status: 'active',
    createdAt: '2026-10-12T00:00:00.000Z',
    updatedAt: '2026-10-12T00:00:00.000Z',
    ...overrides,
  };
}

function makeIndex(overrides: Partial<MemoryIndexRecord> & { id: string }): MemoryIndexRecord {
  return {
    namespace: MEMORY_NAMESPACE,
    name: overrides.id,
    providerId: MEMORY_NAMESPACE,
    scope: 'project',
    source: { kind: 'project' },
    state: 'ready',
    generation: 1,
    fingerprint: { model: 'text-embed', dimension: 8, chunkerVersion: 'v1' },
    stats: { documents: 1, chunks: 1, updatedAt: '2026-10-12T00:00:00.000Z' },
    createdAt: '2026-10-12T00:00:00.000Z',
    updatedAt: '2026-10-12T00:00:00.000Z',
    ...overrides,
  };
}

function makeChunk(indexId: string, generation: number, id: string) {
  return {
    indexId,
    generation,
    id,
    documentId: `doc-${indexId}`,
    ordinal: 0,
    text: `чанк ${id}`,
  };
}

const PROVIDERS: MemoryProviderInfo[] = [
  { name: MEMORY_PROVIDER, title: 'Память', description: 'Факты', capabilities: ['search', 'write'], version: '1.0.0', trustLevel: 'verified', tools: ['search'] },
];

interface AppOptions {
  providers?: MemoryProviderInfo[];
  projects?: Array<{ id?: string; memoryProvider?: string | null }>;
  isAdmin?: boolean;
  ownerProjects?: string[] | ((projectId: string) => boolean);
  projectsKnown?: Record<string, { memoryProvider?: string | null }>;
  guard?: (c: Context, next: Next) => Promise<Response | void>;
  active?: boolean;
  withAudit?: boolean;
}

interface Harness {
  app: Hono;
  storage: StorageContext;
  audits: SecurityAuditEntry[];
  events: MemoryChangedInfo[];
}

function createApp(options: AppOptions = {}): Harness {
  const app = new Hono();
  const storage = createMemoryStorage();
  const audits: SecurityAuditEntry[] = [];
  const events: MemoryChangedInfo[] = [];
  const auditRepo: SecurityAuditRepository = {
    append: async (entry) => { audits.push(entry); },
    list: async () => [...audits].reverse(),
    clear: async () => { const count = audits.length; audits.length = 0; return count; },
  };
  const known = options.projectsKnown ?? { 'p-1': { memoryProvider: MEMORY_PROVIDER } };
  app.route('/api/v2/memory', createMemoryRoutes(
    {
      requireAuth,
      ...(options.isAdmin !== undefined
        ? { isAdmin: () => options.isAdmin === true }
        : {}),
    },
    {
      memory: { facts: storage.memoryFacts, indexes: storage.memoryIndexes },
      ...(options.guard ? { guard: options.guard as never } : {}),
      isPluginActive: (providerName: string) =>
        providerName === MEMORY_PROVIDER && (options.active ?? true),
      defaultProvider: MEMORY_PROVIDER,
      providers: () => options.providers ?? PROVIDERS,
      ...(options.projects ? { listProjects: () => options.projects ?? [] } : {}),
      ...(options.withAudit ? { securityAudit: auditRepo } : {}),
      ...(options.ownerProjects !== undefined
        ? {
          authorizeProjectOwner: async (_c: Context, projectId: string) => {
            if (typeof options.ownerProjects === 'function') {
              return options.ownerProjects(projectId);
            }
            return (options.ownerProjects ?? []).includes(projectId);
          },
        }
        : {}),
      resolveProject: async (projectId: string) => {
        const project = known[projectId];
        if (!project) return null;
        return { id: projectId, memoryProvider: project.memoryProvider ?? null };
      },
      onMemoryChanged: (info) => { events.push(info); },
    },
  ));
  return { app, storage, audits, events };
}

async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function errorCode(res: Response): Promise<string> {
  const body = await json(res);
  const error = body.error as { code?: string } | undefined;
  return error?.code ?? '';
}

async function patch(app: Hono, path: string, body: unknown): Promise<Response> {
  return app.request(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function seed(storage: StorageContext): Promise<void> {
  // Факты: инстансный legacy (без audience/scope), agent-факт, проектный,
  // межпроектный (`scope:'projects'`), чужой namespace.
  await storage.memoryFacts.save(makeFact({ id: 'f-legacy' }));
  await storage.memoryFacts.save(
    makeFact({ id: 'f-agent', audience: 'agent', agentRole: 'devops', scope: 'instance', status: 'candidate' }),
  );
  await storage.memoryFacts.save(
    makeFact({ id: 'f-proj', projectId: 'p-1', audience: 'shared', scope: 'project' }),
  );
  await storage.memoryFacts.save(
    makeFact({ id: 'f-multi', audience: 'shared', scope: 'projects', projectIds: ['p-1', 'p-2'] }),
  );
  await storage.memoryFacts.save(
    makeFact({ id: 'f-proj2', projectId: 'p-2', audience: 'shared', scope: 'project' }),
  );
  await storage.memoryFacts.save(makeFact({ id: 'f-other', namespace: OTHER_NAMESPACE, projectId: 'p-1' }));

  // Индексы: проектный p-1, инстансный, проектный p-2, чужой namespace.
  await storage.memoryIndexes.saveIndex(makeIndex({ id: 'i-proj', projectId: 'p-1', state: 'ready' }));
  await storage.memoryIndexes.replaceChunks('i-proj', 1, [makeChunk('i-proj', 1, 'c1'), makeChunk('i-proj', 1, 'c2')]);
  await storage.memoryIndexes.saveIndex(makeIndex({ id: 'i-inst', scope: 'instance', state: 'stale', projectId: undefined }));
  await storage.memoryIndexes.saveIndex(makeIndex({ id: 'i-proj2', projectId: 'p-2', state: 'failed' }));
  await storage.memoryIndexes.saveIndex(makeIndex({ id: 'i-other', namespace: OTHER_NAMESPACE, projectId: 'p-1' }));
}

describe('ADR-160 Ф8: GET /memory/providers', () => {
  it('отдаёт активные провайдеры и missing из project.memory.provider', async () => {
    const { app } = createApp({
      projects: [
        { id: 'p-1', memoryProvider: MEMORY_PROVIDER },
        { id: 'p-2', memoryProvider: 'missing-provider' },
        { id: 'p-3', memoryProvider: 'another-missing' },
        { id: 'p-4', memoryProvider: null },
      ],
    });
    const res = await app.request('/api/v2/memory/providers');
    expect(res.status).toBe(200);
    const body = await json<MemoryProvidersView>(res);
    expect(body.providers).toEqual([
      {
        name: MEMORY_PROVIDER,
        title: 'Память',
        description: 'Факты',
        capabilities: ['search', 'write'],
        version: '1.0.0',
        trustLevel: 'verified',
      },
    ]);
    // tools в ответ портала не уходит (не часть DTO провайдера).
    expect('tools' in (body.providers[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(body.missing).toEqual(['another-missing', 'missing-provider']);
  });

  it('без источника проектов missing пуст (не падает)', async () => {
    const { app } = createApp();
    const res = await app.request('/api/v2/memory/providers');
    expect(res.status).toBe(200);
    const body = await json<MemoryProvidersView>(res);
    expect(body.missing).toEqual([]);
    expect(body.providers).toHaveLength(1);
  });

  it('guard: доступ закрыт без прав', async () => {
    const { app } = createApp({ guard: deny });
    expect((await app.request('/api/v2/memory/providers')).status).toBe(403);
  });
});

describe('ADR-160 Ф8: GET /memory/providers/:name/stats', () => {
  it('агрегаты инстанса: факты по статусам/аудитории/скоупу и индексы по состояниям', async () => {
    const { app, storage } = createApp();
    await seed(storage);
    const res = await app.request(`/api/v2/memory/providers/${MEMORY_PROVIDER}/stats`);
    expect(res.status).toBe(200);
    const body = await json<MemoryProviderStatsView>(res);
    expect(body.provider).toBe(MEMORY_PROVIDER);
    expect(body.projectId).toBeNull();
    // 5 фактов в namespace (f-legacy, f-agent, f-proj, f-multi, f-proj2).
    expect(body.facts.total).toBe(5);
    expect(body.facts.byStatus).toEqual({ candidate: 1, active: 4, superseded: 0, retracted: 0 });
    // Легаси-факт без audience считается shared.
    expect(body.facts.byAudience).toEqual({ agent: 1, shared: 4 });
    // Легаси-факт без scope: без projectId → instance.
    expect(body.facts.byScope).toEqual({ project: 2, projects: 1, instance: 2 });
    // 3 индекса в namespace (i-proj, i-inst, i-proj2).
    expect(body.indexes.total).toBe(3);
    expect(body.indexes.byState).toEqual({ building: 0, ready: 1, stale: 1, failed: 1 });
    // Разбивка по областям: проектные (i-proj, i-proj2) и инстансный (i-inst).
    expect(body.indexes.byScope).toEqual({ project: 2, instance: 1 });
  });

  it('в скоупе проекта: видны projectId-матч, scope:projects с projectId и instance', async () => {
    const { app, storage } = createApp();
    await seed(storage);
    const res = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/stats?projectId=p-1`,
    );
    expect(res.status).toBe(200);
    const body = await json<MemoryProviderStatsView>(res);
    expect(body.projectId).toBe('p-1');
    // Видимо в p-1: f-legacy (instance), f-agent (instance), f-proj (p-1), f-multi (projects).
    // f-proj2 (p-2) не виден.
    expect(body.facts.total).toBe(4);
    expect(body.facts.byScope).toEqual({ project: 1, projects: 1, instance: 2 });
    // Индексы: i-proj (p-1) + i-inst (instance); i-proj2 (p-2) не виден.
    expect(body.indexes.total).toBe(2);
    expect(body.indexes.byState).toEqual({ building: 0, ready: 1, stale: 1, failed: 0 });
    expect(body.indexes.byScope).toEqual({ project: 1, instance: 1 });
  });

  it('неизвестный/неактивный провайдер → 404 MEMORY_PROVIDER_NOT_FOUND', async () => {
    const { app } = createApp({ active: false });
    const inactive = await app.request(`/api/v2/memory/providers/${MEMORY_PROVIDER}/stats`);
    expect(inactive.status).toBe(404);
    expect(await errorCode(inactive)).toBe('MEMORY_PROVIDER_NOT_FOUND');

    const unknown = await app.request('/api/v2/memory/providers/nope/stats');
    expect(unknown.status).toBe(404);
    expect(await errorCode(unknown)).toBe('MEMORY_PROVIDER_NOT_FOUND');
  });

  it('guard: доступ закрыт без прав', async () => {
    const { app } = createApp({ guard: deny });
    expect((await app.request(`/api/v2/memory/providers/${MEMORY_PROVIDER}/stats`)).status).toBe(403);
  });
});

describe('ADR-160 Ф8: DELETE /memory/providers/:name/data', () => {
  it('project-режим: удаляет факты/индексы проекта с чанками, пишет аудит и событие', async () => {
    const { app, storage, audits, events } = createApp({
      isAdmin: false,
      ownerProjects: ['p-1'],
      withAudit: true,
    });
    await seed(storage);

    const res = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?projectId=p-1`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(200);
    const body = await json<MemoryProviderDataClearResult>(res);
    expect(body).toEqual({
      provider: MEMORY_PROVIDER,
      projectId: 'p-1',
      deletedFacts: 1,
      deletedIndexes: 1,
    });

    // Факт проекта p-1 удалён; остальные (включая projects-факт и чужой namespace) — нет.
    expect(await storage.memoryFacts.get('f-proj')).toBeNull();
    expect(await storage.memoryFacts.get('f-proj2')).not.toBeNull();
    expect(await storage.memoryFacts.get('f-multi')).not.toBeNull();
    expect(await storage.memoryFacts.get('f-other')).not.toBeNull();
    // Индекс p-1 удалён вместе с чанками; инстансный и чужой namespace — нет.
    expect(await storage.memoryIndexes.getIndex('i-proj')).toBeNull();
    expect(await storage.memoryIndexes.countChunks('i-proj')).toBe(0);
    expect(await storage.memoryIndexes.getIndex('i-inst')).not.toBeNull();
    expect(await storage.memoryIndexes.getIndex('i-other')).not.toBeNull();

    // Аудит: scope 'memory', action 'clear', без текстов фактов.
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      scope: 'memory',
      action: 'clear',
      source: 'runtime',
      before: null,
      after: {
        provider: MEMORY_PROVIDER,
        projectId: 'p-1',
        deletedFacts: 1,
        deletedIndexes: 1,
      },
    });
    expect(JSON.stringify(audits[0])).not.toContain('Fleet');

    // Событие: scope facts, action delete, provider.
    expect(events).toEqual([
      { scope: 'facts', action: 'delete', provider: MEMORY_PROVIDER },
    ]);
  });

  it('EDITOR/чужая роль → 403 FORBIDDEN, данные не удаляются, события нет', async () => {
    const { app, storage, audits, events } = createApp({
      isAdmin: false,
      ownerProjects: [],
      withAudit: true,
    });
    await seed(storage);
    const res = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?projectId=p-1`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('FORBIDDEN');
    expect(await storage.memoryFacts.get('f-proj')).not.toBeNull();
    expect(await storage.memoryIndexes.getIndex('i-proj')).not.toBeNull();
    expect(audits).toEqual([]);
    expect(events).toEqual([]);
  });

  it('ADMIN удаляет данные проекта даже без владения', async () => {
    const { app, storage } = createApp({ isAdmin: true, ownerProjects: [] });
    await seed(storage);
    const res = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?projectId=p-1`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(200);
    expect((await json<MemoryProviderDataClearResult>(res)).deletedFacts).toBe(1);
  });

  it('scope=instance: только ADMIN (иначе 403), удаляет всё и пишет аудит purge', async () => {
    const nonAdmin = createApp({ isAdmin: false });
    await seed(nonAdmin.storage);
    const denied = await nonAdmin.app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=instance`,
      { method: 'DELETE' },
    );
    expect(denied.status).toBe(403);
    expect(await errorCode(denied)).toBe('FORBIDDEN');
    expect(await nonAdmin.storage.memoryFacts.get('f-legacy')).not.toBeNull();

    const admin = createApp({ isAdmin: true, withAudit: true });
    await seed(admin.storage);
    const res = await admin.app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=instance`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(200);
    const body = await json<MemoryProviderDataClearResult>(res);
    expect(body).toEqual({
      provider: MEMORY_PROVIDER,
      projectId: null,
      deletedFacts: 5,
      deletedIndexes: 3,
    });
    expect(await admin.storage.memoryFacts.get('f-legacy')).toBeNull();
    expect(await admin.storage.memoryFacts.get('f-proj2')).toBeNull();
    // Чужой namespace не тронут.
    expect(await admin.storage.memoryFacts.get('f-other')).not.toBeNull();
    expect(await admin.storage.memoryIndexes.getIndex('i-inst')).toBeNull();
    expect(await admin.storage.memoryIndexes.getIndex('i-other')).not.toBeNull();
    expect(admin.audits[0]).toMatchObject({
      scope: 'memory',
      action: 'purge',
      after: { provider: MEMORY_PROVIDER, projectId: null, deletedFacts: 5, deletedIndexes: 3 },
    });
    expect(admin.events).toEqual([
      { scope: 'facts', action: 'delete', provider: MEMORY_PROVIDER },
    ]);
  });

  it('scope=instance вместе с projectId → 400; ни того, ни другого → 400', async () => {
    const { app, storage } = createApp({ isAdmin: true });
    await seed(storage);
    const both = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=instance&projectId=p-1`,
      { method: 'DELETE' },
    );
    expect(both.status).toBe(400);
    expect(await errorCode(both)).toBe('VALIDATION_ERROR');

    const neither = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data`,
      { method: 'DELETE' },
    );
    expect(neither.status).toBe(400);
    expect(await errorCode(neither)).toBe('VALIDATION_ERROR');

    const badScope = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=project`,
      { method: 'DELETE' },
    );
    expect(badScope.status).toBe(400);
  });

  it('неизвестный/неактивный провайдер → 404', async () => {
    const { app } = createApp({ isAdmin: true, active: false });
    const inactive = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=instance`,
      { method: 'DELETE' },
    );
    expect(inactive.status).toBe(404);
    expect(await errorCode(inactive)).toBe('MEMORY_PROVIDER_NOT_FOUND');

    const unknown = await app.request(
      '/api/v2/memory/providers/nope/data?scope=instance',
      { method: 'DELETE' },
    );
    expect(unknown.status).toBe(404);
    expect(await errorCode(unknown)).toBe('MEMORY_PROVIDER_NOT_FOUND');
  });

  it('несуществующий проект → 404 PROJECT_NOT_FOUND (404 раньше 403)', async () => {
    const { app } = createApp({ isAdmin: false, ownerProjects: [] });
    const res = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?projectId=p-nope`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('PROJECT_NOT_FOUND');
  });

  it('удаление при нуле записей не публикует событие', async () => {
    const { app, events } = createApp({ isAdmin: true, withAudit: true });
    const res = await app.request(
      `/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=instance`,
      { method: 'DELETE' },
    );
    expect(res.status).toBe(200);
    expect(events).toEqual([]);
  });

  it('guard: доступ закрыт без прав', async () => {
    const { app } = createApp({ guard: deny });
    expect(
      (await app.request(`/api/v2/memory/providers/${MEMORY_PROVIDER}/data?scope=instance`, {
        method: 'DELETE',
      })).status,
    ).toBe(403);
  });
});

describe('ADR-160 Ф8: фильтры GET /memory/facts', () => {
  it('audience/scope/agentRole/tags фильтруют по И; DTO содержит новые поля', async () => {
    const { app, storage } = createApp();
    await seed(storage);

    const agent = await json<{ items: MemoryFactRecord[] }>(
      await app.request('/api/v2/memory/facts?status=all&audience=agent'),
    );
    expect(agent.items.map((f) => f.id)).toEqual(['f-agent']);
    expect(agent.items[0]).toMatchObject({
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
    });

    const projectsScope = await json<{ items: MemoryFactRecord[] }>(
      await app.request('/api/v2/memory/facts?status=all&scope=projects'),
    );
    expect(projectsScope.items.map((f) => f.id)).toEqual(['f-multi']);
    expect(projectsScope.items[0]!.projectIds).toEqual(['p-1', 'p-2']);

    const byRole = await json<{ items: MemoryFactRecord[] }>(
      await app.request('/api/v2/memory/facts?status=all&agentRole=devops'),
    );
    expect(byRole.items.map((f) => f.id)).toEqual(['f-agent']);

    // Теги: нормализуются (регистр/пробелы), фильтр — «содержит все».
    await storage.memoryFacts.save(
      makeFact({ id: 'f-tags', audience: 'shared', scope: 'instance', tags: ['fleet', 'deploy.v2'] }),
    );
    const byTag = await json<{ items: MemoryFactRecord[] }>(
      await app.request('/api/v2/memory/facts?status=all&tags=%20Fleet%20,DEPLOY.V2'),
    );
    expect(byTag.items.map((f) => f.id)).toEqual(['f-tags']);
    expect(byTag.items[0]!.tags).toEqual(['fleet', 'deploy.v2']);
  });

  it('projectId=P — видимые в проекте (project + projects-scope + instance)', async () => {
    const { app, storage } = createApp();
    await seed(storage);
    const all = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&projectId=p-1'),
    );
    expect(all.total).toBe(4);
    expect(all.items.map((f) => f.id).sort()).toEqual(['f-agent', 'f-legacy', 'f-multi', 'f-proj']);
    // f-proj2 (p-2) и чужой namespace не попадают.
    expect(all.items.some((f) => f.id === 'f-proj2')).toBe(false);
    // По умолчанию — только active среди видимых.
    const active = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?projectId=p-1'),
    );
    expect(active.total).toBe(3);
    expect(active.items.map((f) => f.id).sort()).toEqual(['f-legacy', 'f-multi', 'f-proj']);
  });

  it('scope=project,projects — список значений через запятую', async () => {
    const { app, storage } = createApp();
    await seed(storage);
    const list = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&scope=project,projects'),
    );
    expect(list.total).toBe(3);
    expect(list.items.map((f) => f.id).sort()).toEqual(['f-multi', 'f-proj', 'f-proj2']);
    const inProject = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&projectId=p-1&scope=project,projects'),
    );
    expect(inProject.items.map((f) => f.id).sort()).toEqual(['f-multi', 'f-proj']);
  });

  it('ids=a,b — только указанные id; total = число под фильтрами', async () => {
    const { app, storage } = createApp();
    await seed(storage);
    const list = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&ids=f-proj,f-multi'),
    );
    expect(list.total).toBe(2);
    expect(list.items.map((f) => f.id).sort()).toEqual(['f-multi', 'f-proj']);
    const paged = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&limit=1&ids=f-proj,f-multi'),
    );
    expect(paged.items).toHaveLength(1);
    expect(paged.total).toBe(2);
    // trim/дедуп; чужой namespace по id не отдаётся
    const dedup = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&ids=%20f-proj%20,%20f-proj%20,,%20f-other'),
    );
    expect(dedup.total).toBe(1);
    expect(dedup.items[0]!.id).toBe('f-proj');
    // status=all работает и на пути в памяти: f-agent — candidate
    const activeOnly = await json<{ total: number }>(
      await app.request('/api/v2/memory/facts?ids=f-agent'),
    );
    expect(activeOnly.total).toBe(0);
    const allStatuses = await json<{ items: MemoryFactRecord[]; total: number }>(
      await app.request('/api/v2/memory/facts?status=all&ids=f-agent'),
    );
    expect(allStatuses.total).toBe(1);
    expect(allStatuses.items[0]!.id).toBe('f-agent');
  });

  it('невалидные значения фильтров → 400 VALIDATION_ERROR', async () => {
    const { app } = createApp();
    for (const qs of [
      'audience=nope',
      'scope=nope',
      'scope=project,nope',
      'tags=bad%20tag',
      'tags=-bad',
      'tags=a,b,c,d,e,f,g,h,i',
    ]) {
      const res = await app.request(`/api/v2/memory/facts?status=all&${qs}`);
      expect(res.status, qs).toBe(400);
      expect(await errorCode(res), qs).toBe('VALIDATION_ERROR');
    }
  });
});

describe('ADR-160 Ф8: PATCH /memory/facts/:id', () => {
  it('владелец проекта меняет audience/scope/projectIds/tags; событие и обновлённый DTO', async () => {
    const { app, storage, events } = createApp({
      isAdmin: false,
      ownerProjects: ['p-1'],
    });
    await seed(storage);
    await storage.memoryFacts.save(
      makeFact({ id: 'f-edit', projectId: 'p-1', audience: 'shared', scope: 'project' }),
    );

    const res = await patch(app, '/api/v2/memory/facts/f-edit', {
      audience: 'agent',
      scope: 'instance',
      tags: [' Fleet ', 'DEPLOY'],
    });
    // audience: 'agent' без agentRole у факта → 400 (проверяем ниже), сначала
    // убедимся в валидации, затем выдадим agentRole через прямое сохранение.
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('VALIDATION_ERROR');

    await storage.memoryFacts.save(
      makeFact({
        id: 'f-edit2',
        projectId: 'p-1',
        audience: 'shared',
        scope: 'project',
        agentRole: 'devops',
      }),
    );
    const ok = await patch(app, '/api/v2/memory/facts/f-edit2', {
      audience: 'agent',
      scope: 'instance',
      tags: [' Fleet ', 'DEPLOY'],
    });
    expect(ok.status).toBe(200);
    const updated = await json<MemoryFactRecord>(ok);
    expect(updated).toMatchObject({
      id: 'f-edit2',
      audience: 'agent',
      scope: 'instance',
      agentRole: 'devops',
      tags: ['fleet', 'deploy'],
    });
    expect(updated.updatedAt).not.toBe('2026-10-12T00:00:00.000Z');
    expect(events).toEqual([
      { scope: 'facts', action: 'update', id: 'f-edit2', provider: MEMORY_PROVIDER },
    ]);
  });

  it('scope: projects требует непустой projectIds; projectIds при другом scope → 400', async () => {
    const { app, storage } = createApp({ isAdmin: true });
    await seed(storage);
    await storage.memoryFacts.save(
      makeFact({ id: 'f-p', projectId: 'p-1', audience: 'shared', scope: 'project' }),
    );

    const empty = await patch(app, '/api/v2/memory/facts/f-p', { scope: 'projects', projectIds: [] });
    expect(empty.status).toBe(400);
    expect(await errorCode(empty)).toBe('VALIDATION_ERROR');

    const missing = await patch(app, '/api/v2/memory/facts/f-p', { scope: 'projects' });
    expect(missing.status).toBe(400);

    const mismatch = await patch(app, '/api/v2/memory/facts/f-p', { projectIds: ['p-1'] });
    expect(mismatch.status).toBe(400);

    const ok = await patch(app, '/api/v2/memory/facts/f-p', {
      scope: 'projects',
      projectIds: ['p-1', ' p-2 ', 'p-1'],
    });
    expect(ok.status).toBe(200);
    const updated = await json<MemoryFactRecord>(ok);
    expect(updated.scope).toBe('projects');
    expect(updated.projectIds).toEqual(['p-1', 'p-2']);
  });

  it('audience: agent допустим только при наличии agentRole', async () => {
    const { app, storage } = createApp({ isAdmin: true });
    await seed(storage);
    await storage.memoryFacts.save(
      makeFact({ id: 'f-no-role', projectId: 'p-1', audience: 'shared', scope: 'project' }),
    );
    const res = await patch(app, '/api/v2/memory/facts/f-no-role', { audience: 'agent' });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('VALIDATION_ERROR');
  });

  it('валидация тела: пустое тело, лишние поля, неверные enum/типы, плохие теги → 400', async () => {
    const { app, storage } = createApp({ isAdmin: true });
    await seed(storage);
    await storage.memoryFacts.save(
      makeFact({ id: 'f-v', projectId: 'p-1', audience: 'shared', scope: 'project', agentRole: 'devops' }),
    );
    const badBodies: unknown[] = [
      {},
      { audience: 'nope' },
      { scope: 'nope' },
      { audience: 'shared', extra: 1 },
      { projectIds: 'p-1' },
      { projectIds: [''] },
      { projectIds: [1] },
      { tags: 'fleet' },
      { tags: ['bad tag'] },
      { tags: ['-bad'] },
      { tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] },
      { tags: [1] },
    ];
    for (const body of badBodies) {
      const res = await patch(app, '/api/v2/memory/facts/f-v', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(res), JSON.stringify(body)).toBe('VALIDATION_ERROR');
    }
  });

  it('права: instance-факт — только ADMIN; проектный — владелец или ADMIN', async () => {
    // instance-факт: без ADMIN → 403.
    const nonAdmin = createApp({ isAdmin: false, ownerProjects: ['p-1'] });
    await seed(nonAdmin.storage);
    const deniedInstance = await patch(nonAdmin.app, '/api/v2/memory/facts/f-legacy', { tags: ['x'] });
    expect(deniedInstance.status).toBe(403);
    expect(await errorCode(deniedInstance)).toBe('FORBIDDEN');

    // проектный факт p-1: владелец → 200; не владелец → 403.
    const owner = createApp({ isAdmin: false, ownerProjects: ['p-1'] });
    await seed(owner.storage);
    const ok = await patch(owner.app, '/api/v2/memory/facts/f-proj', { tags: ['x'] });
    expect(ok.status).toBe(200);

    const stranger = createApp({ isAdmin: false, ownerProjects: [] });
    await seed(stranger.storage);
    const deniedProject = await patch(stranger.app, '/api/v2/memory/facts/f-proj', { tags: ['x'] });
    expect(deniedProject.status).toBe(403);

    // ADMIN правит instance-факт.
    const admin = createApp({ isAdmin: true });
    await seed(admin.storage);
    const adminPatch = await patch(admin.app, '/api/v2/memory/facts/f-legacy', {
      audience: 'shared',
      scope: 'instance',
      tags: ['fleet'],
    });
    expect(adminPatch.status).toBe(200);
  });

  it('межпроектный факт (scope: projects) — только ADMIN', async () => {
    const nonAdmin = createApp({ isAdmin: false, ownerProjects: ['p-1'] });
    await seed(nonAdmin.storage);
    const res = await patch(nonAdmin.app, '/api/v2/memory/facts/f-multi', { tags: ['x'] });
    expect(res.status).toBe(403);
  });

  it('нет факта / чужой namespace → 404 MEMORY_FACT_NOT_FOUND', async () => {
    const { app, storage } = createApp({ isAdmin: true });
    await seed(storage);
    const missing = await patch(app, '/api/v2/memory/facts/nope', { tags: ['x'] });
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe('MEMORY_FACT_NOT_FOUND');

    const foreign = await patch(app, '/api/v2/memory/facts/f-other', { tags: ['x'] });
    expect(foreign.status).toBe(404);
    expect(await errorCode(foreign)).toBe('MEMORY_FACT_NOT_FOUND');
  });

  it('guard: доступ закрыт без прав', async () => {
    const { app } = createApp({ guard: deny });
    expect((await patch(app, '/api/v2/memory/facts/f-1', { tags: ['x'] })).status).toBe(403);
  });
});
