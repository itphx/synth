/**
 * ADR-071 §2.4: MCP-скоуп сессии — эффективный список и переключение.
 * RBAC: владелец сессии (обычный пользователь) или ADMIN.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, FileStore, EventBus } from '@itphx/synth-core';
import type { ChatOrchestrator } from '@itphx/synth-core';
import type { Session, User, McpServerEffective } from '@itphx/synth-shared';

interface MockUser extends User {
  roles: string[];
}

const USERS: Record<string, MockUser> = {
  owner: { id: 'owner', username: 'owner', roles: ['USER'] } as MockUser,
  other: { id: 'other', username: 'other', roles: ['USER'] } as MockUser,
  admin: { id: 'admin', username: 'admin', roles: ['ADMIN'] } as MockUser,
};

function userFromHeader(header: string | undefined): MockUser | null {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  return m ? USERS[m[1]!] ?? null : null;
}

function createMockKit() {
  const requireAuth = async (c: Context, next: Next) => {
    const user = userFromHeader(c.req.header('Authorization'));
    if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
    c.set('user', user);
    await next();
  };
  return {
    requireAuth,
    requirePermission: () => requireAuth,
    getCurrentUser: async (c: Context) => userFromHeader(c.req.header('Authorization')),
    isAdmin: (c: { get(key: 'user'): unknown }): boolean => {
      const u = c.get('user') as MockUser | undefined;
      return !!u && u.roles.includes('ADMIN');
    },
    hasRole: (c: { get(key: 'user'): unknown }, ...roles: string[]): boolean => {
      const u = c.get('user') as MockUser | undefined;
      return !!u && roles.some((r) => u.roles.includes(r));
    },
  };
}

const ALL_SERVERS = [
  { name: 'sys', origin: 'instance' as const, trust: 'builtin' as const, enabledByDefault: true },
  { name: 'proj', origin: 'project' as const, trust: 'community' as const, enabledByDefault: false },
  { name: 'sess', origin: 'project' as const, trust: 'community' as const, enabledByDefault: false },
];

/** Мок-резолвер: instance defaultOn ∪ session.enabled − session.disabled. */
function resolveMock(session: Session): McpServerEffective[] {
  const enabledList = new Set(session.settings.mcpServers ?? []);
  const disabledList = new Set(session.settings.mcpDisabledServers ?? []);
  return ALL_SERVERS.map((s) => {
    const on = s.enabledByDefault || enabledList.has(s.name);
    const enabled = on && !disabledList.has(s.name);
    return {
      name: s.name,
      level: s.origin === 'instance' ? 'system' : 'session',
      enabled,
      ...(enabled ? {} : { reason: disabledList.has(s.name) ? 'session_optout' as const : 'not_default' as const }),
      connected: false,
      origin: s.origin,
      trust: s.trust,
    };
  });
}

let tmpDir: string;

async function makeApp() {
  const app = new Hono();
  const kit = createMockKit();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    resolveMcpServers: vi.fn(async (session: Session) => resolveMock(session)),
  };
  const routes = createSessionRoutes(
    kit as never,
    sessionManager,
    new EventBus(),
    {} as never,
    vi.fn() as never,
    orchestrator as unknown as ChatOrchestrator,
    { subscribeToSession: vi.fn() } as never,
  );
  app.route('/api/v2/sessions', routes);
  return { app, sessionManager, fileStore };
}

function auth(user: string) {
  return { Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' };
}

describe('Session MCP scope API (ADR-071 §2.4)', () => {
  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-sess-mcp-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seedSession(): Promise<string> {
    const { sessionManager } = await makeApp();
    const session = await sessionManager.createSession({
      title: 'S',
      ownerId: 'owner',
      userId: 'owner',
      settings: { mcpServers: [] },
    });
    return session.id;
  }

  it('GET /:id/mcp без аутентификации → 401', async () => {
    const id = await seedSession();
    const { app } = await makeApp();
    const res = await app.request(`/api/v2/sessions/${id}/mcp`);
    expect(res.status).toBe(401);
  });

  it('GET /:id/mcp owner → эффективный список (системный включён)', async () => {
    const id = await seedSession();
    const { app } = await makeApp();
    const res = await app.request(`/api/v2/sessions/${id}/mcp`, { headers: auth('owner') });
    expect(res.status).toBe(200);
    const body = await res.json() as { servers: McpServerEffective[]; enabled: string[] };
    const sys = body.servers.find((s) => s.name === 'sys')!;
    expect(sys).toMatchObject({ level: 'system', enabled: true, origin: 'instance', trust: 'builtin' });
    expect(body.enabled).toContain('sys');
    const proj = body.servers.find((s) => s.name === 'proj')!;
    expect(proj).toMatchObject({ level: 'session', enabled: false, reason: 'not_default' });
  });

  it('GET /:id/mcp не-владелец → 403, admin → 200', async () => {
    const id = await seedSession();
    const { app } = await makeApp();
    const denied = await app.request(`/api/v2/sessions/${id}/mcp`, { headers: auth('other') });
    expect(denied.status).toBe(403);
    const allowed = await app.request(`/api/v2/sessions/${id}/mcp`, { headers: auth('admin') });
    expect(allowed.status).toBe(200);
  });

  it('PUT /:id/mcp opt-out системного сервера → reason=session_optout', async () => {
    const id = await seedSession();
    const { app, sessionManager } = await makeApp();
    const res = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('owner'),
      body: JSON.stringify({ name: 'sys', enabled: false }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { servers: McpServerEffective[] };
    const sys = body.servers.find((s) => s.name === 'sys')!;
    expect(sys).toMatchObject({ level: 'system', enabled: false, reason: 'session_optout' });

    const saved = await sessionManager.getSession(id);
    expect(saved!.settings.mcpDisabledServers).toContain('sys');
  });

  it('PUT /:id/mcp включение сервера и полная замена', async () => {
    const id = await seedSession();
    const { app, sessionManager } = await makeApp();

    const on = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('owner'),
      body: JSON.stringify({ name: 'sess', enabled: true }),
    });
    expect(on.status).toBe(200);
    expect((await sessionManager.getSession(id))!.settings.mcpServers).toContain('sess');

    const replace = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('owner'),
      body: JSON.stringify({ mcpServers: ['proj'], mcpDisabledServers: ['sess'] }),
    });
    expect(replace.status).toBe(200);
    const saved = await sessionManager.getSession(id);
    expect(saved!.settings.mcpServers).toEqual(['proj']);
    expect(saved!.settings.mcpDisabledServers).toEqual(['sess']);
  });

  it('PUT /:id/mcp неизвестный сервер → 400, не-владелец → 403', async () => {
    const id = await seedSession();
    const { app } = await makeApp();

    const unknown = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('owner'),
      body: JSON.stringify({ name: 'nope', enabled: true }),
    });
    expect(unknown.status).toBe(400);

    const denied = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('other'),
      body: JSON.stringify({ name: 'sess', enabled: true }),
    });
    expect(denied.status).toBe(403);
  });

  it('PUT /:id/mcp: сообщение в истории цело, updatedAt сдвинут (паритет updateSession)', async () => {
    const id = await seedSession();
    const { app, sessionManager, fileStore } = await makeApp();
    // «Свидетель» — уже записанное сообщение: правка MCP-скоупа не должна
    // переписывать историю снимком.
    await sessionManager.addMessage(id, {
      id: 'witness',
      role: 'user' as never,
      seq: 0,
      origin: 'local',
      parts: [{ id: 'p1', type: 'text', data: 'свидетель' }],
      content: 'свидетель',
      createdAt: new Date().toISOString(),
      disabled: false,
      pinned: false,
      hidden: false,
    } as never);
    const OLD_STAMP = '2020-01-01T00:00:00.000Z';
    const current = await sessionManager.getSession(id);
    await fileStore.save({ ...current!, updatedAt: OLD_STAMP });

    const res = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('owner'),
      body: JSON.stringify({ name: 'sess', enabled: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { mcpServers: string[]; servers: McpServerEffective[] };
    // Ответ прежний: включённый сервер и эффективный список.
    expect(body.mcpServers).toEqual(['sess']);
    expect(body.servers.find((s) => s.name === 'sess')).toMatchObject({ enabled: true });

    const saved = await sessionManager.getSession(id);
    expect(saved!.messages.map((m) => m.content)).toEqual(['свидетель']);
    // Паритет: прежний `updateSession` двигал `updatedAt`.
    expect(saved!.updatedAt).not.toBe(OLD_STAMP);
  });

  it('GET /:id/mcp несуществующей сессии → 404', async () => {
    const { app } = await makeApp();
    const res = await app.request('/api/v2/sessions/nope/mcp', { headers: auth('owner') });
    expect(res.status).toBe(404);
  });

  // PROP-154 (Ф1): архивная сессия — read-only: смена MCP-скоупа → 409.
  it('PUT /:id/mcp архивной сессии → 409 SESSION_ARCHIVED, настройки не изменились', async () => {
    const id = await seedSession();
    const { app, sessionManager } = await makeApp();
    await sessionManager.mutateMeta(id, (meta) => {
      meta.archivedAt = new Date().toISOString();
    });

    const res = await app.request(`/api/v2/sessions/${id}/mcp`, {
      method: 'PUT',
      headers: auth('owner'),
      body: JSON.stringify({ name: 'sess', enabled: true }),
    });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('SESSION_ARCHIVED');

    const meta = await sessionManager.getSessionMeta(id);
    expect(meta?.settings.mcpServers ?? []).not.toContain('sess');
    expect(meta?.settings.mcpDisabledServers ?? []).not.toContain('sess');

    // Чтение MCP-скоупа архивной сессии по-прежнему разрешено.
    const read = await app.request(`/api/v2/sessions/${id}/mcp`, { headers: auth('owner') });
    expect(read.status).toBe(200);
  });
});
