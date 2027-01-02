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
import { projectEventChannel } from '@itphx/synth-shared';
import type { BusEvent, FsSearchResponse } from '@itphx/synth-shared';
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

  /** ADR-162: `fs.changed` идёт в канал проекта. */
  function subscribeProject(projectId: string): void {
    const channel = projectEventChannel(projectId);
    handle.eventBus.subscribe(channel, (event) => {
      received.push({ channel, event });
    });
  }

  function channelsWithFsChanged(projectId: string): string[] {
    return received
      .filter((e) => e.event.type === 'fs.changed' && e.event.data.project_id === projectId)
      .map((e) => e.channel)
      .sort();
  }

  it('HTTP-запись файла: событие получают и активная, и архивная сессия проекта', async () => {
    const projectId = await makeProject('Файлы');
    await makeSession(projectId, 'активная');
    const archived = await makeSession(projectId, 'архивная');
    await archiveSessionManually(archived);
    subscribeProject(projectId);

    const res = await req('/api/v2/fs/write', {
      method: 'POST',
      body: { project_id: projectId, path: 'notes.txt', content: 'привет' },
    });
    expect(res.status).toBe(200);

    expect(channelsWithFsChanged(projectId)).toEqual([projectEventChannel(projectId)]);
    // Payload не менялся: путь/операция/источник — как у мутирующих тулов.
    const event = received.find((e) => e.event.type === 'fs.changed');
    expect(event?.event.data).toEqual({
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
    await makeSession(mine, 'моя');
    await makeSession(foreignProject, 'чужая');
    subscribeProject(mine);
    subscribeProject(foreignProject);

    const res = await req('/api/v2/fs/write', {
      method: 'POST',
      body: { project_id: mine, path: 'a.txt', content: 'x' },
    });
    expect(res.status).toBe(200);

    expect(channelsWithFsChanged(mine)).toEqual([projectEventChannel(mine)]);
    expect(received.filter((e) => e.channel === projectEventChannel(foreignProject))).toHaveLength(0);
  });

  it('сессия без проекта: fs.changed идёт в канал сессии (payload.session_id, project_id:null) и инвалидирует индекс поиска', async () => {
    const created = await req('/api/v2/sessions', {
      method: 'POST',
      body: { title: 'без проекта' },
    });
    expect(created.status).toBe(201);
    const sessionId = ((await created.json()) as { id: string }).id;
    handle.eventBus.subscribe(sessionId, (event) => {
      received.push({ channel: sessionId, event });
    });

    // Прогреваем TTL-кэш поиска (база — fallback-каталог сессии, projectId=null).
    const first = await req(`/api/v2/fs/search?session_id=${sessionId}&q=`);
    expect(first.status).toBe(200);
    const firstPaths = ((await first.json()) as FsSearchResponse).entries.map((e) => e.path);
    expect(firstPaths).not.toContain('noproj.txt');

    const write = await req(`/api/v2/fs/write?session_id=${sessionId}`, {
      method: 'POST',
      body: { path: 'noproj.txt', content: 'standalone' },
    });
    expect(write.status).toBe(200);

    // UI-контракт совпадает с движком: канал сессии, payload.session_id, project_id:null.
    const fsEvent = received.find((e) => e.event.type === 'fs.changed');
    expect(fsEvent).toBeDefined();
    expect(fsEvent?.channel).toBe(sessionId);
    expect(fsEvent?.event.data).toEqual({
      project_id: null,
      session_id: sessionId,
      scope: 'file',
      paths: ['noproj.txt'],
      op: 'write',
      source: 'http',
    });

    // Событие с project_id:null сбрасывает записи индекса с projectId=null.
    const fresh = await req(`/api/v2/fs/search?session_id=${sessionId}&q=`);
    expect(
      ((await fresh.json()) as FsSearchResponse).entries.map((e) => e.path),
    ).toContain('noproj.txt');
  });
});
