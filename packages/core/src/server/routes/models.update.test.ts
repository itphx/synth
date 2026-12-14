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
import { Hono } from 'hono';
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

/**
 * Записи с `contextWindow: 0` / `maxOutputTokens: 0`.
 *
 * `POST /models/fetch` писал `contextWindow: 0`, когда каталог окна не сообщал
 * (683 записи из 1743 на данных инстанса). PATCH валидировал **перенесённое из
 * записи** значение, поэтому любой PATCH такой записи — даже правка одного
 * `displayName` — отвечал `400 VALIDATION_ERROR`. Теперь валидируется только
 * присланное, а невалидное унаследованное нормализуется в `undefined`.
 */
describe('routes/models (core): PATCH /:id — запись с невалидным окном (0)', () => {
  let tmpDir: string;
  let env: UpdateEnv;

  /** Запись, как её оставлял `POST /models/fetch` при неизвестном окне. */
  const ZERO_WINDOW: ModelConfig = {
    id: 'p1/zero',
    name: 'zero',
    provider: 'p1',
    enabled: true,
    contextWindow: 0,
    contextSource: 'unknown',
  };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-zero-window-'));
    env = await makeApp(tmpDir);
    await env.providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await env.modelStore.save(ZERO_WINDOW.id, { ...ZERO_WINDOW });
    // Запись с валидным окном — контроль: нормализация не должна трогать
    // корректные значения.
    await env.modelStore.save(FULL_MODEL.id, { ...FULL_MODEL });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('PATCH {displayName} проходит, имя сохранено, `contextWindow` из записи ушёл', async () => {
    const res = await env.app.request(modelPath('p1/zero'), jsonRequest({ displayName: 'Нулевая' }, 'PATCH'));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/zero');
    expect(stored?.displayName).toBe('Нулевая');
    // `0` — не значение, а «неизвестно»: поле нормализовано в `undefined`.
    expect(stored).not.toHaveProperty('contextWindow');
    expect(await res.json()).not.toHaveProperty('contextWindow');
  });

  it('PATCH {displayName} проходит и при `maxOutputTokens: 0`', async () => {
    await env.modelStore.save('p1/zero-tokens', {
      id: 'p1/zero-tokens',
      name: 'zero-tokens',
      provider: 'p1',
      enabled: true,
      maxOutputTokens: 0,
    });

    const res = await env.app.request(modelPath('p1/zero-tokens'), jsonRequest({ displayName: 'Без лимита' }, 'PATCH'));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/zero-tokens');
    expect(stored?.displayName).toBe('Без лимита');
    expect(stored).not.toHaveProperty('maxOutputTokens');
  });

  it('явно присланный `context_window: 0` по-прежнему 400 (контракт входа не ослаблен)', async () => {
    const res = await env.app.request(modelPath('p1/zero'), jsonRequest({ context_window: 0 }, 'PATCH'));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    // Отклонённый запрос запись не тронул.
    expect(await env.modelStore.load('p1/zero')).toEqual(ZERO_WINDOW);
    expect(env.published).toEqual([]);
  });

  it('явно присланный `max_output_tokens: 0` по-прежнему 400', async () => {
    const res = await env.app.request(modelPath('p1/zero'), jsonRequest({ max_output_tokens: 0 }, 'PATCH'));

    expect(res.status).toBe(400);
    expect(await env.modelStore.load('p1/zero')).toEqual(ZERO_WINDOW);
  });

  it('валидное унаследованное окно сохраняется (нормализация не трогает хорошие значения)', async () => {
    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: 'Имя' }, 'PATCH'));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/m1');
    expect(stored?.contextWindow).toBe(128000);
    expect(stored?.maxOutputTokens).toBe(8192);
  });
});

/**
 * `origin` записи: откуда она появилась.
 *
 * `manual` — создана руками (`POST /models`) и синхронизацией **не удаляется**;
 * `catalog` — из каталога провайдера (`POST /models/fetch`), такие записи prune
 * удаляет, когда провайдер их больше не отдаёт. Поля нет — legacy-запись,
 * трактуется как `catalog`.
 */
describe('routes/models (core): origin записи (manual/catalog)', () => {
  let tmpDir: string;
  let env: UpdateEnv;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-origin-'));
    env = await makeApp(tmpDir);
    await env.providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('POST / создаёт запись с `origin: manual` (и отдаёт его в DTO)', async () => {
    const res = await env.app.request('/', jsonRequest({ id: 'p1/hand', name: 'hand', provider: 'p1' }));

    expect(res.status).toBe(201);
    expect((await env.modelStore.load('p1/hand'))?.origin).toBe('manual');
    expect((await res.json() as { origin?: string }).origin).toBe('manual');
  });

  it('upsert существующей записи `origin` не меняет', async () => {
    await env.modelStore.save('p1/from-catalog', {
      id: 'p1/from-catalog', name: 'from-catalog', provider: 'p1', enabled: true, origin: 'catalog',
    });

    const res = await env.app.request('/', jsonRequest({
      id: 'p1/from-catalog', name: 'from-catalog', provider: 'p1', display_name: 'Из каталога',
    }));

    expect(res.status).toBe(200);
    const stored = await env.modelStore.load('p1/from-catalog');
    expect(stored?.origin).toBe('catalog');
    expect(stored?.displayName).toBe('Из каталога');
  });

  it('upsert legacy-записи без `origin` не выдумывает `manual` (legacy = каталог)', async () => {
    await env.modelStore.save('p1/legacy', {
      id: 'p1/legacy', name: 'legacy', provider: 'p1', enabled: true,
    });

    const res = await env.app.request('/', jsonRequest({
      id: 'p1/legacy', name: 'legacy', provider: 'p1', enabled: false,
    }));

    expect(res.status).toBe(200);
    expect(await env.modelStore.load('p1/legacy')).not.toHaveProperty('origin');
  });

  it('PATCH `origin` не меняет (поле не входит в набор правки)', async () => {
    await env.modelStore.save('p1/from-catalog', {
      id: 'p1/from-catalog', name: 'from-catalog', provider: 'p1', enabled: true, origin: 'catalog',
    });

    const res = await env.app.request(modelPath('p1/from-catalog'), jsonRequest({
      origin: 'manual', display_name: 'Имя',
    }, 'PATCH'));

    expect(res.status).toBe(200);
    expect((await env.modelStore.load('p1/from-catalog'))?.origin).toBe('catalog');
  });
});

/**
 * Ключ записи ≠ `value.id` (legacy-данные).
 *
 * `GET /models` отдаёт `value.id`, поэтому клиент шлёт именно его. Но в файловом
 * каталоге инстанса встречаются записи, сохранённые под старым ключом
 * (`models/clef-flash.json` при `id: 'owu-systemone/clef-flash'`): `load(id)` по
 * ключу промахивался, и `PATCH`/`POST` работали не с той записью — правка
 * отвечала `404`, а upsert создавал **дубль** под каноническим ключом.
 */
describe('routes/models (core): ключ записи ≠ value.id (legacy)', () => {
  let tmpDir: string;
  let env: UpdateEnv;

  /** Legacy-запись: файл под старым ключом, `id` — канонический (его отдаёт список). */
  const LEGACY_KEY = 'legacy-key';
  const LEGACY_MODEL: ModelConfig = { id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-legacy-key-'));
    env = await makeApp(tmpDir);
    await env.providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await env.modelStore.save(LEGACY_KEY, LEGACY_MODEL);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('PATCH по id из списка правит запись под её фактическим ключом', async () => {
    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: 'Новое имя' }, 'PATCH'));

    expect(res.status).toBe(200);
    expect((await res.json() as { displayName?: string }).displayName).toBe('Новое имя');
    // Запись осталась под исходным ключом: второй (канонической) не появилось.
    expect((await env.modelStore.list()).length).toBe(1);
    expect((await env.modelStore.load(LEGACY_KEY))?.displayName).toBe('Новое имя');
    await expect(env.modelStore.load('p1/m1')).resolves.toBeNull();
  });

  it('POST / (upsert) обновляет существующую запись, а не создаёт вторую', async () => {
    const res = await env.app.request('/', jsonRequest({
      id: 'p1/m1', name: 'm1', provider: 'p1', display_name: 'Обновлено',
    }));

    // Upsert существующей записи — 200 (201 был бы «создана новая»).
    expect(res.status).toBe(200);
    expect((await env.modelStore.list()).length).toBe(1);
    expect((await env.modelStore.load(LEGACY_KEY))?.displayName).toBe('Обновлено');
    await expect(env.modelStore.load('p1/m1')).resolves.toBeNull();
  });

  it('две записи с одним value.id — неоднозначность: 404, ничего не изменено', async () => {
    await env.modelStore.save('legacy-key-2', LEGACY_MODEL);

    const res = await env.app.request(modelPath('p1/m1'), jsonRequest({ display_name: 'Имя' }, 'PATCH'));

    expect(res.status).toBe(404);
    expect((await env.modelStore.load(LEGACY_KEY))?.displayName).toBeUndefined();
    expect((await env.modelStore.load('legacy-key-2'))?.displayName).toBeUndefined();
  });
});

/**
 * `PATCH /models?id=<id>` — вторая форма адресации (id в query).
 *
 * Зачем: id модели содержит `/` (`<provider>/<model>`, а у части провайдеров и
 * больше слэшей: `magnitude/hf:magnitudedev/Qwen4-…/…gguf`). В пути он кодируется
 * `%2F`, а прокси с `AllowEncodedSlashes Off` (дефолт Apache) отклоняет такой
 * путь **своим** 404 с телом `text/html` — до приложения запрос не доходит, и UI
 * видит «Request failed» вместо ответа API. Query-строку прокси не разбирает.
 *
 * Форма `/:id` остаётся (обратная совместимость: CLI, тесты, сторонние клиенты)
 * и обслуживается тем же обработчиком — поведение обязано совпадать.
 */
describe('routes/models (core): PATCH /?id= — id в query', () => {
  let tmpDir: string;
  let env: UpdateEnv;

  /** Адрес правки: id — в query (форма для клиентов за прокси). */
  function queryPath(id: string): string {
    return `/?id=${encodeURIComponent(id)}`;
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-patch-query-'));
    env = await makeApp(tmpDir);
    await env.providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await env.modelStore.save('p1/m1', FULL_MODEL);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('PATCH /?id=<encoded> → 200, запись изменена, событие опубликовано', async () => {
    const res = await env.app.request(queryPath('p1/m1'), jsonRequest({ display_name: 'Из query' }, 'PATCH'));

    expect(res.status).toBe(200);
    expect((await res.json() as { displayName?: string }).displayName).toBe('Из query');
    expect((await env.modelStore.load('p1/m1'))?.displayName).toBe('Из query');
    expect(env.published).toEqual([{ action: 'save', provider: 'p1', modelId: 'm1' }]);
  });

  it('id с двумя слэшами (magnitude/hf:x/y.gguf) — находится и правится', async () => {
    const deepId = 'magnitude/hf:magnitudedev/Qwen4-32B.gguf';
    await env.modelStore.save(deepId, {
      id: deepId,
      name: 'hf:magnitudedev/Qwen4-32B.gguf',
      provider: 'magnitude',
      enabled: true,
    });

    const res = await env.app.request(queryPath(deepId), jsonRequest({ enabled: false }, 'PATCH'));

    expect(res.status).toBe(200);
    expect((await env.modelStore.load(deepId))?.enabled).toBe(false);
  });

  it('обе формы дают один и тот же результат (общий обработчик)', async () => {
    const viaPath = await env.app.request(modelPath('p1/m1'), jsonRequest({ description: 'из пути' }, 'PATCH'));
    const viaQuery = await env.app.request(queryPath('p1/m1'), jsonRequest({ description: 'из query' }, 'PATCH'));

    expect(viaPath.status).toBe(200);
    expect(viaQuery.status).toBe(200);
    expect((await env.modelStore.load('p1/m1'))?.description).toBe('из query');
  });

  it('пустой ?id= → 400 VALIDATION_ERROR с формой адреса, запись не тронута', async () => {
    const res = await env.app.request('/?id=', jsonRequest({ enabled: false }, 'PATCH'));

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    // Сообщение показывает форму адреса — иначе клиент снова положит id в путь.
    expect(body.error.message).toContain('?id=');
    expect((await env.modelStore.load('p1/m1'))?.enabled).toBe(true);
  });

  it('без ?id= → 400 VALIDATION_ERROR (а не 404 «модель не найдена»)', async () => {
    const res = await env.app.request('/', jsonRequest({ enabled: false }, 'PATCH'));

    expect(res.status).toBe(400);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('несуществующий id в query → 404 NOT_FOUND', async () => {
    const res = await env.app.request(queryPath('p1/missing'), jsonRequest({ enabled: false }, 'PATCH'));

    expect(res.status).toBe(404);
  });
});

/**
 * Реальный адрес клиента: фабрика смонтирована под `/api/v2/models`, запрос идёт
 * на `PATCH /api/v2/models?id=<encoded>` (id в query — прокси режет `%2F` в
 * пути). Проверяется именно смонтированный путь: под-приложение отвечает на
 * `/`, и без этой проверки расхождение монтажа с клиентом не видно.
 */
describe('routes/models (core): смонтированный путь /api/v2/models?id=', () => {
  let tmpDir: string;
  let app: Hono;
  let modelStore: JsonStore<ModelConfig>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-model-patch-mounted-'));
    modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
    const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    await providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await modelStore.save('p1/m1', { id: 'p1/m1', name: 'm1', provider: 'p1', enabled: true });
    app = new Hono();
    app.route('/api/v2/models', createModelRoutes(
      createMockAuth(),
      modelStore,
      providerStore,
      new Map<string, ModelConfig>(),
    ));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('PATCH /api/v2/models?id=<encoded> → 200, запись изменена', async () => {
    const res = await app.request(
      `/api/v2/models?id=${encodeURIComponent('p1/m1')}`,
      jsonRequest({ display_name: 'Смонтированная' }, 'PATCH'),
    );

    expect(res.status).toBe(200);
    expect((await modelStore.load('p1/m1'))?.displayName).toBe('Смонтированная');
  });

  it('PATCH /api/v2/models/:id (старая форма) продолжает работать', async () => {
    const res = await app.request(
      `/api/v2/models/${encodeURIComponent('p1/m1')}`,
      jsonRequest({ display_name: 'Из пути' }, 'PATCH'),
    );

    expect(res.status).toBe(200);
    expect((await modelStore.load('p1/m1'))?.displayName).toBe('Из пути');
  });
});
