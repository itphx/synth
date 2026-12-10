/**
 * ADR-157: managed-контур (backend) — отказ приёма по **hard**-бюджету.
 *
 * Backend монтирует core-фабрику сессий и передаёт ей `budgetAdmission` (тот же
 * шов, что у WS-канала, cron/таймеров и очереди). Здесь проверяется проводка:
 * `POST /api/v2/sessions/:id/prompt` → `429 BUDGET_EXHAUSTED` с плоскими
 * `details{scope, period, limit, used, currency?}`, без постановки в очередь;
 * при снятом лимите приём работает как раньше (`202`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, FileStore, EventBus, ProjectStore } from '@itphx/synth-core';
import { BudgetExhaustedError } from '@itphx/synth-core';
import type { ChatOrchestrator } from '@itphx/synth-core';
import type { Message, User } from '@itphx/synth-shared';

interface MockUser extends User {
  roles: string[];
}

const USERS: Record<string, MockUser> = {
  user1: { id: 'user1', username: 'user1', roles: ['USER'] } as MockUser,
};

function userFromHeader(header: string | undefined): MockUser | null {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  return match ? USERS[match[1]!] ?? null : null;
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
    requirePermission: (...roles: string[]) => async (c: Context, next: Next) => {
      const user = userFromHeader(c.req.header('Authorization'));
      if (!user || !roles.some((role) => user.roles.includes(role))) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403);
      }
      c.set('user', user);
      await next();
    },
    getCurrentUser: async (c: Context) => userFromHeader(c.req.header('Authorization')),
    isAdmin: (c: { get(key: 'user'): unknown }): boolean => {
      const user = c.get('user') as MockUser | undefined;
      return !!user && user.roles.includes('ADMIN');
    },
    hasRole: (c: { get(key: 'user'): unknown }, ...roles: string[]): boolean => {
      const user = c.get('user') as MockUser | undefined;
      return !!user && roles.some((role) => user.roles.includes(role));
    },
  };
}

let tmpDir: string;

/** Приложение managed-сессий с заданным швом бюджета. */
async function makeApp(
  budgetAdmission: (sessionId: string, message?: Message) => Promise<Error | null>,
) {
  const app = new Hono();
  const kit = createMockKit();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const processMessage = vi.fn().mockResolvedValue({});
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    resolveMcpServers: vi.fn(async () => []),
    createProcessMessage: () => processMessage,
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: unknown) => message),
    cancel: vi.fn(),
  };
  const routes = createSessionRoutes(
    kit as never,
    sessionManager,
    new EventBus(),
    { createProcessor: vi.fn(), isRunning: vi.fn().mockReturnValue(false) } as never,
    processMessage as never,
    orchestrator as unknown as ChatOrchestrator,
    { subscribeToSession: vi.fn().mockResolvedValue(undefined), unsubscribeFromSession: vi.fn() } as never,
    undefined,
    projectStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    // ADR-157: шов hard-бюджета — последний параметр фабрики.
    budgetAdmission,
  );
  app.route('/api/v2/sessions', routes);
  return { app, sessionManager, processMessage };
}

function exhaustion(): BudgetExhaustedError {
  return new BudgetExhaustedError({
    scope: 'user',
    period: 'month',
    limit: 50,
    used: 75,
    currency: 'USD',
  });
}

describe('backend: приём промпта при исчерпанном hard-бюджете (ADR-157)', () => {
  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-backend-budget-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const auth = { Authorization: 'Bearer user1', 'Content-Type': 'application/json' };

  it('hard-превышение → 429 BUDGET_EXHAUSTED с details, в очередь ничего не попало', async () => {
    const admission = vi.fn(async () => exhaustion());
    const { app, sessionManager, processMessage } = await makeApp(admission);
    const session = await sessionManager.createSession({ title: 'B', userId: 'user1' });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(429);
    const body = await res.json() as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe('BUDGET_EXHAUSTED');
    expect(body.error.details).toEqual({
      scope: 'user',
      period: 'month',
      limit: 50,
      used: 75,
      currency: 'USD',
    });
    expect(admission).toHaveBeenCalledTimes(1);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toEqual([]);
    expect(processMessage).not.toHaveBeenCalled();
  });

  it('лимит не исчерпан → 202 и сообщение в очереди', async () => {
    const { app, sessionManager } = await makeApp(async () => null);
    const session = await sessionManager.createSession({ title: 'B', userId: 'user1' });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ content: 'привет' }),
    });

    expect(res.status).toBe(202);
    expect((await sessionManager.getSession(session.id))!.pendingMessages).toHaveLength(1);
  });
});
