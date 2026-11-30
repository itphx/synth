/**
 * PROP-154 (Ф4): архив проекта — каскад на сессии, маркер каскада, служебные
 * метки без `updated_at` и запрет «одна активная сессия в архивном проекте».
 *
 * Что здесь закреплено (по дефектам, найденным владельцем):
 *  A. `POST /projects/:id/archive` архивирует **все** сессии проекта (включая
 *     саб-агентские) — иначе «архив проекта» полузаморожен: проект read-only, а
 *     сессии продолжают ходы и пишут в его workspace;
 *  B. `POST /projects/:id/unarchive` поднимает **только** сессии, погашенные
 *     каскадом (`archivedByProject === true`); ручной архив остаётся архивом;
 *  C. служебные метки (архив/разархивация сессии, архив/разархивация проекта,
 *     отметка «завершена») **не двигают** `updated_at` — записи не должны
 *     «прыгать» наверх дерева из-за метки;
 *  D. `POST /sessions/:id/fork` и `POST /sessions/:id/unarchive` в архивном
 *     проекте → `409 PROJECT_ARCHIVED` (состояния, которые каскад делает
 *     недостижимыми, нельзя создать и через эти входы).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { createProjectRoutes } from './projects.js';
import type { ProjectChangeKind } from './projects.js';
import { SessionManager, EventBus, FileStore, ProjectStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';

/** Метка времени, заведомо отличная от «сейчас»: доказывает, что бампа не было. */
const PAST = '2020-01-01T00:00:00.000Z';

function createMockAuth() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  };
}

function createMockQueueManager() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

interface TestWorld {
  app: Hono;
  sessionManager: SessionManager;
  projectStore: ProjectStore;
  /** Виды изменений проекта, пришедшие в `onProjectChanged`. */
  changes: Array<{ projectId: string; kind: ProjectChangeKind }>;
}

/**
 * Мир: сессии (`/api/v2/sessions`) и проекты (`/api/v2/projects`) в одном
 * приложении — каскад связывает оба контура, и проверять его надо на живой
 * связке, а не на двух изолированных моках.
 */
function createTestApp(tmpDir: string): TestWorld {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const changes: Array<{ projectId: string; kind: ProjectChangeKind }> = [];
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
    },
    {
      resolveUserId: () => 'alice',
      canAccess: () => true,
      resolveElevated: () => true,
    },
  ));

  app.route('/api/v2/projects', createProjectRoutes(
    createMockAuth(),
    projectStore,
    undefined,
    {
      sessionManager,
      getCurrentUserId: () => 'alice',
      onProjectChanged: (projectId, kind) => { changes.push({ projectId, kind }); },
    },
  ));

  return { app, sessionManager, projectStore, changes };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('PROP-154 (Ф4): каскад архивации проекта через роуты', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-project-archive-routes-'));
    world = createTestApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const req = (
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> => Promise.resolve(world.app.request(path, {
    method: init.method ?? 'GET',
    headers: JSON_HEADERS,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }));

  /** Проект с фиксированным `updatedAt` — чтобы увидеть случайный бамп. */
  async function makeProject(name: string) {
    const project = world.projectStore.create(name, 'alice');
    project.updatedAt = PAST;
    await world.projectStore.save(project);
    return project;
  }

  /** Сессия проекта с фиксированным `updatedAt` (мутация без бампа времени). */
  async function makeSession(projectId: string | undefined, title: string) {
    const session = await world.sessionManager.createSession({
      title,
      userId: 'alice',
      ownerId: 'alice',
      ...(projectId === undefined ? {} : { projectId }),
    });
    await world.sessionManager.mutateMeta(session.id, (meta) => {
      meta.updatedAt = PAST;
    }, { touchUpdatedAt: false });
    return session;
  }

  it('архив проекта гасит все сессии (маркер — только у каскадных), разархивация — только их', async () => {
    const project = await makeProject('Архивируемый');
    const active1 = await makeSession(project.id, 'активная-1');
    const active2 = await makeSession(project.id, 'активная-2');
    const manual = await makeSession(project.id, 'ручной-архив');
    const child = await world.sessionManager.createSession({
      title: 'саб-агент',
      userId: 'alice',
      ownerId: 'alice',
      projectId: project.id,
      sessionOrigin: 'subagent',
      parentId: active1.id,
    });
    // Ручной архив ставится ДО каскада: маркер каскада ему не принадлежит.
    await world.sessionManager.archiveSession(manual.id);

    const archived = await req(`/api/v2/projects/${project.id}/archive`, { method: 'POST' });
    expect(archived.status).toBe(200);

    for (const id of [active1.id, active2.id, manual.id, child.id]) {
      expect((await world.sessionManager.getSessionMeta(id))?.archivedAt, id).toBeTruthy();
    }
    // Маркер каскада — только у тех, кого погасил он сам.
    expect((await world.sessionManager.getSessionMeta(active1.id))?.archivedByProject).toBe(true);
    expect((await world.sessionManager.getSessionMeta(active2.id))?.archivedByProject).toBe(true);
    expect((await world.sessionManager.getSessionMeta(child.id))?.archivedByProject).toBe(true);
    expect((await world.sessionManager.getSessionMeta(manual.id))?.archivedByProject).toBeUndefined();

    const unarchived = await req(`/api/v2/projects/${project.id}/unarchive`, { method: 'POST' });
    expect(unarchived.status).toBe(200);

    for (const id of [active1.id, active2.id, child.id]) {
      const meta = await world.sessionManager.getSessionMeta(id);
      expect(meta?.archivedAt, id).toBeUndefined();
      expect(meta?.archivedByProject, id).toBeUndefined();
    }
    // Ручной архив — решение человека: выход из архива проекта его не отменяет.
    expect((await world.sessionManager.getSessionMeta(manual.id))?.archivedAt).toBeTruthy();
  });

  it('публикуется вид изменения `archive`/`unarchive` (клиенты перечитывают список сессий)', async () => {
    const project = await makeProject('События');
    await makeSession(project.id, 's');

    expect((await req(`/api/v2/projects/${project.id}/archive`, { method: 'POST' })).status).toBe(200);
    expect((await req(`/api/v2/projects/${project.id}/unarchive`, { method: 'POST' })).status).toBe(200);

    expect(world.changes).toEqual([
      { projectId: project.id, kind: 'archive' },
      { projectId: project.id, kind: 'unarchive' },
    ]);
  });

  it('архив/разархивация проекта не двигают ни project.updatedAt, ни updated_at сессий', async () => {
    const project = await makeProject('Метки');
    const session = await makeSession(project.id, 's');

    expect((await req(`/api/v2/projects/${project.id}/archive`, { method: 'POST' })).status).toBe(200);
    expect((await world.projectStore.load(project.id))?.updatedAt).toBe(PAST);
    expect((await world.sessionManager.getSessionMeta(session.id))?.updatedAt).toBe(PAST);

    expect((await req(`/api/v2/projects/${project.id}/unarchive`, { method: 'POST' })).status).toBe(200);
    expect((await world.projectStore.load(project.id))?.updatedAt).toBe(PAST);
    expect((await world.sessionManager.getSessionMeta(session.id))?.updatedAt).toBe(PAST);
  });

  it('архив/разархивация сессии и отметка «завершена» не двигают updated_at', async () => {
    const session = await makeSession(undefined, 's');

    expect((await req(`/api/v2/sessions/${session.id}/archive`, { method: 'POST', body: { force: true } })).status)
      .toBe(200);
    expect((await world.sessionManager.getSessionMeta(session.id))?.updatedAt).toBe(PAST);

    expect((await req(`/api/v2/sessions/${session.id}/unarchive`, { method: 'POST' })).status).toBe(200);
    expect((await world.sessionManager.getSessionMeta(session.id))?.updatedAt).toBe(PAST);

    // Отметка «завершена» — в обе стороны.
    expect((await req(`/api/v2/sessions/${session.id}/complete`, { method: 'POST', body: { completed: true } })).status)
      .toBe(200);
    expect((await world.sessionManager.getSessionMeta(session.id))?.updatedAt).toBe(PAST);
    expect((await world.sessionManager.getSessionMeta(session.id))?.completedAt).toBeTruthy();

    expect((await req(`/api/v2/sessions/${session.id}/complete`, { method: 'POST', body: { completed: false } })).status)
      .toBe(200);
    expect((await world.sessionManager.getSessionMeta(session.id))?.updatedAt).toBe(PAST);
    expect((await world.sessionManager.getSessionMeta(session.id))?.completedAt).toBeUndefined();
  });

  it('ручная архивация сессии не ставит маркер каскада', async () => {
    const project = await makeProject('Ручной');
    const session = await makeSession(project.id, 's');

    expect((await req(`/api/v2/sessions/${session.id}/archive`, { method: 'POST', body: { force: true } })).status)
      .toBe(200);
    const meta = await world.sessionManager.getSessionMeta(session.id);
    expect(meta?.archivedAt).toBeTruthy();
    expect(meta?.archivedByProject).toBeUndefined();

    // Разархивация проекта активна (проект не в архиве) — сессию не поднимает
    // никакой каскад: ручной архив остаётся, пока человек не снимет его сам.
    expect((await req(`/api/v2/projects/${project.id}/unarchive`, { method: 'POST' })).status).toBe(200);
    expect((await world.sessionManager.getSessionMeta(session.id))?.archivedAt).toBeTruthy();
  });

  describe('«одна активная сессия в архивном проекте» недостижима', () => {
    it('POST /sessions/:id/unarchive в архивном проекте → 409 PROJECT_ARCHIVED', async () => {
      const project = await makeProject('Замороженный');
      const session = await makeSession(project.id, 's');
      // Каскад погасил сессию вместе с проектом.
      expect((await req(`/api/v2/projects/${project.id}/archive`, { method: 'POST' })).status).toBe(200);
      expect((await world.sessionManager.getSessionMeta(session.id))?.archivedAt).toBeTruthy();

      const res = await req(`/api/v2/sessions/${session.id}/unarchive`, { method: 'POST' });

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
      // Сессия осталась архивной: поднимать её в замороженном проекте нельзя.
      expect((await world.sessionManager.getSessionMeta(session.id))?.archivedAt).toBeTruthy();
    });

    it('POST /sessions/:id/fork в архивном проекте → 409 PROJECT_ARCHIVED', async () => {
      const project = await makeProject('Замороженный');
      const session = await makeSession(project.id, 's');
      expect((await req(`/api/v2/projects/${project.id}/archive`, { method: 'POST' })).status).toBe(200);

      const res = await req(`/api/v2/sessions/${session.id}/fork`, { method: 'POST', body: {} });

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    });

    it('активный проект: разархивация сессии и форк работают как раньше', async () => {
      const project = await makeProject('Активный');
      const session = await makeSession(project.id, 's');
      await world.sessionManager.archiveSession(session.id);

      const unarchived = await req(`/api/v2/sessions/${session.id}/unarchive`, { method: 'POST' });
      expect(unarchived.status).toBe(200);
      expect((await world.sessionManager.getSessionMeta(session.id))?.archivedAt).toBeUndefined();

      const forked = await req(`/api/v2/sessions/${session.id}/fork`, { method: 'POST', body: {} });
      expect(forked.status).toBe(201);
      const dto = (await forked.json()) as { id: string; archived_at: string | null };
      expect(dto.id).not.toBe(session.id);
      expect(dto.archived_at).toBeNull();
    });

    it('сессия без проекта: разархивация и форк не упираются в архив проекта', async () => {
      const orphan = await makeSession(undefined, 'без проекта');
      await world.sessionManager.archiveSession(orphan.id);

      expect((await req(`/api/v2/sessions/${orphan.id}/unarchive`, { method: 'POST' })).status).toBe(200);
      expect((await req(`/api/v2/sessions/${orphan.id}/fork`, { method: 'POST', body: {} })).status).toBe(201);
    });
  });

  it('сбой каскада не отменяет архив проекта (best-effort + warn)', async () => {
    const project = await makeProject('Сбой');
    const session = await makeSession(project.id, 's');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(world.sessionManager, 'archiveSession').mockRejectedValueOnce(new Error('каскад упал'));

    try {
      const res = await req(`/api/v2/projects/${project.id}/archive`, { method: 'POST' });

      expect(res.status).toBe(200);
      // Проект в архиве, несмотря на сбой каскада: мутация проекта авторитетна.
      expect((await world.projectStore.load(project.id))?.archivedAt).toBeTruthy();
      expect((await world.sessionManager.getSessionMeta(session.id))?.archivedAt).toBeUndefined();
      expect(warn.mock.calls.some((call) => String(call[0]).includes('каскад'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
