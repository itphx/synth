/**
 * `POST /api/v2/queue/:sessionId/{return,clear,steer}` — мутации очереди
 * сообщений (ADR-118 §4, инвариант 27).
 *
 * Контракт возврата в поле ввода:
 *  - **без параметров** возвращаются только ждущие элементы (`queued`);
 *    сообщение, взятое в работу (`starting`), остаётся в очереди — иначе панель
 *    (она показывает лишь `queued`) и поле ввода расходятся, а человек получает
 *    реплику, на которую уже идёт ответ;
 *  - `?id=` по сообщению в работе → `409 MESSAGE_RUNNING`; по несуществующему →
 *    `404` с отдельным текстом (не «по индексу»: индекса в запросе нет);
 *  - возвращать нечего — `200 {texts: [], messages: []}`, состояние сессии
 *    (`blocked`/`currentStream`/`retry`) **не** меняется, процессор не
 *    останавливается;
 *  - снятие маркеров хода и `queueManager.stop` — только когда хода нет.
 *
 * Синхронизация и следы: после реальной мутации публикуются `queue.returned`
 * / `queue.cleared` / `queue.steered` (плюс существующие `queue.state` и
 * `message.deleted`), в журнал безопасности пишется запись `scope:'queue'`
 * (`action: 'return' | 'clear' | 'steer'`) — без текста сообщений и вложений.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQueueRoutes } from './queue.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { AuthKit } from '../../auth/local.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  generateId,
  makeMediaPart,
  makeTextPart,
  MessageRole,
  nowISO,
  QUEUE_ERROR_CODES,
} from '@itphx/synth-shared';
import type { BusEvent, Message, SecurityAuditEntry } from '@itphx/synth-shared';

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

/** Аудит в памяти: записи читаются для проверки scope/action/after. */
function createAudit(): SecurityAuditRepository & { entries: SecurityAuditEntry[] } {
  const entries: SecurityAuditEntry[] = [];
  return {
    entries,
    append: async (entry) => {
      entries.push(entry);
    },
    list: async () => [...entries].reverse(),
    clear: async () => {
      const count = entries.length;
      entries.length = 0;
      return count;
    },
  };
}

function makeUserMessage(content: string, streamId: string): Message {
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
    author: 'local',
    metadata: { stream_id: streamId },
  };
}

interface Harness {
  app: Hono;
  sessionManager: SessionManager;
  eventBus: EventBus;
  queueManager: ReturnType<typeof createMockQueueManager>;
  audit: ReturnType<typeof createAudit>;
  sessionId: string;
  events: BusEvent[];
}

describe('POST /api/v2/queue/:sessionId/return — message.deleted', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let app: Hono;
  let sessionId: string;
  let events: BusEvent[];

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-queue-return-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    app = new Hono();
    app.route('/api/v2/queue', createQueueRoutes(
      createMockAuth(),
      sessionManager,
      createMockQueueManager() as unknown as QueueProcessorManager,
      eventBus,
      (async () => ({})) as unknown as ReturnType<ChatOrchestrator['createProcessMessage']>,
    ));
    const session = await sessionManager.createSession({ title: 'Q' });
    sessionId = session.id;
    eventBus.subscribe(sessionId, (e) => { events.push(e); });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('удалённые из истории user-сообщения получают message.deleted на каждый id', async () => {
    const streamA = generateId();
    const streamB = generateId();
    const msgA = makeUserMessage('a', streamA);
    const msgB = makeUserMessage('b', streamB);
    await sessionManager.addMessage(sessionId, msgA);
    await sessionManager.addMessage(sessionId, msgB);

    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.pendingMessages = [
        { ...makeUserMessage('a', streamA), id: `p-${msgA.id}` },
        { ...makeUserMessage('b', streamB), id: `p-${msgB.id}` },
      ];
    });

    const res = await app.request(`/api/v2/queue/${sessionId}/return`, { method: 'POST' });
    expect(res.status).toBe(200);

    const deleted = events
      .filter((e) => e.type === 'message.deleted')
      .map((e) => (e.data as { message_id: string }).message_id);
    expect(deleted).toEqual([msgA.id, msgB.id]);

    const remaining = await sessionManager.getSession(sessionId);
    expect(remaining!.messages).toEqual([]);

    // Счётчики очереди тоже обновлены.
    expect(events.some((e) => e.type === 'queue.state')).toBe(true);
  });

  it('ответ несёт снимки возвращённых сообщений — с частями-вложениями (ADR-115)', async () => {
    // Без снимка возврат в поле ввода терял вложения: текст с маркером
    // `[image: …]` возвращался, а самого вложения в композере не было.
    const stream = generateId();
    const media = makeMediaPart('image', {
      blobPath: 'attachments/ab/hash',
      sha256: 'hash',
      mime: 'image/png',
      size: 12,
      name: 'photo.png',
    });
    const queued: Message = {
      ...makeUserMessage('смотри [image: photo.png]', stream),
      parts: [makeTextPart('смотри'), media],
    };
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.pendingMessages = [{ ...queued, id: 'p-1' }];
    });

    const res = await app.request(`/api/v2/queue/${sessionId}/return`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      texts: string[];
      messages?: Array<{
        id: string;
        content: string;
        parts?: Array<{ id: string; type: string; data: unknown }>;
      }>;
    };

    // Текст с маркером вложения (маркер — производная от частей, ADR-115).
    expect(body.texts).toHaveLength(1);
    expect(body.texts[0]).toContain('[image: photo.png]');
    expect(body.messages).toHaveLength(1);
    expect(body.messages?.[0]?.id).toBe('p-1');
    expect(body.messages?.[0]?.parts?.map((p) => p.type)).toEqual(['text', 'image']);
    expect(body.messages?.[0]?.parts?.[1]?.data).toMatchObject({
      blobPath: 'attachments/ab/hash',
      name: 'photo.png',
    });
  });

  it('сообщение активного стрима из истории не удаляется и события не получает', async () => {
    const activeStream = generateId();
    const queuedStream = generateId();
    const activeMsg = makeUserMessage('running', activeStream);
    const queuedMsg = makeUserMessage('queued', queuedStream);
    await sessionManager.addMessage(sessionId, activeMsg);
    await sessionManager.addMessage(sessionId, queuedMsg);

    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.currentStream = { streamId: activeStream, cancelled: false } as never;
      meta.pendingMessages = [{ ...makeUserMessage('queued', queuedStream), id: `p-${queuedMsg.id}` }];
    });

    const res = await app.request(`/api/v2/queue/${sessionId}/return`, { method: 'POST' });
    expect(res.status).toBe(200);

    const deleted = events
      .filter((e) => e.type === 'message.deleted')
      .map((e) => (e.data as { message_id: string }).message_id);
    expect(deleted).toEqual([queuedMsg.id]);

    const remaining = await sessionManager.getSession(sessionId);
    expect(remaining!.messages.map((m) => m.id)).toEqual([activeMsg.id]);
  });
});

describe('POST /api/v2/queue/:sessionId/return — in-flight, пустая очередь, события, аудит', () => {
  let tmpDir: string;
  let harness: Harness;

  const buildApp = async (opts?: { running?: boolean; withAudit?: boolean }): Promise<Harness> => {
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();
    const queueManager = createMockQueueManager({ running: opts?.running ?? false });
    const audit = createAudit();
    const app = new Hono();
    app.route('/api/v2/queue', createQueueRoutes(
      createMockAuth(),
      sessionManager,
      queueManager as unknown as QueueProcessorManager,
      eventBus,
      (async () => ({})) as unknown as ReturnType<ChatOrchestrator['createProcessMessage']>,
      undefined,
      opts?.withAudit ? { securityAudit: audit } : undefined,
    ));
    const session = await sessionManager.createSession({ title: 'Q', userId: 'local' });
    const events: BusEvent[] = [];
    eventBus.subscribe(session.id, (e) => { events.push(e); }, { userId: 'local' });
    return { app, sessionManager, eventBus, queueManager, audit, sessionId: session.id, events };
  };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-queue-return-mut-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Живой ход: не отменённый стрим + маркеры блокировки на сообщении A. */
  async function seedRunningTurn(
    h: Harness,
    contentA = 'в работе',
    contentB = 'ждёт',
  ): Promise<{ inFlight: Message; queued: Message }> {
    const streamA = generateId();
    const streamB = generateId();
    const inFlight = makeUserMessage(contentA, streamA);
    const queued = makeUserMessage(contentB, streamB);
    await h.sessionManager.addMessage(h.sessionId, inFlight);
    await h.sessionManager.addMessage(h.sessionId, queued);
    await h.sessionManager.mutateMeta(h.sessionId, (meta) => {
      meta.status.blocked = h.sessionId;
      meta.status.blockedAt = nowISO();
      meta.status.blockedOwner = 'owner-test';
      meta.currentStream = {
        streamId: streamA,
        message: contentA,
        startedAt: nowISO(),
        cancelled: false,
      } as never;
      // In-flight сообщение живёт в очереди весь ход (ADR-118 §4): его элемент —
      // `starting` (совпадает с `currentStream.streamId`).
      meta.pendingMessages = [inFlight, queued];
    });
    return { inFlight, queued };
  }

  it('«вернуть всё» исключает in-flight и не снимает blocked/currentStream', async () => {
    harness = await buildApp({ running: true });
    const { inFlight, queued } = await seedRunningTurn(harness);

    const res = await harness.app.request(`/api/v2/queue/${harness.sessionId}/return`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { texts: string[]; messages?: Message[] };
    // Вернулось только ждущее сообщение — реплика, на которую уже отвечают,
    // в поле ввода не попадает.
    expect(body.texts).toEqual([queued.content]);
    expect(body.messages?.map((m) => m.id)).toEqual([queued.id]);

    const saved = (await harness.sessionManager.getSession(harness.sessionId))!;
    // In-flight сообщение осталось в очереди (ход идёт).
    expect(saved.pendingMessages.map((m) => m.id)).toEqual([inFlight.id]);
    // Маркеры живого хода не тронуты.
    expect(saved.status.blocked).toBe(harness.sessionId);
    expect(saved.status.blockedOwner).toBe('owner-test');
    expect(saved.currentStream?.streamId).toBe(
      inFlight.metadata!.stream_id as string,
    );
    // Процессор живой ход не останавливаем (очередь не пуста и ход идёт).
    expect(harness.queueManager.stop).not.toHaveBeenCalled();

    // История: user-копия in-flight реплики цела, копия возвращённой — снята.
    const streamA = inFlight.metadata!.stream_id as string;
    const streamB = queued.metadata!.stream_id as string;
    const streams = saved.messages
      .filter((m) => m.role === MessageRole.USER)
      .map((m) => m.metadata?.stream_id);
    expect(streams).toContain(streamA);
    expect(streams).not.toContain(streamB);
  });

  it('?id= по сообщению в работе → 409 MESSAGE_RUNNING, очередь и история целы', async () => {
    harness = await buildApp({ running: true });
    const { inFlight } = await seedRunningTurn(harness);

    const res = await harness.app.request(
      `/api/v2/queue/${harness.sessionId}/return?id=${inFlight.id}`,
      { method: 'POST' },
    );

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(QUEUE_ERROR_CODES.messageRunning);
    // Тот же смысл, что у 409 в `/steer`.
    expect(body.error.message).toBe('Сообщение уже выполняется');

    const saved = (await harness.sessionManager.getSession(harness.sessionId))!;
    expect(saved.pendingMessages.map((m) => m.id)).toContain(inFlight.id);
    expect(
      saved.messages.some((m) => m.metadata?.stream_id === inFlight.metadata!.stream_id),
    ).toBe(true);
  });

  it('404 в id-режиме — отдельный текст (не «по индексу»)', async () => {
    harness = await buildApp();

    const byId = await harness.app.request(
      `/api/v2/queue/${harness.sessionId}/return?id=msg-missing`,
      { method: 'POST' },
    );
    expect(byId.status).toBe(404);
    expect(((await byId.json()) as { error: { message: string } }).error.message)
      .toBe('Сообщение не найдено');

    // Legacy-индекс сохраняет свой текст: режимы различаются.
    const byIndex = await harness.app.request(
      `/api/v2/queue/${harness.sessionId}/return?index=0`,
      { method: 'POST' },
    );
    expect(byIndex.status).toBe(404);
    expect(((await byIndex.json()) as { error: { message: string } }).error.message)
      .toBe('Сообщение не найдено по индексу');
  });

  it('пустая очередь: состояние не меняется, процессор не останавливается, событий нет', async () => {
    harness = await buildApp({ withAudit: true });
    // Зависшая сессия: blocked/currentStream стоят, очередь пуста — прежде
    // «ничего не возвращающий» вызов снимал маркеры и звал stop.
    await harness.sessionManager.mutateMeta(harness.sessionId, (meta) => {
      meta.status.blocked = harness.sessionId;
      meta.status.blockedAt = nowISO();
      meta.status.blockedOwner = 'owner-test';
      meta.currentStream = {
        streamId: 'stream-active',
        message: 'в работе',
        startedAt: nowISO(),
        cancelled: false,
      } as never;
      meta.retry = {
        streamId: 'stream-active',
        attempt: 1,
        maxRetries: 3,
        retryAt: nowISO(),
      } as never;
    });

    const res = await harness.app.request(`/api/v2/queue/${harness.sessionId}/return`, {
      method: 'POST',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ texts: [], messages: [] });

    const saved = (await harness.sessionManager.getSession(harness.sessionId))!;
    expect(saved.status.blocked).toBe(harness.sessionId);
    expect(saved.status.blockedOwner).toBe('owner-test');
    expect(saved.currentStream?.streamId).toBe('stream-active');
    expect(saved.retry?.streamId).toBe('stream-active');
    expect(harness.queueManager.stop).not.toHaveBeenCalled();

    // Мутации не было — нет ни событий мутации, ни записи в журнале.
    expect(harness.events.some((e) => e.type === 'queue.returned')).toBe(false);
    expect(harness.audit.entries).toHaveLength(0);
  });

  it('очередь пуста и хода нет: маркеры снимаются, процессор останавливается', async () => {
    // Контроль обратного: пустой вызов при отсутствии живого хода ничего не
    // возвращает, но и не «сбрасывает» сессию — состояния уже нет.
    harness = await buildApp();
    const queuedStream = generateId();
    await harness.sessionManager.mutateMeta(harness.sessionId, (meta) => {
      meta.status.blocked = harness.sessionId;
      meta.pendingMessages = [{ ...makeUserMessage('ждёт', queuedStream), id: 'p-1' }];
    });

    const res = await harness.app.request(`/api/v2/queue/${harness.sessionId}/return`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);

    const saved = (await harness.sessionManager.getSession(harness.sessionId))!;
    expect(saved.pendingMessages).toHaveLength(0);
    // Хода нет — маркеры сняты, очередь пуста → процессор останавливаем.
    expect(saved.status.blocked).toBeUndefined();
    expect(saved.currentStream).toBeUndefined();
    expect(harness.queueManager.stop).toHaveBeenCalledTimes(1);
  });

  it('события queue.returned/queue.cleared/queue.steered несут ожидаемый payload', async () => {
    harness = await buildApp({ running: true });
    const { inFlight, queued } = await seedRunningTurn(harness);

    const returned = await harness.app.request(`/api/v2/queue/${harness.sessionId}/return`, {
      method: 'POST',
    });
    expect(returned.status).toBe(200);

    const returnEvent = harness.events.find((e) => e.type === 'queue.returned');
    expect(returnEvent).toBeDefined();
    expect(returnEvent!.data).toEqual({ count: 1, ids: [queued.id], mode: 'all' });

    // Адресация по id — режим `id`.
    const byId = await harness.app.request(
      `/api/v2/queue/${harness.sessionId}/return?id=${inFlight.id}`,
      { method: 'POST' },
    );
    // In-flight вернуть нельзя — 409 (события мутации нет).
    expect(byId.status).toBe(409);
    const single = await harness.app.request(
      `/api/v2/queue/${harness.sessionId}/return?id=${queued.id}`,
      { method: 'POST' },
    );
    // Сообщение уже возвращено первым вызовом — 404, событий тоже нет.
    expect(single.status).toBe(404);
    expect(harness.events.filter((e) => e.type === 'queue.returned')).toHaveLength(1);

    // `/steer`: ход жив (стрим in-flight не отменён), в очереди — новое сообщение.
    await harness.sessionManager.mutateMeta(harness.sessionId, (meta) => {
      meta.pendingMessages = [{ ...makeUserMessage('в разрыв', generateId()), id: 'p-steer' }];
    });
    const steered = await harness.app.request(`/api/v2/queue/${harness.sessionId}/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p-steer' }),
    });
    expect(steered.status).toBe(202);
    const steerEvent = harness.events.find((e) => e.type === 'queue.steered');
    expect(steerEvent).toBeDefined();
    expect(steerEvent!.data).toEqual({ id: 'p-steer' });

    // `/clear`: счётчик снятых элементов.
    await harness.sessionManager.mutateMeta(harness.sessionId, (meta) => {
      meta.pendingMessages = [
        { ...makeUserMessage('a', generateId()), id: 'p-a' },
        { ...makeUserMessage('b', generateId()), id: 'p-b' },
      ];
    });
    const cleared = await harness.app.request(`/api/v2/queue/${harness.sessionId}/clear`, {
      method: 'POST',
    });
    expect(cleared.status).toBe(200);
    const clearEvent = harness.events.find((e) => e.type === 'queue.cleared');
    expect(clearEvent).toBeDefined();
    expect(clearEvent!.data).toEqual({ count: 2 });
  });

  it('аудит scope:queue — action/after по операциям, без текста сообщений', async () => {
    harness = await buildApp({ running: true, withAudit: true });
    const { queued } = await seedRunningTurn(harness, 'секретная реплика в работе', 'секретная реплика в очереди');

    const returned = await harness.app.request(`/api/v2/queue/${harness.sessionId}/return`, {
      method: 'POST',
    });
    expect(returned.status).toBe(200);

    await harness.sessionManager.mutateMeta(harness.sessionId, (meta) => {
      meta.pendingMessages = [
        { ...makeUserMessage('на инъекцию', generateId()), id: 'p-steer' },
      ];
    });
    const steered = await harness.app.request(`/api/v2/queue/${harness.sessionId}/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p-steer' }),
    });
    expect(steered.status).toBe(202);

    await harness.sessionManager.mutateMeta(harness.sessionId, (meta) => {
      meta.pendingMessages = [{ ...makeUserMessage('очистка', generateId()), id: 'p-clear' }];
    });
    const cleared = await harness.app.request(`/api/v2/queue/${harness.sessionId}/clear`, {
      method: 'POST',
    });
    expect(cleared.status).toBe(200);

    const entries = harness.audit.entries;
    expect(entries.map((e) => e.action)).toEqual(['return', 'steer', 'clear']);
    for (const entry of entries) {
      expect(entry.scope).toBe('queue');
      expect(entry.source).toBe('runtime');
      expect(entry.before).toBeNull();
      // Субъект — `resolveUserId` фабрики (в core-test — 'local').
      expect(entry.actor).toBe('local');
    }

    expect(entries[0]!.after).toEqual({
      sessionId: harness.sessionId,
      mode: 'all',
      ids: [queued.id],
      count: 1,
    });
    expect(entries[1]!.after).toEqual({
      sessionId: harness.sessionId,
      id: 'p-steer',
      mode: 'id',
    });
    expect(entries[2]!.after).toEqual({ sessionId: harness.sessionId, count: 1 });

    // Ни текста сообщений, ни вложений в журнал не попадает.
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('секретная реплика');
    expect(serialized).not.toContain('на инъекцию');
    expect(serialized).not.toContain('очистка');
  });
});

/**
 * `POST /api/v2/queue/:sessionId/resume` — возобновление остановленной очереди.
 *
 * Инвариант 27: `status.queue_stopped` виден в дереве (тон/точка сессии), поэтому
 * снятие маркера обязано публиковать **сводку** `session.updated`. Без неё клиент
 * держал старый `queue_stopped: true` и красил сессию «требуется действие» уже
 * после возобновления (репорт владельца: работа идёт, а сессия оранжевая).
 */
describe('POST /api/v2/queue/:sessionId/resume — сводка после снятия маркера', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let app: Hono;
  let sessionId: string;
  let events: BusEvent[];

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-queue-resume-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    app = new Hono();
    app.route('/api/v2/queue', createQueueRoutes(
      createMockAuth(),
      sessionManager,
      createMockQueueManager() as unknown as QueueProcessorManager,
      eventBus,
      (async () => ({})) as unknown as ReturnType<ChatOrchestrator['createProcessMessage']>,
    ));
    const session = await sessionManager.createSession({ title: 'Q' });
    sessionId = session.id;
    eventBus.subscribe(sessionId, (e) => { events.push(e); });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('очередь непустая и остановлена → маркер снят, опубликована сводка session.updated', async () => {
    await sessionManager.addPendingMessage(sessionId, makeUserMessage('в очереди', generateId()));
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    });

    const res = await app.request(`/api/v2/queue/${sessionId}/resume`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resumed: true,
      status: 'queued',
      pending_count: 1,
    });

    const after = await sessionManager.getSessionMeta(sessionId);
    expect(after?.status.queueStopped).toBeUndefined();

    // Сводка ушла клиентам — дерево перестаёт красить сессию сразу.
    const summary = events.find((e) => e.type === 'session.updated');
    expect(summary).toBeDefined();
    expect((summary!.data as { status?: { queue_stopped?: boolean } }).status?.queue_stopped)
      .toBe(false);
  });

  it('очередь пуста → маркер тоже снимается, сводка публикуется', async () => {
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    });

    const res = await app.request(`/api/v2/queue/${sessionId}/resume`, { method: 'POST' });
    expect(res.status).toBe(200);
    // Продолжать нечего (`nothing_to_resume`), но маркер снят — это и есть
    // действие кнопки; `resumed` честно говорит, что работа не запускалась.
    expect(await res.json()).toEqual({
      resumed: false,
      status: 'nothing_to_resume',
      pending_count: 0,
    });
    expect(events.some((e) => e.type === 'session.updated')).toBe(true);
  });
});
