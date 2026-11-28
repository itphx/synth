/**
 * Тесты HTTP-контура per-user настроек UI (PROP-154, Ф2).
 *
 * Покрытие: GET/PUT/POST pin/favorite — свой userId (200 + форма `{ settings }`),
 * 403 когда `resolveUserId` не резолвит пользователя (чужой/аноним), 400 на
 * невалидное тело (не объект / `pinned`|`favorite` не boolean / битый JSON),
 * событие `user_settings.updated` публикуется в личный канал (channel = userId)
 * после put/toggle. In-memory репозиторий — без ФС.
 */

import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { createUserSettingsRoutes } from './user-settings.js';
import { createSessionRoutes } from './sessions.js';
import { createProjectRoutes } from './projects.js';
import { MemoryUserSettingsRepository } from '../../storage/memory/user-settings.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';

/** Mock-auth: requireAuth пропускает и выставляет пользователя. */
const mockAuth = {
  requireAuth: (async (c: Context, next: Next) => {
    c.set('user' as never, { id: 'u1' } as never);
    await next();
  }) as MiddlewareHandler,
};

interface RouteTestDeps {
  resolveUserId?: (c: Context) => string | Promise<string>;
  eventBus?: { publish: (channel: string, event: string, payload: unknown) => void };
}

/** Тестовое приложение монтирует те же фабрики, что и `server/app/mount-routes.ts`:
 * user-settings (GET/PUT), pin — в `createSessionRoutes` (`POST /:id/pin`),
 * favorite — в `createProjectRoutes` (`POST /:id/favorite`). */
const makeApp = (repo: UserSettingsRepository, opts: RouteTestDeps = {}) => {
  const app = new Hono();
  const eventBus = opts.eventBus ?? { publish: () => {} };
  app.route('/api/v2/user-settings', createUserSettingsRoutes(mockAuth, { userSettings: repo, ...opts }));
  app.route(
    '/api/v2/sessions',
    createSessionRoutes(
      mockAuth,
      {
        sessionManager: { getSessionMeta: async () => ({}) } as never,
        eventBus: eventBus as never,
        queueManager: { createProcessor: vi.fn() } as never,
        processMessage: vi.fn() as never,
        orchestrator: {} as never,
      },
      { userSettings: repo, resolveUserId: opts.resolveUserId },
    ),
  );
  app.route(
    '/api/v2/projects',
    createProjectRoutes(
      mockAuth,
      { load: async () => undefined } as never,
      undefined,
      { userSettings: repo, userSettingsEventBus: eventBus, getCurrentUserId: opts.resolveUserId },
    ),
  );
  return app;
};

const jsonReq = async (app: Hono, path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe('User Settings API Routes (PROP-154 Ф2)', () => {
  it('GET / — свой документ: нет записи → дефолты (200, без сохранения)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    const res = await app.request('/api/v2/user-settings');
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: unknown };
    expect(body.settings).toEqual({ pinnedSessions: [], favoriteProjects: [], treeSortMode: 'updated' });
    expect(await repo.get('u1')).toBeNull();
  });

  it('PUT / — merge патча + событие в личный канал (channel = userId)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', { pinnedSessions: ['s1', 's2'], treeSortMode: 'alpha' });
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: unknown };
    expect(body.settings).toEqual({ pinnedSessions: ['s1', 's2'], favoriteProjects: [], treeSortMode: 'alpha' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![0]).toBe('u1');
    expect(publish.mock.calls[0]![1]).toBe('user_settings.updated');
    const payload = publish.mock.calls[0]![2] as { user_id: string; settings: unknown };
    expect(payload.user_id).toBe('u1');

    // повторный PUT — замена списков: отсутствующий список в теле → [] (не «сохранить старый»)
    const res2 = await jsonReq(app, '/api/v2/user-settings', 'PUT', { favoriteProjects: ['p1'] });
    expect(res2.status).toBe(200);
    expect((await res2.json() as { settings: unknown }).settings).toEqual({
      pinnedSessions: [],
      favoriteProjects: ['p1'],
      treeSortMode: 'alpha',
    });
  });

  it('POST /sessions/:id/pin — добавление/снятие закрепления (200 + событие)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    let res = await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: true });
    expect(res.status).toBe(200);
    expect((await res.json() as { settings: unknown }).settings).toEqual({
      pinnedSessions: ['s1'], favoriteProjects: [], treeSortMode: 'updated',
    });
    res = await jsonReq(app, '/api/v2/sessions/s2/pin', 'POST', { pinned: true });
    expect((await res.json() as { settings: { pinnedSessions: string[] } }).settings.pinnedSessions).toEqual(['s1', 's2']);
    res = await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: false });
    expect((await res.json() as { settings: { pinnedSessions: string[] } }).settings.pinnedSessions).toEqual(['s2']);
    expect(publish).toHaveBeenCalled();
  });

  it('POST /projects/:id/favorite — добавление/удаление избранного (200)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    let res = await jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: true });
    expect(res.status).toBe(200);
    expect((await res.json() as { settings: { favoriteProjects: string[] } }).settings.favoriteProjects).toEqual(['p1']);
    res = await jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: false });
    expect((await res.json() as { settings: { favoriteProjects: string[] } }).settings.favoriteProjects).toEqual([]);
  });

  it('403 — resolveUserId не резолвит пользователя (чужой/аноним)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => '' });
    const results = await Promise.all([
      app.request('/api/v2/user-settings'),
      jsonReq(app, '/api/v2/user-settings', 'PUT', { pinnedSessions: ['s1'] }),
      jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: true }),
      jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: true }),
    ]);
    for (const r of results) {
      expect(r.status).toBe(403);
      expect((await r.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }
  });

  it('400 — невалидное тело (не объект / pinned|favorite не boolean / битый JSON)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    expect((await jsonReq(app, '/api/v2/user-settings', 'PUT', 'junk')).status).toBe(400);
    expect((await jsonReq(app, '/api/v2/user-settings', 'PUT', ['a', 'b'])).status).toBe(400);
    // невалидные поля в объекте — нормализация (200, поле отброшено), не 400
    const okRes = await jsonReq(app, '/api/v2/user-settings', 'PUT', { pinnedSessions: 'not-array', treeSortMode: 'bogus' });
    expect(okRes.status).toBe(200);
    expect((await okRes.json() as { settings: unknown }).settings).toEqual({ pinnedSessions: [], favoriteProjects: [], treeSortMode: 'updated' });

    expect((await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: 'yes' })).status).toBe(400);
    expect((await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', {})).status).toBe(400);
    expect((await jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: 1 })).status).toBe(400);
    // битый JSON — 400
    const badJson = await app.request('/api/v2/user-settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
    expect(badJson.status).toBe(400);
    for (const path of ['/api/v2/sessions/s1/pin', '/api/v2/projects/p1/favorite']) {
      const bad = await app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
      expect(bad.status).toBe(400);
    }
  });

  it('дефолт resolveUserId — LOCAL_USER_ID (core standalone)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = new Hono();
    app.route('/api/v2/user-settings', createUserSettingsRoutes(mockAuth, { userSettings: repo }));
    const res = await app.request('/api/v2/user-settings');
    expect(res.status).toBe(200);
    expect(await repo.get('local')).toBeNull();
  });
});