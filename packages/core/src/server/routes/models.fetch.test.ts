import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelRoutes, type ModelFetchError } from './models.js';
import { JsonStore } from '../../storage/json-store.js';
import { ProviderFactory } from '../../providers/index.js';
import { MemoryDocumentRepository } from '../../storage/memory/document-repository.js';
import type { RemovedModelRecord } from '../../storage/model-removals.js';
import type { AuthKit } from '../../auth/local.js';
import type { AgentDefinition, ModelConfig, ProviderConfig } from '@itphx/synth-shared';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

async function makeApp(tmpDir: string, opts: Parameters<typeof createModelRoutes>[4] = {}) {
  const modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const modelCache = new Map<string, ModelConfig>();
  const app = createModelRoutes(createMockAuth(), modelStore, providerStore, modelCache, opts);
  return { app, modelStore, providerStore, modelCache };
}

describe('routes/models (core): POST /fetch', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-fetch-'));
    stores = await makeApp(tmpDir);
    await stores.providerStore.save('p1', {
      name: 'p1', type: 'openai', baseUrl: 'http://provider.local', enabled: true,
    });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('синхронизирует модели провайдера: новые + обогащённые, синхронизирует кеш', async () => {
    await stores.modelStore.save('p1/m1', {
      id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true,
      contextWindow: 100, contextSource: 'reference',
    });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([
        { id: 'm1', contextWindow: 262144 },
        { id: 'm2', contextWindow: 131072 },
      ]),
    } as never);

    const res = await stores.app.request('/fetch?provider=p1', { method: 'POST' });
    expect(res.status).toBe(200);

    const body = await res.json() as { fetched: number; new: number; enriched: number };
    expect(body.fetched).toBe(2);
    expect(body.new).toBe(1);
    expect(body.enriched).toBe(1);

    const m1 = await stores.modelStore.load('p1/m1');
    expect(m1?.contextWindow).toBe(262144);
    expect(m1?.contextSource).toBe('api');
    const m2 = await stores.modelStore.load('p1/m2');
    expect(m2?.contextSource).toBe('api');

    expect(stores.modelCache.get('p1/m1')?.contextWindow).toBe(262144);
    expect(stores.modelCache.get('p1/m2')).toMatchObject({ id: 'p1/m2', provider: 'p1' });
  });

  it('модальности из каталога: пишутся новой модели и обновляются при отличии', async () => {
    await stores.modelStore.save('p1/m1', {
      id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true, modalities: ['text'],
    });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([
        { id: 'm1', modalities: ['text', 'image'] },
        { id: 'm2', modalities: ['text', 'image'] },
        { id: 'm3' },
      ]),
    } as never);

    const res = await stores.app.request('/fetch?provider=p1', { method: 'POST' });
    expect(res.status).toBe(200);

    expect((await stores.modelStore.load('p1/m1'))?.modalities).toEqual(['text', 'image']);
    expect((await stores.modelStore.load('p1/m2'))?.modalities).toEqual(['text', 'image']);
    // API модальности не сообщил — поле не появляется (модальности неизвестны,
    // ограничение не применяется).
    expect((await stores.modelStore.load('p1/m3'))?.modalities).toBeUndefined();
    expect(stores.modelCache.get('p1/m2')?.modalities).toEqual(['text', 'image']);
  });

  it('anthropic-тип: `pdf` приписывается мультимодальной модели каталога', async () => {
    await stores.providerStore.save('pa', {
      name: 'pa', type: 'anthropic', baseUrl: 'http://anthropic.local', enabled: true,
    });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([
        // Каталог RouterAI перечисляет `image`/`video`, но не `file`, хотя PDF
        // принимается блоком `document` (проверено на minimax-m3.1-flash).
        { id: 'vision', modalities: ['text', 'image', 'video'] },
        // Текстовой модели `pdf` не приписывается.
        { id: 'text-only', modalities: ['text'] },
        // Уже есть `pdf` — дубля не появляется.
        { id: 'with-pdf', modalities: ['text', 'image', 'pdf'] },
      ]),
    } as never);

    const res = await stores.app.request('/fetch?provider=pa', { method: 'POST' });
    expect(res.status).toBe(200);

    expect((await stores.modelStore.load('pa/vision'))?.modalities)
      .toEqual(['text', 'image', 'video', 'pdf']);
    expect((await stores.modelStore.load('pa/text-only'))?.modalities).toEqual(['text']);
    expect((await stores.modelStore.load('pa/with-pdf'))?.modalities)
      .toEqual(['text', 'image', 'pdf']);
  });

  it('openai-тип: `pdf` из каталога не добавляется (правило только для anthropic)', async () => {
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([
        { id: 'm1', modalities: ['text', 'image'] },
      ]),
    } as never);

    const res = await stores.app.request('/fetch?provider=p1', { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await stores.modelStore.load('p1/m1'))?.modalities).toEqual(['text', 'image']);
  });

  /**
   * Окно неизвестно — поля в записи **нет**.
   *
   * Прежде писался `contextWindow: 0`, и это ломало `PATCH /models/:id`: он
   * валидировал перенесённое из записи значение и отвечал `400` на любую правку
   * (даже на смену одного `displayName`). `0` — не «ноль токенов», а
   * «неизвестно», поэтому поле просто не заполняется.
   */
  it('новая модель без окна: `contextWindow` в записи нет (а не 0)', async () => {
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([
        // Имени нет в справочнике окон, провайдер окно не сообщает.
        { id: 'unknown-window-model-xyz' },
      ]),
    } as never);

    const res = await stores.app.request('/fetch?provider=p1', { method: 'POST' });
    expect(res.status).toBe(200);

    const stored = await stores.modelStore.load('p1/unknown-window-model-xyz');
    expect(stored).not.toBeNull();
    expect(stored).not.toHaveProperty('contextWindow');
    expect(stored?.contextWindow).toBeUndefined();
    // Кеш каталога — та же запись.
    expect(stores.modelCache.get('p1/unknown-window-model-xyz')).not.toHaveProperty('contextWindow');
  });

  it('?provider= ограничивает синхронизацию одним провайдером', async () => {
    await stores.providerStore.save('p2', {
      name: 'p2', type: 'openai', baseUrl: 'http://provider2.local', enabled: true,
    });
    const createSpy = vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([{ id: 'm1' }]),
    } as never);

    const res = await stores.app.request('/fetch?provider=p1', { method: 'POST' });
    const body = await res.json() as { fetched: number };
    expect(body.fetched).toBe(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0]![0]).toBe('p1');
    await expect(stores.modelStore.load('p2/m1')).resolves.toBeNull();
  });

  it('пропускает отключённые провайдеры', async () => {
    await stores.providerStore.save('p-off', {
      name: 'p-off', type: 'openai', baseUrl: 'http://off.local', enabled: false,
    });
    const createSpy = vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsDetailed: vi.fn().mockResolvedValue([{ id: 'm1' }]),
    } as never);

    const res = await stores.app.request('/fetch', { method: 'POST' });
    const body = await res.json() as { fetched: number };
    expect(body.fetched).toBe(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0]![0]).toBe('p1');
  });

  it('ошибки провайдера попадают в errors, остальные обрабатываются', async () => {
    await stores.providerStore.save('p2', {
      name: 'p2', type: 'openai', baseUrl: 'http://provider2.local', enabled: true,
    });
    vi.spyOn(ProviderFactory, 'create').mockImplementation((name: string) => {
      if (name === 'p1') throw new Error('boom');
      return { listModelsDetailed: vi.fn().mockResolvedValue([{ id: 'm1' }]) } as never;
    });

    const res = await stores.app.request('/fetch', { method: 'POST' });
    const body = await res.json() as { fetched: number; errors?: string[] };
    expect(body.fetched).toBe(1);
    expect(body.errors?.[0]).toContain('p1: boom');
  });

  it('401 без auth при дефолтном guard', async () => {
    const app = createModelRoutes({
      requireAuth: async (c: Context) =>
        c.json({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }, 401),
    } as never, stores.modelStore, stores.providerStore, stores.modelCache);

    const res = await app.request('/fetch', { method: 'POST' });
    expect(res.status).toBe(401);
  });
});

/**
 * Каталог и его ошибки.
 *
 * Прежде ошибка провайдера (401/5xx/сеть/таймаут) растворялась в ответе
 * `fetched: 0` — выглядело как «у провайдера нет моделей». Теперь причина идёт
 * в `errors[]` (строка, обратная совместимость UI) **и** в `error_details[]`
 * (машинный вид: `provider`/`kind`/`status`/`message`).
 */
describe('routes/models (core): POST /fetch — ошибки каталога и tombstone', () => {
  let tmpDir: string;
  let removals: MemoryDocumentRepository<RemovedModelRecord>;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-fetch-errors-'));
    removals = new MemoryDocumentRepository<RemovedModelRecord>();
    stores = await makeApp(tmpDir, { removals });
    await stores.providerStore.save('p1', {
      name: 'p1', type: 'openai', baseUrl: 'http://provider.local', enabled: true,
    });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('ошибка каталога → errors[] с kind/status и error_details[], а не «0 моделей»', async () => {
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({
        models: [],
        error: { kind: 'auth_failed', status: 401, message: 'Incorrect API key provided' },
      }),
    } as never);

    const res = await stores.app.request('/fetch', { method: 'POST' });
    expect(res.status).toBe(200);

    const body = await res.json() as {
      fetched: number;
      errors?: string[];
      error_details?: ModelFetchError[];
    };
    expect(body.fetched).toBe(0);
    // Строковая форма (UI) содержит и код причины.
    expect(body.errors?.[0]).toBe('p1: auth_failed: Incorrect API key provided');
    // Машинная форма: код/статус/сообщение — по ней строятся подсказки.
    expect(body.error_details).toEqual([{
      provider: 'p1',
      kind: 'auth_failed',
      status: 401,
      message: 'Incorrect API key provided',
    }]);
  });

  it('сетевой сбой каталога → kind unreachable в error_details', async () => {
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({
        models: [],
        error: { kind: 'unreachable', message: 'fetch failed' },
      }),
    } as never);

    const body = await (await stores.app.request('/fetch', { method: 'POST' })).json() as {
      error_details?: ModelFetchError[];
    };
    expect(body.error_details?.[0]?.kind).toBe('unreachable');
    // Статуса не было — поле не подставляется.
    expect(body.error_details?.[0]).not.toHaveProperty('status');
  });

  it('исключение провайдера (создание/разбор) → provider_error в error_details, остальные обрабатываются', async () => {
    await stores.providerStore.save('p2', {
      name: 'p2', type: 'openai', baseUrl: 'http://provider2.local', enabled: true,
    });
    vi.spyOn(ProviderFactory, 'create').mockImplementation(((name: string) => {
      if (name === 'p1') throw new Error('boom');
      return { listModelsDetailed: vi.fn().mockResolvedValue([{ id: 'm1' }]) };
    }) as never);

    const body = await (await stores.app.request('/fetch', { method: 'POST' })).json() as {
      fetched: number;
      error_details?: ModelFetchError[];
    };
    expect(body.fetched).toBe(1);
    const detail = body.error_details?.find((item) => item.provider === 'p1');
    expect(detail).toMatchObject({ provider: 'p1', kind: 'provider_error', message: 'boom' });
  });

  it('удалённая вручную модель не воссоздаётся: skipped_removed, документ не появился', async () => {
    await removals.save('p1/m1', { id: 'p1/m1', provider: 'p1', name: 'm1', removedAt: '2026-01-01T00:00:00.000Z' });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }, { id: 'm2' }] }),
    } as never);

    const res = await stores.app.request('/fetch', { method: 'POST' });
    expect(res.status).toBe(200);

    const body = await res.json() as { fetched: number; new: number; skipped_removed?: number };
    expect(body.fetched).toBe(1);
    expect(body.new).toBe(1);
    expect(body.skipped_removed).toBe(1);

    await expect(stores.modelStore.load('p1/m1')).resolves.toBeNull();
    await expect(stores.modelStore.load('p1/m2')).resolves.not.toBeNull();
  });

  it('без пропущенных моделей поля skipped_removed в ответе нет', async () => {
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }),
    } as never);

    const body = await (await stores.app.request('/fetch', { method: 'POST' })).json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('skipped_removed');
  });

  it('POST /models снимает tombstone — следующая синхронизация видит модель снова', async () => {
    await removals.save('p1/m1', { id: 'p1/m1', provider: 'p1', name: 'm1', removedAt: '2026-01-01T00:00:00.000Z' });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }),
    } as never);

    // Явное создание модели — это и есть «пользователь передумал».
    const created = await stores.app.request('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'p1/m1', name: 'm1', provider: 'p1' }),
    });
    expect(created.status).toBe(201);
    await expect(removals.exists('p1/m1')).resolves.toBe(false);

    // Синхронизация больше не считает её удалённой и обогащает обычным путём.
    const fetchBody = await (await stores.app.request('/fetch?provider=p1', { method: 'POST' })).json() as {
      fetched: number;
      skipped_removed?: number;
    };
    expect(fetchBody.fetched).toBe(1);
    expect(fetchBody.skipped_removed).toBeUndefined();
    await expect(stores.modelStore.load('p1/m1')).resolves.not.toBeNull();
  });
});

/**
 * Prune: модели, которых провайдер больше не отдаёт.
 *
 * Решение владельца — **жёсткое удаление** (не мягкий флаг): каталог провайдера —
 * источник истины. Защита от потери данных:
 * - prune идёт только при успешно прочитанном **непустом** каталоге (ошибка
 *   401/сеть или пустой ответ иначе стёрли бы весь каталог провайдера);
 * - `origin: 'manual'` (создана руками) не удаляется;
 * - модель в ссылках (агент / дефолт провайдера / дефолт инстанса) не
 *   удаляется — иначе тихо ломается дефолтная пара или агент; она идёт в
 *   `skipped_in_use`;
 * - надгробие **не** пишется: вернувшаяся в каталог модель создаётся заново.
 */
describe('routes/models (core): POST /fetch — prune исчезнувших моделей', () => {
  let tmpDir: string;
  let removals: MemoryDocumentRepository<RemovedModelRecord>;
  let agentStore: MemoryDocumentRepository<AgentDefinition>;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-prune-'));
    removals = new MemoryDocumentRepository<RemovedModelRecord>();
    agentStore = new MemoryDocumentRepository<AgentDefinition>();
    stores = await makeApp(tmpDir, { removals, agentStore });
    await stores.providerStore.save('p1', {
      name: 'p1', type: 'openai', baseUrl: 'http://provider.local', enabled: true,
    });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** Запись каталога (по умолчанию — `origin: 'catalog'`). */
  async function seedModel(id: string, extra: Partial<ModelConfig> = {}): Promise<void> {
    const name = id.split('/')[1]!;
    await stores.modelStore.save(id, {
      id, name, provider: 'p1', enabled: true, origin: 'catalog', ...extra,
    });
  }

  it('модель исчезла из каталога → удалена жёстко, removed/removed_ids в ответе', async () => {
    await seedModel('p1/gone');
    await seedModel('p1/kept');
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'kept' }] }),
    } as never);

    const res = await stores.app.request('/fetch?provider=p1', { method: 'POST' });
    expect(res.status).toBe(200);

    const body = await res.json() as { removed?: number; removed_ids?: string[] };
    expect(body.removed).toBe(1);
    expect(body.removed_ids).toEqual(['p1/gone']);

    await expect(stores.modelStore.load('p1/gone')).resolves.toBeNull();
    await expect(stores.modelStore.load('p1/kept')).resolves.not.toBeNull();
    // Кеш каталога очищен — иначе селект модели держал бы удалённую запись.
    expect(stores.modelCache.has('p1/gone')).toBe(false);
    // Надгробия нет: вернувшаяся в каталог модель должна создаваться заново.
    await expect(removals.exists('p1/gone')).resolves.toBe(false);
  });

  it('`origin: manual` не удаляется (создана руками)', async () => {
    await seedModel('p1/handmade', { origin: 'manual' });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'kept' }] }),
    } as never);

    const body = await (await stores.app.request('/fetch?provider=p1', { method: 'POST' })).json() as {
      removed?: number;
    };
    expect(body.removed).toBeUndefined();
    await expect(stores.modelStore.load('p1/handmade')).resolves.not.toBeNull();
  });

  it('legacy-запись без `origin` трактуется как каталог и удаляется', async () => {
    await stores.modelStore.save('p1/legacy', {
      id: 'p1/legacy', name: 'legacy', provider: 'p1', enabled: true,
    });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'kept' }] }),
    } as never);

    const body = await (await stores.app.request('/fetch?provider=p1', { method: 'POST' })).json() as {
      removed?: number;
    };
    expect(body.removed).toBe(1);
    await expect(stores.modelStore.load('p1/legacy')).resolves.toBeNull();
  });

  it('модель в ссылках (агент и дефолт провайдера) не удаляется → skipped_in_use', async () => {
    await seedModel('p1/agent-model');
    await seedModel('p1/provider-default');
    await seedModel('p1/free');
    await agentStore.save('coder', {
      id: 'coder', displayName: 'Coder', model: 'agent-model', provider: 'p1',
    } as AgentDefinition);
    const provider = await stores.providerStore.load('p1');
    await stores.providerStore.save('p1', { ...provider!, defaultModel: 'provider-default' });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'kept' }] }),
    } as never);

    const body = await (await stores.app.request('/fetch?provider=p1', { method: 'POST' })).json() as {
      removed?: number;
      removed_ids?: string[];
      skipped_in_use?: string[];
    };

    // Свободная модель удалена, занятые — нет.
    expect(body.removed).toBe(1);
    expect(body.removed_ids).toEqual(['p1/free']);
    expect(body.skipped_in_use?.sort()).toEqual(['p1/agent-model', 'p1/provider-default']);
    await expect(stores.modelStore.load('p1/agent-model')).resolves.not.toBeNull();
    await expect(stores.modelStore.load('p1/provider-default')).resolves.not.toBeNull();
    await expect(stores.modelStore.load('p1/free')).resolves.toBeNull();
  });

  it('ошибка каталога (401) → ничего не удаляется', async () => {
    await seedModel('p1/gone');
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({
        models: [],
        error: { kind: 'auth_failed', status: 401, message: 'Incorrect API key provided' },
      }),
    } as never);

    const body = await (await stores.app.request('/fetch', { method: 'POST' })).json() as {
      removed?: number;
    };
    expect(body.removed).toBeUndefined();
    await expect(stores.modelStore.load('p1/gone')).resolves.not.toBeNull();
  });

  it('пустой каталог → ничего не удаляется (пустой ответ ≠ «моделей нет»)', async () => {
    await seedModel('p1/gone');
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [] }),
    } as never);

    const body = await (await stores.app.request('/fetch', { method: 'POST' })).json() as {
      removed?: number;
    };
    expect(body.removed).toBeUndefined();
    await expect(stores.modelStore.load('p1/gone')).resolves.not.toBeNull();
  });

  it('новые модели каталога получают `origin: catalog`, найденные — backfill', async () => {
    await stores.modelStore.save('p1/legacy', {
      id: 'p1/legacy', name: 'legacy', provider: 'p1', enabled: true,
    });
    vi.spyOn(ProviderFactory, 'create').mockReturnValue({
      listModelsChecked: vi.fn().mockResolvedValue({ models: [{ id: 'legacy' }, { id: 'fresh' }] }),
    } as never);

    await stores.app.request('/fetch?provider=p1', { method: 'POST' });

    expect((await stores.modelStore.load('p1/legacy'))?.origin).toBe('catalog');
    expect((await stores.modelStore.load('p1/fresh'))?.origin).toBe('catalog');
  });
});
