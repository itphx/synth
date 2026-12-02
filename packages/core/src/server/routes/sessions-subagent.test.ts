/**
 * Пользовательский ввод в дочернюю сессию саб-агента **запрещён** (UI + ядро).
 *
 * Решение владельца: в дочернюю сессию пишет только родительский агент (тул
 * `task`, `delivery: steer|queue`); человек в неё не пишет. Ядро отвечает
 * `403 SUBAGENT_INPUT_BLOCKED` — до любой записи в историю/очередь.
 *
 * 1. `POST /api/v2/sessions/:id/prompt` для **дочерней** сессии → 403
 *    `SUBAGENT_INPUT_BLOCKED` (любой `mode`: `queue`/`steer`/`interrupt`);
 *    ни история, ни `pendingMessages`, ни `steerInbox` ребёнка не меняются.
 * 2. Служебные пути (`POST /:id/resume-subagent`, `POST /:id/recovery/retry`)
 *    для дочерней сессии **по-прежнему работают** (202) — восстановление после
 *    рестарта/ошибки не должно сломаться запретом.
 * 3. `POST /api/v2/sessions/:id/recovery/retry` — ручной повтор восстановления:
 *    дочерняя сессия — resume-путём саб-агента, основная — продолжение
 *    in-flight хода или очереди; «восстанавливать нечего» → 200.
 * 4. Не-дочерняя сессия — поведение прежнее (обычная очередь, 202).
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
import type { AuthKit } from '../../auth/local.js';
import {
  MessageRole,
  generateId,
  makeTextPart,
  nowISO,
  SUBAGENT_INPUT_BLOCKED_CODE,
} from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

function createMockQueueManager(opts?: { running?: boolean }) {
  return {
    isRunning: vi.fn().mockReturnValue(opts?.running ?? false),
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
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn().mockReturnValue(true),
    // ADR-036: обфускация user-сообщения перед постановкой в очередь.
    obfuscateUserMessageForHistory: vi.fn(async (_sid: string, message: Message) => message),
    getPromptInfo: vi.fn().mockResolvedValue({}),
    getModelPricing: vi.fn().mockReturnValue(null),
    // ADR-149/§3: продолжение дочерней сессии (служебный путь).
    startSubagentResume: vi.fn().mockResolvedValue({
      status: 'started',
      child_session_id: 'child-1',
      parent_session_id: 'parent-1',
      stream_id: 'stream-1',
    }),
    // ADR-155 п. 4/6: доигрывание открытых `task`-вызовов при ручном повторе.
    replayOpenTaskCalls: vi.fn().mockResolvedValue({ resumed: 0, failed: 0, tombstoned: 0 }),
  };
}

function createTestApp(tmpDir: string, opts?: { running?: boolean }) {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager(opts);
  const orchestrator = createMockOrchestrator();

  const sessionRoutes = createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: queueManager as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
    },
    {},
  );

  app.route('/api/v2/sessions', sessionRoutes);
  return { app, sessionManager, eventBus, queueManager, orchestrator };
}

type ErrorBody = { error: { code: string; message: string } };
type AcceptedBody = { messageId: string; mode: string; position: number | null };

/** Родитель + дочерняя сессия саб-агента (`sessionOrigin: 'subagent'`). */
async function createChild(sessionManager: SessionManager): Promise<{ parent: string; child: string }> {
  const parent = await sessionManager.createSession({ title: 'Parent', userId: 'local' });
  const child = await sessionManager.createSession({
    title: 'Subtask',
    parentId: parent.id,
    sessionOrigin: 'subagent',
    userId: 'local',
    settings: { provider: 'mockres', model: 'm', agentRole: 'explore' },
  });
  return { parent: parent.id, child: child.id };
}

/** Пометить прогон ребёнка активным (`currentStream` — маркер прогона). */
async function markChildBusy(sessionManager: SessionManager, childId: string): Promise<void> {
  await sessionManager.mutateMeta(childId, (meta) => {
    meta.currentStream = {
      streamId: 'stream-child',
      message: 'работа',
      agentRole: 'explore',
      startedAt: nowISO(),
      cancelled: false,
    };
  });
}

describe('POST /api/v2/sessions/:id/prompt — ввод в дочернюю сессию запрещён', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-subagent-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('дочерняя сессия → 403 SUBAGENT_INPUT_BLOCKED, состояние ребёнка не изменилось', async () => {
    const { app, sessionManager, queueManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);

    const res = await app.request(`/api/v2/sessions/${child}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'доделай и покажи результат' }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe(SUBAGENT_INPUT_BLOCKED_CODE);
    expect(body.error.message).toBeTruthy();

    // Ни история, ни очередь, ни очередь инъекций ребёнка не тронуты.
    const fresh = (await sessionManager.getSession(child))!;
    expect(fresh.messages).toHaveLength(0);
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.steerInbox ?? []).toHaveLength(0);
    // Процессор очереди не поднимается, resume-путь не вызывается.
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
    expect(orchestrator.startSubagentResume).not.toHaveBeenCalled();
  });

  it('занятый ребёнок — тот же отказ (отказ до проверки активного хода)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);
    await markChildBusy(sessionManager, child);

    const res = await app.request(`/api/v2/sessions/${child}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'подправь курс' }),
    });

    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe(SUBAGENT_INPUT_BLOCKED_CODE);

    const fresh = (await sessionManager.getSession(child))!;
    expect(fresh.messages).toHaveLength(0);
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.steerInbox ?? []).toHaveLength(0);
  });

  it.each(['queue', 'steer', 'interrupt'])(
    'mode=%s → тот же 403 (все режимы — пользовательский ввод)',
    async (mode) => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const { child } = await createChild(sessionManager);

      const res = await app.request(`/api/v2/sessions/${child}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'указание', mode }),
      });

      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrorBody).error.code).toBe(SUBAGENT_INPUT_BLOCKED_CODE);
      const fresh = (await sessionManager.getSession(child))!;
      expect(fresh.pendingMessages).toHaveLength(0);
      expect(fresh.steerInbox ?? []).toHaveLength(0);
    },
  );

  it('пустое тело у дочерней сессии → 400 VALIDATION_ERROR (валидация запроса — до запрета)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);

    const res = await app.request(`/api/v2/sessions/${child}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');
  });

  it('не-дочерняя сессия — поведение не изменилось (обычная очередь)', async () => {
    const { app, sessionManager, queueManager, orchestrator } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'обычное сообщение' }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as AcceptedBody;
    expect(body.mode).toBe('queue');
    expect(body.position).toBe(1);
    expect(queueManager.createProcessor).toHaveBeenCalled();
    expect(orchestrator.startSubagentResume).not.toHaveBeenCalled();
  });
});

describe('Служебные пути дочерней сессии — запрет ввода их не ломает', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-subagent-service-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST /:id/resume-subagent → 202 (восстановление после рестарта/ошибки)', async () => {
    const { app, sessionManager, queueManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);

    const res = await app.request(`/api/v2/sessions/${child}/resume-subagent`, { method: 'POST' });

    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string; child_session_id: string; stream_id: string };
    expect(body.status).toBe('started');
    expect(body.child_session_id).toBe('child-1');
    expect(orchestrator.startSubagentResume).toHaveBeenCalledTimes(1);
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
  });

  it('POST /:id/resume-subagent с указаниями → 202 (тело уходит в resume-путь)', async () => {
    const { app, sessionManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);

    const res = await app.request(`/api/v2/sessions/${child}/resume-subagent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'теперь сделай вот это' }),
    });

    expect(res.status).toBe(202);
    expect(orchestrator.startSubagentResume).toHaveBeenCalledTimes(1);
    const call = orchestrator.startSubagentResume.mock.calls[0]!;
    expect(call[0]).toBe(child);
    expect((call[1] as { prompt?: string }).prompt).toBe('теперь сделай вот это');
  });

  it('POST /:id/recovery/retry → 202 (resume-путём саб-агента)', async () => {
    const { app, sessionManager, queueManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);

    const res = await app.request(`/api/v2/sessions/${child}/recovery/retry`, { method: 'POST' });

    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string; child_session_id: string; stream_id: string };
    expect(body.status).toBe('started');
    expect(body.stream_id).toBe('stream-1');
    expect(orchestrator.startSubagentResume).toHaveBeenCalledWith(child);
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
  });

  /**
   * Продолжать нечего: последний ход ребёнка **успешно** завершён
   * (`status.lastTurn.outcome === 'completed'`).
   *
   * Оба служебных пути отвечают `200 {status:'nothing_to_resume'}` и **не**
   * запускают прогон: новый прогон ребёнка — это токены и побочные эффекты без
   * изменения того, что видит человек (бар карточки саб-агента в родителе —
   * проекция durable-исходов, см. §8.15 MESSAGE_FLOW).
   */
  it.each(['resume-subagent', 'recovery/retry'])('%s при завершённом ходе ребёнка → 200 nothing_to_resume', async (path) => {
    const { app, sessionManager, queueManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);
    await sessionManager.mutateMeta(child, (meta) => {
      meta.status.lastTurn = { outcome: 'completed', at: nowISO() };
    });

    const res = await app.request(`/api/v2/sessions/${child}/${path}`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('nothing_to_resume');
    // Дорогой путь (валидация + захват блокировки + прогон) не запускается.
    expect(orchestrator.startSubagentResume).not.toHaveBeenCalled();
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
  });

  /**
   * Обратная сторона: причины `error`/`limit` продолжение **не** блокируют —
   * ручной повтор там осмыслен (прежнее поведение).
   */
  it.each([
    ['error', 'provider_error'],
    ['error', 'steps_limit'],
    ['limit', undefined],
  ] as const)('%s/%s → прогон запускается (202 started)', async (outcome, reason) => {
    const { app, sessionManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);
    await sessionManager.mutateMeta(child, (meta) => {
      meta.status.lastTurn = { outcome, ...(reason ? { reason } : {}), at: nowISO() };
    });

    const res = await app.request(`/api/v2/sessions/${child}/resume-subagent`, { method: 'POST' });

    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('started');
    expect(orchestrator.startSubagentResume).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/v2/sessions/:id/recovery/retry (ADR-149)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-recovery-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('основная сессия с незавершённым in-flight ходом → 202 resumed (resumeMessage)', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const message: Message = {
      id: 'in-flight-1',
      role: MessageRole.USER,
      seq: 1,
      origin: 'local',
      parts: [makeTextPart('вопрос')],
      content: 'вопрос',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { stream_id: 'stream-inflight' },
    };
    // Сообщение уже материализовано в истории (in-flight) и осталось в очереди.
    await sessionManager.addMessage(session.id, message);
    await sessionManager.addPendingMessage(session.id, { ...message }, 5);

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string; stream_id: string };
    expect(body.status).toBe('resumed');
    expect(body.stream_id).toBe('stream-inflight');
    expect(queueManager.createProcessor).toHaveBeenCalledTimes(1);
    const call = queueManager.createProcessor.mock.calls[0]!;
    expect(call[0]).toBe(session.id);
    expect((call[4] as { resumeMessage?: Message }).resumeMessage?.id).toBe('in-flight-1');
  });

  it('основная сессия с обычной очередью → 202 queued (без resumeMessage)', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    await sessionManager.addPendingMessage(session.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 1,
      origin: 'local',
      parts: [makeTextPart('в очереди')],
      content: 'в очереди',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    }, 5);

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('queued');
    expect(queueManager.createProcessor).toHaveBeenCalledTimes(1);
    const call = queueManager.createProcessor.mock.calls[0]!;
    expect(call[4]).toBeUndefined();
  });

  it('основная сессия без чего восстанавливать → 200 nothing_to_resume', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('nothing_to_resume');
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
  });

  it('занятая сессия → 409 LOCKED (повтор во время активного хода невозможен)', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.currentStream = {
        streamId: 'stream-live',
        message: 'работа',
        agentRole: undefined,
        startedAt: nowISO(),
        cancelled: false,
      };
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('LOCKED');
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
  });

  it('несуществующая сессия → 404 NOT_FOUND', async () => {
    const { app } = createTestApp(tmpDir);
    const res = await app.request('/api/v2/sessions/nope/recovery/retry', { method: 'POST' });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('NOT_FOUND');
  });

  it('терминально упавший ход → 202 retried (resume того же хода, без новой реплики)', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const failed: Message = {
      id: 'failed-1',
      role: MessageRole.USER,
      seq: 1,
      origin: 'local',
      parts: [makeTextPart('сделай отчёт')],
      content: 'сделай отчёт',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { stream_id: 'stream-failed' },
    };
    await sessionManager.addMessage(session.id, failed);
    // Durable-исход последнего хода — ошибка провайдера (пишет errors.ts).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.lastTurn = {
        outcome: 'error',
        reason: 'provider_error',
        at: nowISO(),
      };
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      status: string;
      message_id: string | null;
      stream_id: string | null;
    };
    expect(body.status).toBe('retried');
    expect(body.message_id).toBe('failed-1');
    expect(body.stream_id).toBe('stream-failed');
    expect(queueManager.createProcessor).toHaveBeenCalledTimes(1);
    const call = queueManager.createProcessor.mock.calls[0]!;
    expect(call[0]).toBe(session.id);
    const resume = (call[4] as { resumeMessage?: Message }).resumeMessage;
    expect(resume?.id).toBe('failed-1');
    // resume-путь: процессор не эмитит `message_received` повторно.
    expect(resume?.metadata?.resumed).toBe(true);
    // История не переписана: реплика одна. Очередь **не выросла**: копии
    // упавшей реплики в `pendingMessages` нет (иначе `pending_count` и
    // `QueuePanel` показывали бы материализованную реплику дублем).
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(1);
    expect(fresh.pendingMessages).toHaveLength(0);
  });

  it('неповторяемая причина (лимит шагов) → 200 nothing_to_resume', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    await sessionManager.addMessage(session.id, {
      id: 'steps-1',
      role: MessageRole.USER,
      seq: 1,
      origin: 'local',
      parts: [makeTextPart('иди вперёд')],
      content: 'иди вперёд',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { stream_id: 'stream-steps' },
    } satisfies Message);
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.lastTurn = { outcome: 'error', reason: 'steps_limit', at: nowISO() };
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('nothing_to_resume');
    expect(queueManager.createProcessor).not.toHaveBeenCalled();
  });

  it('основная сессия: перед продолжением доигрываются открытые task-вызовы (ADR-155)', async () => {
    const { app, sessionManager, orchestrator } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    orchestrator.replayOpenTaskCalls.mockResolvedValueOnce({ resumed: 1, failed: 0, tombstoned: 0 });

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(orchestrator.replayOpenTaskCalls).toHaveBeenCalledWith(session.id);
  });

  it('основная сессия: сбой доигрывания не ломает повтор (202 всё равно)', async () => {
    const { app, sessionManager, queueManager, orchestrator } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    await sessionManager.addPendingMessage(session.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 1,
      origin: 'local',
      parts: [makeTextPart('в очереди')],
      content: 'в очереди',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    }, 5);
    orchestrator.replayOpenTaskCalls.mockRejectedValueOnce(new Error('resume упал'));

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });

    expect(res.status).toBe(202);
    expect(queueManager.createProcessor).toHaveBeenCalledTimes(1);
  });

  it('дочерняя сессия: доигрывание не вызывается (ручное продолжение ребёнка — прежняя ветка)', async () => {
    const { app, sessionManager, orchestrator } = createTestApp(tmpDir);
    const { child } = await createChild(sessionManager);

    const res = await app.request(`/api/v2/sessions/${child}/recovery/retry`, { method: 'POST' });

    expect(res.status).toBe(202);
    expect(orchestrator.startSubagentResume).toHaveBeenCalledWith(child);
    expect(orchestrator.replayOpenTaskCalls).not.toHaveBeenCalled();
  });
});
