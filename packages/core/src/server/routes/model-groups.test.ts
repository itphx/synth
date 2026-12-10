/**
 * ADR-156: `/api/v2/model-groups` — CRUD, валидация, ACL и публикация.
 *
 * Контракты:
 *  - `GET /` — постранично (`limit`/`offset`/`next_offset`), только доступные
 *    принципалу группы (ACL группы — как у модели), проектная проекция по
 *    `?project_id=` (нужен хоть один разрешённый проектом вариант);
 *  - `POST /` — upsert (201 при создании, 200 при замене); `PATCH /:id` —
 *    частичное обновление; `DELETE /:id` — 204;
 *  - валидация: несуществующая пара в каталоге, дубликаты пар, пустой список,
 *    неизвестная стратегия, битый ACL — `400 VALIDATION_ERROR` без записи;
 *  - права: чтение — свободно, мутации — под `writeGuard`;
 *  - каждая мутация публикует `models.updated` (`action:'group'`, инвариант 27).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelConfig, ModelGroup, ProviderConfig } from '@itphx/synth-shared';
import { createModelGroupRoutes } from './model-groups.js';
import { JsonStore } from '../../storage/json-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { ModelsChangedInfo } from '../../events/models-events.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

function group(id: string, overrides: Partial<ModelGroup> = {}): ModelGroup {
  return {
    id,
    enabled: true,
    strategy: 'priority',
    variants: [{ provider: 'p1', model: 'm1' }],
    ...overrides,
  };
}

describe('routes/model-groups', () => {
  let tmpDir: string;
  let groupStore: JsonStore<ModelGroup>;
  let providerStore: JsonStore<ProviderConfig>;
  let modelStore: JsonStore<ModelConfig>;
  let published: ModelsChangedInfo[];
  let app: ReturnType<typeof createModelGroupRoutes>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-groups-'));
    groupStore = new JsonStore<ModelGroup>({ dataDir: tmpDir, subdir: 'model-groups' });
    providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
    published = [];
    app = createModelGroupRoutes(createMockAuth(), groupStore, {
      providerStore,
      modelStore,
      onModelsChanged: (info) => published.push(info),
    });
    await providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await providerStore.save('p2', { name: 'p2', type: 'openai', baseUrl: 'http://p2.local', enabled: true });
    await modelStore.save('p1/m1', { id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true });
    await modelStore.save('p2/m2', { id: 'p2/m2', name: 'm2', provider: 'p2', enabled: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST / создаёт группу и публикует models.updated(action:group)', async () => {
    const response = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'fast',
        displayName: 'Быстрая',
        strategy: 'least_busy',
        variants: [
          { provider: 'p1', model: 'm1' },
          { provider: 'p2', model: 'm2', priority: 2 },
        ],
      }),
    });

    expect(response.status).toBe(201);
    const body = await response.json() as { group: ModelGroup };
    expect(body.group).toMatchObject({ id: 'fast', displayName: 'Быстрая', strategy: 'least_busy', enabled: true });
    expect(body.group.variants).toHaveLength(2);
    expect(await groupStore.load('fast')).toMatchObject({ id: 'fast' });
    expect(published).toEqual([{ action: 'group' }]);
  });

  it('POST / с существующим id — замена записи (200)', async () => {
    await groupStore.save('fast', group('fast'));
    const response = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'fast', strategy: 'round_robin', variants: [{ provider: 'p2', model: 'm2' }] }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { group: ModelGroup };
    expect(body.group.strategy).toBe('round_robin');
    expect(body.group.variants[0]).toMatchObject({ provider: 'p2', model: 'm2' });
  });

  it('POST / — несуществующая пара в каталоге отклоняется (400)', async () => {
    const response = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bad', strategy: 'priority', variants: [{ provider: 'p1', model: 'ghost' }] }),
    });
    expect(response.status).toBe(400);
    const body = await response.json() as ErrorBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details).toMatchObject({ field: 'variants', provider: 'p1', model: 'ghost' });
    expect(await groupStore.load('bad')).toBeNull();
    expect(published).toEqual([]);
  });

  it('POST / — дубликаты пар, пустой список, неизвестная стратегия, битый ACL (400)', async () => {
    const duplicate = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'dup',
        strategy: 'priority',
        variants: [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm1' }],
      }),
    });
    expect(duplicate.status).toBe(400);
    expect((await duplicate.json() as ErrorBody).error.message).toContain('дважды');

    const empty = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'empty', strategy: 'priority', variants: [] }),
    });
    expect(empty.status).toBe(400);

    const strategy = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'strat', strategy: 'magic', variants: [{ provider: 'p1', model: 'm1' }] }),
    });
    expect(strategy.status).toBe(400);

    const access = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'acl',
        strategy: 'priority',
        variants: [{ provider: 'p1', model: 'm1' }],
        access: { allowRoles: ['SUPERUSER'] },
      }),
    });
    expect(access.status).toBe(400);
    expect(published).toEqual([]);
  });

  it('PATCH /:id обновляет частично и не даёт переименовать id', async () => {
    await groupStore.save('fast', group('fast'));
    const ok = await app.request('/fast', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Новое имя', enabled: false }),
    });
    expect(ok.status).toBe(200);
    const body = await ok.json() as { group: ModelGroup };
    expect(body.group).toMatchObject({ id: 'fast', displayName: 'Новое имя', enabled: false, strategy: 'priority' });
    expect(published).toEqual([{ action: 'group' }]);

    const rename = await app.request('/fast', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'other' }),
    });
    expect(rename.status).toBe(400);
  });

  it('GET /:id и GET / — 404 и постраничная выдача', async () => {
    await groupStore.save('a', group('a'));
    await groupStore.save('b', group('b'));

    const one = await app.request('/a');
    expect(one.status).toBe(200);
    const missing = await app.request('/nope');
    expect(missing.status).toBe(404);
    expect((await missing.json() as ErrorBody).error.code).toBe('group_not_found');

    const list = await app.request('/?limit=1&offset=0');
    expect(list.status).toBe(200);
    const page = await list.json() as { groups: ModelGroup[]; total: number; next_offset: number | null };
    expect(page.total).toBe(2);
    expect(page.groups).toHaveLength(1);
    expect(page.next_offset).toBe(1);

    const badLimit = await app.request('/?limit=abc');
    expect(badLimit.status).toBe(400);
  });

  it('DELETE /:id — 204, повтор — 404', async () => {
    await groupStore.save('a', group('a'));
    const removed = await app.request('/a', { method: 'DELETE' });
    expect(removed.status).toBe(204);
    expect(published).toEqual([{ action: 'group' }]);
    const again = await app.request('/a', { method: 'DELETE' });
    expect(again.status).toBe(404);
  });

  it('ACL группы: недоступная принципалу группа не видна и не читается', async () => {
    await groupStore.save('secret', group('secret', { access: { allowRoles: ['ADMIN'] } }));
    await groupStore.save('open', group('open'));
    const restricted = createModelGroupRoutes(createMockAuth(), groupStore, {
      providerStore,
      modelStore,
      getPrincipal: () => ({ userId: 'u1', roles: ['USER'] }),
    });

    const list = await restricted.request('/');
    const page = await list.json() as { groups: ModelGroup[]; total: number };
    expect(page.groups.map((item) => item.id)).toEqual(['open']);
    expect(page.total).toBe(1);

    const one = await restricted.request('/secret');
    expect(one.status).toBe(404);
  });

  it('проектная проекция: группа без разрешённого проектом варианта скрыта', async () => {
    await groupStore.save('p1-only', group('p1-only'));
    await groupStore.save('p2-only', group('p2-only', { variants: [{ provider: 'p2', model: 'm2' }] }));
    const projected = createModelGroupRoutes(createMockAuth(), groupStore, {
      providerStore,
      modelStore,
      getProjectLlm: () => ({ allowedModels: [{ provider: 'p2', model: 'm2' }] }),
    });

    const list = await projected.request('/?project_id=proj');
    const page = await list.json() as { groups: ModelGroup[] };
    expect(page.groups.map((item) => item.id)).toEqual(['p2-only']);
  });

  it('мутации закрыты writeGuard, чтение — нет', async () => {
    let guarded = 0;
    const withGuard = createModelGroupRoutes(createMockAuth(), groupStore, {
      providerStore,
      modelStore,
      writeGuard: async (c: Context, _next: Next) => {
        guarded += 1;
        return c.json({ error: { code: 'FORBIDDEN', message: 'нет прав' } }, 403);
      },
    });

    const list = await withGuard.request('/');
    expect(list.status).toBe(200);
    expect(guarded).toBe(0);

    const create = await withGuard.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'x', strategy: 'priority', variants: [{ provider: 'p1', model: 'm1' }] }),
    });
    expect(create.status).toBe(403);
    expect(guarded).toBe(1);
  });
});
