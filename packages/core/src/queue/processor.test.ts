import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  QueueProcessor,
  claimPending,
  enqueueUserMessage,
  enqueueSteerMessage,
  queueCounts,
  requeueMessages,
  reorderPendingMessages,
} from './processor.js';
import { SessionManager } from '../sessions/manager.js';
import { serializeSession } from '../server/serialize.js';
import { FileStore } from '../storage/file-store.js';
import { EventBus } from '../events/bus.js';
import { sessionMessagesToLlm } from '../engine/orchestrator/prompt-info.js';
import { dropSteerInjections } from '../engine/steering/apply.js';
import { LLM_MAX_ATTEMPTS } from '../engine/llm-error.js';
import { generateId, MessageRole, nowISO, makeTextPart, makeMediaPart } from '@itphx/synth-shared';
import type { BusEvent, Message, Session } from '@itphx/synth-shared';

function makeMessage(): Message {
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
    author: 'user',
    metadata: { stream_id: generateId() },
  };
}

function collectEvents(bus: EventBus, sessionId: string): BusEvent[] {
  const events: BusEvent[] = [];
  bus.subscribe(sessionId, (event) => events.push(event));
  return events;
}

function waitForEvent(
  events: BusEvent[],
  type: string,
  timeoutMs = 2000,
): Promise<BusEvent> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const found = events.find((e) => e.type === type);
      if (found) return resolve(found);
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timeout waiting for ${type}`));
      setTimeout(check, 10);
    };
    check();
  });
}

describe('QueueProcessor — очистка состояния при ошибке LLM', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qerr-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function enqueue(): Promise<{ sessionId: string; streamId: string }> {
    const session = await sessionManager.createSession({ title: 'Q' });
    const msg = makeMessage();
    await sessionManager.addPendingMessage(session.id, msg);
    return { sessionId: session.id, streamId: msg.metadata!.stream_id as string };
  }

  it('при result.error (unrecoverable) сессия полностью разблокируется', async () => {
    const { sessionId } = await enqueue();
    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'invalid model',
      errorType: 'model_not_found',
      canRetry: false,
    }));
    await processor.start();

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    const userMsg = s!.messages.find((m) => m.role === MessageRole.USER);
    expect(userMsg!.metadata?.last_error).toBe('invalid model');
  });

  it('stream.error несёт message_id упавшей реплики и turn_id хода', async () => {
    const session = await sessionManager.createSession({ title: 'Q-ids' });
    const msg = makeMessage();
    await sessionManager.addPendingMessage(session.id, msg);
    const events = collectEvents(eventBus, session.id);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      // Оркестратор проставляет turnId в живой стрим по ходу обработки.
      await sessionManager.withLock(session.id, async (s) => {
        if (s.currentStream) s.currentStream.turnId = 'turn_test';
        await sessionManager.saveSession(s);
      });
      return { error: 'invalid model', errorType: 'model_not_found', canRetry: false };
    });
    await processor.start();

    const errorEvent = events.find((e) => e.type === 'stream.error')!;
    expect(errorEvent.data).toMatchObject({
      message_id: msg.id,
      turn_id: 'turn_test',
      can_retry: false,
    });
    const s = await sessionManager.getSession(session.id);
    expect(s!.currentStream).toBeUndefined();
  });

  it('при исключении processMessage сессия полностью разблокируется (не зависает навсегда)', async () => {
    const { sessionId } = await enqueue();
    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      throw new Error('boom');
    });
    await processor.start();

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    const userMsg = s!.messages.find((m) => m.role === MessageRole.USER);
    expect(userMsg!.metadata?.last_error).toBe('Error: boom');
  });

  it('при recoverable-ошибке публикует stream.retry и ретраит после retryNow()', async () => {
    const { sessionId, streamId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);
    let calls = 0;

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      calls += 1;
      if (calls === 1) {
        return { error: 'timeout', errorType: 'timeout', canRetry: true };
      }
      return {};
    });

    const startPromise = processor.start();
    const retryEvent = await waitForEvent(events, 'stream.retry');
    /** Момент публикации кадра: от него считается пауза по дедлайну. */
    const publishedAt = Date.now();

    expect(retryEvent.data).toMatchObject({
      stream_id: streamId,
      attempt: 1,
      max_retries: 3,
      // Причина повтора уходит в кадр: плашка в ленте показывает её
      // локализованно (`chat.retry.*`), не разбирая сырой текст провайдера.
      error_type: 'timeout',
    });
    // Пауза — из единой политики `retryDelayMs` с jitter ±25 %: он разводит
    // одновременные ретраи нескольких сессий. Лестница для `timeout` — 5000 мс,
    // поэтому проверяем границы (точное значение без jitter — в
    // `engine/llm-error.test.ts`, там `jitter: false`).
    // Длительности в кадре больше нет — пауза видна по дедлайну (`retry_at`)
    // относительно момента публикации кадра.
    expect(retryEvent.data.retry_in).toBeUndefined();
    const retryDelay = Date.parse(retryEvent.data.retry_at as string) - publishedAt;
    expect(retryDelay).toBeGreaterThanOrEqual(3_500);
    expect(retryDelay).toBeLessThanOrEqual(6_500);

    // «Повторить сейчас» — прерываем backoff, процессор ретраит немедленно
    processor.retryNow();
    await startPromise;

    expect(calls).toBe(2);
    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(events.some((e) => e.type === 'stream.error')).toBe(false);
  });

  it('429 с Retry-After: пауза берётся из retryAfterMs результата, а не из лестницы', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);
    let calls = 0;

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      calls += 1;
      if (calls === 1) {
        // Провайдер закрыл запрос 429 и попросил подождать: значение приоритетнее
        // любой лестницы (и не джиттерится — оно точное).
        return { error: 'Request rate limit exceeded', errorType: 'rate_limit', canRetry: true, retryAfterMs: 12_000 };
      }
      return {};
    });

    const startedAt = Date.now();
    const startPromise = processor.start();
    const retryEvent = await waitForEvent(events, 'stream.retry');

    expect(retryEvent.data).toMatchObject({
      attempt: 1,
      max_retries: 3,
      error: 'Request rate limit exceeded',
      // Тип доезжает до UI и при `Retry-After`: причина плашки — из него.
      error_type: 'rate_limit',
    });
    // Длительность удалена из контракта: единственный источник времени —
    // `retry_at` (дедлайн следующей попытки).
    expect(retryEvent.data.retry_in).toBeUndefined();

    // Кадр собран между `startedAt` и текущим моментом, поэтому дедлайн обязан
    // лежать в этом коридоре — так проверяется и то, что поле не считается
    // заново от другого значения.
    const retryAtMs = Date.parse(retryEvent.data.retry_at as string);
    expect(Number.isFinite(retryAtMs)).toBe(true);
    expect(retryAtMs).toBeGreaterThanOrEqual(startedAt + 12_000);
    expect(retryAtMs).toBeLessThanOrEqual(Date.now() + 12_000);

    // Durable-состояние и кадр несут **один** дедлайн: иначе отсчёт до и после
    // reload расходился бы.
    const meta = await sessionManager.getSession(sessionId);
    expect(meta!.retry?.retryAt).toBe(retryEvent.data.retry_at);

    processor.retryNow();
    await startPromise;
    expect(calls).toBe(2);
  });

  it('cancelRetry() снимает pending, разблокирует сессию и публикует финальный stream.error', async () => {
    const { sessionId, streamId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'timeout',
      errorType: 'timeout',
      canRetry: true,
    }));

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');

    await processor.cancelRetry();
    await startPromise;

    const errorEvent = events.find((e) => e.type === 'stream.error')!;
    expect(errorEvent.data).toMatchObject({
      stream_id: streamId,
      can_retry: false,
      error_type: 'retry_cancelled',
    });

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    // Гонка: после отмены не должен публиковаться queue.stalled (иначе UI мигает
    // панелью «Обработка остановлена»).
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(false);
  });

  it('ошибка с errorType provider_not_found не ретраится', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'Провайдер mocktimeout не найден или не настроен',
      errorType: 'provider_not_found',
      canRetry: false,
    }));
    await processor.start();

    const errorEvent = events.find((e) => e.type === 'stream.error');
    expect(errorEvent).toBeDefined();
    expect(events.some((e) => e.type === 'stream.retry')).toBe(false);

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
  });
});

/**
 * Персистентное состояние ретрая (`Session.retry`): после reload/restart клиент
 * должен видеть «повтор», а не «пусто».
 */
describe('QueueProcessor — персистентное состояние ретрая', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qretry-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function enqueue(): Promise<{ sessionId: string; streamId: string }> {
    const session = await sessionManager.createSession({ title: 'Retry' });
    const msg = makeMessage();
    await sessionManager.addPendingMessage(session.id, msg);
    return { sessionId: session.id, streamId: msg.metadata!.stream_id as string };
  }

  it('recoverable-ошибка: состояние ретрая записывается в сессию', async () => {
    const { sessionId, streamId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'timeout',
      errorType: 'timeout',
      canRetry: true,
    }));

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');

    const s = await sessionManager.getSession(sessionId);
    expect(s!.retry).toBeDefined();
    expect(s!.retry!.streamId).toBe(streamId);
    expect(s!.retry!.attempt).toBe(1);
    expect(s!.retry!.maxRetries).toBe(3);
    expect(s!.retry!.error).toBe('timeout');
    expect(Date.parse(s!.retry!.retryAt)).toBeGreaterThan(Date.now() - 1000);

    processor.requestStop();
    await startPromise;
  });

  it('успех снимает состояние ретрая', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);
    let calls = 0;

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      calls += 1;
      return calls === 1 ? { error: 'timeout', errorType: 'timeout', canRetry: true } : {};
    });

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');
    processor.retryNow();
    await startPromise;

    const s = await sessionManager.getSession(sessionId);
    expect(s!.retry).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
  });

  it('терминальная ошибка снимает состояние ретрая', async () => {
    const { sessionId } = await enqueue();
    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'invalid model',
      errorType: 'model_not_found',
      canRetry: false,
    }));
    await processor.start();

    const s = await sessionManager.getSession(sessionId);
    expect(s!.retry).toBeUndefined();
  });

  it('«Стоп» во время backoff снимает состояние ретрая', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'timeout',
      errorType: 'timeout',
      canRetry: true,
    }));

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');
    processor.requestStop();
    await startPromise;

    const s = await sessionManager.getSession(sessionId);
    expect(s!.retry).toBeUndefined();
  });
});

/**
 * ADR-118 §4: `queue.state` несёт состояния элементов очереди
 * (`queued`/`starting`) — без текста и автора.
 */
describe('QueueProcessor — queue.state: состояния элементов очереди', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qitems-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('элементы очереди: взят в работу → starting, остальные → queued (без текста/автора)', async () => {
    const session = await sessionManager.createSession({ title: 'Items' });
    const first = makeMessage();
    const second = makeMessage();
    await sessionManager.addPendingMessage(session.id, first);
    await sessionManager.addPendingMessage(session.id, second);

    const events = collectEvents(eventBus, session.id);
    // Врата: первый ход держится, пока тест не отпустит.
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      await gate;
      return {};
    });

    const startPromise = processor.start();

    // Ждём `queue.state` с элементом `starting` (ход взят в работу).
    const started = Date.now();
    let items: Array<{ id: string; status: string }> | null = null;
    while (Date.now() - started < 2000 && !items) {
      const state = events.filter((e) => e.type === 'queue.state').pop();
      const candidate = state?.data.items as Array<{ id: string; status: string }> | undefined;
      if (candidate?.some((item) => item.status === 'starting')) items = candidate;
      else await new Promise((r) => setTimeout(r, 5));
    }

    // Два идентификатора: `id` — элемент очереди (`Message.id`), `streamId` —
    // поток (`metadata.stream_id`). `id` строки панели клиента — `Message.id`.
    expect(items).toEqual([
      { id: first.id, streamId: first.metadata!.stream_id, status: 'starting' },
      { id: second.id, streamId: second.metadata!.stream_id, status: 'queued' },
    ]);
    // Ни текста, ни автора в элементах очереди нет (устранение утечки).
    expect(JSON.stringify(items)).not.toContain('Привет');
    // `stream.start` несёт **оба** адреса взятого в работу элемента:
    // `messageId` (`Message.id`) и `stream_id` (поток). Клиент снимает строку
    // панели по адресу и на их совпадение не полагается — у служебных
    // сообщений (`background_run_result`, `requeue` steer-остатка) они разные.
    const streamStart = events.find((e) => e.type === 'stream.start');
    expect(streamStart?.data).toMatchObject({
      messageId: first.id,
      stream_id: first.metadata!.stream_id,
    });
    // Маркеры хода/блокировки несут владельца-процесс: по нему recovery после
    // рестарта отличает живой ход от маркера убитого процесса.
    const live = await sessionManager.getSession(session.id);
    expect(live!.currentStream?.owner).toBe(sessionManager.instanceId);
    expect(live!.status.blockedOwner).toBe(sessionManager.instanceId);
    const state = events.filter((e) => e.type === 'queue.state').pop()!;
    expect(state.data.content).toBeUndefined();
    expect(state.data.author).toBeUndefined();

    release();
    await startPromise;

    // После извлечения из очереди элементов не остаётся.
    const finalState = events.filter((e) => e.type === 'queue.state').pop()!;
    expect(finalState.data.items).toEqual([]);
    expect(finalState.data.pendingCount).toBe(0);
  });

  /**
   * Регрессия (репорт владельца): у служебных сообщений (отчёт фонового
   * саб-агента, `buildSubagentNotification`) `id` выдаётся свой, а
   * `metadata.stream_id` проставляет `enqueueUserMessage`/`requeueMessages`
   * через `generateStreamId()` — идентификаторы **разные**. Пока `queue.state.items[].id`
   * был `stream_id`, клиент (строки панели хранятся по `Message.id` из
   * `pending_messages[].id`) не находил строку: статус `starting` не применялся,
   * и уже выполняемое сообщение висело в панели как «В очереди».
   */
  it('служебное сообщение (id ≠ stream_id): id элемента — Message.id, поток — streamId, DTO согласован', async () => {
    const session = await sessionManager.createSession({ title: 'Notify' });
    const notification = makeMessage();
    const streamId = notification.metadata!.stream_id as string;
    // Предусловие кейса: id и stream_id действительно разные.
    expect(streamId).not.toBe(notification.id);
    await sessionManager.addPendingMessage(session.id, notification);

    // Хода нет — элемент просто ждёт; id всё равно — `Message.id`.
    const idle = queueCounts((await sessionManager.getSession(session.id))!);
    expect(idle.items).toEqual([{ id: notification.id, streamId, status: 'queued' }]);

    // Ход взял этот поток в работу (уведомление доставлено вклиниванием).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.currentStream = {
        streamId,
        message: '',
        startedAt: nowISO(),
        cancelled: false,
      };
    });

    const live = (await sessionManager.getSession(session.id))!;
    const counts = queueCounts(live);
    // Синтетического дубля нет (элемент опознан по `streamId`), id — сообщения.
    expect(counts.items).toEqual([{ id: notification.id, streamId, status: 'starting' }]);
    // Ни текста, ни автора (устранение утечки).
    expect(JSON.stringify(counts.items)).not.toContain('Привет');

    // DTO сессии согласован с событием: `queue_status` считается тем же правилом.
    const dto = serializeSession(live) as unknown as {
      pending_messages: Array<{ id: string; queue_status: string }>;
    };
    expect(dto.pending_messages).toHaveLength(1);
    expect(dto.pending_messages[0]).toMatchObject({
      id: notification.id,
      queue_status: 'starting',
    });
  });
});

describe('QueueProcessor — дедупликация в Phase 1', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qdedup-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('повторный запуск Phase 1 с тем же stream_id не дублирует сообщение в истории', async () => {
    const session = await sessionManager.createSession({ title: 'Dedup' });
    const msg = makeMessage();
    const streamId = msg.metadata!.stream_id as string;
    await sessionManager.addPendingMessage(session.id, msg);

    // Имитируем, что сообщение уже помещено в историю первым проходом Phase 1
    // (например, после отмены/зависания), но осталось в очереди.
    await sessionManager.addMessage(session.id, msg);

    const events = collectEvents(eventBus, session.id);
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    await processor.start();

    const s = await sessionManager.getSession(session.id);
    const userMsgs = s!.messages.filter(
      (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
    );
    expect(userMsgs).toHaveLength(1);
    // message.added не публикуется повторно для уже существующего сообщения
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(0);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.currentStream).toBeUndefined();
  });

  it('resume зависшей сессии (сообщение уже в истории) не создаёт второй экземпляр', async () => {
    const session = await sessionManager.createSession({ title: 'Resume' });
    const msg = makeMessage();
    const streamId = msg.metadata!.stream_id as string;
    await sessionManager.addPendingMessage(session.id, msg);

    // Зависшая сессия: Phase 1 уже запушил сообщение в историю, но оно осталось в очереди.
    await sessionManager.addMessage(session.id, msg);

    // «Resume»: новый процессор с тем же pending-сообщением и тем же stream_id.
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    await processor.start();

    const s = await sessionManager.getSession(session.id);
    const userMsgs = s!.messages.filter(
      (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
    );
    expect(userMsgs).toHaveLength(1);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
  });
});

describe('QueueProcessor — «Стоп» (requestStop / cancelRequested)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qstop-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function enqueue(): Promise<{ sessionId: string; streamId: string }> {
    const session = await sessionManager.createSession({ title: 'Stop' });
    const msg = makeMessage();
    await sessionManager.addPendingMessage(session.id, msg);
    return { sessionId: session.id, streamId: msg.metadata!.stream_id as string };
  }

  it('graceful-отмена (processMessage сам публикует stream.cancelled) — без дубля', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    // Сигнал фактического старта `processMessage` (Phase 2 завершена): «Стоп»
    // до него штатно уходит в `_handleStopRequest` (очередь сохраняется — решение
    // владельца), поэтому ждём именно старт колбэка, а не только `currentStream`
    // (Phase 1: между меткой и стартом хода теперь есть перечитывание сессии).
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async (_s, _m, signal, publish) => {
      resolveStarted();
      return new Promise((resolve) => {
        const gracefulCancel = () => {
          // Имитация graceful-отмены оркестратором: он публикует stream.cancelled
          // и возвращает {} (успешная ветка снимет currentStream).
          publish('stream.cancelled', { stream_id: 'orchestrator', content: 'partial', status: 'cancelled' });
          resolve({});
        };
        // Корректный потребитель AbortSignal: УЖЕ аборченный сигнал не
        // выстрелит событие 'abort' позднему подписчику — проверяем флаг и
        // завершаемся сразу, иначе промис повиснет навсегда.
        if (signal.aborted) {
          gracefulCancel();
          return;
        }
        signal.addEventListener('abort', gracefulCancel, { once: true });
      });
    });

    const startPromise = processor.start();
    await started;

    // «Стоп» на уже стартовавшем стриме — graceful-ветка.
    processor.requestStop();
    await startPromise;

    // Ровно один stream.cancelled (от оркестратора) — очередь НЕ дублирует.
    expect(events.filter((e) => e.type === 'stream.cancelled')).toHaveLength(1);

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    expect(s!.status.cancelRequested).toBeUndefined();
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(false);
  });

  it('гонка: «Стоп» в окне между Phase 1 и Phase 2 не теряется (requestStop до старта LLM-вызова)', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    let processMessageCalled = false;

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      processMessageCalled = true;
      return {};
    });

    // Триггер гонки: `stream.start` публикуется ВНУТРИ Phase 1 — до создания
    // контроллера в Phase 2. Вызываем «Стоп» прямо из обработчика события:
    // запрос попадает ровно в уязвимое окно (детерминированно, без угадывания
    // таймингов). Раньше здесь запрос «Стоп» ТЕРЯЛСЯ: `abort()` уходил в
    // пустоту (`_activeController` ещё не создан), и LLM-вызов уходил до конца.
    const unsubscribe = eventBus.subscribe(sessionId, (event) => {
      if (event.type === 'stream.start') processor.requestStop();
    });

    await processor.start();
    unsubscribe();

    // Стоп не потерян: LLM-вызов не стартовал вовсе (контроллер аборчен до
    // вызова — потребитель получил бы уже aborted-сигнал).
    expect(processMessageCalled).toBe(false);

    // Ровно один stream.cancelled — его публикует обработчик остановки.
    const cancelled = events.filter((e) => e.type === 'stream.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.data).toMatchObject({ status: 'cancelled' });

    // Сессия полностью разблокирована; очередь **сохранена** («Стоп» останавливает
    // только активный ход) — сообщение ждёт `/queue/:sessionId/resume`.
    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(1);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    expect(s!.status.cancelRequested).toBeUndefined();
    expect(s!.status.cancelRequestedAt).toBeUndefined();
    // Осознанная остановка при непустой очереди: флаг + явный сигнал UI
    // (`queue.stalled` → баннер «Обработка остановлена» и «Продолжить»).
    expect(s!.status.queueStopped).toBe(true);
    expect(s!.status.queueStoppedAt).toBeTruthy();
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(true);
  });

  it('backoff: requestStop будит паузу, очередь сохраняется, stream.cancelled один раз', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'timeout',
      errorType: 'timeout',
      canRetry: true,
    }));

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');

    const startedAt = Date.now();
    processor.requestStop();
    await startPromise;
    // backoff (5 c) прерван немедленно, а не по таймеру
    expect(Date.now() - startedAt).toBeLessThan(2000);

    const cancelled = events.filter((e) => e.type === 'stream.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.data).toMatchObject({ status: 'cancelled' });
    // Повтора нет
    expect(events.filter((e) => e.type === 'stream.retry')).toHaveLength(1);

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(1);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    expect(s!.status.cancelRequested).toBeUndefined();
    expect(s!.status.cancelRequestedAt).toBeUndefined();
    // Очередь сохранена и помечена как осознанно остановленная.
    expect(s!.status.queueStopped).toBe(true);
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(true);
  });

  it('персистентный флаг cancelRequested (abort без стрима) останавливает процессор', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    // Имитация abort-роута: флаг выставлен до запуска, стрима/токена ещё нет.
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.cancelRequested = true;
      meta.status.cancelRequestedAt = nowISO();
    });

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      throw new Error('processMessage не должен вызываться при активном Стопе');
    });
    await processor.start();

    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(1);
    expect(s!.currentStream).toBeUndefined();
    expect(s!.status.cancelRequested).toBeUndefined();
    expect(s!.status.cancelRequestedAt).toBeUndefined();
    expect(events.some((e) => e.type === 'stream.error')).toBe(false);
    expect(events.some((e) => e.type === 'stream.start')).toBe(false);
    // Очередь непуста → осознанная остановка помечается и сигнализируется UI.
    expect(s!.status.queueStopped).toBe(true);
    expect(s!.status.queueStoppedAt).toBeTruthy();
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(true);
  });

  it('персистентный флаг перечитывается на границе цикла (backoff без requestStop)', async () => {
    const { sessionId } = await enqueue();
    const events = collectEvents(eventBus, sessionId);

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => ({
      error: 'timeout',
      errorType: 'timeout',
      canRetry: true,
    }));

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');

    // Флаг выставлен «снаружи» (другой инстанс/шлюз), requestStop не вызывался —
    // будим backoff и проверяем, что граница цикла видит флаг.
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.cancelRequested = true;
    });
    processor.retryNow();
    await startPromise;

    expect(events.filter((e) => e.type === 'stream.cancelled')).toHaveLength(1);
    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(1);
    expect(s!.status.cancelRequested).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
  });
});

describe('QueueProcessor — материализация сообщения (ADR-118 §4, ADR-115)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qparts-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('message.delivered: сообщение материализовано с ord, части в истории не испорчены', async () => {
    const longText = 'а'.repeat(900);
    const session = await sessionManager.createSession({ title: 'Parts' });
    const msg: Message = {
      ...makeMessage(),
      parts: [
        makeTextPart(longText),
        makeMediaPart('image', {
          blobPath: 'attachments/ab/abcdef',
          sha256: 'abcdef',
          mime: 'image/jpeg',
          size: 2048,
          name: 'Yeti 2.jpg',
        }),
      ],
      content: `[image: Yeti 2.jpg] ${longText}`,
    };
    await sessionManager.addPendingMessage(session.id, msg);

    const events = collectEvents(eventBus, session.id);
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    await processor.start();

    // ADR-118 §4: материализация сообщения в истории — `message.delivered`
    // (`messageId`, `ord`, роль, автор, принципал).
    const delivered = events.find((e) => e.type === 'message.delivered');
    expect(delivered).toBeDefined();
    expect(delivered!.data).toMatchObject({ messageId: msg.id, role: 'user', ord: 1 });

    // Сообщение в истории не испорчено: медиа-часть как есть, текст целиком.
    const s = await sessionManager.getSession(session.id);
    const saved = s!.messages.find((m) => m.id === msg.id)!;
    expect(saved.parts).toHaveLength(2);
    expect(saved.parts[0]!.type).toBe('text');
    expect((saved.parts[0]!.data as string)).toHaveLength(900);
    expect(saved.parts[1]!.type).toBe('image');
    expect(saved.parts[1]!.data).toMatchObject({
      blobPath: 'attachments/ab/abcdef',
      mime: 'image/jpeg',
      size: 2048,
      name: 'Yeti 2.jpg',
    });
  });

  it('текстовое сообщение без вложения → в истории только текстовая часть', async () => {
    const session = await sessionManager.createSession({ title: 'NoParts' });
    const msg: Message = { ...makeMessage(), parts: [] };
    await sessionManager.addPendingMessage(session.id, msg);

    const events = collectEvents(eventBus, session.id);
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    await processor.start();

    const delivered = events.find((e) => e.type === 'message.delivered');
    expect(delivered).toBeDefined();

    const s = await sessionManager.getSession(session.id);
    const saved = s!.messages.find((m) => m.id === msg.id)!;
    expect(saved.parts.map((p) => p.type)).toEqual(['text']);
  });
});

/**
 * Шаг 2б (расширение): битая цепочка лечится перед КАЖДЫМ сообщением
 * очереди, а не только перед первым. Процессор живёт несколько ходов —
 * цепочка, оставленная предыдущим ходом, иначе роняла бы следующий LLM-вызов
 * («tool_calls must be followed by tool messages»).
 */
describe('QueueProcessor — ремонт битой цепочки перед каждым сообщением', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qrecover-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('assistant(tool_calls) без пары от первого хода лечится перед вторым сообщением', async () => {
    const session = await sessionManager.createSession({ title: 'Recover' });
    // Два pending-сообщения — процессор обработает их в одном инстансе.
    await sessionManager.addPendingMessage(session.id, makeMessage());
    await sessionManager.addPendingMessage(session.id, makeMessage());

    let calls = 0;
    /** Состояние осиротевшего assistant на момент входа в processMessage. */
    const orphanDisabledAtCall: boolean[] = [];

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      calls++;
      if (calls === 1) {
        // Первый ход оставляет assistant(tool_calls) БЕЗ tool-результата
        // (как сработавший doom-loop/сбой до персиста результата).
        await sessionManager.addMessage(session.id, {
          id: generateId(),
          role: MessageRole.ASSISTANT,
          seq: 0,
          origin: 'local',
          parts: [makeTextPart('')],
          content: '',
          createdAt: nowISO(),
          disabled: false,
          pinned: false,
          hidden: false,
          toolCalls: [{ id: 'call_orphan', function: { name: 'read_file', arguments: '{}' } }],
          metadata: { stream_id: 'prev-stream', tool_chain: true },
        });
      }
      const fresh = await sessionManager.getSession(session.id);
      const orphan = fresh!.messages.find(
        (m) => m.toolCalls?.some((c) => c.id === 'call_orphan'),
      );
      orphanDisabledAtCall.push(orphan?.disabled === true);
      return {};
    });

    await processor.start();

    expect(calls).toBe(2);
    // Перед ПЕРВЫМ сообщением цепочки ещё не было — ремонт нечего делать.
    expect(orphanDisabledAtCall[0]).toBe(false);
    // Перед ВТОРЫМ — битая цепочка уже помечена (recovery на каждое сообщение).
    expect(orphanDisabledAtCall[1]).toBe(true);

    const saved = (await sessionManager.getSession(session.id))!;
    const orphan = saved.messages.find((m) => m.toolCalls?.some((c) => c.id === 'call_orphan'))!;
    expect(orphan.disabled).toBe(true);
    // Битая цепочка — маркер `repaired` (ADR-144), ложного «Прервано» нет.
    expect(orphan.metadata?.repaired).toBe('orphan_tool_calls');
    expect(orphan.metadata?.interrupted).toBeUndefined();

    // LLM-диалог валиден: осиротевший assistant(toolUse) не отдаётся модели.
    const llm = sessionMessagesToLlm(saved.messages, undefined, 'user');
    expect(llm.some((m) => m.role === 'assistant' && (m.toolUse?.length ?? 0) > 0)).toBe(false);
  });
});

/**
 * ADR-104 × ADR-111/ADR-113: возврат уведомлений в обычную очередь.
 * Маркеры инъекции снимаются (это уже не «вмешательство в ход»), а
 * переполнение `pendingMessages` не теряется молча — публикуется `steer.dropped`.
 */
describe('requeueMessages — маркеры и переполнение очереди', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-requeue-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('снимает маркеры steer/interrupt перед постановкой в pendingMessages', async () => {
    const session = await sessionManager.createSession({ title: 'R' });
    const message = makeMessage();
    message.metadata = { ...message.metadata, steer: true, interrupt: true, type: 'background_run_result' };
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e));

    const result = await requeueMessages({
      sessionManager,
      eventBus,
      sessionId: session.id,
      messages: [message],
    });

    expect(result).toEqual({ requeued: 1, dropped: 0 });
    // ADR-118 §4: очередь изменилась — `queue.state` (только счётчики).
    const state = events.find((e) => e.type === 'queue.state');
    expect(state).toBeDefined();
    expect(state!.data).toMatchObject({ pendingCount: 1, steerCount: 0 });
    // Ни текста, ни автора в `queue.state` нет (устранение утечки `message.queued`).
    expect(state!.data.content).toBeUndefined();
    expect(state!.data.author).toBeUndefined();
    const saved = (await sessionManager.getSession(session.id))!;
    expect(saved.pendingMessages).toHaveLength(1);
    expect(saved.pendingMessages[0]!.metadata?.steer).toBeUndefined();
    expect(saved.pendingMessages[0]!.metadata?.interrupt).toBeUndefined();
    expect(saved.pendingMessages[0]!.metadata?.type).toBe('background_run_result');
  });

  it('переполнение pending: steer.dropped, элемент не добавлен', async () => {
    const session = await sessionManager.createSession({ title: 'R' });
    for (let i = 0; i < 5; i++) {
      await sessionManager.addPendingMessage(session.id, makeMessage());
    }
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e));

    const result = await requeueMessages({
      sessionManager,
      eventBus,
      sessionId: session.id,
      messages: [makeMessage()],
    });

    expect(result).toEqual({ requeued: 0, dropped: 1 });
    expect((await sessionManager.getSession(session.id))!.pendingMessages).toHaveLength(5);
    const dropped = events.find((e) => e.type === 'steer.dropped');
    expect(dropped).toBeDefined();
    expect(dropped!.data.reason).toBe('limit');
    expect(dropped!.data.dropped_count).toBe(1);
    expect(events.some((e) => e.type === 'queue.state')).toBe(false);
  });
});

/**
 * «Стоп» останавливает **только активный ход** — очередь сохраняется целиком
 * (решение владельца 2026-11-01): обычные сообщения, уведомления о завершении
 * фоновых прогонов (ADR-111/ADR-113) и возвращённые из `steerInbox` реплики не
 * теряются — они ждут в панели очереди.
 */
describe('QueueProcessor — «Стоп» сохраняет очередь целиком', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qstop-notice-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('после стопа обычные сообщения и уведомление фона остаются в pending', async () => {
    const session = await sessionManager.createSession({ title: 'Q' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const notice: Message = {
      ...makeMessage(),
      author: 'Process',
      metadata: { type: 'background_run_result', kind: 'process' },
    };
    await sessionManager.addPendingMessage(session.id, notice);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    const run = processor.start();
    processor.requestStop();
    await run;

    const saved = (await sessionManager.getSession(session.id))!;
    expect(saved.pendingMessages).toHaveLength(2);
    expect(saved.pendingMessages.map((m) => m.metadata?.type)).toEqual([undefined, 'background_run_result']);
    expect(saved.pendingMessages[1]!.author).toBe('Process');
    expect(saved.status.blocked).toBeUndefined();
    expect(saved.currentStream).toBeUndefined();
  });

  it('после «Стопа» процессор не продолжает очередь сам', async () => {
    const session = await sessionManager.createSession({ title: 'Q' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    await sessionManager.addPendingMessage(session.id, makeMessage());

    let calls = 0;
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      calls++;
      return {};
    });
    const run = processor.start();
    processor.requestStop();
    await run;

    // Процессор остановился и сам очередь не продолжает.
    expect(calls).toBeLessThanOrEqual(1);
    expect(processor.isRunning).toBe(false);
    const saved = (await sessionManager.getSession(session.id))!;
    expect(saved.pendingMessages).toHaveLength(2);
    expect(saved.status.blocked).toBeUndefined();
  });

  it('очередь инъекций (steerInbox) «Стоп» не трогает — реплика ждёт возврата в очередь', async () => {
    const session = await sessionManager.createSession({ title: 'Q' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const steerMessage = makeMessage();
    await sessionManager.enqueueSteerMessage(session.id, steerMessage);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    const run = processor.start();
    processor.requestStop();
    await run;

    const saved = (await sessionManager.getSession(session.id))!;
    // Инъекция на месте — её вернёт в обычную очередь финализация хода/роут
    // abort (`dropSteerInjections` с `requeue`), «Стоп» её не затирает.
    expect(saved.steerInbox ?? []).toHaveLength(1);
    expect(saved.steerInbox![0]!.id).toBe(steerMessage.id);
    expect(saved.pendingMessages).toHaveLength(1);
  });

  it('возвращённая из steerInbox реплика переживает «Стоп» (порядок abort → finalize → stop)', async () => {
    const session = await sessionManager.createSession({ title: 'Q' });
    const steerMessage = makeMessage();
    await sessionManager.enqueueSteerMessage(session.id, steerMessage);

    // Финализация хода / роут abort: остаток очереди инъекций возвращается в
    // обычную очередь (без автозапуска — ход остановил пользователь).
    const lost = await dropSteerInjections({
      sessionManager,
      sessionId: session.id,
      reason: 'aborted',
      publishDropped: () => {},
      requeue: async (messages) => requeueMessages({
        sessionManager,
        eventBus,
        sessionId: session.id,
        messages,
      }),
    });
    expect(lost).toHaveLength(0);

    // «Стоп» процессора — очередь (включая возвращённую реплику) не затирается.
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    const run = processor.start();
    processor.requestStop();
    await run;

    const saved = (await sessionManager.getSession(session.id))!;
    expect(saved.pendingMessages.map((m) => m.id)).toEqual([steerMessage.id]);
    // Маркеры инъекции сняты — в очереди это обычная реплика.
    expect(saved.pendingMessages[0]!.metadata?.steer).toBeUndefined();
    expect(saved.pendingMessages[0]!.metadata?.interrupt).toBeUndefined();
    expect(saved.steerInbox ?? []).toHaveLength(0);
  });

  it('возобновление (/resume — новый процессор) подхватывает сохранённую очередь', async () => {
    const session = await sessionManager.createSession({ title: 'Q' });
    await sessionManager.addPendingMessage(session.id, makeMessage());

    const stopped = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    const stopRun = stopped.start();
    stopped.requestStop();
    await stopRun;

    // «Стоп» при непустой очереди ставит `status.queueStopped`: автозапуска нет,
    // продолжает человек. Снимает маркер **явное продолжение** — роут
    // `POST /queue/:sessionId/resume` (и новый пользовательский ввод) — поэтому
    // тест делает то же, что делает роут (проверка захвата `claimPending`
    // отказывает без этого шага: очередь осознанно остановлена).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.queueStopped = undefined;
      meta.status.queueStoppedAt = undefined;
    });

    // «Возобновление» — новый процессор той же сессии (его поднимает
    // `POST /queue/:sessionId/resume` или новая постановка сообщения).
    const processed: string[] = [];
    const resumed = new QueueProcessor(session.id, sessionManager, eventBus, async (_s, m) => {
      processed.push(m.id);
      return {};
    });
    await resumed.start();

    expect(processed).toHaveLength(1);
    const saved = (await sessionManager.getSession(session.id))!;
    expect(saved.pendingMessages).toHaveLength(0);
    expect(saved.status.blocked).toBeUndefined();
  });
});

/** ADR-118 §4: `message.accepted` — подтверждение приёма (`messageId`/`mode`/`position`). */
describe('enqueueUserMessage — message.accepted в событии приёма', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qenqueue-id-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('message.accepted: messageId = id сообщения, mode = queue, position = 1', async () => {
    const session = await sessionManager.createSession({ title: 'Q' });
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e));
    const message = makeMessage();

    await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      message,
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
    );

    const accepted = events.find((e) => e.type === 'message.accepted');
    expect(accepted).toBeDefined();
    expect(accepted!.data.messageId).toBe(message.id);
    expect(accepted!.data.mode).toBe('queue');
    expect(accepted!.data.position).toBe(1);
    // Состояние очереди — только счётчики.
    const state = events.find((e) => e.type === 'queue.state');
    expect(state).toBeDefined();
    expect(state!.data).toMatchObject({ pendingCount: 1, steerCount: 0 });
  });
});

/**
 * ADR-118 §4: `message.enqueued` — **адресное** событие «сообщение принято в
 * очередь» со **снимком** сообщения: реплика, отправленная посреди идущего
 * хода, появляется в ленте сразу, не дожидаясь материализации в истории.
 *
 * Адресат — отправитель, иначе владелец сессии (`ownerId ?? userId`). Снимок
 * содержит текст, поэтому в общий канал сессии он не попадает: подписчик без
 * совпадающего `userId` событие не получает.
 */
describe('enqueueUserMessage / enqueueSteerMessage — message.enqueued', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qenqueued-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('постановка в обычную очередь публикует снимок (id/содержимое/delivery=queue)', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e), { userId: 'local' });
    const message = makeMessage();

    await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      message,
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
    );

    const enqueued = events.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    expect(enqueued!.data.messageId).toBe(message.id);
    expect(enqueued!.data.delivery).toBe('queue');
    expect(enqueued!.data.position).toBe(1);
    const snapshot = enqueued!.data.message as Record<string, unknown>;
    expect(snapshot.id).toBe(message.id);
    expect(snapshot.role).toBe(MessageRole.USER);
    expect(snapshot.content).toBe('Привет');
    expect(snapshot.created_at).toBe(message.createdAt);
    // `ord` не выдан — сообщение ещё не записано в историю.
    expect(snapshot.ord).toBeUndefined();
  });

  it('событие адресное: recipient — владелец сессии, в общий канал не уходит', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const forOwner: BusEvent[] = [];
    const forOther: BusEvent[] = [];
    const forChannel: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => forOwner.push(e), { userId: 'local' });
    eventBus.subscribe(session.id, (e) => forOther.push(e), { userId: 'user-2' });
    // Подписчик без `userId` — «общий канал» сессии.
    eventBus.subscribe(session.id, (e) => forChannel.push(e));

    await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
    );

    const enqueued = forOwner.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    // Адресат — владелец сессии (`ownerId ?? userId`).
    expect(enqueued!.recipient).toBe('local');
    // Чужой подписчик и общий канал содержимое снимка не получают.
    expect(forOther.some((e) => e.type === 'message.enqueued')).toBe(false);
    expect(forChannel.some((e) => e.type === 'message.enqueued')).toBe(false);
  });

  it('отправитель важнее владельца: recipient = options.recipient', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const forSender: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => forSender.push(e), { userId: 'user-2' });

    await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
      undefined,
      { recipient: 'user-2' },
    );

    const enqueued = forSender.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    expect(enqueued!.recipient).toBe('user-2');
  });

  it('вмешательство публикуется с delivery=steer и без позиции в очереди', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e), { userId: 'local' });

    const result = await enqueueSteerMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
    );
    expect(result.accepted).toBe(true);

    const enqueued = events.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    expect(enqueued!.data.delivery).toBe('steer');
    expect(enqueued!.data.position).toBeNull();
    expect(enqueued!.recipient).toBe('local');
  });

  it('владельца нет — событие не публикуется (fail-closed, без утечки текста)', async () => {
    // Сессия без владельца (`ownerId`/`userId` пусты) — адресата нет.
    const session = await sessionManager.createSession({ title: 'Q' });
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e));

    const result = await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
    );

    // Сообщение принято, но снимок в канал сессии не уходит: текст не утекает.
    expect(result).not.toBeNull();
    expect(events.some((e) => e.type === 'message.enqueued')).toBe(false);
  });

  it('отказ постановки (очередь полна) — события нет', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    // MAX_PENDING = 5 — заполняем очередь до предела.
    for (let i = 0; i < 5; i++) {
      await sessionManager.addPendingMessage(session.id, makeMessage());
    }
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e), { userId: 'local' });

    const result = await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      makeMessage(),
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
    );

    // Сообщение не принято — публиковать нечего.
    expect(result).toBeNull();
    expect(events.some((e) => e.type === 'message.enqueued')).toBe(false);
    expect(events.some((e) => e.type === 'message.accepted')).toBe(false);
  });

  it('снимок обфусцирован — реального секрета в событии нет (ADR-036)', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => events.push(e), { userId: 'local' });
    const message = makeMessage();
    message.content = 'ключ sk-secret-value';
    message.parts = [makeTextPart('ключ sk-secret-value')];
    const obfuscate = async (_sid: string, msg: Message): Promise<Message> => ({
      ...msg,
      content: 'ключ ⟦SYNTH_SECRET_1⟧',
      parts: [makeTextPart('ключ ⟦SYNTH_SECRET_1⟧')],
      metadata: { ...(msg.metadata ?? {}), secrets: { '⟦SYNTH_SECRET_1⟧': 'sk-secret-value' } },
    });

    await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      message,
      { createProcessor: vi.fn() } as never,
      (async () => ({})) as never,
      obfuscate,
    );

    const enqueued = events.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    const snapshot = enqueued!.data.message as Record<string, unknown>;
    expect(snapshot.content).toBe('ключ ⟦SYNTH_SECRET_1⟧');
    // Реального значения секрета в событии нет (значения из `metadata.secrets` вырезаны).
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret-value');
  });
});

/**
 * Приоритетная постановка в очередь (`atFront`): уведомления о завершении
 * фоновых прогонов идут в начало `pendingMessages` — их обрабатывает процессор
 * первыми, не дожидаясь, пока разберут очередь реплик человека.
 */
describe('enqueueUserMessage — atFront (приоритетная доставка)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qatfront-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('atFront ставит сообщение первым, публикует состав очереди и поднимает процессор', async () => {
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const events = collectEvents(eventBus, session.id);

    const first = makeMessage();
    await sessionManager.addPendingMessage(session.id, first);

    const front = makeMessage();
    const createProcessor = vi.fn();
    const result = await enqueueUserMessage(
      sessionManager,
      eventBus,
      session.id,
      front,
      { createProcessor } as never,
      (async () => ({})) as never,
      undefined,
      { atFront: true },
    );

    expect(result).not.toBeNull();
    const loaded = (await sessionManager.getSession(session.id))!;
    // Уведомление — первым, порядок остальных не меняется.
    expect(loaded.pendingMessages.map((m) => m.id)).toEqual([front.id, first.id]);

    // `position` — фактическая позиция (1 в начало), а не `length`.
    const accepted = events.find((e) => e.type === 'message.accepted');
    expect(accepted!.data.position).toBe(1);

    // Инвариант 27: `queue.state` отражает состав (`items`), а не только счётчики.
    const state = events.find((e) => e.type === 'queue.state');
    const items = state!.data.items as Array<{ id: string }>;
    expect(items.map((item) => item.id)).toEqual([front.id, first.id]);

    // Процессор очереди поднят для сессии.
    expect(createProcessor).toHaveBeenCalledTimes(1);
    expect(createProcessor.mock.calls[0]?.[0]).toBe(session.id);
  });
});

/**
 * Автопродолжение после рестарта: resume-сообщение уже в истории, но не в
 * `pendingMessages` — процессор обрабатывает его первым, не дублирует историю и
 * не снимает следующее сообщение очереди.
 */
describe('QueueProcessor — resume-сообщение после рестарта', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qresume-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seed(): Promise<{
    sessionId: string;
    resume: Message;
    next: Message;
  }> {
    const session = await sessionManager.createSession({ title: 'Resume' });
    const inFlight = makeMessage();
    inFlight.metadata = { stream_id: 'resume-1' };
    // In-flight уже материализовано в историю старым процессом.
    await sessionManager.addMessage(session.id, inFlight);
    const resume: Message = {
      ...inFlight,
      metadata: { ...(inFlight.metadata ?? {}), resumed: true },
    };
    const next = makeMessage();
    next.metadata = { stream_id: 'next-1' };
    await sessionManager.addPendingMessage(session.id, next);
    return { sessionId: session.id, resume, next };
  }

  it('resume обрабатывается первым, история не дублируется, следующее не теряется', async () => {
    const { sessionId, resume, next } = await seed();
    const calls: string[] = [];
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      async (_session, message) => {
        calls.push(message.id);
        if (message.id === resume.id) await gate;
        return {};
      },
      undefined,
      undefined,
      resume,
    );

    const started = processor.start();

    // Resume взят в работу, следующее сообщение ещё в очереди.
    await vi.waitFor(() => {
      expect(calls).toEqual([resume.id]);
    });
    const during = (await sessionManager.getSession(sessionId))!;
    expect(during.pendingMessages.map((m) => m.id)).toEqual([next.id]);
    expect(during.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(1);

    release();
    await started;

    expect(calls).toEqual([resume.id, next.id]);
    const after = (await sessionManager.getSession(sessionId))!;
    expect(after.pendingMessages).toHaveLength(0);
    // История содержит ровно одну user-реплику каждого хода — без дубля resume.
    expect(after.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(2);
  });

  it('recoverable-ошибка: retry берёт то же resume-сообщение', async () => {
    const session = await sessionManager.createSession({ title: 'Resume retry' });
    const inFlight = makeMessage();
    inFlight.metadata = { stream_id: 'resume-1' };
    await sessionManager.addMessage(session.id, inFlight);
    const resume: Message = {
      ...inFlight,
      metadata: { ...(inFlight.metadata ?? {}), resumed: true },
    };
    const sessionId = session.id;
    const calls: string[] = [];
    let attempt = 0;

    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      async (_session, message) => {
        calls.push(message.id);
        attempt++;
        if (attempt === 1) return { error: 'timeout', errorType: 'timeout', canRetry: true };
        return {};
      },
      undefined,
      undefined,
      resume,
    );

    const events = collectEvents(eventBus, sessionId);
    const started = processor.start();
    await waitForEvent(events, 'stream.retry');
    processor.retryNow();
    await started;

    expect(calls[0]).toBe(resume.id);
    expect(calls[1]).toBe(resume.id);
    const after = (await sessionManager.getSession(sessionId))!;
    expect(after.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(1);
  });

  it('Stop на resume: очередь сохранена, queueStopped=true, queue.stalled опубликован', async () => {
    const { sessionId, resume, next } = await seed();
    const events = collectEvents(eventBus, sessionId);
    const processMessage = vi.fn().mockResolvedValue({});
    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      processMessage as never,
      undefined,
      undefined,
      resume,
    );

    // Детерминированный «Стоп» в окне Phase 1 (как в тесте гонки): запрос
    // приходит на `stream.start`, до старта LLM-вызова.
    const unsubscribe = eventBus.subscribe(sessionId, (event) => {
      if (event.type === 'stream.start') processor.requestStop();
    });
    await processor.start();
    unsubscribe();

    expect(processMessage).not.toHaveBeenCalled();
    const stored = (await sessionManager.getSession(sessionId))!;
    expect(stored.pendingMessages.map((m) => m.id)).toEqual([next.id]);
    expect(stored.status.queueStopped).toBe(true);
    expect(stored.status.queueStoppedAt).toBeTruthy();
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(true);
  });
});

/**
 * Этап 2a: точечная персистентность процессора — Phase 1 материализует
 * сообщение через `appendMessage`, терминальные ветки правят только метаданные
 * и одно сообщение (`last_error`), очередь переставляется без полной записи
 * истории.
 */
describe('QueueProcessor — точечная персистентность (этап 2a)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qpersist-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('Phase 1: сообщение в истории ровно один раз, pending не тронут, delivered несёт ord', async () => {
    const session = await sessionManager.createSession({ title: 'P1' });
    const msg = makeMessage();
    const streamId = msg.metadata!.stream_id as string;
    await sessionManager.addPendingMessage(session.id, msg);
    const events = collectEvents(eventBus, session.id);

    let observed: { history: number; pending: number; ord?: number } | undefined;
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async (_s, message) => {
      const live = (await sessionManager.getSession(session.id))!;
      observed = {
        history: live.messages.filter(
          (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
        ).length,
        pending: live.pendingMessages.length,
        ord: message.ord,
      };
      return {};
    });
    await processor.start();

    expect(observed).toBeDefined();
    // Материализовано ровно один раз, очередь до завершения хода не тронута.
    expect(observed!.history).toBe(1);
    expect(observed!.pending).toBe(1);
    expect(Number.isFinite(observed!.ord)).toBe(true);

    const delivered = events.find((e) => e.type === 'message.delivered')!;
    expect(delivered).toBeDefined();
    expect(delivered.data).toMatchObject({ messageId: msg.id, role: MessageRole.USER });
    expect(delivered.data.ord).toBe(observed!.ord);

    // `queue.state`: элемент взят в работу (`starting`), затем очередь пуста.
    // Взятый в работу элемент находится по `streamId` (поток), при этом его
    // `id` — идентификатор очереди (`Message.id`).
    const states = events
      .filter((e) => e.type === 'queue.state')
      .map((e) => e.data as {
        pendingCount: number;
        items: Array<{ id: string; streamId?: string; status: string }>;
      });
    expect(states.some(
      (state) => state.pendingCount === 1
        && state.items.some((item) => item.streamId === streamId && item.status === 'starting'),
    )).toBe(true);
    expect(states.at(-1)!.pendingCount).toBe(0);

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.messages.filter((m) => m.metadata?.stream_id === streamId)).toHaveLength(1);
    expect(stored.pendingMessages).toHaveLength(0);
  });

  it('Phase 1: alreadyInHistory — повторной вставки нет', async () => {
    const session = await sessionManager.createSession({ title: 'P1-dedup' });
    const msg = makeMessage();
    const streamId = msg.metadata!.stream_id as string;
    // Сообщение уже материализовано прошлым процессом и лежит в истории.
    await sessionManager.appendMessage(session.id, msg);
    await sessionManager.addPendingMessage(session.id, { ...msg, id: generateId() });

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    await processor.start();

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.messages.filter(
      (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
    )).toHaveLength(1);
    expect(stored.pendingMessages).toHaveLength(0);
  });

  it('успех: pending снимается, устаревший last_error чистится точечно, история цела', async () => {
    const session = await sessionManager.createSession({ title: 'success' });
    const msg = makeMessage();
    const streamId = msg.metadata!.stream_id as string;
    // User-копия с прошлой ошибкой (как после ретрая) и «свидетель» истории.
    await sessionManager.appendMessage(session.id, {
      ...msg,
      seq: 0,
      metadata: { ...(msg.metadata ?? {}), last_error: 'старая ошибка' },
    });
    const witness = makeMessage();
    witness.role = MessageRole.ASSISTANT;
    witness.content = 'свидетель';
    witness.parts = [makeTextPart('свидетель')];
    witness.metadata = { stream_id: generateId() };
    await sessionManager.appendMessage(session.id, witness);
    await sessionManager.addPendingMessage(session.id, { ...msg, id: generateId() });

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({}));
    await processor.start();

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages).toHaveLength(0);
    // Свидетель не потерян — история не перезаписывалась целиком.
    expect(stored.messages.map((m) => m.content)).toContain('свидетель');
    const userMsg = stored.messages.find((m) => m.metadata?.stream_id === streamId)!;
    expect(userMsg.metadata?.last_error).toBeUndefined();
    // Точечная правка не задела соседние сообщения.
    expect(stored.messages.find((m) => m.id === witness.id)?.metadata).toEqual(witness.metadata);
  });

  it('терминальная ошибка: pending снимается, last_error пишется на user-сообщение, история цела', async () => {
    const session = await sessionManager.createSession({ title: 'error' });
    const witness = makeMessage();
    witness.role = MessageRole.ASSISTANT;
    witness.content = 'свидетель';
    witness.parts = [makeTextPart('свидетель')];
    witness.metadata = { stream_id: generateId() };
    await sessionManager.appendMessage(session.id, witness);
    const msg = makeMessage();
    const streamId = msg.metadata!.stream_id as string;
    await sessionManager.addPendingMessage(session.id, msg);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({
      error: 'неверная модель',
      errorType: 'model_not_found',
      canRetry: false,
    }));
    await processor.start();

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages).toHaveLength(0);
    expect(stored.messages.map((m) => m.content)).toContain('свидетель');
    const userMsg = stored.messages.find(
      (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
    )!;
    expect(userMsg.metadata?.last_error).toBe('неверная модель');
  });

  it('повторная попытка обновляет currentStream.startedAt', async () => {
    const session = await sessionManager.createSession({ title: 'retry-start' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);

    const startedAt: Array<string | undefined> = [];
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async (s) => {
      startedAt.push(s.currentStream?.startedAt);
      if (startedAt.length === 1) {
        return { error: 'timeout', errorType: 'timeout', canRetry: true };
      }
      return {};
    });

    const running = processor.start();
    await waitForEvent(events, 'stream.retry');
    processor.retryNow();
    await running;

    expect(startedAt).toHaveLength(2);
    expect(startedAt[0]).toBeTruthy();
    expect(startedAt[1]).toBeTruthy();
    // Phase 2 повтора переставляет метку старта хода.
    expect(startedAt[1]).not.toBe(startedAt[0]);
  });

  it('reorderPendingMessages: mismatch не меняет очередь, верный состав — перестановка и queue.state', async () => {
    const session = await sessionManager.createSession({ title: 'reorder' });
    const first = makeMessage();
    const second = makeMessage();
    const third = makeMessage();
    for (const message of [first, second, third]) {
      await sessionManager.addPendingMessage(session.id, message);
    }
    const events = collectEvents(eventBus, session.id);

    // Состав не совпал — очередь не меняется.
    const mismatch = await reorderPendingMessages(
      sessionManager,
      eventBus,
      session.id,
      [first.id, third.id],
    );
    expect(mismatch).toEqual({ ok: false, reason: 'mismatch' });
    expect((await sessionManager.getSession(session.id))!.pendingMessages.map((m) => m.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);

    // Верный состав — перестановка; queue.state с новым порядком.
    const reordered = await reorderPendingMessages(
      sessionManager,
      eventBus,
      session.id,
      [third.id, first.id, second.id],
    );
    expect(reordered).toEqual({ ok: true, order: [third.id, first.id, second.id] });

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages.map((m) => m.id)).toEqual([third.id, first.id, second.id]);
    expect(stored.pendingMessages).toHaveLength(3);

    const state = events.filter((e) => e.type === 'queue.state').at(-1)!;
    const payload = state.data as {
      pendingCount: number;
      items: Array<{ id: string; streamId?: string }>;
    };
    expect(payload.pendingCount).toBe(3);
    // `id` элемента очереди — `Message.id` (по нему UI находит строку панели),
    // порядок — серверный.
    expect(payload.items.map((item) => item.id)).toEqual([third.id, first.id, second.id]);
    expect(payload.items.map((item) => item.streamId)).toEqual([
      third.metadata!.stream_id,
      first.metadata!.stream_id,
      second.metadata!.stream_id,
    ]);

    // Несуществующая сессия — not_found.
    expect(await reorderPendingMessages(sessionManager, eventBus, 'missing', [])).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('reorderPendingMessages: mismatch и очередь ≤1 не пишут сессию и не публикуют queue.state', async () => {
    const frozen = '2024-01-01T00:00:00.000Z';
    const freeze = async (sessionId: string): Promise<void> => {
      await sessionManager.mutateMeta(sessionId, (meta) => {
        meta.updatedAt = frozen;
      }, { touchUpdatedAt: false });
    };

    const session = await sessionManager.createSession({ title: 'reorder-noop' });
    const first = makeMessage();
    const second = makeMessage();
    await sessionManager.addPendingMessage(session.id, first);
    await sessionManager.addPendingMessage(session.id, second);
    const events = collectEvents(eventBus, session.id);

    await freeze(session.id);
    expect(await reorderPendingMessages(
      sessionManager,
      eventBus,
      session.id,
      [first.id, generateId()],
    )).toEqual({ ok: false, reason: 'mismatch' });
    expect((await sessionManager.getSession(session.id))!.updatedAt).toBe(frozen);

    // Очередь из одного элемента — «нечего переставлять», записи нет.
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.pendingMessages = [meta.pendingMessages[0]!];
    });
    await freeze(session.id);
    expect(await reorderPendingMessages(sessionManager, eventBus, session.id, [first.id]))
      .toEqual({ ok: true, order: [first.id] });
    expect((await sessionManager.getSession(session.id))!.updatedAt).toBe(frozen);

    // Ни один из no-op не опубликовал queue.state.
    expect(events.some((e) => e.type === 'queue.state')).toBe(false);
  });
});

/**
 * Сводка сессии после снятия хода (`session.updated` из процессора).
 *
 * Регресс владельца: точка «идёт работа» в левом дереве не гасла после
 * завершения работы. Клиент узнаёт `activity` и `status.last_turn` только из
 * списка сессий, а процессор, сняв `currentStream`, не публиковал ничего —
 * в сторе оставался `activity: busy`, и точка висела до перечитывания списка.
 * Плюс свежий `status.last_turn` нужен, чтобы имя сессии красилось без задержки
 * (зелёный/жёлтый/красный в дереве).
 *
 * Событие обязано быть **сводкой**: истории в нём нет (инвариант 27/ADR-148).
 */
describe('QueueProcessor — сводка сессии после снятия хода', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qsummary-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Последняя сводка сессии в канале (payload `session.updated`). */
  function lastSummary(events: BusEvent[]): Record<string, unknown> {
    const summary = events.filter((e) => e.type === 'session.updated').at(-1);
    expect(summary, 'сводка `session.updated` не опубликована').toBeDefined();
    return summary!.data as Record<string, unknown>;
  }

  it('успех: activity=idle, свежий last_turn, истории в событии нет', async () => {
    const session = await sessionManager.createSession({ title: 'summary-ok' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      // Движок пишет durable-исход хода по ходу обработки (в тесте — сразу).
      await sessionManager.mutateMeta(session.id, (meta) => {
        meta.status.lastTurn = { outcome: 'completed', at: nowISO() };
      });
      return {};
    });
    await processor.start();

    const payload = lastSummary(events);
    expect(payload.activity).toMatchObject({ type: 'idle' });
    expect(payload.status).toMatchObject({ last_turn: { outcome: 'completed' } });
    // Инвариант 27/ADR-148: `session.updated` — сводка, история в шину не едет.
    expect(payload).not.toHaveProperty('messages');
  });

  it('терминальная ошибка: activity=idle и last_turn с исходом error', async () => {
    const session = await sessionManager.createSession({ title: 'summary-err' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      await sessionManager.mutateMeta(session.id, (meta) => {
        meta.status.lastTurn = { outcome: 'error', reason: 'empty', at: nowISO() };
      });
      return { error: 'invalid model', errorType: 'model_not_found', canRetry: false };
    });
    await processor.start();

    const payload = lastSummary(events);
    expect(payload.activity).toMatchObject({ type: 'idle' });
    expect(payload.status).toMatchObject({ last_turn: { outcome: 'error' } });
    expect(payload).not.toHaveProperty('messages');
  });

  it('«Стоп»: после снятия хода тоже публикуется сводка', async () => {
    const session = await sessionManager.createSession({ title: 'summary-stop' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);

    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    const processor = new QueueProcessor(
      session.id,
      sessionManager,
      eventBus,
      async (_s, _m, signal) => {
        resolveStarted();
        return new Promise((resolve) => {
          const done = () => resolve({});
          if (signal.aborted) {
            done();
            return;
          }
          signal.addEventListener('abort', done, { once: true });
        });
      },
    );

    const running = processor.start();
    await started;
    processor.requestStop();
    await running;

    const payload = lastSummary(events);
    expect(payload.activity).toMatchObject({ type: 'idle' });
    expect(payload).not.toHaveProperty('messages');
  });
});

/**
 * P3-core: ход, принятый вопреки превышению контекстного окна
 * (`allowOverContext` → `metadata.context_override`), автоматически **не**
 * повторяется: первый же сбой провайдера терминален (повтор без решения
 * человека бессмыслен — причина, объём промпта, не изменилась).
 */
describe('QueueProcessor — context_override: первый сбой терминален', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qoverride-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сообщение хода с меткой решения «отправить вопреки превышению». */
  async function enqueueOverride(): Promise<{ sessionId: string; streamId: string }> {
    const session = await sessionManager.createSession({ title: 'Q-override' });
    const msg = makeMessage();
    msg.metadata = { ...(msg.metadata ?? {}), context_override: true };
    await sessionManager.addPendingMessage(session.id, msg);
    return { sessionId: session.id, streamId: msg.metadata.stream_id as string };
  }

  it('recoverable-ошибка не ретраится: вызов провайдера один, stream.retry нет', async () => {
    const { sessionId, streamId } = await enqueueOverride();
    const events = collectEvents(eventBus, sessionId);
    let calls = 0;

    const processor = new QueueProcessor(sessionId, sessionManager, eventBus, async () => {
      calls += 1;
      // Ошибка, которая в обычном ходе привела бы к повтору через backoff.
      return { error: 'timeout', errorType: 'timeout', canRetry: true };
    });
    await processor.start();

    expect(calls).toBe(1);
    expect(events.some((e) => e.type === 'stream.retry')).toBe(false);
    const errorEvent = events.find((e) => e.type === 'stream.error')!;
    expect(errorEvent.data).toMatchObject({
      stream_id: streamId,
      can_retry: false,
      error_type: 'timeout',
      retry_count: 1,
    });
    const s = await sessionManager.getSession(sessionId);
    expect(s!.pendingMessages).toHaveLength(0);
    expect(s!.status.blocked).toBeUndefined();
    expect(s!.currentStream).toBeUndefined();
    expect(s!.retry).toBeUndefined();
  });

  it('без метки тот же сбой ретраится (контроль прежнего поведения)', async () => {
    const session = await sessionManager.createSession({ title: 'Q-normal' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);
    let calls = 0;

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      calls += 1;
      if (calls === 1) return { error: 'timeout', errorType: 'timeout', canRetry: true };
      return {};
    });

    const startPromise = processor.start();
    await waitForEvent(events, 'stream.retry');
    processor.retryNow();
    await startPromise;

    expect(calls).toBe(2);
  });
});

/**
 * ADR-148 (этап 5): кэш занятости контекста верен только для своей модели —
 * при смене пары провайдер/модель (в т.ч. авто-переключение на фоллбек) он
 * сбрасывается точечной мутацией метаданных (ADR-144), а не полной записью.
 */
describe('enqueueUserMessage — смена пары модель/провайдер сбрасывает кэш занятости', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qswitch-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function sessionWithCache(): Promise<string> {
    const session = await sessionManager.createSession({
      title: 'Switch',
      settings: { provider: 'mock', model: 'old-model' },
    });
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.contextTokens = 150_000;
      meta.contextWindow = 100_000;
    });
    return session.id;
  }

  function messageWithModel(provider: string, model: string): Message {
    const msg = makeMessage();
    msg.provider = provider;
    msg.model = model;
    return msg;
  }

  it('фоллбек-пара сообщения становится настройками сессии, кэш сброшен', async () => {
    const sessionId = await sessionWithCache();
    const manager = { createProcessor: vi.fn() } as unknown as Parameters<typeof enqueueUserMessage>[4];

    await enqueueUserMessage(
      sessionManager, eventBus, sessionId, messageWithModel('mock', 'fallback-model'), manager,
      (async () => ({})) as never,
    );

    const stored = (await sessionManager.getSession(sessionId))!;
    expect(stored.settings.provider).toBe('mock');
    expect(stored.settings.model).toBe('fallback-model');
    expect(stored.contextTokens).toBeUndefined();
    expect(stored.contextWindow).toBeUndefined();
  });

  it('та же пара — кэш занятости остаётся (это не смена модели)', async () => {
    const sessionId = await sessionWithCache();
    const manager = { createProcessor: vi.fn() } as unknown as Parameters<typeof enqueueUserMessage>[4];

    await enqueueUserMessage(
      sessionManager, eventBus, sessionId, messageWithModel('mock', 'old-model'), manager,
      (async () => ({})) as never,
    );

    const stored = (await sessionManager.getSession(sessionId))!;
    expect(stored.contextTokens).toBe(150_000);
    expect(stored.contextWindow).toBe(100_000);
  });
});

/**
 * Решение владельца (2026-12-01): после терминальной ошибки хода очередь
 * **встаёт** — как «Стоп». Автозапуска нет: иначе следующее сообщение
 * материализуется в историю и всплывает в ленте без решения человека.
 */
describe('QueueProcessor — терминальная ошибка: очередь встаёт', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qstall-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('второй элемент не стартует: queueStopped + ровно один queue.stalled', async () => {
    const session = await sessionManager.createSession({ title: 'stall' });
    const first = makeMessage();
    const second = makeMessage();
    second.content = 'второе';
    second.parts = [makeTextPart('второе')];
    await sessionManager.addPendingMessage(session.id, first);
    await sessionManager.addPendingMessage(session.id, second);
    const events = collectEvents(eventBus, session.id);

    const processed: string[] = [];
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async (_s, message) => {
      processed.push(message.content);
      return { error: 'fetch failed', errorType: 'network_error', canRetry: false };
    });
    await processor.start();

    // Автозапуска нет: обработан только первый элемент.
    expect(processed).toEqual(['Привет']);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages.map((m) => m.content)).toEqual(['второе']);
    expect(stored.status.queueStopped).toBe(true);
    expect(stored.status.queueStoppedAt).toBeTruthy();
    expect(stored.currentStream).toBeUndefined();
    expect(events.some((e) => e.type === 'stream.error')).toBe(true);
    // Сигнал UI — ровно один (иначе панель мигает дважды).
    expect(events.filter((e) => e.type === 'queue.stalled')).toHaveLength(1);
  });

  it('очередь пуста — маркер остановки не ставится', async () => {
    const session = await sessionManager.createSession({ title: 'stall-empty' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({
      error: 'fetch failed',
      errorType: 'network_error',
      canRetry: false,
    }));
    await processor.start();

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages).toHaveLength(0);
    expect(stored.status.queueStopped).toBeUndefined();
  });

  it('recoverable-ошибка исчерпывает ровно LLM_MAX_ATTEMPTS попыток (паритет с саб-агентом)', async () => {
    const session = await sessionManager.createSession({ title: 'retry-exhausted' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);
    // Провайдер всегда отвечает recoverable-ошибкой: считаем фактические вызовы.
    let calls = 0;
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      calls += 1;
      return { error: 'timeout', errorType: 'timeout', canRetry: true };
    });
    /** Дождаться N-го события `stream.retry` (пауза backoff идёт после него). */
    const waitRetries = async (count: number): Promise<void> => {
      const started = Date.now();
      while (events.filter((e) => e.type === 'stream.retry').length < count) {
        if (Date.now() - started > 5000) throw new Error('timeout waiting stream.retry');
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const running = processor.start();
    // Все попытки, кроме последней, — ретраи; каждую паузу ускоряем `retryNow`.
    await waitRetries(1);
    processor.retryNow();
    await waitRetries(2);
    processor.retryNow();
    await running;

    // `LLM_MAX_ATTEMPTS` — всего попыток (1 + ретраи), как у саб-агента
    // (`attempt >= maxRetries`): основная сессия больше не делает четвёртую.
    expect(calls).toBe(LLM_MAX_ATTEMPTS);
    // Исчерпание — терминально: `stream.error` без предложения повтора.
    const terminal = events.find((e) => e.type === 'stream.error');
    expect(terminal).toBeDefined();
    expect((terminal!.data as Record<string, unknown>).can_retry).toBe(false);
    // Очередь пуста — маркер `queueStopped` не ставится (ставить нечего).
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.status.queueStopped).toBeUndefined();
  });

  it('recoverable-ошибка очередь не останавливает', async () => {
    const session = await sessionManager.createSession({ title: 'retry' });
    await sessionManager.addPendingMessage(session.id, makeMessage());
    const events = collectEvents(eventBus, session.id);
    let calls = 0;
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      calls += 1;
      return calls === 1 ? { error: 'timeout', errorType: 'timeout', canRetry: true } : {};
    });
    const running = processor.start();
    await waitForEvent(events, 'stream.retry');
    processor.retryNow();
    await running;

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.status.queueStopped).toBeUndefined();
    expect(events.some((e) => e.type === 'queue.stalled')).toBe(false);
  });
});

/**
 * Атомарный захват сообщения (D2 репорта владельца 2026-12-02).
 *
 * Между выбором сообщения (`pendingMessages[0]` в снимке итерации) и записью
 * маркеров хода был зазор: `POST /queue/:sessionId/return` (или `/clear`) успевал
 * снять реплику из очереди и из истории, но ход всё равно стартовал —
 * «призрачный ход». Теперь захват (`claimPending`) проверяет наличие элемента
 * **под тем же локом порта**, что и запись маркеров: нет элемента — нет хода.
 */
describe('QueueProcessor — атомарный захват (claimPending)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qclaim-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('«/return» между выбором сообщения и Phase 1 → ход не стартует', async () => {
    const session = await sessionManager.createSession({ title: 'claim-return' });
    const message = makeMessage();
    await sessionManager.addPendingMessage(session.id, message);
    const events = collectEvents(eventBus, session.id);

    // `/return` в окне: сообщение снимают из очереди ровно после того, как
    // процессор его выбрал (первый шаг итерации — `recoverStreamingMessages`).
    const originalRecover = sessionManager.recoverStreamingMessages.bind(sessionManager);
    const recover = vi.spyOn(sessionManager, 'recoverStreamingMessages')
      .mockImplementation(async (sid: string) => {
        await sessionManager.mutateMeta(sid, (meta) => {
          meta.pendingMessages = [];
        });
        return originalRecover(sid);
      });

    const processed: string[] = [];
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async (_s, m) => {
      processed.push(m.id);
      return {};
    });
    try {
      await processor.start();
    } finally {
      recover.mockRestore();
    }

    // Хода нет: провайдер не вызывался, `stream.start` не публиковался,
    // в историю ничего не материализовалось, маркеров хода нет.
    expect(processed).toEqual([]);
    expect(events.some((e) => e.type === 'stream.start')).toBe(false);
    expect(events.some((e) => e.type === 'message.delivered')).toBe(false);
    const saved = (await sessionManager.getSession(session.id))!;
    expect(saved.messages).toHaveLength(0);
    expect(saved.pendingMessages).toHaveLength(0);
    expect(saved.currentStream).toBeUndefined();
    expect(saved.status.blocked).toBeUndefined();
  });

  it('queueStopped → не захватываем: ход не стартует, очередь сохранена', async () => {
    const session = await sessionManager.createSession({ title: 'claim-stopped' });
    const message = makeMessage();
    await sessionManager.addPendingMessage(session.id, message);
    // Осознанная остановка (как после «Стопа»/терминальной ошибки): автозапуска
    // нет, продолжает человек (`POST /queue/:sessionId/resume`).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    });
    const events = collectEvents(eventBus, session.id);

    const processed: string[] = [];
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async (_s, m) => {
      processed.push(m.id);
      return {};
    });
    await processor.start();

    expect(processed).toEqual([]);
    expect(events.some((e) => e.type === 'stream.start')).toBe(false);
    const saved = (await sessionManager.getSession(session.id))!;
    // Очередь не тронута — сообщение ждёт явного продолжения.
    expect(saved.pendingMessages.map((m) => m.id)).toEqual([message.id]);
    expect(saved.currentStream).toBeUndefined();
  });
});

describe('QueueProcessor — предел попыток хода (пакет «индивидуальные параметры провайдера»)', () => {
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-qretry-policy-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Приватный резолвер — тестируем через публичный след: значение, которое
   *  процессор передаст в claimPending (durable retryPolicy в мете после
   *  захвата), и кламп 0..10. Доступ к приватному методу — без правки кода
   *  (TS-private в рантайме открыт); поведение самого цикла — отдельными
   *  тестами ниже (терминальный путь при 0, durable-приоритет через мету). */
  function resolveTurnMaxAttempts(
    processor: QueueProcessor,
    session: Session | null | undefined,
  ): Promise<number> {
    return (processor as unknown as { _resolveTurnMaxAttempts: (s: Session | null | undefined) => Promise<number> })
      ._resolveTurnMaxAttempts(session);
  }

  function fakeSession(over: Partial<Session> = {}): Session {
    return {
      id: 's',
      settings: { provider: 'ollama', model: 'm' },
      ...over,
    } as unknown as Session;
  }

  it('запись провайдера (5) побеждает глобальный дефолт (4)', async () => {
    const processor = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async (name) => (name === 'ollama' ? 5 : undefined), 4);
    await expect(resolveTurnMaxAttempts(processor, fakeSession())).resolves.toBe(5);
  });

  it('durable retryPolicy.maxAttempts (7) побеждает запись провайдера (5) — приоритет поля сессии', async () => {
    const processor = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => 5, 4);
    await expect(resolveTurnMaxAttempts(processor, fakeSession({ retryPolicy: { maxAttempts: 7 } }))).resolves.toBe(7);
  });

  it('пустая запись провайдера + globalMaxRetries 5 → 5 (без durable)', async () => {
    const processor = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => undefined, 5);
    await expect(resolveTurnMaxAttempts(processor, fakeSession())).resolves.toBe(5);
  });

  it('кламп рантайма: 999 → 10 (потолок), -3 → 0; не целое/не конечное → 3', async () => {
    const processor = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => 999, undefined);
    await expect(resolveTurnMaxAttempts(processor, fakeSession())).resolves.toBe(10);

    const negative = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => -3, undefined);
    await expect(resolveTurnMaxAttempts(negative, fakeSession())).resolves.toBe(0);

    const garbage = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => (NaN as unknown as number), undefined);
    await expect(resolveTurnMaxAttempts(garbage, fakeSession())).resolves.toBe(LLM_MAX_ATTEMPTS);
  });

  it('0 — валидное значение «без ретраев» (не превращается в 1 и не падает на дефолт 3)', async () => {
    const processor = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => 0, undefined);
    await expect(resolveTurnMaxAttempts(processor, fakeSession())).resolves.toBe(0);

    const durableZero = new QueueProcessor('s', {} as unknown as SessionManager, eventBus, async () => ({}), undefined, undefined, undefined, async () => undefined, undefined);
    await expect(resolveTurnMaxAttempts(durableZero, fakeSession({ retryPolicy: { maxAttempts: 0 } }))).resolves.toBe(0);
  });

  it('claimPending пишет durable retryPolicy.maxAttempts в мету сессии (публичный след резолвера)', async () => {
    const session = await sessionManager.createSession({ title: 'claim-retry-policy' });
    const message: Message = {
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
      author: 'user',
      metadata: { stream_id: generateId() },
    };
    await sessionManager.addPendingMessage(session.id, message);

    const claim = await claimPending(sessionManager, session.id, message, message.metadata!.stream_id as string, {
      retryPolicy: { maxAttempts: 5 },
    });
    expect(claim.claimed).toBe(true);

    const meta = await sessionManager.getSessionMeta(session.id);
    expect(meta?.retryPolicy).toEqual({ maxAttempts: 5 });

    // 0 доходит до записи как 0 (не «минимум одна попытка»).
    const message2: Message = { ...message, id: generateId(), metadata: { stream_id: generateId() } };
    await sessionManager.addPendingMessage(session.id, message2);
    const claim2 = await claimPending(sessionManager, session.id, message2, message2.metadata!.stream_id as string, {
      retryPolicy: { maxAttempts: 0 },
    });
    expect(claim2.claimed).toBe(true);
    const meta2 = await sessionManager.getSessionMeta(session.id);
    expect(meta2?.retryPolicy?.maxAttempts).toBe(0);
  });

  it('поведение: durable 7 в мете (правка мимо API) доходит до claimPending, запись провайдера (5) не перечитывается', async () => {
    const session = await sessionManager.createSession({
      title: 'durable-beats-provider',
      settings: { provider: 'ollama', model: 'm' },
    });
    // Правка мимо API: durable-поле уже лежит в мете (как после прошлого хода).
    await sessionManager.mutateMeta(session.id, (m) => {
      m.retryPolicy = { maxAttempts: 7 };
    });
    const message: Message = {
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
      author: 'user',
      metadata: { stream_id: generateId() },
    };
    await sessionManager.addPendingMessage(session.id, message);

    let releasedFn: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releasedFn = resolve; });
    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => {
      await gate;
      return {};
    }, undefined, undefined, undefined, async () => 5, 4);

    const startPromise = processor.start();
    // Ждём, пока процессор захватит сообщение (мета получит значение хода).
    const started = Date.now();
    let written: number | undefined;
    while (Date.now() - started < 2000 && written === undefined) {
      const meta = await sessionManager.getSessionMeta(session.id);
      written = meta?.retryPolicy?.maxAttempts;
      if (written === undefined) await new Promise((r) => setTimeout(r, 10));
    }
    releasedFn?.();
    await startPromise;

    expect(written).toBe(7);
  });

  it('поведение: maxAttempts 0 — терминальный отказ с первого сбоя (нет stream.retry, max_retries 0)', async () => {
    const session = await sessionManager.createSession({
      title: 'zero-attempts',
      settings: { provider: 'ollama', model: 'm' },
    });
    await sessionManager.mutateMeta(session.id, (m) => {
      m.retryPolicy = { maxAttempts: 0 };
    });
    const message: Message = {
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
      author: 'user',
      metadata: { stream_id: generateId() },
    };
    await sessionManager.addPendingMessage(session.id, message);
    const events = collectEvents(eventBus, session.id);

    const processor = new QueueProcessor(session.id, sessionManager, eventBus, async () => ({
      error: 'timeout',
      errorType: 'timeout',
      canRetry: true,
    }));
    await processor.start();

    // stream.retry не публикуется: повторов нет (0 — без ретраев).
    expect(events.some((e) => e.type === 'stream.retry')).toBe(false);
    // stream.error — терминальный исход.
    expect(events.some((e) => e.type === 'stream.error')).toBe(true);

    const fresh = await sessionManager.getSession(session.id);
    // Состояние ретрая снято (терминально).
    expect(fresh?.retry).toBeUndefined();
    // Durable-след остановки: предел — 0 (то, что реально решало исчерпание),
    // причина невосстановима в смысле «повтор не будет».
    const stops = fresh!.messages.filter((m) => m.metadata?.type === 'execution_stopped');
    expect(stops).toHaveLength(1);
    expect(stops[0]!.metadata?.max_retries).toBe(0);
    expect(stops[0]!.metadata?.retryable).toBe(false);
    // durable-поле в мете — 0 (записано на старте хода).
    const meta = await sessionManager.getSessionMeta(session.id);
    expect(meta?.retryPolicy?.maxAttempts).toBe(0);
  });
});
