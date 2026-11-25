/**
 * F-P1 (REPORT.md, security-аудит HIGH): `parentId` сессии — идентификатор
 * **чужого ресурса** в ТЕЛЕ запроса, поэтому prefix-guard (`/:id`) его не
 * видит; проверка доступа — на границе обработчика создания, ДО использования.
 *
 * Без неё: (1) создав сессию с `parentId` чужой сессии, автор получает её
 * `settings.permission` в свои эффективные правила (живое наследование
 * ADR-029); (2) одобрение «Разрешить в сессии» в такой сессии дописывает грант
 * **в чужую** родительскую сессию.
 *
 * Проверяем: чужой `parentId` → 403 (сессия не создана), несуществующий → 400,
 * свой → 201, без `parentId` → 201, сквозной доступ (ADMIN/LEAD) → 201,
 * remote-ref → проверку делает удалённая сторона. Плюс положительный тест
 * наследования (правило родителя видно ребёнку) и негативный — доступа к
 * политике чужого родителя нет.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';
import { resolveEffectivePermission } from '../../engine/permission/effective.js';
import type { Session } from '@itphx/synth-shared';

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
}

/**
 * Песочница core-фабрики: правило доступа — «владелец сессии» (как managed
 * backend без проектных ролей), сквозной доступ — ADMIN/LEAD.
 */
function createTestApp(tmpDir: string, opts: { withRemote?: boolean } = {}): TestWorld {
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
      ...(opts.withRemote ? { getRemoteClient: () => remote as unknown as RemoteBackendClient } : {}),
    },
    {
      resolveUserId: (c) => actorOf(c).userId,
      // Правило managed backend: владелец сессии (в т.ч. легаси-сессия без
      // владельца — `!owner` — доступна, как в `sessionAccessPredicate`).
      canAccess: (session, _c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId;
      },
      resolveElevated: (c) => actorOf(c).elevated,
    },
  ));
  return { app, sessionManager };
}

async function postSession(
  world: TestWorld,
  actor: RequestActor,
  body: Record<string, unknown>,
): Promise<Response> {
  return world.app.request('/api/v2/sessions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-user': actor.userId,
      'x-role': actor.elevated ? 'ADMIN' : 'USER',
    },
    body: JSON.stringify(body),
  });
}

/** Сессия владельца `owner` с готовыми правилами прав (родитель). */
async function seedParent(
  world: TestWorld,
  owner: string,
  /** Правила без `askTimeoutMs` — тип `PermissionConfig` требует его, тесту он не нужен. */
  permission?: { rules: NonNullable<Session['settings']['permission']>['rules'] },
): Promise<Session> {
  return world.sessionManager.createSession({
    title: 'Parent',
    userId: owner,
    ownerId: owner,
    ...(permission
      ? { settings: { permission: { rules: permission.rules, askTimeoutMs: 60_000 } } }
      : {}),
  });
}

type ErrorBody = { error: { code: string; message: string } };

describe('F-P1: POST /api/v2/sessions — доступ к parentId проверяется на границе', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-parent-access-'));
    world = createTestApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('чужой parentId → 403 FORBIDDEN, сессия не создана', async () => {
    const parent = await seedParent(world, 'alice');
    const before = (await world.sessionManager.listSessions()).length;

    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'child',
      parentId: parent.id,
    });

    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe('FORBIDDEN');
    // Никакой сессии не появилось: чужой родитель не даёт ни наследования, ни
    // записи грантов — создание отклонено целиком.
    expect((await world.sessionManager.listSessions()).length).toBe(before);
  });

  it('несуществующий parentId → 400 VALIDATION_ERROR', async () => {
    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'child',
      parent_id: 'no-such-session',
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('Родительская сессия не найдена');
  });

  it('свой parentId → 201, родитель сохранён в сессии', async () => {
    const parent = await seedParent(world, 'bob');

    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'child',
      parentId: parent.id,
    });

    expect(res.status).toBe(201);
    const dto = (await res.json()) as { id: string; parent_id: string | null };
    expect(dto.parent_id).toBe(parent.id);
    const stored = await world.sessionManager.getSessionMeta(dto.id);
    expect(stored?.parentId).toBe(parent.id);
  });

  it('без parentId → 201 (обычное создание не затронуто)', async () => {
    const res = await postSession(world, { userId: 'bob', elevated: false }, { title: 'plain' });
    expect(res.status).toBe(201);
    const dto = (await res.json()) as { parent_id: string | null };
    expect(dto.parent_id).toBeNull();
  });

  it('сессия без родителя не проверяется: parentId из пустой строки не создаёт ссылку', async () => {
    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'plain',
      parentId: '',
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { parent_id: string | null }).parent_id).toBeNull();
  });

  it('сквозной доступ (ADMIN/LEAD) — чужой parentId разрешён → 201', async () => {
    const parent = await seedParent(world, 'alice');

    const res = await postSession(world, { userId: 'admin', elevated: true }, {
      title: 'child-of-alice',
      parentId: parent.id,
    });

    expect(res.status).toBe(201);
  });

  it('родитель без владельца (legacy) — доступен всем → 201', async () => {
    const legacy = await world.sessionManager.createSession({ title: 'Legacy' });
    expect(legacy.ownerId ?? legacy.userId).toBe('');

    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'child',
      parentId: legacy.id,
    });

    expect(res.status).toBe(201);
  });

  it('remote-ref parentId → локальная проверка пропускается (доступ проверит удалённая сторона)', async () => {
    const remoteWorld = createTestApp(tmpDir, { withRemote: true });

    const res = await postSession(remoteWorld, { userId: 'bob', elevated: false }, {
      title: 'child',
      parentId: 'remote:some-remote-session',
    });

    expect(res.status).toBe(201);
    const dto = (await res.json()) as { parent_id: string | null };
    expect(dto.parent_id).toBe('remote:some-remote-session');
  });

  it('наследование работает: правило родителя видно ребёнку (ADR-029, chain-no-copy)', async () => {
    const parent = await seedParent(world, 'bob', {
      rules: { execute_shell: { 'echo *': 'allow' } },
    });

    const res = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'child',
      parentId: parent.id,
    });
    expect(res.status).toBe(201);
    const childId = ((await res.json()) as { id: string }).id;
    const child = await world.sessionManager.getSessionMeta(childId);
    expect(child).not.toBeNull();

    const effective = await resolveEffectivePermission({
      session: child!,
      getSession: (id) => world.sessionManager.getSessionMeta(id),
    });
    expect(effective.rules.execute_shell).toEqual({ 'echo *': 'allow' });
  });

  it('чужой USER не получает доступа к политике родителя (403 и на создание, и на чтение сессии)', async () => {
    const parent = await seedParent(world, 'alice', {
      rules: { execute_shell: { 'rm -rf *': 'allow' }, external_directory: { '/srv/*': 'allow' } },
    });

    const create = await postSession(world, { userId: 'bob', elevated: false }, {
      title: 'child',
      parentId: parent.id,
    });
    expect(create.status).toBe(403);
    // Тело отказа не раскрывает ни правил, ни существования политики.
    expect(await create.text()).not.toContain('rm -rf');

    const read = await world.app.request(`/api/v2/sessions/${parent.id}`, {
      headers: { 'x-user': 'bob' },
    });
    expect(read.status).toBe(403);

    // Доступа к чужой политике нет и через эффективный резолв «своей» сессии:
    // своей сессии с таким parentId просто не существует.
    const bobSessions = await world.sessionManager.listSessions({ userId: 'bob' });
    expect(bobSessions).toHaveLength(0);
  });
});
