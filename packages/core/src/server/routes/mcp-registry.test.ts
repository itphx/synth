/**
 * ADR-071 §2.5: единый реестр MCP-серверов — core-фабрика HTTP-контура.
 *
 * Тест проверяет **core-дефолты** guard'ов (standalone-инстанс: локальный
 * пользователь — `ADMIN`; service-key — со scope'ами). Managed-специфика
 * (backend-guard'ы, i18n) покрыта в `packages/backend/src/routes/mcp-registry.test.ts`
 * — реализация там и здесь одна (core-фабрика).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCP_REDACTED_VALUE, type McpServerConfig, type McpNetworkPolicy } from '@itphx/synth-shared';
import {
  McpRegistryStore,
  MemoryExternalCredentialRepository,
  MemorySecurityAuditRepository,
  MemoryVaultSecretRepository,
} from '../../index.js';
import type { McpManager } from '../../engine/mcp/index.js';
import type { ToolRegistry } from '../../engine/tools/index.js';
import type { SessionManager } from '../../sessions/manager.js';
import { createMcpRegistryRoutes } from './mcp-registry.js';

interface MockUser {
  id: string;
  username: string;
  roles: string[];
}

const USERS: Record<string, MockUser> = {
  admin: { id: 'admin', username: 'admin', roles: ['ADMIN'] },
  dev: { id: 'developer', username: 'developer', roles: ['USER'] },
  other: { id: 'other', username: 'other', roles: ['USER'] },
  local: { id: 'local', username: 'local', roles: ['ADMIN'] },
};

/** service-key (ADR-052): синтетический пользователь + scope'ы. */
const SERVICE_KEYS: Record<string, { user: MockUser; scopes: string[] }> = {
  'svc-scope': {
    user: { id: 'service:svc1', username: 'installer', roles: ['USER'] },
    scopes: ['addons:install'],
  },
  'svc-noscope': {
    user: { id: 'service:svc2', username: 'installer', roles: ['USER'] },
    scopes: [],
  },
};

function resolveAuth(header: string | undefined): { user: MockUser; scopes?: string[] } | null {
  const token = header?.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const svc = SERVICE_KEYS[token];
  if (svc) return { user: svc.user, scopes: svc.scopes };
  const user = USERS[token];
  return user ? { user } : null;
}

/** Auth-контракт фабрики: `requireAuth` + дефолтная проверка роли ADMIN. */
function createMockAuth() {
  return {
    requireAuth: async (c: Context, next: Next) => {
      const auth = resolveAuth(c.req.header('Authorization'));
      if (!auth) {
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
      }
      c.set('user', auth.user);
      if (auth.scopes) {
        c.set('serviceKey', {
          keyId: auth.user.id,
          label: auth.user.username,
          roles: auth.user.roles,
          scopes: auth.scopes,
        });
      }
      await next();
    },
  };
}

function createMockMcpManager() {
  return {
    setConfig: vi.fn(),
    setServerOrigins: vi.fn(),
    // PROP-146: карта скоупов записей реестра (синхронизация менеджера).
    setServerScopeIds: vi.fn(),
    setServerTrusts: vi.fn(),
    setServerAuthors: vi.fn(),
    setServerCreatedAts: vi.fn(),
    setDefaultServers: vi.fn(),
    setServerSystemEnabled: vi.fn(),
    disconnectServer: vi.fn(async () => {}),
    connectServer: vi.fn(async () => {}),
    refreshServer: vi.fn(async () => {}),
    getConfiguredServers: vi.fn(() => []),
    getConfig: vi.fn(() => ({})),
    getServerTools: vi.fn((): Array<{ name: string }> => []),
    getServerStatus: vi.fn(() => 'connected'),
    probeServer: vi.fn(async () => []),
  };
}

const PUBLIC_IP = '93.184.216.34';
const httpConfig = (url = `http://${PUBLIC_IP}/mcp`): McpServerConfig => ({ type: 'sse', url });
const stdioConfig = (): McpServerConfig => ({ type: 'stdio', command: 'node', args: ['s.js'] });

describe('createMcpRegistryRoutes (core)', () => {
  let registry: McpRegistryStore;
  let credentials: MemoryExternalCredentialRepository;
  let tmpDir: string;
  let mcpManager: ReturnType<typeof createMockMcpManager>;
  let policy: McpNetworkPolicy;

  /** Тестовый проект: проектные записи реестра (PROP-146). */
  const PROJECT_ID = 'p1';

  /**
   * `policyOverride` — политика сети для теста; `undefined` — дефолт (deny),
   * `null` — политики нет (проверка сети не применяется).
   *
   * `access` — RBAC проектных записей (PROP-146): без него фабрика работает в
   * standalone-режиме (право не сужается), с ним — модель матрицы доступа.
   */
  function makeApp(
    policyOverride?: McpNetworkPolicy | null,
    withCredentials = true,
    access?: {
      canEditProject?: (c: Context, projectId: string) => boolean;
      canReadProject?: (c: Context, projectId: string) => boolean;
    },
    secrets?: MemoryVaultSecretRepository,
  ) {
    const app = new Hono();
    // В standalone контекст ставит `requireAuth`; в тест-харнесе (роуты
    // монтируются напрямую) воспроизводим его для guard'ов, читающих
    // `user`/`serviceKey`.
    app.use('*', async (c: Context, next: Next) => {
      const auth = resolveAuth(c.req.header('Authorization'));
      if (auth) {
        c.set('user', auth.user);
        if (auth.scopes) {
          c.set('serviceKey', {
            keyId: auth.user.id,
            label: auth.user.username,
            roles: auth.user.roles,
            scopes: auth.scopes,
          });
        }
      }
      await next();
    });
    const routes = createMcpRegistryRoutes(
      createMockAuth(),
      mcpManager as unknown as McpManager,
      null,
      {
        registry,
        networkPolicy: policyOverride === undefined ? policy : (policyOverride ?? undefined),
        ...(withCredentials ? { credentials } : {}),
        // PROP-145: порт секретов — право использовать секрет vault на границе.
        ...(secrets ? { secrets } : {}),
        ...(access?.canEditProject ? { canEditProject: async (c: Context, id: string) => access.canEditProject!(c, id) } : {}),
        ...(access?.canReadProject ? { canReadProject: async (c: Context, id: string) => access.canReadProject!(c, id) } : {}),
      },
    );
    app.route('/api/v2/mcp', routes);
    return app;
  }

  function postRegistry(token: string, body: unknown) {
    return makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-mcp-registry-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    credentials = new MemoryExternalCredentialRepository();
    mcpManager = createMockMcpManager();
    policy = { mode: 'deny', list: ['10.0.0.0/8', '127.0.0.0/8'] };
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  // ── CRUD реестра ──────────────────────────────────────────────────────────

  it('GET /registry требует аутентификации', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry');
    expect(res.status).toBe(401);
  });

  it('GET /registry возвращает список записей (instance виден всем)', async () => {
    await registry.add({ name: 'srv', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const res = await makeApp().request('/api/v2/mcp/registry', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { entries: Array<{ name: string; origin: string; trust: string }> };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]!.name).toBe('srv');
    expect(body.entries[0]!.origin).toBe('instance');
    expect(body.entries[0]!.trust).toBe('builtin');
  });

  it('POST /registry: проектный HTTP-сервер создаёт участник проекта, автор фиксируется', async () => {
    const res = await postRegistry('dev', {
      name: 'project-http',
      config: httpConfig(),
      origin: 'project',
      projectId: PROJECT_ID,
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as {
      origin: string;
      scopeId: string | null;
      trust: string;
      author: { userId: string };
    };
    expect(entry.origin).toBe('project');
    expect(entry.scopeId).toBe(PROJECT_ID);
    expect(entry.trust).toBe('community');
    expect(entry.author.userId).toBe('developer');
    // Менеджер перечитал карты реестра (источник истины).
    expect(mcpManager.setConfig).toHaveBeenCalled();
  });

  it('POST /registry: невалидное тело → 400', async () => {
    const res = await postRegistry('dev', { name: '', config: {} });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('POST /registry: дубликат имени → 409', async () => {
    await registry.add({ name: 'dup', config: httpConfig(), origin: 'instance' });
    const res = await postRegistry('dev', {
      name: 'dup',
      config: httpConfig(),
      origin: 'project',
      projectId: PROJECT_ID,
    });
    expect(res.status).toBe(409);
  });

  it('POST /registry: remoteMode=tools → 201 и сохраняется в записи', async () => {
    const res = await postRegistry('dev', {
      name: 'srv-tools',
      config: httpConfig(),
      origin: 'project',
      projectId: PROJECT_ID,
      remoteMode: 'tools',
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { id: string; remoteMode: string };
    expect(entry.remoteMode).toBe('tools');
    expect((await registry.get(entry.id))?.remoteMode).toBe('tools');
  });

  it('PUT /registry/:id: участник проекта обновляет проектную запись', async () => {
    const entry = await registry.add({
      name: 'mine',
      config: httpConfig(),
      origin: 'project',
      scopeId: PROJECT_ID,
      author: { userId: 'developer', username: 'developer' },
      trust: 'community',
    });
    const res = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(res.status).toBe(200);
    const updated = await res.json() as { enabledByDefault: boolean };
    expect(updated.enabledByDefault).toBe(true);
  });

  it('PUT /registry/:id: instance-запись — только ADMIN (авторство прав не даёт)', async () => {
    const entry = await registry.add({
      name: 'shared',
      config: httpConfig(),
      origin: 'instance',
      trust: 'builtin',
      author: { userId: 'developer', username: 'developer' },
    });
    // PROP-146: автор instance-записи без ADMIN → 403 (изменение поведения:
    // после миграции `user` → `instance` авторство больше не даёт управления).
    const author = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(author.status).toBe(403);

    const foreign = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer other', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(foreign.status).toBe(403);

    const allowed = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(allowed.status).toBe(200);
  });

  it('PUT /registry/:id: не найдено → 404', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry/missing', {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(res.status).toBe(404);
  });

  it('DELETE /registry/:id: участник проекта удаляет проектную запись, чужой → 403', async () => {
    const entry = await registry.add({
      name: 'mine',
      config: httpConfig(),
      origin: 'project',
      scopeId: PROJECT_ID,
      author: { userId: 'developer', username: 'developer' },
      trust: 'community',
    });
    // RBAC проекта: право редактирования есть только у `developer` на `p1`.
    const app = makeApp(undefined, true, {
      canEditProject: (c, projectId) => {
        const user = c.get('user') as { id?: string } | undefined;
        return projectId === PROJECT_ID && user?.id === 'developer';
      },
    });
    const forbidden = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer other' },
    });
    expect(forbidden.status).toBe(403);

    const ok = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer dev' },
    });
    expect(ok.status).toBe(200);
    expect(await registry.get(entry.id)).toBeNull();
    expect(mcpManager.disconnectServer).toHaveBeenCalledWith('mine');
  });

  it('DELETE /registry/:id: не найдено → 404', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry/missing', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer admin' },
    });
    expect(res.status).toBe(404);
  });

  // ── origin / trust ────────────────────────────────────────────────────────

  it('POST /registry: stdio не-админом → 403', async () => {
    const res = await postRegistry('dev', { name: 'bad-stdio', config: stdioConfig() });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('POST /registry: stdio админом → 201 instance/builtin', async () => {
    const res = await postRegistry('admin', { name: 'sys-stdio', config: stdioConfig(), enabledByDefault: true });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string; trust: string; enabledByDefault: boolean };
    expect(entry.origin).toBe('instance');
    expect(entry.trust).toBe('builtin');
    expect(entry.enabledByDefault).toBe(true);
  });

  it('POST /registry: не-админ с origin:"instance" → 403 (общую запись заводит ADMIN)', async () => {
    const res = await postRegistry('dev', {
      name: 'dev-wants-instance',
      config: httpConfig(),
      origin: 'instance',
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(await registry.getByName('dev-wants-instance')).toBeNull();
  });

  it('POST /registry: не-админ без projectId → 400 (проектного контекста нет)', async () => {
    const res = await postRegistry('dev', { name: 'no-project', config: httpConfig() });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(await registry.getByName('no-project')).toBeNull();
  });

  it('POST /registry: origin:"project" без projectId → 400', async () => {
    const res = await postRegistry('dev', {
      name: 'no-project-id',
      config: httpConfig(),
      origin: 'project',
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('POST /registry: stdio в проекте → 403 MCP_PROJECT_STDIO_FORBIDDEN', async () => {
    const res = await postRegistry('admin', {
      name: 'project-stdio',
      config: stdioConfig(),
      origin: 'project',
      projectId: PROJECT_ID,
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('MCP_PROJECT_STDIO_FORBIDDEN');
    expect(await registry.getByName('project-stdio')).toBeNull();
  });

  it('POST /registry: проектная запись без права на проект → 403', async () => {
    const res = await makeApp(undefined, true, {
      canEditProject: (_c, projectId) => projectId === PROJECT_ID,
    }).request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'foreign-project', config: httpConfig(), origin: 'project', projectId: 'p2' }),
    });
    expect(res.status).toBe(403);
    expect(await registry.getByName('foreign-project')).toBeNull();
  });

  it('GET /registry: проектная запись чужого проекта не видна', async () => {
    await registry.add({
      name: 'own-project',
      config: httpConfig(),
      origin: 'project',
      scopeId: PROJECT_ID,
    });
    await registry.add({
      name: 'foreign-project',
      config: httpConfig(),
      origin: 'project',
      scopeId: 'p2',
    });
    await registry.add({ name: 'shared', config: httpConfig(), origin: 'instance' });

    const res = await makeApp(undefined, true, {
      canReadProject: (_c, projectId) => projectId === PROJECT_ID,
    }).request('/api/v2/mcp/registry', { headers: { Authorization: 'Bearer dev' } });
    expect(res.status).toBe(200);
    const body = await res.json() as { entries: Array<{ name: string }> };
    expect(body.entries.map((e) => e.name).sort()).toEqual(['own-project', 'shared']);
  });

  it('GET /servers/:name: проектная запись чужого проекта → 404 (не 403)', async () => {
    await registry.add({
      name: 'foreign-project',
      config: httpConfig(),
      origin: 'project',
      scopeId: 'p2',
    });
    const app = makeApp(undefined, true, { canReadProject: (_c, projectId) => projectId === PROJECT_ID });
    const get = await app.request('/api/v2/mcp/servers/foreign-project', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(get.status).toBe(404);
    const tools = await app.request('/api/v2/mcp/servers/foreign-project/tools', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(tools.status).toBe(404);
  });

  it('PUT/DELETE проектной записи без права на проект → 403', async () => {
    const entry = await registry.add({
      name: 'foreign-project',
      config: httpConfig(),
      origin: 'project',
      scopeId: 'p2',
      author: { userId: 'developer', username: 'developer' },
    });
    const app = makeApp(undefined, true, { canEditProject: (_c, projectId) => projectId === PROJECT_ID });
    const put = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(put.status).toBe(403);
    const del = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer dev' },
    });
    expect(del.status).toBe(403);
    expect(await registry.get(entry.id)).not.toBeNull();
  });

  it('PUT /registry/:id: stdio у проектной записи → 403 MCP_PROJECT_STDIO_FORBIDDEN', async () => {
    const entry = await registry.add({
      name: 'project-http',
      config: httpConfig(),
      origin: 'project',
      scopeId: PROJECT_ID,
      author: { userId: 'developer', username: 'developer' },
    });
    const res = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: stdioConfig() }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('MCP_PROJECT_STDIO_FORBIDDEN');
  });

  it('POST /registry: installer-ключ (scope addons:install) создаёт instance-запись', async () => {
    const res = await postRegistry('svc-scope', { name: 'installer-http', config: httpConfig() });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string; trust: string; author: { userId: string } };
    expect(entry.origin).toBe('instance');
    expect(entry.trust).toBe('builtin');
    expect(entry.author.userId).toBe('service:svc1');
  });

  it('POST /registry: service-key без scope → 403 SCOPE_REQUIRED', async () => {
    const res = await postRegistry('svc-noscope', { name: 'no-scope', config: httpConfig() });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SCOPE_REQUIRED');
  });

  // ── ADR-105 Ф3: plaintext-секрет в заголовках запрещён ───────────────────

  describe('ADR-105 Ф3: запрет plaintext-секрета в заголовках', () => {
    const SECRET = 'Bearer super-secret-token';
    const secretConfig = (): McpServerConfig => ({
      type: 'sse',
      url: `http://${PUBLIC_IP}/mcp`,
      headers: { Authorization: SECRET },
    });

    it('POST /registry с секретом → 400 MCP_SECRET_HEADER_FORBIDDEN, запись не создана', async () => {
      const res = await postRegistry('admin', { name: 'srv-secret', config: secretConfig() });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
      expect(body.error.message).not.toContain(SECRET);
      expect(await registry.getByName('srv-secret')).toBeNull();
    });

    it('PUT /registry/:id с секретом → 400, запись не изменена', async () => {
      const entry = await registry.add({
        name: 'srv-plain',
        config: httpConfig(),
        origin: 'instance',
        trust: 'builtin',
        author: { userId: 'admin', username: 'admin' },
      });
      const res = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: secretConfig() }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
      expect((await registry.get(entry.id))?.config.headers).toBeUndefined();
    });
  });

  // ── PROP-145: секрет vault в коннекторе ──────────────────────────────────

  describe('PROP-145: секрет vault в коннекторе', () => {
    /** Фиктивное значение: проверяем, что оно не попадает в ответы. */
    const SECRET_VALUE = 'test-token-123';

    let vault: MemoryVaultSecretRepository;

    beforeEach(() => {
      vault = new MemoryVaultSecretRepository();
    });

    /** Ссылка на instance-секрет в конфиге коннектора. */
    const instanceSecretAuth = (secretId: string) => ({ kind: 'secret' as const, secretId });

    /** Ссылка на проектный секрет проекта `PROJECT_ID`. */
    const projectSecretAuth = (secretId: string) => ({
      kind: 'secret' as const,
      secretId,
      scope: 'project' as const,
      projectId: PROJECT_ID,
    });

    /** Instance-секрет в vault. */
    async function createInstanceSecret(
      kind: 'token' | 'hash' | 'oauth2' = 'token',
    ): Promise<string> {
      const created = await vault.create({
        name: `instance-${kind}`,
        scope: 'instance',
        kind,
        value: SECRET_VALUE,
        createdBy: null,
      });
      return created.id;
    }

    /** Проектный секрет проекта `PROJECT_ID`. */
    async function createProjectSecret(): Promise<string> {
      const created = await vault.create({
        name: 'project-token',
        scope: 'project',
        projectId: PROJECT_ID,
        kind: 'token',
        value: SECRET_VALUE,
        createdBy: 'admin',
      });
      return created.id;
    }

    /** POST /registry с телом и токеном пользователя (порт секретов — `vault`). */
    function postRegistryAs(token: string, body: unknown) {
      return makeApp(null, true, undefined, vault).request('/api/v2/mcp/registry', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('секрета нет → 404 MCP_SECRET_NOT_FOUND, запись не создана', async () => {
      const res = await postRegistryAs('admin', {
        name: 'srv-missing-secret',
        config: { ...httpConfig(), auth: instanceSecretAuth('sec_missing') },
      });

      expect(res.status).toBe(404);
      const body = await res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('MCP_SECRET_NOT_FOUND');
      expect(body.error.message).toContain('sec_missing');
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
      expect(await registry.getByName('srv-missing-secret')).toBeNull();
    });

    it('instance-запись + проектный секрет → 403 MCP_SECRET_SCOPE_MISMATCH', async () => {
      const secretId = await createProjectSecret();
      const res = await postRegistryAs('admin', {
        name: 'srv-scope',
        origin: 'instance',
        config: { ...httpConfig(), auth: projectSecretAuth(secretId) },
      });

      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string; message: string; reason?: string } };
      expect(body.error.code).toBe('MCP_SECRET_SCOPE_MISMATCH');
      expect(body.error.reason).toBe('scope_mismatch');
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
      expect(await registry.getByName('srv-scope')).toBeNull();
    });

    it('проектная запись + instance-секрет без ADMIN → 403 MCP_SECRET_FORBIDDEN (no_grant)', async () => {
      const secretId = await createInstanceSecret();
      const res = await postRegistryAs('dev', {
        name: 'srv-instance-secret',
        origin: 'project',
        projectId: PROJECT_ID,
        config: { ...httpConfig(), auth: instanceSecretAuth(secretId) },
      });

      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string; reason?: string } };
      expect(body.error.code).toBe('MCP_SECRET_FORBIDDEN');
      expect(body.error.reason).toBe('no_grant');
      expect(await registry.getByName('srv-instance-secret')).toBeNull();
    });

    it('право на проект есть, а резолвер секрета ответил false → 403 MCP_SECRET_FORBIDDEN', async () => {
      const secretId = await createProjectSecret();
      // Эмулируем разные ответы: граница записи проект пропускает (1-й вызов),
      // а решение о секрете получает false (2-й вызов) — так проверяется именно
      // маппинг отказа шва, а не отказ проектного guard'а.
      let calls = 0;
      const app = makeApp(null, true, {
        canEditProject: () => {
          calls += 1;
          return calls === 1;
        },
      }, vault);

      const res = await app.request('/api/v2/mcp/registry', {
        method: 'POST',
        // Не-ADMIN: сквозной доступ роли не срабатывает, решение принимает
        // резолвер права проекта (в отличие от ADMIN-случая, где шов даёт allow).
        headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'srv-project-secret-denied',
          origin: 'project',
          projectId: PROJECT_ID,
          config: { ...httpConfig(), auth: projectSecretAuth(secretId) },
        }),
      });

      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string; reason?: string } };
      expect(body.error.code).toBe('MCP_SECRET_FORBIDDEN');
      expect(body.error.reason).toBe('no_grant');
      expect(await registry.getByName('srv-project-secret-denied')).toBeNull();
    });

    it('проектная запись + проектный секрет своего проекта → 201 (ссылка, без значения)', async () => {
      const secretId = await createProjectSecret();
      const app = makeApp(null, true, { canEditProject: () => true }, vault);
      const res = await app.request('/api/v2/mcp/registry', {
        method: 'POST',
        headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'srv-project-secret',
          origin: 'project',
          projectId: PROJECT_ID,
          config: { ...httpConfig(), auth: projectSecretAuth(secretId) },
        }),
      });

      expect(res.status).toBe(201);
      const body = await res.json() as { config: { auth?: { kind: string; secretId: string } } };
      // В записи остаётся ссылка: значения секрета в ответе и в реестре нет.
      expect(body.config.auth).toEqual(projectSecretAuth(secretId));
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
      const stored = await registry.getByName('srv-project-secret');
      expect(stored?.config.auth).toEqual(projectSecretAuth(secretId));
      expect(JSON.stringify(stored)).not.toContain(SECRET_VALUE);
    });

    it('instance-запись + instance-секрет (ADMIN) → 201', async () => {
      const secretId = await createInstanceSecret();
      const res = await postRegistryAs('admin', {
        name: 'srv-instance-secret-ok',
        origin: 'instance',
        config: { ...httpConfig(), auth: instanceSecretAuth(secretId) },
      });
      expect(res.status).toBe(201);
      const body = await res.json() as { config: { auth?: { kind: string; secretId: string } } };
      expect(body.config.auth).toEqual(instanceSecretAuth(secretId));
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    });

    it('без порта секретов ссылка на секрет запрещена (fail-closed) → 403', async () => {
      // `secrets` не передан: проверить право нечем — запись не создаётся.
      const noPort = await makeApp(null, true).request('/api/v2/mcp/registry', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'srv-no-vault',
          config: { ...httpConfig(), auth: instanceSecretAuth('sec_1') },
        }),
      });

      expect(noPort.status).toBe(403);
      const body = await noPort.json() as { error: { code: string; reason?: string } };
      expect(body.error.code).toBe('MCP_SECRET_FORBIDDEN');
      expect(body.error.reason).toBe('no_grant');
      expect(await registry.getByName('srv-no-vault')).toBeNull();
    });

    it('вид hash не подставляется → 403 MCP_SECRET_KIND_UNSUPPORTED', async () => {
      const secretId = await createInstanceSecret('hash');
      const res = await postRegistryAs('admin', {
        name: 'srv-hash',
        origin: 'instance',
        config: { ...httpConfig(), auth: instanceSecretAuth(secretId) },
      });

      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string; message: string; reason?: string } };
      expect(body.error.code).toBe('MCP_SECRET_KIND_UNSUPPORTED');
      expect(body.error.reason).toBe('hash_not_usable');
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    });

    it('истёкший секрет → 403 MCP_SECRET_FORBIDDEN с reason=expired', async () => {
      const created = await vault.create({
        name: 'expired-token',
        scope: 'instance',
        kind: 'token',
        value: SECRET_VALUE,
        createdBy: null,
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      const res = await postRegistryAs('admin', {
        name: 'srv-expired',
        origin: 'instance',
        config: { ...httpConfig(), auth: instanceSecretAuth(created.id) },
      });

      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string; reason?: string } };
      expect(body.error.code).toBe('MCP_SECRET_FORBIDDEN');
      expect(body.error.reason).toBe('expired');
    });

    it("scope:'project' без projectId → 400 MCP_SECRET_SCOPE_REQUIRED", async () => {
      const res = await postRegistryAs('dev', {
        name: 'srv-scope-required',
        origin: 'project',
        projectId: PROJECT_ID,
        config: {
          ...httpConfig(),
          auth: { kind: 'secret', secretId: 'sec_1', scope: 'project' },
        },
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('MCP_SECRET_SCOPE_REQUIRED');
      expect(body.error.message).toContain('projectId');
      expect(await registry.getByName('srv-scope-required')).toBeNull();
    });

    it('регрессия: plaintext Authorization в headers по-прежнему 400 MCP_SECRET_HEADER_FORBIDDEN', async () => {
      const secretId = await createInstanceSecret();
      const res = await postRegistryAs('admin', {
        name: 'srv-plain-and-secret',
        origin: 'instance',
        config: {
          ...httpConfig(),
          headers: { Authorization: `Bearer ${SECRET_VALUE}` },
          auth: instanceSecretAuth(secretId),
        },
      });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
      // В тексте ошибки — только имя заголовка, значений нет.
      expect(body.error.message).toContain('Authorization');
      expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    });

    it('PUT /registry/:id со ссылкой на чужой секрет → 403, конфиг не изменён', async () => {
      const entry = await registry.add({
        name: 'srv-update-secret',
        config: httpConfig(),
        origin: 'instance',
        trust: 'builtin',
      });

      const res = await makeApp(null, true, undefined, vault).request(
        `/api/v2/mcp/registry/${entry.id}`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: { ...httpConfig(), auth: instanceSecretAuth('sec_missing') },
          }),
        },
      );

      expect(res.status).toBe(404);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('MCP_SECRET_NOT_FOUND');
      expect((await registry.get(entry.id))?.config.auth).toBeUndefined();
    });

    it('PUT /registry/:id: повторная правка той же ссылки не требует секрета (право проверено при записи)', async () => {
      const secretId = await createInstanceSecret();
      const app = makeApp(null, true, undefined, vault);
      const created = await app.request('/api/v2/mcp/registry', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'srv-same-secret',
          origin: 'instance',
          config: { ...httpConfig(), auth: instanceSecretAuth(secretId) },
        }),
      });
      expect(created.status).toBe(201);
      const entry = await created.json() as { id: string };

      // Секрет удалён из vault, но запись правит **тот же** `secretId`:
      // проверка права не повторяется (иначе UI не смог бы переименовать сервер).
      await vault.remove({ scope: 'instance', projectId: null }, secretId);
      const updated = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { ...httpConfig(), auth: instanceSecretAuth(secretId) },
        }),
      });
      expect(updated.status).toBe(200);

      // Смена ссылки на другой (несуществующий) секрет — проверяется заново.
      const replaced = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { ...httpConfig(), auth: instanceSecretAuth('sec_other') },
        }),
      });
      expect(replaced.status).toBe(404);
    });

    it('GET /registry отдаёт ссылку на секрет, но не значение', async () => {
      const secretId = await createInstanceSecret();
      await postRegistryAs('admin', {
        name: 'srv-list',
        origin: 'instance',
        config: { ...httpConfig(), auth: instanceSecretAuth(secretId) },
      });

      const res = await makeApp(null, true, undefined, vault).request('/api/v2/mcp/registry', {
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain(secretId);
      expect(text).not.toContain(SECRET_VALUE);
    });
  });

  // ── ADR-071 §2.3.1: сетевая политика ──────────────────────────────────────

  it('POST /registry: приватный HTTP при deny → 400 NETWORK_POLICY_VIOLATION', async () => {
    // PROP-146: пользовательская запись — проектная; политика сети к ней
    // применяется (`checkNetwork` проектные записи не пропускает).
    const res = await postRegistry('dev', {
      name: 'private',
      config: httpConfig('http://10.0.0.5/mcp'),
      origin: 'project',
      projectId: PROJECT_ID,
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('NETWORK_POLICY_VIOLATION');
    expect(body.error.message).toContain('10.0.0.5');
  });

  it('POST /registry: приватный HTTP разрешён при allow-политике', async () => {
    const app = makeApp({ mode: 'allow', list: ['10.0.0.0/8'] });
    const res = await app.request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'private-ok',
        config: httpConfig('http://10.0.0.5/mcp'),
        origin: 'project',
        projectId: PROJECT_ID,
      }),
    });
    expect(res.status).toBe(201);
  });

  it('POST /registry: instance-origin (ADMIN) не блокируется сетевой политикой', async () => {
    const res = await postRegistry('admin', {
      name: 'internal',
      config: httpConfig('http://10.0.0.5/mcp'),
      origin: 'instance',
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string };
    expect(entry.origin).toBe('instance');
  });

  // ── ADR-105 Ф3: право привязки внешнего доступа ──────────────────────────

  it('POST /registry: привязка несуществующего доступа → 404, запись не создана', async () => {
    const res = await postRegistry('dev', {
      name: 'cred-missing',
      config: { type: 'http', url: 'https://api.example.com/mcp', auth: { kind: 'credential', credentialId: 'nope' } },
    });
    expect(res.status).toBe(404);
    expect(await registry.getByName('cred-missing')).toBeNull();
  });

  it('POST /registry: чужой доступ → 403', async () => {
    await credentials.create({
      provider: 'github',
      clientId: 'client-1',
      accessToken: 'token-secret',
      createdBy: 'developer',
      id: 'cred-other',
      owner: { kind: 'user', id: 'other' },
    });
    const res = await postRegistry('dev', {
      name: 'cred-foreign',
      config: { type: 'http', url: 'https://api.example.com/mcp', auth: { kind: 'credential', credentialId: 'cred-other' } },
    });
    expect(res.status).toBe(403);
    expect(await registry.getByName('cred-foreign')).toBeNull();
  });

  it('POST /registry: свой доступ → 201', async () => {
    await credentials.create({
      provider: 'github',
      clientId: 'client-1',
      accessToken: 'token-secret',
      createdBy: 'developer',
      id: 'cred-self',
      owner: { kind: 'user', id: 'developer' },
    });
    const res = await makeApp(null).request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'cred-self',
        config: { type: 'http', url: 'https://api.example.com/mcp', auth: { kind: 'credential', credentialId: 'cred-self' } },
        origin: 'project',
        projectId: PROJECT_ID,
      }),
    });
    expect(res.status).toBe(201);
  });

  it('POST /registry: без порта доступов привязка запрещена (fail-closed) → 403', async () => {
    const app = makeApp(null, false);
    const res = await app.request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'cred-noport',
        config: { type: 'http', url: 'https://api.example.com/mcp', auth: { kind: 'credential', credentialId: 'cred-self' } },
      }),
    });
    expect(res.status).toBe(403);
  });

  // ── Legacy `/servers*` (адаптеры над реестром) ───────────────────────────

  it('GET /servers отдаёт записи реестра', async () => {
    await registry.add({ name: 'legacy-a', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const res = await makeApp().request('/api/v2/mcp/servers', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, { name: string }>;
    expect(body['legacy-a']?.name).toBe('legacy-a');
  });

  it('POST /servers: не-админом → 403 (core-дефолт requireAdmin)', async () => {
    const res = await makeApp().request('/api/v2/mcp/servers', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'legacy-add', config: httpConfig() }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('POST /servers: админом → 201 instance-запись', async () => {
    const res = await makeApp().request('/api/v2/mcp/servers', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'legacy-add', config: httpConfig() }),
    });
    expect(res.status).toBe(201);
    const entry = await registry.getByName('legacy-add');
    expect(entry?.origin).toBe('instance');
    expect(entry?.trust).toBe('builtin');
  });

  it('DELETE /servers/:name: service-key без scope → 403 SCOPE_REQUIRED', async () => {
    await registry.add({ name: 'srv-x', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const res = await makeApp().request('/api/v2/mcp/servers/srv-x', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer svc-noscope' },
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SCOPE_REQUIRED');
  });

  it('DELETE /servers/:name: installer-ключ со scope → 200', async () => {
    await registry.add({ name: 'srv-ops', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const res = await makeApp().request('/api/v2/mcp/servers/srv-ops', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer svc-scope' },
    });
    expect(res.status).toBe(200);
    expect(await registry.getByName('srv-ops')).toBeNull();
  });
});

describe('createMcpRegistryRoutes: session-owner guard (legacy /session/:id)', () => {
  let registry: McpRegistryStore;
  let tmpDir: string;
  let mcpManager: ReturnType<typeof createMockMcpManager>;
  let sessions: Map<string, {
    id: string;
    ownerId: string;
    /** PROP-146: проект сессии — по нему отбираются проектные записи реестра. */
    projectId?: string;
    settings: Record<string, unknown>;
    updatedAt: string;
  }>;

  function makeApp() {
    const app = new Hono();
    app.use('*', async (c: Context, next: Next) => {
      const auth = resolveAuth(c.req.header('Authorization'));
      if (auth) c.set('user', auth.user);
      await next();
    });
    const sessionManager = {
      getSession: async (id: string) => (sessions.get(id) ?? null),
      // ADR-148: legacy-роуты `/mcp/session/:id` читают метаданные (guard +
      // `settings`) — в фейке это та же запись (истории в ней нет).
      getSessionMeta: async (id: string) => (sessions.get(id) ?? null),
      saveSession: async (session: { id: string; ownerId: string; settings: Record<string, unknown> }) => {
        sessions.set(session.id, session as never);
      },
      // Порт: точечная правка метаданных (история/очередь не трогаются).
      mutateMeta: async (
        id: string,
        mutator: (meta: { id: string; ownerId: string; settings: Record<string, unknown>; updatedAt: string }) => unknown,
        opts?: { touchUpdatedAt?: boolean; shouldWrite?: (value: unknown) => boolean },
      ) => {
        const current = sessions.get(id);
        if (!current) return { found: false as const };
        const meta = structuredClone(current);
        const value = mutator(meta);
        if (opts?.shouldWrite && !opts.shouldWrite(value)) {
          return { found: true as const, value, session: current };
        }
        if (opts?.touchUpdatedAt !== false) meta.updatedAt = new Date().toISOString();
        sessions.set(id, meta);
        return { found: true as const, value, session: meta };
      },
    } as unknown as SessionManager;
    const routes = createMcpRegistryRoutes(
      createMockAuth(),
      mcpManager as unknown as McpManager,
      sessionManager,
      { registry },
    );
    app.route('/api/v2/mcp', routes);
    return app;
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-mcp-session-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    mcpManager = createMockMcpManager();
    const stamp = '2026-01-01T00:00:00.000Z';
    sessions = new Map([
      ['own', { id: 'own', ownerId: 'developer', settings: { mcpServers: [] }, updatedAt: stamp }],
      ['foreign', { id: 'foreign', ownerId: 'other', settings: { mcpServers: [] }, updatedAt: stamp }],
    ]);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('владелец читает MCP-скоуп своей сессии', async () => {
    const res = await makeApp().request('/api/v2/mcp/session/own', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { mcpServers: string[] };
    expect(body.mcpServers).toEqual([]);
  });

  it('чужая сессия → 403 (инвариант 16: guard на границе)', async () => {
    const res = await makeApp().request('/api/v2/mcp/session/foreign', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(res.status).toBe(403);
  });

  it('несуществующая сессия → 404', async () => {
    const res = await makeApp().request('/api/v2/mcp/session/missing', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(res.status).toBe(404);
  });

  it('ADMIN читает чужую сессию', async () => {
    const res = await makeApp().request('/api/v2/mcp/session/foreign', {
      headers: { Authorization: 'Bearer admin' },
    });
    expect(res.status).toBe(200);
  });

  it('PUT /session/:id: несуществующий сервер → 400', async () => {
    const res = await makeApp().request('/api/v2/mcp/session/own', {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpServers: ['unknown-server'] }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('PUT /session/:id: известный сервер сохраняется в скоуп сессии', async () => {
    await registry.add({ name: 'known', config: httpConfig(), origin: 'instance' });
    const res = await makeApp().request('/api/v2/mcp/session/own', {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpServers: ['known'] }),
    });
    expect(res.status).toBe(200);
    expect(sessions.get('own')?.settings.mcpServers).toEqual(['known']);
    // Паритет `updatedAt`: прежний `saveSession` (legacy-роут) его не двигал.
    expect(sessions.get('own')?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('GET /session/:id: чужие проектные записи не видны, свои и instance — видны', async () => {
    // PROP-146: набор сессии = instance-записи + проектные записи проекта сессии.
    sessions.set('own', { ...sessions.get('own')!, projectId: 'p1' });
    await registry.add({ name: 'shared', config: httpConfig(), origin: 'instance' });
    await registry.add({ name: 'own-project', config: httpConfig(), origin: 'project', scopeId: 'p1' });
    await registry.add({ name: 'foreign-project', config: httpConfig(), origin: 'project', scopeId: 'p2' });

    const res = await makeApp().request('/api/v2/mcp/session/own', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { allServers: Array<{ name: string }> };
    expect(body.allServers.map((s) => s.name).sort()).toEqual(['own-project', 'shared']);
  });

  it('PUT /session/:id: проектная запись чужого проекта → 400 (не известна сессии)', async () => {
    sessions.set('own', { ...sessions.get('own')!, projectId: 'p1' });
    await registry.add({ name: 'foreign-project', config: httpConfig(), origin: 'project', scopeId: 'p2' });

    const res = await makeApp().request('/api/v2/mcp/session/own', {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpServers: ['foreign-project'] }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('createMcpRegistryRoutes: POST /servers/:name/reconnect', () => {
  let registry: McpRegistryStore;
  let tmpDir: string;
  let mcpManager: ReturnType<typeof createMockMcpManager>;

  function makeApp(opts: { withManager?: boolean; toolRegistry?: ToolRegistry } = {}) {
    const app = new Hono();
    app.use('*', async (c: Context, next: Next) => {
      const auth = resolveAuth(c.req.header('Authorization'));
      if (auth) {
        c.set('user', auth.user);
        if (auth.scopes) {
          c.set('serviceKey', {
            keyId: auth.user.id,
            label: auth.user.username,
            roles: auth.user.roles,
            scopes: auth.scopes,
          });
        }
      }
      await next();
    });
    const routes = createMcpRegistryRoutes(
      createMockAuth(),
      opts.withManager === false ? null : (mcpManager as unknown as McpManager),
      null,
      {
        registry,
        ...(opts.toolRegistry ? { toolRegistry: opts.toolRegistry } : {}),
      },
    );
    app.route('/api/v2/mcp', routes);
    return app;
  }

  function reconnect(token: string, name = 'srv') {
    return makeApp().request(`/api/v2/mcp/servers/${name}/reconnect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-mcp-reconnect-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    mcpManager = createMockMcpManager();
    await registry.add({ name: 'srv', config: httpConfig(), origin: 'instance', trust: 'builtin' });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('не найдено → 404 NOT_FOUND', async () => {
    const res = await reconnect('admin', 'missing');
    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('без mcpManager → 500 INTERNAL_ERROR', async () => {
    await registry.add({ name: 'srv2', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const res = await makeApp({ withManager: false }).request('/api/v2/mcp/servers/srv2/reconnect', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });
    expect(res.status).toBe(500);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });

  it('с toolRegistry переподключает через refreshServer и отдаёт статус', async () => {
    mcpManager.getServerStatus.mockReturnValue('connected');
    mcpManager.getServerTools.mockReturnValue([{ name: 'a' }, { name: 'b' }]);

    const toolRegistry = {} as ToolRegistry;
    const res = await makeApp({ toolRegistry }).request('/api/v2/mcp/servers/srv/reconnect', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });

    expect(res.status).toBe(200);
    expect(mcpManager.refreshServer).toHaveBeenCalledWith('srv', toolRegistry);
    expect(mcpManager.disconnectServer).not.toHaveBeenCalled();
    expect(mcpManager.connectServer).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      success: true,
      name: 'srv',
      status: 'connected',
      connected: true,
      toolCount: 2,
    });
  });

  it('без toolRegistry — disconnect + connect', async () => {
    mcpManager.getServerTools.mockReturnValue([]);
    const res = await reconnect('admin');

    expect(res.status).toBe(200);
    expect(mcpManager.refreshServer).not.toHaveBeenCalled();
    expect(mcpManager.disconnectServer).toHaveBeenCalledWith('srv');
    expect(mcpManager.connectServer).toHaveBeenCalledWith('srv');
  });

  it('ошибка переподключения → success:false (как /test)', async () => {
    mcpManager.refreshServer.mockRejectedValueOnce(new Error('boom'));
    const toolRegistry = {} as ToolRegistry;
    const res = await makeApp({ toolRegistry }).request('/api/v2/mcp/servers/srv/reconnect', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: false, error: 'boom' });
  });

  it('guard: service-key без scope → 403 SCOPE_REQUIRED, со scope → 200', async () => {
    // Интерактивные креды в core проходят (single-user standalone, как у
    // PUT/DELETE); ограничение — только для service-key без scope.
    const interactive = await reconnect('dev');
    expect(interactive.status).toBe(200);

    const allowed = await reconnect('svc-scope');
    expect(allowed.status).toBe(200);

    const noScope = await reconnect('svc-noscope');
    expect(noScope.status).toBe(403);
    const body = await noScope.json() as { error: { code: string } };
    expect(body.error.code).toBe('SCOPE_REQUIRED');
  });
});

/**
 * PROP-145 (шаг 3a): `config.envSecrets` в HTTP-контуре реестра MCP.
 *
 * Проверяется:
 * - машинные коды схемы (`MCP_ENV_SECRET_DUPLICATE`/`MCP_ENV_SECRET_NOT_ALLOWED`);
 * - право использовать секрет для каждой ссылки `envSecrets` (тот же шов
 *   `canUseSecret`, что у `auth.kind='secret'`) — 403 при отказе;
 * - выдача: `envSecrets` отдаётся как ссылка, значения нет никогда;
 * - идемпотентная миграция `POST /registry/migrate-env`: plaintext `env` →
 *   секрет в vault + `envSecrets`, значение из реестра исчезает, повторный
 *   вызов ничего не делает, аудит записан.
 */
describe('createMcpRegistryRoutes: PROP-145 шаг 3a (envSecrets)', () => {
  let registry: McpRegistryStore;
  let tmpDir: string;
  let mcpManager: ReturnType<typeof createMockMcpManager>;
  let vault: MemoryVaultSecretRepository;
  let audit: MemorySecurityAuditRepository;

  /** Фиктивное значение секрета: в ответах/реестре его быть не должно. */
  const SECRET_VALUE = 'vault-env-value-4711';

  /** Значение plaintext-«секрета» в `env` до миграции (длинное и «плотное»). */
  const PLAINTEXT_VALUE = 'ghp_0123456789abcdefghijABCDEFGHIJ';

  const stdioEnvConfig = (env: Record<string, string> = { NODE_ENV: 'production' }): McpServerConfig => ({
    type: 'stdio',
    command: 'node',
    args: ['s.js'],
    env,
  });

  function makeApp(opts: { secrets?: boolean } = {}) {
    const app = new Hono();
    app.use('*', async (c: Context, next: Next) => {
      const auth = resolveAuth(c.req.header('Authorization'));
      if (auth) {
        c.set('user', auth.user);
        if (auth.scopes) {
          c.set('serviceKey', {
            keyId: auth.user.id,
            label: auth.user.username,
            roles: auth.user.roles,
            scopes: auth.scopes,
          });
        }
      }
      await next();
    });
    const routes = createMcpRegistryRoutes(
      createMockAuth(),
      mcpManager as unknown as McpManager,
      null,
      {
        registry,
        ...(opts.secrets === false ? {} : { secrets: vault, securityAudit: audit }),
        onMcpChanged: vi.fn(),
      },
    );
    app.route('/api/v2/mcp', routes);
    return app;
  }

  function postRegistry(token: string, body: unknown) {
    return makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function migrateEnv(token: string) {
    return makeApp().request('/api/v2/mcp/registry/migrate-env', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  /** Instance-секрет вида `token` в vault. */
  async function createInstanceSecret(): Promise<string> {
    const created = await vault.create({
      name: 'instance-env-token',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: null,
    });
    return created.id;
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-mcp-envsecrets-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    mcpManager = createMockMcpManager();
    vault = new MemoryVaultSecretRepository();
    audit = new MemorySecurityAuditRepository();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('stdio + envSecrets (ADMIN, секрет есть) → 201, в ответе ссылка без значения', async () => {
    const secretId = await createInstanceSecret();
    const res = await postRegistry('admin', {
      name: 'env-srv',
      origin: 'instance',
      config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId } } },
    });

    expect(res.status).toBe(201);
    const body = await res.json() as {
      config: { env?: Record<string, string>; envSecrets?: Record<string, { secretId: string }> };
    };
    expect(body.config.envSecrets).toEqual({ GITEA_TOKEN: { secretId } });
    // `env` в выдаче маскируется (ADR-105), `envSecrets` — ссылка и отдаётся как есть.
    expect(body.config.env).toEqual({ NODE_ENV: MCP_REDACTED_VALUE });
    expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);

    const stored = await registry.getByName('env-srv');
    expect(stored?.config.envSecrets).toEqual({ GITEA_TOKEN: { secretId } });
    expect(JSON.stringify(stored)).not.toContain(SECRET_VALUE);
  });

  it('ключ и в env, и в envSecrets → 400 MCP_ENV_SECRET_DUPLICATE', async () => {
    const secretId = await createInstanceSecret();
    const res = await postRegistry('admin', {
      name: 'env-dup',
      origin: 'instance',
      config: {
        ...stdioEnvConfig({ GITEA_TOKEN: 'plain-in-env' }),
        envSecrets: { GITEA_TOKEN: { secretId } },
      },
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('MCP_ENV_SECRET_DUPLICATE');
    expect(body.error.message).toContain('GITEA_TOKEN');
    expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    expect(await registry.getByName('env-dup')).toBeNull();
  });

  it('envSecrets у http-сервера → 400 MCP_ENV_SECRET_NOT_ALLOWED', async () => {
    const secretId = await createInstanceSecret();
    const res = await postRegistry('admin', {
      name: 'env-http',
      origin: 'instance',
      config: { ...httpConfig(), envSecrets: { GITEA_TOKEN: { secretId } } },
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('MCP_ENV_SECRET_NOT_ALLOWED');
    expect(await registry.getByName('env-http')).toBeNull();
  });

  it('непригодный секрет в envSecrets → 403 MCP_SECRET_FORBIDDEN с причиной (canUseSecret)', async () => {
    // Отказ шва `canUseSecret` на ссылке `envSecrets`: материал истёк.
    const created = await vault.create({
      name: 'expired-env-token',
      scope: 'instance',
      kind: 'token',
      value: SECRET_VALUE,
      createdBy: null,
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const res = await postRegistry('admin', {
      name: 'env-expired',
      origin: 'instance',
      config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId: created.id } } },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string; reason?: string } };
    expect(body.error.code).toBe('MCP_SECRET_FORBIDDEN');
    expect(body.error.reason).toBe('expired');
    expect(JSON.stringify(body)).not.toContain(SECRET_VALUE);
    expect(await registry.getByName('env-expired')).toBeNull();
  });

  it('вид hash в envSecrets → 403 MCP_SECRET_KIND_UNSUPPORTED', async () => {
    const created = await vault.create({
      name: 'hash-env-secret',
      scope: 'instance',
      kind: 'hash',
      value: SECRET_VALUE,
      createdBy: null,
    });
    const res = await postRegistry('admin', {
      name: 'env-hash',
      origin: 'instance',
      config: { ...stdioEnvConfig(), envSecrets: { TOKEN_HASH: { secretId: created.id } } },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string; reason?: string } };
    expect(body.error.code).toBe('MCP_SECRET_KIND_UNSUPPORTED');
    expect(body.error.reason).toBe('hash_not_usable');
    expect(await registry.getByName('env-hash')).toBeNull();
  });

  it('проектная stdio-запись с envSecrets → 403 MCP_PROJECT_STDIO_FORBIDDEN (stdio проекту запрещён)', async () => {
    // envSecrets есть только у stdio, а проектные stdio-записи запрещены —
    // поэтому проектные `envSecrets` недостижимы в принципе (не «забыты»).
    const secretId = await createInstanceSecret();
    const res = await postRegistry('dev', {
      name: 'env-project-stdio',
      origin: 'project',
      projectId: 'p1',
      config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId } } },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('MCP_PROJECT_STDIO_FORBIDDEN');
    expect(await registry.getByName('env-project-stdio')).toBeNull();
  });

  it('несуществующий секрет в envSecrets → 404 MCP_SECRET_NOT_FOUND', async () => {
    const res = await postRegistry('admin', {
      name: 'env-missing',
      origin: 'instance',
      config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId: 'sec_missing' } } },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('MCP_SECRET_NOT_FOUND');
    expect(body.error.message).toContain('sec_missing');
    expect(await registry.getByName('env-missing')).toBeNull();
  });

  it('без порта секретов ссылка в envSecrets запрещена (fail-closed) → 403', async () => {
    const res = await makeApp({ secrets: false }).request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'env-no-port',
        origin: 'instance',
        config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId: 'sec_1' } } },
      }),
    });

    expect(res.status).toBe(403);
    expect(await registry.getByName('env-no-port')).toBeNull();
  });

  it('PUT /registry/:id: повторная правка той же ссылки envSecrets не требует секрета', async () => {
    const secretId = await createInstanceSecret();
    const app = makeApp();
    const created = await app.request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'env-same',
        origin: 'instance',
        config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId } } },
      }),
    });
    expect(created.status).toBe(201);
    const entry = await created.json() as { id: string };

    // Секрет удалён из vault: правка той же ссылки проходит (право проверено
    // при первой записи), смена ссылки — уже нет.
    await vault.remove({ scope: 'instance', projectId: null }, secretId);
    const renamed = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId } } },
      }),
    });
    expect(renamed.status).toBe(200);

    const replaced = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { ...stdioEnvConfig(), envSecrets: { GITEA_TOKEN: { secretId: 'sec_other' } } },
      }),
    });
    expect(replaced.status).toBe(404);
  });

  describe('POST /registry/migrate-env: plaintext env → vault', () => {
    it('переносит значение в vault и envSecrets, из реестра значение исчезает', async () => {
      await registry.add({
        name: 'gitea',
        config: stdioEnvConfig({ GITEA_TOKEN: PLAINTEXT_VALUE, GITEA_URL: 'https://gitea.example' }),
        origin: 'instance',
        trust: 'builtin',
      });

      const res = await migrateEnv('admin');
      expect(res.status).toBe(200);
      const body = await res.json() as {
        migrated: Array<{ name: string; keys: string[] }>;
        skipped: Array<{ name: string; key?: string; reason: string }>;
      };
      expect(body.migrated).toEqual([{ name: 'gitea', keys: ['GITEA_TOKEN'] }]);
      expect(body.skipped).toEqual([]);
      // Отчёт без значений.
      expect(JSON.stringify(body)).not.toContain(PLAINTEXT_VALUE);

      const stored = await registry.getByName('gitea');
      // Значение ушло из реестра: остался только не-секретный ключ.
      expect(stored?.config.env).toEqual({ GITEA_URL: 'https://gitea.example' });
      const ref = stored?.config.envSecrets?.GITEA_TOKEN;
      expect(ref?.secretId).toBeTruthy();
      expect(JSON.stringify(stored)).not.toContain(PLAINTEXT_VALUE);

      // Секрет создан в скоупе записи (instance), вид token, значение — то же.
      const meta = await vault.get({ scope: 'instance', projectId: null }, ref!.secretId);
      expect(meta?.name).toBe('gitea-gitea_token');
      expect(meta?.kind).toBe('token');
      expect(await vault.reveal({ scope: 'instance', projectId: null }, ref!.secretId)).toBe(
        PLAINTEXT_VALUE,
      );

      // Менеджер перечитал конфигурацию (подключение теперь берёт значение из vault).
      expect(mcpManager.setConfig).toHaveBeenCalled();
      // Аудит: создание секрета (scope vault) и правка записи (scope mcp), без значений.
      const vaultEntries = await audit.list({ scope: 'vault' });
      expect(vaultEntries).toHaveLength(1);
      expect(vaultEntries[0]!.after).toMatchObject({ op: 'create', kind: 'token', scope: 'instance' });
      const mcpEntries = await audit.list({ scope: 'mcp' });
      expect(mcpEntries).toHaveLength(1);
      expect(mcpEntries[0]!).toMatchObject({ action: 'update', actor: 'admin' });
      expect(JSON.stringify(mcpEntries[0]!.after)).not.toContain(PLAINTEXT_VALUE);
      expect(JSON.stringify(vaultEntries[0]!.after)).not.toContain(PLAINTEXT_VALUE);
    });

    it('идемпотентность: повторный вызов → migrated: []', async () => {
      await registry.add({
        name: 'gitea',
        config: stdioEnvConfig({ GITEA_TOKEN: PLAINTEXT_VALUE }),
        origin: 'instance',
        trust: 'builtin',
      });

      expect((await migrateEnv('admin')).status).toBe(200);
      const second = await migrateEnv('admin');
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ migrated: [], skipped: [] });
      // Секрет один: повторной вставки нет.
      expect(await vault.list({ scope: 'instance', projectId: null })).toHaveLength(1);
    });

    it('имя секрета занято → skipped name_exists, значение остаётся в env', async () => {
      await vault.create({
        name: 'gitea-gitea_token',
        scope: 'instance',
        kind: 'token',
        value: 'other-value',
        createdBy: null,
      });
      await registry.add({
        name: 'gitea',
        config: stdioEnvConfig({ GITEA_TOKEN: PLAINTEXT_VALUE }),
        origin: 'instance',
        trust: 'builtin',
      });

      const body = await (await migrateEnv('admin')).json() as {
        migrated: unknown[];
        skipped: Array<{ name: string; key?: string; reason: string }>;
      };
      expect(body.migrated).toEqual([]);
      expect(body.skipped).toEqual([{ name: 'gitea', key: 'GITEA_TOKEN', reason: 'name_exists' }]);
      expect(JSON.stringify(body)).not.toContain(PLAINTEXT_VALUE);
      // Данные не потеряны: ключ на месте.
      expect((await registry.getByName('gitea'))?.config.env?.GITEA_TOKEN).toBe(PLAINTEXT_VALUE);
    });

    it('не-ADMIN → 403, реестр не изменён', async () => {
      await registry.add({
        name: 'gitea',
        config: stdioEnvConfig({ GITEA_TOKEN: PLAINTEXT_VALUE }),
        origin: 'instance',
        trust: 'builtin',
      });

      expect((await migrateEnv('dev')).status).toBe(403);
      expect((await registry.getByName('gitea'))?.config.env?.GITEA_TOKEN).toBe(PLAINTEXT_VALUE);
      expect(await vault.list({ scope: 'instance', projectId: null })).toHaveLength(0);
    });

    it('без порта секретов → 503 VAULT_UNAVAILABLE', async () => {
      const res = await makeApp({ secrets: false }).request('/api/v2/mcp/registry/migrate-env', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(503);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('VAULT_UNAVAILABLE');
    });
  });
});

// PROP-154: архив проекта/сессии — read-only и для MCP-реестра (фабрика живёт
// вне prefix-guard'ов сессий/проектов — проверка архива на границе).
describe('createMcpRegistryRoutes: архивная цель → 409', () => {
  let tmpDir: string;
  let registry: McpRegistryStore;
  let mcpManager: ReturnType<typeof createMockMcpManager>;

  const ARCHIVED_PROJECT = 'p-archived';
  const projectStore = {
    load: async (id: string) =>
      id === ARCHIVED_PROJECT ? { archivedAt: new Date().toISOString() } : null,
  };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-mcp-archive-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    mcpManager = createMockMcpManager();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeArchiveApp(sessionManager: unknown) {
    const app = new Hono();
    app.use('*', async (c: Context, next: Next) => {
      const auth = resolveAuth(c.req.header('Authorization'));
      if (auth) c.set('user', auth.user);
      await next();
    });
    app.route('/api/v2/mcp', createMcpRegistryRoutes(
      createMockAuth(),
      mcpManager as unknown as McpManager,
      sessionManager as unknown as SessionManager,
      {
        registry,
        networkPolicy: { mode: 'allow', list: [] },
        projectStore,
        canEditProject: async () => true,
      },
    ));
    return app;
  }

  it('PUT /session/:sessionId на архивной сессии → 409 SESSION_ARCHIVED, mutateMeta не зван', async () => {
    const mutateMeta = vi.fn(async () => ({ found: true, session: { settings: {} }, value: {} }));
    const session = {
      id: 's-arch',
      ownerId: 'local',
      userId: 'local',
      settings: { mcpServers: [], mcpDisabledServers: [] },
      archivedAt: new Date().toISOString(),
    };
    const app = makeArchiveApp({ getSessionMeta: async () => session, mutateMeta });
    const res = await app.request('/api/v2/mcp/session/s-arch', {
      method: 'PUT',
      headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mcpServers: [] }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('SESSION_ARCHIVED');
    expect(mutateMeta).not.toHaveBeenCalled();
    // Чтение архивной сессии — 200.
    const get = await app.request('/api/v2/mcp/session/s-arch', { headers: { Authorization: 'Bearer local' } });
    expect(get.status).toBe(200);
  });

  it('POST /registry проектной записи в архивном проекте → 409 PROJECT_ARCHIVED, запись не создана', async () => {
    const app = makeArchiveApp(undefined);
    const res = await app.request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'archived-project-srv',
        config: httpConfig(),
        origin: 'project',
        projectId: ARCHIVED_PROJECT,
      }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    expect(await registry.getByName('archived-project-srv')).toBeNull();
  });

  it('PUT/DELETE /registry/:id проектной записи архивного проекта → 409 PROJECT_ARCHIVED', async () => {
    const entry = await registry.add({
      name: 'archived-entry',
      config: httpConfig(),
      origin: 'project',
      scopeId: ARCHIVED_PROJECT,
      trust: 'community',
    });
    const app = makeArchiveApp(undefined);
    const put = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(put.status).toBe(409);
    expect(((await put.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    const del = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer dev' },
    });
    expect(del.status).toBe(409);
    expect(((await del.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    // Запись не изменена и не удалена.
    expect(await registry.get(entry.id)).not.toBeNull();
  });
});
