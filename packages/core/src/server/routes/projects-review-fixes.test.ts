/**
 * PROP-154: границы контура проектов, исправленные по ревью — узкий `onError`,
 * порядок архивации, проверка ресурса у `POST /:id/favorite` и `include_archived`.
 *
 * Покрытие:
 * 1. `app.onError` фабрики маппит **только** `ProjectArchivedError` → 409
 *    `PROJECT_ARCHIVED`; `HTTPException` сохраняет свой статус, прочие ошибки
 *    уходят штатному обработчику Hono (500, а не «409 на всё»).
 * 2. Архивация проекта пишет архив (`store.save`) **до** гашения привязок и не
 *    падает, если гашение не удалось (best-effort + `console.warn`).
 * 3. `POST /:id/favorite` проверяет существование (404) и читаемость проекта
 *    (403) прежде тела запроса; тело `{favorite: boolean}` — иначе 400.
 * 4. `GET /` скрывает архивные проекты, `include_archived=true|1` — показывает.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { ProjectArchivedError } from '@itphx/synth-shared';
import type { Project } from '@itphx/synth-shared';
import { createProjectRoutes } from './projects.js';
import { MemoryUserSettingsRepository } from '../../storage/memory/user-settings.js';

const mockAuth = {
  requireAuth: (async (c: Context, next: Next) => {
    c.set('user' as never, { id: 'u1' } as never);
    await next();
  }) as MiddlewareHandler,
};

function makeProject(id: string, overrides: Partial<Project> = {}): Project {
  const now = new Date().toISOString();
  return {
    id,
    name: `Project ${id}`,
    ownerId: 'u1',
    members: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Project;
}

/** Магазин проектов на памяти: `load` по карте, `save` — запись в неё. */
function makeStore(initial: Project[] = []) {
  const projects = new Map(initial.map((p) => [p.id, p]));
  const saved: Project[] = [];
  const store = {
    load: async (id: string) => projects.get(id) ?? null,
    list: async () => [...projects.values()],
    save: async (project: Project) => {
      saved.push({ ...project });
      projects.set(project.id, project);
      return project;
    },
    create: (name: string, ownerId: string) => makeProject(`p_${name}`, { name, ownerId }),
    mutate: async (id: string, fn: (p: Project) => void) => {
      const project = projects.get(id);
      if (!project) return null;
      fn(project);
      projects.set(id, project);
      return project;
    },
    delete: async (id: string) => projects.delete(id),
  };
  return { store, saved, projects };
}

/** Приложение: фабрика проектов как под-приложение (как в `server/app.ts`). */
function mount(factory: ReturnType<typeof createProjectRoutes>): Hono {
  const app = new Hono();
  app.route('/api/v2/projects', factory);
  return app;
}

const jsonReq = async (app: Hono, path: string, method: string, body?: unknown) =>
  app.request(`/api/v2/projects${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createProjectRoutes: узкий onError (PROP-154 ревью)', () => {
  it('ProjectArchivedError → 409 PROJECT_ARCHIVED', async () => {
    const { store } = makeStore([makeProject('p1')]);
    store.save = async () => {
      throw new ProjectArchivedError('p1');
    };
    const app = mount(createProjectRoutes(mockAuth, store as never));
    const res = await jsonReq(app, '/p1/archive', 'POST', { force: true });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
  });

  it('HTTPException сохраняет свой статус (не превращается в 409/500 фабрики)', async () => {
    const { store } = makeStore();
    store.load = async () => {
      throw new HTTPException(418, { message: 'teapot' });
    };
    const app = mount(createProjectRoutes(mockAuth, store as never));
    const res = await jsonReq(app, '/p1', 'GET');
    expect(res.status).toBe(418);
  });

  it('прочий throw new Error("boom") не превращается в 409 (уходит штатному обработчику)', async () => {
    const { store } = makeStore([makeProject('p1')]);
    store.load = async () => {
      throw new Error('boom');
    };
    // Штатный обработчик Hono печатает трейс — в тесте он ожидаем, гасим вывод.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = mount(createProjectRoutes(mockAuth, store as never));
    const res = await jsonReq(app, '/p1', 'GET');
    expect(res.status).not.toBe(409);
    // Hono-дефолт для неизвестной ошибки — 500 «Internal Server Error».
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('PROJECT_ARCHIVED');
  });
});

describe('createProjectRoutes: архивация проекта (порядок и best-effort)', () => {
  it('store.save происходит ДО disableProjectBindings, привязки гасятся после записи', async () => {
    const { store } = makeStore([makeProject('p1')]);
    const order: string[] = [];
    const save = store.save;
    store.save = async (project: Project) => {
      order.push('save');
      return await save(project);
    };
    const app = mount(
      createProjectRoutes(mockAuth, store as never, undefined, {
        disableProjectBindings: async () => {
          order.push('bindings');
          return { timers: 1, schedules: 0 };
        },
      }),
    );
    const res = await jsonReq(app, '/p1/archive', 'POST', { force: true });
    expect(res.status).toBe(200);
    expect(order).toEqual(['save', 'bindings']);
    expect(((await res.json()) as { archived_at?: string }).archived_at).toBeTruthy();
  });

  it('сбой disableProjectBindings не отменяет архив (best-effort + warn)', async () => {
    const { store, projects } = makeStore([makeProject('p1')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = mount(
      createProjectRoutes(mockAuth, store as never, undefined, {
        disableProjectBindings: async () => {
          throw new Error('bindings down');
        },
      }),
    );
    const res = await jsonReq(app, '/p1/archive', 'POST', { force: true });
    expect(res.status).toBe(200);
    // Архив записан, несмотря на сбой гашения привязок.
    expect(projects.get('p1')!.archivedAt).toBeTruthy();
    expect(warn.mock.calls.some((call) => String(call[0]).includes('отключение привязок'))).toBe(true);
  });
});

describe('createProjectRoutes: POST /:id/favorite — проверка ресурса', () => {
  const repo = () => new MemoryUserSettingsRepository();

  it('несуществующий проект → 404 (даже с телом {}), документ не пишется', async () => {
    const { store } = makeStore([makeProject('p1')]);
    const settings = repo();
    const app = mount(
      createProjectRoutes(mockAuth, store as never, undefined, {
        userSettings: settings,
        getCurrentUserId: () => 'u1',
      }),
    );
    const res = await jsonReq(app, '/nope/favorite', 'POST', {});
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    expect(await settings.get('u1')).toBeNull();
  });

  it('нечитаемый проект → 403 (тем же предикатом canRead, что GET /:id)', async () => {
    const { store } = makeStore([makeProject('p1', { ownerId: 'other' })]);
    const settings = repo();
    const app = mount(
      createProjectRoutes(mockAuth, store as never, undefined, {
        userSettings: settings,
        getCurrentUserId: () => 'u1',
        canRead: () => false,
      }),
    );
    const res = await jsonReq(app, '/p1/favorite', 'POST', { favorite: true });
    expect(res.status).toBe(403);
    expect(await settings.get('u1')).toBeNull();
  });

  it('существующий читаемый проект: тело favorite обязано быть boolean → 400', async () => {
    const { store } = makeStore([makeProject('p1')]);
    const settings = repo();
    const app = mount(
      createProjectRoutes(mockAuth, store as never, undefined, {
        userSettings: settings,
        getCurrentUserId: () => 'u1',
      }),
    );
    const res = await jsonReq(app, '/p1/favorite', 'POST', { favorite: 'yes' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('createProjectRoutes: GET / — фильтр архива (include_archived)', () => {
  function listApp() {
    const { store } = makeStore([
      makeProject('active'),
      makeProject('archived', { archivedAt: new Date().toISOString() }),
    ]);
    return mount(createProjectRoutes(mockAuth, store as never));
  }

  const ids = async (path: string): Promise<string[]> => {
    const res = await listApp().request(path);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: Array<{ id: string }>; total: number };
    return body.projects.map((p) => p.id);
  };

  it('по умолчанию архивные проекты скрыты', async () => {
    expect(await ids('/api/v2/projects')).toEqual(['active']);
  });

  it('include_archived=true показывает архивные', async () => {
    expect((await ids('/api/v2/projects?include_archived=true')).sort()).toEqual(['active', 'archived']);
  });

  it('include_archived=1 — то же (короткая форма)', async () => {
    expect((await ids('/api/v2/projects?include_archived=1')).sort()).toEqual(['active', 'archived']);
  });

  it('иное значение include_archived архивные не раскрывает', async () => {
    expect(await ids('/api/v2/projects?include_archived=yes')).toEqual(['active']);
  });

  it('total считается по видимым записям (фильтр до пагинации)', async () => {
    const res = await listApp().request('/api/v2/projects');
    const body = (await res.json()) as { total: number; projects: unknown[] };
    expect(body.total).toBe(1);
    expect(body.projects).toHaveLength(1);
  });
});
