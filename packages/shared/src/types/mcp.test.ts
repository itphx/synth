import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MCP_NETWORK_POLICY,
  DEFAULT_MCP_PRIVATE_CIDRS,
  FORBIDDEN_MCP_SECRET_HEADERS,
  MCP_ENV_SECRET_DUPLICATE,
  MCP_ENV_SECRET_EMPTY,
  MCP_ENV_SECRET_NOT_ALLOWED,
  MCP_INSTANCE_SCOPE_FORBIDDEN,
  MCP_LEGACY_USER_ORIGIN,
  MCP_PROJECT_SCOPE_REQUIRED,
  MCP_PROJECT_STDIO_FORBIDDEN,
  MCP_REDACTED_VALUE,
  MCP_REGISTRY_ORIGINS,
  MCP_REGISTRY_SCHEMA_VERSION,
  MCP_SCOPE_IMMUTABLE,
  MCP_SECRET_FORBIDDEN,
  MCP_SECRET_HEADER_ERROR_CODE,
  MCP_SECRET_KIND_UNSUPPORTED,
  MCP_SECRET_NOT_FOUND,
  MCP_SECRET_ENV_CONFLICT,
  MCP_SECRET_SCOPE_MISMATCH,
  MCP_SECRET_SCOPE_REQUIRED,
  MCP_SECRET_SUPPORTED_KINDS,
  MCP_ENV_SECRET_SUPPORTED_KINDS,
  findForbiddenMcpSecretHeaders,
  findMcpEnvSecretViolations,
  findMcpScopeViolation,
  findRedactedMcpEnvKeys,
  isMcpProjectEntry,
  isMcpSecretSupportedKind,
  isMcpEnvSecretSupportedKind,
  isRedactedMcpValue,
  mcpScopeImmutableMessage,
  mcpSecretForbiddenMessage,
  mcpSecretEnvConflictMessage,
  mcpSecretHeaderErrorMessage,
  mcpSecretKindUnsupportedMessage,
  mcpSecretNotFoundMessage,
  mcpSecretScopeMismatchMessage,
  mcpSecretScopeRequiredMessage,
  normalizeMcpRegistryEntry,
  redactMcpServerConfigSecrets,
  resolveMcpEnvSecretRefs,
  resolveMcpSecretAuthRef,
  resolveMcpVaultSecretRef,
  resolveMcpServerConfigEnvMasks,
  type McpRegistryEntryLike,
} from './mcp.js';
import { mcpServerConfigSchema } from '../config/types.js';

/**
 * Канонический список заблокированных диапазонов (ADR-099, аудит egress):
 * он же — дефолт `mcp.networkPolicy`, `egress.tools`, `egress.webhooks` и
 * встроенный fallback `engine/net/egress-guard.ts`. Списков «заблокированных
 * адресов» в коде больше быть не должно — этот тест фиксирует состав.
 */

/** Диапазоны, обязательные к блокировке (аудит egress/SSRF). */
const REQUIRED_CIDRS = [
  // IPv4: multicast, limited broadcast, reserved.
  '224.0.0.0/4',
  '255.255.255.255/32',
  '240.0.0.0/4',
  // IPv4: IETF protocol assignments (в т.ч. NAT64 WKP 192.0.0.170/171).
  '192.0.0.0/24',
  // IPv4: benchmarking.
  '198.18.0.0/15',
  // IPv6: multicast.
  'ff00::/8',
] as const;

/** Документационные диапазоны (TEST-NET-1/2/3) — тоже заблокированы. */
const DOCUMENTATION_CIDRS = ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24'] as const;

/** Диапазоны, заблокированные до аудита — не должны выпасть из списка. */
const PREVIOUS_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::/128',
  '::1/128',
  '::ffff:0:0/96',
  'fc00::/7',
  'fe80::/10',
] as const;

describe('DEFAULT_MCP_PRIVATE_CIDRS — канонический список служебных диапазонов', () => {
  it('содержит multicast/broadcast/reserved и IETF protocol assignments', () => {
    for (const cidr of REQUIRED_CIDRS) {
      expect(DEFAULT_MCP_PRIVATE_CIDRS, cidr).toContain(cidr);
    }
  });

  it('содержит документационные диапазоны (TEST-NET-1/2/3)', () => {
    for (const cidr of DOCUMENTATION_CIDRS) {
      expect(DEFAULT_MCP_PRIVATE_CIDRS, cidr).toContain(cidr);
    }
  });

  it('не теряет ранее заблокированные диапазоны', () => {
    for (const cidr of PREVIOUS_CIDRS) {
      expect(DEFAULT_MCP_PRIVATE_CIDRS, cidr).toContain(cidr);
    }
  });

  it('не содержит NAT64-префиксов (DNS64 на IPv6-only сетях отдаёт адреса из них)', () => {
    // Блокировка 64:ff9b::/96 или 64:ff9b:1::/48 сломала бы весь egress
    // на IPv6-only сетях с DNS64 — они исключены осознанно.
    expect(DEFAULT_MCP_PRIVATE_CIDRS).not.toContain('64:ff9b::/96');
    expect(DEFAULT_MCP_PRIVATE_CIDRS).not.toContain('64:ff9b:1::/48');
  });

  it('записи уникальны и имеют вид CIDR', () => {
    const seen = new Set<string>();
    for (const cidr of DEFAULT_MCP_PRIVATE_CIDRS) {
      expect(seen.has(cidr), `дубликат ${cidr}`).toBe(false);
      seen.add(cidr);
      expect(cidr, `не CIDR: ${cidr}`).toMatch(/^[0-9a-fA-F:.]+\/\d{1,3}$/);
    }
  });

  it('дефолтная политика MCP использует ровно этот список', () => {
    expect(DEFAULT_MCP_NETWORK_POLICY.mode).toBe('deny');
    expect(DEFAULT_MCP_NETWORK_POLICY.list).toEqual([...DEFAULT_MCP_PRIVATE_CIDRS]);
    expect(DEFAULT_MCP_NETWORK_POLICY.exceptions).toEqual([]);
  });
});

/**
 * PROP-146: проектный скоуп записи реестра MCP — модель (`origin`/`scopeId`),
 * нормализация legacy `user`, правила скоупа.
 */
describe('PROP-146: скоуп записи реестра MCP', () => {
  const entry = (overrides: Partial<McpRegistryEntryLike>): McpRegistryEntryLike => ({
    schemaVersion: MCP_REGISTRY_SCHEMA_VERSION,
    id: 'e1',
    name: 'srv',
    config: { type: 'http', url: 'https://mcp.example.com/mcp' },
    origin: 'instance',
    scopeId: null,
    author: null,
    trust: 'builtin',
    enabled: true,
    enabledByDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  it('скоупы — только instance/project; схема записи версии 2', () => {
    expect([...MCP_REGISTRY_ORIGINS]).toEqual(['instance', 'project']);
    expect(MCP_REGISTRY_SCHEMA_VERSION).toBe(2);
    // `user`-скоуп выведен из обращения, но legacy-значение распознаётся.
    expect(MCP_REGISTRY_ORIGINS).not.toContain(MCP_LEGACY_USER_ORIGIN);
    expect(MCP_LEGACY_USER_ORIGIN).toBe('user');
  });

  it('нормализация legacy `user` → `instance` со scopeId=null', () => {
    const normalized = normalizeMcpRegistryEntry(entry({ origin: 'user', scopeId: null }));
    expect(normalized.origin).toBe('instance');
    expect(normalized.scopeId).toBeNull();
    expect(normalized.name).toBe('srv');
  });

  it('нормализация не мутирует исходную запись и снимает scopeId у instance', () => {
    const legacy = entry({ origin: 'user', scopeId: 'p1' });
    const normalized = normalizeMcpRegistryEntry(legacy);
    expect(legacy.origin).toBe('user');
    expect(legacy.scopeId).toBe('p1');
    expect(normalized.scopeId).toBeNull();
  });

  it('нормализация сохраняет проектный скоуп (и не «повышает» битую запись)', () => {
    expect(normalizeMcpRegistryEntry(entry({ origin: 'project', scopeId: 'p1' }))).toMatchObject({
      origin: 'project',
      scopeId: 'p1',
    });
    // Проектная запись без scopeId остаётся проектной: молчаливое превращение
    // в instance расширило бы видимость.
    expect(normalizeMcpRegistryEntry(entry({ origin: 'project' }))).toMatchObject({
      origin: 'project',
      scopeId: null,
    });
  });

  it('isMcpProjectEntry: нужен origin=project и непустой scopeId', () => {
    expect(isMcpProjectEntry({ origin: 'project', scopeId: 'p1' })).toBe(true);
    expect(isMcpProjectEntry({ origin: 'instance', scopeId: null })).toBe(false);
    expect(isMcpProjectEntry({ origin: 'project', scopeId: null })).toBe(false);
    expect(isMcpProjectEntry({ origin: 'project' })).toBe(false);
    expect(isMcpProjectEntry({ origin: 'user', scopeId: 'p1' })).toBe(false);
  });

  it('instance-запись с scopeId — MCP_INSTANCE_SCOPE_FORBIDDEN', () => {
    expect(findMcpScopeViolation({ origin: 'instance' })).toBeNull();
    expect(
      findMcpScopeViolation({ origin: 'instance', scopeId: 'p1' })?.code,
    ).toBe(MCP_INSTANCE_SCOPE_FORBIDDEN);
  });

  it('проектная запись без scopeId — MCP_PROJECT_SCOPE_REQUIRED', () => {
    expect(
      findMcpScopeViolation({
        origin: 'project',
        config: { type: 'http', url: 'https://mcp.example.com/mcp' },
      })?.code,
    ).toBe(MCP_PROJECT_SCOPE_REQUIRED);
  });

  it('проектная запись со stdio запрещена — MCP_PROJECT_STDIO_FORBIDDEN', () => {
    expect(
      findMcpScopeViolation({
        origin: 'project',
        scopeId: 'p1',
        config: { type: 'stdio', command: 'node' },
      })?.code,
    ).toBe(MCP_PROJECT_STDIO_FORBIDDEN);
    // http/sse в проекте разрешены.
    expect(
      findMcpScopeViolation({
        origin: 'project',
        scopeId: 'p1',
        config: { type: 'sse', url: 'https://mcp.example.com/sse' },
      }),
    ).toBeNull();
  });

  it('legacy `user` при проверке скоупа трактуется как instance', () => {
    expect(findMcpScopeViolation({ origin: 'user' })).toBeNull();
    expect(findMcpScopeViolation({ origin: 'user', scopeId: 'p1' })?.code).toBe(
      MCP_INSTANCE_SCOPE_FORBIDDEN,
    );
    // stdio в legacy-записи не запрещён: она станет instance-записью.
    expect(
      findMcpScopeViolation({ origin: 'user', config: { type: 'stdio', command: 'node' } }),
    ).toBeNull();
  });

  it('код и текст «скоуп неизменяем» — общие для backend\'ов хранения', () => {
    expect(MCP_SCOPE_IMMUTABLE).toBe('MCP_SCOPE_IMMUTABLE');
    expect(mcpScopeImmutableMessage()).toContain('неизменяем');
  });
});

/**
 * ADR-105: маскирование секретов `config.env` в выдаче API и разрешение масок
 * на записи (round-trip из UI не должен затирать реальный токен).
 */
describe('маскирование секретов config.env', () => {
  const secret = { GITEA_TOKEN: 'ghp_x', GITEA_URL: 'https://gitea.example' };

  it('маска — единая константа, распознаётся как значение с пробелами по краям', () => {
    expect(MCP_REDACTED_VALUE).toBe('••••••');
    expect(isRedactedMcpValue(MCP_REDACTED_VALUE)).toBe(true);
    expect(isRedactedMcpValue(`  ${MCP_REDACTED_VALUE} `)).toBe(true);
    expect(isRedactedMcpValue('ghp_x')).toBe(false);
    expect(isRedactedMcpValue('')).toBe(false);
  });

  it('redact: ключи и порядок сохранены, значения — маска, прочие поля не тронуты', () => {
    const config = { type: 'stdio' as const, command: 'node', env: secret };
    expect(redactMcpServerConfigSecrets(config)).toEqual({
      type: 'stdio',
      command: 'node',
      env: { GITEA_TOKEN: MCP_REDACTED_VALUE, GITEA_URL: MCP_REDACTED_VALUE },
    });
    expect(Object.keys(redactMcpServerConfigSecrets(config).env ?? {})).toEqual([
      'GITEA_TOKEN',
      'GITEA_URL',
    ]);
    // Исходный конфиг не мутирован.
    expect(config.env).toEqual(secret);
  });

  it('redact: без env (и с пустым env) — тот же объект, без лишних копий', () => {
    const noEnv = { type: 'http' as const, url: 'https://x/mcp' };
    expect(redactMcpServerConfigSecrets(noEnv)).toBe(noEnv);
    const emptyEnv = { type: 'stdio' as const, env: {} };
    expect(redactMcpServerConfigSecrets(emptyEnv)).toBe(emptyEnv);
  });

  it('findRedactedMcpEnvKeys: только замаскированные ключи', () => {
    expect(findRedactedMcpEnvKeys({ env: { A: MCP_REDACTED_VALUE, B: 'real' } })).toEqual(['A']);
    expect(findRedactedMcpEnvKeys({ env: { A: 'real' } })).toEqual([]);
    expect(findRedactedMcpEnvKeys({})).toEqual([]);
    expect(findRedactedMcpEnvKeys(undefined)).toEqual([]);
  });

  it('resolve: маска заменяется сохранённым значением, остальное как есть', () => {
    const incoming = { type: 'stdio' as const, env: { GITEA_TOKEN: MCP_REDACTED_VALUE, NEW: 'n' } };
    const resolved = resolveMcpServerConfigEnvMasks(incoming, { env: secret });
    expect(resolved.unknownKeys).toEqual([]);
    expect(resolved.config.env).toEqual({ GITEA_TOKEN: 'ghp_x', NEW: 'n' });
    // Исходный объект не мутирован.
    expect(incoming.env).toEqual({ GITEA_TOKEN: MCP_REDACTED_VALUE, NEW: 'n' });
  });

  it('resolve: маска для отсутствующего ключа — unknownKeys, конфиг не меняется', () => {
    const incoming = { type: 'stdio' as const, env: { OTHER: MCP_REDACTED_VALUE } };
    const resolved = resolveMcpServerConfigEnvMasks(incoming, { env: secret });
    expect(resolved.unknownKeys).toEqual(['OTHER']);
    expect(resolved.config).toBe(incoming);
  });

  it('resolve: без масок и без env — тот же объект', () => {
    const plain = { type: 'stdio' as const, env: { A: 'real' } };
    expect(resolveMcpServerConfigEnvMasks(plain, { env: secret }).config).toBe(plain);
    const noEnv = { type: 'stdio' as const };
    expect(resolveMcpServerConfigEnvMasks(noEnv, { env: secret }).config).toBe(noEnv);
  });
});

/**
 * PROP-145 (шаг 2a): ссылка MCP-коннектора на секрет vault.
 *
 * Коннектор не хранит значение: в реестре только ссылка
 * `{ kind: 'secret', secretId, scope?, projectId? }`. Разбор ссылки и набор
 * поддерживаемых видов — общий контракт (shared), поэтому проверяются здесь, а
 * не в каждом потребителе (core/backend/UI).
 */
describe('PROP-145: ссылка на секрет vault', () => {
  describe('resolveMcpSecretAuthRef', () => {
    it('scope по умолчанию — instance, projectId отсутствует', () => {
      expect(resolveMcpSecretAuthRef({ secretId: 'sec_1' })).toEqual({
        secretId: 'sec_1',
        scope: 'instance',
        projectId: null,
      });
    });

    it('явный scope instance + projectId → projectId отбрасывается (скоуп не проектный)', () => {
      expect(resolveMcpSecretAuthRef({ secretId: 'sec_1', scope: 'instance', projectId: 'p1' })).toEqual({
        secretId: 'sec_1',
        scope: 'instance',
        projectId: null,
      });
    });

    it('scope project с projectId → проектная ссылка', () => {
      expect(
        resolveMcpSecretAuthRef({ secretId: 'sec_1', scope: 'project', projectId: 'p1' }),
      ).toEqual({ secretId: 'sec_1', scope: 'project', projectId: 'p1' });
    });

    it('scope project без projectId → projectId: null (роут отдаёт MCP_SECRET_SCOPE_REQUIRED)', () => {
      expect(resolveMcpSecretAuthRef({ secretId: 'sec_1', scope: 'project' })).toEqual({
        secretId: 'sec_1',
        scope: 'project',
        projectId: null,
      });
      expect(
        resolveMcpSecretAuthRef({ secretId: 'sec_1', scope: 'project', projectId: '  ' }),
      ).toEqual({ secretId: 'sec_1', scope: 'project', projectId: null });
    });

    it('неизвестный scope трактуется как instance (fail-closed к общему скоупу)', () => {
      expect(resolveMcpSecretAuthRef({ secretId: 'sec_1', scope: 'user' })).toEqual({
        secretId: 'sec_1',
        scope: 'instance',
        projectId: null,
      });
    });

    it('secretId обрезается по краям', () => {
      expect(resolveMcpSecretAuthRef({ secretId: '  sec_1  ' })?.secretId).toBe('sec_1');
    });

    it('ссылки нет → null (пустой secretId, отсутствие полей, null/undefined)', () => {
      expect(resolveMcpSecretAuthRef({ secretId: '' })).toBeNull();
      expect(resolveMcpSecretAuthRef({ secretId: '   ' })).toBeNull();
      expect(resolveMcpSecretAuthRef({})).toBeNull();
      expect(resolveMcpSecretAuthRef({ secretId: 42 })).toBeNull();
      expect(resolveMcpSecretAuthRef(null)).toBeNull();
      expect(resolveMcpSecretAuthRef(undefined)).toBeNull();
    });
  });

  describe('isMcpSecretSupportedKind', () => {
    it('шаг 2a подставляет token и basic', () => {
      expect(MCP_SECRET_SUPPORTED_KINDS).toEqual(['token', 'basic']);
      expect(isMcpSecretSupportedKind('token')).toBe(true);
      expect(isMcpSecretSupportedKind('basic')).toBe(true);
    });

    it('остальные виды — отдельные шаги PROP-145 (не поддержаны)', () => {
      for (const kind of ['oauth2', 'dsn', 'pem', 'keypair', 'hash', '', 'TOKEN', 'unknown']) {
        expect(isMcpSecretSupportedKind(kind), kind).toBe(false);
      }
    });
  });

  /**
   * ADR-151 (обновление 2026-11-26) + ADR-153 (волна C): `envSecrets` — второе
   * место подстановки, и набор видов у него шире: в переменную окружения кладётся
   * материал как он есть, поэтому допустим и `text` (многострочный документ), и
   * `kv` (раскрывается во все свои ключи). `hash` — никогда (необратим).
   */
  describe('isMcpEnvSecretSupportedKind (виды для envSecrets)', () => {
    it('token, basic, text и kv — допустимы', () => {
      expect(MCP_ENV_SECRET_SUPPORTED_KINDS).toEqual(['token', 'basic', 'text', 'kv']);
      for (const kind of ['token', 'basic', 'text', 'kv']) {
        expect(isMcpEnvSecretSupportedKind(kind), kind).toBe(true);
      }
    });

    it('hash и не-env-виды — нет (hash необратим, остальные — отдельные шаги)', () => {
      for (const kind of ['hash', 'oauth2', 'dsn', 'pem', 'keypair', '']) {
        expect(isMcpEnvSecretSupportedKind(kind), kind).toBe(false);
      }
    });

    it('набор заголовков уже набора env: text и kv — только env', () => {
      expect(isMcpSecretSupportedKind('text')).toBe(false);
      expect(isMcpEnvSecretSupportedKind('text')).toBe(true);
      expect(isMcpSecretSupportedKind('kv')).toBe(false);
      expect(isMcpEnvSecretSupportedKind('kv')).toBe(true);
    });
  });

  describe('машинные коды и тексты ошибок', () => {
    it('коды MCP_SECRET_* различимы и не пустые', () => {
      const codes = [
        MCP_SECRET_NOT_FOUND,
        MCP_SECRET_FORBIDDEN,
        MCP_SECRET_KIND_UNSUPPORTED,
        MCP_SECRET_SCOPE_REQUIRED,
        MCP_SECRET_SCOPE_MISMATCH,
        MCP_SECRET_ENV_CONFLICT,
      ];
      expect(new Set(codes).size).toBe(codes.length);
      for (const code of codes) expect(code).toMatch(/^MCP_SECRET_[A-Z_]+$/);
      // Регрессия ADR-105: код «plaintext-заголовок» не переиспользован.
      expect(codes).not.toContain(MCP_SECRET_HEADER_ERROR_CODE);
    });

    it('тексты ошибок не несут значения секрета и называют причину', () => {
      expect(mcpSecretNotFoundMessage('sec_1')).toContain('sec_1');
      expect(mcpSecretForbiddenMessage('expired')).toContain('expired');
      expect(mcpSecretKindUnsupportedMessage('dsn')).toContain('dsn');
      expect(mcpSecretKindUnsupportedMessage('dsn')).toContain('token и basic');
      expect(mcpSecretScopeMismatchMessage()).toContain('instance-запись');
      expect(mcpSecretScopeRequiredMessage()).toContain(MCP_SECRET_SCOPE_REQUIRED);
      expect(mcpSecretScopeRequiredMessage()).toContain('projectId');
    });

    it('текст «вид не поддержан» перечисляет места подстановки, text и kv (ADR-151/ADR-153)', () => {
      const text = mcpSecretKindUnsupportedMessage('kv');
      // Заголовки — только token/basic; envSecrets — ещё и text, и kv.
      expect(text).toContain('заголовки');
      expect(text).toContain('token и basic');
      expect(text).toContain('envSecrets');
      expect(text).toContain('text');
      expect(text).toContain('kv');
      // `hash` — нельзя (материал необратим).
      expect(text).toContain('hash');
      // Раздел «отдельные шаги» остаётся только у видов, которые ещё не раскрыты.
      expect(text).toContain('oauth2');
      // Значения секрета в тексте нет по конструкции, а машинный код — рядом.
      expect(text).not.toContain('secret-value-do-not-leak');
    });

    it('текст коллизии env-переменных не несёт значений (ADR-153)', () => {
      const text = mcpSecretEnvConflictMessage('SHARED', ['sec_a', 'sec_b']);
      expect(text).toContain(MCP_SECRET_ENV_CONFLICT);
      expect(text).toContain('SHARED');
      expect(text).toContain('sec_a');
      expect(text).toContain('sec_b');
      expect(text).not.toContain('value-a');
    });

    it('схема конфига: project-ссылка без projectId отвергается кодом MCP_SECRET_SCOPE_REQUIRED', () => {
      const parsed = mcpServerConfigSchema.safeParse({
        type: 'http',
        url: 'http://93.184.216.34/mcp',
        auth: { kind: 'secret', secretId: 'sec_1', scope: 'project' },
      });
      expect(parsed.success).toBe(false);
      const messages = (parsed.error?.issues ?? []).map((issue) => issue.message).join('\n');
      expect(messages).toContain(MCP_SECRET_SCOPE_REQUIRED);

      // Корректная проектная ссылка проходит.
      expect(
        mcpServerConfigSchema.safeParse({
          type: 'http',
          url: 'http://93.184.216.34/mcp',
          auth: { kind: 'secret', secretId: 'sec_1', scope: 'project', projectId: 'p1' },
        }).success,
      ).toBe(true);
      // instance-ссылка с projectId — ошибка конфигурации (скоуп не проектный).
      expect(
        mcpServerConfigSchema.safeParse({
          type: 'http',
          url: 'http://93.184.216.34/mcp',
          auth: { kind: 'secret', secretId: 'sec_1', projectId: 'p1' },
        }).success,
      ).toBe(false);
    });
  });

  describe('запрет plaintext-секретных заголовков не ослаблен (ADR-105)', () => {
    it('список запрещённых заголовков не сузился', () => {
      expect([...FORBIDDEN_MCP_SECRET_HEADERS].sort()).toEqual([
        'authorization',
        'cookie',
        'proxy-authorization',
        'x-api-key',
      ]);
    });

    it('поиск регистронезависим, возвращает исходные имена и не трогает прочие', () => {
      expect(findForbiddenMcpSecretHeaders({ Authorization: 'Bearer x' })).toEqual(['Authorization']);
      expect(findForbiddenMcpSecretHeaders({ 'X-Api-Key': 'k' })).toEqual(['X-Api-Key']);
      expect(findForbiddenMcpSecretHeaders({ ' authorizATION ': 'x' })).toEqual([' authorizATION ']);
      expect(findForbiddenMcpSecretHeaders({ 'X-Tenant': 't', Cookie: 'c' })).toEqual(['Cookie']);
      expect(findForbiddenMcpSecretHeaders({ 'X-Tenant': 't' })).toEqual([]);
      expect(findForbiddenMcpSecretHeaders(null)).toEqual([]);
      expect(findForbiddenMcpSecretHeaders(undefined)).toEqual([]);
      expect(findForbiddenMcpSecretHeaders({})).toEqual([]);
    });

    it('текст ошибки несёт только имена заголовков', () => {
      const message = mcpSecretHeaderErrorMessage(['Authorization', 'X-Api-Key']);
      expect(message).toContain('Authorization');
      expect(message).toContain('X-Api-Key');
      expect(message).toContain("auth.kind='credential'");
    });
  });
});

/**
 * PROP-145 (шаг 3a): `config.envSecrets` — переменные окружения stdio-сервера,
 * значение которых лежит в vault.
 *
 * В реестре — только ссылки (значения нет никогда). Правила одни на схему
 * конфигуратора, HTTP-роут реестра, тул `synth_mcp_add` и миграцию
 * `POST /api/v2/mcp/registry/migrate-env`, поэтому живут в shared одним швом
 * (`findMcpEnvSecretViolations`/`resolveMcpEnvSecretRefs`).
 */
describe('PROP-145 шаг 3a: envSecrets (переменные окружения из vault)', () => {
  const stdioBase = { type: 'stdio' as const, command: 'npx', args: ['-y', 'server'] };

  /** Текст всех issue схемы (по нему роут достаёт машинный код). */
  function issueText(input: unknown): string {
    const parsed = mcpServerConfigSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    return (parsed.error?.issues ?? []).map((issue) => issue.message).join('\n');
  }

  it('envSecrets валиден для stdio и сохраняется в конфиге как ссылка', () => {
    const parsed = mcpServerConfigSchema.safeParse({
      ...stdioBase,
      env: { GITEA_URL: 'https://gitea.example' },
      envSecrets: {
        GITEA_TOKEN: { secretId: 'sec_1' },
        OTHER_TOKEN: { secretId: 'sec_2', scope: 'project', projectId: 'p1' },
      },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.envSecrets).toEqual({
      GITEA_TOKEN: { secretId: 'sec_1' },
      OTHER_TOKEN: { secretId: 'sec_2', scope: 'project', projectId: 'p1' },
    });
    // env не-секретных значений не тронут.
    expect(parsed.data?.env).toEqual({ GITEA_URL: 'https://gitea.example' });
  });

  it('ключ в env и envSecrets одновременно → MCP_ENV_SECRET_DUPLICATE', () => {
    expect(
      issueText({
        ...stdioBase,
        env: { GITEA_TOKEN: 'ghp_plain' },
        envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } },
      }),
    ).toContain(MCP_ENV_SECRET_DUPLICATE);
  });

  it('envSecrets у http/sse → MCP_ENV_SECRET_NOT_ALLOWED (переменных окружения там нет)', () => {
    expect(
      issueText({
        type: 'http',
        url: 'http://93.184.216.34/mcp',
        envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } },
      }),
    ).toContain(MCP_ENV_SECRET_NOT_ALLOWED);
    expect(
      issueText({
        type: 'sse',
        url: 'http://93.184.216.34/mcp',
        envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } },
      }),
    ).toContain(MCP_ENV_SECRET_NOT_ALLOWED);
  });

  it('пустой secretId → MCP_ENV_SECRET_EMPTY (ссылка никуда не ведёт)', () => {
    expect(issueText({ ...stdioBase, envSecrets: { GITEA_TOKEN: { secretId: '   ' } } })).toContain(
      MCP_ENV_SECRET_EMPTY,
    );
  });

  it('findMcpEnvSecretViolations: пусто/без поля — нарушений нет, оба кода — вместе', () => {
    expect(findMcpEnvSecretViolations({ type: 'stdio' })).toEqual([]);
    expect(findMcpEnvSecretViolations({ type: 'stdio', envSecrets: {} })).toEqual([]);
    expect(findMcpEnvSecretViolations(undefined)).toEqual([]);

    const violations = findMcpEnvSecretViolations({
      type: 'stdio',
      env: { A: 'x' },
      envSecrets: { A: { secretId: 'sec_1' }, B: { secretId: '  ' } },
    });
    expect(violations.map((item) => item.code)).toEqual([
      MCP_ENV_SECRET_DUPLICATE,
      MCP_ENV_SECRET_EMPTY,
    ]);
    // Тексты называют ключи, но не значения.
    expect(violations[0]!.message).toContain('A');
    expect(violations[0]!.message).not.toContain('x');
  });

  it('resolveMcpVaultSecretRef: scope по умолчанию instance, project требует projectId', () => {
    expect(resolveMcpVaultSecretRef({ secretId: 'sec_1' })).toEqual({
      secretId: 'sec_1',
      scope: 'instance',
      projectId: null,
    });
    expect(resolveMcpVaultSecretRef({ secretId: 'sec_1', scope: 'project', projectId: 'p1' })).toEqual({
      secretId: 'sec_1',
      scope: 'project',
      projectId: 'p1',
    });
    // Проектная ссылка без projectId: разбор не выдумывает проект (fail-closed —
    // потребитель получает `projectId: null` и отказывает по not_found).
    expect(resolveMcpVaultSecretRef({ secretId: 'sec_1', scope: 'project' })).toEqual({
      secretId: 'sec_1',
      scope: 'project',
      projectId: null,
    });
    // instance + projectId — projectId отбрасывается (скоуп не проектный).
    expect(resolveMcpVaultSecretRef({ secretId: 'sec_1', projectId: 'p1' })).toEqual({
      secretId: 'sec_1',
      scope: 'instance',
      projectId: null,
    });
    expect(resolveMcpVaultSecretRef({ secretId: '  sec_1  ' })?.secretId).toBe('sec_1');
    expect(resolveMcpVaultSecretRef({ secretId: '' })).toBeNull();
    expect(resolveMcpVaultSecretRef(null)).toBeNull();
  });

  it('resolveMcpEnvSecretRefs: пары «ключ → ссылка», пустые ссылки пропускаются', () => {
    expect(
      resolveMcpEnvSecretRefs({
        GITEA_TOKEN: { secretId: 'sec_1' },
        OTHER_TOKEN: { secretId: 'sec_2', scope: 'project', projectId: 'p1' },
        BROKEN: { secretId: '   ' },
      }),
    ).toEqual([
      { key: 'GITEA_TOKEN', ref: { secretId: 'sec_1', scope: 'instance', projectId: null } },
      {
        key: 'OTHER_TOKEN',
        ref: { secretId: 'sec_2', scope: 'project', projectId: 'p1' },
      },
    ]);
    expect(resolveMcpEnvSecretRefs(undefined)).toEqual([]);
    expect(resolveMcpEnvSecretRefs({})).toEqual([]);
  });

  it('регрессия: auth.kind=secret вместе с envSecrets — обе ссылки валидны', () => {
    const parsed = mcpServerConfigSchema.safeParse({
      ...stdioBase,
      auth: { kind: 'secret', secretId: 'sec_auth' },
      envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.auth).toEqual({ kind: 'secret', secretId: 'sec_auth' });
  });
});
