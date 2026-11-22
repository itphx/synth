/**
 * `createBackendListen` (`src/app/listen.ts`) — HTTP-адаптер приложения и
 * WebSocket-апгрейд `/ws/events`. Проверяем:
 *  - HTTP-сервер раздаёт Hono-приложение (`GET /health` → 200);
 *  - апгрейд `/ws/events` без креды отклоняется (сокет не становится WS);
 *  - апгрейд на неизвестный путь отклоняется (только `/ws/events` — единственный канал);
 *  - с валидной debug-кредой клиент получает кадр `connected`.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createBackendApp } from '../app.js';
import { closeTestServer } from '../test-helpers/close-server.js';
import type { BackendAppHandle } from '../app.js';

const USER = 'user-key-456';

describe('createBackendListen: HTTP + WebSocket /ws/events', () => {
  let dataDir: string;
  let backend: BackendAppHandle;
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-listen-'));
    backend = await createBackendApp({ dataDir, authDebug: true });
    const started = await backend.listen(0, '127.0.0.1');
    server = started.server;
    wss = started.wss;
    port = started.port;
  });

  afterAll(async () => {
    backend.stopScheduler();
    backend.stopEphemeralSweeper();
    backend.stopEventJournalPruner();
    backend.stopWebhookService();
    backend.stopWebhookDeliveryPruner();
    for (const ws of sockets) ws.close();
    wss.close();
    await closeTestServer(server);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  /** Попытка WS-апгрейда: `opened` — стал ли сокет WebSocket; `status` — код отказа. */
  function openWs(path: string, token?: string): Promise<{ opened: boolean; status?: number }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}${path}`,
        token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
      );
      sockets.push(ws);
      let done = false;
      const finish = (v: { opened: boolean; status?: number }): void => {
        if (done) return;
        done = true;
        resolve(v);
      };
      ws.once('open', () => finish({ opened: true }));
      ws.once('unexpected-response', (_req, res) => finish({ opened: false, status: res.statusCode }));
      ws.once('error', () => finish({ opened: false }));
    });
  }

  it('HTTP-сервер раздаёт Hono-приложение (порт 0 → эфемерный)', async () => {
    expect(port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('healthy');
  });

  it('/ws/events без креды — апгрейд отклоняется', async () => {
    const res = await openWs('/ws/events');
    expect(res.opened).toBe(false);
    if (res.status !== undefined) expect(res.status).toBe(401);
  });

  it('неизвестный путь апгрейда — отклоняется (единственный WS-канал)', async () => {
    const res = await openWs('/ws/other', USER);
    expect(res.opened).toBe(false);
    if (res.status !== undefined) expect(res.status).toBe(404);
  });

  it('/ws/events с валидной кредой — апгрейд принят, приходит кадр connected', async () => {
    // ADR-118 §8: клиент обязан заявить модель сообщений (`messageModel=2`) —
    // иначе соединение закрывается (fail-closed).
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?messageModel=2`, {
      headers: { Authorization: `Bearer ${USER}` },
    });
    sockets.push(ws);

    const connected = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (v: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      ws.on('message', (raw) => {
        try {
          if ((JSON.parse(raw.toString()) as { type?: string }).type === 'connected') done(true);
        } catch {
          // ignore
        }
      });
      ws.once('error', () => done(false));
      setTimeout(() => done(false), 2000);
    });

    expect(connected).toBe(true);
    ws.close();
  });

  /**
   * Решение владельца: пользовательский ввод в дочернюю сессию саб-агента
   * запрещён (UI + ядро). Этот WS-путь минует HTTP-роут промпта, поэтому
   * проверка обязана быть и здесь — иначе запрет обходится managed-транспортом.
   */
  it('send_message в дочернюю сессию саб-агента — кадр error, сообщение не принято', async () => {
    // Владелец — пользователь debug-режима (`USER` = 'developer'): иначе
    // сессия WS-клиенту невидима (видимость — владелец/участник проекта).
    const parent = await backend.sessionManager.createSession({ title: 'Родитель', userId: 'developer' });
    const child = await backend.sessionManager.createSession({
      title: 'Ребёнок',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      userId: 'developer',
    });

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?messageModel=2`, {
      headers: { Authorization: `Bearer ${USER}` },
    });
    sockets.push(ws);

    const frames: Array<{ type?: string; session_id?: string; data?: { code?: string } }> = [];
    ws.on('message', (raw) => {
      try {
        frames.push(JSON.parse(raw.toString()) as typeof frames[number]);
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve) => {
      const done = (): void => {
        if (frames.some((f) => f.type === 'connected')) resolve();
      };
      ws.on('message', done);
      ws.once('error', () => resolve());
      setTimeout(() => resolve(), 2000);
    });

    ws.send(JSON.stringify({
      type: 'send_message',
      session_id: child.id,
      content: 'привет из UI',
    }));

    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === 'error' && f.session_id === child.id)).toBe(true);
    }, { timeout: 5000 });

    // Код отказа — тот же, что у HTTP-роута.
    const errorFrame = frames.find((f) => f.type === 'error' && f.session_id === child.id)!;
    expect(errorFrame.data?.code).toBe('SUBAGENT_INPUT_BLOCKED');
    // Ack `queued` не отправлялся — сообщение не принято.
    expect(frames.some((f) => f.type === 'queued' && f.session_id === child.id)).toBe(false);

    // Сообщение не попало ни в историю, ни в очередь ребёнка.
    const fresh = await backend.sessionManager.getSession(child.id);
    expect(fresh!.messages).toHaveLength(0);
    expect(fresh!.pendingMessages).toHaveLength(0);

    ws.close();
  });
});
