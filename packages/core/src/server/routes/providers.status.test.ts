/**
 * `GET /api/v2/providers/:name/status` — статус локального раннера (п.7).
 *
 * Контракт:
 * - `ollama` → `{loaded: [{model, size, sizeVram, expiresAt}], running: n}` из
 *   `GET /api/ps`;
 * - эндпоинт недоступен (старый Ollama/404, таймаут, не тот формат) →
 *   `{loaded: [], running: 0, unknown: true}` — «неизвестно», **не** ошибка;
 * - прочие типы провайдеров → `{loaded: [], running: 0, unsupported: true}`
 *   (не 404: маршрут существует для всех, статус просто не применим);
 * - ответ кешируется **в памяти процесса** (2–5 с): два вызова подряд — один
 *   HTTP-запрос к раннеру; наружу — `Cache-Control: no-store`.
 *
 * Guard — как у `GET /providers/:name` (`detailGuard`), поэтому проверяется
 * только поведение самого роута: подмена `fetch` = подмена раннера.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderRoutes, type ProviderRoutesOptions } from './providers.js';
import { JsonStore } from '../../storage/json-store.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import type { AuthKit } from '../../auth/local.js';
import type { ProviderConfig } from '@itphx/synth-shared';
import { MetricsRegistry } from '../../metrics/index.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface StatusBody {
  loaded: Array<{ model: string; size: number; sizeVram: number; expiresAt: string }>;
  running: number;
  unknown?: boolean;
  unsupported?: boolean;
}

async function makeApp(tmpDir: string, opts: ProviderRoutesOptions = {}) {
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const providerCache = new Map<string, ProviderConfig>();
  const app = createProviderRoutes(createMockAuth(), providerStore, providerCache, {
    testEnabled: true,
    apiKeyVault: { secrets: new MemoryVaultSecretRepository(), env: {} },
    ...opts,
  });
  return { app, providerStore, providerCache };
}

async function seed(
  store: JsonStore<ProviderConfig>,
  name: string,
  overrides: Partial<ProviderConfig> = {},
): Promise<void> {
  await store.save(name, {
    name,
    type: 'ollama',
    baseUrl: 'http://omn.local:11434',
    enabled: true,
    ...overrides,
  });
}

/** Ответ `/api/ps` с двумя загруженными моделями. */
function psResponse(): Response {
  return new Response(JSON.stringify({
    models: [
      {
        name: 'qwen3.8:27b',
        model: 'qwen3.8:27b',
        size: 17_000_000_000,
        size_vram: 16_000_000_000,
        expires_at: '2026-12-01T12:00:00Z',
      },
      {
        name: 'llama3:8b',
        model: 'llama3:8b',
        size: 5_000_000_000,
        size_vram: 0,
        expires_at: '2026-12-01T11:00:00Z',
      },
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('routes/providers: GET /:name/status (локальный раннер)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-status-'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('ollama: loaded/running из /api/ps', async () => {
    const fetchMock = vi.fn().mockResolvedValue(psResponse());
    vi.stubGlobal('fetch', fetchMock);

    const { app, providerStore } = await makeApp(tmpDir);
    await seed(providerStore, 'omn');

    const res = await app.request('/omn/status');
    expect(res.status).toBe(200);
    // Кеш раннера — только наш, наружу не отдаём.
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    const body = await res.json() as StatusBody;
    expect(body.running).toBe(2);
    expect(body.unknown).toBeUndefined();
    expect(body.unsupported).toBeUndefined();
    expect(body.loaded).toEqual([
      {
        model: 'qwen3.8:27b',
        size: 17_000_000_000,
        sizeVram: 16_000_000_000,
        expiresAt: '2026-12-01T12:00:00Z',
      },
      { model: 'llama3:8b', size: 5_000_000_000, sizeVram: 0, expiresAt: '2026-12-01T11:00:00Z' },
    ]);
    // Ходили именно в служебный эндпоинт раннера.
    expect(fetchMock.mock.calls[0]![0]).toBe('http://omn.local:11434/api/ps');
  });

  it('кеш в памяти: два вызова — один HTTP-запрос к Ollama', async () => {
    const fetchMock = vi.fn().mockResolvedValue(psResponse());
    vi.stubGlobal('fetch', fetchMock);

    const { app, providerStore } = await makeApp(tmpDir);
    await seed(providerStore, 'omn');

    const first = await app.request('/omn/status');
    const second = await app.request('/omn/status');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await second.json()).toEqual(await first.json());
  });

  it('statusCacheTtlMs: 0 — кеш выключен, каждый вызов идёт в раннер', async () => {
    const fetchMock = vi.fn().mockResolvedValue(psResponse());
    vi.stubGlobal('fetch', fetchMock);

    const { app, providerStore } = await makeApp(tmpDir, { statusCacheTtlMs: 0 });
    await seed(providerStore, 'omn');

    await app.request('/omn/status');
    await app.request('/omn/status');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('404 от /api/ps (старый Ollama) → unknown: true, не ошибка', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not found', { status: 404 })));

    const { app, providerStore } = await makeApp(tmpDir);
    await seed(providerStore, 'omn');

    const res = await app.request('/omn/status');
    expect(res.status).toBe(200);
    const body = await res.json() as StatusBody;
    expect(body).toMatchObject({ loaded: [], running: 0, unknown: true });
    expect(body.unsupported).toBeUndefined();
  });

  it('сеть недоступна → unknown: true (раннер не отвечает)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    const { app, providerStore } = await makeApp(tmpDir);
    await seed(providerStore, 'omn');

    const body = await (await app.request('/omn/status')).json() as StatusBody;
    expect(body).toMatchObject({ loaded: [], running: 0, unknown: true });
  });

  it('не-ollama (openai) → unsupported: true, раннер не опрашивается', async () => {
    const fetchMock = vi.fn().mockResolvedValue(psResponse());
    vi.stubGlobal('fetch', fetchMock);

    const { app, providerStore } = await makeApp(tmpDir);
    await seed(providerStore, 'cloud', { type: 'openai', baseUrl: 'http://api.local/v1' });

    const res = await app.request('/cloud/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ loaded: [], running: 0, unsupported: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('неизвестный провайдер → 404 NOT_FOUND', async () => {
    const { app } = await makeApp(tmpDir);
    const res = await app.request('/missing/status');
    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('правка адреса провайдера сбрасывает кеш (ключ включает baseUrl)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(psResponse());
    vi.stubGlobal('fetch', fetchMock);

    const { app, providerStore } = await makeApp(tmpDir);
    await seed(providerStore, 'omn');
    await app.request('/omn/status');

    await providerStore.save('omn', {
      name: 'omn', type: 'ollama', baseUrl: 'http://other.local:11434', enabled: true,
    });
    await app.request('/omn/status');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe('http://other.local:11434/api/ps');
  });
});

/**
 * ADR-094: `synth_ollama_loaded_models` — gauge с единственным лейблом
 * `provider` (никаких `session_id`/`user_id`). Ставится по факту чтения
 * `/api/ps`; неизвестное состояние метрику не трогает.
 */
describe('routes/providers: метрика synth_ollama_loaded_models (ADR-094)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-status-metrics-'));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('known-состояние пишет gauge{provider="omn"} = running; unknown — не пишет', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(psResponse()));
    const registry = new MetricsRegistry();

    const { app, providerStore } = await makeApp(tmpDir, { metrics: registry });
    await seed(providerStore, 'omn');

    await app.request('/omn/status');
    const text = registry.render().text;
    expect(text).toContain('# TYPE synth_ollama_loaded_models gauge');
    expect(text).toContain('synth_ollama_loaded_models{provider="omn"} 2');
    // Контракт лейблов: только `provider`.
    expect(text).not.toContain('session_id');
    expect(text).not.toContain('user_id');

    // Неизвестное состояние (404 от раннера) — метрика не обновляется/не создаётся.
    const unknownRegistry = new MetricsRegistry();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nf', { status: 404 })));
    const second = await makeApp(tmpDir, { metrics: unknownRegistry, statusCacheTtlMs: 0 });
    await seed(second.providerStore, 'omn2', { baseUrl: 'http://omn2.local:11434' });
    await second.app.request('/omn2/status');
    expect(unknownRegistry.render().text).not.toContain('synth_ollama_loaded_models{');
  });
});
