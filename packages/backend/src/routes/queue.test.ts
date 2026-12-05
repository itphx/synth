import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQueueRoutes } from './queue.js';
import { SessionManager, EventBus, FileStore } from '@itphx/synth-core';
import { generateId, MessageRole, nowISO, makeTextPart } from '@itphx/synth-shared';
import type { BusEvent, Message } from '@itphx/synth-shared';

/** Тело ответа `POST /api/v2/queue/:sessionId/return` — тексты возвращённых сообщений. */
interface QueueReturnBody {
  texts: string[];
}

/** Тело ответа `POST /api/v2/queue/:sessionId/resume`. */
interface QueueResumeBody {
  resumed: boolean;
  /**
   * Исход единого шва восстановления (`sessions/continue-work.ts`):
   * `resumed` | `retried` | `queued` | `child_started` | `nothing_to_resume`.
   */
  status: string;
  pending_count: number;
}

/** Тело ошибки HTTP-ответа: код и сообщение. */
interface ApiErrorBody {
  error: { code?: string; message?: string };
}

function makeMessage(content = 'Привет'): Message {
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
    author: 'user',
    metadata: { stream_id: generateId() },
  };
}

function createMockKit() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
    requirePermission: () => async (_c: Context, next: Next) => { await next(); },
    getCurrentUser: () => ({
      id: 'test-user',
      username: 'test-user',
      roles: ['USER'],
      preferredLanguage: 'ru',
      createdAt: '',
      teamRole: 'USER',
      notes: '',
      interviewCompleted: false,
    }),
  };
}

function createMockQueueManager() {
  return {
    stop: vi.fn(),
    createProcessor: vi.fn(),
    retryNow: vi.fn().mockReturnValue(false),
    cancelRetry: vi.fn().mockResolvedValue(false),
    isRunning: vi.fn().mockReturnValue(false),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
  };
}

function createTestApp(tmpDir: string) {
  const app = new Hono();
  const kit = createMockKit();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const processMessage = vi.fn<Parameters<typeof createQueueRoutes>[4]>(async () => ({}));

  const queueRoutes = createQueueRoutes(
    // Фейк: из AuthKit реализованы только requireAuth/requirePermission/getCurrentUser.
    kit as unknown as Parameters<typeof createQueueRoutes>[0],
    sessionManager,
    // Фейк: из QueueProcessorManager реализованы только методы, нужные роутам очереди.
    queueManager as unknown as Parameters<typeof createQueueRoutes>[2],
    eventBus,
    processMessage,
  );

  app.route('/api/v2/queue', queueRoutes);
  return { app, sessionManager, eventBus, queueManager };
}

describe('Queue API Routes', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-queue-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('POST /api/v2/queue/:sessionId/return', () => {
    it('без index возвращает все тексты, очищает очередь и удаляет user-сообщения из истории', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'R', userId: 'test-user' });
      const msg1 = makeMessage('первое');
      const msg2 = makeMessage('второе');
      await sessionManager.addPendingMessage(session.id, msg1);
      await sessionManager.addPendingMessage(session.id, msg2);
      await sessionManager.addMessage(session.id, msg1);
      await sessionManager.addMessage(session.id, msg2);

      const res = await app.request(`/api/v2/queue/${session.id}/return`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as QueueReturnBody;
      expect(body.texts).toEqual(['первое', 'второе']);

      const s = await sessionManager.getSession(session.id);
      expect(s!.pendingMessages).toHaveLength(0);
      expect(s!.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(0);
    });

    it('с index=N возвращает одно сообщение и удаляет только его', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'R', userId: 'test-user' });
      const msg1 = makeMessage('первое');
      const msg2 = makeMessage('второе');
      await sessionManager.addPendingMessage(session.id, msg1);
      await sessionManager.addPendingMessage(session.id, msg2);
      await sessionManager.addMessage(session.id, msg1);
      await sessionManager.addMessage(session.id, msg2);

      const res = await app.request(`/api/v2/queue/${session.id}/return?index=0`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as QueueReturnBody;
      expect(body.texts).toEqual(['первое']);

      const s = await sessionManager.getSession(session.id);
      expect(s!.pendingMessages).toHaveLength(1);
      expect(s!.pendingMessages[0]!.content).toBe('второе');
      expect(s!.messages.filter((m) => m.role === MessageRole.USER && m.content === 'первое')).toHaveLength(0);
      expect(s!.messages.filter((m) => m.role === MessageRole.USER && m.content === 'второе')).toHaveLength(1);
    });

    it('не удаляет из истории сообщение активного (не отменённого) стрима', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'R', userId: 'test-user' });
      const active = makeMessage('активное');
      const queued = makeMessage('в очереди');
      await sessionManager.addPendingMessage(session.id, active);
      await sessionManager.addPendingMessage(session.id, queued);
      await sessionManager.addMessage(session.id, active);
      await sessionManager.addMessage(session.id, queued);

      const activeStreamId = active.metadata!.stream_id as string;
      await sessionManager.mutateMeta(session.id, (meta) => {
        meta.currentStream = {
          streamId: activeStreamId,
          message: active.content,
          agentRole: active.agentRole,
          startedAt: nowISO(),
          cancelled: false,
        };
      });

      const res = await app.request(`/api/v2/queue/${session.id}/return`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as QueueReturnBody;
      // Изменено (репорт владельца 2026-12-02): «вернуть всё» возвращает только
      // `queued`. Сообщение в работе (`starting`, его `stream_id` совпадает с
      // `currentStream`) остаётся в очереди — панель показывает только `queued`,
      // и возврат in-flight давал человеку в поле ввода реплику, на которую уже
      // идёт ответ. Прежнее ожидание `['активное', 'в очереди']` фиксировало
      // именно это ошибочное поведение.
      expect(body.texts).toEqual(['в очереди']);

      const s = await sessionManager.getSession(session.id);
      // In-flight элемент не снят, ждущий — снят.
      expect(s!.pendingMessages.map((m) => m.id)).toEqual([active.id]);
      // Активный стрим остаётся в истории, queued — удаляется.
      expect(s!.messages.filter((m) => m.role === MessageRole.USER && m.content === 'активное')).toHaveLength(1);
      expect(s!.messages.filter((m) => m.role === MessageRole.USER && m.content === 'в очереди')).toHaveLength(0);
      // Маркеры живого хода не тронуты.
      expect(s!.currentStream?.streamId).toBe(activeStreamId);
    });

    it('зависшая сессия (currentStream.cancelled=true): «вернуть всё» in-flight не трогает, ?id= возвращает и разблокирует', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Stalled', userId: 'test-user' });
      const msg = makeMessage('зависшее');
      await sessionManager.addPendingMessage(session.id, msg);
      await sessionManager.addMessage(session.id, msg);

      // Имитация «зависшей» сессии: currentStream не null, но cancelled=true
      await sessionManager.mutateMeta(session.id, (meta) => {
        meta.status.blocked = session.id;
        meta.status.blockedAt = nowISO();
        meta.currentStream = {
          streamId: msg.metadata!.stream_id as string,
          message: msg.content,
          agentRole: msg.agentRole,
          startedAt: nowISO(),
          cancelled: true,
        };
      });

      // Изменено (репорт владельца 2026-12-02): «вернуть всё» считает элемент
      // `starting` (его `stream_id` — `currentStream.streamId`; состояние
      // отдаёт общий `pendingQueueStatuses`) и его не возвращает. Прежнее
      // ожидание фиксировало возврат in-flight — ровно дефект D1.
      const bulk = await app.request(`/api/v2/queue/${session.id}/return`, { method: 'POST' });
      expect(bulk.status).toBe(200);
      expect(((await bulk.json()) as QueueReturnBody).texts).toEqual([]);
      const stuck = await sessionManager.getSession(session.id);
      expect(stuck!.pendingMessages).toHaveLength(1);
      expect(stuck!.status.blocked).toBe(session.id);
      expect(stuck!.currentStream?.cancelled).toBe(true);

      // Адресация по id — рабочая дорога для зависшей сессии: отменённый стрим
      // не считается живым ходом, поэтому сообщение возвращается, маркеры
      // снимаются (хода нет), история чистится.
      const single = await app.request(`/api/v2/queue/${session.id}/return?id=${msg.id}`, {
        method: 'POST',
      });
      expect(single.status).toBe(200);
      expect(((await single.json()) as QueueReturnBody).texts).toEqual(['зависшее']);

      const s = await sessionManager.getSession(session.id);
      expect(s!.pendingMessages).toHaveLength(0);
      expect(s!.status.blocked).toBeUndefined();
      expect(s!.currentStream).toBeUndefined();
      expect(s!.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(0);
    });

    it('возвращает 404 для несуществующего index', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'R', userId: 'test-user' });
      const msg = makeMessage('первое');
      await sessionManager.addPendingMessage(session.id, msg);

      const res = await app.request(`/api/v2/queue/${session.id}/return?index=5`, { method: 'POST' });
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v2/queue/:sessionId/resume', () => {
    it('не дублирует: не публикует message.accepted, если сообщение уже в истории', async () => {
      const { app, sessionManager, eventBus } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Resume', userId: 'test-user' });
      const msg = makeMessage('зависшее');
      const streamId = msg.metadata!.stream_id as string;
      await sessionManager.addPendingMessage(session.id, msg);
      await sessionManager.addMessage(session.id, msg);

      const events: BusEvent[] = [];
      eventBus.subscribe(session.id, (e) => events.push(e));

      const res = await app.request(`/api/v2/queue/${session.id}/resume`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as QueueResumeBody;
      expect(body.resumed).toBe(true);
      // Сообщение уже в истории — это in-flight ход: шов берёт его в продолжение
      // (`takePendingInFlight`) и оно **уходит из очереди**, поэтому счётчик
      // очереди — 0, а не 1 (это длина `pendingMessages`, а не «сколько взяли в работу»).
      expect(body.status).toBe('resumed');
      expect(body.pending_count).toBe(0);

      // `stream_id` не перегенерирован: user-копия хода в истории держит прежний,
      // иначе Phase 1 нового процессора материализовала бы реплику второй раз.
      const s = await sessionManager.getSession(session.id);
      const userCopy = s!.messages.find((m) => m.id === msg.id);
      expect(userCopy!.metadata?.stream_id).toBe(streamId);
      expect(s!.pendingMessages).toHaveLength(0);
      // Сообщение заново не принималось — подтверждения приёма нет.
      expect(events.filter((e) => e.type === 'message.accepted')).toHaveLength(0);
    });

    it('публикует queue.state (только счётчики), если сообщение не в истории', async () => {
      const { app, sessionManager, eventBus } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Resume', userId: 'test-user' });
      const msg = makeMessage('новое');
      const streamId = msg.metadata!.stream_id as string;
      await sessionManager.addPendingMessage(session.id, msg);

      const events: BusEvent[] = [];
      eventBus.subscribe(session.id, (e) => events.push(e));

      const res = await app.request(`/api/v2/queue/${session.id}/resume`, { method: 'POST' });
      expect(res.status).toBe(200);

      const state = events.find((e) => e.type === 'queue.state');
      expect(state).toBeDefined();
      expect(state!.data).toMatchObject({ pendingCount: 1, steerCount: 0 });
      // Ни текста, ни автора в `queue.state` нет (ADR-118 §4).
      expect(state!.data.content).toBeUndefined();
      expect(state!.data.author).toBeUndefined();

      const s = await sessionManager.getSession(session.id);
      expect(s!.pendingMessages[0]!.metadata?.stream_id).toBe(streamId);
    });

    it('пустая очередь → resumed:false, pending_count 0 (продолжать нечего)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Resume', userId: 'test-user' });

      const res = await app.request(`/api/v2/queue/${session.id}/resume`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as QueueResumeBody;
      // Ни in-flight хода, ни упавшего хода, ни очереди — шов отвечает
      // `nothing_to_resume` (раньше роут отвечал `resumed:true` без работы).
      expect(body.resumed).toBe(false);
      expect(body.status).toBe('nothing_to_resume');
      expect(body.pending_count).toBe(0);
    });
  });

  it('чужой USER → 403 (guard доступа к сессии в backend-обёртке)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'Foreign', userId: 'owner' });

    const res = await app.request(`/api/v2/queue/${session.id}/resume`, { method: 'POST' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('managed (нет getRemoteClient): remote:<id> → 404, а не 502', async () => {
    const { app } = createTestApp(tmpDir);
    const res = await app.request('/api/v2/queue/remote:abc/clear', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});
