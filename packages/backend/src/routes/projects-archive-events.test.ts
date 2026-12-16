/**
 * Инвариант 27 (managed backend): `project.updated`/`project.deleted` обязаны
 * доходить до канала **каждой** сессии проекта, включая уже архивные.
 *
 * Дефект: `onProjectChanged` фабрики проектов собирал каналы через
 * `sessionManager.listSessions({ projectId })`, а этот вызов по умолчанию
 * **скрывает архивные** сессии. При `POST /projects/:id/archive` каскад
 * (`sessions/project-archive.ts`) гасит сессии раньше публикации → список пуст
 * и событие не уходило ни в один канал: строка проекта в UI уезжала в «Архив»
 * (это делает ответ обработчика), а строки его сессий оставались «живыми» до F5.
 * Тот же корень у `unarchive`/`deleted` для сессии, заархивированной вручную.
 *
 * Стенд — реальные `SessionManager`/`EventBus`/`ProjectStore` во временном
 * каталоге (не фейки): проверяется поведение живой связки «каскад → публикация».
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus, FileStore, ProjectStore, SessionManager } from '@itphx/synth-core';
import { projectEventChannel } from '@itphx/synth-shared';
import type { BusEvent, User } from '@itphx/synth-shared';
import { createProjectRoutes } from './projects.js';
import type { AuthKit } from '../auth/middleware.js';

const OWNER: User = {
  id: 'owner',
  username: 'owner',
  roles: ['USER'],
  preferredLanguage: 'ru',
  createdAt: '',
  teamRole: 'USER',
  notes: '',
  interviewCompleted: false,
};

function createKit(): AuthKit {
  // Фейк: реализованы только то, что читает `createProjectAccess`/роуты.
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
    getCurrentUser: async () => OWNER,
    isAdmin: () => false,
    hasRole: () => false,
  } as unknown as AuthKit;
}

/** Событие шины вместе с каналом, в который оно ушло. */
interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

describe('backend: onProjectChanged доходит до архивных сессий проекта', () => {
  let tmpDir: string;
  let app: Hono;
  let store: ProjectStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let received: ChannelEvent[];

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-project-changed-events-'));
    store = new ProjectStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    received = [];
    app = new Hono();
    app.route('/api/v2/projects', createProjectRoutes(
      createKit(),
      store,
      sessionManager,
      tmpDir,
      undefined, // mcpManager
      undefined, // skillService
      undefined, // settingsStore
      undefined, // mcpRegistryStore
      undefined, // worktreeService
      eventBus,
    ));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const HEADERS = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };

  function req(path: string, method = 'POST', body?: unknown): Promise<Response> {
    return Promise.resolve(app.request(path, {
      method,
      headers: HEADERS,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  }

  function subscribeProject(projectId: string): void {
    const channel = projectEventChannel(projectId);
    eventBus.subscribe(channel, (event) => {
      received.push({ channel, event });
    });
  }

  /** Каналы, получившие событие указанного типа с ожидаемым payload. */
  function channelsWith(type: string, projectId: string, kind: string): string[] {
    return received
      .filter((e) => e.event.type === type
        && e.event.data.project_id === projectId
        && e.event.data.kind === kind)
      .map((e) => e.channel)
      .sort();
  }

  async function makeProject(name: string): Promise<string> {
    const project = store.create(name, OWNER.id);
    await store.save(project);
    return project.id;
  }

  async function makeSession(projectId: string, title: string): Promise<string> {
    const session = await sessionManager.createSession({ title, projectId, userId: OWNER.id, ownerId: OWNER.id });
    return session.id;
  }

  it('archive: событие получают и активная, и уже архивная сессия проекта', async () => {
    const projectId = await makeProject('Архив');
    const active = await makeSession(projectId, 'активная');
    const manual = await makeSession(projectId, 'ручной архив');
    // Ручной архив — до каскада: каскад её не тронет (маркер не его).
    await sessionManager.archiveSession(manual);
    subscribeProject(projectId);

    const res = await req(`/api/v2/projects/${projectId}/archive`, 'POST', { force: true });
    expect(res.status).toBe(200);

    // Каскад погасил активную сессию — обе архивные, обе получили событие.
    expect((await sessionManager.getSessionMeta(active))?.archivedAt).toBeTruthy();
    expect(channelsWith('project.updated', projectId, 'archive')).toEqual([projectEventChannel(projectId)]);
  });

  it('unarchive: сессия, оставшаяся в ручном архиве, тоже получает событие', async () => {
    const projectId = await makeProject('Разархив');
    const cascaded = await makeSession(projectId, 'каскадная');
    const manual = await makeSession(projectId, 'ручной архив');
    await sessionManager.archiveSession(manual);
    expect((await req(`/api/v2/projects/${projectId}/archive`, 'POST', { force: true })).status).toBe(200);
    subscribeProject(projectId);

    const res = await req(`/api/v2/projects/${projectId}/unarchive`);
    expect(res.status).toBe(200);

    expect((await sessionManager.getSessionMeta(cascaded))?.archivedAt).toBeUndefined();
    expect((await sessionManager.getSessionMeta(manual))?.archivedAt).toBeTruthy();
    expect(channelsWith('project.updated', projectId, 'unarchive')).toEqual([projectEventChannel(projectId)]);
  });

  it('deleted: архивная сессия проекта тоже получает project.deleted', async () => {
    const projectId = await makeProject('Удаляемый');
    await makeSession(projectId, 'активная');
    const manual = await makeSession(projectId, 'ручной архив');
    await sessionManager.archiveSession(manual);
    subscribeProject(projectId);

    const res = await req(`/api/v2/projects/${projectId}`, 'DELETE');
    expect(res.status).toBe(204);

    expect(channelsWith('project.deleted', projectId, 'deleted')).toEqual([projectEventChannel(projectId)]);
  });
});
