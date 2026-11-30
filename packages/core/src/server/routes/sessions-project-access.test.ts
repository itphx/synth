/**
 * F-P1b (security-аудит HIGH): `projectId` — идентификатор **чужого ресурса** в
 * ТЕЛЕ запроса, поэтому prefix-guard (`/:id`) его не видит; проверка права на
 * проект — на границе обработчика, ДО использования id.
 *
 * Без неё: (1) `POST /sessions { projectId: <чужой проект> }` создаёт сессию в
 * чужом проекте, а рабочая директория сессии — `project.workspace`, то есть
 * file/shell/git-тулы работают в чужом дереве; (2) `PATCH /sessions/:id
 * { projectId }` (перенос, ADR-142) отправляет сессию в проект без прав.
 *
 * Проверяем: без права редактирования проекта → 403 (сессия не создана/не
 * перенесена), с правом → 201/200, несуществующий проект → 400
 * `PROJECT_NOT_FOUND`, standalone-дефолт (опция не задана) — создание проходит,
 * remote-ref → проверку делает удалённая сторона, «эхо» текущего `projectId` в
 * PATCH не запускает проверку вовсе.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import type { SessionRoutesOptions } from './sessions.js';
import { SessionManager, EventBus, FileStore, ProjectStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';

/** Пользователь запроса — из заголовка (`x-user`), роли — `x-role`. */
interface RequestActor {
  userId: string;
  elevated: boolean;
}

function actorOf(c: Context): RequestActor {
  const role = c.req.header('x-role') ?? 'USER';
  return {
    userId: c.req.header('x-user') ?? 'local',
    elevated: role === 'ADMIN' || role === 'LEAD',
  };
}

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
}

/**
 * Песочница core-фабрики: правило доступа к сессии — «владелец сессии», право
 * на проект — подменная `canEditProject` (как в тесте `parentId`), сквозной
 * доступ — ADMIN/LEAD.
 */
function createTestApp(
  tmpDir: string,
  projectStore: ProjectStore,
  opts: { withRemote?: boolean; canEditProject?: SessionRoutesOptions['canEditProject'] } = {},
): TestWorld {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };
  const remote = { createSession: vi.fn().mockResolvedValue({ id: 'remote-1' }) };

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus: new EventBus(),
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
      ...(opts.withRemote ? { getRemoteClient: () => remote as unknown as RemoteBackendClient } : {}),
    },
    {
      resolveUserId: (c) => actorOf(c).userId,
      canAccess: (session, _c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId;
      },
      resolveElevated: (c) => actorOf(c).elevated,
      ...(opts.canEditProject ? { canEditProject: opts.canEditProject } : {}),
    },
  ));
  return { app, sessionManager, projectStore };
}

function headersOf(actor: RequestActor): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-user': actor.userId,
    'x-role': actor.elevated ? 'ADMIN' : 'USER',
  };
}

async function postSession(
  world: TestWorld,
  actor: RequestActor,
  body: Record<string, unknown>,
): Promise<Response> {
  return world.app.request('/api/v2/sessions', {
    method: 'POST',
    headers: headersOf(actor),
    body: JSON.stringify(body),
  });
}

async function patchSession(
  world: TestWorld,
  actor: RequestActor,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return world.app.request(`/api/v2/sessions/${sessionId}`, {
    method: 'PATCH',
    headers: headersOf(actor),
    body: JSON.stringify(body),
  });
}

/** Проект `name` с владельцем `owner` — модель права «владелец проекта». */
async function seedProject(world: TestWorld, name: string, owner: string): Promise<string> {
  const project = world.projectStore.create(name, owner);
  await world.projectStore.save(project);
  return project.id;
}

type ErrorBody = { error: { code: string; message: string } };

/** Право на проект в песочнице — владелец проекта (как `canEditProjectContent`). */
const ownerCanEdit: SessionRoutesOptions['canEditProject'] = (_c, project, userId) =>
  project.ownerId === userId;

describe('F-P1b: POST /api/v2/sessions — право на projectId проверяется на границе', () => {
  let tmpDir: string;
  let projectStore: ProjectStore;
  let world: TestWorld;
  let aliceProjectId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-project-access-'));
    projectStore = new ProjectStore({ dataDir: tmpDir });
    world = createTestApp(tmpDir, projectStore, { canEditProject: ownerCanEdit });
    aliceProjectId = await seedProject(world, 'Alice project', 'alice');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('чужой projectId → 403 FORBIDDEN, сессия не создана', async () => {
    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'leak',
      projectId: aliceProjectId,
    });

    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe('FORBIDDEN');
    // Сессии в чужом проекте не появилось: workspace проекта не выдан.
    expect(await world.sessionManager.listSessions()).toHaveLength(0);
  });

  it('свой проект (право есть) → 201, сессия в проекте', async () => {
    const res = await postSession(world, { userId: 'alice', elevated: false }, {
      title: 'own',
      project_id: aliceProjectId,
    });

    expect(res.status).toBe(201);
    const dto = (await res.json()) as { id: string; project_id: string | null };
    expect(dto.project_id).toBe(aliceProjectId);
    const stored = await world.sessionManager.getSessionMeta(dto.id);
    expect(stored?.projectId).toBe(aliceProjectId);
  });

  it('несуществующий проект → 400 PROJECT_NOT_FOUND', async () => {
    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'ghost',
      projectId: 'no-such-project',
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('PROJECT_NOT_FOUND');
    expect(body.error.message).toBe('Проект не найден');
    expect(await world.sessionManager.listSessions()).toHaveLength(0);
  });

  it('сквозной доступ (ADMIN/LEAD) — чужой проект разрешён → 201', async () => {
    const res = await postSession(world, { userId: 'admin', elevated: true }, {
      title: 'admin',
      projectId: aliceProjectId,
    });

    expect(res.status).toBe(201);
  });

  it('без projectId проверка не запускается → 201', async () => {
    const canEditProject = vi.fn().mockReturnValue(false);
    const world2 = createTestApp(tmpDir, projectStore, { canEditProject });

    const res = await postSession(world2, { userId: 'bob', elevated: false }, { title: 'plain' });

    expect(res.status).toBe(201);
    expect(canEditProject).not.toHaveBeenCalled();
  });

  it('standalone-дефолт (опция canEditProject не задана) — создание проходит', async () => {
    // core без опции: один локальный пользователь, проверки прав на проект нет.
    const standalone = createTestApp(tmpDir, projectStore);

    const res = await postSession(standalone, { userId: 'local', elevated: false }, {
      title: 'standalone',
      projectId: aliceProjectId,
    });

    expect(res.status).toBe(201);
  });

  it('remote-ref projectId → локальная проверка пропускается', async () => {
    const remoteWorld = createTestApp(tmpDir, projectStore, {
      withRemote: true,
      canEditProject: ownerCanEdit,
    });

    const res = await postSession(remoteWorld, { userId: 'bob', elevated: false }, {
      title: 'remote-project',
      projectId: 'remote:some-remote-project',
    });

    expect(res.status).toBe(201);
    expect(((await res.json()) as { project_id: string | null }).project_id)
      .toBe('remote:some-remote-project');
  });
});

describe('F-P1b: PATCH /api/v2/sessions/:id — право на целевой проект при переносе', () => {
  let tmpDir: string;
  let projectStore: ProjectStore;
  let world: TestWorld;
  let aliceProjectId: string;
  let bobProjectId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-project-move-'));
    projectStore = new ProjectStore({ dataDir: tmpDir });
    world = createTestApp(tmpDir, projectStore, { canEditProject: ownerCanEdit });
    aliceProjectId = await seedProject(world, 'Alice project', 'alice');
    bobProjectId = await seedProject(world, 'Bob project', 'bob');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия `owner` в проекте `projectId`. */
  async function seedSessionIn(owner: string, projectId?: string): Promise<string> {
    const session = await world.sessionManager.createSession({
      title: 'Session',
      userId: owner,
      ownerId: owner,
      ...(projectId ? { projectId } : {}),
    });
    return session.id;
  }

  it('перенос в чужой проект → 403, сессия осталась в прежнем', async () => {
    const sessionId = await seedSessionIn('bob', bobProjectId);

    const res = await patchSession(world, { userId: 'bob', elevated: false }, sessionId, {
      projectId: aliceProjectId,
    });

    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe('FORBIDDEN');
    const stored = await world.sessionManager.getSessionMeta(sessionId);
    expect(stored?.projectId).toBe(bobProjectId);
  });

  it('перенос в свой проект (право есть) → 200, проект сменился', async () => {
    const sessionId = await seedSessionIn('bob', bobProjectId);
    const targetProjectId = await seedProject(world, 'Bob second project', 'bob');

    const res = await patchSession(world, { userId: 'bob', elevated: false }, sessionId, {
      projectId: targetProjectId,
    });

    expect(res.status).toBe(200);
    const stored = await world.sessionManager.getSessionMeta(sessionId);
    expect(stored?.projectId).toBe(targetProjectId);
  });

  // PROP-154 (Ф4): архивный проект — замороженное дерево, его сессии гасятся
  // каскадом. Перенос **в** него создал бы активную сессию в замороженном
  // проекте (проверка идёт по цели; перенос из архивного в активный разрешён).
  it('перенос в архивный проект → 409 PROJECT_ARCHIVED, сессия осталась в прежнем', async () => {
    const sessionId = await seedSessionIn('bob', bobProjectId);
    const archivedProjectId = await seedProject(world, 'Bob archive', 'bob');
    const project = await projectStore.load(archivedProjectId);
    expect(project).not.toBeNull();
    project!.archivedAt = new Date().toISOString();
    await projectStore.save(project!);

    const res = await patchSession(world, { userId: 'bob', elevated: false }, sessionId, {
      projectId: archivedProjectId,
    });

    expect(res.status).toBe(409);
    expect(((await res.json()) as ErrorBody).error.code).toBe('PROJECT_ARCHIVED');
    const stored = await world.sessionManager.getSessionMeta(sessionId);
    expect(stored?.projectId).toBe(bobProjectId);
  });

  it('«эхо» текущего projectId проверку не запускает → 200', async () => {
    const canEditProject = vi.fn().mockReturnValue(false);
    const noRightsWorld = createTestApp(tmpDir, projectStore, { canEditProject });
    const sessionId = await seedSessionIn('bob', bobProjectId);

    // Проект не меняется (UI присылает снимок сессии) — проверки права нет.
    const res = await patchSession(noRightsWorld, { userId: 'bob', elevated: false }, sessionId, {
      projectId: bobProjectId,
    });

    expect(res.status).toBe(200);
    expect(canEditProject).not.toHaveBeenCalled();
    expect((await world.sessionManager.getSessionMeta(sessionId))?.projectId).toBe(bobProjectId);
  });

  it('несуществующий проект при переносе → 400 PROJECT_NOT_FOUND', async () => {
    const sessionId = await seedSessionIn('bob', bobProjectId);

    const res = await patchSession(world, { userId: 'bob', elevated: false }, sessionId, {
      projectId: 'no-such-project',
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorBody).error.code).toBe('PROJECT_NOT_FOUND');
    expect((await world.sessionManager.getSessionMeta(sessionId))?.projectId).toBe(bobProjectId);
  });

  it('сквозной доступ (ADMIN) переносит сессию в чужой проект → 200', async () => {
    const sessionId = await seedSessionIn('bob', bobProjectId);

    const res = await patchSession(world, { userId: 'admin', elevated: true }, sessionId, {
      projectId: aliceProjectId,
    });

    expect(res.status).toBe(200);
    expect((await world.sessionManager.getSessionMeta(sessionId))?.projectId).toBe(aliceProjectId);
  });
});
