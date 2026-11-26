/**
 * PROP-145 (шаг 3b): единый резолвер API-ключа LLM-провайдера.
 *
 * Проверяется главное свойство шага: у ключа **один** путь чтения и
 * детерминированный приоритет (`env` > `vault` > `legacy` > `none`), ошибки
 * разрешения — машинные коды без значений, а само значение не попадает ни в
 * лог, ни в текст ошибки.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  ProviderApiKeyCache,
  ProviderApiKeyError,
  maskProviderApiKey,
  providerApiKeyEnvNames,
  providerApiKeyErrorCode,
  resetProviderApiKeyLegacyWarnings,
  resolveProviderApiKey,
} from './provider-api-key.js';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';

/** Значение ключа в vault (никогда не должно появиться в логе/ошибке). */
const VAULT_KEY = 'sk-vault-0123456789';
/** Legacy plaintext-ключ в документе провайдера. */
const LEGACY_KEY = 'sk-legacy-9876543210';
/** Значение из окружения. */
const ENV_KEY = 'sk-env-abcdefghijkl';


/** Порт секретов в памяти (эффективный ключ шифрования — внутри процесса). */
function secretsPort(): MemoryVaultSecretRepository {
  return new MemoryVaultSecretRepository();
}

/** Собирает все сообщения, попавшие в лог через тестовый шов. */
function logSpy(): { log: (group: string, message: string) => void; messages: string[] } {
  const messages: string[] = [];
  return { log: (_group, message) => { messages.push(message); }, messages };
}

describe('resolveProviderApiKey — приоритет источников (PROP-145 шаг 3b)', () => {
  beforeEach(() => {
    resetProviderApiKeyLegacyWarnings();
  });

  it('env приоритетнее vault и legacy (значение из env)', async () => {
    const secrets = secretsPort();
    const meta = await secrets.create({
      name: 'openai-api-key', scope: 'instance', kind: 'token', value: VAULT_KEY, createdBy: 'local',
    });

    const resolved = await resolveProviderApiKey(
      { name: 'openai', apiKey: LEGACY_KEY, apiKeyRef: { secretId: meta.id, scope: 'instance' } },
      { secrets, env: { SYNTH_OPENAI_API_KEY: ENV_KEY } },
    );

    expect(resolved.source).toBe('env');
    expect(resolved.value).toBe(ENV_KEY);
  });

  it('алиас прежнего env-синка (SYNTH_PROVIDER_<NAME>_API_KEY) тоже читается', async () => {
    const resolved = await resolveProviderApiKey(
      { name: 'my-local' },
      { env: { SYNTH_PROVIDER_MY_LOCAL_API_KEY: ENV_KEY } },
    );

    expect(resolved.source).toBe('env');
    expect(resolved.value).toBe(ENV_KEY);
    // Имя провайдера нормализуется: `-` → `_`, верхний регистр.
    expect(providerApiKeyEnvNames('my-local')).toEqual([
      'SYNTH_MY_LOCAL_API_KEY',
      'SYNTH_PROVIDER_MY_LOCAL_API_KEY',
    ]);
  });

  it('пустой env — «не задан»: работает следующий источник (vault)', async () => {
    const secrets = secretsPort();
    const meta = await secrets.create({
      name: 'openai-api-key', scope: 'instance', kind: 'token', value: VAULT_KEY, createdBy: 'local',
    });

    const resolved = await resolveProviderApiKey(
      { name: 'openai', apiKeyRef: { secretId: meta.id, scope: 'instance' } },
      // Пустая строка и пробелы — отсутствие значения, а не «пустой ключ».
      { secrets, env: { SYNTH_OPENAI_API_KEY: '   ' } },
    );

    expect(resolved.source).toBe('vault');
    expect(resolved.value).toBe(VAULT_KEY);
  });

  it('vault приоритетнее legacy и apiKey в конфиг не подмешивается', async () => {
    const secrets = secretsPort();
    const meta = await secrets.create({
      name: 'openai-api-key', scope: 'instance', kind: 'token', value: VAULT_KEY, createdBy: 'local',
    });

    const resolved = await resolveProviderApiKey(
      { name: 'openai', apiKey: LEGACY_KEY, apiKeyRef: { secretId: meta.id, scope: 'instance' } },
      { secrets, env: {} },
    );

    expect(resolved.source).toBe('vault');
    expect(resolved.value).toBe(VAULT_KEY);
  });

  it('legacy без ссылки читается (обратная совместимость) — warn один раз на провайдера', async () => {
    const spy = logSpy();
    const provider = { name: 'legacy-provider', apiKey: LEGACY_KEY };

    const first = await resolveProviderApiKey(provider, { env: {}, log: spy.log });
    const second = await resolveProviderApiKey(provider, { env: {}, log: spy.log });

    expect(first.source).toBe('legacy');
    expect(first.value).toBe(LEGACY_KEY);
    expect(second.value).toBe(LEGACY_KEY);
    // Предупреждение — ровно одно (резолв идёт на каждом ходе).
    expect(spy.messages).toHaveLength(1);
    expect(spy.messages[0]).toContain('legacy-provider');
    expect(spy.messages[0]).toContain('migrate-keys');
    // Значение ключа в лог не попадает.
    expect(spy.messages[0]).not.toContain(LEGACY_KEY);
  });

  it('ключа нет нигде — none и пустое значение (локальные провайдеры)', async () => {
    const resolved = await resolveProviderApiKey({ name: 'ollama' }, { env: {} });

    expect(resolved.source).toBe('none');
    expect(resolved.value).toBe('');
  });
});

describe('resolveProviderApiKey — ошибки разрешения (машинные коды)', () => {
  beforeEach(() => {
    resetProviderApiKeyLegacyWarnings();
  });

  it('ссылка без порта секретов → secrets_unavailable', async () => {
    const err = await resolveProviderApiKey(
      { name: 'openai', apiKeyRef: { secretId: 'sec_missing', scope: 'instance' } },
      { env: {} },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderApiKeyError);
    expect((err as ProviderApiKeyError).code).toBe('secrets_unavailable');
    expect(providerApiKeyErrorCode(err)).toBe('secrets_unavailable');
  });

  it('секрет чужого скоупа (project) → secret_scope_mismatch, значение не раскрывается', async () => {
    const secrets = secretsPort();
    const meta = await secrets.create({
      name: 'proj-key', scope: 'project', projectId: 'prj_1', kind: 'token',
      value: VAULT_KEY, createdBy: 'local',
    });

    const err = await resolveProviderApiKey(
      { name: 'openai', apiKeyRef: { secretId: meta.id, scope: 'project' } },
      { secrets, env: {} },
    ).catch((e: unknown) => e);

    expect((err as ProviderApiKeyError).code).toBe('secret_scope_mismatch');
    expect((err as Error).message).not.toContain(VAULT_KEY);
  });

  it('секрет другого вида (не token) → secret_kind_unsupported', async () => {
    const secrets = secretsPort();
    const meta = await secrets.create({
      name: 'pem-key', scope: 'instance', kind: 'pem', value: 'PEM-MATERIAL', createdBy: 'local',
    });

    const err = await resolveProviderApiKey(
      { name: 'openai', apiKeyRef: { secretId: meta.id, scope: 'instance' } },
      { secrets, env: {} },
    ).catch((e: unknown) => e);

    expect((err as ProviderApiKeyError).code).toBe('secret_kind_unsupported');
  });

  it('битая ссылка (секрета нет) → secret_not_found', async () => {
    const err = await resolveProviderApiKey(
      { name: 'openai', apiKeyRef: { secretId: 'sec_deleted', scope: 'instance' } },
      { secrets: secretsPort(), env: {} },
    ).catch((e: unknown) => e);

    expect((err as ProviderApiKeyError).code).toBe('secret_not_found');
    expect(providerApiKeyErrorCode(err)).toBe('secret_not_found');
  });

  it('пустой материал секрета → secret_empty (а не пустая строка в API)', async () => {
    const secrets = secretsPort();
    // Материал из пробелов проходит проверку «не пустой» порта, но ключом быть
    // не может — резолвер обязан сказать это кодом, а не вернуть «  » в транспорт.
    const meta = await secrets.create({
      name: 'empty-key', scope: 'instance', kind: 'token', value: '   ', createdBy: 'local',
    });

    const err = await resolveProviderApiKey(
      { name: 'openai', apiKeyRef: { secretId: meta.id, scope: 'instance' } },
      { secrets, env: {} },
    ).catch((e: unknown) => e);

    expect((err as ProviderApiKeyError).code).toBe('secret_empty');
    expect(providerApiKeyErrorCode(err)).toBe('secret_empty');
  });
});

describe('maskProviderApiKey — наружу только необратимая сводка (F-6)', () => {
  it('маска — отпечаток `mask:<hex>` без префикса/суффикса значения', () => {
    const value = 'sk-0123456789abcdef';
    const mask = maskProviderApiKey(value);
    expect(mask).toMatch(/^mask:[0-9a-f]{16}$/);
    // Никакой части открытого значения в маске нет.
    expect(mask).not.toContain('sk-');
    expect(mask).not.toContain(value.slice(0, 3));
    expect(mask).not.toContain(value.slice(-4));
  });

  it('длина маски не зависит от длины ключа (форма ответа не выдаёт длину)', () => {
    const short = maskProviderApiKey('abcd');
    const long = maskProviderApiKey('sk-0123456789abcdefghijklmnop');
    expect(short).toMatch(/^mask:[0-9a-f]{16}$/);
    expect(long).toMatch(/^mask:[0-9a-f]{16}$/);
    expect(short).toHaveLength(long.length);
    // Прежняя маска (`a...d`) раскрывала крайние символы — формат сменился.
    expect(short.startsWith('mask:')).toBe(true);
    expect(short).not.toContain('...');
  });

  it('стабильна для одного значения и различает разные ключи (видна ротация)', () => {
    const first = maskProviderApiKey('sk-first-key-0001');
    expect(maskProviderApiKey('sk-first-key-0001')).toBe(first);
    expect(maskProviderApiKey('sk-second-key-0002')).not.toBe(first);
  });

  it('пусто/undefined → пустая строка', () => {
    expect(maskProviderApiKey('')).toBe('');
    expect(maskProviderApiKey(undefined)).toBe('');
    expect(maskProviderApiKey('   ')).toBe('');
  });
});

describe('ProviderApiKeyCache — синхронный путь движка', () => {
  beforeEach(() => {
    resetProviderApiKeyLegacyWarnings();
  });

  function cacheFor(
    providers: Record<string, { name: string; apiKey?: string; apiKeyRef?: { secretId: string; scope: string } }>,
    secrets: MemoryVaultSecretRepository,
    env: NodeJS.ProcessEnv = {},
  ): ProviderApiKeyCache {
    return new ProviderApiKeyCache({
      load: (name) => providers[name] ?? null,
      names: () => Object.keys(providers),
      secrets,
      env,
    });
  }

  it('refreshAll подставляет разрешённый ключ, apply не меняет вид конфига', async () => {
    const secrets = secretsPort();
    const meta = await secrets.create({
      name: 'openai-api-key', scope: 'instance', kind: 'token', value: VAULT_KEY, createdBy: 'local',
    });
    const cache = cacheFor(
      { openai: { name: 'openai', apiKeyRef: { secretId: meta.id, scope: 'instance' } } },
      secrets,
    );

    await cache.refreshAll();
    const applied = cache.apply({ name: 'openai', type: 'openai' });

    expect(applied.apiKey).toBe(VAULT_KEY);
    expect(cache.sourceOf('openai')).toBe('vault');
  });

  it('неразрешимая ссылка: refresh не падает, apply бросает ошибку с кодом', async () => {
    const cache = cacheFor(
      { openai: { name: 'openai', apiKeyRef: { secretId: 'sec_gone', scope: 'instance' } } },
      secretsPort(),
    );

    // Старт не должен падать из-за одного битого провайдера.
    await expect(cache.refreshAll()).resolves.toBeUndefined();
    expect(cache.sourceOf('openai')).toBe('error');
    expect(() => cache.apply({ name: 'openai' })).toThrow(ProviderApiKeyError);
  });

  it('«ключа нет» — apply не выдумывает пустой ключ', async () => {
    const cache = cacheFor({ ollama: { name: 'ollama' } }, secretsPort());
    await cache.refreshAll();

    expect(cache.apply({ name: 'ollama', type: 'ollama' }).apiKey).toBeUndefined();
    expect(cache.sourceOf('ollama')).toBe('none');
  });

  it('refreshNames забывает удалённого провайдера и перечитывает изменённого', async () => {
    const env: NodeJS.ProcessEnv = {};
    const providers: Record<string, { name: string }> = { openai: { name: 'openai' } };
    const cache = cacheFor(providers, secretsPort(), env);

    await cache.refreshAll();
    expect(cache.sourceOf('openai')).toBe('none');

    env.SYNTH_OPENAI_API_KEY = ENV_KEY;
    await cache.refreshNames(['openai', 'removed']);

    expect(cache.apply({ name: 'openai' }).apiKey).toBe(ENV_KEY);
    expect(cache.sourceOf('removed')).toBe('none');

    delete providers.openai;
    await cache.refreshNames(['openai']);
    expect(cache.sourceOf('openai')).toBe('none');
  });
});

describe('значение ключа не попадает в лог (PROP-145 «Значения не логируются»)', () => {
  beforeEach(() => {
    resetProviderApiKeyLegacyWarnings();
  });

  it('warn о legacy и ошибка vault содержат только имя провайдера/код', async () => {
    const spy = logSpy();
    const secrets = secretsPort();

    await resolveProviderApiKey(
      { name: 'p-legacy', apiKey: LEGACY_KEY },
      { env: {}, log: spy.log },
    );
    const err = await resolveProviderApiKey(
      { name: 'p-vault', apiKeyRef: { secretId: 'sec_gone', scope: 'instance' } },
      { secrets, env: {}, log: spy.log },
    ).catch((e: unknown) => e);

    const logged = spy.messages.join('\n');
    expect(logged).not.toContain(LEGACY_KEY);
    expect(logged).not.toContain(VAULT_KEY);
    expect((err as Error).message).not.toContain(VAULT_KEY);
  });
});
