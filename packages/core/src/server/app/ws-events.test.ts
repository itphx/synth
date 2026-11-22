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
