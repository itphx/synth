/**
 * Инвариант 27 (managed backend): HTTP-мутация workspace проекта — `fs.changed`
 * в канал **каждой** сессии проекта, включая архивные.
 *
 * Дефект: `createFsRoutes.onFsChanged` в `app/mount-routes.ts` собирал каналы
 * через `sessionManager.listSessions({ projectId })`, а этот вызов по умолчанию
 * скрывает архивные сессии. Файлы проекта читаются и у архивного проекта
 * (инвариант 37), поэтому панель Files архивной сессии (сессия, погашенная
 * вручную или каскадом архива проекта) показывала старое дерево до перезагрузки
 * страницы: событие уходило только активным сессиям.
 *
 * Стенд — реально смонтированное приложение (`createBackendApp`) и его шина.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectEventChannel } from '@itphx/synth-shared';
import type { BusEvent } from '@itphx/synth-shared';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

const ADMIN = 'admin-key-123';
const HEADERS = { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' };

const stopHandle = (b: BackendAppHandle): void => {
  b.stopScheduler();
  b.stopEphemeralSweeper();
  b.stopEventJournalPruner();
  b.stopWebhookService();
  b.stopWebhookDeliveryPruner();
  b.stopMetrics();
};

describe('backend: fs.changed — событие архивной сессии проекта', () => {
  let dataDir: string;
  let backend: BackendAppHandle;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-fs-changed-events-'));
    backend = await createBackendApp({
      dataDir,
      authDebug: true,
      env: { SYNTH_METRICS_ENABLED: 'false' },
    });
  });

  afterAll(async () => {
    stopHandle(backend);
    await rmDataDir(dataDir);
  });

  const req = (path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> =>
    Promise.resolve(backend.app.request(path, {
      method: init.method ?? 'GET',
      headers: HEADERS,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }));

  it('HTTP-запись файла: событие получают и активная, и архивная сессия проекта', async () => {
    const createdProject = await req('/api/v2/projects', { method: 'POST', body: { name: 'Файлы' } });
    expect(createdProject.status).toBe(201);
    const projectId = ((await createdProject.json()) as { id: string }).id;

    const makeSession = async (title: string): Promise<string> => {
      const res = await req('/api/v2/sessions', { method: 'POST', body: { title, project_id: projectId } });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    await makeSession('активная');
    const archived = await makeSession('архивная');
    const archiveRes = await req(`/api/v2/sessions/${archived}/archive`, {
      method: 'POST',
      body: { force: true },
    });
    expect(archiveRes.status).toBe(200);

    /** Канал проекта, получивший `fs.changed`. */
    const received: Array<{ channel: string; event: BusEvent }> = [];
    backend.eventBus.subscribe(projectEventChannel(projectId), (event) => {
      received.push({ channel: projectEventChannel(projectId), event });
    });

    const writeRes = await req('/api/v2/fs/write', {
      method: 'POST',
      body: { project_id: projectId, path: 'notes.txt', content: 'привет' },
    });
    expect(writeRes.status).toBe(200);

    const channels = received
      .filter((e) => e.event.type === 'fs.changed' && e.event.data.project_id === projectId)
      .map((e) => e.channel)
      .sort();
    expect(channels).toEqual([projectEventChannel(projectId)]);
  });
});
