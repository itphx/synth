/**
 * Инвариант 27 на HTTP-мутации workspace (standalone): `fs.changed` обязан
 * доходить до канала **каждой** сессии проекта, включая уже архивные.
 *
 * Дефект (тот же класс, что у `project.updated`): публикатор
 * `createFsRoutes.onFsChanged` в `mount-routes.ts` собирал каналы через
 * `sessionManager.listSessions({ projectId })` — фильтр **по умолчанию** скрывает
 * архивные сессии. Файлы проекта читаются и у архивного проекта (инвариант 37),
 * поэтому панель Files (и открытые редакторы) архивной сессии показывали старое
 * дерево до перезагрузки страницы: событие уходило только активным сессиям.
 *
 * Стенд — реальное standalone-приложение (`createStandaloneApp`) с настоящими
 * `SessionManager`/`EventBus`: проверяется проводка `mount-routes.ts`, а не
 * отдельная фабрика.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BusEvent } from '@itphx/synth-shared';
import { createStandaloneApp } from './app.js';
import { closeTestServer } from '../test-helpers/close-server.js';

const API_KEY = ['fs-changed-archived-events', 'key'].join('-');
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };

type StandaloneHandle = Awaited<ReturnType<typeof createStandaloneApp>>;

/** Событие шины вместе с каналом, в который оно ушло. */
interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

describe('standalone: fs.changed доходит до архивных сессий проекта', () => {
  let dir: string;
  let handle: StandaloneHandle;
  let received: ChannelEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-fs-changed-events-'));
    handle = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: API_KEY });
    received = [];
  });

  afterEach(async () => {
    handle.stopScheduler?.();
    handle.stopEphemeralSweeper?.();
    handle.stopEventJournalPruner?.();
    await closeTestServer(handle.server);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function req(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    return await handle.app.request(path, {
      method: init.method ?? 'GET',
      headers: init.body === undefined ? { ...AUTH } : JSON_HEADERS,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  async function makeProject(name: string): Promise<string> {
    const res = await req('/api/v2/projects', { method: 'POST', body: { name } });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function makeSession(projectId: string, title: string): Promise<string> {
    const res = await req('/api/v2/sessions', { method: 'POST', body: { title, project_id: projectId } });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  /** Архив сессии вручную (проект при этом активен). */
  async function archiveSessionManually(sessionId: string): Promise<void> {
    const res = await req(`/api/v2/sessions/${sessionId}/archive`, { method: 'POST', body: { force: true } });
    expect(res.status).toBe(200);
  }

  /** Подписка на каналы сессий — так же, как это делают хабы WS/SSE. */
  function subscribe(sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      handle.eventBus.subscribe(sessionId, (event) => {
        received.push({ channel: sessionId, event });
      });
    }
  }

  function channelsWithFsChanged(projectId: string): string[] {
    return received
      .filter((e) => e.event.type === 'fs.changed' && e.event.data.project_id === projectId)
      .map((e) => e.channel)
      .sort();
  }

  it('HTTP-запись файла: событие получают и активная, и архивная сессия проекта', async () => {
    const projectId = await makeProject('Файлы');
    const active = await makeSession(projectId, 'активная');
    const archived = await makeSession(projectId, 'архивная');
    await archiveSessionManually(archived);
    subscribe([active, archived]);

    const res = await req('/api/v2/fs/write', {
      method: 'POST',
      body: { project_id: projectId, path: 'notes.txt', content: 'привет' },
    });
    expect(res.status).toBe(200);

    expect(channelsWithFsChanged(projectId)).toEqual([active, archived].sort());
    // Payload не менялся: путь/операция/источник — как у мутирующих тулов.
    const toArchived = received.find(
      (e) => e.channel === archived && e.event.type === 'fs.changed',
    );
    expect(toArchived?.event.data).toEqual({
      session_id: archived,
      project_id: projectId,
      scope: 'file',
      paths: ['notes.txt'],
      op: 'write',
      source: 'http',
    });
  });

  it('чужая сессия (другой проект) событие не получает', async () => {
    const mine = await makeProject('Свой');
    const foreignProject = await makeProject('Чужой');
    const own = await makeSession(mine, 'моя');
    const foreign = await makeSession(foreignProject, 'чужая');
    subscribe([own, foreign]);

    const res = await req('/api/v2/fs/write', {
      method: 'POST',
      body: { project_id: mine, path: 'a.txt', content: 'x' },
    });
    expect(res.status).toBe(200);

    expect(channelsWithFsChanged(mine)).toEqual([own]);
    expect(received.filter((e) => e.channel === foreign)).toHaveLength(0);
  });
});
