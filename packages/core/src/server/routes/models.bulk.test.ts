/**
 * `POST /api/v2/models/bulk` — массовое частичное обновление каталога моделей.
 *
 * Зачем отдельный роут, а не N вызовов `PATCH /models/:id`: «массовое
 * редактирование» в админке — это одна операция пользователя, и она должна быть
 * **атомарной** (иначе половина каталога обновлена, половина нет) и давать
 * **одно** событие `models.updated` (иначе селект модели в чате и панель модели
 * дёргаются N раз, инвариант 27).
 *
 * Контракт:
 * - тело `{ids: string[], patch: object}`; `ids` — 1…200 непустых строк
 *   (дубликаты схлопываются), `patch` — набор полей как у `PATCH /:id`
 *   (общий помощник `applyModelPatch`), включая `access` (`access: null` —
 *   снять ограничение целиком);
 * - сначала валидируются **все** записи, потом пишутся: ошибка в любой →
 *   `400 VALIDATION_ERROR` с `details{id, reason}` и ни одной записи;
 * - неизвестный id — не ошибка батча: `skipped[{id, reason:'not_found'}]`;
 * - `updated` считает только фактически изменённые записи (патч мог совпасть с
 *   текущим значением) — иначе счётчик врал бы;
 * - событие — одно `models.updated` с `action:'bulk'`, и только если что-то
 *   изменилось.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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

interface BulkResponse {
  updated: number;
  ids: string[];
  skipped: Array<{ id: string; reason: string }>;
}

interface ErrorBody {
  error: { code: string; message: string; details?: { id?: string; reason?: string } };
}

/** Полная запись модели: батч не должен затирать поля, которых нет в патче. */
function fullModel(id: string, name: string, provider: string): ModelConfig {
  return {
    id,
    name,
    provider,
    displayName: `Имя ${name}`,
    description: 'описание',
    enabled: true,
    contextWindow: 128000,
    contextSource: 'api',
    maxOutputTokens: 8192,
    inputPrice: 3,
    outputPrice: 15,
    priceSource: 'manual',
    currency: 'RUB',
    modalities: ['text', 'image'],
  };
}

describe('routes/models: POST /bulk', () => {
  let tmpDir: string;
  let modelStore: JsonStore<ModelConfig>;
  let providerStore: JsonStore<ProviderConfig>;
  let modelCache: Map<string, ModelConfig>;
  let published: ModelsChangedInfo[];
  let app: ReturnType<typeof createModelRoutes>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-bulk-'));
    modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
    providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    modelCache = new Map<string, ModelConfig>();
    published = [];
    app = createModelRoutes(createMockAuth(), modelStore, providerStore, modelCache, {
      onModelsChanged: (info) => published.push(info),
    });
    await providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await providerStore.save('p2', { name: 'p2', type: 'openai', baseUrl: 'http://p2.local', enabled: true });
    await modelStore.save('p1/m1', fullModel('p1/m1', 'm1', 'p1'));
    await modelStore.save('p1/m2', fullModel('p1/m2', 'm2', 'p1'));
    await modelStore.save('p2/m3', fullModel('p2/m3', 'm3', 'p2'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function bulkRequest(body: unknown): RequestInit {
    return {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
  }

  async function bulk(body: unknown): Promise<Response> {
    return app.request('/bulk', bulkRequest(body));
  }

  it('успешный батч: одно событие models.updated {action: bulk}, ответ {updated, ids}', async () => {
    const res = await bulk({
      ids: ['p1/m1', 'p1/m2', 'p2/m3'],
      patch: { enabled: false },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as BulkResponse;
    expect(body.updated).toBe(3);
    expect(body.ids).toEqual(['p1/m1', 'p1/m2', 'p2/m3']);
    expect(body.skipped).toEqual([]);

    // Запись применена ко всем и только к переданному полю.
    for (const id of ['p1/m1', 'p1/m2', 'p2/m3']) {
      const stored = await modelStore.load(id);
      expect(stored?.enabled).toBe(false);
      expect(stored?.displayName).toBe(`Имя ${id.split('/')[1]}`);
      expect(stored?.inputPrice).toBe(3);
      expect(stored?.modalities).toEqual(['text', 'image']);
      // Кеш каталога обновлён — иначе селект модели держал бы старую запись.
      expect(modelCache.get(id)?.enabled).toBe(false);
    }

    // Ровно одно событие на весь батч (инвариант 27), action — новый вид.
    expect(published).toEqual([{ action: 'bulk' }]);
  });

  it('атомарность: ошибка в патче → 400 и НИ ОДНА запись не изменена', async () => {
    const before = await Promise.all(['p1/m1', 'p1/m2'].map((id) => modelStore.load(id)));

    const res = await bulk({
      // Валидный ids, невалидный ACL (неизвестное поле) — проверка идёт «всухую»
      // для каждой записи, а запись начинается только после успеха всех.
      ids: ['p1/m1', 'p1/m2'],
      patch: { access: { allowRoles: ['USER'], unknownField: true } },
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.details?.id).toBe('p1/m1');
    expect(body.error.details?.reason).toContain('unknownField');
    expect(body.error.message).toContain('unknownField');

    // Ни одной записи (в т.ч. «первой», которая валидировалась до ошибки).
    const after = await Promise.all(['p1/m1', 'p1/m2'].map((id) => modelStore.load(id)));
    expect(after).toEqual(before);
    expect(published).toEqual([]);
  });

  it('невалидный патч при пропущенном (not_found) id всё равно отклоняет батч целиком', async () => {
    const res = await bulk({
      ids: ['p1/missing', 'p1/m1'],
      patch: { context_window: 0 },
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');
    expect((await modelStore.load('p1/m1'))?.contextWindow).toBe(128000);
    expect(published).toEqual([]);
  });

  it('access: null снимает ограничение целиком', async () => {
    await modelStore.save('p1/limited', {
      id: 'p1/limited',
      name: 'limited',
      provider: 'p1',
      enabled: true,
      access: { allowRoles: ['ADMIN'], allowUsers: ['u1'], denyRoles: ['USER'] },
    });

    const res = await bulk({ ids: ['p1/limited'], patch: { access: null } });

    expect(res.status).toBe(200);
    expect(((await res.json()) as BulkResponse).updated).toBe(1);
    expect(await modelStore.load('p1/limited')).not.toHaveProperty('access');
    expect(published).toEqual([{ action: 'bulk' }]);
  });

  it('неизвестные id → skipped с причиной, updated считает только изменённые', async () => {
    const res = await bulk({
      ids: ['p1/m1', 'p1/nope'],
      patch: { enabled: false },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as BulkResponse;
    expect(body.updated).toBe(1);
    expect(body.ids).toEqual(['p1/m1']);
    expect(body.skipped).toEqual([{ id: 'p1/nope', reason: 'not_found' }]);
  });

  it('патч совпал с текущим значением → updated: 0 и события нет', async () => {
    const res = await bulk({
      ids: ['p1/m1', 'p1/m2'],
      // enabled уже true у обеих — писать нечего.
      patch: { enabled: true },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as BulkResponse;
    expect(body.updated).toBe(0);
    // ids отдаются: записи найдены, просто менять нечего.
    expect(body.ids).toEqual(['p1/m1', 'p1/m2']);
    // Клиентов не будим зря: ничего не изменилось.
    expect(published).toEqual([]);
  });

  it('дубликаты в ids схлопываются (одна запись — одна правка и один счёт)', async () => {
    const res = await bulk({
      ids: ['p1/m1', 'p1/m1', ' p1/m1 '],
      patch: { enabled: false },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as BulkResponse;
    expect(body.updated).toBe(1);
    expect(body.ids).toEqual(['p1/m1']);
  });

  it('ids: пусто/не массив/нестроковые значения → 400 VALIDATION_ERROR', async () => {
    const empty = await bulk({ ids: [], patch: { enabled: false } });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');

    const notArray = await bulk({ ids: 'p1/m1', patch: { enabled: false } });
    expect(notArray.status).toBe(400);
    expect(((await notArray.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');

    const blanks = await bulk({ ids: ['p1/m1', '   '], patch: { enabled: false } });
    expect(blanks.status).toBe(400);

    const nonString = await bulk({ ids: ['p1/m1', 42], patch: { enabled: false } });
    expect(nonString.status).toBe(400);

    // Ни одна из отклонённых попыток не изменила каталог.
    expect((await modelStore.load('p1/m1'))?.enabled).toBe(true);
    expect(published).toEqual([]);
  });

  it('лимит 200 записей за батч: 200 проходит, 201 → 400', async () => {
    const ids = (count: number): string[] => Array.from({ length: count }, (_, i) => `p1/x${i}`);

    const tooMany = await bulk({ ids: ids(201), patch: { enabled: false } });
    expect(tooMany.status).toBe(400);
    const body = (await tooMany.json()) as ErrorBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('200');

    // Ровно лимит — тело принимается (записей нет → все skipped, это не ошибка).
    const atLimit = await bulk({ ids: ids(200), patch: { enabled: false } });
    expect(atLimit.status).toBe(200);
    const limitBody = (await atLimit.json()) as BulkResponse;
    expect(limitBody.updated).toBe(0);
    expect(limitBody.skipped).toHaveLength(200);
  });

  it('patch: не объект/массив/отсутствует → 400 VALIDATION_ERROR', async () => {
    for (const patch of [undefined, null, 'enabled=false', ['enabled', false], 42]) {
      const res = await bulk({ ids: ['p1/m1'], ...(patch === undefined ? {} : { patch }) });
      expect(res.status, `patch=${JSON.stringify(patch)}`).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');
    }
    expect((await modelStore.load('p1/m1'))?.enabled).toBe(true);
    expect(published).toEqual([]);
  });

  it('патч меняет ACL и не трогает прочие поля записи', async () => {
    const res = await bulk({
      ids: ['p2/m3'],
      patch: { access: { allowUsers: ['u1'], denyRoles: ['AUDITOR'] } },
    });

    expect(res.status).toBe(200);
    const stored = await modelStore.load('p2/m3');
    expect(stored?.access).toEqual({ allowUsers: ['u1'], denyRoles: ['AUDITOR'] });
    // Остальные поля записи целы (батч — тот же `applyModelPatch`, не замена).
    expect(stored).toMatchObject({
      id: 'p2/m3',
      name: 'm3',
      provider: 'p2',
      enabled: true,
      contextWindow: 128000,
      displayName: 'Имя m3',
      priceSource: 'manual',
    });
  });

  /**
   * Запись с `contextWindow: 0` (так писал `POST /models/fetch`, когда каталог
   * окна не сообщал) не должна ронять батч: валидируется только присланное, а
   * невалидное унаследованное нормализуется в `undefined`.
   */
  it('батч по записи с `contextWindow: 0` проходит и чистит невалидное окно', async () => {
    await modelStore.save('p1/zero', {
      id: 'p1/zero',
      name: 'zero',
      provider: 'p1',
      enabled: true,
      contextWindow: 0,
      contextSource: 'unknown',
    });

    const res = await bulk({ ids: ['p1/zero'], patch: { displayName: 'Нулевая' } });

    expect(res.status).toBe(200);
    const body = (await res.json()) as BulkResponse;
    expect(body.updated).toBe(1);
    const stored = await modelStore.load('p1/zero');
    expect(stored?.displayName).toBe('Нулевая');
    expect(stored).not.toHaveProperty('contextWindow');
    expect(published).toEqual([{ action: 'bulk' }]);
  });
});
