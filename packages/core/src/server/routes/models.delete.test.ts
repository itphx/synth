/**
 * `DELETE /api/v2/models/:id` — удаление модели с проверкой ссылок.
 *
 * Прежде модель удалялась «молча»: агент, дефолт провайдера и runtime-дефолт
 * инстанса продолжали на неё ссылаться, и первый же ход падал уже в чате.
 * Новый контракт:
 * - ссылки собираются из трёх источников (`agent` по `model`+`provider`,
 *   `provider-default`, `instance-default`) и без `force` дают
 *   `409 MODEL_IN_USE` + `details.refs`;
 * - `?force=1` **очищает** ссылки и только потом удаляет модель (висячих
 *   ссылок не остаётся);
 * - удаление пишет **tombstone** (`StorageContext.modelRemovals`), иначе
 *   `POST /models/fetch` воссоздаёт удалённую модель первым же «Обновить».
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelRoutes } from './models.js';
import { JsonStore } from '../../storage/json-store.js';
import { MemoryDocumentRepository } from '../../storage/memory/document-repository.js';
import type { RemovedModelRecord } from '../../storage/model-removals.js';
import type { DefaultModelPair } from '../../storage/runtime-settings.js';
import type { AuthKit } from '../../auth/local.js';
import type { AgentDefinition, ModelConfig, ProviderConfig } from '@itphx/synth-shared';
import type { ModelsChangedInfo } from '../../events/models-events.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface DeleteEnv {
  app: ReturnType<typeof createModelRoutes>;
  modelStore: JsonStore<ModelConfig>;
  providerStore: JsonStore<ProviderConfig>;
  modelCache: Map<string, ModelConfig>;
  providerCache: Map<string, ProviderConfig>;
  agentStore: MemoryDocumentRepository<AgentDefinition>;
  removals: MemoryDocumentRepository<RemovedModelRecord>;
  clearDefaultModel: ReturnType<typeof vi.fn>;
  published: ModelsChangedInfo[];
}

async function makeApp(
  tmpDir: string,
  opts: { defaultPair?: DefaultModelPair | null } = {},
): Promise<DeleteEnv> {
  const modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const modelCache = new Map<string, ModelConfig>();
  const providerCache = new Map<string, ProviderConfig>();
  const agentStore = new MemoryDocumentRepository<AgentDefinition>();
  const removals = new MemoryDocumentRepository<RemovedModelRecord>();
  const clearDefaultModel = vi.fn(async () => {});
  const published: ModelsChangedInfo[] = [];

  const app = createModelRoutes(createMockAuth(), modelStore, providerStore, modelCache, {
    providerCache,
    getDefaultModel: async () => opts.defaultPair ?? null,
    clearDefaultModel,
    agentStore,
    removals,
    onModelsChanged: (info) => published.push(info),
  });

  return {
    app,
    modelStore,
    providerStore,
    modelCache,
    providerCache,
    agentStore,
    removals,
    clearDefaultModel,
    published,
  };
}

async function seedProvider(
  store: JsonStore<ProviderConfig>,
  name = 'p1',
  overrides: Partial<ProviderConfig> = {},
): Promise<ProviderConfig> {
  const provider: ProviderConfig = {
    name,
    type: 'openai',
    baseUrl: `http://${name}.local`,
    enabled: true,
    ...overrides,
  };
  await store.save(name, provider);
  return provider;
}

async function seedModel(
  store: JsonStore<ModelConfig>,
  provider = 'p1',
  name = 'm1',
  overrides: Partial<ModelConfig> = {},
): Promise<ModelConfig> {
  const model: ModelConfig = {
    id: `${provider}/${name}`,
    name,
    provider,
    enabled: true,
    ...overrides,
  };
  await store.save(model.id, model);
  return model;
}

/**
 * Путь модели: id каталога — `<provider>/<model>`, поэтому слэш кодируется
 * (`%2F`) — иначе Hono-параметр `:id` не матчится и роут отвечает 404
 * (так же ходит UI-клиент, `encodeURIComponent(modelId)`).
 */
function modelPath(id: string): string {
  return `/${encodeURIComponent(id)}`;
}

describe('routes/models (core): DELETE /:id — ссылки и tombstone', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-delete-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('без ссылок → 204, документ и кеш очищены, tombstone записан, событие опубликовано', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore);
    const model = await seedModel(env.modelStore, 'p1', 'm1', { contextWindow: 4096 });
    env.modelCache.set(model.id, model);

    const res = await env.app.request(modelPath('p1/m1'), { method: 'DELETE' });

    expect(res.status).toBe(204);
    await expect(env.modelStore.load('p1/m1')).resolves.toBeNull();
    expect(env.modelCache.has('p1/m1')).toBe(false);
    // Tombstone — то, что не даёт `POST /models/fetch` воссоздать модель.
    await expect(env.removals.list()).resolves.toEqual([
      { id: 'p1/m1', provider: 'p1', name: 'm1', removedAt: expect.any(String) },
    ]);
    expect(env.published).toEqual([{ action: 'delete', provider: 'p1', modelId: 'm1' }]);
  });

  it('ссылки агента/дефолта провайдера/runtime-дефолта → 409 MODEL_IN_USE + details.refs', async () => {
    const env = await makeApp(tmpDir, { defaultPair: { provider: 'p1', model: 'm1' } });
    await seedProvider(env.providerStore, 'p1', { defaultModel: 'm1' });
    await seedModel(env.modelStore, 'p1', 'm1');
    await env.agentStore.save('coder', { id: 'coder', displayName: 'Coder', model: 'm1', provider: 'p1' } as AgentDefinition);

    const res = await env.app.request(modelPath('p1/m1'), { method: 'DELETE' });

    expect(res.status).toBe(409);
    const body = await res.json() as {
      error: { code: string; message: string; details: { refs: Array<{ kind: string; id: string }> } };
    };
    expect(body.error.code).toBe('MODEL_IN_USE');
    expect(body.error.details.refs).toEqual([
      { kind: 'agent', id: 'coder' },
      { kind: 'provider-default', id: 'p1' },
      { kind: 'instance-default', id: 'p1/m1' },
    ]);
    // Подсказка в сообщении: как снять блокировку.
    expect(body.error.message).toContain('force=1');
    // Модель на месте — отказ ничего не удалил.
    await expect(env.modelStore.load('p1/m1')).resolves.not.toBeNull();
    expect(env.published).toEqual([]);
    await expect(env.removals.list()).resolves.toEqual([]);
  });

  it('агент другой модели/провайдера ссылкой не считается', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore, 'p1');
    await seedModel(env.modelStore, 'p1', 'm1');
    // Другая модель и другой провайдер при совпадающем имени модели.
    await env.agentStore.save('a-other-model', { id: 'a-other-model', displayName: 'A', model: 'm2' } as AgentDefinition);
    await env.agentStore.save('a-other-provider', {
      id: 'a-other-provider', displayName: 'B', model: 'm1', provider: 'p2',
    } as AgentDefinition);

    const res = await env.app.request(modelPath('p1/m1'), { method: 'DELETE' });

    expect(res.status).toBe(204);
  });

  it('?force=1 → ссылки очищены (агент, defaultModel провайдера, runtime-дефолт) и модель удалена', async () => {
    const env = await makeApp(tmpDir, { defaultPair: { provider: 'p1', model: 'm1' } });
    await seedProvider(env.providerStore, 'p1', { defaultModel: 'm1', currency: 'RUB' });
    await seedModel(env.modelStore, 'p1', 'm1');
    await env.agentStore.save('coder', {
      id: 'coder', displayName: 'Coder', model: 'm1', provider: 'p1', temperature: 0.2,
    } as AgentDefinition);

    const res = await env.app.request(`${modelPath('p1/m1')}?force=1`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    await expect(env.modelStore.load('p1/m1')).resolves.toBeNull();

    // Агент больше не закреплён за парой (остальные его поля целы).
    const agent = await env.agentStore.load('coder');
    expect(agent?.model).toBeUndefined();
    expect(agent?.provider).toBeUndefined();
    expect(agent?.displayName).toBe('Coder');
    expect(agent?.temperature).toBe(0.2);

    // `defaultModel` провайдера снят, документ провайдера и его кеш обновлены.
    const provider = await env.providerStore.load('p1');
    expect(provider?.defaultModel).toBeUndefined();
    expect(provider?.currency).toBe('RUB');
    expect(env.providerCache.get('p1')?.defaultModel).toBeUndefined();

    // Runtime-пара provider+model очищена.
    expect(env.clearDefaultModel).toHaveBeenCalledTimes(1);

    // Tombstone записан и на пути `force`.
    await expect(env.removals.exists('p1/m1')).resolves.toBe(true);
  });

  it('force=true — тот же эффект, что force=1 (строковый флаг)', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore, 'p1');
    await seedModel(env.modelStore, 'p1', 'm1');
    await env.agentStore.save('coder', { id: 'coder', displayName: 'Coder', model: 'm1' } as AgentDefinition);

    const res = await env.app.request(`${modelPath('p1/m1')}?force=true`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect((await env.agentStore.load('coder'))?.model).toBeUndefined();
  });

  it('force без ссылок ничего не «чистит» лишнего (clearDefaultModel не зовётся)', async () => {
    const env = await makeApp(tmpDir, { defaultPair: { provider: 'p2', model: 'other' } });
    await seedProvider(env.providerStore, 'p1');
    await seedModel(env.modelStore, 'p1', 'm1');

    const res = await env.app.request(`${modelPath('p1/m1')}?force=1`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect(env.clearDefaultModel).not.toHaveBeenCalled();
  });

  it('несуществующая модель → 404, tombstone не пишется', async () => {
    const env = await makeApp(tmpDir);

    const res = await env.app.request(modelPath('p1/missing'), { method: 'DELETE' });

    expect(res.status).toBe(404);
    await expect(env.removals.list()).resolves.toEqual([]);
  });
});

/**
 * Ключ записи ≠ `value.id` (legacy-данные).
 *
 * `GET /models` отдаёт `value.id`, поэтому клиент шлёт именно его. Но в файловом
 * каталоге инстанса встречаются записи, сохранённые под старым ключом
 * (`models/clef-flash.json` при `id: 'owu-systemone/clef-flash'`): `load(id)` по
 * ключу промахивался, и `DELETE` отвечал `404 NOT_FOUND` на существующую
 * модель — в UI это выглядело как «удаление ничего не делает».
 */
describe('routes/models (core): DELETE /:id — ключ записи ≠ value.id (legacy)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-delete-legacy-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('удаление по id из списка находит запись под её фактическим ключом', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore, 'p1');
    // Legacy-запись: файл под старым ключом, `id` — канонический.
    const legacy: ModelConfig = { id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true };
    await env.modelStore.save('legacy-key', legacy);
    env.modelCache.set('legacy-key', legacy);

    const res = await env.app.request(modelPath('p1/m1'), { method: 'DELETE' });

    expect(res.status).toBe(204);
    await expect(env.modelStore.load('legacy-key')).resolves.toBeNull();
    expect(env.modelCache.has('legacy-key')).toBe(false);
    // Надгробие — по каноническому id: его же сверяет синхронизация каталога.
    await expect(env.removals.list()).resolves.toEqual([
      { id: 'p1/m1', provider: 'p1', name: 'm1', removedAt: expect.any(String) },
    ]);
    expect(env.published).toEqual([{ action: 'delete', provider: 'p1', modelId: 'm1' }]);
  });

  it('две записи с одним value.id — неоднозначность: 404, ничего не удалено', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore, 'p1');
    const legacy: ModelConfig = { id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true };
    await env.modelStore.save('legacy-key', legacy);
    await env.modelStore.save('legacy-key-2', legacy);

    const res = await env.app.request(modelPath('p1/m1'), { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect((await env.modelStore.list()).length).toBe(2);
    await expect(env.removals.list()).resolves.toEqual([]);
  });
});
