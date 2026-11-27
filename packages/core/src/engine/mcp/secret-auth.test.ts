/**
 * PROP-145 (шаг 2a): подстановка секрета vault в MCP-транспорт.
 *
 * Проверяется поверх `MemoryVaultSecretRepository` (герметично, без ФС и сети).
 *
 * Ключевые инварианты:
 * - `token` → заголовок из `kindSpec` (по умолчанию `Authorization: Bearer …`);
 * - `basic` → `Authorization: Basic base64(login:password)`;
 * - `hash`/`oauth2`/`dsn`/`pem`/`keypair` → `kind_unsupported` (шаг 2a их не
 *   подставляет), причём **до** расшифровки значения;
 * - скоуп fail-closed: instance-потребитель не получает проектный секрет
 *   (`scope_mismatch`), проектный — секрет чужого проекта;
 * - значение секрета не попадает ни в текст ошибки, ни в журнал аудита;
 * - `touch` отмечает использование (`lastUsedAt`), аудит пишет `action:'use'`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared';
import {
  McpSecretError,
  buildSecretHeaders,
  createVaultMcpSecretSource,
  type McpSecretHeadersRequest,
  type McpSecretValueRequest,
} from './secret-auth.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { MemorySecurityAuditRepository } from '../../storage/memory/security-audit.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';

/**
 * Порт с `kv`-записью, материал которой может быть невалидным.
 *
 * Нужен для проверки отказа `material_invalid`: слой хранения сегодня такую
 * запись создать не даёт, но подставить можно и старые/чужие данные —
 * источник обязан отказать, а не отдать часть переменных.
 */
function kvPort(material: string): VaultSecretRepository {
  const record = meta({ id: 'sec_kv', name: 'corp-env', kind: 'kv' });
  return {
    get: async () => record,
    reveal: async () => material,
    touch: async () => undefined,
    findByName: async () => record,
  } as unknown as VaultSecretRepository;
}

/** Фиктивное значение секрета: проверяем, что оно не утекает наружу. */
const TOKEN = 'test-token-123';
const BASIC = 'robot:s3cret-pass';

/** Скоуп-ссылка `instance`. */
const INSTANCE: VaultSecretScopeRef = { scope: 'instance', projectId: null };

/** Скоуп-ссылка проекта. */
const projectRef = (projectId = 'p1'): VaultSecretScopeRef => ({ scope: 'project', projectId });

/** Запрос заголовков: instance-потребитель (instance-запись реестра). */
function request(overrides: Partial<McpSecretHeadersRequest> = {}): McpSecretHeadersRequest {
  return {
    secretId: 'sec_1',
    ref: { scope: 'instance', projectId: null },
    consumer: { scope: 'instance', projectId: null },
    serverName: 'demo',
    ...overrides,
  };
}

/** Метаданные секрета для `buildSecretHeaders` (значение не участвует). */
function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
    name: 'gitverse-pat',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mask: 'mask:0000',
    hasRefresh: false,
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  };
}

/** Ошибка `McpSecretError` с ожидаемым кодом (и проверкой «без значения»). */
async function expectSecretError(
  promise: Promise<unknown>,
  code: string,
  secretValue?: string,
): Promise<McpSecretError> {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  );
  expect(error, 'ожидалась ошибка подстановки секрета').toBeInstanceOf(McpSecretError);
  const secretError = error as McpSecretError;
  expect(secretError.code).toBe(code);
  if (secretValue !== undefined) {
    expect(secretError.message).not.toContain(secretValue);
  }
  return secretError;
}

describe('buildSecretHeaders: чистая сборка заголовков (PROP-145)', () => {
  it('token с дефолтным kindSpec → Authorization: Bearer <значение>', () => {
    expect(buildSecretHeaders(meta(), TOKEN)).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it('token с kindSpec {header, prefix} → кастомный заголовок без префикса', () => {
    const headers = buildSecretHeaders(
      meta({ kindSpec: { header: 'X-Api-Key', prefix: '' } }),
      TOKEN,
    );
    expect(headers).toEqual({ 'X-Api-Key': TOKEN });
  });

  it('token с кастомным префиксом → префикс сохраняется как задан', () => {
    const headers = buildSecretHeaders(meta({ kindSpec: { header: 'X-Token', prefix: 'Token ' } }), TOKEN);
    expect(headers).toEqual({ 'X-Token': `Token ${TOKEN}` });
  });

  it('token: пустой header в kindSpec → дефолтный Authorization', () => {
    const headers = buildSecretHeaders(meta({ kindSpec: { header: '   ' } }), TOKEN);
    expect(headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it('basic → Authorization: Basic base64(login:password)', () => {
    const headers = buildSecretHeaders(meta({ kind: 'basic' }), BASIC);
    expect(headers).toEqual({
      Authorization: `Basic ${Buffer.from(BASIC, 'utf8').toString('base64')}`,
    });
    // Пароль в заголовке — в base64 (обратимо, это и есть суть Basic); в тексте
    // ошибок он не появляется никогда (проверяется ниже).
    expect(headers.Authorization).not.toContain('s3cret-pass');
  });

  it('basic с паролем, содержащим двоеточия, режется по первому разделителю', () => {
    const headers = buildSecretHeaders(meta({ kind: 'basic' }), 'user:pa:ss');
    expect(Buffer.from(headers.Authorization!.slice('Basic '.length), 'base64').toString('utf8')).toBe(
      'user:pa:ss',
    );
  });

  it('basic без разделителя → material_invalid (значение в текст не попадает)', async () => {
    const error = await expectSecretError(
      Promise.resolve().then(() => buildSecretHeaders(meta({ kind: 'basic' }), 'nodivider')),
      'material_invalid',
      'nodivider',
    );
    expect(error.message).toContain('login:password');
  });

  it('basic с пустым логином → material_invalid (пароль в текст не попадает)', async () => {
    await expectSecretError(
      Promise.resolve().then(() => buildSecretHeaders(meta({ kind: 'basic' }), ':s3cret-pass')),
      'material_invalid',
      's3cret-pass',
    );
  });

  it.each(['hash', 'oauth2', 'dsn', 'pem', 'keypair', 'text', 'kv'] as const)(
    'вид %s → kind_unsupported для заголовка',
    async (kind) => {
      const error = await expectSecretError(
        Promise.resolve().then(() => buildSecretHeaders(meta({ kind }), TOKEN)),
        'kind_unsupported',
        TOKEN,
      );
      expect(error.message).toContain(kind);
      expect(error.message).toContain('token и basic');
    },
  );
});

describe('createVaultMcpSecretSource: подстановка из порта секретов', () => {
  let secrets: MemoryVaultSecretRepository;
  let audit: MemorySecurityAuditRepository;

  beforeEach(() => {
    secrets = new MemoryVaultSecretRepository();
    audit = new MemorySecurityAuditRepository();
  });

  /** Создать instance-секрет и вернуть его id. */
  async function createInstanceSecret(
    kind: 'token' | 'basic' | 'hash' | 'oauth2' = 'token',
    value = TOKEN,
    kindSpec?: VaultSecretMeta['kindSpec'],
  ): Promise<string> {
    const created = await secrets.create({
      name: `instance-${kind}`,
      scope: 'instance',
      kind,
      value,
      createdBy: null,
      ...(kindSpec ? { kindSpec } : {}),
    });
    return created.id;
  }

  /** Создать проектный секрет проекта `p1`. */
  async function createProjectSecret(value = TOKEN, name = 'project-token'): Promise<string> {
    const created = await secrets.create({
      name,
      scope: 'project',
      projectId: 'p1',
      kind: 'token',
      value,
      createdBy: 'u1',
    });
    return created.id;
  }

  it('token → Authorization: Bearer <значение>', async () => {
    const secretId = await createInstanceSecret();
    const source = createVaultMcpSecretSource({ secrets });
    const headers = await source.resolveHeaders(request({ secretId }));
    expect(headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it('token с кастомным kindSpec → свой заголовок', async () => {
    const secretId = await createInstanceSecret('token', TOKEN, { header: 'X-Api-Key', prefix: '' });
    const source = createVaultMcpSecretSource({ secrets });
    const headers = await source.resolveHeaders(request({ secretId }));
    expect(headers).toEqual({ 'X-Api-Key': TOKEN });
  });

  it('basic → Authorization: Basic base64(login:password)', async () => {
    const secretId = await createInstanceSecret('basic', BASIC);
    const source = createVaultMcpSecretSource({ secrets });
    const headers = await source.resolveHeaders(request({ secretId }));
    expect(headers).toEqual({
      Authorization: `Basic ${Buffer.from(BASIC, 'utf8').toString('base64')}`,
    });
  });

  it.each(['hash', 'oauth2'] as const)('вид %s → kind_unsupported и без расшифровки', async (kind) => {
    const secretId = await createInstanceSecret(kind, TOKEN);
    const reveal = vi.spyOn(secrets, 'reveal');
    const source = createVaultMcpSecretSource({ secrets });
    await expectSecretError(source.resolveHeaders(request({ secretId })), 'kind_unsupported', TOKEN);
    // Вид отклоняется по метаданным — значение не расшифровывается вообще.
    expect(reveal).not.toHaveBeenCalled();
  });

  it('несуществующий секрет → not_found (в тексте только id)', async () => {
    const source = createVaultMcpSecretSource({ secrets });
    const error = await expectSecretError(
      source.resolveHeaders(request({ secretId: 'sec_missing' })),
      'not_found',
      TOKEN,
    );
    expect(error.message).toContain('sec_missing');
  });

  it('instance-потребитель + проектный секрет → scope_mismatch (без расшифровки)', async () => {
    const secretId = await createProjectSecret();
    const reveal = vi.spyOn(secrets, 'reveal');
    const source = createVaultMcpSecretSource({ secrets });
    const error = await expectSecretError(
      source.resolveHeaders(
        request({
          secretId,
          ref: projectRef('p1'),
          consumer: { scope: 'instance', projectId: null },
        }),
      ),
      'scope_mismatch',
      TOKEN,
    );
    expect(error.message).toContain('инстансная');
    expect(reveal).not.toHaveBeenCalled();
  });

  it('проектный потребитель + секрет чужого проекта → scope_mismatch', async () => {
    const secretId = await createProjectSecret();
    const source = createVaultMcpSecretSource({ secrets });
    const error = await expectSecretError(
      source.resolveHeaders(
        request({
          secretId,
          ref: projectRef('p1'),
          consumer: { scope: 'project', projectId: 'p2' },
        }),
      ),
      'scope_mismatch',
      TOKEN,
    );
    expect(error.message).toContain('другому проекту');
  });

  it('проектный потребитель своего проекта → заголовок подставлен', async () => {
    const secretId = await createProjectSecret();
    const source = createVaultMcpSecretSource({ secrets });
    const headers = await source.resolveHeaders(
      request({ secretId, ref: projectRef('p1'), consumer: { scope: 'project', projectId: 'p1' } }),
    );
    expect(headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it('touch обновляет lastUsedAt (best-effort отметка использования)', async () => {
    const secretId = await createInstanceSecret();
    const before = await secrets.get(INSTANCE, secretId);
    expect(before?.lastUsedAt).toBeUndefined();

    const source = createVaultMcpSecretSource({ secrets });
    await source.resolveHeaders(request({ secretId }));

    const after = await secrets.get(INSTANCE, secretId);
    expect(after?.lastUsedAt).toBeDefined();
  });

  it('сбой touch не ломает подстановку', async () => {
    const secretId = await createInstanceSecret();
    const broken = {
      get: (ref: VaultSecretScopeRef, id: string) => secrets.get(ref, id),
      reveal: (ref: VaultSecretScopeRef, id: string) => secrets.reveal(ref, id),
      touch: async () => {
        throw new Error('touch failed');
      },
    } as unknown as VaultSecretRepository;

    const source = createVaultMcpSecretSource({ secrets: broken });
    const headers = await source.resolveHeaders(request({ secretId }));
    expect(headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it('сбой чтения порта → unavailable (без значения секрета)', async () => {
    const broken = {
      get: async () => {
        throw new Error('storage down');
      },
    } as unknown as VaultSecretRepository;

    const source = createVaultMcpSecretSource({ secrets: broken });
    const error = await expectSecretError(source.resolveHeaders(request()), 'unavailable', TOKEN);
    expect(error.message).toContain('sec_1');
  });

  it('сбой расшифровки → unavailable (без значения секрета)', async () => {
    const broken = {
      get: async () => meta({ id: 'sec_1' }),
      reveal: async () => {
        throw new Error('decrypt_failed');
      },
    } as unknown as VaultSecretRepository;

    const source = createVaultMcpSecretSource({ secrets: broken });
    const error = await expectSecretError(source.resolveHeaders(request()), 'unavailable', TOKEN);
    expect(error.message).toContain('sec_1');
  });

  describe('журнал security-аудита (PROP-145: знает факт, не значение)', () => {
    it('успешная подстановка пишет action=use, scope=mcp, без значения', async () => {
      const secretId = await createInstanceSecret();
      const source = createVaultMcpSecretSource({ secrets, audit });
      await source.resolveHeaders(request({ secretId }));

      const entries = await audit.list({ scope: 'mcp' });
      expect(entries).toHaveLength(1);
      const [entry] = entries;
      expect(entry).toMatchObject({
        actor: 'system',
        scope: 'mcp',
        action: 'use',
        source: 'runtime',
        before: null,
      });
      expect(entry!.after).toMatchObject({
        op: 'use',
        secretId,
        serverName: 'demo',
        purpose: 'mcp',
        outcome: 'ok',
      });
      // Значение секрета в журнал не попадает ни в каком виде.
      expect(JSON.stringify(entry)).not.toContain(TOKEN);
    });

    it('отказ по виду пишется с outcome=error и кодом причины', async () => {
      const secretId = await createInstanceSecret('hash', TOKEN);
      const source = createVaultMcpSecretSource({ secrets, audit });
      await expectSecretError(source.resolveHeaders(request({ secretId })), 'kind_unsupported');

      const [entry] = await audit.list({ scope: 'mcp' });
      expect(entry!.after).toMatchObject({
        op: 'use',
        secretId,
        outcome: 'error',
        errorCode: 'kind_unsupported',
      });
      expect(JSON.stringify(entry)).not.toContain(TOKEN);
    });

    it('ненайденный секрет пишется с errorCode=not_found', async () => {
      const source = createVaultMcpSecretSource({ secrets, audit });
      await expectSecretError(source.resolveHeaders(request({ secretId: 'sec_missing' })), 'not_found');

      const [entry] = await audit.list({ scope: 'mcp' });
      expect(entry!.after).toMatchObject({ outcome: 'error', errorCode: 'not_found' });
    });

    it('скоуп-несовпадение пишется с errorCode=scope_mismatch', async () => {
      const secretId = await createProjectSecret();
      const source = createVaultMcpSecretSource({ secrets, audit });
      await expectSecretError(
        source.resolveHeaders(request({ secretId, ref: projectRef('p1') })),
        'scope_mismatch',
      );

      const [entry] = await audit.list({ scope: 'mcp' });
      expect(entry!.after).toMatchObject({ outcome: 'error', errorCode: 'scope_mismatch' });
      expect(JSON.stringify(entry)).not.toContain(TOKEN);
    });

    it('сломанный журнал не ломает подстановку (best-effort)', async () => {
      const secretId = await createInstanceSecret();
      const brokenAudit = {
        append: async () => {
          throw new Error('audit down');
        },
      } as unknown as SecurityAuditRepository;

      const source = createVaultMcpSecretSource({ secrets, audit: brokenAudit });
      const headers = await source.resolveHeaders(request({ secretId }));
      expect(headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    });

    it('без журнала подстановка работает и ничего не пишет', async () => {
      const secretId = await createInstanceSecret();
      const source = createVaultMcpSecretSource({ secrets });
      await expect(source.resolveHeaders(request({ secretId }))).resolves.toEqual({
        Authorization: `Bearer ${TOKEN}`,
      });
      expect(await audit.list()).toEqual([]);
    });
  });
});

describe('McpSecretError: контракт ошибки', () => {
  it('несёт машинный код и имя класса', () => {
    const error = new McpSecretError('not_found', 'Секрет «sec_1» не найден');
    expect(error.code).toBe('not_found');
    expect(error.name).toBe('McpSecretError');
    expect(error).toBeInstanceOf(Error);
  });
});

/**
 * PROP-145 (шаг 3a): `resolveValue` — значение для `env` stdio-транспорта
 * (`config.envSecrets`).
 *
 * Правила те же, что у заголовков (один проход `revealSecret`): существование,
 * скоуп записи, поддержанный вид, `touch` и аудит `use`. Отличие одно: наружу
 * отдаётся **сам материал** (его подставляет транспорт), а в журнале появляется
 * **имя** переменной окружения — значения там нет никогда.
 */
describe('PROP-145 шаг 3a: resolveValue — значение для env', () => {
  let secrets: MemoryVaultSecretRepository;
  let audit: MemorySecurityAuditRepository;

  beforeEach(() => {
    secrets = new MemoryVaultSecretRepository();
    audit = new MemorySecurityAuditRepository();
  });

  /** Запрос значения: по умолчанию `GITEA_TOKEN` instance-секрета. */
  function valueRequest(
    overrides: Partial<McpSecretValueRequest> = {},
  ): McpSecretValueRequest {
    return { ...request(), envKey: 'GITEA_TOKEN', ...overrides };
  }

  /** Создать секрет нужного вида и вернуть id. */
  async function createSecret(
    kind: 'token' | 'basic' | 'hash' | 'oauth2' | 'dsn' | 'pem' | 'keypair' | 'text' | 'kv',
    value = TOKEN,
  ): Promise<string> {
    const created = await secrets.create({
      name: `instance-${kind}`,
      scope: 'instance',
      kind,
      value,
      createdBy: null,
    });
    return created.id;
  }

  it('token → значение как есть (материал, не заголовок)', async () => {
    const secretId = await createSecret('token');
    const source = createVaultMcpSecretSource({ secrets });
    await expect(
      source.resolveValue(valueRequest({ secretId })),
    ).resolves.toEqual({ GITEA_TOKEN: TOKEN });
  });

  it('basic → login:password (материал целиком)', async () => {
    const secretId = await createSecret('basic', BASIC);
    const source = createVaultMcpSecretSource({ secrets });
    await expect(source.resolveValue(valueRequest({ secretId }))).resolves.toEqual({
      GITEA_TOKEN: BASIC,
    });
  });

  // ADR-151 (обновление 2026-11-26): `text` — многострочный документ как есть.

  it('text → многострочное значение как есть', async () => {
    const doc = '---\nkey: значение\nlist:\n  - один\n';
    const secretId = await createSecret('text', doc);
    const source = createVaultMcpSecretSource({ secrets });
    await expect(source.resolveValue(valueRequest({ secretId }))).resolves.toEqual({
      GITEA_TOKEN: doc,
    });
  });

  // ADR-153 (волна C): `kv` раскрывается в **все** свои ключи — именами
  // переменных становятся ключи материала, а не ключ ссылки `envSecrets`.

  it('kv → все ключи материала как переменные окружения', async () => {
    const value = JSON.stringify({ API_URL: 'https://api.example', API_TOKEN: 'kv-token' });
    const secretId = await createSecret('kv', value);
    const source = createVaultMcpSecretSource({ secrets });
    await expect(source.resolveValue(valueRequest({ secretId }))).resolves.toEqual({
      API_URL: 'https://api.example',
      API_TOKEN: 'kv-token',
    });
  });

  // ADR-153 (волна C): в журнале у `kv` — имена переменных (`envKeys`), значений нет.

  it('kv → журнал несёт envKeys (только имена), значения не попадают', async () => {
    const apiUrl = ['https', '://api', '.example'].join('');
    const apiToken = ['kv', 'audit', 'value'].join('-');
    const secretId = await createSecret('kv', JSON.stringify({ API_URL: apiUrl, API_TOKEN: apiToken }));
    const source = createVaultMcpSecretSource({ secrets, audit });

    await source.resolveValue(valueRequest({ secretId }));

    const [entry] = await audit.list({ scope: 'mcp' });
    expect(entry?.after).toMatchObject({
      op: 'use',
      secretId,
      purpose: 'mcp',
      envKeys: ['API_URL', 'API_TOKEN'],
      outcome: 'ok',
    });
    // Значения ключей в журнал не попадают (только имена переменных).
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(apiUrl);
    expect(serialized).not.toContain(apiToken);
  });

  it('kv с пустым материалом ({}) → пустая карта (ноль переменных, не ошибка)', async () => {
    const secretId = await createSecret('kv', '{}');
    const source = createVaultMcpSecretSource({ secrets });
    await expect(source.resolveValue(valueRequest({ secretId }))).resolves.toEqual({});
  });

  it('kv с невалидным материалом → material_invalid, значения в тексте нет', async () => {
    // Порт слоя хранения не даст создать такую запись сегодня, но подставлять
    // можно и данные до валидации (legacy/чужой backend) — источник обязан
    // отказать, а не отдать половину переменных.
    const material = 'not-json-kv-material';
    const source = createVaultMcpSecretSource({ secrets: kvPort(material) });
    const error = await expectSecretError(
      source.resolveValue(valueRequest({ secretId: 'sec_kv' })),
      'material_invalid',
      material,
    );
    expect(error.message).toContain('kv');
    // Текст исключения JSON-парсера (с фрагментом входа) не пробрасывается:
    // наружу идёт только код причины.
    expect(error.message).toContain('invalid_json');
  });

  it('kv с нестроковым значением ключа → material_invalid', async () => {
    const material = JSON.stringify({ A: 1 });
    const source = createVaultMcpSecretSource({ secrets: kvPort(material) });
    const error = await expectSecretError(
      source.resolveValue(valueRequest({ secretId: 'sec_kv' })),
      'material_invalid',
      material,
    );
    expect(error.message).toContain('non_string_value');
  });

  it('имена ключей kv — валидные имена переменных окружения по шаблону', async () => {
    // Шаблон ключа kv (`VAULT_KV_KEY_PATTERN`) — подмножество имён переменных
    // окружения: буква или `_` в начале, далее буквы/цифры/`_`; ни `=`, ни
    // пробелов, ни NUL — значит отображение «ключ → переменная» возможно всегда.
    const secretId = await createSecret('kv', JSON.stringify({ A_1: 'x', _B: 'y' }));
    const source = createVaultMcpSecretSource({ secrets });
    const values = await source.resolveValue(valueRequest({ secretId }));
    expect(Object.keys(values).sort()).toEqual(['A_1', '_B']);
    for (const key of Object.keys(values)) {
      expect(key).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    }
  });

  it.each(['hash', 'oauth2', 'dsn', 'pem', 'keypair'] as const)(
    'вид %s → kind_unsupported, значение не расшифровывается',
    async (kind) => {
      const secretId = await createSecret(kind);
      const reveal = vi.spyOn(secrets, 'reveal');
      const source = createVaultMcpSecretSource({ secrets });
      const error = await expectSecretError(
        source.resolveValue(valueRequest({ secretId })),
        'kind_unsupported',
        TOKEN,
      );
      expect(error.message).toContain(kind);
      expect(reveal).not.toHaveBeenCalled();
    },
  );

  it('несуществующий секрет → not_found (в тексте только id)', async () => {
    const source = createVaultMcpSecretSource({ secrets });
    const error = await expectSecretError(
      source.resolveValue(valueRequest({ secretId: 'sec_missing' })),
      'not_found',
      TOKEN,
    );
    expect(error.message).toContain('sec_missing');
  });

  it('instance-запись + проектный секрет → scope_mismatch (без расшифровки)', async () => {
    const created = await secrets.create({
      name: 'project-token',
      scope: 'project',
      projectId: 'p1',
      kind: 'token',
      value: TOKEN,
      createdBy: 'u1',
    });
    const reveal = vi.spyOn(secrets, 'reveal');
    const source = createVaultMcpSecretSource({ secrets });
    await expectSecretError(
      source.resolveValue(
        valueRequest({
          secretId: created.id,
          ref: projectRef('p1'),
          consumer: { scope: 'instance', projectId: null },
        }),
      ),
      'scope_mismatch',
      TOKEN,
    );
    expect(reveal).not.toHaveBeenCalled();
  });

  it('проектная запись своего проекта + проектный секрет → значение', async () => {
    const created = await secrets.create({
      name: 'project-token',
      scope: 'project',
      projectId: 'p1',
      kind: 'token',
      value: TOKEN,
      createdBy: 'u1',
    });
    const source = createVaultMcpSecretSource({ secrets });
    await expect(
      source.resolveValue(
        valueRequest({
          secretId: created.id,
          ref: projectRef('p1'),
          consumer: { scope: 'project', projectId: 'p1' },
        }),
      ),
    ).resolves.toEqual({ GITEA_TOKEN: TOKEN });
  });

  it('touch обновляет lastUsedAt и для env-подстановки', async () => {
    const secretId = await createSecret('token');
    expect((await secrets.get(INSTANCE, secretId))?.lastUsedAt).toBeUndefined();

    const source = createVaultMcpSecretSource({ secrets });
    await source.resolveValue(valueRequest({ secretId }));

    expect((await secrets.get(INSTANCE, secretId))?.lastUsedAt).toBeDefined();
  });

  it('аудит use несёт имя переменной (env), id секрета и не несёт значения', async () => {
    const secretId = await createSecret('token');
    const source = createVaultMcpSecretSource({ secrets, audit });
    await source.resolveValue(valueRequest({ secretId }));

    const entries = await audit.list({ scope: 'mcp' });
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry!.after).toMatchObject({
      op: 'use',
      secretId,
      serverName: 'demo',
      purpose: 'mcp',
      env: 'GITEA_TOKEN',
      outcome: 'ok',
    });
    // Значения нет ни в каком виде: журнал знает имя переменной, не значение.
    expect(JSON.stringify(entry)).not.toContain(TOKEN);
  });

  it('отказ по секрету пишется с env и кодом причины', async () => {
    const source = createVaultMcpSecretSource({ secrets, audit });
    await expectSecretError(
      source.resolveValue(valueRequest({ secretId: 'sec_missing' })),
      'not_found',
    );

    const [entry] = await audit.list({ scope: 'mcp' });
    expect(entry!.after).toMatchObject({
      op: 'use',
      env: 'GITEA_TOKEN',
      outcome: 'error',
      errorCode: 'not_found',
    });
    expect(JSON.stringify(entry)).not.toContain(TOKEN);
  });

  it('подстановка заголовков не пишет поле env (формы ссылок различимы в журнале)', async () => {
    const secretId = await createSecret('token');
    const source = createVaultMcpSecretSource({ secrets, audit });
    await source.resolveHeaders(request({ secretId }));

    const [entry] = await audit.list({ scope: 'mcp' });
    expect(entry!.after).not.toHaveProperty('env');
  });
});
