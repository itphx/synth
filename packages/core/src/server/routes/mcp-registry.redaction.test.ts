/**
 * ADR-105: маскирование секретов `config.env` MCP-реестра на границе API.
 *
 * Секрет (`GITEA_TOKEN=…` в stdio-сервере) нужен только транспорту внутри
 * процесса: в выдаче `GET/POST/PUT /api/v2/mcp/registry*` и `/servers*` значение
 * заменено маской (`MCP_REDACTED_VALUE`). Запись не теряет секрет:
 * - `POST` с маской → `400` (создавать запись с маской нельзя);
 * - `PUT` с маской → «оставить как было» (round-trip из UI не затирает токен);
 * - `PUT` с маской для несуществующего ключа → `400`.
 *
 * Матрица — для `ADMIN` **и** обычного `USER`: маска не зависит от роли.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServerConfig } from '@itphx/synth-shared';
import { MCP_REDACTED_VALUE } from '@itphx/synth-shared';
import { McpRegistryStore } from '../../index.js';
import type { McpManager } from '../../engine/mcp/index.js';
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
};

const SECRET = 'ghp_supersecrettoken';
const PUBLIC_URL = 'http://93.184.216.34/mcp';

/** stdio-сервер с токеном в `env` — типовой случай (gitea и подобные). */
const stdioWithSecret = (): McpServerConfig => ({
  type: 'stdio',
  command: 'node',
  args: ['s.js'],
  env: { GITEA_TOKEN: SECRET, GITEA_URL: 'https://gitea.example' },
});

/** Пользовательский HTTP/SSE-сервер с тем же секретом в `env`. */
const httpWithSecret = (): McpServerConfig => ({
  type: 'sse',
  url: PUBLIC_URL,
  env: { GITEA_TOKEN: SECRET },
});

function resolveAuth(header: string | undefined): MockUser | null {
  const token = header?.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  return USERS[token] ?? null;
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

describe('createMcpRegistryRoutes: маскирование секретов env', () => {
  let registry: McpRegistryStore;
  let tmpDir: string;
  let mcpManager: ReturnType<typeof createMockMcpManager>;

  function makeApp() {
    const app = new Hono();
    app.use('*', async (c: Context, next: Next) => {
      const user = resolveAuth(c.req.header('Authorization'));
      if (user) c.set('user', user);
      await next();
    });
    app.route('/api/v2/mcp', createMcpRegistryRoutes(
      { requireAuth: async (c: Context, next: Next) => {
        const user = resolveAuth(c.req.header('Authorization'));
        if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
        c.set('user', user);
        await next();
      } },
      mcpManager as unknown as McpManager,
      null,
      // Политики сети нет — проверка адреса не мешает сценариям записи.
      { registry },
    ));
    return app;
  }

  function request(token: string, path: string, init?: { method?: string; body?: unknown }) {
    return makeApp().request(path, {
      method: init?.method ?? 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-mcp-redaction-'));
    registry = new McpRegistryStore({ dataDir: tmpDir });
    mcpManager = createMockMcpManager();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  // ── Чтение: значения `env` — маска, ключи сохранены ───────────────────────

  it.each(['admin', 'dev'])('GET /registry: значения env замаскированы (роль %s)', async (token) => {
    await registry.add({ name: 'gitea', config: stdioWithSecret(), origin: 'instance', trust: 'builtin' });

    const res = await request(token, '/api/v2/mcp/registry');
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);

    const body = JSON.parse(raw) as {
      entries: Array<{ name: string; config: { env?: Record<string, string> } }>;
    };
    expect(body.entries).toHaveLength(1);
    const env = body.entries[0]!.config.env;
    // Ключи и их порядок сохранены, значения — маска.
    expect(Object.keys(env ?? {})).toEqual(['GITEA_TOKEN', 'GITEA_URL']);
    expect(env).toEqual({ GITEA_TOKEN: MCP_REDACTED_VALUE, GITEA_URL: MCP_REDACTED_VALUE });
    // Хранилище внутри процесса держит реальное значение.
    expect((await registry.getByName('gitea'))?.config.env?.GITEA_TOKEN).toBe(SECRET);
  });

  it.each(['admin', 'dev'])('GET /servers/:name: значения env замаскированы (роль %s)', async (token) => {
    await registry.add({ name: 'gitea', config: stdioWithSecret(), origin: 'instance', trust: 'builtin' });

    const res = await request(token, '/api/v2/mcp/servers/gitea');
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw) as { config: { env?: Record<string, string> } };
    expect(body.config.env?.['GITEA_TOKEN']).toBe(MCP_REDACTED_VALUE);
  });

  it('GET /servers: значения env замаскированы', async () => {
    await registry.add({ name: 'gitea', config: stdioWithSecret(), origin: 'instance', trust: 'builtin' });

    const res = await request('dev', '/api/v2/mcp/servers');
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw) as { gitea: { config: { env?: Record<string, string> } } };
    expect(body.gitea.config.env?.['GITEA_TOKEN']).toBe(MCP_REDACTED_VALUE);
  });

  // ── Создание: ответ с маской, маска во входе — 400 ────────────────────────

  it('POST /registry (ADMIN, stdio): 201, ответ с маской', async () => {
    const res = await request('admin', '/api/v2/mcp/registry', {
      method: 'POST',
      body: { name: 'gitea', config: stdioWithSecret() },
    });
    expect(res.status).toBe(201);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);
    const entry = JSON.parse(raw) as { config: { env?: Record<string, string> } };
    expect(entry.config.env).toEqual({
      GITEA_TOKEN: MCP_REDACTED_VALUE,
      GITEA_URL: MCP_REDACTED_VALUE,
    });
  });

  it('POST /registry (USER, проектная запись): 201, ответ с маской', async () => {
    const res = await request('dev', '/api/v2/mcp/registry', {
      method: 'POST',
      // PROP-146: обычный пользователь заводит запись в проекте (нужен projectId).
      body: { name: 'user-sse', config: httpWithSecret(), origin: 'project', projectId: 'p1' },
    });
    expect(res.status).toBe(201);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);
    const entry = JSON.parse(raw) as { config: { env?: Record<string, string> } };
    expect(entry.config.env?.['GITEA_TOKEN']).toBe(MCP_REDACTED_VALUE);
    // Сохранено реальное значение.
    expect((await registry.getByName('user-sse'))?.config.env?.GITEA_TOKEN).toBe(SECRET);
  });

  it('POST /registry с маской в env → 400, значения в тексте ошибки нет', async () => {
    const res = await request('admin', '/api/v2/mcp/registry', {
      method: 'POST',
      body: {
        name: 'gitea',
        config: { type: 'stdio', command: 'node', env: { GITEA_TOKEN: MCP_REDACTED_VALUE } },
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('GITEA_TOKEN');
    expect(await registry.getByName('gitea')).toBeNull();
  });

  it('POST /servers с маской в env → 400', async () => {
    const res = await request('admin', '/api/v2/mcp/servers', {
      method: 'POST',
      body: {
        name: 'gitea',
        config: { type: 'stdio', command: 'node', env: { GITEA_TOKEN: MCP_REDACTED_VALUE } },
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(await registry.getByName('gitea')).toBeNull();
  });

  // ── Обновление: ответ с маской, маска = «оставить как было» ───────────────

  it.each([
    { token: 'admin', config: stdioWithSecret, origin: 'instance' as const, scopeId: null, args: ['s.js', '--verbose'] },
    // PROP-146: пользовательская запись — проектная (своё право редактирования
    // проекта проверяется на границе; здесь важен round-trip маски).
    { token: 'dev', config: httpWithSecret, origin: 'project' as const, scopeId: 'p1', args: undefined },
  ])('PUT /registry/:id: ответ с маской, прежнее значение сохранено (роль $token)', async (variant) => {
    const created = await registry.add({
      name: 'gitea',
      config: variant.config(),
      origin: variant.origin,
      scopeId: variant.scopeId,
      trust: variant.origin === 'instance' ? 'builtin' : 'community',
      author: { userId: 'developer', username: 'developer' },
    });

    // Round-trip из UI: форма шлёт конфиг, прочитанный из API (env = маска).
    const res = await request(variant.token, `/api/v2/mcp/registry/${created.id}`, {
      method: 'PUT',
      body: {
        config: { ...variant.config(), env: { GITEA_TOKEN: MCP_REDACTED_VALUE } },
      },
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);
    const entry = JSON.parse(raw) as { config: { env?: Record<string, string> } };
    expect(entry.config.env?.['GITEA_TOKEN']).toBe(MCP_REDACTED_VALUE);

    // Реальное значение не затёрто маской.
    expect((await registry.getByName('gitea'))?.config.env?.GITEA_TOKEN).toBe(SECRET);
  });

  it('PUT /registry/:id: маска сохраняет прежние значения всех ключей env', async () => {
    const created = await registry.add({
      name: 'gitea',
      config: stdioWithSecret(),
      origin: 'instance',
      trust: 'builtin',
      author: { userId: 'developer', username: 'developer' },
    });

    const res = await request('admin', `/api/v2/mcp/registry/${created.id}`, {
      method: 'PUT',
      body: {
        config: {
          type: 'stdio',
          command: 'node',
          args: ['s.js', '--verbose'],
          env: { GITEA_TOKEN: MCP_REDACTED_VALUE, GITEA_URL: MCP_REDACTED_VALUE },
        },
      },
    });
    expect(res.status).toBe(200);

    const stored = await registry.getByName('gitea');
    expect(stored?.config.env).toEqual({ GITEA_TOKEN: SECRET, GITEA_URL: 'https://gitea.example' });
    // Прочие правки конфига применились.
    expect(stored?.config.args).toEqual(['s.js', '--verbose']);
  });

  it('PUT /servers/:name: маска в env сохраняет прежнее значение', async () => {
    await registry.add({ name: 'gitea', config: stdioWithSecret(), origin: 'instance', trust: 'builtin' });

    const res = await request('admin', '/api/v2/mcp/servers/gitea', {
      method: 'PUT',
      body: { type: 'stdio', command: 'node', env: { GITEA_TOKEN: MCP_REDACTED_VALUE } },
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw) as { config: { env?: Record<string, string> } };
    expect(body.config.env?.['GITEA_TOKEN']).toBe(MCP_REDACTED_VALUE);
    expect((await registry.getByName('gitea'))?.config.env?.GITEA_TOKEN).toBe(SECRET);
  });

  it('PUT /registry/:id: маска для несуществующего ключа env → 400', async () => {
    const created = await registry.add({
      name: 'gitea',
      config: stdioWithSecret(),
      origin: 'instance',
      trust: 'builtin',
      author: { userId: 'developer', username: 'developer' },
    });

    // PROP-146: instance-запись меняет только ADMIN — берём ADMIN-токен.
    const res = await request('admin', `/api/v2/mcp/registry/${created.id}`, {
      method: 'PUT',
      body: {
        config: {
          type: 'stdio',
          command: 'node',
          env: { GITEA_TOKEN: MCP_REDACTED_VALUE, GITLAB_TOKEN: MCP_REDACTED_VALUE },
        },
      },
    });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('GITLAB_TOKEN');
    // Запись не тронута.
    const stored = await registry.getByName('gitea');
    expect(stored?.config.env).toEqual({ GITEA_TOKEN: SECRET, GITEA_URL: 'https://gitea.example' });
  });

  // ── Регресс: конфиг без env отдаётся как раньше ───────────────────────────

  it('запись без env работает как раньше (чтение и запись)', async () => {
    const config: McpServerConfig = { type: 'stdio', command: 'node', args: ['s.js'] };
    const created = await request('admin', '/api/v2/mcp/registry', {
      method: 'POST',
      body: { name: 'plain', config },
    });
    expect(created.status).toBe(201);
    const entry = await created.json() as { id: string; config: McpServerConfig };
    expect(entry.config).toEqual(config);

    const updated = await request('admin', `/api/v2/mcp/registry/${entry.id}`, {
      method: 'PUT',
      body: { config: { ...config, args: ['s.js', '--flag'] } },
    });
    expect(updated.status).toBe(200);
    const patched = await updated.json() as { config: McpServerConfig };
    expect(patched.config).toEqual({ ...config, args: ['s.js', '--flag'] });

    const list = await request('dev', '/api/v2/mcp/registry');
    const body = await list.json() as { entries: Array<{ name: string; config: McpServerConfig }> };
    expect(body.entries[0]!.config).toEqual({ ...config, args: ['s.js', '--flag'] });
  });
});
