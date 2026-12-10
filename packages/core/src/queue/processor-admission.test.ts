/**
 * ADR-157: шов доставки очереди — второй слой принуждения hard-бюджета.
 *
 * Один шов покрывает все пути постановки (HTTP-приём промпта, WS-кадр
 * `send_message`, cron/таймеры и фоновые уведомления через `deps.deliver`), а
 * `claimPending` — пути, которые кладут сообщение в очередь мимо
 * `enqueueUserMessage` (`requeueMessages` после «Стопа», восстановление
 * in-flight хода, прямая дозапись). Проверяется:
 *   • отказ **до** любой записи: в `pendingMessages` ничего, событий приёма нет;
 *   • отказ на захвате: `{claimed:false, reason:'budget_exhausted'}`, маркеры
 *     хода (`status.blocked`, `currentStream`) не выставлены, сообщение остаётся
 *     в очереди — человека не «съеденным» сообщением не наказываем;
 *   • сообщение cron/таймера (системный автор `Scheduler`/`Timer`) упирается в
 *     тот же лимит: расписание не обходит бюджет;
 *   • после soft-исчерпания (`status.queueStopped`) следующий ход не стартует без
 *     нового ввода человека — `claimPending` отвечает `queue_stopped`;
 *   • без `admission` поведение прежнее (совместимость).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateId, MessageRole, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { BusEvent, Message } from '@itphx/synth-shared';
import { claimPending, enqueueUserMessage } from './processor.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { BudgetExhaustedError } from '../budgets/types.js';

function makeMessage(author = 'user'): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('Привет')],
    content: 'Привет',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author,
    metadata: { stream_id: generateId() },
  };
}

/** Сообщение cron/таймера: системный автор, источник — событие планировщика. */
function makeScheduledMessage(source: 'cron' | 'timer', author: string): Message {
  const message = makeMessage(author);
  message.metadata = { ...(message.metadata ?? {}), source };
  return message;
}

function createMockProcessorManager() {
  return {
    createProcessor: vi.fn(),
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
    setAdmission: vi.fn(),
  };
}

const NO_REJECTION = async (): Promise<Error | null> => null;

function exhaustion(): BudgetExhaustedError {
  return new BudgetExhaustedError({
    scope: 'user',
    period: 'day',
    limit: 10,
    used: 12,
    currency: 'USD',
  });
}

describe('ADR-157: enqueueUserMessage — hard-бюджет до постановки', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-queue-budget-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function collect(sessionId: string): BusEvent[] {
    const events: BusEvent[] = [];
    // Адресные события (`message.enqueued`) доставляются только получателю —
    // подписываемся от имени владельца сессии.
    eventBus.subscribe(sessionId, (event) => events.push(event), { userId: 'u1' });
    return events;
  }

  it('отказ: ошибка пробрасывается, в очередь ничего не попадает, событий нет', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'u1' });
    const events = collect(session.id);
    const processors = createMockProcessorManager();
    const message = makeMessage();

    await expect(enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      message,
      processors as never,
      (async () => ({})) as never,
      undefined,
      { admission: async () => exhaustion() },
    )).rejects.toBeInstanceOf(BudgetExhaustedError);

    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toEqual([]);
    expect(fresh.messages).toEqual([]);
    expect(events).toEqual([]);
    expect(processors.createProcessor).not.toHaveBeenCalled();
  });

  it('приём: сообщение в очереди, события приёма опубликованы', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'u1' });
    const events = collect(session.id);
    const processors = createMockProcessorManager();

    const result = await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
      processors as never,
      (async () => ({})) as never,
      undefined,
      { admission: NO_REJECTION },
    );

    expect(result?.pendingMessages).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['message.accepted', 'message.enqueued', 'queue.state']),
    );
    expect(processors.createProcessor).toHaveBeenCalledTimes(1);
  });

  it('cron: сообщение планировщика упирается в тот же лимит (расписание не обходит бюджет)', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'u1' });
    const calls: string[] = [];
    const admission = async (sessionId: string): Promise<Error | null> => {
      calls.push(sessionId);
      return exhaustion();
    };

    await expect(enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeScheduledMessage('cron', 'Scheduler'),
      createMockProcessorManager() as never,
      (async () => ({})) as never,
      undefined,
      { admission },
    )).rejects.toBeInstanceOf(BudgetExhaustedError);

    expect(admission).toBeTruthy();
    expect(calls).toEqual([session.id]);
    expect((await sessionManager.getSession(session.id))!.pendingMessages).toEqual([]);
  });

  it('таймер: сообщение таймера упирается в тот же лимит', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'u1' });

    await expect(enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeScheduledMessage('timer', 'Timer'),
      createMockProcessorManager() as never,
      (async () => ({})) as never,
      undefined,
      { admission: async () => exhaustion() },
    )).rejects.toBeInstanceOf(BudgetExhaustedError);

    expect((await sessionManager.getSession(session.id))!.pendingMessages).toEqual([]);
  });

  it('без admission поведение прежнее (совместимость служебных путей)', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'u1' });
    const result = await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
      createMockProcessorManager() as never,
      (async () => ({})) as never,
    );
    expect(result?.pendingMessages).toHaveLength(1);
  });
});

describe('ADR-157: claimPending — hard-бюджет на захвате сообщения', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-claim-budget-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('отказ на захвате: claimed:false/budget_exhausted, маркеры хода не выставлены', async () => {
    const session = await sessionManager.createSession({ title: 'C', userId: 'u1' });
    const message = makeMessage();
    await sessionManager.addPendingMessage(session.id, message);

    const outcome = await claimPending(
      sessionManager,
      session.id,
      message,
      message.metadata!.stream_id as string,
      { admission: async () => exhaustion() },
    );

    expect(outcome).toEqual({ claimed: false, reason: 'budget_exhausted' });
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.status.blocked).toBeUndefined();
    expect(fresh.currentStream).toBeUndefined();
    // Сообщение остаётся в очереди — его не «съел» отказ.
    expect(fresh.pendingMessages).toHaveLength(1);
  });

  it('без отказа сообщение захватывается (прежнее поведение)', async () => {
    const session = await sessionManager.createSession({ title: 'C', userId: 'u1' });
    const message = makeMessage();
    await sessionManager.addPendingMessage(session.id, message);

    const outcome = await claimPending(
      sessionManager,
      session.id,
      message,
      message.metadata!.stream_id as string,
      { admission: NO_REJECTION },
    );

    expect(outcome.claimed).toBe(true);
    expect((await sessionManager.getSession(session.id))!.status.blocked).toBe(session.id);
  });

  it('очередь остановлена (soft-исчерпание): следующий ход не стартует без нового ввода', async () => {
    const session = await sessionManager.createSession({ title: 'C', userId: 'u1' });
    const message = makeMessage();
    await sessionManager.addPendingMessage(session.id, message);
    // Состояние после soft-исчерпания бюджета (пишет движок, см. `_applyBudgetStop`).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    }, { touchUpdatedAt: false });

    const outcome = await claimPending(
      sessionManager,
      session.id,
      message,
      message.metadata!.stream_id as string,
    );

    expect(outcome).toEqual({ claimed: false, reason: 'queue_stopped' });
    expect((await sessionManager.getSession(session.id))!.currentStream).toBeUndefined();
  });
});
