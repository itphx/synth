/**
 * PROP-154 (Ф2): `GET /api/v2/projects?favorite=true` — список **избранных**
 * проектов текущего пользователя одним запросом.
 *
 * Избранные проекты хранятся в per-user документе (`favorite_projects`, порядок
 * = порядок отображения), а дерево строится из первой страницы списка проектов
 * (`limit=100`). Избранный проект за её пределами в секцию «Избранное» не
 * попадал — рут отдаёт его сразу.
 *
 * Покрытие: порядок ответа = порядок `favorite_projects`; только видимые;
 * архив — по `include_archived`; пустой список/нет `userSettings` — пустая
 * страница (200); DTO — `localSummary` (со счётчиками сессий); гибрид:
 * `remote:<uuid>` читается по одному, ошибка удалённой стороны не валит запрос.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProjectRoutes } from './projects.js';
import type { ProjectRoutesOptions, ProjectStatsSource } from './projects.js';
import { ProjectStore } from '../../storage/project-store.js';
import { MemoryUserSettingsRepository } from '../../storage/memory/user-settings.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { RemoteError } from '../../remote/types.js';

function createMockAuth() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  };
}

/** Пользователь запроса — из заголовка `x-user`. */
function userOf(c: Context): string {
  return c.req.header('x-user') ?? 'local';
}

interface FavoritePage {
  projects: Array<{ id: string; origin?: string; main_session_count?: number; archived_at?: string | null }>;
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

describe('GET /api/v2/projects?favorite=true (PROP-154 Ф2)', () => {
  let tmpDir: string;
  let store: ProjectStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-projects-favorite-'));
    store = new ProjectStore({ dataDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeApp(
    opts: ProjectRoutesOptions = {},
    remote?: RemoteBackendClient,
  ): Hono {
    const app = new Hono();
    app.route(
      '/api/v2/projects',
      createProjectRoutes(createMockAuth(), store, remote ? () => remote : undefined, {
        getCurrentUserId: (c) => userOf(c),
        ...opts,
      }),
    );
    return app;
  }

  /** Счётчики сессий: один листинг «как у SessionManager» (только projectId). */
  function statsSource(sessions: Array<{ projectId?: string; sessionOrigin?: string }>): ProjectStatsSource {
    return {
      listSessions: async () => sessions as never,
    } as unknown as ProjectStatsSource;
  }

  async function seedProject(name: string, ownerId = 'u1', archived = false): Promise<string> {
    const project = store.create(name, ownerId);
    if (archived) project.archivedAt = new Date().toISOString();
    await store.save(project);
    return project.id;
  }

  it('порядок ответа = порядок favorite_projects, DTO — сводка со счётчиками', async () => {
    const settings = new MemoryUserSettingsRepository();
    const a = await seedProject('A');
    const b = await seedProject('B');
    const c = await seedProject('C');
    await settings.put('u1', { favoriteProjects: [c, a, b] });

    const app = makeApp({
      userSettings: settings,
      sessionManager: statsSource([
        { projectId: a },
        { projectId: a },
        { projectId: a, sessionOrigin: 'subagent' },
      ]),
    });

    const res = await app.request('/api/v2/projects?favorite=true', { headers: { 'x-user': 'u1' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as FavoritePage;
    expect(body.projects.map((p) => p.id)).toEqual([c, a, b]);
    expect(body.offset).toBe(0);
    expect(body.next_offset).toBeNull();
    expect(body.limit).toBe(3);
    expect(body.total).toBe(3);
    // Счётчики сессий — как у обычного списка (саб-агентские не считаются).
    const projectA = body.projects.find((p) => p.id === a)!;
    expect(projectA.main_session_count).toBe(2);
    expect(projectA.origin).toBe('local');
  });

  it('только видимые: чужой проект выпадает из «Избранного»', async () => {
    const settings = new MemoryUserSettingsRepository();
    const mine = await seedProject('Мой', 'u1');
    const foreign = await seedProject('Чужой', 'u2');
    // Список «Избранного» per-user ресурсы не проверяет — id чужого в нём есть.
    await settings.put('u1', { favoriteProjects: [foreign, mine] });
    const app = makeApp({ userSettings: settings });

    const body = (await (await app.request('/api/v2/projects?favorite=true', {
      headers: { 'x-user': 'u1' },
    })).json()) as FavoritePage;
    expect(body.projects.map((p) => p.id)).toEqual([mine]);
  });

  it('архив — по include_archived (по умолчанию скрыт)', async () => {
    const settings = new MemoryUserSettingsRepository();
    const active = await seedProject('Активный');
    const archived = await seedProject('Архивный', 'u1', true);
    await settings.put('u1', { favoriteProjects: [archived, active] });
    const app = makeApp({ userSettings: settings });

    const without = (await (await app.request('/api/v2/projects?favorite=true', {
      headers: { 'x-user': 'u1' },
    })).json()) as FavoritePage;
    expect(without.projects.map((p) => p.id)).toEqual([active]);

    const withArchived = (await (await app.request('/api/v2/projects?favorite=true&include_archived=true', {
      headers: { 'x-user': 'u1' },
    })).json()) as FavoritePage;
    expect(withArchived.projects.map((p) => p.id)).toEqual([archived, active]);
  });

  it('пустой список и отсутствие userSettings — пустая страница (200, не 500)', async () => {
    const settings = new MemoryUserSettingsRepository();
    const app = makeApp({ userSettings: settings });
    await seedProject('Проект');

    const emptyRes = await app.request('/api/v2/projects?favorite=true', { headers: { 'x-user': 'u1' } });
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as FavoritePage;
    expect(emptyBody.projects).toEqual([]);
    expect(emptyBody.total).toBe(0);
    expect(emptyBody.next_offset).toBeNull();

    // Без per-user стора (старая сборка/тесты) — тоже пустая страница.
    const noStore = makeApp();
    const res = await noStore.request('/api/v2/projects?favorite=true', { headers: { 'x-user': 'u1' } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as FavoritePage).projects).toEqual([]);
  });

  it('обычный список без favorite не изменился (страница с пагинацией)', async () => {
    const settings = new MemoryUserSettingsRepository();
    const p1 = await seedProject('P1');
    const p2 = await seedProject('P2');
    await settings.put('u1', { favoriteProjects: [p1] });
    const app = makeApp({ userSettings: settings });

    const body = (await (await app.request('/api/v2/projects', {
      headers: { 'x-user': 'u1' },
    })).json()) as FavoritePage;
    expect(body.projects.map((p) => p.id).sort()).toEqual([p1, p2].sort());
    expect(body.limit).toBe(100);
    expect(body.next_offset).toBeNull();
  });

  describe('гибрид', () => {
    function fakeRemote(overrides: Record<string, unknown> = {}) {
      return {
        getProject: vi.fn().mockResolvedValue({ id: 'rp-1', name: 'Удалённый' }),
        ...overrides,
      } as unknown as RemoteBackendClient & Record<string, ReturnType<typeof vi.fn>>;
    }

    it('remote:<uuid> читается по одному (getProject) и приходит с origin=remote', async () => {
      const settings = new MemoryUserSettingsRepository();
      const remote = fakeRemote();
      const local = await seedProject('Локальный');
      await settings.put('u1', { favoriteProjects: ['remote:rp-1', local] });
      const app = makeApp({ userSettings: settings }, remote);

      const body = (await (await app.request('/api/v2/projects?favorite=true', {
        headers: { 'x-user': 'u1' },
      })).json()) as FavoritePage;
      expect(body.projects.map((p) => p.id)).toEqual(['remote:rp-1', local]);
      expect(body.projects[0]!.origin).toBe('remote');
      expect(remote.getProject).toHaveBeenCalledWith('rp-1');
    });

    it('удалённая сторона недоступна (RemoteError) — только локальные, без 500', async () => {
      const settings = new MemoryUserSettingsRepository();
      const remote = fakeRemote({
        getProject: vi.fn().mockRejectedValue(new RemoteError('недоступен', 'OFFLINE')),
      });
      const local = await seedProject('Локальный');
      await settings.put('u1', { favoriteProjects: ['remote:rp-1', local] });
      const app = makeApp({ userSettings: settings }, remote);

      const res = await app.request('/api/v2/projects?favorite=true', { headers: { 'x-user': 'u1' } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as FavoritePage;
      expect(body.projects.map((p) => p.id)).toEqual([local]);
    });
  });
});
