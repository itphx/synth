/**
 * WS-хаб `/ws/events`: приём `send_message` — запрет ввода в дочернюю сессию
 * саб-агента (решение владельца: UI + ядро).
 *
 * WS-путь минует HTTP-роут `POST /sessions/:id/prompt` и сам строит сообщение и
 * ставит его в очередь — поэтому проверка типа сессии здесь **та же** по
 * правилу, но в своём шве.
 *
 * Контракт: дочерняя сессия → кадр `type:'error'` с кодом
 * `SUBAGENT_INPUT_BLOCKED`; сообщение **не принимается** (ни истории, ни
 * очереди, ни очереди инъекций), ack `queued` не уходит.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { attachEventWebSocket, EventWebSocketSubscriptions } from './ws-events.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { LocalAuthKit } from '../../auth/local.js';
import type { RemoteConnection } from '../../remote/connection.js';
import {
  SESSION_EXPIRED_CLOSE_CODE,
  SESSION_EXPIRED_CLOSE_REASON,
} from '../../events/bus.js';
import {
  MESSAGE_MODEL_QUERY_PARAM,
  SUBAGENT_INPUT_BLOCKED_CODE,
} from '@itphx/synth-shared';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface WsFrame {
  type?: string;
  session_id?: string;
  data?: { error?: string; code?: string; [key: string]: unknown };
  [key: string]: unknown;
}

describe('WS /ws/events — send_message в дочернюю сессию саб-агента', () => {
  let tmpDir: string;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-ws-subagent-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();

    server = (await import('node:http')).createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;

    const auth = {
      getCurrentUser: () => ({
        id: 'local',
        username: 'local',
        roles: ['ADMIN'],
        preferredLanguage: 'ru',
        createdAt: new Date().toISOString(),
        teamRole: 'ADMIN',
        notes: '',
        interviewCompleted: false,
      }),
    } as unknown as LocalAuthKit;

    const queueManager = {
      isRunning: () => false,
      stop: () => {},
      createProcessor: () => {},
      stopAll: () => {},
      getRingBuffer: () => undefined,
      setContextOptimizer: () => {},
      requestStop: () => false,
    } as unknown as QueueProcessorManager;

    const orchestrator = {
      obfuscateUserMessageForHistory: async (_sid: string, message: unknown) => message,
      interrupt: () => true,
      cancel: () => {},
    } as unknown as ChatOrchestrator;

    const connection = {
      connected: false,
      client: null,
    } as unknown as RemoteConnection;

    wss = attachEventWebSocket({
      server,
      auth,
      connection,
      eventBus,
      sessionManager,
      queueManager,
      processMessage: (async () => ({})) as never,
      orchestrator,
      subscriptions: new EventWebSocketSubscriptions(),
    });
  });

  afterAll(async () => {
    for (const ws of sockets) ws.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Чистим сокеты предыдущего сценария.
    while (sockets.length > 0) sockets.pop()!.close();
  });

  /** Подключиться к WS-хабу и дождаться кадра `connected`. */
  async function connect(): Promise<{ ws: WebSocket; frames: WsFrame[] }> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/events?${MESSAGE_MODEL_QUERY_PARAM}=2`,
      { headers: { Authorization: 'Bearer test-key' } },
    );
    sockets.push(ws);
    const frames: WsFrame[] = [];
    ws.on('message', (raw) => {
      try {
        frames.push(JSON.parse(raw.toString()) as WsFrame);
      } catch {
        // игнорируем не-JSON кадры
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await sleep(150);
    return { ws, frames };
  }

  /** Родитель + дочерняя сессия саб-агента. */
  async function createChild(): Promise<string> {
    const parent = await sessionManager.createSession({ title: 'P', userId: 'local' });
    const child = await sessionManager.createSession({
      title: 'Child',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      userId: 'local',
    });
    return child.id;
  }

  it('дочерняя сессия → кадр error с SUBAGENT_INPUT_BLOCKED; сообщение не принято', async () => {
    const childId = await createChild();
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: childId,
      content: 'указание ребёнку',
    }));

    const deadline = Date.now() + 2000;
    let errorFrame: WsFrame | undefined;
    while (Date.now() < deadline && !errorFrame) {
      errorFrame = frames.find((f) => f.type === 'error' && f.session_id === childId);
      if (!errorFrame) await sleep(20);
    }

    expect(errorFrame).toBeTruthy();
    expect(errorFrame!.data?.code).toBe(SUBAGENT_INPUT_BLOCKED_CODE);
    expect(errorFrame!.data?.error).toBeTruthy();
    // Ack принятия не уходит.
    expect(frames.some((f) => f.type === 'queued' && f.session_id === childId)).toBe(false);

    // Сообщение не принято: ни истории, ни очереди, ни очереди инъекций.
    const fresh = (await sessionManager.getSession(childId))!;
    expect(fresh.messages).toHaveLength(0);
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.steerInbox ?? []).toHaveLength(0);
  });

  it('обычная сессия → сообщение принимается (поведение не изменилось)', async () => {
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: session.id,
      content: 'обычное сообщение',
    }));

    const deadline = Date.now() + 2000;
    let queued: WsFrame | undefined;
    while (Date.now() < deadline && !queued) {
      queued = frames.find((f) => f.type === 'queued' && f.session_id === session.id);
      if (!queued) await sleep(20);
    }

    expect(queued).toBeTruthy();
    expect(frames.some((f) => f.type === 'error' && f.session_id === session.id)).toBe(false);
  });
});

/**
 * B1: WS-хаб переаутентифицирует cookie-сессию **и по таймеру**, а не только на
 * входящем кадре.
 *
 * Инцидент владельца (2026-12-07): cookie-сессия истекла, но UI не разлогинило —
 * канал продолжал работать, `4401` не приходил. Причина: клиент шлёт `ping`
 * только при простое ≥ 25 с (`ui/src/lib/api/transport.ts`, `HEARTBEAT_INTERVAL`),
 * поэтому при живом потоке событий (активный ход, фоновая работа) входящих
 * кадров нет вовсе и проверка «на кадре» не выполнялась никогда.
 */
describe('WS /ws/events — таймерная переаутентификация cookie-сессии (B1)', () => {
  /** Такт таймера в тесте: 20 мс вместо 60 с — реальную минуту ждать нельзя. */
  const REAUTH_MS = 20;
  /** Cookie-сессия standalone: `hasSessionCookieHeader` → true. */
  const COOKIE_HEADER = 'synth_session=test-cookie';

  let tmpDir: string;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  /** Состояние «сессии»: `expired` — `getCurrentUser` возвращает `null`. */
  const authState = { expired: false, calls: 0 };
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-ws-reauth-'));
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();

    server = (await import('node:http')).createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;

    const auth = {
      // Тот же `getCurrentUser`, что и в проде: читает **живой** TTL. Здесь —
      // управляемый флаг, чтобы «истечение» наступило посреди соединения.
      getCurrentUser: () => {
        authState.calls += 1;
        return authState.expired
          ? null
          : {
            id: 'local',
            username: 'local',
            roles: ['ADMIN'],
            preferredLanguage: 'ru',
            createdAt: new Date().toISOString(),
            teamRole: 'ADMIN',
            notes: '',
            interviewCompleted: false,
          };
      },
    } as unknown as LocalAuthKit;

    const queueManager = {
      isRunning: () => false,
      stop: () => {},
      createProcessor: () => {},
      stopAll: () => {},
      getRingBuffer: () => undefined,
      setContextOptimizer: () => {},
      requestStop: () => false,
    } as unknown as QueueProcessorManager;

    const orchestrator = {
      obfuscateUserMessageForHistory: async (_sid: string, message: unknown) => message,
      interrupt: () => true,
      cancel: () => {},
    } as unknown as ChatOrchestrator;

    const connection = { connected: false, client: null } as unknown as RemoteConnection;

    wss = attachEventWebSocket({
      server,
      auth,
      connection,
      eventBus,
      sessionManager,
      queueManager,
      processMessage: (async () => ({})) as never,
      orchestrator,
      subscriptions: new EventWebSocketSubscriptions(),
      reauthIntervalMs: REAUTH_MS,
    });
  });

  afterAll(async () => {
    for (const ws of sockets) ws.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    while (sockets.length > 0) sockets.pop()!.close();
    authState.expired = false;
    authState.calls = 0;
  });

  /** Дождаться условия с дедлайном (без фиксированной паузы «на удачу»). */
  async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await sleep(10);
    }
    return predicate();
  }

  /** Подключиться с cookie-сессией; клиент **не** отправляет ни одного кадра. */
  async function connect(): Promise<{ ws: WebSocket; close: { code?: number; reason?: string } }> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/events?${MESSAGE_MODEL_QUERY_PARAM}=2`,
      { headers: { Cookie: COOKIE_HEADER } },
    );
    sockets.push(ws);
    const close: { code?: number; reason?: string } = {};
    ws.on('close', (code, reason) => {
      close.code = code;
      close.reason = reason.toString();
    });
    // Закрытие по `4401` — не ошибка клиента: постоянный обработчик, чтобы
    // событие `error` не осталось без слушателя.
    ws.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return { ws, close };
  }

  it('клиент молчит, сессия истекла → канал закрывается 4401 по таймеру', async () => {
    const { ws, close } = await connect();
    // Ни одного кадра от клиента (никакого `ping`) — канал открыт.
    expect(close.code).toBeUndefined();

    // Сессия «истекла»: `getCurrentUser` теперь возвращает `null`.
    authState.expired = true;

    expect(await waitFor(() => close.code !== undefined, 1000)).toBe(true);
    expect(close.code).toBe(SESSION_EXPIRED_CLOSE_CODE);
    expect(close.reason).toBe(SESSION_EXPIRED_CLOSE_REASON);
    expect(ws.readyState).toBe(WebSocket.CLOSED);

    // Таймер снят в `cleanup()`: после закрытия `getCurrentUser` больше не зовётся
    // (иначе на каждое соединение оставался бы тикающий интервал).
    const callsAfterClose = authState.calls;
    await sleep(100);
    expect(authState.calls).toBe(callsAfterClose);
  });

  it('сессия жива → таймер не рвёт канал', async () => {
    const { ws, close } = await connect();

    // ~15 тактов таймера (20 мс) — живая сессия не должна закрываться.
    await sleep(300);
    expect(close.code).toBeUndefined();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    // Таймер действительно тикал (иначе тест был бы зелёным «по бездействию»).
    expect(authState.calls).toBeGreaterThan(2);
  });
});

/**
 * WS `/ws/events` × ACL модели (`ModelConfig.access`).
 *
 * Кадр `send_message` минует HTTP-приём промпта и сам ставит сообщение в очередь,
 * поэтому без проверки здесь ограничение обходилось бы одним кадром: сообщение
 * принято (`queued`), а отказ приходит только с хода — «202, а потом отказ».
 *
 * Контракт: отказ — кадр `{type:'error', data:{code:'MODEL_FORBIDDEN',
 * details:{provider,model}}}` **до** постановки в очередь; ack `queued` не уходит,
 * сообщения нет ни в истории, ни в очереди, ни в очереди инъекций. Принципал —
 * владелец сессии (тот же резолвер, что у HTTP и движка).
 */
describe('WS /ws/events — ACL модели на send_message', () => {
  const OWNER = 'u1';
  let tmpDir: string;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  let sessionManager: SessionManager;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-ws-model-acl-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();

    server = (await import('node:http')).createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;

    // Обычный пользователь инстанса (не ADMIN): ACL для него действует.
    const auth = {
      getCurrentUser: () => ({
        id: OWNER,
        username: OWNER,
        roles: ['USER'],
        groups: [],
        preferredLanguage: 'ru',
        createdAt: new Date().toISOString(),
        teamRole: 'MEMBER',
        notes: '',
        interviewCompleted: false,
      }),
    } as unknown as LocalAuthKit;

    const queueManager = {
      isRunning: () => false,
      stop: () => {},
      createProcessor: () => {},
      stopAll: () => {},
      getRingBuffer: () => undefined,
      setContextOptimizer: () => {},
      requestStop: () => false,
    } as unknown as QueueProcessorManager;

    const orchestrator = {
      obfuscateUserMessageForHistory: async (_sid: string, message: unknown) => message,
      interrupt: () => true,
      cancel: () => {},
    } as unknown as ChatOrchestrator;

    const connection = { connected: false, client: null } as unknown as RemoteConnection;

    wss = attachEventWebSocket({
      server,
      auth,
      connection,
      eventBus,
      sessionManager,
      queueManager,
      processMessage: (async () => ({})) as never,
      orchestrator,
      subscriptions: new EventWebSocketSubscriptions(),
      // Каталог: `p-locked/m-locked` — только для ADMIN.
      modelAccess: {
        lookup: (provider, name) => (provider === 'p-locked' && name === 'm-locked'
          ? { access: { allowRoles: ['ADMIN'] } }
          : undefined),
        ownerRoles: () => ['USER'],
        isLocalOwner: () => false,
      },
    });
  });

  afterAll(async () => {
    for (const ws of sockets) ws.close();
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    while (sockets.length > 0) sockets.pop()!.close();
  });

  async function connect(): Promise<{ ws: WebSocket; frames: WsFrame[] }> {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/ws/events?${MESSAGE_MODEL_QUERY_PARAM}=2`,
      { headers: { Authorization: 'Bearer test-key' } },
    );
    sockets.push(ws);
    const frames: WsFrame[] = [];
    ws.on('message', (raw) => {
      try {
        frames.push(JSON.parse(raw.toString()) as WsFrame);
      } catch {
        // игнорируем не-JSON кадры
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await sleep(150);
    return { ws, frames };
  }

  async function waitForFrame(
    frames: WsFrame[],
    predicate: (f: WsFrame) => boolean,
  ): Promise<WsFrame | undefined> {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      await sleep(20);
    }
    return frames.find(predicate);
  }

  async function createSession(settings: Record<string, unknown>): Promise<string> {
    const session = await sessionManager.createSession({
      title: 'S',
      userId: OWNER,
      settings: settings as never,
    });
    return session.id;
  }

  it('запрещённая пара → кадр error MODEL_FORBIDDEN с details, сообщение не в очереди', async () => {
    const sessionId = await createSession({ provider: 'p-locked', model: 'm-locked' });
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: sessionId,
      content: 'привет',
    }));

    const errorFrame = await waitForFrame(frames, (f) => f.type === 'error' && f.session_id === sessionId);
    expect(errorFrame).toBeTruthy();
    expect(errorFrame!.data?.code).toBe('MODEL_FORBIDDEN');
    expect(errorFrame!.data?.details).toEqual({ provider: 'p-locked', model: 'm-locked' });
    expect(errorFrame!.data?.error).toBeTruthy();

    // «Принято» не подтверждаем: кадр ушёл до постановки в очередь.
    expect(frames.some((f) => f.type === 'queued' && f.session_id === sessionId)).toBe(false);

    const fresh = (await sessionManager.getSession(sessionId))!;
    expect(fresh.messages).toHaveLength(0);
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.steerInbox ?? []).toHaveLength(0);
  });

  it('доступная пара → сообщение принимается (поведение не изменилось)', async () => {
    // Пары нет в каталоге → не блокируем.
    const sessionId = await createSession({ provider: 'p-open', model: 'm-open' });
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: sessionId,
      content: 'обычное сообщение',
    }));

    const queued = await waitForFrame(frames, (f) => f.type === 'queued' && f.session_id === sessionId);
    expect(queued).toBeTruthy();
    expect(frames.some((f) => f.type === 'error' && f.session_id === sessionId)).toBe(false);

    // Ack `queued` уходит **до** записи в очередь (контракт приёма: подтверждаем
    // приём, дальше сообщение материализуется) — поэтому очередь догоняем
    // ожиданием, а не фиксированной паузой «на удачу».
    const deadline = Date.now() + 2000;
    let pending = 0;
    while (Date.now() < deadline) {
      pending = (await sessionManager.getSession(sessionId))!.pendingMessages.length;
      if (pending === 1) break;
      await sleep(20);
    }
    expect(pending).toBe(1);
  });

  it('пара из кадра (model в самом send_message) тоже проверяется', async () => {
    const sessionId = await createSession({ provider: 'p-open', model: 'm-open' });
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: sessionId,
      content: 'привет',
      provider: 'p-locked',
      model: 'm-locked',
    }));

    const errorFrame = await waitForFrame(frames, (f) => f.type === 'error' && f.session_id === sessionId);
    expect(errorFrame?.data?.code).toBe('MODEL_FORBIDDEN');
    expect(errorFrame?.data?.details).toEqual({ provider: 'p-locked', model: 'm-locked' });
    const fresh = (await sessionManager.getSession(sessionId))!;
    expect(fresh.pendingMessages).toHaveLength(0);
  });
});
