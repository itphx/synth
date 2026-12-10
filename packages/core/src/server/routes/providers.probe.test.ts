/**
 * `POST /api/v2/providers/:name/test` — проверка провайдера.
 *
 * Контракт (этап «модели/провайдеры», backend):
 * - причина отказа **машинная**: `auth_failed` | `unreachable` | `timeout` |
 *   `bad_response` | `provider_error` | `not_supported` | `degraded` | `ok`;
 * - `status` (`ok`|`error`) остаётся полем обратной совместимости UI, к нему
 *   добавлены `reason`, `http_status`, `message`;
 * - HTTP: `ok` → **200**, любая ошибка проверки → **502** (прежде проверка
 *   отвечала 200 даже при мёртвом провайдере — «жив» без вызова модели);
 * - пробный **чат** идёт через `GatewayProvider` (инвариант 3) и отключается
 *   телом `{chat:false}`; таймаут берётся из `ProviderConfig.timeout` с клампом
 *   5…60 с.
 *
 * Классификация ошибок каталога проверяется на уровне провайдеров
 * (`providers/base.test.ts` — `fetchModelsCatalogChecked`), здесь — поведение
 * роута: какой исход и какой HTTP-код получает клиент.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderRoutes, type ProviderRoutesOptions } from './providers.js';
import { JsonStore } from '../../storage/json-store.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { ProviderFactory } from '../../providers/index.js';
import type { ModelCatalogError, ModelCatalogResult } from '../../providers/base.js';
import type { AuthKit } from '../../auth/local.js';
import type { ProviderConfig } from '@itphx/synth-shared';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/** Тело ответа проверки (поля, которые наследует контракт). */
interface ProbeBody {
  status: 'ok' | 'error' | 'disabled';
  reason?: string;
  http_status?: number;
  provider?: string;
  models?: string[];
  models_count?: number;
  chat?: 'ok' | 'failed' | 'skipped';
  message?: string;
  error?: string;
  catalog_error?: ModelCatalogError;
  chat_error?: ModelCatalogError;
  running_models?: Array<{ model: string; size: number; sizeVram: number; expiresAt: string }>;
}

async function makeApp(tmpDir: string, opts: ProviderRoutesOptions = {}) {
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const providerCache = new Map<string, ProviderConfig>();
  const app = createProviderRoutes(createMockAuth(), providerStore, providerCache, {
    testEnabled: true,
    // PROP-145 (шаг 3b): ключ резолвится через порт секретов; env пуст — только
    // ссылка vault/legacy.
    apiKeyVault: { secrets: new MemoryVaultSecretRepository(), env: {} },
    ...opts,
  });
  return { app, providerStore, providerCache };
}

async function seedProvider(
  store: JsonStore<ProviderConfig>,
  overrides: Partial<ProviderConfig> = {},
): Promise<void> {
  await store.save('p1', {
    name: 'p1',
    type: 'openai',
    baseUrl: 'http://provider.local',
    enabled: true,
    ...overrides,
  });
}

/** Конфиг, который роут передал в `ProviderFactory.create` (по вызовам). */
interface CreatedProviderConfig {
  model?: string;
  timeout?: number;
  maxTokens?: number;
  numCtx?: number;
}

/**
 * Подмена фабрики провайдеров: каталог отвечает заданным результатом, пробный
 * чат — заданным исходом.
 *
 * Роут создаёт **два** экземпляра: каталог (`listModelsChecked`) и чат
 * (`chat`, с `maxTokens: 1`) — различаем их по `maxTokens`.
 */
function mockProviderFactory(
  catalog: ModelCatalogResult,
  chat?: () => Promise<unknown>,
  /**
   * Загруженные модели раннера (`OllamaProvider.listRunningModels`).
   * Не задано — метод отсутствует: провайдер их не сообщает.
   */
  running?: () => Promise<Array<{ name: string; model: string; size: number; sizeVram: number; expiresAt: string }> | null>,
): { created: CreatedProviderConfig[]; catalogCalls: Array<{ timeoutMs?: number }>; chat: ReturnType<typeof vi.fn> } {
  const created: CreatedProviderConfig[] = [];
  const catalogCalls: Array<{ timeoutMs?: number }> = [];
  const chatMock = vi.fn(chat ?? (async () => ({ content: 'pong' })));

  vi.spyOn(ProviderFactory, 'create').mockImplementation(
    ((name: string, cfg: CreatedProviderConfig & { type?: string; url?: string; apiKey?: string }) => {
      created.push(cfg);
      const base = {
        name,
        type: cfg.type,
        url: cfg.url,
        apiKey: cfg.apiKey,
        model: cfg.model ?? '',
        timeout: cfg.timeout,
      };
      if (cfg.maxTokens !== undefined) {
        return { ...base, chat: chatMock };
      }
      return {
        ...base,
        ...(running ? { listRunningModels: running } : {}),
        listModelsChecked: async (opts?: { timeoutMs?: number }) => {
          catalogCalls.push(opts ?? {});
          return catalog;
        },
      };
    }) as never,
  );

  return { created, catalogCalls, chat: chatMock };
}

function postChat(body?: unknown): RequestInit {
  return {
    method: 'POST',
    ...(body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  };
}

/** Каталог получен, моделей нет — «провайдер жив» без пробного чата. */
const EMPTY_CATALOG: ModelCatalogResult = { models: [] };

describe('routes/providers (core): POST /:name/test — исходы проверки', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-provider-probe-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('401 каталога → reason auth_failed, HTTP 502 (прежде был 200)', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore);
    mockProviderFactory({
      models: [],
      error: { kind: 'auth_failed', status: 401, message: 'Incorrect API key provided' },
    });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(502);
    const body = await res.json() as ProbeBody;
    expect(body.status).toBe('error');
    expect(body.reason).toBe('auth_failed');
    expect(body.http_status).toBe(502);
    expect(body.message).toBe('Incorrect API key provided');
    // Машинный вид ошибки каталога — рядом с человекочитаемым `message`.
    expect(body.catalog_error).toEqual({
      kind: 'auth_failed',
      status: 401,
      message: 'Incorrect API key provided',
    });
  });

  it('500 каталога → reason provider_error, HTTP 502', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore);
    mockProviderFactory({
      models: [],
      error: { kind: 'provider_error', status: 500, message: 'HTTP 500' },
    });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(502);
    const body = await res.json() as ProbeBody;
    expect(body.reason).toBe('provider_error');
    expect(body.http_status).toBe(502);
    expect(body.catalog_error?.status).toBe(500);
  });

  it('ответ не той формы → reason bad_response, HTTP 502', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore);
    mockProviderFactory({
      models: [],
      error: { kind: 'bad_response', status: 200, message: 'Ответ провайдера без массива data' },
    });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(502);
    const body = await res.json() as ProbeBody;
    expect(body.reason).toBe('bad_response');
    expect(body.catalog_error?.kind).toBe('bad_response');
  });

  it('ECONNREFUSED → reason unreachable, HTTP 502', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore);
    mockProviderFactory({
      models: [],
      error: { kind: 'unreachable', message: 'fetch failed' },
    });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(502);
    const body = await res.json() as ProbeBody;
    expect(body.reason).toBe('unreachable');
    expect(body.http_status).toBe(502);
  });

  it('таймаут каталога → reason timeout, HTTP 502', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore);
    mockProviderFactory({
      models: [],
      error: { kind: 'timeout', message: 'This operation was aborted' },
    });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(502);
    expect((await res.json() as ProbeBody).reason).toBe('timeout');
  });

  it('каталог получен и пробный чат прошёл → ok, HTTP 200, chat: ok', async () => {
    const { app, providerStore } = await makeApp(tmpDir, { probeGateway: { config: null } });
    await seedProvider(providerStore, { defaultModel: 'm1', timeout: 45 });
    const mock = mockProviderFactory(
      { models: [{ id: 'm1' }, { id: 'm2' }] },
      async () => ({ content: 'pong', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
    );

    const res = await app.request('/p1/test', postChat());

    expect(res.status).toBe(200);
    const body = await res.json() as ProbeBody;
    expect(body.status).toBe('ok');
    expect(body.reason).toBe('ok');
    expect(body.http_status).toBe(200);
    expect(body.chat).toBe('ok');
    expect(body.models).toEqual(['m1', 'm2']);
    expect(body.models_count).toBe(2);
    expect(body.message).toBeUndefined();

    // Каталог и чат — два разных экземпляра: чат с `maxTokens: 1` (дешёвая
    // проверка), оба с таймаутом провайдера.
    expect(mock.created).toHaveLength(2);
    expect(mock.created[0]).toMatchObject({ timeout: 45 });
    expect(mock.created[1]).toMatchObject({ timeout: 45, maxTokens: 1, model: 'm1' });
    expect(mock.chat).toHaveBeenCalledTimes(1);
  });

  it('каталог получен, пробный чат 401 → degraded, HTTP 502', async () => {
    const { app, providerStore } = await makeApp(tmpDir, { probeGateway: { config: null } });
    await seedProvider(providerStore, { defaultModel: 'm1' });
    const mock = mockProviderFactory(
      { models: [{ id: 'm1' }] },
      async () => {
        throw new Error('OpenAI API error 401: Incorrect API key provided');
      },
    );

    const res = await app.request('/p1/test', postChat());

    expect(res.status).toBe(502);
    const body = await res.json() as ProbeBody;
    // Провайдер отвечает (каталог есть), а вызов модели — нет: это `degraded`,
    // а не «провайдер мёртв».
    expect(body.status).toBe('error');
    expect(body.reason).toBe('degraded');
    expect(body.chat).toBe('failed');
    expect(body.chat_error?.kind).toBe('auth_failed');
    expect(body.chat_error?.status).toBe(401);
    expect(body.http_status).toBe(502);
    expect(mock.chat).toHaveBeenCalledTimes(1);
  });

  it('{chat:false} — пробный чат не вызывается (chat: skipped)', async () => {
    const { app, providerStore } = await makeApp(tmpDir, { probeGateway: { config: null } });
    await seedProvider(providerStore, { defaultModel: 'm1' });
    const mock = mockProviderFactory({ models: [{ id: 'm1' }] });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(200);
    const body = await res.json() as ProbeBody;
    expect(body.reason).toBe('ok');
    expect(body.chat).toBe('skipped');
    expect(mock.chat).not.toHaveBeenCalled();
    // Единственный созданный провайдер — каталог (`maxTokens` не задан).
    expect(mock.created).toHaveLength(1);
    expect(mock.created[0]?.maxTokens).toBeUndefined();
  });

  it('таймаут проверки — из ProviderConfig.timeout с клампом 5…60 с', async () => {
    const { app, providerStore } = await makeApp(tmpDir);

    const cases: Array<{ timeout: number | undefined; expectedSeconds: number }> = [
      // Меньше нижней границы — кламп до 5 с (а не «мгновенный обрыв»).
      { timeout: 2, expectedSeconds: 5 },
      // Внутри границ — как задано.
      { timeout: 45, expectedSeconds: 45 },
      // Больше верхней границы — кламп до 60 с (прежние жёсткие 30 не тянулись).
      { timeout: 120, expectedSeconds: 60 },
      // Не задан — дефолт проверки 30 с.
      { timeout: undefined, expectedSeconds: 30 },
    ];

    for (const item of cases) {
      vi.restoreAllMocks();
      await seedProvider(providerStore, {
        ...(item.timeout !== undefined ? { timeout: item.timeout } : {}),
      });
      const mock = mockProviderFactory(EMPTY_CATALOG);

      const res = await app.request('/p1/test', postChat({ chat: false }));

      expect(res.status).toBe(200);
      // Каталог получил таймаут в миллисекундах, конфиг провайдера — в секундах.
      expect(mock.catalogCalls[0]?.timeoutMs).toBe(item.expectedSeconds * 1000);
      expect(mock.created[0]?.timeout).toBe(item.expectedSeconds);
    }
  });

  it('без baseUrl → 400 (проверять нечего), без моста к каталогу', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await providerStore.save('p1', {
      name: 'p1', type: 'openai', baseUrl: '', enabled: true,
    });
    const createSpy = vi.spyOn(ProviderFactory, 'create');

    const res = await app.request('/p1/test', postChat());

    expect(res.status).toBe(400);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('несуществующий провайдер → 404', async () => {
    const { app } = await makeApp(tmpDir);

    const res = await app.request('/missing/test', postChat());

    expect(res.status).toBe(404);
  });
});

/**
 * `running_models` в ответе проверки (п.7): локальный раннер сообщает, что уже
 * загружено в память — проверка сразу показывает «модель поднята / будет
 * загружаться». Поля нет, если провайдер такого не умеет или эндпоинт
 * недоступен (неизвестность не выдаётся за пустой список).
 */
describe('routes/providers (core): POST /:name/test — running_models раннера', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-provider-probe-running-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('ollama: running_models в ответе проверки', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore, {
      type: 'ollama',
      baseUrl: 'http://omn.local:11434',
    });
    mockProviderFactory({ models: [{ id: 'qwen3.8:27b' }] }, undefined, async () => ([
      {
        name: 'qwen3.8:27b',
        model: 'qwen3.8:27b',
        size: 17_000_000_000,
        sizeVram: 16_000_000_000,
        expiresAt: '2026-12-01T12:00:00Z',
      },
    ]));

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(200);
    const body = await res.json() as ProbeBody;
    expect(body.running_models).toEqual([
      {
        model: 'qwen3.8:27b',
        size: 17_000_000_000,
        sizeVram: 16_000_000_000,
        expiresAt: '2026-12-01T12:00:00Z',
      },
    ]);
  });

  it('раннер не сообщает состав памяти (null) → поля нет', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore, {
      type: 'ollama',
      baseUrl: 'http://omn.local:11434',
    });
    mockProviderFactory({ models: [{ id: 'qwen3.8:27b' }] }, undefined, async () => null);

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(200);
    const body = await res.json() as ProbeBody;
    expect(body).not.toHaveProperty('running_models');
  });

  it('не-ollama провайдер → поля нет (раннер не опрашивается)', async () => {
    const { app, providerStore } = await makeApp(tmpDir);
    await seedProvider(providerStore, { type: 'openai', baseUrl: 'http://api.local/v1' });
    mockProviderFactory({ models: [{ id: 'gpt-4o' }] });

    const res = await app.request('/p1/test', postChat({ chat: false }));

    expect(res.status).toBe(200);
    const body = await res.json() as ProbeBody;
    expect(body).not.toHaveProperty('running_models');
  });
});
