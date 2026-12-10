/**
 * `displayName` модели и `PATCH /api/v2/models/:id`.
 *
 * Зачем отдельное поле: `name` — идентификатор модели **у провайдера** (уходит на
 * провод в теле LLM-запроса), поэтому «переименовать для человека» им нельзя.
 * `displayName` — подпись для UI; в запрос к провайдеру не попадает никогда.
 *
 * Зачем `PATCH`: `POST /models` — upsert **всей** записи, и форма без всех полей
 * затирала отсутствующие (`maxOutputTokens`, цены кэша, `modalities`,
 * `requiresReasoning`, `contextWindow`). PATCH меняет **только переданное**.
 *
 * Контракт:
 * - `display_name`/`displayName`: trim, пустая строка и `null` — сброс поля,
 *   длиннее 120 символов → `400 VALIDATION_ERROR`;
 * - PATCH не меняет `id`/`name`/`provider` (это ключи записи и провода);
 * - успешный PATCH публикует `models.updated` (инвариант 27) — иначе селект
 *   модели в чате и админ-панель держат старую строку.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelRoutes } from './models.js';
import { JsonStore } from '../../storage/json-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { ModelConfig, ProviderConfig } from '@itphx/synth-shared';
import type { ModelsChangedInfo } from '../../events/models-events.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/**
 * Путь модели: id каталога — `<provider>/<model>`, слэш кодируется (`%2F`),
 * иначе Hono-параметр `:id` не матчится (так же ходит UI-клиент).
 */
function modelPath(id: string): string {
  return `/${encodeURIComponent(id)}`;
}

interface UpdateEnv {
  app: ReturnType<typeof createModelRoutes>;
  modelStore: JsonStore<ModelConfig>;
  providerStore: JsonStore<ProviderConfig>;
  published: ModelsChangedInfo[];
}

async function makeApp(tmpDir: string): Promise<UpdateEnv> {
  const modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const modelCache = new Map<string, ModelConfig>();
  const published: ModelsChangedInfo[] = [];
  const app = createModelRoutes(createMockAuth(), modelStore, providerStore, modelCache, {
    providerCache: new Map<string, ProviderConfig>(),
    onModelsChanged: (info) => published.push(info),
  });
  return { app, modelStore, providerStore, published };
}

function jsonRequest(body: unknown, method = 'POST'): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** Полная запись модели — чтобы видеть, что PATCH ничего лишнего не затирает. */
const FULL_MODEL: ModelConfig = {
  id: 'p1/m1',
  name: 'm1',
  displayName: 'Старое имя',
  provider: 'p1',
  description: 'описание',
  enabled: true,
  isDefault: false,
  contextWindow: 128000,
  contextSource: 'api',
  maxOutputTokens: 8192,
  inputPrice: 3,
  outputPrice: 15,
  cacheReadPrice: 0.3,
  cacheWritePrice: 3.75,
  priceSource: 'manual',
  currency: 'RUB',
  modalities: ['text', 'image'],
  compatibility: { maxTokensField: 'max_completion_tokens' },
  requiresReasoning: true,
};

describe('routes/models (core): POST / — display_name', () => {
  let tmpDir: string;
  let env: UpdateEnv;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-display-post-'));
    env = await makeApp(tmpDir);
    await env.providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('trim: сохраняется и в записи, и в ответе (snake_case и camelCase равноправны)', async () => {
    const res = await env.app.request('/', jsonRequest({
      id: 'p1/m1', name: 'm1', provider: 'p1', display_name: '  Моя модель  ',
    }));

    expect(res.status).toBe(201);
    expect((await res.json() as { displayName?: string }).displayName).toBe('Моя модель');
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBe('Моя модель');
    // `name` — идентификатор у провайдера, он не переименовывается.
    expect((await env.modelStore.load('p1/m1'))?.name).toBe('m1');

    const camel = await env.app.request('/', jsonRequest({
      id: 'p1/m2', name: 'm2', provider: 'p1', displayName: ' Camel ',
    }));
    expect(camel.status).toBe(201);
    expect((await env.modelStore.load('p1/m2'))?.displayName).toBe('Camel');
  });

  it('пустая строка и null → поля нет (подпись снова `name`)', async () => {
    await env.app.request('/', jsonRequest({ id: 'p1/m1', name: 'm1', provider: 'p1', display_name: 'Имя' }));
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBe('Имя');

    const cleared = await env.app.request('/', jsonRequest({
      id: 'p1/m1', name: 'm1', provider: 'p1', display_name: '',
    }));
    expect(cleared.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBeUndefined();
    expect(await cleared.json()).not.toHaveProperty('displayName');
  });

  it('upsert без display_name сохраняет прежнее значение (не затирает)', async () => {
    await env.app.request('/', jsonRequest({ id: 'p1/m1', name: 'm1', provider: 'p1', display_name: 'Имя' }));

    const res = await env.app.request('/', jsonRequest({
      id: 'p1/m1', name: 'm1', provider: 'p1', enabled: false,
    }));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/m1');
    expect(stored?.displayName).toBe('Имя');
    expect(stored?.enabled).toBe(false);
  });

  it('длиннее 120 символов → 400 VALIDATION_ERROR, запись не создана', async () => {
    const res = await env.app.request('/', jsonRequest({
      id: 'p1/long', name: 'long', provider: 'p1', display_name: 'x'.repeat(121),
    }));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    await expect(env.modelStore.load('p1/long')).resolves.toBeNull();

    // Ровно 120 — граница включительно.
    const atLimit = await env.app.request('/', jsonRequest({
      id: 'p1/limit', name: 'limit', provider: 'p1', display_name: 'x'.repeat(120),
    }));
    expect(atLimit.status).toBe(201);
  });

  it('не строка → 400 VALIDATION_ERROR', async () => {
    const res = await env.app.request('/', jsonRequest({
      id: 'p1/m1', name: 'm1', provider: 'p1', display_name: 42,
    }));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('routes/models (core): PATCH /:id — частичное обновление', () => {
  let tmpDir: string;
  let env: UpdateEnv;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-patch-'));
    env = await makeApp(tmpDir);
    await env.providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await env.modelStore.save(FULL_MODEL.id, { ...FULL_MODEL });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('меняется только переданное: остальные поля (цены, окно, модальности, совместимость) целы', async () => {
    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({ enabled: false }, 'PATCH'));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/m1');
    expect(stored).toMatchObject({
      ...FULL_MODEL,
      enabled: false,
    });
    // Источник окна не «поехал»: PATCH про окно не спрашивали — `manual` здесь
    // заморозил бы окно против каталога (`POST /models/fetch` не перезаписывает
    // `manual`).
    expect(stored?.contextSource).toBe('api');
    const body = await res.json() as Record<string, unknown>;
    expect(body.enabled).toBe(false);
    expect(body.displayName).toBe('Старое имя');
    expect(body.inputPrice).toBe(3);
    expect(body.modalities).toEqual(['text', 'image']);
  });

  it('displayName: trim, пустая строка и null — сброс, длиннее 120 → 400', async () => {
    const trimmed = await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: '  Новое  ' }, 'PATCH'));
    expect(trimmed.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBe('Новое');

    const cleared = await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: '' }, 'PATCH'));
    expect(cleared.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBeUndefined();
    expect(await cleared.json()).not.toHaveProperty('displayName');

    await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: 'Снова' }, 'PATCH'));
    const nulled = await env.app.request(modelPath('p1/m1'), jsonRequest({ displayName: null }, 'PATCH'));
    expect(nulled.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBeUndefined();

    const tooLong = await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: 'y'.repeat(121) }, 'PATCH'));
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('явно переданное окно помечается `manual` (иначе синхронизация перезапишет)', async () => {
    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({ context_window: 64000 }, 'PATCH'));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/m1');
    expect(stored?.contextWindow).toBe(64000);
    expect(stored?.contextSource).toBe('manual');
  });

  it('name/provider/id не меняются (ключи записи и провода)', async () => {
    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({
      name: 'hacked', provider: 'p2', id: 'p2/hacked',
    }, 'PATCH'));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/m1');
    expect(stored?.name).toBe('m1');
    expect(stored?.provider).toBe('p1');
    expect(stored?.id).toBe('p1/m1');
    // Запись по «новому» id не появилась.
    await expect(env.modelStore.load('p2/hacked')).resolves.toBeNull();
  });

  it('публикует models.updated {action: save, provider, modelId}', async () => {
    await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: 'Новое' }, 'PATCH'));

    expect(env.published).toEqual([{ action: 'save', provider: 'p1', modelId: 'm1' }]);
  });

  it('несуществующая модель → 404 NOT_FOUND, событие не публикуется', async () => {
    const res = await env.app.request(modelPath('p1/missing'), jsonRequest({ enabled: false }, 'PATCH'));

    expect(res.status).toBe(404);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    expect(env.published).toEqual([]);
  });

  it('невалидные значения отклоняются 400 и запись не трогают', async () => {
    const badCompatibility = await env.app.request(modelPath('p1/m1'), jsonRequest({
      compatibility: { unknownField: true },
    }, 'PATCH'));
    expect(badCompatibility.status).toBe(400);
    expect((await badCompatibility.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    const badWindow = await env.app.request(modelPath('p1/m1'), jsonRequest({ context_window: 0 }, 'PATCH'));
    expect(badWindow.status).toBe(400);

    const badCurrency = await env.app.request(modelPath('p1/m1'), jsonRequest({ currency: 'EUR' }, 'PATCH'));
    expect(badCurrency.status).toBe(400);

    // Ни одна ошибка не записала документ.
    expect(await env.modelStore.load('p1/m1')).toEqual(FULL_MODEL);
    expect(env.published).toEqual([]);
  });

  it('цена: переданная помечается `manual`, `null` — сброс конкретного поля', async () => {
    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({ input_price: 5 }, 'PATCH'));
    expect(res.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.inputPrice).toBe(5);
    expect((await env.modelStore.load('p1/m1'))?.outputPrice).toBe(15);
    expect((await env.modelStore.load('p1/m1'))?.priceSource).toBe('manual');

    const cleared = await env.app.request(modelPath('p1/m1'), jsonRequest({ output_price: null }, 'PATCH'));
    expect(cleared.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.outputPrice).toBeUndefined();
  });
});
