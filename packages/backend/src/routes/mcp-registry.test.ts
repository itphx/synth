import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpRegistryStore } from '@itphx/synth-core';
import { createMcpRoutes } from './mcp.js';
import type { McpServerConfig, McpNetworkPolicy } from '@itphx/synth-shared';

interface MockUser {
  id: string;
  username: string;
  roles: string[];
}

function userFromHeader(header: string | undefined): MockUser | null {
  if (header === 'Bearer admin') return { id: 'admin', username: 'admin', roles: ['ADMIN'] };
  if (header === 'Bearer lead') return { id: 'lead', username: 'lead', roles: ['LEAD'] };
  if (header === 'Bearer dev') return { id: 'developer', username: 'developer', roles: ['USER'] };
  if (header === 'Bearer other') return { id: 'other', username: 'other', roles: ['USER'] };
  if (header === 'Bearer owner') return { id: 'owner', username: 'owner', roles: ['USER'] };
  if (header === 'Bearer editor') return { id: 'editor', username: 'editor', roles: ['USER'] };
  if (header === 'Bearer viewer') return { id: 'viewer', username: 'viewer', roles: ['USER'] };
  return null;
}

/**
 * ADR-052/O1: mock service-key — `svc-scope` несёт scope `addons:install`,
 * `svc-noscope` — пустые scopes. Возвращает synthetic-user + credential.
 */
function serviceKeyFromHeader(
  header: string | undefined,
): { user: MockUser; scopes: string[] } | null {
  if (header === 'Bearer svc-scope') {
    return { user: { id: 'service:svc1', username: 'installer', roles: ['USER'] }, scopes: ['addons:install'] };
  }
  if (header === 'Bearer svc-noscope') {
    return { user: { id: 'service:svc2', username: 'installer', roles: ['USER'] }, scopes: [] };
  }
  return null;
}

function createMockKit() {
  return {
    requireAuth: async (c: Context, next: Next) => {
      const svc = serviceKeyFromHeader(c.req.header('Authorization'));
      if (svc) {
        c.set('user', svc.user);
        c.set('serviceKey', {
          keyId: svc.user.id,
          label: svc.user.username,
          roles: svc.user.roles,
          scopes: svc.scopes,
        });
        await next();
        return;
      }
      const user = userFromHeader(c.req.header('Authorization'));
      if (!user) {
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
      }
      c.set('user', user);
      await next();
    },
    requireAdmin: async (c: Context, next: Next) => {
      const user = userFromHeader(c.req.header('Authorization'));
      if (!user || !user.roles.includes('ADMIN')) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403);
      }
      await next();
    },
    isAdmin: (c: { get(key: 'user'): unknown }): boolean => {
      const user = c.get('user') as MockUser | undefined;
      return !!user && user.roles.includes('ADMIN');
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
    getConfiguredServers: vi.fn(() => []),
    getConfig: vi.fn(() => ({})),
    probeServer: vi.fn(async () => []),
  };
}

const PUBLIC_IP = '93.184.216.34';
const httpConfig = (url = `http://${PUBLIC_IP}/mcp`): McpServerConfig => ({ type: 'sse', url });
const stdioConfig = (): McpServerConfig => ({ type: 'stdio', command: 'node', args: ['s.js'] });

/**
 * PROP-146: участники проектов (подмена `createProjectAccess`).
 *
 * `p1` — «свой» проект тестов: владелец `owner`, редакторы `editor` и
 * `developer`, читатель `viewer`; `p2` — чужой проект (доступ есть только
 * у ADMIN/LEAD и у его владельца `other`).
 */
const PROJECT_MEMBERS: Record<string, Record<string, 'owner' | 'editor' | 'viewer'>> = {
  p1: { owner: 'owner', editor: 'editor', developer: 'editor', viewer: 'viewer' },
  p2: { other: 'owner' },
};

function projectRole(userId: string, projectId: string): 'owner' | 'editor' | 'viewer' | null {
  return PROJECT_MEMBERS[projectId]?.[userId] ?? null;
}

function canEditProject(c: Context, projectId: string): boolean {
  const user = c.get('user') as MockUser | undefined;
  if (!user) return false;
  if (user.roles.includes('ADMIN') || user.roles.includes('LEAD')) return true;
  const role = projectRole(user.id, projectId);
  return role === 'owner' || role === 'editor';
}

function canReadProject(c: Context, projectId: string): boolean {
  const user = c.get('user') as MockUser | undefined;
  if (!user) return false;
  if (user.roles.includes('ADMIN') || user.roles.includes('LEAD')) return true;
  return projectRole(user.id, projectId) !== null;
}

describe('MCP registry API (ADR-071 §2.5)', () => {
  let registry: McpRegistryStore;
  let tmpDir: string;
  let mcpManager: ReturnType<typeof createMockMcpManager>;
  let policy: McpNetworkPolicy;

  function makeApp(policyOverride?: McpNetworkPolicy) {
    const app = new Hono();
    const kit = createMockKit();
    // В реальном backend контекст ставит глобальный `attachUser`; в тест-харнесе
    // (роуты монтируются напрямую) воспроизводим его, иначе роутные guard'ы,
    // читающие `user`/`serviceKey`, не увидят аутентификацию.
    app.use('*', async (c: Context, next: Next) => {
      const svc = serviceKeyFromHeader(c.req.header('Authorization'));
      if (svc) {
        c.set('user', svc.user);
        c.set('serviceKey', {
          keyId: svc.user.id,
          label: svc.user.username,
          roles: svc.user.roles,
          scopes: svc.scopes,
        });
      } else {
        const user = userFromHeader(c.req.header('Authorization'));
        if (user) c.set('user', user);
      }
      await next();
    });
    const routes = createMcpRoutes(
      kit as never,
      mcpManager as never,
      null,
      {
        registry,
        networkPolicy: policyOverride ?? policy,
        // PROP-146: RBAC проектных записей — тот же вид, что у backend
        // (`canEditProjectContent`/`canReadProject` из `createProjectAccess`).
        canEditProject,
        canReadProject,
      },
    );
    app.route('/api/v2/mcp', routes);
    return app;
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-mcp-routes-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    mcpManager = createMockMcpManager();
    policy = { mode: 'deny', list: ['10.0.0.0/8', '127.0.0.0/8'] };
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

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

  it('POST /registry: проектный сервер создаёт редактор проекта, автор фиксируется', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer editor', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'project-http', config: httpConfig(), origin: 'project', projectId: 'p1' }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as {
      origin: string;
      scopeId: string | null;
      trust: string;
      author: { userId: string; username: string };
    };
    expect(entry.origin).toBe('project');
    expect(entry.scopeId).toBe('p1');
    expect(entry.trust).toBe('community');
    expect(entry.author).toEqual({ userId: 'editor', username: 'editor' });
    expect(mcpManager.setConfig).toHaveBeenCalled();
  });

  it('POST /registry: stdio не-админом → 403', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bad-stdio', config: stdioConfig() }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('POST /registry: stdio админом → 201 instance/builtin', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'sys-stdio', config: stdioConfig(), enabledByDefault: true }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string; trust: string; enabledByDefault: boolean };
    expect(entry.origin).toBe('instance');
    expect(entry.trust).toBe('builtin');
    expect(entry.enabledByDefault).toBe(true);
  });

  it('POST /registry: приватный HTTP при deny → 400 NETWORK_POLICY_VIOLATION', async () => {
    // PROP-146: пользовательская запись — проектная, поэтому нужен `projectId`;
    // сетевая политика применяется к проектным записям (instance — доверенные).
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'private',
        config: httpConfig('http://10.0.0.5/mcp'),
        origin: 'project',
        projectId: 'p1',
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('NETWORK_POLICY_VIOLATION');
    expect(body.error.message).toContain('10.0.0.5');
  });

  it('POST /registry: приватный HTTP разрешён при allow-политике', async () => {
    const res = await makeApp({ mode: 'allow', list: ['10.0.0.0/8'] }).request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'private-ok',
        config: httpConfig('http://10.0.0.5/mcp'),
        origin: 'project',
        projectId: 'p1',
      }),
    });
    expect(res.status).toBe(201);
  });

  it('POST /registry: admin instance HTTP на приватный адрес не блокируется (доверенный)', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'internal', config: httpConfig('http://10.0.0.5/mcp'), origin: 'instance' }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string };
    expect(entry.origin).toBe('instance');
  });

  it('POST /registry: дубликат имени → 409', async () => {
    // Имя глобально уникально (ключ менеджера соединений) — в т.ч. между
    // instance- и проектной записью (PROP-146).
    await registry.add({ name: 'dup', config: httpConfig(), origin: 'instance' });
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dup', config: httpConfig(), origin: 'project', projectId: 'p1' }),
    });
    expect(res.status).toBe(409);
  });

  it('POST /registry: невалидное тело → 400', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', config: {} }),
    });
    expect(res.status).toBe(400);
  });

  // PROP-125: режим доставки сервера в локальные сессии гибрида.
  it('POST /registry: remoteMode=tools → 201, поле в записи и в GET /registry', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'srv-tools',
        config: httpConfig(),
        remoteMode: 'tools',
        origin: 'project',
        projectId: 'p1',
      }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { id: string; remoteMode: string };
    expect(entry.remoteMode).toBe('tools');

    const list = await makeApp().request('/api/v2/mcp/registry', {
      headers: { Authorization: 'Bearer dev' },
    });
    expect(list.status).toBe(200);
    const body = await list.json() as { entries: Array<{ name: string; remoteMode: string }> };
    expect(body.entries.find((e) => e.name === 'srv-tools')?.remoteMode).toBe('tools');
  });

  it('POST /registry: без remoteMode → дефолт auto', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'srv-auto', config: httpConfig(), origin: 'project', projectId: 'p1' }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { remoteMode: string };
    expect(entry.remoteMode).toBe('auto');
  });

  it('POST /registry: невалидный remoteMode → 400', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'srv-bad-mode', config: httpConfig(), remoteMode: 'nope' }),
    });
    expect(res.status).toBe(400);
  });

  it('PUT /registry/:id: remoteMode меняется', async () => {
    const created = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'srv-mode-put', config: httpConfig(), origin: 'project', projectId: 'p1' }),
    });
    expect(created.status).toBe(201);
    const entry = await created.json() as { id: string };

    const put = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ remoteMode: 'relay' }),
    });
    expect(put.status).toBe(200);
    const updated = await put.json() as { remoteMode: string };
    expect(updated.remoteMode).toBe('relay');
    expect((await registry.get(entry.id))?.remoteMode).toBe('relay');
  });

  it('PUT /registry/:id: участник проекта с правом изменения обновляет проектную запись', async () => {
    // PROP-146: проектная запись меняется правом редактирования проекта, а не
    // авторством (автор записи права больше не даёт — см. матрицу ниже).
    const entry = await registry.add({
      name: 'mine',
      config: httpConfig(),
      origin: 'project',
      scopeId: 'p1',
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

  it('PUT /registry/:id: чужой проектный пользователь → 403, admin → 200', async () => {
    const entry = await registry.add({
      name: 'mine',
      config: httpConfig(),
      origin: 'project',
      scopeId: 'p1',
      author: { userId: 'developer', username: 'developer' },
      trust: 'community',
    });
    const forbidden = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer other', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(forbidden.status).toBe(403);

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
      scopeId: 'p1',
      author: { userId: 'developer', username: 'developer' },
      trust: 'community',
    });
    const forbidden = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer other' },
    });
    expect(forbidden.status).toBe(403);

    const ok = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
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

  // ADR-052/O1: guard «ADMIN или scope `addons:install`» + installer видит instance-origin.
  it('service-key со scope addons:install: POST /registry (http) → 201 instance/builtin', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'installer-http', config: httpConfig() }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { id: string; origin: string; trust: string; author: { userId: string } };
    expect(entry.origin).toBe('instance');
    expect(entry.trust).toBe('builtin');
    // Автор — синтетический пользователь installer-ключа.
    expect(entry.author.userId).toBe('service:svc1');
  });

  it('service-key со scope: явный origin:"instance" → instance', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'installer-explicit', config: httpConfig(), origin: 'instance' }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string; trust: string };
    expect(entry.origin).toBe('instance');
    expect(entry.trust).toBe('builtin');
  });

  it('installer-ключ обновляет созданную им запись → 200', async () => {
    const created = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'installer-owned', config: httpConfig() }),
    });
    expect(created.status).toBe(201);
    const entry = await created.json() as { id: string };

    const put = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(put.status).toBe(200);
    const updated = await put.json() as { enabledByDefault: boolean };
    expect(updated.enabledByDefault).toBe(true);
  });

  it('installer-ключ обновляет instance-запись, созданную не им (scope-ветка)', async () => {
    const entry = await registry.add({
      name: 'admin-created',
      config: httpConfig(),
      origin: 'instance',
      trust: 'builtin',
      author: { userId: 'admin', username: 'admin' },
    });
    const put = await makeApp().request(`/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledByDefault: true }),
    });
    expect(put.status).toBe(200);
  });

  it('service-key со scope: stdio в реестр → 403 (stdio только ADMIN)', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'installer-stdio', config: stdioConfig() }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('интерактив не-ADMIN с origin:"instance" → 403 (общую запись заводит ADMIN)', async () => {
    // PROP-146: обычный пользователь больше **не** создаёт общую запись
    // инстанса (прежнее поведение — «остаётся user» — было дефектом доступа).
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dev-wants-instance', config: httpConfig(), origin: 'instance' }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(await registry.getByName('dev-wants-instance')).toBeNull();
  });

  it('service-key без scope: POST /registry → 403 SCOPE_REQUIRED', async () => {
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer svc-noscope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'no-scope', config: httpConfig() }),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SCOPE_REQUIRED');
  });

  it('service-key со scope: PUT/DELETE /servers/:name и test доступны', async () => {
    await registry.add({ name: 'srv-ops', config: httpConfig(), origin: 'instance', trust: 'builtin' });

    const put = await makeApp().request('/api/v2/mcp/servers/srv-ops', {
      method: 'PUT',
      headers: { Authorization: 'Bearer svc-scope', 'Content-Type': 'application/json' },
      body: JSON.stringify(httpConfig('http://93.184.216.34/other')),
    });
    expect(put.status).toBe(200);

    const test = await makeApp().request('/api/v2/mcp/servers/srv-ops/test', {
      method: 'POST',
      headers: { Authorization: 'Bearer svc-scope' },
    });
    expect(test.status).toBe(200);
    expect(mcpManager.probeServer).toHaveBeenCalled();

    const del = await makeApp().request('/api/v2/mcp/servers/srv-ops', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer svc-scope' },
    });
    expect(del.status).toBe(200);
  });

  it('service-key без scope: PUT /servers/:name → 403 SCOPE_REQUIRED', async () => {
    await registry.add({ name: 'srv-x', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const res = await makeApp().request('/api/v2/mcp/servers/srv-x', {
      method: 'PUT',
      headers: { Authorization: 'Bearer svc-noscope', 'Content-Type': 'application/json' },
      body: JSON.stringify(httpConfig()),
    });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SCOPE_REQUIRED');
  });

  it('интерактивный не-ADMIN на PUT/DELETE /servers/:name → 403 FORBIDDEN', async () => {
    await registry.add({ name: 'srv-y', config: httpConfig(), origin: 'instance', trust: 'builtin' });
    const put = await makeApp().request('/api/v2/mcp/servers/srv-y', {
      method: 'PUT',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify(httpConfig()),
    });
    expect(put.status).toBe(403);

    const del = await makeApp().request('/api/v2/mcp/servers/srv-y', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer dev' },
    });
    expect(del.status).toBe(403);
  });

  it('интерактивный пользователь добавляет сервер в свой проект (не ADMIN) → 201 origin:"project"', async () => {
    // PROP-146: обычный пользователь заводит MCP-сервер только в проекте, где
    // у него есть право редактирования содержимого.
    const res = await makeApp().request('/api/v2/mcp/registry', {
      method: 'POST',
      headers: { Authorization: 'Bearer dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'user-still-ok',
        config: httpConfig(),
        origin: 'project',
        projectId: 'p1',
      }),
    });
    expect(res.status).toBe(201);
    const entry = await res.json() as { origin: string; scopeId: string | null; trust: string };
    expect(entry.origin).toBe('project');
    expect(entry.scopeId).toBe('p1');
    expect(entry.trust).toBe('community');
  });

  // ADR-105 (Ф3): plaintext-секрет в заголовках коннектора запрещён —
  // 400 MCP_SECRET_HEADER_FORBIDDEN (не 500) на всех точках записи/проверки.
  describe('ADR-105 Ф3: запрет plaintext-секрета в заголовках', () => {
    const SECRET = 'Bearer super-secret-token';
    const secretConfig = (): McpServerConfig => ({
      type: 'sse',
      url: `http://${PUBLIC_IP}/mcp`,
      headers: { Authorization: SECRET },
    });

    it('POST /registry с секретом в заголовках → 400 MCP_SECRET_HEADER_FORBIDDEN', async () => {
      const res = await makeApp().request('/api/v2/mcp/registry', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'srv-secret', config: secretConfig() }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
      expect(body.error.message).toContain("auth.kind='credential'");
      expect(body.error.message).not.toContain(SECRET);
      // Запись в реестр не создана.
      expect(await registry.getByName('srv-secret')).toBeNull();
    });

    it('PUT /registry/:id с секретом в заголовках → 400 и запись не изменена', async () => {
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
      const stored = await registry.get(entry.id);
      expect(stored?.config.headers).toBeUndefined();
    });

    it('POST /servers (legacy) с секретом в заголовках → 400', async () => {
      const res = await makeApp().request('/api/v2/mcp/servers', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'legacy-secret', config: secretConfig() }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
      expect(await registry.getByName('legacy-secret')).toBeNull();
    });

    it('PUT /servers/:name (legacy) с секретом в заголовках → 400', async () => {
      await registry.add({ name: 'srv-legacy', config: httpConfig(), origin: 'instance', trust: 'builtin' });
      const res = await makeApp().request('/api/v2/mcp/servers/srv-legacy', {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify(secretConfig()),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
    });

    it('POST /servers/:name/test с секретом в теле → 400 и probe не вызывается', async () => {
      await registry.add({ name: 'srv-test', config: httpConfig(), origin: 'instance', trust: 'builtin' });
      const res = await makeApp().request('/api/v2/mcp/servers/srv-test/test', {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: secretConfig() }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('MCP_SECRET_HEADER_FORBIDDEN');
      expect(mcpManager.probeServer).not.toHaveBeenCalled();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // PROP-146: матрица доступа к реестру MCP
  //
  // Модель: `origin:'instance'|'project'` + `scopeId`. Создание — ADMIN
  // (instance) или участник проекта с правом редактирования (project, нужен
  // `projectId`); видимость проектной записи — право **чтения** проекта
  // (инвариант 21: чтение прав на изменение не даёт); авторство записи прав
  // не даёт (instance — только ADMIN/installer, проектная — право проекта).
  // ═══════════════════════════════════════════════════════════════════════════
  describe('PROP-146: матрица доступа к реестру MCP', () => {
    /** Токены фикстуры: `dev` — редактор `p1`, `other` — владелец чужого `p2`. */
    type Token =
      | 'admin'
      | 'lead'
      | 'dev'
      | 'other'
      | 'owner'
      | 'editor'
      | 'viewer'
      // service-key (ADR-052): `addons:install` и без scope'ов.
      | 'svc-scope'
      | 'svc-noscope';

    function postRegistry(token: Token, body: Record<string, unknown>) {
      return makeApp().request('/api/v2/mcp/registry', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    function listRegistry(token: Token) {
      return makeApp().request('/api/v2/mcp/registry', {
        headers: { Authorization: `Bearer ${token}` },
      });
    }

    // --- Создание записи ---------------------------------------------------

    it('USER без projectId → 400 (реестр не угадывает проект)', async () => {
      const res = await postRegistry('dev', { name: 'no-project', config: httpConfig() });
      expect(res.status).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(await registry.getByName('no-project')).toBeNull();
    });

    it('USER с projectId чужого проекта → 403', async () => {
      const res = await postRegistry('dev', {
        name: 'foreign-project',
        config: httpConfig(),
        origin: 'project',
        projectId: 'p2',
      });
      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('FORBIDDEN');
      expect(await registry.getByName('foreign-project')).toBeNull();
    });

    it('EDITOR проекта → 201: origin:"project", scopeId = проект, trust:"community"', async () => {
      const res = await postRegistry('editor', {
        name: 'editor-project',
        config: httpConfig(),
        origin: 'project',
        projectId: 'p1',
      });
      expect(res.status).toBe(201);
      const entry = await res.json() as {
        origin: string;
        scopeId: string | null;
        trust: string;
        author: { userId: string } | null;
      };
      expect(entry.origin).toBe('project');
      expect(entry.scopeId).toBe('p1');
      expect(entry.trust).toBe('community');
      expect(entry.author?.userId).toBe('editor');
    });

    it('OWNER проекта → 201: origin:"project", scopeId = проект, trust:"community"', async () => {
      const res = await postRegistry('owner', {
        name: 'owner-project',
        config: httpConfig(),
        origin: 'project',
        projectId: 'p1',
      });
      expect(res.status).toBe(201);
      const entry = await res.json() as { origin: string; scopeId: string | null; trust: string };
      expect(entry.origin).toBe('project');
      expect(entry.scopeId).toBe('p1');
      expect(entry.trust).toBe('community');
    });

    it('USER с origin:"instance" → 403 (instance-запись заводит ADMIN/installer)', async () => {
      const res = await postRegistry('dev', {
        name: 'user-instance',
        config: httpConfig(),
        origin: 'instance',
      });
      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('FORBIDDEN');
      expect(await registry.getByName('user-instance')).toBeNull();
    });

    it('ADMIN → 201: origin:"instance", trust:"builtin", scopeId = null', async () => {
      const res = await postRegistry('admin', { name: 'admin-instance', config: httpConfig() });
      expect(res.status).toBe(201);
      const entry = await res.json() as { origin: string; trust: string; scopeId: string | null };
      expect(entry.origin).toBe('instance');
      expect(entry.trust).toBe('builtin');
      expect(entry.scopeId).toBeNull();
    });

    it('LEAD без роли ADMIN: instance → 403, проектная запись → 201 (сквозное право проекта)', async () => {
      // Фактическая семантика: `isAdmin` — только роль `ADMIN`, поэтому `LEAD`
      // instance-запись не заводит (как и до PROP-146, где решал `requireAdmin`);
      // проектное право у него есть (`canEditProjectContent` уровня LEAD).
      const instance = await postRegistry('lead', {
        name: 'lead-instance',
        config: httpConfig(),
        origin: 'instance',
      });
      expect(instance.status).toBe(403);
      expect(await registry.getByName('lead-instance')).toBeNull();

      const project = await postRegistry('lead', {
        name: 'lead-project',
        config: httpConfig(),
        origin: 'project',
        projectId: 'p1',
      });
      expect(project.status).toBe(201);
      const entry = await project.json() as { origin: string; scopeId: string | null };
      expect(entry.origin).toBe('project');
      expect(entry.scopeId).toBe('p1');
    });

    it('stdio в проектной записи → 403 MCP_PROJECT_STDIO_FORBIDDEN (и для ADMIN)', async () => {
      for (const token of ['dev', 'admin'] as const) {
        const res = await postRegistry(token, {
          name: `project-stdio-${token}`,
          config: stdioConfig(),
          origin: 'project',
          projectId: 'p1',
        });
        expect(res.status, token).toBe(403);
        const body = await res.json() as { error: { code: string } };
        expect(body.error.code, token).toBe('MCP_PROJECT_STDIO_FORBIDDEN');
        expect(await registry.getByName(`project-stdio-${token}`)).toBeNull();
      }
    });

    it('stdio без проекта не-ADMIN → 403 FORBIDDEN (stdio = произвольный код на инстансе)', async () => {
      const res = await postRegistry('dev', { name: 'stdio-dev', config: stdioConfig() });
      expect(res.status).toBe(403);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code).toBe('FORBIDDEN');
    });

    it('installer-ключ (scope addons:install) → 201 instance, но stdio ему запрещён', async () => {
      const http = await postRegistry('svc-scope', { name: 'installer-http', config: httpConfig() });
      expect(http.status).toBe(201);
      const entry = await http.json() as { origin: string; trust: string };
      expect(entry.origin).toBe('instance');
      expect(entry.trust).toBe('builtin');

      const stdio = await postRegistry('svc-scope', {
        name: 'installer-stdio',
        config: stdioConfig(),
      });
      expect(stdio.status).toBe(403);
      expect(await registry.getByName('installer-stdio')).toBeNull();
    });

    // --- Видимость (чтение) ------------------------------------------------

    it('GET /registry: своя проектная запись видна, чужая — нет', async () => {
      await registry.add({
        name: 'own-project',
        config: httpConfig(),
        origin: 'project',
        scopeId: 'p1',
      });
      await registry.add({
        name: 'foreign-project',
        config: httpConfig(),
        origin: 'project',
        scopeId: 'p2',
      });
      await registry.add({ name: 'shared', config: httpConfig(), origin: 'instance' });

      const body = await (await listRegistry('dev')).json() as { entries: Array<{ name: string }> };
      expect(body.entries.map((e) => e.name).sort()).toEqual(['own-project', 'shared']);

      const foreign = await (await listRegistry('other')).json() as { entries: Array<{ name: string }> };
      expect(foreign.entries.map((e) => e.name).sort()).toEqual(['foreign-project', 'shared']);
    });

    it('GET /registry: VIEWER видит проектную запись (чтение ≠ изменение)', async () => {
      await registry.add({
        name: 'own-project',
        config: httpConfig(),
        origin: 'project',
        scopeId: 'p1',
      });
      const body = await (await listRegistry('viewer')).json() as { entries: Array<{ name: string }> };
      expect(body.entries.map((e) => e.name)).toEqual(['own-project']);
    });

    it('GET /servers/:name чужой проектной записи → 404, своей → 200', async () => {
      await registry.add({
        name: 'own-project',
        config: httpConfig(),
        origin: 'project',
        scopeId: 'p1',
      });
      const app = makeApp();
      const visible = await app.request('/api/v2/mcp/servers/own-project', {
        headers: { Authorization: 'Bearer editor' },
      });
      expect(visible.status).toBe(200);

      // Существование чужого ресурса не раскрываем: 404, а не 403.
      const hidden = await app.request('/api/v2/mcp/servers/own-project', {
        headers: { Authorization: 'Bearer other' },
      });
      expect(hidden.status).toBe(404);
      const hiddenTools = await app.request('/api/v2/mcp/servers/own-project/tools', {
        headers: { Authorization: 'Bearer other' },
      });
      expect(hiddenTools.status).toBe(404);
      // Instance-запись видна всем аутентифицированным.
      await registry.add({ name: 'shared', config: httpConfig(), origin: 'instance' });
      const shared = await app.request('/api/v2/mcp/servers/shared', {
        headers: { Authorization: 'Bearer other' },
      });
      expect(shared.status).toBe(200);
    });

    // --- Изменение и удаление ---------------------------------------------

    it('PUT/DELETE проектной записи без права на проект → 403', async () => {
      const entry = await registry.add({
        name: 'own-project',
        config: httpConfig(),
        origin: 'project',
        scopeId: 'p1',
        author: { userId: 'developer', username: 'developer' },
        trust: 'community',
      });
      const app = makeApp();
      const put = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer other', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledByDefault: true }),
      });
      expect(put.status).toBe(403);
      const del = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer other' },
      });
      expect(del.status).toBe(403);
      expect(await registry.get(entry.id)).not.toBeNull();

      // Право чтения (VIEWER) прав на изменение не даёт — инвариант 21.
      const viewerPut = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer viewer', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledByDefault: true }),
      });
      expect(viewerPut.status).toBe(403);
    });

    it('PUT/DELETE instance-записи её бывшим автором без ADMIN → 403 (авторство прав не даёт)', async () => {
      const entry = await registry.add({
        name: 'shared',
        config: httpConfig(),
        origin: 'instance',
        trust: 'builtin',
        author: { userId: 'other', username: 'other' },
      });
      const app = makeApp();
      const put = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer other', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledByDefault: true }),
      });
      expect(put.status).toBe(403);
      const del = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer other' },
      });
      expect(del.status).toBe(403);
      expect(await registry.get(entry.id)).not.toBeNull();

      // ADMIN — сквозное право.
      const adminPut = await app.request(`/api/v2/mcp/registry/${entry.id}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabledByDefault: true }),
      });
      expect(adminPut.status).toBe(200);
    });
  });
});
