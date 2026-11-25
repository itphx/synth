/**
 * F-P1c (security-аудит, тот же класс, что F-P1): `source_session_id` —
 * идентификатор **чужого ресурса** в ТЕЛЕ запроса (`POST /:id/messages/merge`,
 * `POST /:id/references`). Prefix-guard проверяет только ЦЕЛЕВУЮ сессию из
 * пути, поэтому раньше можно было скопировать сообщения любой сессии в свою
 * (или получить ссылку на чужие сообщения), зная её id.
 *
 * Правило: источник читается только тем, кому он **доступен на чтение**
 * (владелец, участник проекта с правом чтения, `ADMIN`/`LEAD`); иначе `403`,
 * несуществующий источник — `404` (существование чужой сессии отдельным кодом
 * не подтверждается).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole } from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';

interface RequestActor {
  userId: string;
  elevated: boolean;
}

function actorOf(c: Context): RequestActor {
  const role = c.req.header('x-role') ?? 'USER';
  return {
    userId: c.req.header('x-user') ?? 'local',
    elevated: role === 'ADMIN' || role === 'LEAD',
  };
}

function createMockAuth() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  };
}

function createMockQueueManager() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

interface TestWorld {
  app: Hono;
  sessionManager: SessionManager;
}

/** Песочница core-фабрики: доступ — владелец сессии, сквозной — ADMIN/LEAD. */
function createTestApp(tmpDir: string): TestWorld {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus: new EventBus(),
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
    },
    {
      resolveUserId: (c) => actorOf(c).userId,
      canAccess: (session, _c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId;
      },
      resolveElevated: (c) => actorOf(c).elevated,
    },
  ));
  return { app, sessionManager };
}

function headers(actor: RequestActor): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-user': actor.userId,
    ...(actor.elevated ? { 'x-role': 'ADMIN' } : {}),
  };
}

/** Сообщение с явным `seq` — merge режет источник по диапазону `seq`. */
function userMessage(sessionId: string, seq: number, content: string): Message {
  return {
    id: `msg_${sessionId}_${seq}`,
    role: MessageRole.USER,
    seq,
    parts: [{ type: 'text', data: content }],
    content,
    createdAt: new Date().toISOString(),
  } as Message;
}

describe('F-P1c: source_session_id (merge/references) — доступ к источнику проверяется на границе', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-source-access-'));
    world = createTestApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия `owner` с одним сообщением (`seq: 1`). */
  async function seedOwnedSession(owner: string, content = 'секрет'): Promise<string> {
    const session = await world.sessionManager.createSession({
      title: `source-${owner}`,
      userId: owner,
      ownerId: owner,
    });
    await world.sessionManager.addMessage(session.id, userMessage(session.id, 1, content));
    return session.id;
  }

  async function merge(
    targetId: string,
    actor: RequestActor,
    sourceSessionId: string,
  ): Promise<Response> {
    return world.app.request(`/api/v2/sessions/${targetId}/messages/merge`, {
      method: 'POST',
      headers: headers(actor),
      body: JSON.stringify({ source_session_id: sourceSessionId, source_range: [1, 1] }),
    });
  }

  it('чужой источник: POST /:id/messages/merge → 403, сообщения не скопированы', async () => {
    const source = await seedOwnedSession('alice', 'секрет alice');
    const target = await seedOwnedSession('bob', 'своё');

    const res = await merge(target, { userId: 'bob', elevated: false }, source);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const targetSession = await world.sessionManager.getSession(target);
    expect(targetSession?.messages.some((m) => m.content.includes('секрет alice'))).toBe(false);
  });

  it('свой источник доступен: merge → 201 и сообщение скопировано', async () => {
    const mine = await seedOwnedSession('bob', 'моё первое');
    const target = await seedOwnedSession('bob', 'второе');

    const res = await merge(target, { userId: 'bob', elevated: false }, mine);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { messages: Array<{ content: string }> };
    expect(body.messages.map((m) => m.content)).toContain('моё первое');
  });

  it('несуществующий источник → 404 (существование чужого id не подтверждается)', async () => {
    const target = await seedOwnedSession('bob');
    const res = await merge(target, { userId: 'bob', elevated: false }, 'no-such-session');
    expect(res.status).toBe(404);
  });

  it('сквозной доступ (ADMIN) читает чужой источник', async () => {
    const source = await seedOwnedSession('alice', 'секрет alice');
    const target = await seedOwnedSession('bob');
    const res = await merge(target, { userId: 'admin-user', elevated: true }, source);
    expect(res.status).toBe(201);
  });

  it('ссылка на чужую сессию: POST /:id/references → 403', async () => {
    const source = await seedOwnedSession('alice');
    const target = await seedOwnedSession('bob');
    const res = await world.app.request(`/api/v2/sessions/${target}/references`, {
      method: 'POST',
      headers: headers({ userId: 'bob', elevated: false }),
      body: JSON.stringify({ source_session_id: source }),
    });
    expect(res.status).toBe(403);
    expect(await world.sessionManager.getReferences(target)).toHaveLength(0);
  });

  it('ссылка на свою сессию создаётся (201)', async () => {
    const mine = await seedOwnedSession('bob');
    const target = await seedOwnedSession('bob');
    const res = await world.app.request(`/api/v2/sessions/${target}/references`, {
      method: 'POST',
      headers: headers({ userId: 'bob', elevated: false }),
      body: JSON.stringify({ source_session_id: mine, label: 'соседняя' }),
    });
    expect(res.status).toBe(201);
    expect(await world.sessionManager.getReferences(target)).toHaveLength(1);
  });
});
