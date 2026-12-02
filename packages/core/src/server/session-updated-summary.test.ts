/**
 * `session.updated` **никогда** не несёт историю сообщений — проверка на живых
 * путях, а не только статической переписью (`events/session-updated-census.test.ts`).
 *
 * ## Зачем отдельный suite
 *
 * Перепись ловит вызов `serializeSession(...)` без `SUMMARY_SERIALIZE_OPTS` в
 * исходниках. Но правило — про **payload события**, и оно должно держаться и
 * тогда, когда публикацию перепишут по-другому (патч объектом, обёртка,
 * сериализация в другом модуле). Поэтому здесь проверяются реальные пути,
 * которые публикуют `session.updated` точечно и чаще всего:
 *
 *   • `PATCH /sessions/:id` — переименование/смена настроек (был самый дорогой
 *     путь: 14 с на сессии в 3829 сообщений);
 *   • `dropTerminalContextFromHistory` — откат контекста терминала при отказе
 *     очереди (публикует `message.deleted` + `session.updated`);
 *   • `notify-parent` — уведомление родителя фонового прогона: с ADR-155 п. 2
 *     прямой записи в историю нет, поэтому `session.updated` этим путём не
 *     публикуется вовсе (закреплено тестом).
 *
 * Ассерт один и тот же: в payload **нет** ключа `messages` (история — только
 * `GET /sessions/:id/messages`), при этом сводка содержательна: `pending_messages`,
 * `name`, счётчики на месте — клиент не должен терять состояние.
 *
 * Дополнительно то же правило закреплено там, где события уже собираются:
 * `sessions/move-service.test.ts`, `engine/tools/task-resume.test.ts`,
 * `server/routes/sessions.prompt-context.test.ts`,
 * `engine/background/notify-parent.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, Session } from '@itphx/synth-shared';
import { EventBus } from '../events/bus.js';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from '../storage/file-store.js';
import { ProjectStore } from '../storage/project-store.js';
import { QueueProcessorManager, type ProcessMessageFn } from '../queue/processor.js';
import { createBackgroundParentNotifier } from '../engine/background/notify-parent.js';
import type { AuthKit } from '../auth/local.js';
import {
  createSessionRoutes,
  dropTerminalContextFromHistory,
  type SessionRoutesDeps,
} from './routes/sessions.js';

/** Событие шины в том виде, в каком его видят подписчики. */
interface CapturedEvent {
  sessionId: string;
  type: string;
  data: Record<string, unknown>;
}

/** Заглушка auth: в core владелец — `local`, проверки живут в guard'ах backend. */
function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/** Минимальный оркестратор: `PATCH` трогает только регенерацию заголовка. */
function createMockOrchestrator() {
  return {
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    regenerateTitle: vi.fn().mockResolvedValue(null),
    obfuscateUserMessageForHistory: vi.fn(async (_sessionId: string, message: unknown) => message),
  };
}

/** Минимальный менеджер очереди: роуты лишь читают состояние. */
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

/** Приложение сессий (как в `routes/sessions.test.ts`, но только нужные деп-ы). */
function createTestApp(tmpDir: string) {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();

  app.route('/api/v2/sessions', createSessionRoutes(createMockAuth(), {
    sessionManager,
    eventBus,
    queueManager: createMockQueueManager() as unknown as SessionRoutesDeps['queueManager'],
    processMessage: vi.fn() as unknown as SessionRoutesDeps['processMessage'],
    orchestrator: createMockOrchestrator() as unknown as SessionRoutesDeps['orchestrator'],
    projectStore,
  }, {}));

  return { app, sessionManager, eventBus };
}

/** Собрать все события шины (любой канал) — подписка глобальным слушателем. */
function captureEvents(eventBus: EventBus): CapturedEvent[] {
  const events: CapturedEvent[] = [];
  eventBus.subscribeAll((e) => events.push({ sessionId: e.sessionId, type: e.type, data: e.data }));
  return events;
}

/** Сообщение истории с минимально достаточным набором полей. */
function makeMessage(content: string, role: MessageRole = MessageRole.USER): Message {
  return {
    id: generateId(),
    role,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
  };
}

/** Payload `session.updated` из захваченных событий (ровно один). */
function singleSessionUpdated(events: readonly CapturedEvent[], sessionId?: string): Record<string, unknown> {
  const found = events.filter((e) => e.type === 'session.updated' && (!sessionId || e.sessionId === sessionId));
  expect(found).toHaveLength(1);
  return found[0]!.data;
}

describe('session.updated — сводка без истории (живые пути)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-updated-summary-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('PATCH /sessions/:id (переименование): в payload нет `messages`, сводка на месте', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'старое имя', userId: 'local' });
    // История непустая: именно на ней прежний контракт раздувал событие.
    await sessionManager.appendMessage(session.id, makeMessage('первый вопрос'));
    await sessionManager.appendMessage(session.id, makeMessage('ответ', MessageRole.ASSISTANT));
    const events = captureEvents(eventBus);

    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'новое имя' }),
    });

    expect(res.status).toBe(200);
    const payload = singleSessionUpdated(events, session.id);
    expect(payload.messages).toBeUndefined();
    // Сводка не выродилась в патч: клиент получает DTO сессии целиком.
    expect(payload.id).toBe(session.id);
    expect(payload.name).toBe('новое имя');
    expect(Array.isArray(payload.pending_messages)).toBe(true);
    // Сама история никуда не делась — её отдаёт отдельный роут.
    const reloaded = await sessionManager.getSession(session.id);
    expect(reloaded?.messages).toHaveLength(2);
  });

  it('dropTerminalContextFromHistory: message.deleted + session.updated без `messages`', async () => {
    const { sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const context = makeMessage('контекст терминала');
    await sessionManager.appendMessage(session.id, context);
    await sessionManager.appendMessage(session.id, makeMessage('вопрос пользователя'));
    const events = captureEvents(eventBus);

    await dropTerminalContextFromHistory(sessionManager, eventBus, session.id, context);

    expect(events.map((e) => e.type)).toEqual(['message.deleted', 'session.updated']);
    expect(events[0]!.data.message_id).toBe(context.id);
    const payload = singleSessionUpdated(events, session.id);
    expect(payload.messages).toBeUndefined();
    expect(payload.id).toBe(session.id);
  });

  it('dropTerminalContextFromHistory: контекста нет — session.updated не публикуется вовсе', async () => {
    const { sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const events = captureEvents(eventBus);

    await dropTerminalContextFromHistory(sessionManager, eventBus, session.id, makeMessage('чужой'));

    expect(events).toHaveLength(0);
  });

  it('notify-parent: прямой записи в историю нет — ни message.added, ни session.updated', async () => {
    const { sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'parent', userId: 'local' });
    await sessionManager.appendMessage(session.id, makeMessage('раньше'));
    const events = captureEvents(eventBus);

    // Оба канала доставки недоступны (сессия «исчезла» для очереди, инъекция
    // не принята): раньше здесь срабатывал fallback-запись в историю.
    // ADR-155 п. 2: прямой дозаписи нет — уведомление теряется с `warning`-логом.
    const addPendingMessage = vi.fn(async () => null);
    const enqueueSteerMessage = vi.fn(async () => ({ accepted: false, pending: 0 }));
    const addMessage = vi.fn();
    const manager = {
      addPendingMessage,
      enqueueSteerMessage,
      getSession: vi.fn(async () => session),
      addMessage,
    };
    const notify = createBackgroundParentNotifier({
      sessionManager: manager as unknown as SessionManager,
      eventBus,
      processorManager: { createProcessor: vi.fn() } as unknown as QueueProcessorManager,
      processMessage: (async () => ({})) as unknown as ProcessMessageFn,
    });

    await notify(session.id, makeMessage('уведомление о фоновом прогоне'));

    const types = events.map((e) => e.type);
    expect(types).not.toContain('message.added');
    expect(types).not.toContain('session.updated');
    // История не тронута: сообщение не записано в обход канала доставки.
    expect(addMessage).not.toHaveBeenCalled();
    const reloaded: Session | null = await sessionManager.getSession(session.id);
    expect(reloaded?.messages.some((m) => m.content === 'уведомление о фоновом прогоне')).toBe(false);
  });
});
