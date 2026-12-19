/**
 * `GET /api/v2/sessions/:id/messages/search` — серверный поиск по истории
 * сессии: 400 на короткий/пустой `q`, 404 на несуществующую сессию, 200 с
 * хитами (snake_case DTO), пагинация `before`/`has_more`/`next_before`,
 * доступ — граничный prefix-guard (гость 401, чужой 403).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import type { SessionRoutesAuth } from './sessions.js';
import { generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';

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

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    getPromptInfo: vi.fn().mockResolvedValue({}),
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

function createAuth(): SessionRoutesAuth {
  return {
    requireAuth: async (c: Context, next: Next) => {
      if (!c.req.header('authorization')) {
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }, 401);
      }
      await next();
    },
  } as unknown as SessionRoutesAuth;
}

function makeMessage(content: string, overrides: Partial<Message> = {}): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...overrides,
  };
}

interface SearchResponse {
  hits: Array<{
    message_id: string;
    seq: number;
    role: string;
    author?: string;
    created_at: string;
    snippet: string;
    match_count: number;
  }>;
  has_more: boolean;
  next_before: number | null;
}

describe('GET /api/v2/sessions/:id/messages/search', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let app: Hono;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-search-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const orchestrator = createMockOrchestrator();
    app = new Hono();
    app.route('/api/v2/sessions', createSessionRoutes(
      createAuth(),
      {
        sessionManager,
        eventBus: new EventBus(),
        queueManager: createMockQueueManager() as never,
        processMessage: orchestrator.createProcessMessage() as never,
        orchestrator: orchestrator as never,
      },
      { resolveUserId: () => 'local' },
    ));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seed(ownerId = 'local'): Promise<string> {
    const session = await sessionManager.createSession({ title: 'S', userId: ownerId, ownerId });
    await sessionManager.addMessage(session.id, makeMessage('needle human', { author: 'local' }));
    await sessionManager.addMessage(session.id, makeMessage('needle service', { metadata: { type: 'timer_fired' } }));
    await sessionManager.addMessage(session.id, makeMessage('needle assistant', { role: MessageRole.ASSISTANT }));
    return session.id;
  }

  it('200 с хитами: snake_case DTO, служебные исключены, assistant включён', async () => {
    const sessionId = await seed();

    const res = await app.request(
      `/api/v2/sessions/${sessionId}/messages/search?q=needle`,
      { headers: { authorization: 'Bearer test' } },
    );

    expect(res.status).toBe(200);
    const body = await res.json() as SearchResponse;
    expect(body.hits.map((hit) => hit.role)).toEqual(['assistant', 'user']);
    expect(body.hits[1]!.author).toBe('local');
    expect(body.hits[0]!.snippet).toContain('needle assistant');
    expect(body.hits[0]!.match_count).toBe(1);
    expect(typeof body.hits[0]!.message_id).toBe('string');
    expect(typeof body.hits[0]!.created_at).toBe('string');
    expect(body.has_more).toBe(false);
    expect(body.next_before).toBeNull();
  });

  it('пагинация: limit=1 → has_more и next_before, вторая страница — старше', async () => {
    const sessionId = await seed();

    const first = await app.request(
      `/api/v2/sessions/${sessionId}/messages/search?q=needle&limit=1`,
      { headers: { authorization: 'Bearer test' } },
    );
    const firstBody = await first.json() as SearchResponse;
    expect(firstBody.hits).toHaveLength(1);
    expect(firstBody.has_more).toBe(true);
    expect(firstBody.next_before).toBe(firstBody.hits[0]!.seq);

    const second = await app.request(
      `/api/v2/sessions/${sessionId}/messages/search?q=needle&limit=1&before=${firstBody.next_before}`,
      { headers: { authorization: 'Bearer test' } },
    );
    const secondBody = await second.json() as SearchResponse;
    expect(secondBody.hits).toHaveLength(1);
    expect(secondBody.hits[0]!.seq).toBeLessThan(firstBody.hits[0]!.seq);
    expect(secondBody.has_more).toBe(false);
    expect(secondBody.next_before).toBeNull();
  });

  it('400 VALIDATION_ERROR на короткий q и на отсутствующий q', async () => {
    const sessionId = await seed();
    for (const query of ['?q=ab', '?q=', '']) {
      const res = await app.request(
        `/api/v2/sessions/${sessionId}/messages/search${query}`,
        { headers: { authorization: 'Bearer test' } },
      );
      expect(res.status, query).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('400 на нечисловой limit и нечисловой before', async () => {
    const sessionId = await seed();
    for (const query of ['q=needle&limit=abc', 'q=needle&before=abc', 'q=needle&before=-1']) {
      const res = await app.request(
        `/api/v2/sessions/${sessionId}/messages/search?${query}`,
        { headers: { authorization: 'Bearer test' } },
      );
      expect(res.status, query).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('404 NOT_FOUND на несуществующую сессию', async () => {
    const res = await app.request(
      '/api/v2/sessions/non-existent/messages/search?q=needle',
      { headers: { authorization: 'Bearer test' } },
    );
    expect(res.status).toBe(404);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('401 без аутентификации', async () => {
    const sessionId = await seed();
    const res = await app.request(`/api/v2/sessions/${sessionId}/messages/search?q=needle`);
    expect(res.status).toBe(401);
  });

  it('403 на чужую сессию (как у списка сообщений)', async () => {
    const sessionId = await seed('someone-else');
    const res = await app.request(
      `/api/v2/sessions/${sessionId}/messages/search?q=needle`,
      { headers: { authorization: 'Bearer test' } },
    );
    expect(res.status).toBe(403);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });
});
