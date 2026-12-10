/**
 * `DELETE /api/v2/providers/:name` — каскад удаления провайдера.
 *
 * Прежде удалялся только документ провайдера: его модели оставались в каталоге
 * «сиротами» (`provider` есть, записи провайдера нет), а `POST /models/fetch`
 * при следующей синхронизации создавал их заново у несуществующего провайдера.
 *
 * Контракт каскада:
 * - модели провайдера **удаляются** из каталога и получают tombstone
 *   (`StorageContext.modelRemovals`) — синхронизация их не вернёт;
 * - `defaultModel` провайдера и runtime-дефолт инстанса, указывающие на его
 *   модели, **очищаются** (висячая дефолтная пара ломала первый же ход);
 * - ответ — **200** со сводкой `{removed_models, cleared_defaults}` (прежде 204
 *   без тела — изменение осознанное: клиент должен показать, что случилось).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderRoutes } from './providers.js';
import { JsonStore } from '../../storage/json-store.js';
import { MemoryDocumentRepository } from '../../storage/memory/document-repository.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import type { RemovedModelRecord } from '../../storage/model-removals.js';
import type { DefaultModelPair } from '../../storage/runtime-settings.js';
import type { AuthKit } from '../../auth/local.js';
import type { ModelConfig, ProviderConfig } from '@itphx/synth-shared';
import type { ModelsChangedInfo } from '../../events/models-events.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface CascadeEnv {
  app: ReturnType<typeof createProviderRoutes>;
  providerStore: JsonStore<ProviderConfig>;
  modelStore: JsonStore<ModelConfig>;
  providerCache: Map<string, ProviderConfig>;
  modelCache: Map<string, ModelConfig>;
  removals: MemoryDocumentRepository<RemovedModelRecord>;
  clearDefaultModel: ReturnType<typeof vi.fn>;
  published: ModelsChangedInfo[];
}

async function makeApp(
  tmpDir: string,
  opts: { defaultPair?: DefaultModelPair | null } = {},
): Promise<CascadeEnv> {
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
  const providerCache = new Map<string, ProviderConfig>();
  const modelCache = new Map<string, ModelConfig>();
  const removals = new MemoryDocumentRepository<RemovedModelRecord>();
  const clearDefaultModel = vi.fn(async () => {});
  const published: ModelsChangedInfo[] = [];

  const app = createProviderRoutes(createMockAuth(), providerStore, providerCache, {
    testEnabled: true,
    apiKeyVault: { secrets: new MemoryVaultSecretRepository(), env: {} },
    onModelsChanged: (info) => published.push(info),
    modelsCascade: {
      modelStore,
      modelCache,
      removals,
      getDefaultModel: async () => opts.defaultPair ?? null,
      clearDefaultModel,
    },
  });

  return {
    app,
    providerStore,
    modelStore,
    providerCache,
    modelCache,
    removals,
    clearDefaultModel,
    published,
  };
}

async function seedProvider(
  store: JsonStore<ProviderConfig>,
  name: string,
  overrides: Partial<ProviderConfig> = {},
): Promise<void> {
  await store.save(name, {
    name,
    type: 'openai',
    baseUrl: `http://${name}.local`,
    enabled: true,
    ...overrides,
  });
}

async function seedModel(
  store: JsonStore<ModelConfig>,
  provider: string,
  name: string,
): Promise<ModelConfig> {
  const model: ModelConfig = {
    id: `${provider}/${name}`,
    name,
    provider,
    enabled: true,
  };
  await store.save(model.id, model);
  return model;
}

describe('routes/providers (core): DELETE /:name — каскад по моделям', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-provider-cascade-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('модели провайдера → tombstone и удаление из каталога; чужие не тронуты', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore, 'p1');
    await seedProvider(env.providerStore, 'p2');
    const m1 = await seedModel(env.modelStore, 'p1', 'm1');
    await seedModel(env.modelStore, 'p1', 'm2');
    const foreign = await seedModel(env.modelStore, 'p2', 'other');
    env.modelCache.set(m1.id, m1);
    env.providerCache.set('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });

    const res = await env.app.request('/p1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed_models: 2, cleared_defaults: [] });

    // Каталог: моделей провайдера нет, документа провайдера тоже.
    await expect(env.modelStore.load('p1/m1')).resolves.toBeNull();
    await expect(env.modelStore.load('p1/m2')).resolves.toBeNull();
    await expect(env.providerStore.load('p1')).resolves.toBeNull();
    expect(env.modelCache.has('p1/m1')).toBe(false);
    expect(env.providerCache.has('p1')).toBe(false);

    // Чужая модель и чужой провайдер не затронуты.
    await expect(env.modelStore.load('p2/other')).resolves.toMatchObject({ id: foreign.id });
    await expect(env.providerStore.load('p2')).resolves.toMatchObject({ name: 'p2' });

    // Tombstone: синхронизация каталога не вернёт модели удалённого провайдера.
    await expect(env.removals.list()).resolves.toEqual([
      { id: 'p1/m1', provider: 'p1', name: 'm1', removedAt: expect.any(String) },
      { id: 'p1/m2', provider: 'p1', name: 'm2', removedAt: expect.any(String) },
    ]);
    await expect(env.removals.exists('p1/m1')).resolves.toBe(true);
  });

  it('defaultModel провайдера и runtime-дефолт инстанса очищаются (сводка → cleared_defaults)', async () => {
    const env = await makeApp(tmpDir, { defaultPair: { provider: 'p1', model: 'm1' } });
    await seedProvider(env.providerStore, 'p1', { defaultModel: 'm1' });
    const model = await seedModel(env.modelStore, 'p1', 'm1');
    env.modelCache.set(model.id, model);

    const res = await env.app.request('/p1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      removed_models: 1,
      cleared_defaults: ['provider-default', 'instance-default'],
    });
    // Runtime-пара provider+model снимается — иначе первый же ход падал бы на
    // несуществующем провайдере.
    expect(env.clearDefaultModel).toHaveBeenCalledTimes(1);
  });

  it('дефолт другого провайдера не трогается: каскад чистит только свои ссылки', async () => {
    const env = await makeApp(tmpDir, { defaultPair: { provider: 'p2', model: 'other' } });
    await seedProvider(env.providerStore, 'p1', { defaultModel: 'm1' });
    await seedModel(env.modelStore, 'p1', 'm1');

    const res = await env.app.request('/p1', { method: 'DELETE' });

    expect(await res.json()).toEqual({
      removed_models: 1,
      // `provider-default` — это defaultModel самого удаляемого провайдера,
      // runtime-пара указывает на другого провайдера и остаётся.
      cleared_defaults: ['provider-default'],
    });
    expect(env.clearDefaultModel).not.toHaveBeenCalled();
  });

  it('провайдер без моделей: сводка пустая, событие всё равно публикуется', async () => {
    const env = await makeApp(tmpDir);
    await seedProvider(env.providerStore, 'p1');

    const res = await env.app.request('/p1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed_models: 0, cleared_defaults: [] });
    expect(await env.removals.list()).toEqual([]);
    expect(env.published).toEqual([{ action: 'provider', provider: 'p1' }]);
  });

  it('несуществующий провайдер → 404, каталог моделей не тронут', async () => {
    const env = await makeApp(tmpDir);
    await seedModel(env.modelStore, 'p1', 'm1');

    const res = await env.app.request('/missing', { method: 'DELETE' });

    expect(res.status).toBe(404);
    await expect(env.modelStore.load('p1/m1')).resolves.not.toBeNull();
    expect(await env.removals.list()).toEqual([]);
  });
});
