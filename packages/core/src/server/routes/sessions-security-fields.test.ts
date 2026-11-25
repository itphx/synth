/**
 * F-P2 (REPORT.md, security-аудит HIGH): `PATCH /sessions/:id` c
 * security-полями — привилегия владельца/ADMIN/LEAD, а не общего write-доступа
 * к сессии.
 *
 * Доступ к самому ресурсу решает prefix-guard (write = «редактирование
 * содержимого проекта», т.е. OWNER/EDITOR проекта). Security-поля
 * (`settings.permission`, `mcpToolSettings`, `executorProfile`,
 * `browserProfile`) меняют политику **исполнения**, поэтому правило отдельное и
 * проверяется на границе (инвариант 16).
 *
 * Ключевой регресс: UI присылает `settings` **снимком** целиком
 * (`SessionSettingsTab`: `{ ...session.settings, permission: nextPermission }`),
 * поэтому «эхо» неизменённого `permission` при правке другого поля не должно
 * давать 403 — блокируется только фактическое изменение значения.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore, ProjectStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';
import { ProjectRole } from '@itphx/synth-shared';
import type { Session } from '@itphx/synth-shared';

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
  projectId: string;
  /** Сессия владельца `owner` в общем проекте. */
  sessionId: string;
}

/**
 * Песочница «как managed backend»: пользователь — из `x-user`, роли — `x-role`;
 * доступ к сессии = владелец|ADMIN (как `canAccess` в backend), иначе роль в
 * проекте (read = участник, write = OWNER/EDITOR — `sessionAccessPredicate`).
 */
async function buildWorld(tmpDir: string): Promise<TestWorld> {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
    regenerateTitle: vi.fn().mockResolvedValue(null),
  };
  const userIdOf = (c: Context): string => c.req.header('x-user') ?? 'anonymous';
  const elevatedOf = (c: Context): boolean => {
    const role = c.req.header('x-role') ?? 'USER';
    return role === 'ADMIN' || role === 'LEAD';
  };

  const project = projectStore.create('Shared', 'owner');
  project.members['editor'] = ProjectRole.EDITOR;
  project.members['viewer'] = ProjectRole.VIEWER;
  await projectStore.save(project);

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus: new EventBus(),
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
    },
    {
      resolveUserId: userIdOf,
      canAccess: (session, c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId || elevatedOf(c);
      },
      resolveCanAccessExtra: async (session, _c, userId, access) => {
        if (!session.projectId) return false;
        const loaded = await projectStore.load(session.projectId);
        if (!loaded) return false;
        if (access === 'read') {
          return loaded.ownerId === userId || userId in (loaded.members ?? {});
        }
        const role = loaded.members?.[userId];
        return loaded.ownerId === userId || role === ProjectRole.OWNER || role === ProjectRole.EDITOR;
      },
      resolveElevated: elevatedOf,
    },
  ));

  const session = await sessionManager.createSession({
    title: 'Чужая сессия',
    userId: 'owner',
    ownerId: 'owner',
    projectId: project.id,
    settings: {
      temperature: 0.2,
      permission: { rules: { execute_shell: 'ask' }, askTimeoutMs: 30_000 },
    },
  });

  return { app, sessionManager, projectStore, projectId: project.id, sessionId: session.id };
}

async function patch(
  world: TestWorld,
  actor: { userId: string; role?: string },
  body: Record<string, unknown>,
  sessionId?: string,
): Promise<Response> {
  return world.app.request(`/api/v2/sessions/${sessionId ?? world.sessionId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      'x-user': actor.userId,
      'x-role': actor.role ?? 'USER',
    },
    body: JSON.stringify(body),
  });
}

type ErrorBody = { error: { code: string; message: string } };

describe('F-P2: PATCH /sessions/:id — security-поля только владелец/ADMIN/LEAD', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-security-fields-'));
    world = await buildWorld(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('EDITOR проекта меняет settings.permission → 403, значение не изменилось', async () => {
    const res = await patch(world, { userId: 'editor' }, {
      settings: { permission: { rules: { execute_shell: 'allow' } } },
    });

    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrorBody).error.code).toBe('FORBIDDEN');
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.settings.permission).toEqual({ rules: { execute_shell: 'ask' }, askTimeoutMs: 30_000 });
  });

  it('EDITOR не меняет и остальные security-поля (mcpToolSettings, executorProfile, browserProfile)', async () => {
    const cases: Array<Record<string, unknown>> = [
      { mcpToolSettings: { srv: { default: { plan: true, act: false } } } },
      { executorProfile: 'devops' },
      { browserProfile: 'browser-full' },
    ];
    for (const settings of cases) {
      const res = await patch(world, { userId: 'editor' }, { settings });
      expect(res.status, JSON.stringify(settings)).toBe(403);
    }
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.settings.mcpToolSettings ?? undefined).toBeUndefined();
    expect(session!.settings.executorProfile).toBeUndefined();
    expect(session!.settings.browserProfile).toBeUndefined();
  });

  it('EDITOR меняет обычное поле (settings.temperature) → 200', async () => {
    const res = await patch(world, { userId: 'editor' }, { settings: { temperature: 0.9 } });
    expect(res.status).toBe(200);
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.settings.temperature).toBe(0.9);
  });

  it('EDITOR меняет заголовок → 200 (не security-поле)', async () => {
    const res = await patch(world, { userId: 'editor' }, { name: 'переименовано' });
    expect(res.status).toBe(200);
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.title).toBe('переименовано');
  });

  it('регресс на UI-эхо: полный снимок settings с неизменённым permission + другое поле → 200', async () => {
    const current = (await world.sessionManager.getSessionMeta(world.sessionId))!;
    const res = await patch(world, { userId: 'editor' }, {
      // Как `SessionSettingsTab`: снимок настроек целиком + новое значение поля.
      settings: { ...(current.settings as unknown as Record<string, unknown>), temperature: 0.7 },
    });

    expect(res.status).toBe(200);
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.settings.temperature).toBe(0.7);
    expect(session!.settings.permission).toEqual(current.settings.permission);
  });

  it('эхо снимка с другим порядком ключей permission → 200 (сравнение по значению)', async () => {
    const current = (await world.sessionManager.getSessionMeta(world.sessionId))!;
    const permission = current.settings.permission as { rules: Record<string, unknown>; askTimeoutMs: number };
    const res = await patch(world, { userId: 'editor' }, {
      settings: {
        // Порядок ключей обратный, значение то же.
        permission: { askTimeoutMs: permission.askTimeoutMs, rules: permission.rules },
        temperature: 0.5,
      },
    });

    expect(res.status).toBe(200);
  });

  it('владелец меняет settings.permission → 200', async () => {
    const res = await patch(world, { userId: 'owner' }, {
      settings: { permission: { rules: { execute_shell: 'allow' } } },
    });
    expect(res.status).toBe(200);
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.settings.permission).toEqual({ rules: { execute_shell: 'allow' } });
  });

  it('EDITOR не может выдать себе же право через permission владельца — 403 (без записи)', async () => {
    const before = (await world.sessionManager.getSessionMeta(world.sessionId))!;
    const res = await patch(world, { userId: 'editor' }, {
      settings: { permission: { rules: { external_directory: 'allow' } } },
    });
    expect(res.status).toBe(403);
    const after = (await world.sessionManager.getSessionMeta(world.sessionId))!;
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.settings.permission).toEqual(before.settings.permission);
  });

  it('ADMIN меняет security-поле чужой сессии → 200', async () => {
    const res = await patch(world, { userId: 'admin', role: 'ADMIN' }, {
      settings: { permission: { rules: { execute_shell: 'allow' } } },
    });
    expect(res.status).toBe(200);
    const session = await world.sessionManager.getSessionMeta(world.sessionId);
    expect(session!.settings.permission).toEqual({ rules: { execute_shell: 'allow' } });
  });

  it('LEAD меняет security-поле чужой сессии → 200', async () => {
    const res = await patch(world, { userId: 'lead', role: 'LEAD' }, {
      settings: { permission: { rules: { execute_shell: 'deny' } } },
    });
    expect(res.status).toBe(200);
  });

  it('VIEWER проекта не проходит даже по общему write-доступу (403 до правила security-полей)', async () => {
    const res = await patch(world, { userId: 'viewer' }, { settings: { temperature: 0.4 } });
    expect(res.status).toBe(403);
  });

  it('сессия без владельца (legacy) — security-поля правит запрос (прежнее поведение)', async () => {
    const legacy = await world.sessionManager.createSession({ title: 'Legacy' });
    const res = await patch(world, { userId: 'stranger' }, {
      settings: { permission: { rules: { execute_shell: 'allow' } } },
    }, legacy.id);
    expect(res.status).toBe(200);
  });

  it('сброс профиля пустой строкой у EDITOR — 403 (это тоже изменение политики)', async () => {
    await world.sessionManager.mutateMeta(world.sessionId, (meta) => {
      meta.settings.executorProfile = 'devops';
    });
    const res = await patch(world, { userId: 'editor' }, { settings: { executorProfile: '' } });
    expect(res.status).toBe(403);
  });

  it('PATCH несуществующей сессии → 404 (код не подменяется guard-ом)', async () => {
    const res = await patch(world, { userId: 'editor' }, {
      settings: { permission: { rules: { execute_shell: 'allow' } } },
    }, 'no-such-session');
    expect(res.status).toBe(404);
  });

  it('без security-полей в теле правило не применяется (EDITOR → 200)', async () => {
    const res = await patch(world, { userId: 'editor' }, { settings: { model: 'm-1' } });
    expect(res.status).toBe(200);
    const session = (await world.sessionManager.getSessionMeta(world.sessionId)) as Session;
    expect(session.settings.model).toBe('m-1');
  });
});
