/**
 * ADR-157: WS-кадр `send_message` при исчерпанном hard-бюджете.
 *
 * WS минует HTTP-приём промпта и сам ставит сообщение в очередь — без проверки
 * лимит обходился бы одним кадром. Контракт:
 *   • кадр `error` с `data.code === 'BUDGET_EXHAUSTED'` и плоскими `details`;
 *   • ack `queued` не уходит, сообщение не принято (ни очереди, ни истории, ни
 *     инъекций) — кадр обрабатывается **до** постановки;
 *   • без отказа поведение прежнее: `queued` уходит, сообщение в очереди.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { Message } from '@itphx/synth-shared';
import { MESSAGE_MODEL_QUERY_PARAM } from '@itphx/synth-shared';
import { attachEventWebSocket, EventWebSocketSubscriptions } from './ws-events.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { LocalAuthKit } from '../../auth/local.js';
import type { RemoteConnection } from '../../remote/connection.js';
import { BudgetExhaustedError } from '../../budgets/types.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface WsFrame {
  type?: string;
  session_id?: string;
  data?: { error?: string; code?: string; details?: Record<string, unknown> };
  [key: string]: unknown;
}

function exhaustion(): BudgetExhaustedError {
  return new BudgetExhaustedError({
    scope: 'project',
    period: 'month',
    limit: 100,
    used: 250,
    currency: 'RUB',
  });
}

describe('WS /ws/events — send_message при исчерпанном hard-бюджете', () => {
  let tmpDir: string;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  let sessionManager: SessionManager;
  const sockets: WebSocket[] = [];
  /** Поведение шва бюджета в текущем сценарии. */
  const admission = { reject: true, calls: [] as string[] };

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-ws-budget-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();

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

    wss = attachEventWebSocket({
      server,
      auth,
      connection: { connected: false, client: null } as unknown as RemoteConnection,
      eventBus,
      sessionManager,
      queueManager,
      processMessage: (async () => ({})) as never,
      orchestrator,
      subscriptions: new EventWebSocketSubscriptions(),
      budgetAdmission: async (sessionId: string, _message?: Message) => {
        admission.calls.push(sessionId);
        return admission.reject ? exhaustion() : null;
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
    admission.reject = true;
    admission.calls = [];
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
        // не-JSON кадры игнорируем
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
    predicate: (frame: WsFrame) => boolean,
    timeoutMs = 2000,
  ): Promise<WsFrame | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = frames.find(predicate);
      if (found) return found;
      await sleep(20);
    }
    return undefined;
  }

  it('hard-бюджет → кадр error с кодом и details; сообщение не принято', async () => {
    const session = await sessionManager.createSession({ title: 'WS', userId: 'local' });
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: session.id,
      content: 'сообщение при исчерпанном бюджете',
    }));

    const errorFrame = await waitForFrame(frames, (f) => f.type === 'error' && f.session_id === session.id);
    expect(errorFrame).toBeTruthy();
    expect(errorFrame!.data?.code).toBe('BUDGET_EXHAUSTED');
    expect(errorFrame!.data?.error).toBeTruthy();
    expect(errorFrame!.data?.details).toEqual({
      scope: 'project',
      period: 'month',
      limit: 100,
      used: 250,
      currency: 'RUB',
    });

    // Ack принятия не уходит — сообщения не существует.
    expect(frames.some((f) => f.type === 'queued' && f.session_id === session.id)).toBe(false);

    // Ни очереди, ни истории, ни инъекций.
    const fresh = (await sessionManager.getSession(session.id))!;
    expect(fresh.pendingMessages).toHaveLength(0);
    expect(fresh.messages).toHaveLength(0);
    expect(fresh.steerInbox ?? []).toHaveLength(0);
    expect(admission.calls).toEqual([session.id]);
  });

  it('бюджет не исчерпан → сообщение принимается (поведение не изменилось)', async () => {
    admission.reject = false;
    const session = await sessionManager.createSession({ title: 'WS', userId: 'local' });
    const { ws, frames } = await connect();

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: session.id,
      content: 'обычное сообщение',
    }));

    const queued = await waitForFrame(frames, (f) => f.type === 'queued' && f.session_id === session.id);
    expect(queued).toBeTruthy();
    expect(frames.some((f) => f.type === 'error' && f.session_id === session.id)).toBe(false);
    expect((await sessionManager.getSession(session.id))!.pendingMessages).toHaveLength(1);
  });
});
