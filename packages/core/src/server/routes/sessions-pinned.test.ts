/**
 * PROP-154 (Ф2): `GET /api/v2/sessions?pinned=true` — список **закреплённых**
 * сессий текущего пользователя одним запросом.
 *
 * Закреплённые сессии хранятся в per-user документе (`pinned_sessions`, порядок
 * = порядок отображения), а дерево строится из глобальной первой страницы
 * списка (`limit=100`). Закреплённая сессия старше первой сотни в страницу не
 * попадала и первой строкой группы не вставала — этот рут отдаёт её сразу.
 *
 * Покрытие: порядок ответа = порядок `pinned_sessions`; только видимые (свои +
 * проекты-участия, elevated — все); архив — по `include_archived`; `project_id`
 * — фильтр; пустой список/нет `userSettings` — пустая страница (200, не 500);
 * `main_total` не считает саб-агентские; гибрид: `remote:<uuid>` читаются по
 * одному, ошибка удалённой стороны не валит запрос.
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
import type { ChatOrchestrator } from '../../engine/orchestrator.js';
import { ProjectStore } from '../../storage/project-store.js';
import { MemoryUserSettingsRepository } from '../../storage/memory/user-settings.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { RemoteError } from '../../remote/types.js';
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

/** Пользователь запроса — из заголовка (`x-user`), сквозной обзор — `x-role`. */
function actorOf(c: Context): { userId: string; elevated: boolean } {
  const role = c.req.header('x-role') ?? 'USER';
  return {
    userId: c.req.header('x-user') ?? 'local',
    elevated: role === 'ADMIN' || role === 'LEAD',
  };
}

interface PinnedPage {
  sessions: Array<{ id: string; origin?: string; project_id?: string | null }>;
  total: number;
  main_total?: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

interface TestWorld {
  app: Hono;
  sessionManager: SessionManager;
  userSettings: MemoryUserSettingsRepository;
}

function createTestApp(
  tmpDir: string,
  settings: UserSettingsRepository | undefined,
  remote?: RemoteBackendClient,
): TestWorld {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
    listPendingApprovalCounts: () => new Map<string, number>(),
  };

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus: new EventBus(),
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore: new ProjectStore({ dataDir: tmpDir }),
      ...(remote ? { getRemoteClient: () => remote } : {}),
    },
    {
      resolveUserId: (c) => actorOf(c).userId,
      resolveElevated: (c) => actorOf(c).elevated,
      resolveMemberProjectIds: () => [],
      ...(settings ? { userSettings: settings } : {}),
    },
  ));

  return { app, sessionManager, userSettings: settings as MemoryUserSettingsRepository };
}

async function createSession(
  sessionManager: SessionManager,
  title: string,
  userId: string,
  extra: Record<string, unknown> = {},
): Promise<Session> {
  const session = await sessionManager.createSession({ title, userId, ownerId: userId });
  if (Object.keys(extra).length > 0) {
    await sessionManager.mutateMeta(session.id, (meta) => {
      Object.assign(meta, extra);
    });
  }
  return (await sessionManager.getSessionMeta(session.id)) as Session;
}

describe('GET /api/v2/sessions?pinned=true (PROP-154 Ф2)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-sessions-pinned-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('порядок ответа = порядок pinned_sessions (не updated_at), форма страницы', async () => {
    const settings = new MemoryUserSettingsRepository();
    const world = createTestApp(tmpDir, settings);
    const a = await createSession(world.sessionManager, 'A', 'u1');
    const b = await createSession(world.sessionManager, 'B', 'u1');
    const c = await createSession(world.sessionManager, 'C', 'u1');
    // Порядок закрепа НЕ совпадает с порядком создания/обновления.
    await settings.put('u1', { pinnedSessions: [c.id, a.id, b.id] });

    const res = await world.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PinnedPage;
    expect(body.sessions.map((s) => s.id)).toEqual([c.id, a.id, b.id]);
    // Одна страница без курсора; `limit` — число возвращённых записей.
    expect(body.offset).toBe(0);
    expect(body.next_offset).toBeNull();
    expect(body.limit).toBe(3);
    expect(body.total).toBe(3);
    expect(body.main_total).toBe(3);
  });

  it('только видимые: чужие сессии выпадают, elevated видит все', async () => {
    const settings = new MemoryUserSettingsRepository();
    const world = createTestApp(tmpDir, settings);
    const mine = await createSession(world.sessionManager, 'Моя', 'u1');
    const foreign = await createSession(world.sessionManager, 'Чужая', 'u2');
    // Список закрепа per-user ресурсы не проверяет — id чужой сессии в нём есть.
    await settings.put('u1', { pinnedSessions: [foreign.id, mine.id] });

    const res = await world.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1' },
    });
    const body = (await res.json()) as PinnedPage;
    expect(body.sessions.map((s) => s.id)).toEqual([mine.id]);

    // Сквозной обзор (ADMIN/LEAD) видит обе — в порядке списка закрепа.
    const elevated = await world.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1', 'x-role': 'ADMIN' },
    });
    const elevatedBody = (await elevated.json()) as PinnedPage;
    expect(elevatedBody.sessions.map((s) => s.id)).toEqual([foreign.id, mine.id]);
  });

  it('архив — по include_archived (по умолчанию скрыт)', async () => {
    const settings = new MemoryUserSettingsRepository();
    const world = createTestApp(tmpDir, settings);
    const active = await createSession(world.sessionManager, 'Активная', 'u1');
    const archived = await createSession(world.sessionManager, 'Архивная', 'u1', {
      archivedAt: new Date().toISOString(),
    });
    await settings.put('u1', { pinnedSessions: [archived.id, active.id] });

    const without = (await (await world.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1' },
    })).json()) as PinnedPage;
    expect(without.sessions.map((s) => s.id)).toEqual([active.id]);

    const withArchived = (await (await world.app.request('/api/v2/sessions?pinned=true&include_archived=true', {
      headers: { 'x-user': 'u1' },
    })).json()) as PinnedPage;
    expect(withArchived.sessions.map((s) => s.id)).toEqual([archived.id, active.id]);
  });

  it('project_id-фильтр применяется к закреплённым', async () => {
    const settings = new MemoryUserSettingsRepository();
    const world = createTestApp(tmpDir, settings);
    const p1 = await createSession(world.sessionManager, 'P1', 'u1', { projectId: 'proj-1' });
    const p2 = await createSession(world.sessionManager, 'P2', 'u1', { projectId: 'proj-2' });
    const noProject = await createSession(world.sessionManager, 'Без проекта', 'u1');
    await settings.put('u1', { pinnedSessions: [p1.id, p2.id, noProject.id] });

    const byProject = (await (await world.app.request('/api/v2/sessions?pinned=true&project_id=proj-1', {
      headers: { 'x-user': 'u1' },
    })).json()) as PinnedPage;
    expect(byProject.sessions.map((s) => s.id)).toEqual([p1.id]);

    const none = (await (await world.app.request('/api/v2/sessions?pinned=true&project_id=none', {
      headers: { 'x-user': 'u1' },
    })).json()) as PinnedPage;
    expect(none.sessions.map((s) => s.id)).toEqual([noProject.id]);
  });

  it('main_total не считает саб-агентские сессии', async () => {
    const settings = new MemoryUserSettingsRepository();
    const world = createTestApp(tmpDir, settings);
    const main = await createSession(world.sessionManager, 'Основная', 'u1');
    const sub = await createSession(world.sessionManager, 'Саб', 'u1', {
      sessionOrigin: 'subagent',
      parentId: main.id,
    });
    await settings.put('u1', { pinnedSessions: [sub.id, main.id] });

    const body = (await (await world.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1' },
    })).json()) as PinnedPage;
    expect(body.sessions.map((s) => s.id)).toEqual([sub.id, main.id]);
    expect(body.total).toBe(2);
    expect(body.main_total).toBe(1);
  });

  it('пустой список закрепа и отсутствие userSettings — пустая страница (200, не 500)', async () => {
    const settings = new MemoryUserSettingsRepository();
    const withEmpty = createTestApp(tmpDir, settings);
    await createSession(withEmpty.sessionManager, 'Сессия', 'u1');
    const emptyRes = await withEmpty.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1' },
    });
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as PinnedPage;
    expect(emptyBody.sessions).toEqual([]);
    expect(emptyBody.total).toBe(0);
    expect(emptyBody.next_offset).toBeNull();

    // Без per-user стора (старая сборка/тесты) — тоже пустая страница.
    const noStore = createTestApp(tmpDir, undefined);
    const res = await noStore.app.request('/api/v2/sessions?pinned=true', {
      headers: { 'x-user': 'u1' },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as PinnedPage).sessions).toEqual([]);
  });

  it('обычный список без pinned не изменился (страница с пагинацией)', async () => {
    const settings = new MemoryUserSettingsRepository();
    const world = createTestApp(tmpDir, settings);
    const s1 = await createSession(world.sessionManager, 'S1', 'u1');
    const s2 = await createSession(world.sessionManager, 'S2', 'u1');
    await settings.put('u1', { pinnedSessions: [s1.id] });

    const res = await world.app.request('/api/v2/sessions', { headers: { 'x-user': 'u1' } });
    const body = (await res.json()) as PinnedPage;
    expect(body.sessions.map((s) => s.id).sort()).toEqual([s1.id, s2.id].sort());
    expect(body.limit).toBe(100);
  });

  describe('гибрид', () => {
    function fakeRemote(overrides: Record<string, unknown> = {}) {
      return {
        getSession: vi.fn().mockResolvedValue({
          id: 'rs-1',
          name: 'Удалённая',
          project_id: 'rp-1',
        }),
        ...overrides,
      } as unknown as RemoteBackendClient & Record<string, ReturnType<typeof vi.fn>>;
    }

    it('remote:<uuid> читается по одному (getSession) и приходит с origin=remote', async () => {
      const settings = new MemoryUserSettingsRepository();
      const remote = fakeRemote();
      const world = createTestApp(tmpDir, settings, remote);
      const local = await createSession(world.sessionManager, 'Локальная', 'u1');
      await settings.put('u1', { pinnedSessions: ['remote:rs-1', local.id] });

      const body = (await (await world.app.request('/api/v2/sessions?pinned=true', {
        headers: { 'x-user': 'u1' },
      })).json()) as PinnedPage;
      // Порядок списка закрепа сохранён: удалённая — первой.
      expect(body.sessions.map((s) => s.id)).toEqual(['remote:rs-1', local.id]);
      expect(body.sessions[0]!.origin).toBe('remote');
      expect(remote.getSession).toHaveBeenCalledWith('rs-1');
    });

    it('удалённая сторона недоступна (RemoteError) — только локальные, без 500', async () => {
      const settings = new MemoryUserSettingsRepository();
      const remote = fakeRemote({
        getSession: vi.fn().mockRejectedValue(new RemoteError('недоступен', 'OFFLINE')),
      });
      const world = createTestApp(tmpDir, settings, remote);
      const local = await createSession(world.sessionManager, 'Локальная', 'u1');
      await settings.put('u1', { pinnedSessions: ['remote:rs-1', local.id] });

      const res = await world.app.request('/api/v2/sessions?pinned=true', {
        headers: { 'x-user': 'u1' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as PinnedPage;
      expect(body.sessions.map((s) => s.id)).toEqual([local.id]);
    });
  });
});
