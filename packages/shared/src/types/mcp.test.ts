import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MCP_NETWORK_POLICY,
  DEFAULT_MCP_PRIVATE_CIDRS,
  MCP_INSTANCE_SCOPE_FORBIDDEN,
  MCP_LEGACY_USER_ORIGIN,
  MCP_PROJECT_SCOPE_REQUIRED,
  MCP_PROJECT_STDIO_FORBIDDEN,
  MCP_REDACTED_VALUE,
  MCP_REGISTRY_ORIGINS,
  MCP_REGISTRY_SCHEMA_VERSION,
  MCP_SCOPE_IMMUTABLE,
  findMcpScopeViolation,
  findRedactedMcpEnvKeys,
  isMcpProjectEntry,
  isRedactedMcpValue,
  mcpScopeImmutableMessage,
  normalizeMcpRegistryEntry,
  redactMcpServerConfigSecrets,
  resolveMcpServerConfigEnvMasks,
  type McpRegistryEntryLike,
} from './mcp.js';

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
