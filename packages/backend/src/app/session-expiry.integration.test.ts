// B1: долгоживущие каналы managed-backend (`/ws/events`, `GET /api/v2/events`)
// переаутентифицируются на такте и закрываются, когда истёк срок cookie-сессии
// (`user_session`, TTL — `auth.sessionMaxAgeMinutes`).
//
// WS закрывается кодом `4401` (UI по нему разлогинивает, B2), SSE — корректным
// завершением стрима. Bearer-доступ (service-key/API-key) срока жизни не имеет
// и закрытию по TTL не подлежит — это тоже проверяется (негативный контроль).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import type { ScopeGuardFactory } from '@itphx/synth-core';
import { SESSION_EXPIRED_CLOSE_CODE } from '@itphx/synth-core';
import type { User } from '@itphx/synth-shared';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { createAuthMiddleware } from '../auth/middleware.js';
import { registerEventsSse } from './sse-events.js';
import type { EventHub } from '../events/hub.js';
import { closeTestServer } from '../test-helpers/close-server.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const BASE_MS = Date.UTC(2026, 10, 29, 12, 0, 0);
/** TTL по умолчанию (`auth.sessionMaxAgeMinutes` = 1440 минут = 24 ч). */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Полный `User` для `createSession` (тип требует обязательных полей). */
const SESSION_USER: User = {
  id: 'b1-user',
  username: 'b1-user',
  roles: ['USER'],
  preferredLanguage: 'ru',
  createdAt: new Date().toISOString(),
  teamRole: 'USER',
  notes: '',
  interviewCompleted: false,
};

interface WsFrame {
  type?: string;
  [key: string]: unknown;
}

/** Клиент `/ws/events` с cookie-сессией: копит кадры и умеет ждать закрытия. */
function connectWs(port: number, headers: Record<string, string>) {
  const frames: WsFrame[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?messageModel=2`, { headers });
  ws.on('message', (raw) => {
    try {
      frames.push(JSON.parse(raw.toString()) as WsFrame);
    } catch {
      // ignore
    }
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  return { ws, frames, opened, closed };
}

/** Дождаться кадра по предикату (или таймаут). */
async function waitForFrame(
  frames: WsFrame[],
  pred: (frame: WsFrame) => boolean,
  timeoutMs = 2000,
): Promise<WsFrame | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = frames.find(pred);
    if (found) return found;
    await sleep(20);
  }
  return undefined;
}

describe('B1: WS /ws/events (backend) — истёкшая cookie-сессия закрывает канал', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  const sockets: WebSocket[] = [];
  /** Управляемые часы: их читает auth-middleware (срок сессии). */
  const clock = { nowMs: BASE_MS };

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-ws-expiry-'));
    backend = await createBackendApp({ dataDir, authDebug: true, now: () => clock.nowMs });
    const started = await backend.listen(0);
    server = started.server;
    wss = started.wss;
    port = started.port;
  });

  afterAll(async () => {
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    for (const ws of sockets) ws.close();
    wss.close();
    await closeTestServer(server);
    await rmDataDir(dataDir);
  });

  /** Создать серверную cookie-сессию (как это делает логин). */
  const createCookieSession = (): string => backend.auth.createSession(SESSION_USER);

  it('негативный контроль: живая сессия после `ping` остаётся открытой (кадр обработан)', async () => {
    clock.nowMs = BASE_MS;
    const sessionId = createCookieSession();
    const { ws, frames, opened, closed } = connectWs(port, { Cookie: `user_session=${sessionId}` });
    sockets.push(ws);
    await opened;

    expect(await waitForFrame(frames, (m) => m.type === 'connected')).toBeTruthy();
    ws.send(JSON.stringify({ type: 'ping' }));
    // Кадр обработан (pong), канал не закрыт.
    expect(await waitForFrame(frames, (m) => m.type === 'pong')).toBeTruthy();
    const early = await Promise.race([closed, sleep(150).then(() => null)]);
    expect(early).toBeNull();
    ws.close();
  });

  it('истёкшая сессия: `ping` → закрытие кодом 4401 (session expired)', async () => {
    clock.nowMs = BASE_MS;
    const sessionId = createCookieSession();
    const { ws, frames, opened, closed } = connectWs(port, { Cookie: `user_session=${sessionId}` });
    sockets.push(ws);
    await opened;
    expect(await waitForFrame(frames, (m) => m.type === 'connected')).toBeTruthy();

    // Уводим часы за TTL: сессия истекла между тактами клиента.
    clock.nowMs = BASE_MS + DEFAULT_TTL_MS + 60_000;
    ws.send(JSON.stringify({ type: 'ping' }));

    const { code, reason } = await closed;
    expect(code).toBe(SESSION_EXPIRED_CLOSE_CODE);
    expect(code).toBe(4401);
    expect(reason).toBe('session expired');
    // Истёкший канал не отвечает pong: кадр не обрабатывался.
    expect(frames.some((m) => m.type === 'pong')).toBe(false);
  });

  it('Bearer-доступ (API-key) срока не имеет — канал не закрывается по TTL', async () => {
    clock.nowMs = BASE_MS;
    // В debug-режиме ключ admin-key-123 — валидные тестовые креды.
    const { ws, frames, opened, closed } = connectWs(port, { Authorization: 'Bearer admin-key-123' });
    sockets.push(ws);
    await opened;
    expect(await waitForFrame(frames, (m) => m.type === 'connected')).toBeTruthy();

    clock.nowMs = BASE_MS + DEFAULT_TTL_MS * 2;
    ws.send(JSON.stringify({ type: 'ping' }));
    expect(await waitForFrame(frames, (m) => m.type === 'pong')).toBeTruthy();
    const early = await Promise.race([closed, sleep(150).then(() => null)]);
    expect(early).toBeNull();
    ws.close();
  });
});

describe('B1: SSE /api/v2/events (backend) — истёкшая сессия завершает стрим', () => {
  /** Минимальный хаб: регистрация клиента нам не нужна (проверяем срок сессии). */
  const stubHub = {
    registerClient: async (): Promise<void> => {},
    unregisterClient: (): void => {},
    replayForClient: (): unknown[] => [],
  } as unknown as EventHub;

  const passthroughGuard: ScopeGuardFactory = () => async (_c, next) => {
    await next();
  };

  /** Читать поток до его завершения; `false` — стрим жив на момент таймаута. */
  async function readUntilClosed(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        new Promise<{ done: boolean }>((resolve) =>
          setTimeout(() => resolve({ done: false }), Math.max(1, deadline - Date.now()))),
      ]);
      if (result.done) return true;
    }
    return false;
  }

  function makeApp(clock: { nowMs: number }) {
    const auth = createAuthMiddleware({
      debugMode: false,
      sessionMaxAgeMinutes: 60,
      apiKey: 'b1-sse-key',
      now: () => clock.nowMs,
    });
    const app = new Hono();
    // Такт переаутентификации малый — тест не ждёт 30 с реального времени.
    registerEventsSse(app, { auth, eventHub: stubHub, scopeGuard: passthroughGuard, keepaliveMs: 20 });
    return { app, auth };
  }

  it('срок сессии истёк → стрим завершается (контроллер закрыт)', async () => {
    const clock = { nowMs: BASE_MS };
    const { app, auth } = makeApp(clock);
    const sessionId = auth.createSession(SESSION_USER);
    const abort = new AbortController();

    const res = await app.request('/api/v2/events?messageModel=2', {
      headers: { Cookie: `user_session=${sessionId}` },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    try {
      // Стрим живой: keepalive-такт приходит (поток не закрыт).
      const alive = await Promise.race([
        reader.read(),
        sleep(200).then(() => ({ done: true, value: undefined })),
      ]);
      expect(alive.done).toBe(false);

      // Сессия истекла (TTL 60 минут) — на следующем такте стрим закрывается.
      clock.nowMs = BASE_MS + 61 * 60_000;
      expect(await readUntilClosed(reader, 2000)).toBe(true);
    } finally {
      abort.abort();
      void reader.cancel().catch(() => {});
    }
  });

  it('Bearer-доступ (API-key) не закрывается по TTL cookie', async () => {
    const clock = { nowMs: BASE_MS };
    const { app } = makeApp(clock);
    const abort = new AbortController();

    const res = await app.request('/api/v2/events?messageModel=2', {
      headers: { Authorization: 'Bearer b1-sse-key' },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    try {
      // Далеко за любым TTL — стрим всё равно жив (нет cookie-сессии).
      clock.nowMs = BASE_MS + DEFAULT_TTL_MS * 5;
      const alive = await Promise.race([
        reader.read(),
        sleep(200).then(() => ({ done: true, value: undefined })),
      ]);
      expect(alive.done).toBe(false);
    } finally {
      abort.abort();
      void reader.cancel().catch(() => {});
    }
  });
});
