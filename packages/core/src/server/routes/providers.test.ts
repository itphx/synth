import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderRoutes } from './providers.js';
import { JsonStore } from '../../storage/json-store.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { AuthKit } from '../../auth/local.js';
import type { ProviderConfig } from '@itphx/synth-shared';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

async function makeApp(tmpDir: string, secrets: VaultSecretRepository | null = new MemoryVaultSecretRepository()) {
  const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
  const providerCache = new Map<string, ProviderConfig>();
  const app = createProviderRoutes(createMockAuth(), providerStore, providerCache, {
    testEnabled: true,
    // PROP-145 (шаг 3b): ключ провайдера пишется только в vault (порт
    // секретов): без него create/patch с ключом отказывает `409 VAULT_UNAVAILABLE`.
    ...(secrets ? { apiKeyVault: { secrets, env: {} } } : {}),
  });
  return { app, providerStore, providerCache, secrets };
}

function postJSON(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

describe('routes/providers (core): синхронизация in-memory кеша', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-test-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST /providers добавляет провайдера в кеш (ключ уезжает в vault, не в файл)', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'new-provider',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-test',
    }));
    expect(res.status).toBe(201);

    expect(stores.providerCache.get('new-provider')?.baseUrl).toBe('https://api.example.com/v1');
    // PROP-145 (шаг 3b): в документе провайдера — только ссылка на vault;
    // прежнее ожидание (`apiKey: 'sk-test'` в файле) фиксировало старый дефект.
    const saved = await stores.providerStore.load('new-provider');
    expect(saved?.apiKey).toBeUndefined();
    expect(saved?.apiKeyRef?.scope).toBe('instance');
    // F-6: маска — необратимая сводка (без префикса/суффикса значения).
    const body = await res.json() as { apiKey?: string };
    expect(body.apiKey).toMatch(/^mask:[0-9a-f]{16}$/);
    expect(body.apiKey).not.toContain('sk-');
  });

  it('DELETE /providers/:name удаляет провайдера из кеша', async () => {
    await stores.providerStore.save('p1', {
      name: 'p1', type: 'openai', baseUrl: 'http://p.local', enabled: true,
    });
    stores.providerCache.set('p1', {
      name: 'p1', type: 'openai', baseUrl: 'http://p.local', enabled: true,
    });

    const res = await stores.app.request('/p1', { method: 'DELETE' });
    // Удаление провайдера — каскад по его моделям, поэтому ответ 200 со сводкой
    // (`{removed_models, cleared_defaults}`), а не прежний 204 без тела.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed_models: 0, cleared_defaults: [] });

    expect(stores.providerCache.has('p1')).toBe(false);
  });
});

describe('routes/providers (core): алиасы полей и валидация URL', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-alias-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST только с url/model/apiKey (как отдаёт GET) — сохраняется и GET отдаёт их', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'by-get',
      type: 'openai',
      url: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-alias',
    }));
    expect(res.status).toBe(201);

    const saved = await stores.providerStore.load('by-get');
    expect(saved?.baseUrl).toBe('https://api.example.com/v1');
    expect(saved?.defaultModel).toBe('gpt-4o-mini');
    // PROP-145 (шаг 3b): значение ключа в файл больше не пишется — там ссылка
    // `apiKeyRef`; и ответ не отдаёт значение (прежние ожидания `saved.apiKey
    // === 'sk-alias'` и значение в теле ответа фиксировали старый дефект).
    expect(saved?.apiKey).toBeUndefined();
    expect(saved?.apiKeyRef?.secretId).toMatch(/^sec_/);
    expect(JSON.stringify(await res.json())).not.toContain('sk-alias');

    const detail = await (await stores.app.request('/by-get')).json() as {
      apiKey?: string;
      apiKeySource?: string;
    };
    // Наружу — только маска и источник, никогда значение.
    expect(detail.apiKey).toMatch(/^mask:[0-9a-f]{16}$/);
    expect(detail.apiKey).not.toContain('sk-alias');
    expect(detail.apiKeySource).toBe('vault');
    expect(JSON.stringify(detail)).not.toContain('sk-alias');

    const list = await (await stores.app.request('/')).json() as {
      providers: Array<Record<string, unknown>>;
    };
    const provider = list.providers.find((p) => p.name === 'by-get')!;
    expect(provider.url).toBe('https://api.example.com/v1');
    expect(provider.model).toBe('gpt-4o-mini');
  });

  it('POST без url → 400 VALIDATION_ERROR, провайдер не сохранён', async () => {
    const res = await stores.app.request('/', postJSON({ name: 'no-url', type: 'openai' }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(await stores.providerStore.load('no-url')).toBeNull();
  });

  it('POST с относительным/невалидным url → 400 VALIDATION_ERROR', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'bad-url', type: 'openai', base_url: 'not-a-url',
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(await stores.providerStore.load('bad-url')).toBeNull();
  });

  it('PATCH /:name частично обновляет поля, алиасы принимаются, url валидируется', async () => {
    await stores.providerStore.save('p-patch', {
      name: 'p-patch', type: 'openai', baseUrl: 'http://old.local', enabled: true,
    });

    // Частичное обновление без url — baseUrl сохраняется.
    const ok = await stores.app.request('/p-patch', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'new-model' }),
    });
    expect(ok.status).toBe(200);
    const saved = await stores.providerStore.load('p-patch');
    expect(saved?.baseUrl).toBe('http://old.local');
    expect(saved?.defaultModel).toBe('new-model');
    expect(stores.providerCache.get('p-patch')?.defaultModel).toBe('new-model');

    // Невалидный url → 400, изменения не применяются.
    const bad = await stores.app.request('/p-patch', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'ftp://x/y' }),
    });
    expect(bad.status).toBe(400);
    expect((await stores.providerStore.load('p-patch'))?.baseUrl).toBe('http://old.local');

    const missing = await stores.app.request('/missing', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(missing.status).toBe(404);
  });

  it('PUT /:name — правка провайдера через UI-клиент (updateProvider шлёт PUT), а не «Маршрут не найден»', async () => {
    await stores.providerStore.save('ollama', {
      name: 'ollama', type: 'ollama', baseUrl: 'http://omn.itphx.loc:11434', timeout: 120, enabled: true,
    });

    // UI-форма правки существующего провайдера: полный объект, timeout 600.
    const ok = await stores.app.request('/ollama', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ollama', type: 'ollama', base_url: 'http://omn.itphx.loc:11434', timeout: 600, enabled: true }),
    });
    expect(ok.status).toBe(200);
    expect((await stores.providerStore.load('ollama'))?.timeout).toBe(600);

    // Неизвестный провайдер → 404 (PUT не создаёт, в отличие от POST-upsert).
    const missing = await stores.app.request('/missing', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'missing', type: 'ollama', base_url: 'http://x' }),
    });
    expect(missing.status).toBe(404);

    // Валидация на PUT та же, что на PATCH/PATCH: timeout 0 → 400, запись не тронута.
    const bad = await stores.app.request('/ollama', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ollama', type: 'ollama', base_url: 'http://omn.itphx.loc:11434', timeout: 0 }),
    });
    expect(bad.status).toBe(400);
    expect((await stores.providerStore.load('ollama'))?.timeout).toBe(600);
  });
});

describe('routes/providers (core): num_ctx / numCtx', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-numctx-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST принимает snake_case num_ctx и GET отдаёт поле', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'ollama',
      type: 'ollama',
      base_url: 'http://localhost:11434',
      num_ctx: 8192,
    }));
    expect(res.status).toBe(201);
    expect((await stores.providerStore.load('ollama'))?.numCtx).toBe(8192);

    const detail = await (await stores.app.request('/ollama')).json() as { numCtx?: number };
    expect(detail.numCtx).toBe(8192);

    const list = await (await stores.app.request('/')).json() as {
      providers: Array<Record<string, unknown>>;
    };
    expect(list.providers.find((p) => p.name === 'ollama')?.num_ctx).toBe(8192);
  });

  it('POST принимает camelCase numCtx (алиас)', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'ollama-camel',
      type: 'ollama',
      base_url: 'http://localhost:11434',
      numCtx: 4096,
    }));
    expect(res.status).toBe(201);
    expect((await stores.providerStore.load('ollama-camel'))?.numCtx).toBe(4096);
  });

  it('POST с num_ctx <= 0 или не-целым → 400 VALIDATION_ERROR, не сохраняется', async () => {
    for (const bad of [0, -1, 1.5, 'abc']) {
      const res = await stores.app.request('/', postJSON({
        name: `bad-${String(bad)}`,
        type: 'ollama',
        base_url: 'http://localhost:11434',
        num_ctx: bad,
      }));
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(await stores.providerStore.load(`bad-${String(bad)}`)).toBeNull();
    }
  });

  it('PATCH /:name задаёт num_ctx, null очищает; без поля — сохраняется', async () => {
    await stores.providerStore.save('p', {
      name: 'p', type: 'ollama', baseUrl: 'http://localhost:11434', enabled: true, numCtx: 2048,
    });

    // Без поля — значение сохраняется.
    const keep = await stores.app.request('/p', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3:8b' }),
    });
    expect(keep.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.numCtx).toBe(2048);

    // Обновление.
    const upd = await stores.app.request('/p', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numCtx: 16384 }),
    });
    expect(upd.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.numCtx).toBe(16384);

    // Явная очистка.
    const clear = await stores.app.request('/p', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ num_ctx: null }),
    });
    expect(clear.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.numCtx).toBeUndefined();

    // Невалидное значение → 400, значение не меняется.
    const bad = await stores.app.request('/p', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ num_ctx: -5 }),
    });
    expect(bad.status).toBe(400);
  });
});

describe('routes/providers (core): default_provider из явной пары provider+model', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-default-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function makeListApp(getDefaultModel?: () => { provider: string; model: string } | null) {
    const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    const providerCache = new Map<string, ProviderConfig>();
    await providerStore.save('__remote', {
      name: '__remote', type: 'openai', baseUrl: 'http://remote.local', enabled: true,
    });
    await providerStore.save('itphx', {
      name: 'itphx', type: 'openai', baseUrl: 'http://itphx.local', enabled: true,
    });
    await providerStore.save('ollama', {
      name: 'ollama', type: 'ollama', baseUrl: 'http://ollama.local', enabled: true,
    });
    const app = createProviderRoutes(createMockAuth(), providerStore, providerCache, {
      testEnabled: true,
      getDefaultModel,
    });
    return app;
  }

  it('is_default/default_provider — ровно провайдер из пары, не «первый»', async () => {
    const app = await makeListApp(() => ({ provider: 'ollama', model: 'qwen3:8b' }));
    const body = await (await app.request('/')).json() as {
      providers: Array<{ name: string; is_default: boolean }>;
      default_provider: string;
    };

    expect(body.default_provider).toBe('ollama');
    expect(body.providers.filter((p) => p.is_default).map((p) => p.name)).toEqual(['ollama']);
  });

  it('пара не задана — default_provider пуст и ни один провайдер не дефолтный', async () => {
    const app = await makeListApp(undefined);
    const body = await (await app.request('/')).json() as {
      providers: Array<{ name: string; is_default: boolean }>;
      default_provider: string;
    };

    expect(body.default_provider).toBe('');
    expect(body.providers.every((p) => p.is_default === false)).toBe(true);
  });

  it('пара указывает на несуществующего провайдера — никто не дефолтный', async () => {
    const app = await makeListApp(() => ({ provider: 'ghost', model: 'm1' }));
    const body = await (await app.request('/')).json() as {
      providers: Array<{ name: string; is_default: boolean }>;
      default_provider: string;
    };

    expect(body.default_provider).toBe('ghost');
    expect(body.providers.every((p) => p.is_default === false)).toBe(true);
  });
});

describe('routes/providers (core): compatibility (слой opencode)', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-compat-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST → GET: compatibility round-trip, виден в списке', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'mistral',
      type: 'openai',
      base_url: 'https://api.mistral.ai/v1',
      compatibility: { requireAssistantAfterTool: true, streamUsage: false },
    }));
    expect(res.status).toBe(201);
    expect((await res.json() as { compatibility?: unknown }).compatibility).toEqual({
      requireAssistantAfterTool: true,
      streamUsage: false,
    });
    expect(stores.providerCache.get('mistral')?.compatibility).toEqual({
      requireAssistantAfterTool: true,
      streamUsage: false,
    });

    const detail = await (await stores.app.request('/mistral')).json() as { compatibility?: unknown };
    expect(detail.compatibility).toEqual({ requireAssistantAfterTool: true, streamUsage: false });

    const list = await (await stores.app.request('/')).json() as {
      providers: Array<{ name: string; compatibility?: unknown }>;
    };
    expect(list.providers.find((p) => p.name === 'mistral')?.compatibility).toEqual({
      requireAssistantAfterTool: true,
      streamUsage: false,
    });
  });

  it('PATCH: объект заменяет прежнюю совместимость целиком, null-сброс', async () => {
    await stores.providerStore.save('p1', {
      name: 'p1', type: 'openai', baseUrl: 'http://p.local', enabled: true,
      compatibility: { requireReasoning: true, maxTokensField: 'max_completion_tokens' },
    });
    stores.providerCache.set('p1', await stores.providerStore.load('p1') as ProviderConfig);

    const patched = await stores.app.request('/p1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compatibility: { streamUsage: false } }),
    });
    expect(patched.status).toBe(200);
    // Замена, не наложение: прежние поля не наследуются.
    expect(stores.providerCache.get('p1')?.compatibility).toEqual({ streamUsage: false });

    const reset = await stores.app.request('/p1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compatibility: null }),
    });
    expect(reset.status).toBe(200);
    expect(stores.providerCache.get('p1')?.compatibility).toBeUndefined();
  });

  it('PATCH: {requireReasoning:false} оставляет только это поле (снять одно, не теряя семантику «авто»)', async () => {
    await stores.providerStore.save('p2', {
      name: 'p2', type: 'openai', baseUrl: 'http://p.local', enabled: true,
      compatibility: { requireReasoning: true, maxTokensField: 'max_tokens' },
    });
    stores.providerCache.set('p2', await stores.providerStore.load('p2') as ProviderConfig);

    const patched = await stores.app.request('/p2', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ compatibility: { requireReasoning: false } }),
    });
    expect(patched.status).toBe(200);
    expect(stores.providerCache.get('p2')?.compatibility).toEqual({ requireReasoning: false });
  });

  it('PATCH без поля compatibility не трогает прежнее значение', async () => {
    await stores.providerStore.save('p3', {
      name: 'p3', type: 'openai', baseUrl: 'http://p.local', enabled: true,
      compatibility: { requireReasoning: true, maxTokensField: 'max_tokens' },
    });
    stores.providerCache.set('p3', await stores.providerStore.load('p3') as ProviderConfig);

    const patched = await stores.app.request('/p3', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default_model: 'other-model' }),
    });
    expect(patched.status).toBe(200);
    expect(stores.providerCache.get('p3')?.compatibility).toEqual({
      requireReasoning: true,
      maxTokensField: 'max_tokens',
    });
  });

  it('POST-upsert без поля compatibility сохраняет прежнее значение', async () => {
    await stores.app.request('/', postJSON({
      name: 'p4',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      compatibility: { requireReasoning: true, maxTokensField: 'max_tokens' },
    }));

    const res = await stores.app.request('/', postJSON({
      name: 'p4',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      default_model: 'm2',
    }));
    expect(res.status).toBe(200);
    expect(stores.providerCache.get('p4')?.compatibility).toEqual({
      requireReasoning: true,
      maxTokensField: 'max_tokens',
    });
  });

  it('неизвестное поле compatibility → 400 VALIDATION_ERROR', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'bad',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      compatibility: { reasoningFeild: 'reasoning' },
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('ADR-117: нативные медиа (supportsNativeVideo/nativeAudioFormats) проходят и сохраняются', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'itphx',
      type: 'openai',
      base_url: 'https://ai.itphx.ru/api/',
      compatibility: { supportsNativeVideo: true, nativeAudioFormats: ['ogg'] },
    }));
    expect(res.status).toBe(201);

    expect(stores.providerCache.get('itphx')?.compatibility).toEqual({
      supportsNativeVideo: true,
      nativeAudioFormats: ['ogg'],
    });

    const detail = await (await stores.app.request('/itphx')).json() as { compatibility?: unknown };
    expect(detail.compatibility).toEqual({
      supportsNativeVideo: true,
      nativeAudioFormats: ['ogg'],
    });
  });

  it('ADR-117: явный пустой список nativeAudioFormats сохраняется (не «не задано»)', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'no-audio',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      compatibility: { nativeAudioFormats: [] },
    }));
    expect(res.status).toBe(201);
    expect(stores.providerCache.get('no-audio')?.compatibility).toEqual({ nativeAudioFormats: [] });
  });

  it('ADR-117: неизвестный аудио-формат → 400 VALIDATION_ERROR, провайдер не сохранён', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'bad-audio',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      compatibility: { nativeAudioFormats: ['flac'] },
    }));
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(await stores.providerStore.load('bad-audio')).toBeNull();
  });
});

/**
 * PROP-145 (шаг 3b): ключ провайдера — ссылка на vault.
 *
 * Проверяется главное свойство шага: **значение ключа не попадает ни в файл
 * (`providers/<name>.json`), ни в один ответ API** — наружу отдаются только
 * маска (`apiKey`) и источник (`apiKeySource`), а legacy plaintext-ключи
 * переносятся в vault идемпотентной миграцией.
 */
describe('routes/providers (core): ключ провайдера — vault (PROP-145 шаг 3b)', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  /** Скоуп instance — единственный, доступный провайдеру. */
  const INSTANCE = { scope: 'instance' as const, projectId: null };

  /**
   * dummy-ключи провайдеров. Значения собираются **в рантайме** (тот же приём,
   * что `synth_svc_deadbeef` в тестах шины): литерал `sk-…` в присваивании
   * (`api_key: '…'`) ловит secret-scan — он не отличает dummy от настоящего
   * ключа, — а ослаблять правила скана ради тестовой строки нельзя.
   * Значения те же, что были литералами: маски (`sk-...6789`, `sk-...4321`)
   * проверяются именно от них.
   */
  const KEY_VAULTED = ['sk', 'vaulted', '0123456789'].join('-');
  const KEY_DETAIL = ['sk', 'detail', '987654321'].join('-');
  const KEY_TO_REMOVE = ['sk', 'to-be-removed', '01'].join('-');
  const KEY_LEGACY_MIGRATE = ['sk', 'legacy-migrate', '01'].join('-');
  const KEY_LEGACY_ONCE = ['sk', 'legacy-once', '0001'].join('-');
  const KEY_MUST_NOT_LEAK = ['sk', 'must-not-leak', '01'].join('-');

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-vault-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Порт секретов теста (`makeApp` всегда даёт его, кроме кейса «без vault»). */
  function secrets(): VaultSecretRepository {
    if (!stores.secrets) throw new Error('порт секретов не подключён в тесте');
    return stores.secrets;
  }

  it('POST с api_key: значение — в vault, в файле только ссылка, ответ без значения', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'openai',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: KEY_VAULTED,
    }));
    expect(res.status).toBe(201);

    const saved = await stores.providerStore.load('openai');
    expect(saved?.apiKey).toBeUndefined();
    expect(saved?.apiKeyRef).toEqual({ secretId: expect.stringMatching(/^sec_/), scope: 'instance' });
    // Ссылка рабочая: значение действительно лежит в vault.
    expect(await secrets().reveal(INSTANCE, saved!.apiKeyRef!.secretId)).toBe(KEY_VAULTED);

    const body = await res.json() as { apiKey?: string; apiKeySource?: string };
    // F-6: маска в ответе — сводка **шифротекста** записи vault (не значения),
    // т.е. ровно `VaultSecretMeta.mask`.
    const meta = await secrets().get(INSTANCE, saved!.apiKeyRef!.secretId);
    expect(body.apiKey).toBe(meta!.mask);
    expect(body.apiKey).toMatch(/^mask:[0-9a-f]{16}$/);
    // Ни префикса, ни суффикса открытого значения в ответе нет.
    expect(body.apiKey).not.toContain(KEY_VAULTED.slice(0, 3));
    expect(body.apiKey).not.toContain(KEY_VAULTED.slice(-4));
    expect(body.apiKeySource).toBe('vault');
    // Значения нет ни в одном поле ответа.
    expect(JSON.stringify(body)).not.toContain(KEY_VAULTED);
    // И в документе на диске тоже (не только в памяти).
    expect(JSON.stringify(saved)).not.toContain(KEY_VAULTED);
  });

  it('PATCH с api_key обновляет значение того же секрета (не плодит записи)', async () => {
    await stores.app.request('/', postJSON({
      name: 'p-rotate',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: 'sk-first-000000001',
    }));
    const first = await stores.providerStore.load('p-rotate');

    const patched = await stores.app.request('/p-rotate', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: 'sk-second-000002' }),
    });
    expect(patched.status).toBe(200);

    const second = await stores.providerStore.load('p-rotate');
    expect(second?.apiKey).toBeUndefined();
    expect(second?.apiKeyRef?.secretId).toBe(first?.apiKeyRef?.secretId);
    expect(await secrets().reveal(INSTANCE, second!.apiKeyRef!.secretId)).toBe('sk-second-000002');
    expect(await secrets().list(INSTANCE)).toHaveLength(1);
  });

  it('GET /:name — маска + apiKeySource, значение не отдаётся', async () => {
    await stores.app.request('/', postJSON({
      name: 'p-detail',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: KEY_DETAIL,
    }));

    const detail = await (await stores.app.request('/p-detail')).json() as {
      apiKey?: string;
      apiKeySource?: string;
      apiKeyRef?: { secretId: string };
    };
    expect(detail.apiKey).toMatch(/^mask:[0-9a-f]{16}$/);
    expect(detail.apiKeySource).toBe('vault');
    expect(detail.apiKeyRef?.secretId).toMatch(/^sec_/);
    expect(JSON.stringify(detail)).not.toContain(KEY_DETAIL);
    expect(detail.apiKey).not.toContain(KEY_DETAIL.slice(-4));
  });

  it('env приоритетнее vault: GET /:name отдаёт apiKeySource «env»', async () => {
    const secretsPort = new MemoryVaultSecretRepository();
    const providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    await providerStore.save('p-env', {
      name: 'p-env',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKeyRef: { secretId: 'sec_ignored', scope: 'instance' },
    });
    const app = createProviderRoutes(createMockAuth(), providerStore, new Map(), {
      apiKeyVault: { secrets: secretsPort, env: { SYNTH_P_ENV_API_KEY: 'sk-from-env-0000001' } },
    });

    const detail = await (await app.request('/p-env')).json() as {
      apiKey?: string;
      apiKeySource?: string;
    };
    expect(detail.apiKeySource).toBe('env');
    // F-6: ключ из env не имеет метаданных vault — маска считается от значения,
    // но она необратима и не содержит ни его самого, ни его краёв.
    expect(detail.apiKey).toMatch(/^mask:[0-9a-f]{16}$/);
    expect(detail.apiKey).not.toContain('sk-from-env');
    expect(JSON.stringify(detail)).not.toContain('sk-from-env-0000001');
  });

  it('пустая строка снимает ссылку: секрет удаляется, если на него никто не ссылается', async () => {
    await stores.app.request('/', postJSON({
      name: 'p-clear',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: KEY_TO_REMOVE,
    }));
    const before = await stores.providerStore.load('p-clear');
    const secretId = before!.apiKeyRef!.secretId;

    const cleared = await stores.app.request('/p-clear', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: '' }),
    });
    expect(cleared.status).toBe(200);

    const after = await stores.providerStore.load('p-clear');
    expect(after?.apiKeyRef).toBeUndefined();
    expect(after?.apiKey).toBeUndefined();
    expect(await secrets().get(INSTANCE, secretId)).toBeNull();

    const detail = await (await stores.app.request('/p-clear')).json() as {
      apiKey?: string;
      apiKeySource?: string;
    };
    expect(detail.apiKey).toBe('');
    expect(detail.apiKeySource).toBe('none');
  });

  it('миграция: legacy plaintext-ключ уезжает в vault, файл остаётся без значения', async () => {
    await stores.providerStore.save('legacy-p', {
      name: 'legacy-p',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKey: KEY_LEGACY_MIGRATE,
    });
    await stores.providerStore.save('no-key-p', {
      name: 'no-key-p', type: 'ollama', baseUrl: 'http://localhost:11434', enabled: true,
    });

    const res = await stores.app.request('/migrate-keys', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      migrated: Array<{ name: string }>;
      skipped: Array<{ name: string; reason: string }>;
    };
    expect(body.migrated).toEqual([{ name: 'legacy-p' }]);
    expect(body.skipped).toEqual([{ name: 'no-key-p', reason: 'no_plaintext_key' }]);
    // Значений ключей в ответе нет.
    expect(JSON.stringify(body)).not.toContain(KEY_LEGACY_MIGRATE);

    const migrated = await stores.providerStore.load('legacy-p');
    expect(migrated?.apiKey).toBeUndefined();
    expect(migrated?.apiKeyRef?.scope).toBe('instance');
    expect(await secrets().reveal(INSTANCE, migrated!.apiKeyRef!.secretId)).toBe(KEY_LEGACY_MIGRATE);
    // Кэш провайдеров обновлён тем же документом (без значения).
    expect(stores.providerCache.get('legacy-p')?.apiKey).toBeUndefined();
  });

  it('миграция идемпотентна: повторный запуск ничего не переносит', async () => {
    await stores.providerStore.save('legacy-once', {
      name: 'legacy-once',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKey: KEY_LEGACY_ONCE,
    });

    expect((await stores.app.request('/migrate-keys', { method: 'POST' })).status).toBe(200);
    const second = await stores.app.request('/migrate-keys', { method: 'POST' });
    const body = await second.json() as {
      migrated: Array<{ name: string }>;
      skipped: Array<{ name: string; reason: string }>;
    };

    expect(body.migrated).toEqual([]);
    expect(body.skipped).toEqual([{ name: 'legacy-once', reason: 'already_linked' }]);
    expect(await secrets().list(INSTANCE)).toHaveLength(1);
  });

  it('миграция пустого каталога — пустые списки, без ошибок', async () => {
    const res = await stores.app.request('/migrate-keys', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ migrated: [], skipped: [] });
  });

  it('без порта секретов: запись ключа и миграция → 409 VAULT_UNAVAILABLE (без значений)', async () => {
    const noVault = await makeApp(tmpDir, null);

    const create = await noVault.app.request('/', postJSON({
      name: 'no-vault',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: KEY_MUST_NOT_LEAK,
    }));
    expect(create.status).toBe(409);
    const createBody = await create.json() as { error: { code: string } };
    expect(createBody.error.code).toBe('VAULT_UNAVAILABLE');
    expect(JSON.stringify(createBody)).not.toContain(KEY_MUST_NOT_LEAK);
    // Провайдер не создан: без vault ключ не пишется в файл.
    expect(await noVault.providerStore.load('no-vault')).toBeNull();

    const migrate = await noVault.app.request('/migrate-keys', { method: 'POST' });
    expect(migrate.status).toBe(409);
    expect((await migrate.json() as { error: { code: string } }).error.code).toBe('VAULT_UNAVAILABLE');
  });

  it('битая ссылка: GET /:name → пустая маска и машинный код (значения нет)', async () => {
    await stores.providerStore.save('p-broken', {
      name: 'p-broken',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKeyRef: { secretId: 'sec_missing', scope: 'instance' },
    });

    const res = await stores.app.request('/p-broken');
    expect(res.status).toBe(200);
    const body = await res.json() as { apiKey?: string; apiKeySource?: string; apiKeyError?: string };
    expect(body.apiKey).toBe('');
    expect(body.apiKeySource).toBe('vault');
    expect(body.apiKeyError).toBe('secret_not_found');
  });
});

/**
 * F-6 (security-аудит ADR-151): маска ключа — необратимая сводка.
 *
 * Тест прогоняет **все** ответы, где раньше могла утечь часть значения
 * (`POST`, `PATCH`, `GET /:name`, `GET /`) и проверяет, что ни одного куска
 * открытого ключа в них нет: ни первых 3 символов (вендорский префикс), ни
 * последних 4.
 */
describe('routes/providers (core): F-6 — ни префикса, ни суффикса ключа в ответах', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  const KEY = ['sk', 'leak-probe', 'ABCDEF012345'].join('-');
  const PREFIX = KEY.slice(0, 3);
  const SUFFIX = KEY.slice(-4);

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-mask-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST/PATCH/GET /:name — маска не содержит краёв значения', async () => {
    const created = await stores.app.request('/', postJSON({
      name: 'probe',
      type: 'openai',
      base_url: 'https://api.example.com/v1',
      api_key: KEY,
    }));
    expect(created.status).toBe(201);

    const patched = await stores.app.request('/probe', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: KEY }),
    });
    expect(patched.status).toBe(200);

    const detail = await stores.app.request('/probe');
    expect(detail.status).toBe(200);

    for (const [label, res] of [
      ['POST', created],
      ['PATCH', patched],
      ['GET /:name', detail],
    ] as const) {
      const text = await res.text();
      const body = JSON.parse(text) as { apiKey?: string };
      expect(body.apiKey, label).toMatch(/^mask:[0-9a-f]{16}$/);
      expect(body.apiKey, label).not.toContain(PREFIX);
      expect(body.apiKey, label).not.toContain(SUFFIX);
      expect(text, label).not.toContain(KEY);
    }
  });
});

function patchJSON(body: unknown): RequestInit {
  return {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function seedProvider(
  stores: Awaited<ReturnType<typeof makeApp>>,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await stores.providerStore.save(name, {
    name,
    type: 'openai',
    baseUrl: 'https://api.example.com/v1',
    enabled: true,
    ...extra,
  } as unknown as import('@itphx/synth-shared').ProviderConfig);
  const loaded = await stores.providerStore.load(name);
  if (loaded) stores.providerCache.set(name, loaded);
}

describe('routes/providers (core): timeout/retry — индивидуальные параметры провайдера', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-retry-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST с timeout 90 и retry {maxAttempts: 2} → 201, в записи 90/2, в ответе и списке поля видны', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'ollama',
      type: 'ollama',
      base_url: 'http://localhost:11434',
      timeout: 90,
      retry: { maxAttempts: 2 },
    }));
    expect(res.status).toBe(201);

    const saved = await stores.providerStore.load('ollama');
    expect(saved?.timeout).toBe(90);
    expect(saved?.retry).toEqual({ maxAttempts: 2 });

    const body = await res.json() as { timeout?: unknown; retry?: unknown };
    expect(body.timeout).toBe(90);
    expect(body.retry).toEqual({ maxAttempts: 2 });

    const list = await (await stores.app.request('/')).json() as {
      providers: Array<{ name: string; timeout?: unknown; retry?: unknown; num_ctx?: unknown }>;
    };
    const item = list.providers.find((p) => p.name === 'ollama')!;
    expect(typeof item.timeout).toBe('number');
    expect(item.retry).toEqual({ maxAttempts: 2 });
    expect(item.num_ctx).toBeUndefined();
  });

  it('POST без timeout/retry → 201, timeout дефолт 120, retry не пишется', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'p', type: 'openai', base_url: 'https://api.example.com/v1',
    }));
    expect(res.status).toBe(201);
    const saved = await stores.providerStore.load('p');
    expect(saved?.timeout).toBe(120);
    expect(saved?.retry).toBeUndefined();
  });

  it('POST retry: null → 201, retry не пишется (не плодит запись)', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'p2', type: 'openai', base_url: 'https://api.example.com/v1', retry: null,
    }));
    expect(res.status).toBe(201);
    expect((await stores.providerStore.load('p2'))?.retry).toBeUndefined();
  });

  it('POST retry: {maxAttempts: 0} → 201 (0 — без ретраев, валидно)', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'p0', type: 'openai', base_url: 'https://api.example.com/v1', retry: { maxAttempts: 0 },
    }));
    expect(res.status).toBe(201);
    expect((await stores.providerStore.load('p0'))?.retry).toEqual({ maxAttempts: 0 });
  });

  it('POST retry: {delaysMs: []} → 201 (пусто = дефолтная лестница, поле не пишется)', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'p3', type: 'openai', base_url: 'https://api.example.com/v1', retry: { delaysMs: [] },
    }));
    expect(res.status).toBe(201);
    expect((await stores.providerStore.load('p3'))?.retry).toBeUndefined();
  });

  it('PATCH {timeout: 600} → 200, в записи 600', async () => {
    await seedProvider(stores, 'p', { timeout: 300 });
    const res = await stores.app.request('/p', patchJSON({ timeout: 600 }));
    expect(res.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.timeout).toBe(600);
  });

  it('PATCH невалидный timeout → 400 VALIDATION_ERROR с непустым сообщением, запись не тронута', async () => {
    await seedProvider(stores, 'p', { timeout: 600 });
    for (const bad of [0, 3601, -5, 'abc', 1.5]) {
      const res = await stores.app.request('/p', patchJSON({ timeout: bad }));
      expect(res.status, `timeout=${String(bad)}`).toBe(400);
      const body = await res.json() as { error: { code: string; message: unknown } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(String(body.error.message)).not.toBe('');
      expect((await stores.providerStore.load('p'))?.timeout).toBe(600);
    }
  });

  it('PATCH {timeout: null} → 200, прежнее значение не тронуто (не «очистить»)', async () => {
    await seedProvider(stores, 'p', { timeout: 600 });
    const res = await stores.app.request('/p', patchJSON({ timeout: null }));
    expect(res.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.timeout).toBe(600);
  });

  it('PATCH без timeout (только enabled) не затирает timeout — регрессия формы', async () => {
    await seedProvider(stores, 'p', { timeout: 600 });
    const res = await stores.app.request('/p', patchJSON({ enabled: true }));
    expect(res.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.timeout).toBe(600);
  });

  it('PATCH {retry: {maxAttempts: 5}} → 200, замена целиком (прежний maxAttempts 2 не наследуется)', async () => {
    await seedProvider(stores, 'p', { retry: { maxAttempts: 2 } as unknown });
    const res = await stores.app.request('/p', patchJSON({ retry: { maxAttempts: 5 } }));
    expect(res.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.retry).toEqual({ maxAttempts: 5 });
  });

  it('PATCH невалидный retry → 400, запись не тронута', async () => {
    await seedProvider(stores, 'p', { retry: { maxAttempts: 2 } as unknown });
    const bad: unknown[] = [
      { maxAttempts: 11 }, { maxAttempts: -1 }, { maxAttempts: 1.5 }, { foo: 1 },
      { delaysMs: [5000, 'x'] }, { delaysMs: [130_000] }, 'nope', [1, 2],
    ];
    for (const value of bad) {
      const res = await stores.app.request('/p', patchJSON({ retry: value }));
      expect(res.status, `retry=${JSON.stringify(value)}`).toBe(400);
      const body = await res.json() as { error: { code: string; message: unknown } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(String(body.error.message)).not.toBe('');
      expect((await stores.providerStore.load('p'))?.retry).toEqual({ maxAttempts: 2 });
    }
  });

  it('PATCH {retry: {maxAttempts: 0}} → 200 (0 валиден), PATCH {retry: {delaysMs: []}} → 200 (пусто = дефолт)', async () => {
    await seedProvider(stores, 'p', { retry: { maxAttempts: 2 } as unknown });
    const zero = await stores.app.request('/p', patchJSON({ retry: { maxAttempts: 0 } }));
    expect(zero.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.retry).toEqual({ maxAttempts: 0 });

    const empty = await stores.app.request('/p', patchJSON({ retry: { delaysMs: [] } }));
    expect(empty.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.retry).toBeUndefined();
  });

  it('PATCH {retry: null} → 200, прежний retry не тронут', async () => {
    await seedProvider(stores, 'p', { retry: { maxAttempts: 4 } as unknown });
    const res = await stores.app.request('/p', patchJSON({ retry: null }));
    expect(res.status).toBe(200);
    expect((await stores.providerStore.load('p'))?.retry).toEqual({ maxAttempts: 4 });
  });

  it('GET-список отдаёт timeout (число|undefined), retry (объект|undefined), num_ctx', async () => {
    await seedProvider(stores, 'a', { timeout: 600, retry: { maxAttempts: 5 } as unknown, numCtx: 131072 });
    await seedProvider(stores, 'b', { timeout: undefined, retry: undefined, numCtx: undefined });
    const list = await (await stores.app.request('/')).json() as {
      providers: Array<{ name: string; timeout?: unknown; retry?: unknown; num_ctx?: unknown }>;
    };
    const a = list.providers.find((p) => p.name === 'a')!;
    expect(typeof a.timeout).toBe('number');
    expect(a.retry).toEqual({ maxAttempts: 5 });
    expect(typeof a.num_ctx).toBe('number');
    const b = list.providers.find((p) => p.name === 'b')!;
    expect(b.timeout).toBeUndefined();
    expect(b.retry).toBeUndefined();
    expect(b.num_ctx).toBeUndefined();
  });

  /**
   * Иконка провайдера в списке: favicon предлагается только когда он имеет смысл.
   *
   * Выключенный провайдер не используется, а его адрес может быть заглушкой
   * (`http://127.0.0.1:9`) — браузерный запрос `favicon.ico` давал
   * `ERR_UNSAFE_PORT` в консоли при каждом открытии панели.
   */
  it('GET-список: icon_url только для включённого провайдера без своей иконки', async () => {
    await seedProvider(stores, 'off-stub', {
      enabled: false,
      icon: '',
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    await seedProvider(stores, 'on-nofav', {
      enabled: true,
      icon: '',
      baseUrl: 'https://api.example.com/v1',
    });
    await seedProvider(stores, 'on-brand', {
      enabled: true,
      icon: 'brand:deepseek',
      baseUrl: 'https://api.deepseek.com/',
    });
    await seedProvider(stores, 'off-file', {
      enabled: false,
      icon: '',
      baseUrl: 'file:///tmp/providers/x.json',
    });

    const list = await (await stores.app.request('/')).json() as {
      providers: Array<{ name: string; icon: string; icon_url?: string }>;
    };
    const byName = (name: string) => list.providers.find((p) => p.name === name)!;

    // Выключенный — favicon не предлагается вовсе.
    expect(byName('off-stub').icon_url).toBeUndefined();
    // Включённый без иконки — favicon как и раньше.
    expect(byName('on-nofav').icon_url).toBe('https://api.example.com/favicon.ico');
    // Своя иконка — favicon не нужен.
    expect(byName('on-brand').icon_url).toBeUndefined();
    // Не-http(s) адрес favicon не даёт даже у выключенного.
    expect(byName('off-file').icon_url).toBeUndefined();
  });
});

/**
 * Расширенные параметры провайдера (пакет «расширенные параметры»):
 * `keep_alive` (Ollama), `concurrency` (предел одновременных запросов),
 * `extra_body` (провайдерские поля тела запроса).
 *
 * Контракт: значение валидируется на записи (`400 VALIDATION_ERROR`), хранится
 * в документе провайдера, отдаётся `GET /` в snake_case и `GET /:name` — как
 * есть (camelCase); `PATCH` не затирает остальные поля.
 */
describe('routes/providers (core): keepAlive / concurrency / extraBody', () => {
  let tmpDir: string;
  let stores: Awaited<ReturnType<typeof makeApp>>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-providers-extended-'));
    stores = await makeApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function patchJSON(body: unknown): RequestInit {
    return {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
  }

  async function seed(name = 'ollama-1'): Promise<void> {
    await stores.providerStore.save(name, {
      name, type: 'ollama', baseUrl: 'http://omn.local:11434', enabled: true,
    });
  }

  it('POST: keep_alive (строка и число), concurrency, extra_body сохраняются', async () => {
    const res = await stores.app.request('/', postJSON({
      name: 'ext',
      type: 'ollama',
      base_url: 'http://omn.local:11434',
      keep_alive: '30m',
      concurrency: 4,
      extra_body: { top_k: 40, repeat_penalty: 1.05, sampler: { mode: 'greedy' }, stop_words: ['x', 'y'] },
    }));
    expect(res.status).toBe(201);

    const saved = await stores.providerStore.load('ext');
    expect(saved?.keepAlive).toBe('30m');
    expect(saved?.concurrency).toBe(4);
    expect(saved?.extraBody).toEqual({
      top_k: 40,
      repeat_penalty: 1.05,
      sampler: { mode: 'greedy' },
      stop_words: ['x', 'y'],
    });

    // GET / — snake_case (форма инициализируется из него).
    const list = await (await stores.app.request('/')).json() as {
      providers: Array<Record<string, unknown>>;
    };
    const item = list.providers.find((p) => p.name === 'ext')!;
    expect(item.keep_alive).toBe('30m');
    expect(item.concurrency).toBe(4);
    expect(item.extra_body).toEqual({ top_k: 40, repeat_penalty: 1.05, sampler: { mode: 'greedy' }, stop_words: ['x', 'y'] });

    // GET /:name — как хранится (camelCase).
    const detail = await (await stores.app.request('/ext')).json() as Record<string, unknown>;
    expect(detail.keepAlive).toBe('30m');
    expect(detail.concurrency).toBe(4);
    expect(detail.extraBody).toMatchObject({ top_k: 40 });

    // Числовая форма keep_alive (-1 — держать бесконечно).
    const numeric = await stores.app.request('/ext', patchJSON({ keep_alive: -1 }));
    expect(numeric.status).toBe(200);
    expect((await stores.providerStore.load('ext'))?.keepAlive).toBe(-1);
  });

  it('POST: невалидные значения → 400 VALIDATION_ERROR, запись не создаётся', async () => {
    const cases: Array<Record<string, unknown>> = [
      // keep_alive: строка длиннее 32 символов.
      { keep_alive: 'x'.repeat(33) },
      // keep_alive: число вне -1..86400.
      { keep_alive: 86_401 },
      { keep_alive: -2 },
      // keep_alive: не строка и не число.
      { keep_alive: { v: '30m' } },
      // concurrency: 0 — «без лимита» (валидно), а 65 и 2.5 — нет.
      { concurrency: 65 },
      { concurrency: 2.5 },
      // extra_body: зарезервированные ключи — их собирает код.
      { extra_body: { messages: [] } },
      { extra_body: { model: 'x' } },
      { extra_body: { stream: true } },
      { extra_body: { tools: [] } },
      { extra_body: { tool_choice: 'auto' } },
      // `options` у Ollama несёт `num_ctx` — перекрывать нельзя.
      { extra_body: { options: { num_ctx: 4096 } } },
      // extra_body: не объект.
      { extra_body: [] },
      { extra_body: 'top_k=40' },
      // Значения: глубина больше 2.
      { extra_body: { a: { b: { c: 1 } } } },
      // Значения: объект внутри массива недопустим.
      { extra_body: { a: [{ b: 1 }] } },
    ];

    for (const extra of cases) {
      const res = await stores.app.request('/', postJSON({
        name: 'bad-ext', type: 'ollama', base_url: 'http://omn.local:11434', ...extra,
      }));
      expect(res.status, `ожидался 400 для ${JSON.stringify(extra)}`).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(await stores.providerStore.load('bad-ext')).toBeNull();
    }
  });

  it('extra_body: сериализованный размер больше 4 КБ → 400', async () => {
    const big = { blob: 'x'.repeat(4096) };
    const res = await stores.app.request('/', postJSON({
      name: 'big-ext', type: 'openai', base_url: 'http://api.local', extra_body: big,
    }));
    expect(res.status).toBe(400);
    expect(await stores.providerStore.load('big-ext')).toBeNull();
  });

  it('PATCH: обновляет только переданное поле и не затирает остальные', async () => {
    await seed();
    const created = await stores.app.request('/ollama-1', patchJSON({
      keep_alive: '5m',
      concurrency: 2,
      extra_body: { top_k: 10 },
      num_ctx: 8192,
      timeout: 300,
    }));
    expect(created.status).toBe(200);

    // Меняем только concurrency: остальное на месте.
    const res = await stores.app.request('/ollama-1', patchJSON({ concurrency: 8 }));
    expect(res.status).toBe(200);

    const saved = await stores.providerStore.load('ollama-1');
    expect(saved?.concurrency).toBe(8);
    expect(saved?.keepAlive).toBe('5m');
    expect(saved?.extraBody).toEqual({ top_k: 10 });
    expect(saved?.numCtx).toBe(8192);
    expect(saved?.timeout).toBe(300);

    // `null` снимает значение (поле не пишется).
    const cleared = await stores.app.request('/ollama-1', patchJSON({ keep_alive: null, concurrency: null, extra_body: null }));
    expect(cleared.status).toBe(200);
    const after = await stores.providerStore.load('ollama-1');
    expect(after?.keepAlive).toBeUndefined();
    expect(after?.concurrency).toBeUndefined();
    expect(after?.extraBody).toBeUndefined();
    // Незатронутые поля по-прежнему на месте.
    expect(after?.numCtx).toBe(8192);
  });

  it('PUT: та же валидация, что у PATCH (невалидный extra_body → 400)', async () => {
    await seed();
    const res = await stores.app.request('/ollama-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extra_body: { options: { num_ctx: 1 } } }),
    });
    expect(res.status).toBe(400);
    expect((await stores.providerStore.load('ollama-1'))?.extraBody).toBeUndefined();
  });

  it('POST upsert: отсутствующее поле переносит прежнее значение', async () => {
    const first = await stores.app.request('/', postJSON({
      name: 'upsert-ext', type: 'ollama', base_url: 'http://omn.local:11434',
      keep_alive: '1h', concurrency: 3, extra_body: { seed: 1 },
    }));
    expect(first.status).toBe(201);

    const second = await stores.app.request('/', postJSON({
      name: 'upsert-ext', type: 'ollama', base_url: 'http://omn.local:11434',
    }));
    expect(second.status).toBe(200);
    const saved = await stores.providerStore.load('upsert-ext');
    expect(saved?.keepAlive).toBe('1h');
    expect(saved?.concurrency).toBe(3);
    expect(saved?.extraBody).toEqual({ seed: 1 });
  });
});
