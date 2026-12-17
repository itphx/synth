/**
 * ADR-162: standalone `/ws/events` — клиент подписан на каналы видимых
 * проектов (`project:<id>`), получает проектное событие один раз, догон
 * `since` покрывает проектный канал, а проект/сессия, созданные ПОСЛЕ
 * подключения, до-подписывают клиента на канал проекта.
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { projectEventChannel } from '@itphx/synth-shared';
import { createStandaloneApp } from './app.js';
import { closeTestServer } from '../test-helpers/close-server.js';

const API_KEY = ['ws-project', 'channel', 'key'].join('-');
type WsMessage = Record<string, unknown>;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
type StandaloneApp = Awaited<ReturnType<typeof createStandaloneApp>>;

async function startApp(): Promise<{ app: StandaloneApp; port: number; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'synth-ws-project-channel-'));
  const app = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: API_KEY });
  await new Promise<void>((resolve) => app.server.listen(0, resolve));
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const close = async (): Promise<void> => {
    app.stopScheduler?.();
    app.stopEphemeralSweeper?.();
    app.stopEventJournalPruner?.();
    await closeTestServer(app.server);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  return { app, port, close };
}

function connect(port: number, since?: number): { ws: WebSocket; received: WsMessage[]; ready: Promise<void> } {
  const qs = `messageModel=2${since !== undefined ? `&since=${since}` : ''}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?${qs}`, {
    headers: { Authorization: `Bearer ${API_KEY}` },
  });
  const received: WsMessage[] = [];
  ws.on('message', (raw: Buffer) => {
    try { received.push(JSON.parse(raw.toString()) as WsMessage); } catch { /* ignore */ }
  });
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  return { ws, received, ready };
}

async function req(
  app: StandaloneApp,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  return await app.app.request(path, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function waitForMessage(
  received: WsMessage[],
  pred: (m: WsMessage) => boolean,
  timeoutMs = 3000,
): Promise<WsMessage> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = received.find(pred);
    if (found) return found;
    await sleep(20);
  }
  throw new Error('WS-сообщение не получено за отведённое время');
}

describe('standalone WS /ws/events — канал проекта (ADR-162)', () => {
  it('проектное событие приходит один раз на клиента, без копий по сессиям', async () => {
    const { app, port, close } = await startApp();
    const client = connect(port);
    try {
      await client.ready;
      await waitForMessage(client.received, (m) => m.type === 'connected');

      const created = await req(app, '/api/v2/projects', { method: 'POST', body: { name: 'P' } });
      expect(created.status).toBe(201);
      const projectId = ((await created.json()) as { id: string }).id;
      // Несколько сессий проекта: раньше каждая получала копию события.
      for (const title of ['s1', 's2']) {
        const s = await req(app, '/api/v2/sessions', {
          method: 'POST',
          body: { title, project_id: projectId },
        });
        expect(s.status).toBe(201);
      }

      const updated = await req(app, `/api/v2/projects/${projectId}`, {
        method: 'PUT',
        body: { description: 'new' },
      });
      expect(updated.status).toBe(200);

      const channel = projectEventChannel(projectId);
      const frames = await waitForMessage(
        client.received,
        (m) => m.type === 'project.updated' && m.sessionId === channel,
      );
      expect(frames.data).toMatchObject({ project_id: projectId, kind: 'updated' });
      // Ровно один кадр по каналу проекта (не по числу сессий).
      expect(client.received.filter(
        (m) => m.type === 'project.updated' && m.sessionId === channel,
      )).toHaveLength(1);
    } finally {
      client.ws.terminate();
      await close();
    }
  });

  it('проект, созданный ПОСЛЕ подключения: клиент до-подписан на его канал', async () => {
    const { app, port, close } = await startApp();
    const client = connect(port);
    try {
      await client.ready;
      await waitForMessage(client.received, (m) => m.type === 'connected');

      const created = await req(app, '/api/v2/projects', { method: 'POST', body: { name: 'Later' } });
      expect(created.status).toBe(201);
      const projectId = ((await created.json()) as { id: string }).id;

      const updated = await req(app, `/api/v2/projects/${projectId}`, {
        method: 'PUT',
        body: { name: 'Later 2' },
      });
      expect(updated.status).toBe(200);

      const frame = await waitForMessage(
        client.received,
        (m) => m.type === 'project.updated' && m.sessionId === projectEventChannel(projectId),
      );
      expect(frame.data).toMatchObject({ project_id: projectId, kind: 'updated' });
    } finally {
      client.ws.terminate();
      await close();
    }
  });

  it('догон since покрывает канал проекта (событие из журнала)', async () => {
    const { app, port, close } = await startApp();
    let active: { ws: WebSocket } | undefined;
    try {
      const created = await req(app, '/api/v2/projects', { method: 'POST', body: { name: 'Replay' } });
      const projectId = ((await created.json()) as { id: string }).id;
      const channel = projectEventChannel(projectId);

      app.eventBus.publish(channel, 'project.updated', { project_id: projectId, kind: 'log' });
      const firstSeq = app.eventBus.latestEventSeq(channel);
      app.eventBus.publish(channel, 'project.updated', { project_id: projectId, kind: 'invariants' });

      const client = connect(port, firstSeq);
      active = client;
      await client.ready;
      await waitForMessage(client.received, (m) => m.type === 'connected');

      const replay = await waitForMessage(
        client.received,
        (m) => m.type === 'project.updated' && m.sessionId === channel,
      );
      expect((replay.data as { kind?: string }).kind).toBe('invariants');
      // Событие с номером ≤ since не повторяется.
      expect(client.received.filter(
        (m) => m.type === 'project.updated' && m.sessionId === channel,
      )).toHaveLength(1);
    } finally {
      active?.ws.terminate();
      await close();
    }
  });
});
