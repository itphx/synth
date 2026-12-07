/**
 * Этап 1 roadmap 0.13 (блок 13): уведомление родителя о завершении фонового
 * прогона (`engine/background/notify-parent.ts`).
 *
 * Инвариант: **ровно одно** попадание уведомления в историю сессии.
 * Раньше колбэк писал сообщение в историю (`addMessage`) **и** ставил его в
 * очередь (`enqueueUserMessage`) — процессор очереди добавлял то же сообщение
 * в историю второй раз: в чате — две копии уведомления и два автохода.
 *
 * Проверяется:
 *   • успех: сообщение уходит в очередь ровно один раз, `addMessage` НЕ
 *     вызывается (историю пополнит процессор);
 *   • отказ постановки (лимит pending) — прямой записи в историю нет
 *     (ADR-155 п. 2: fallback удалён, потеря уходит в `warning`-лог);
 *   • отказ обоих каналов (инъекция и очередь) — тоже без записи и без публикаций;
 *   • сквозной сценарий с настоящими `SessionManager`/`QueueProcessorManager`:
 *     после обработки сообщение в истории ровно одно.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, makeTextPart, MAX_STEER_INJECTIONS_PER_TURN, nowISO } from '@itphx/synth-shared';
import type { BackgroundRunRecord, Message, Session } from '@itphx/synth-shared';
import { EventBus } from '../../events/bus.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { MemoryBackgroundRunRepository } from '../../storage/memory/background-runs.js';
import { QueueProcessorManager, type ProcessMessageFn } from '../../queue/processor.js';
import { BackgroundRunService } from './service.js';
import { createBackgroundParentNotifier } from './notify-parent.js';

/** Сообщение-конверт фонового процесса (как его строит `buildProcessNotification`). */
function buildNotification(): Message {
  const content = [
    '<process processID="proc_1" state="exited" command="npm test">',
    '5 passed',
    '</process>',
  ].join('\n');
  return {
    id: 'msg_1',
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: new Date().toISOString(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
    author: 'Process',
    metadata: { type: 'background_run_result', kind: 'process', state: 'completed' },
  };
}

describe('createBackgroundParentNotifier — один путь (очередь)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let baseSession: Session;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-bg-notify-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    // Владелец сессии — адресат `message.enqueued` (у уведомления о фоне
    // отправителя-пользователя нет).
    baseSession = await sessionManager.createSession({ title: 'parent', userId: 'local' });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Мок `SessionManager`: очередь (`addPendingMessage`), история (`addMessage`), steer. */
  function mockSessionManager(opts?: {
    pendingResult?: Session | null;
    addMessageResult?: Session | null;
    steerResult?: { accepted: boolean; pending: number };
  }) {
    const addPendingMessage = vi.fn(async () =>
      opts?.pendingResult === undefined ? baseSession : opts.pendingResult,
    );
    const addMessage = vi.fn(async (_sessionId: string, message: Message) => {
      if (opts?.addMessageResult === null) return null;
      return { ...baseSession, messages: [...baseSession.messages, message] };
    });
    const enqueueSteerMessage = vi.fn(async (_sessionId: string, _message: Message) =>
      opts?.steerResult ?? { accepted: true, pending: 1 },
    );
    const manager = {
      addPendingMessage,
      addMessage,
      enqueueSteerMessage,
      // ADR-118 §4: `enqueueSteerMessage` публикует `queue.state` по снимку сессии.
      getSession: vi.fn(async () => opts?.pendingResult === null ? null : baseSession),
      // ADR-148: очередь читается из метаданных (без истории).
      getSessionMeta: vi.fn(async () => opts?.pendingResult === null ? null : baseSession),
    };
    return { manager, addPendingMessage, addMessage, enqueueSteerMessage };
  }

  it('успех: сообщение ставится в очередь ровно один раз, addMessage не вызывается', async () => {
    const { manager, addPendingMessage, addMessage } = mockSessionManager();
    const eventBus = new EventBus();
    const createProcessor = vi.fn();
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
    });

    await notify('session-1', buildNotification());

    expect(addPendingMessage).toHaveBeenCalledTimes(1);
    expect(addMessage).not.toHaveBeenCalled();
    // Автоход: процессор очереди запущен для сессии.
    expect(createProcessor).toHaveBeenCalledTimes(1);
    expect(createProcessor.mock.calls[0]?.[0]).toBe('session-1');
  });

  it('успех: публикуется `message.accepted`, а не `message.added` (историю пополнит процессор)', async () => {
    const { manager } = mockSessionManager();
    const eventBus = new EventBus();
    const events: Array<{ type: string }> = [];
    eventBus.subscribe('session-1', (e) => events.push({ type: e.type }));
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
    });

    await notify('session-1', buildNotification());

    expect(events.map((e) => e.type)).toContain('message.accepted');
    expect(events.map((e) => e.type)).not.toContain('message.added');
  });

  it('уведомление публикует `message.enqueued` сразу — в ленте видно до материализации', async () => {
    const { manager } = mockSessionManager();
    const eventBus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown>; recipient?: string }> = [];
    // Подписка владельца сессии — адресное событие получает только он.
    eventBus.subscribe('session-1', (e) => events.push({ type: e.type, data: e.data, recipient: e.recipient }), { userId: 'local' });
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
    });

    await notify('session-1', buildNotification());

    const enqueued = events.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    expect(enqueued!.data.delivery).toBe('queue');
    // Адресное: получатель — владелец сессии (у уведомления отправителя нет).
    expect(enqueued!.recipient).toBe('local');
    const snapshot = enqueued!.data.message as Record<string, unknown>;
    expect(snapshot.id).toBe('msg_1');
    expect(snapshot.content).toContain('<process');
    // Материализации в истории ещё не было — уведомление видно в ленте заранее.
    expect(events.some((e) => e.type === 'message.delivered')).toBe(false);
  });

  it('активный ход: уведомление публикует `message.enqueued` с delivery=steer', async () => {
    const { manager } = mockSessionManager();
    const eventBus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown>; recipient?: string }> = [];
    // Подписка владельца сессии — адресное событие получает только он.
    eventBus.subscribe('session-1', (e) => events.push({ type: e.type, data: e.data, recipient: e.recipient }), { userId: 'local' });
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
      isTurnActive: async () => true,
    });

    await notify('session-1', buildNotification());

    const enqueued = events.find((e) => e.type === 'message.enqueued');
    expect(enqueued).toBeDefined();
    expect(enqueued!.data.delivery).toBe('steer');
    expect(enqueued!.data.position).toBeNull();
    // Адресное: получатель — владелец сессии.
    expect(enqueued!.recipient).toBe('local');
  });

  it('отказ постановки (сессия исчезла / лимит pending) → в историю напрямую не пишем', async () => {
    const { manager, addPendingMessage, addMessage } = mockSessionManager({ pendingResult: null });
    const eventBus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('session-1', (e) => events.push({ type: e.type, data: e.data }));
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
    });

    await expect(notify('session-1', buildNotification())).resolves.toBeUndefined();

    expect(addPendingMessage).toHaveBeenCalledTimes(1);
    // ADR-155 п. 2: fallback-записи в историю нет — ни `addMessage`, ни
    // `message.added`/`session.updated`. Потеря ушла в `warning`-лог.
    expect(addMessage).not.toHaveBeenCalled();
    const types = events.map((e) => e.type);
    expect(types).not.toContain('message.added');
    expect(types).not.toContain('session.updated');
    expect(types).not.toContain('message.accepted');
  });

  it('отказ постановки и отказ инъекции → уведомление не пишется в историю (без публикаций)', async () => {
    const { manager, addMessage, enqueueSteerMessage } = mockSessionManager({
      pendingResult: null,
      steerResult: { accepted: false, pending: 0 },
    });
    const eventBus = new EventBus();
    const events: Array<{ type: string }> = [];
    eventBus.subscribe('session-1', (e) => events.push({ type: e.type }));
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
      isTurnActive: async () => true,
    });

    await expect(notify('session-1', buildNotification())).resolves.toBeUndefined();

    // Оба канала отказали — прямой записи в историю нет (ADR-155 п. 2).
    expect(enqueueSteerMessage).toHaveBeenCalledTimes(1);
    expect(addMessage).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).not.toContain('message.added');
  });

  it('активный ход: уведомление уходит в steerInbox, очередь и автоход не трогаются', async () => {
    const { manager, addPendingMessage, addMessage, enqueueSteerMessage } = mockSessionManager();
    const eventBus = new EventBus();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe('session-1', (e) => events.push({ type: e.type, data: e.data }));
    const createProcessor = vi.fn();
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
      isTurnActive: async () => true,
    });

    const message = buildNotification();
    await notify('session-1', message);

    // Ровно один путь: инъекция в текущий ход.
    expect(enqueueSteerMessage).toHaveBeenCalledTimes(1);
    expect(addPendingMessage).not.toHaveBeenCalled();
    expect(addMessage).not.toHaveBeenCalled();
    expect(createProcessor).not.toHaveBeenCalled();
    // Маркер вмешательства выставлен — сообщение вклинится в ход.
    expect(message.metadata?.steer).toBe(true);
    // Обычная очередь не публикуется (её нет): подтверждение приёма —
    // вмешательство (`mode: 'steer'`), а не позиция в очереди.
    const accepted = events.find((e) => e.type === 'message.accepted');
    expect(accepted).toBeDefined();
    expect(accepted!.data.mode).toBe('steer');
    expect(accepted!.data.position).toBeNull();
    expect(events.map((e) => e.type)).not.toContain('message.added');
  });

  it('хода нет: уведомление уходит в pendingMessages (прежний путь очереди)', async () => {
    const { manager, addPendingMessage, enqueueSteerMessage } = mockSessionManager();
    const eventBus = new EventBus();
    const createProcessor = vi.fn();
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
      isTurnActive: async () => false,
    });

    await notify('session-1', buildNotification());

    expect(enqueueSteerMessage).not.toHaveBeenCalled();
    expect(addPendingMessage).toHaveBeenCalledTimes(1);
    expect(createProcessor).toHaveBeenCalledTimes(1);
  });

  it('лимит инъекций: маркер steer снят, уведомление не потеряно — уходит в очередь', async () => {
    const { manager, addPendingMessage, addMessage, enqueueSteerMessage } = mockSessionManager({
      steerResult: { accepted: false, pending: 5 },
    });
    const eventBus = new EventBus();
    const createProcessor = vi.fn();
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
      isTurnActive: async () => true,
    });

    const message = buildNotification();
    await notify('session-1', message);

    expect(enqueueSteerMessage).toHaveBeenCalledTimes(1);
    // Не принято инъекцией → обычная очередь (не fallback в историю).
    expect(addPendingMessage).toHaveBeenCalledTimes(1);
    expect(addMessage).not.toHaveBeenCalled();
    // Признак инъекции не «протёк» в обычное сообщение очереди.
    expect(message.metadata?.steer).toBeUndefined();
  });
});

describe('createBackgroundParentNotifier — сквозной сценарий (история)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let processorManager: QueueProcessorManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-bg-notify-e2e-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    processorManager = new QueueProcessorManager();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('после обработки очередью сообщение в истории ровно одно', async () => {
    const session = await sessionManager.createSession({ title: 'parent' });
    const added: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe(session.id, (e) => added.push({ type: e.type, data: e.data }));

    // Обработчик хода ничего не отвечает — важно лишь, что автоход состоялся.
    const processMessage: ProcessMessageFn = async () => ({});
    const notify = createBackgroundParentNotifier({
      sessionManager,
      eventBus,
      processorManager,
      processMessage,
    });

    const message = buildNotification();
    await notify(session.id, message);

    // Ждём, пока процессор очереди заберёт сообщение и добавит его в историю.
    const deadline = Date.now() + 5000;
    let history: Message[] = [];
    while (Date.now() < deadline) {
      const loaded = await sessionManager.getSession(session.id);
      history = loaded?.messages ?? [];
      if (history.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const notifications = history.filter(
      (m) => m.metadata?.type === 'background_run_result',
    );
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.content).toContain('<process');
    // Ровно одно событие материализации сообщения (`message.delivered`,
    // ADR-118 — `message.added` для user-сообщений больше не публикуется):
    // второй копии нет.
    expect(added.filter((e) => e.type === 'message.delivered')).toHaveLength(1);
    expect(added.filter((e) => e.type === 'message.added')).toHaveLength(0);
  });

  it('переполненная очередь pending → в историю напрямую не пишется (ADR-155 п. 2)', async () => {
    const session = await sessionManager.createSession({ title: 'parent' });
    // Заполняем очередь pending до предела (MAX_PENDING = 5) — постановка
    // уведомления не пройдёт; fallback-записи в историю больше нет.
    for (let i = 0; i < 5; i++) {
      await sessionManager.addPendingMessage(session.id, buildNotification());
    }

    const notify = createBackgroundParentNotifier({
      sessionManager,
      eventBus,
      processorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
    });

    await notify(session.id, buildNotification());

    const loaded = await sessionManager.getSession(session.id);
    // Ни история, ни очередь: отказ по лимиту pending — это потеря, а не
    // повод писать в обход канала (потеря зафиксирована `warning`-логом).
    expect(loaded?.messages ?? []).toHaveLength(0);
    expect(loaded?.pendingMessages ?? []).toHaveLength(5);
  });
});

/** Реплика человека для бэклога очереди (id и текст — отличные от уведомления). */
function makeHumanMessage(id: string): Message {
  return {
    id,
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(`human ${id}`)],
    content: `human ${id}`,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
    author: 'user',
    metadata: { stream_id: `stream-${id}` },
  };
}

/**
 * Приоритетная доставка уведомлений (репорт владельца): отчёт о завершении
 * фонового прогона — результат уже выполненной работы — должен идти в **начало**
 * `pendingMessages`, а не в конец за репликами человека.
 *
 * Здесь реальный `SessionManager` (порядок очереди фактически меняется), но
 * процессор — мок (`createProcessor` no-op), чтобы очередь не разбиралась
 * асинхронно и можно было проверять состав.
 */
describe('createBackgroundParentNotifier — приоритетная доставка (atFront)', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-bg-notify-front-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function createNotifier(isTurnActive: (sid: string) => Promise<boolean>) {
    return createBackgroundParentNotifier({
      sessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
      isTurnActive,
    });
  }

  it('хода нет: уведомление первое в pendingMessages, даже если в очереди уже есть сообщения', async () => {
    const session = await sessionManager.createSession({ title: 'parent' });
    await sessionManager.addPendingMessage(session.id, makeHumanMessage('human-1'));
    await sessionManager.addPendingMessage(session.id, makeHumanMessage('human-2'));

    const notify = createNotifier(async () => false);
    await notify(session.id, buildNotification());

    const loaded = (await sessionManager.getSession(session.id))!;
    expect(loaded.pendingMessages.map((m) => m.id)).toEqual(['msg_1', 'human-1', 'human-2']);
  });

  it('активный ход: уведомление уходит в steerInbox (как раньше), очередь не трогается', async () => {
    const session = await sessionManager.createSession({ title: 'parent' });
    await sessionManager.addPendingMessage(session.id, makeHumanMessage('human-1'));

    const notify = createNotifier(async () => true);
    await notify(session.id, buildNotification());

    const loaded = (await sessionManager.getSession(session.id))!;
    expect(loaded.pendingMessages.map((m) => m.id)).toEqual(['human-1']);
    expect(loaded.steerInbox?.map((m) => m.id)).toEqual(['msg_1']);
  });

  it('лимит инъекций: уведомление не теряется — идёт в начало очереди, маркер steer снят', async () => {
    const session = await sessionManager.createSession({ title: 'parent' });
    // Заполняем `steerInbox` до лимита инъекций на ход.
    for (let i = 0; i < MAX_STEER_INJECTIONS_PER_TURN; i += 1) {
      await sessionManager.enqueueSteerMessage(session.id, buildNotification());
    }
    await sessionManager.addPendingMessage(session.id, makeHumanMessage('human-1'));

    const notify = createNotifier(async () => true);
    const message = buildNotification();
    await notify(session.id, message);

    const loaded = (await sessionManager.getSession(session.id))!;
    // Steer отклонён по лимиту → обычная очередь, в начало (приоритет сохранён).
    expect(loaded.pendingMessages.map((m) => m.id)).toEqual(['msg_1', 'human-1']);
    // Признак инъекции не «протёк» в обычное сообщение очереди.
    expect(loaded.pendingMessages[0]?.metadata?.steer).toBeUndefined();
  });
});

/**
 * Интеграция (репорт владельца): после нормального конца хода `isTurnActive` —
 * `false`, и 4 отчёта о завершившихся процессах не должны висеть «В очереди»
 * за репликами человека. Реальный `SessionManager` + `QueueProcessorManager` +
 * `BackgroundRunService` + нотификатор: все 4 отчёта доставлены в историю,
 * очередь разобрана и не остаётся в `queueStopped`.
 */
describe('BackgroundRunService + notifier — 4 уведомления после конца хода', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let processorManager: QueueProcessorManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-bg-notify-int-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    processorManager = new QueueProcessorManager();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('4 отчёта после конца хода: все доставлены, обработаны, queueStopped снят', async () => {
    const session = await sessionManager.createSession({ title: 'parent' });
    const processed: string[] = [];
    const processMessage: ProcessMessageFn = async (_s, message) => {
      processed.push(message.id);
      return {};
    };

    // Бэклог из реплики человека + осознанно остановленная очередь (символ
    // инцидента: отчёты висели «В очереди» за репликой). Одна реплика + 4
    // отчёта = ровно MAX_PENDING (5): все уведомления помещаются в очередь.
    await sessionManager.addPendingMessage(session.id, makeHumanMessage('human-1'));
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    });

    const notify = createBackgroundParentNotifier({
      sessionManager,
      eventBus,
      processorManager,
      processMessage,
      isTurnActive: async () => false,
    });

    let counter = 0;
    const service = new BackgroundRunService({
      repository: new MemoryBackgroundRunRepository(),
      eventBus,
      limits: { maxSubagentsPerSession: 0, maxProcessesPerSession: 0, maxRunsPerSession: 0 },
      generateId: () => `p-${++counter}`,
      onNotifyParent: notify,
    });

    const runs: BackgroundRunRecord[] = [];
    for (let i = 0; i < 4; i += 1) {
      runs.push(await service.startProcess({
        sessionId: session.id,
        command: `ssh host-${i}`,
        cwd: '/tmp',
      }));
    }
    for (const run of runs) {
      await service.finish(run.id, { status: 'failed', summary: 'ошибка', exitCode: 1 });
    }

    // Ждём, пока процессор очереди разберёт всё (4 уведомления + 1 реплика).
    const deadline = Date.now() + 5000;
    let loaded: Session | null = null;
    while (Date.now() < deadline) {
      loaded = await sessionManager.getSession(session.id);
      if (loaded && loaded.pendingMessages.length === 0 && !loaded.currentStream) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // Очередь разобрана целиком, ход снят.
    expect(loaded!.pendingMessages).toHaveLength(0);
    expect(loaded!.currentStream).toBeUndefined();
    // Уведомление (роль USER) снимает queueStopped — очередь не остаётся в «Стопе».
    expect(loaded!.status.queueStopped).toBeUndefined();
    expect(loaded!.status.queueStoppedAt).toBeUndefined();

    const notifications = loaded!.messages.filter(
      (m) => m.metadata?.type === 'background_run_result',
    );
    // Все 4 отчёта материализованы в истории (обработаны процессором очереди).
    expect(notifications).toHaveLength(4);
    // 5 ходов: 4 уведомления + 1 реплика человека.
    expect(processed).toHaveLength(5);
    // Первым обработан отчёт о фоне, а не реплика из бэклога (приоритет).
    const firstIsNotification = loaded!.messages.find((m) => m.id === processed[0])
      ?.metadata?.type === 'background_run_result';
    expect(firstIsNotification).toBe(true);
  });
});
