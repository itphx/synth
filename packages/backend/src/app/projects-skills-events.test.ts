/**
 * Инвариант 27 (managed backend): проектный скоуп **скиллов** — мутация,
 * видимая другому клиенту, поэтому `PUT /projects/:id/skills` публикует
 * `project.updated` в канал каждой сессии проекта.
 *
 * Дефект: `onProjectChanged` в `app/mount-routes.ts` собирал каналы через
 * `sessionManager.listSessions({ projectId })` — вызов по умолчанию скрывает
 * архивные сессии, поэтому сессия, погашенная вручную (или каскадом архива
 * проекта), событие не получала: её вкладка «Скиллы» показывала старый гейт до
 * перезагрузки страницы.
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

describe('backend: проектный скоуп скиллов — событие архивной сессии проекта', () => {
  let dataDir: string;
  let backend: BackendAppHandle;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-skills-events-'));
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

  it('архивная сессия проекта получает project.updated от PUT /projects/:id/skills', async () => {
    const createdProject = await req('/api/v2/projects', { method: 'POST', body: { name: 'Скиллы' } });
    expect(createdProject.status).toBe(201);
    const projectId = ((await createdProject.json()) as { id: string }).id;

    const createdSession = await req('/api/v2/sessions', {
      method: 'POST',
      body: { title: 'архивная', project_id: projectId },
    });
    expect(createdSession.status).toBe(201);
    const sessionId = ((await createdSession.json()) as { id: string }).id;
    // Ручной архив: сессия скрыта из списков по умолчанию — именно этот случай
    // терял событие (канал собирался через `listSessions` без `includeArchived`).
    const archived = await req(`/api/v2/sessions/${sessionId}/archive`, { method: 'POST', body: { force: true } });
    expect(archived.status).toBe(200);

    const received: BusEvent[] = [];
    backend.eventBus.subscribe(projectEventChannel(projectId), (event) => { received.push(event); });

    const put = await req(`/api/v2/projects/${projectId}/skills`, { method: 'PUT', body: { enabled: [] } });
    expect(put.status).toBe(200);

    expect(received).toContainEqual(expect.objectContaining({
      type: 'project.updated',
      data: { project_id: projectId, kind: 'updated' },
    }));
  });
});
