/**
 * PROP-145 (шаг 3b): движковый путь ключа провайдера.
 *
 * Движок получает провайдера **синхронно** (`providerLoader` →
 * `toCoreProviderConfig` → `ProviderFactory.create`), поэтому ключ разрешается
 * заранее (`ProviderApiKeyCache.refreshAll`, env > vault > legacy) и лишь
 * подставляется в конфиг. Проверяется главное: до HTTP-вызова доезжает именно
 * ключ из vault, а неразрешимая ссылка отказывает машинным кодом — не пустой
 * строкой (иначе пользователь увидел бы 401 вендора вместо причины).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ProviderConfig } from '@itphx/synth-shared';
import {
  ProviderApiKeyCache,
  ProviderApiKeyError,
  resetProviderApiKeyLegacyWarnings,
} from '../../security/provider-api-key.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { ProviderFactory } from '../../providers/index.js';
import type { LLMMessage } from '../../providers/base.js';
import { toCoreProviderConfig } from './utils.js';

/** Ключ провайдера, лежащий в vault (в файле его нет). */
const VAULT_KEY = 'sk-engine-vault-0123456789';


/** Тестовое провайдер-сообщение (поля, нужные транспорту). */
function userMessage(): LLMMessage {
  return {
    id: 'm1',
    role: 'user',
    content: 'hi',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: 'b1',
  };
}

/** Успешный ответ openai-совместимого провайдера. */
function okResponse(): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: {} }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * `providerLoader` точки сборки (`createStandaloneDeps`/backend `deps`):
 * отключённый провайдер не отдаётся, ключ — из кэша (fail-closed при ошибке).
 */
function makeLoader(
  providers: Map<string, ProviderConfig>,
  cache: ProviderApiKeyCache,
): (name: string) => ProviderConfig | null {
  return (name) => {
    const provider = providers.get(name);
    if (!provider || provider.enabled === false) return null;
    return cache.apply(provider);
  };
}

describe('движок: ключ провайдера из vault (PROP-145 шаг 3b)', () => {
  beforeEach(() => {
    resetProviderApiKeyLegacyWarnings();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('провайдер с apiKeyRef уходит в API с ключом из vault', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const meta = await secrets.create({
      name: 'openai-api-key', scope: 'instance', kind: 'token', value: VAULT_KEY, createdBy: 'local',
    });

    // В документе провайдера — только ссылка (значения нет).
    const providers = new Map<string, ProviderConfig>([['openai', {
      name: 'openai',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKeyRef: { secretId: meta.id, scope: 'instance' },
    }]]);
    const cache = new ProviderApiKeyCache({
      load: (name) => providers.get(name) ?? null,
      names: () => [...providers.keys()],
      secrets,
      env: {},
    });
    await cache.refreshAll();

    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const loaded = makeLoader(providers, cache)('openai');
    expect(loaded?.apiKey).toBe(VAULT_KEY);

    const provider = ProviderFactory.create(
      loaded!.name,
      toCoreProviderConfig(loaded!, 'gpt-4o'),
    );
    await provider.chat([userMessage()], 'sys');

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${VAULT_KEY}`);
    // Секрет не попадает в URL/тело запроса.
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(VAULT_KEY);
    expect(String(init.body)).not.toContain(VAULT_KEY);
  });

  it('env-ключ приоритетнее vault (движок видит значение из env)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const meta = await secrets.create({
      name: 'openai-api-key', scope: 'instance', kind: 'token', value: VAULT_KEY, createdBy: 'local',
    });
    const providers = new Map<string, ProviderConfig>([['openai', {
      name: 'openai',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKeyRef: { secretId: meta.id, scope: 'instance' },
    }]]);
    const cache = new ProviderApiKeyCache({
      load: (name) => providers.get(name) ?? null,
      names: () => [...providers.keys()],
      secrets,
      env: { SYNTH_OPENAI_API_KEY: 'sk-from-env-engine-01' },
    });
    await cache.refreshAll();

    expect(makeLoader(providers, cache)('openai')?.apiKey).toBe('sk-from-env-engine-01');
    expect(cache.sourceOf('openai')).toBe('env');
  });

  it('секрет пропал: загрузчик бросает ProviderApiKeyError с кодом (не пустой ключ)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const providers = new Map<string, ProviderConfig>([['openai', {
      name: 'openai',
      type: 'openai',
      baseUrl: 'https://api.example.com/v1',
      enabled: true,
      apiKeyRef: { secretId: 'sec_deleted', scope: 'instance' },
    }]]);
    const cache = new ProviderApiKeyCache({
      load: (name) => providers.get(name) ?? null,
      names: () => [...providers.keys()],
      secrets,
      env: {},
    });
    // Старт не падает из-за одного битого провайдера.
    await expect(cache.refreshAll()).resolves.toBeUndefined();

    const loader = makeLoader(providers, cache);
    expect(() => loader('openai')).toThrow(ProviderApiKeyError);
    try {
      loader('openai');
    } catch (err) {
      expect((err as ProviderApiKeyError).code).toBe('secret_not_found');
      expect((err as Error).message).not.toContain(VAULT_KEY);
    }
  });

  it('отключённый провайдер не отдаётся (fail-closed), даже если ключ в vault', async () => {
    const providers = new Map<string, ProviderConfig>([['openai', {
      name: 'openai', type: 'openai', baseUrl: 'https://api.example.com/v1', enabled: false,
    }]]);
    const cache = new ProviderApiKeyCache({
      load: (name) => providers.get(name) ?? null,
      env: {},
    });
    await cache.refreshAll();

    expect(makeLoader(providers, cache)('openai')).toBeNull();
  });
});
