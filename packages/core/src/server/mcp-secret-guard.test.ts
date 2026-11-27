/**
 * PROP-145 (шаги 2a/3a) + ADR-151 (аудит F-8): граница «секрет vault, на который
 * ссылается MCP-запись, доступен запросившему» — `createMcpSecretGuard`.
 *
 * Проверяется маппинг решения шва `canUseSecret` в машинные коды ответа и
 * fail-closed поведение границы:
 *
 * - `allow` — ссылка допустима (ADMIN/LEAD для instance-секрета, право
 *   редактирования своего проекта для проектного);
 * - `MCP_SECRET_FORBIDDEN` — нет права (`no_grant`), в т.ч. когде порта секретов
 *   нет или резолвер права упал (fail-closed);
 * - `MCP_SECRET_NOT_FOUND` — ссылка ведёт в несуществующую запись;
 * - `MCP_SECRET_SCOPE_MISMATCH` — instance-запись ↔ проектный секрет;
 * - `MCP_SECRET_KIND_UNSUPPORTED` — `kind: 'hash'` (материал необратим);
 * - `envSecrets` (шаг 3a) — то же правило на каждую переменную;
 * - повторная правка уже сохранённой ссылки проверку не требует (`previous`);
 * - значения секрета не читаются и в ответе не появляются.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { McpRegistryEntry, McpServerConfig, VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared';
import {
  MCP_SECRET_FORBIDDEN,
  MCP_SECRET_KIND_UNSUPPORTED,
  MCP_SECRET_NOT_FOUND,
  MCP_SECRET_SCOPE_MISMATCH,
  nowISO,
} from '@itphx/synth-shared';
import {
  createMcpSecretGuard,
  type McpSecretGuardOptions,
  type McpSecretPreviousRefs,
  type McpSecretViolation,
} from './mcp-secret-guard.js';
import type { SecretConsumer, SecretPrincipal, SecretUseAuthorityGate } from '../security/can-use-secret.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';

/** Значение секрета: не должно встречаться ни в одном ответе границы. */
const SECRET_VALUE = 'secret-value-do-not-leak-ghp_0123456789';

const NOW = nowISO();

/** Метаданные записи vault (значения в решении не участвуют). */
function meta(over: Partial<VaultSecretMeta> & Pick<VaultSecretMeta, 'id'>): VaultSecretMeta {
  return {
    name: `secret-${over.id}`,
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: 'admin',
    createdAt: NOW,
    updatedAt: NOW,
    mask: 'mask:1a2b',
    hasRefresh: false,
    state: 'active',
    initialized: true,
    revealable: true,
    ...over,
  };
}

/** Порт секретов: границе нужен только `get` (метаданные, не значение). */
function secretsPort(entries: Record<string, VaultSecretMeta>): VaultSecretRepository {
  return {
    get: async (_ref: VaultSecretScopeRef, id: string) => entries[id] ?? null,
  } as unknown as VaultSecretRepository;
}

/** Реестр MCP: границе включения записей в проект нужен только `list`. */
function registryPort(entries: Array<Pick<McpRegistryEntry, 'name' | 'config' | 'origin'>>): McpRegistryRepository {
  return {
    list: async () => entries as McpRegistryEntry[],
  } as unknown as McpRegistryRepository;
}

const instanceConsumer: SecretConsumer = { scope: 'instance', projectId: null };
const projectConsumer = (projectId: string): SecretConsumer => ({ scope: 'project', projectId });

const ADMIN: SecretPrincipal = { userId: 'admin', roles: ['ADMIN'] };
const MEMBER: SecretPrincipal = { userId: 'editor', roles: ['USER'] };
const STRANGER: SecretPrincipal = { userId: 'stranger', roles: ['USER'] };

/**
 * Прогон границы: guard вызывается внутри обработчика Hono (нужен `Context`),
 * наружу — только решение и текст ответа (проверка «значения нет в ответе»).
 */
async function runCheckConfig(
  opts: Partial<McpSecretGuardOptions> & { principal?: SecretPrincipal },
  config: McpServerConfig | null | undefined,
  consumer: SecretConsumer,
  previous?: McpSecretPreviousRefs,
): Promise<{ violation: McpSecretViolation | null; text: string }> {
  const guard = createMcpSecretGuard({
    resolvePrincipal: () => opts.principal ?? ADMIN,
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
    ...(opts.registry ? { registry: opts.registry } : {}),
    ...(opts.canEditProject ? { canEditProject: opts.canEditProject } : {}),
    ...(opts.authority ? { authority: opts.authority } : {}),
    ...(opts.messages ? { messages: opts.messages } : {}),
  });
  const app = new Hono();
  app.post('/mcp', async (c: Context) => {
    const violation = await guard.checkConfig(c, config, consumer, previous);
    return c.json({ violation });
  });
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.principal?.userId ?? 'admin'}` },
    body: JSON.stringify({}),
  });
  const text = await res.text();
  return { violation: (JSON.parse(text) as { violation: McpSecretViolation | null }).violation, text };
}

/** Конфиг записи со ссылкой `auth.kind='secret'` (PROP-145 шаг 2a). */
const authSecretConfig = (secretId: string, scope: 'instance' | 'project' = 'instance', projectId?: string): McpServerConfig => ({
  type: 'http',
  url: 'https://example.com/mcp',
  auth: {
    kind: 'secret',
    secretId,
    ...(scope === 'project' ? { scope: 'project' as const, projectId: projectId ?? 'p1' } : {}),
  },
});

/** Конфиг stdio-записи со ссылками `envSecrets` (PROP-145 шаг 3a). */
const envSecretsConfig = (
  envSecrets: Record<string, { secretId: string; scope?: 'instance' | 'project'; projectId?: string }>,
): McpServerConfig => ({ type: 'stdio', command: 'npx', envSecrets });

describe('createMcpSecretGuard: auth.kind=secret (PROP-145 шаг 2a)', () => {
  const instanceSecret = secretsPort({ vs_1: meta({ id: 'vs_1' }) });

  it('allow: ADMIN использует instance-секрет', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN },
      authSecretConfig('vs_1'),
      instanceConsumer,
    );
    expect(violation).toBeNull();
  });

  it('deny (no_grant): у USER нет права на instance-секрет', async () => {
    const { violation, text } = await runCheckConfig(
      { secrets: instanceSecret, principal: MEMBER },
      authSecretConfig('vs_1'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
    // Значение в решении/тексте появиться не может — граница его не читает.
    expect(text).not.toContain(SECRET_VALUE);
  });

  it('not_found: ссылка ведёт в несуществующую запись', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN },
      authSecretConfig('vs_missing'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_NOT_FOUND);
    expect(violation?.message).toContain('vs_missing');
  });

  it('scope_mismatch: instance-запись не использует проектный секрет', async () => {
    const secrets = secretsPort({ vs_p: meta({ id: 'vs_p', scope: 'project', projectId: 'p1' }) });
    const { violation } = await runCheckConfig(
      { secrets, principal: ADMIN },
      authSecretConfig('vs_p', 'project', 'p1'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_SCOPE_MISMATCH);
    expect(violation?.reason).toBe('scope_mismatch');
  });

  it('kind_unsupported: hash-запись необратима — подставить нельзя', async () => {
    const secrets = secretsPort({ vs_h: meta({ id: 'vs_h', kind: 'hash', revealable: false }) });
    const { violation } = await runCheckConfig(
      { secrets, principal: ADMIN },
      authSecretConfig('vs_h'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_KIND_UNSUPPORTED);
    expect(violation?.reason).toBe('hash_not_usable');
    expect(violation?.message).toContain('hash');
  });

  // ADR-151: в заголовки (auth.kind='secret') подставляются только token/basic:
  // text/kv там не имеют смысла (в заголовок нужна готовая строка аутентификации).
  it.each(['text', 'kv'] as const)(
    'kind_unsupported: %s-секрет нельзя подставить в заголовок',
    async (kind) => {
      const secrets = secretsPort({ vs_x: meta({ id: 'vs_x', kind }) });
      const { violation, text } = await runCheckConfig(
        { secrets, principal: ADMIN },
        authSecretConfig('vs_x'),
        instanceConsumer,
      );
      expect(violation?.code).toBe(MCP_SECRET_KIND_UNSUPPORTED);
      // Текст перечисляет места подстановки и объясняет, где вид допустим.
      expect(violation?.message).toContain('token и basic');
      expect(violation?.message).toContain('envSecrets');
      expect(violation?.message).toContain('text');
      expect(text).not.toContain(SECRET_VALUE);
    },
  );

  it('project-секрет своего проекта: право редактирования проекта даёт allow', async () => {
    const secrets = secretsPort({ vs_p: meta({ id: 'vs_p', scope: 'project', projectId: 'p1' }) });
    const allowed = await runCheckConfig(
      {
        secrets,
        principal: MEMBER,
        canEditProject: async (_c, projectId) => projectId === 'p1',
      },
      authSecretConfig('vs_p', 'project', 'p1'),
      projectConsumer('p1'),
    );
    expect(allowed.violation).toBeNull();
  });

  it('project-секрет чужого проекта: член другого проекта → no_grant', async () => {
    const secrets = secretsPort({ vs_p: meta({ id: 'vs_p', scope: 'project', projectId: 'p2' }) });
    const { violation } = await runCheckConfig(
      {
        secrets,
        principal: MEMBER,
        canEditProject: async (_c, projectId) => projectId === 'p1',
      },
      authSecretConfig('vs_p', 'project', 'p2'),
      projectConsumer('p2'),
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
  });

  it('fail-closed: порта секретов нет → отказ, а не «повезло»', async () => {
    const { violation } = await runCheckConfig(
      { principal: ADMIN },
      authSecretConfig('vs_1'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
  });

  it('fail-closed: резолвер права проекта не задан → проектный секрет недоступен', async () => {
    const secrets = secretsPort({ vs_p: meta({ id: 'vs_p', scope: 'project', projectId: 'p1' }) });
    const { violation } = await runCheckConfig(
      { secrets, principal: MEMBER },
      authSecretConfig('vs_p', 'project', 'p1'),
      projectConsumer('p1'),
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
  });

  it('fail-closed: резолвер права упал → отказ (RBAC недоступен)', async () => {
    const secrets = secretsPort({ vs_p: meta({ id: 'vs_p', scope: 'project', projectId: 'p1' }) });
    const { violation } = await runCheckConfig(
      {
        secrets,
        principal: MEMBER,
        canEditProject: async () => {
          throw new Error('rbac down');
        },
      },
      authSecretConfig('vs_p', 'project', 'p1'),
      projectConsumer('p1'),
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
  });

  it('ссылки нет (auth другого вида) — проверять нечего', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: STRANGER },
      { type: 'sse', url: 'https://example.com/mcp' },
      instanceConsumer,
    );
    expect(violation).toBeNull();
  });

  it('пустой/отсутствующий конфиг — проверять нечего', async () => {
    for (const config of [null, undefined, {} as McpServerConfig]) {
      const { violation } = await runCheckConfig(
        { secrets: instanceSecret, principal: STRANGER },
        config,
        instanceConsumer,
      );
      expect(violation).toBeNull();
    }
  });
});

describe('createMcpSecretGuard: повторная правка сохранённой ссылки (previous)', () => {
  const instanceSecret = secretsPort({ vs_1: meta({ id: 'vs_1' }) });

  it('та же ссылка auth уже сохранена в записи → повторной проверки нет', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: STRANGER },
      authSecretConfig('vs_1'),
      instanceConsumer,
      { authSecretId: 'vs_1' },
    );
    expect(violation).toBeNull();
  });

  it('ссылка изменилась → проверка запускается (отказ без права)', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: STRANGER },
      authSecretConfig('vs_1'),
      instanceConsumer,
      { authSecretId: 'vs_other' },
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
  });

  it('envSecrets: сохранённые id пропускаются, новая ссылка проверяется', async () => {
    const secrets = secretsPort({
      vs_old: meta({ id: 'vs_old' }),
      vs_new: meta({ id: 'vs_new' }),
    });
    const config = envSecretsConfig({
      OLD_TOKEN: { secretId: 'vs_old' },
      NEW_TOKEN: { secretId: 'vs_new' },
    });

    const skipped = await runCheckConfig(
      { secrets, principal: STRANGER },
      config,
      instanceConsumer,
      { envSecretIds: ['vs_old', 'vs_new'] },
    );
    expect(skipped.violation).toBeNull();

    const checked = await runCheckConfig(
      { secrets, principal: STRANGER },
      config,
      instanceConsumer,
      { envSecretIds: ['vs_old'] },
    );
    expect(checked.violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(checked.violation?.reason).toBe('no_grant');
  });
});

describe('createMcpSecretGuard: config.envSecrets (PROP-145 шаг 3a)', () => {
  const instanceSecret = secretsPort({ vs_1: meta({ id: 'vs_1' }) });

  it('allow: ADMIN использует instance-секрет переменной окружения', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN },
      envSecretsConfig({ GITEA_TOKEN: { secretId: 'vs_1' } }),
      instanceConsumer,
    );
    expect(violation).toBeNull();
  });

  it('deny: у USER нет права на instance-секрет переменной', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: MEMBER },
      envSecretsConfig({ GITEA_TOKEN: { secretId: 'vs_1' } }),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
  });

  it('not_found: переменная ссылается на несуществующую запись', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN },
      envSecretsConfig({ GITEA_TOKEN: { secretId: 'vs_missing' } }),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_NOT_FOUND);
  });

  it('scope_mismatch: instance-запись не берёт проектный секрет в env', async () => {
    const secrets = secretsPort({ vs_p: meta({ id: 'vs_p', scope: 'project', projectId: 'p1' }) });
    const { violation } = await runCheckConfig(
      { secrets, principal: ADMIN },
      envSecretsConfig({ GITEA_TOKEN: { secretId: 'vs_p', scope: 'project', projectId: 'p1' } }),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_SCOPE_MISMATCH);
  });

  it('kind_unsupported: hash-запись в env не подставляется', async () => {
    const secrets = secretsPort({ vs_h: meta({ id: 'vs_h', kind: 'hash', revealable: false }) });
    const { violation } = await runCheckConfig(
      { secrets, principal: ADMIN },
      envSecretsConfig({ GITEA_TOKEN: { secretId: 'vs_h' } }),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_KIND_UNSUPPORTED);
  });

  // ADR-151 (обновление 2026-11-26): `text` в envSecrets допустим (материал — как
  // есть). ADR-153 (волна C): `kv` тоже допустим — он раскрывается во все свои
  // ключи (имена переменных берутся из материала).

  it('allow: text-секрет в envSecrets', async () => {
    const secrets = secretsPort({ vs_text: meta({ id: 'vs_text', kind: 'text' }) });
    const { violation, text } = await runCheckConfig(
      { secrets, principal: ADMIN },
      envSecretsConfig({ CONFIG_DOC: { secretId: 'vs_text' } }),
      instanceConsumer,
    );
    expect(violation).toBeNull();
    expect(text).not.toContain(SECRET_VALUE);
  });

  it('allow: kv-секрет в envSecrets (все ключи → переменные, ADR-153)', async () => {
    const secrets = secretsPort({ vs_kv: meta({ id: 'vs_kv', kind: 'kv' }) });
    const { violation, text } = await runCheckConfig(
      { secrets, principal: ADMIN },
      envSecretsConfig({ ENV_BUNDLE: { secretId: 'vs_kv' } }),
      instanceConsumer,
    );
    expect(violation).toBeNull();
    expect(text).not.toContain(SECRET_VALUE);
  });

  it('kv в заголовках по-прежнему отказ (в заголовок идёт готовая строка auth)', async () => {
    const secrets = secretsPort({ vs_kv: meta({ id: 'vs_kv', kind: 'kv' }) });
    const { violation } = await runCheckConfig(
      { secrets, principal: ADMIN },
      authSecretConfig('vs_kv'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_KIND_UNSUPPORTED);
    expect(violation?.message).toContain('kv');
  });

  it('пустой envSecrets — проверять нечего', async () => {
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: STRANGER },
      envSecretsConfig({}),
      instanceConsumer,
    );
    expect(violation).toBeNull();
  });
});

describe('createMcpSecretGuard: Authority-слой сужает решение (фаза 5d)', () => {
  const instanceSecret = secretsPort({ vs_1: meta({ id: 'vs_1' }) });

  it('authority deny → MCP_SECRET_FORBIDDEN с причиной authority_denied', async () => {
    const authority: SecretUseAuthorityGate = () => ({ effect: 'deny', enforced: true });
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN, authority },
      authSecretConfig('vs_1'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('authority_denied');
    expect(violation?.message).not.toContain(SECRET_VALUE);
  });

  it('authority ask → отказ с причиной authority_approval_required', async () => {
    const authority: SecretUseAuthorityGate = () => ({ effect: 'ask', enforced: true });
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN, authority },
      authSecretConfig('vs_1'),
      instanceConsumer,
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('authority_approval_required');
  });

  it('режим наблюдения (enforced:false) решение не меняет', async () => {
    const authority: SecretUseAuthorityGate = () => ({ effect: 'deny', enforced: false });
    const { violation } = await runCheckConfig(
      { secrets: instanceSecret, principal: ADMIN, authority },
      authSecretConfig('vs_1'),
      instanceConsumer,
    );
    expect(violation).toBeNull();
  });
});

describe('createMcpSecretGuard: включение записей в проект (checkServers)', () => {
  const secrets = secretsPort({ vs_1: meta({ id: 'vs_1' }) });
  const registry = registryPort([
    {
      name: 'instance-with-secret',
      origin: 'instance',
      config: authSecretConfig('vs_1'),
    },
    { name: 'plain', origin: 'instance', config: { type: 'sse', url: 'https://example.com/mcp' } },
  ]);

  /** Прогон `checkServers` через обработчик Hono. */
  const runCheckServers = async (
    opts: Partial<McpSecretGuardOptions> & { principal?: SecretPrincipal },
    projectId: string,
    names: readonly string[],
  ): Promise<McpSecretViolation | null> => {
    const guard = createMcpSecretGuard({
      resolvePrincipal: () => opts.principal ?? ADMIN,
      ...(opts.canEditProject ? { canEditProject: opts.canEditProject } : {}),
      ...(opts.secrets ? { secrets: opts.secrets } : {}),
      ...(opts.registry ? { registry: opts.registry } : {}),
    });
    const app = new Hono();
    app.post('/project-mcp', async (c: Context) => c.json({
      violation: await guard.checkServers(c, projectId, names),
    }));
    const res = await app.request('/project-mcp', { method: 'POST', body: '{}' });
    return ((await res.json()) as { violation: McpSecretViolation | null }).violation;
  };

  it('allow: запись без секрета включается без проверки', async () => {
    const violation = await runCheckServers({ secrets, registry, principal: STRANGER }, 'p1', ['plain']);
    expect(violation).toBeNull();
  });

  it('deny: секрет instance-записи не выдан проекту (право проекта не при чём)', async () => {
    const violation = await runCheckServers(
      { secrets, registry, principal: MEMBER, canEditProject: async () => true },
      'p1',
      ['instance-with-secret'],
    );
    expect(violation?.code).toBe(MCP_SECRET_FORBIDDEN);
    expect(violation?.reason).toBe('no_grant');
  });

  it('allow: ADMIN включает запись с секретом', async () => {
    const violation = await runCheckServers({ secrets, registry, principal: ADMIN }, 'p1', ['instance-with-secret']);
    expect(violation).toBeNull();
  });

  it('неизвестное имя в списке — не предмет проверки (валидируется выше)', async () => {
    const violation = await runCheckServers({ secrets, registry, principal: STRANGER }, 'p1', ['no-such']);
    expect(violation).toBeNull();
  });

  it('fail-closed: нет реестра или порта секретов → пустая проверка (выше по роуту отказ)', async () => {
    expect(await runCheckServers({ secrets, principal: ADMIN }, 'p1', ['instance-with-secret'])).toBeNull();
    expect(await runCheckServers({ registry, principal: ADMIN }, 'p1', ['instance-with-secret'])).toBeNull();
    expect(await runCheckServers({ secrets, registry, principal: ADMIN }, 'p1', [])).toBeNull();
  });

  it('pending-секрет (без значения) → MCP_SECRET_NOT_INITIALIZED, значение не читается', async () => {
    const secrets = secretsPort({
      'sec_pending': meta({ id: 'sec_pending', initialized: false, state: 'pending', mask: '' }),
    });
    const { violation, text } = await runCheckConfig(
      { secrets },
      authSecretConfig('sec_pending'),
      instanceConsumer,
    );
    expect(violation?.code).toBe('MCP_SECRET_NOT_INITIALIZED');
    expect(text).not.toContain(SECRET_VALUE);
  });

  it('revoked-секрет → MCP_SECRET_REVOKED', async () => {
    const secrets = secretsPort({
      'sec_revoked': meta({ id: 'sec_revoked', revokedAt: '2026-01-01T00:00:00.000Z', state: 'revoked' }),
    });
    const { violation } = await runCheckConfig(
      { secrets },
      authSecretConfig('sec_revoked'),
      instanceConsumer,
    );
    expect(violation?.code).toBe('MCP_SECRET_REVOKED');
  });
});
