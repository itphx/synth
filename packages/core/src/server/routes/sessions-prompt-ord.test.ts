/**
 * ADR-118 §2 / ADR-148 (этап 4): резерв `ord` на приёме промпта — **без
 * загрузки истории целиком**.
 *
 * `POST /api/v2/sessions/:id/prompt` резервирует `ord` агентской части до
 * постановки в очередь: user-directed хвост (`@user`) пишется в историю сразу и
 * должен быть **новее** триггера (ADR-126 §2 п. 6). Раньше максимум брался по
 * всему документу (`nextOrd(session.messages)`), теперь — по хвосту истории
 * (`getMessagesTail`) и по очередям (`pendingMessages`/`steerInbox`).
 *
 * Проверяется эквивалентность прежнему расчёту:
 *   (a) история есть, очередь пуста → `ord = max(ord истории) + 1`;
 *   (b) в очереди висит сообщение с зарезервированным `ord` больше
 *       исторического → берётся оно (иначе новое сообщение «обогнало» бы
 *       ждущее и оказалось старше него);
 *   (c) пустая история и пустая очередь → `ord = 1`;
 *   (d) история длиннее окна чтения хвоста → максимум всё равно находится.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import { ProjectStore } from '../../storage/project-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, makeTextPart, nowISO } from '@itphx/synth-shared';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/** Мок менеджера очереди: ход не активен, процессор не создаётся. */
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
    interrupt: vi.fn().mockReturnValue(true),
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: Message) => message),
    getModelPricing: vi.fn().mockReturnValue(null),
    processMessage,
  };
}

function createTestApp(tmpDir: string) {
  const app = new Hono();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator();

  const sessionRoutes = createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: queueManager as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
    },
    {},
  );

  app.route('/api/v2/sessions', sessionRoutes);
  return { app, sessionManager, eventBus };
}

/** Сообщение истории с явно заданным `ord` (порядок записи — ADR-118 §2). */
function historyMessage(content: string, seq: number, ord: number): Message {
  return {
    id: `history-${seq}`,
    role: MessageRole.USER,
    seq,
    ord,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'local',
  };
}

/** Сообщение, ждущее в очереди: `ord` уже **зарезервирован** при приёме. */
function queuedMessage(content: string, ord: number): Message {
  return {
    id: `queued-${ord}`,
    role: MessageRole.USER,
    seq: 0,
    ord,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'local',
  };
}

describe('POST /api/v2/sessions/:id/prompt — резерв ord (ADR-118 §2 / ADR-148)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-prompt-ord-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('(a) история есть, очередь пуста → ord = max(ord истории) + 1', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'P', userId: 'local' });
    await sessionManager.withLock(session.id, async (s) => {
      s.messages = [
        historyMessage('m1', 1, 1),
        historyMessage('m2', 2, 2),
        historyMessage('m3', 3, 5),
      ];
      await sessionManager.saveSession(s);
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'вопрос', messageId: 'client-1' }),
    });
    expect(res.status).toBe(202);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(1);
    // Максимум истории — 5 (не длина истории: `ord` монотонный, а не позиционный).
    expect(fresh.pendingMessages[0]!.ord).toBe(6);
  });

  it('(b) в очереди висит сообщение с зарезервированным ord больше исторического → берётся оно', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'P', userId: 'local' });
    await sessionManager.withLock(session.id, async (s) => {
      s.messages = [historyMessage('m1', 1, 1), historyMessage('m2', 2, 2)];
      // Сообщение уже принято (ord зарезервирован), но в историю ещё не попало.
      s.pendingMessages = [queuedMessage('ждёт хода', 7)];
      await sessionManager.saveSession(s);
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'вопрос', messageId: 'client-2' }),
    });
    expect(res.status).toBe(202);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(2);
    // Ждущее сообщение сохранило зарезервированный ord, новое — больше него
    // (иначе оно оказалось бы «старше» ждущего).
    expect(fresh.pendingMessages[0]!.ord).toBe(7);
    expect(fresh.pendingMessages[1]!.ord).toBe(8);
  });

  it('(b2) в steerInbox зарезервирован больший ord → он тоже учитывается', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'P', userId: 'local' });
    await sessionManager.withLock(session.id, async (s) => {
      s.messages = [historyMessage('m1', 1, 1)];
      s.steerInbox = [queuedMessage('инъекция', 9)];
      await sessionManager.saveSession(s);
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'вопрос', messageId: 'client-3' }),
    });
    expect(res.status).toBe(202);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.steerInbox?.[0]?.ord).toBe(9);
    expect(fresh.pendingMessages[0]!.ord).toBe(10);
  });

  it('(c) пустая история и пустая очередь → ord = 1', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'P', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'вопрос', messageId: 'client-4' }),
    });
    expect(res.status).toBe(202);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages[0]!.ord).toBe(1);
  });

  it('(d) история длиннее окна чтения хвоста → максимум находится по хвосту', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'P', userId: 'local' });
    await sessionManager.withLock(session.id, async (s) => {
      // 30 записей: `ord` монотонный (1…30), максимум — в хвосте истории.
      s.messages = Array.from({ length: 30 }, (_v, i) => historyMessage(`m${i + 1}`, i + 1, i + 1));
      await sessionManager.saveSession(s);
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'вопрос', messageId: 'client-5' }),
    });
    expect(res.status).toBe(202);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages[0]!.ord).toBe(31);
  });
});
