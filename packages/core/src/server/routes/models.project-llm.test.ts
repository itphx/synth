/**
 * `GET /api/v2/models?project_id=…` × проектный allowlist моделей
 * (`project.llm.allowedModels`, п.13).
 *
 * Список каталога — первое место, где пользователь узнаёт о модели: без этого
 * фильтра UI показал бы модель, а создание сессии/ход ответили бы `403
 * MODEL_FORBIDDEN` («вижу, выбрать могу, а ход не идёт»). Поэтому фильтр стоит
 * **до** пагинации — `total`/`next_offset` обязаны считать только разрешённые
 * проектом записи, иначе страница №2 окажется пустой при непустом `total`.
 *
 * Без `project_id` (или без опции `getProjectLlm`) поведение прежнее; фильтр —
 * **пересечение** с ACL: одна и та же точка «до пагинации», два независимых
 * правила.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { Hono } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelRoutes } from './models.js';
import { JsonStore } from '../../storage/json-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { ModelAccessPrincipal } from '../../models/model-access.js';
import type { ModelConfig, ProjectLlmSettings, ProviderConfig } from '@itphx/synth-shared';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface ModelPage {
  models: Array<{ id: string; name: string; provider: string }>;
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

/** Обычный пользователь: `p1/locked` ему закрыта ACL. */
const USER: ModelAccessPrincipal = { userId: 'u1', roles: ['USER'], groups: [] };

describe('routes/models: GET / — проектный allowlist моделей', () => {
  let tmpDir: string;
  let modelStore: JsonStore<ModelConfig>;
  let providerStore: JsonStore<ProviderConfig>;
  /** Секции `llm` по id проекта (`null` — секции нет). */
  let projects: Map<string, ProjectLlmSettings | null>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-models-project-llm-'));
    modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
    providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    await providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await providerStore.save('p2', { name: 'p2', type: 'openai', baseUrl: 'http://p2.local', enabled: true });
    for (const name of ['a1', 'a2', 'a3']) {
      await modelStore.save(`p1/${name}`, { id: `p1/${name}`, name, provider: 'p1', enabled: true });
    }
    await modelStore.save('p1/locked', {
      id: 'p1/locked',
      name: 'locked',
      provider: 'p1',
      enabled: true,
      access: { allowRoles: ['ADMIN'] },
    });
    await modelStore.save('p2/b1', { id: 'p2/b1', name: 'b1', provider: 'p2', enabled: true });
    projects = new Map();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeApp(opts: { withPrincipal?: boolean; withProject?: boolean } = {}) {
    const app = new Hono();
    app.route('/api/v2/models', createModelRoutes(
      createMockAuth(),
      modelStore,
      providerStore,
      new Map<string, ModelConfig>(),
      {
        ...(opts.withPrincipal ? { getPrincipal: () => USER } : {}),
        ...(opts.withProject ? { getProjectLlm: (id: string) => projects.get(id) ?? null } : {}),
      },
    ));
    return app;
  }

  async function page(app: Hono, query = ''): Promise<ModelPage> {
    const res = await app.request(`/api/v2/models${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as ModelPage;
  }

  const names = (body: ModelPage) => body.models.map((m) => `${m.provider}/${m.name}`);

  it('без project_id каталог не меняется', async () => {
    const app = makeApp({ withProject: true });
    const all = await page(app);
    expect(all.total).toBe(5);
    projects.set('proj-1', { allowedModels: [{ provider: 'p1', model: 'a1' }] });
    // Параметр не передан — прежнее поведение (allowlist не применяется).
    expect((await page(app)).total).toBe(5);
  });

  it('allowlist проекта сужает выдачу и total', async () => {
    const app = makeApp({ withProject: true });
    projects.set('proj-1', { allowedModels: [{ provider: 'p1', model: 'a1' }] });

    const body = await page(app, '?project_id=proj-1');
    expect(names(body)).toEqual(['p1/a1']);
    expect(body.total).toBe(1);
    expect(body.next_offset).toBeNull();
  });

  it('total/next_offset считаются после фильтра, а не до него', async () => {
    const app = makeApp({ withProject: true });
    projects.set('proj-1', {
      allowedModels: [
        { provider: 'p1', model: 'a1' },
        { provider: 'p1', model: 'a2' },
        { provider: 'p2', model: 'b1' },
      ],
    });

    const first = await page(app, '?project_id=proj-1&limit=2');
    expect(first.total).toBe(3);
    expect(names(first)).toEqual(['p1/a1', 'p1/a2']);
    expect(first.next_offset).toBe(2);

    const second = await page(app, `?project_id=proj-1&limit=2&offset=${first.next_offset}`);
    expect(names(second)).toEqual(['p2/b1']);
    expect(second.total).toBe(3);
    expect(second.next_offset).toBeNull();
  });

  it('пустой список = «ограничения нет»', async () => {
    const app = makeApp({ withProject: true });
    projects.set('proj-1', { allowedModels: [] });
    expect((await page(app, '?project_id=proj-1')).total).toBe(5);
  });

  it('проект без секции llm ограничений не вводит', async () => {
    const app = makeApp({ withProject: true });
    projects.set('proj-1', null);
    expect((await page(app, '?project_id=proj-1')).total).toBe(5);
  });

  it('фильтр — пересечение с ACL: проект разрешает, ACL закрывает → модели нет', async () => {
    const app = makeApp({ withPrincipal: true, withProject: true });
    projects.set('proj-1', {
      allowedModels: [
        { provider: 'p1', model: 'a1' },
        { provider: 'p1', model: 'locked' },
      ],
    });

    const body = await page(app, '?project_id=proj-1');
    expect(names(body)).toEqual(['p1/a1']);
    expect(body.total).toBe(1);
  });

  it('ошибка резолвера проекта не ломает каталог (best-effort)', async () => {
    const bare = new Hono();
    bare.route('/api/v2/models', createModelRoutes(
      createMockAuth(),
      modelStore,
      providerStore,
      new Map<string, ModelConfig>(),
      { getProjectLlm: () => { throw new Error('storage down'); } },
    ));
    expect((await page(bare, '?project_id=proj-1')).total).toBe(5);
  });

  it('без опции getProjectLlm параметр project_id игнорируется', async () => {
    const app = makeApp();
    expect((await page(app, '?project_id=proj-1')).total).toBe(5);
  });
});
