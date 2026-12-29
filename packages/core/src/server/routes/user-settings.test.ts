/**
 * Тесты HTTP-контура per-user настроек UI (PROP-154, Ф2).
 *
 * Контракт границы — **snake_case** (как весь API v2), внутри порта/сервиса
 * документ остаётся camelCase:
 *
 * - `GET /api/v2/user-settings` → `{ settings: { pinned_sessions, favorite_projects, addon_rail_pins, tree_sort_mode } }`;
 * - `PUT /api/v2/user-settings` принимает те же snake_case поля (семантика — замена списков);
 * - `POST /projects/:id/favorite` → `{ settings: { …snake_case } }`;
 * - событие `user_settings.updated` → `{ user_id, settings: { …snake_case } }` в канал `userId`.
 *
 * Покрытие: форма ответа (snake_case + дефолты), нормализация (дедупликация,
 * потолок 500), **400 вместо молчаливого затирания** (список не массив строк,
 * `tree_sort_mode` вне enum, битый JSON, тело не объект), 403 без пользователя,
 * событие в личный канал. In-memory репозиторий — без ФС.
 */

import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { createUserSettingsRoutes } from './user-settings.js';
import { createSessionRoutes } from './sessions.js';
import { createProjectRoutes } from './projects.js';
import { MemoryUserSettingsRepository } from '../../storage/memory/user-settings.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
import { USER_SETTINGS_LIST_MAX } from '../../storage/ports/user-settings-repository.js';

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

/** Сохранённый проект для `POST /projects/:id/favorite` (проверка ресурса). */
const project = (id: string) => ({
  id,
  name: `Project ${id}`,
  ownerId: 'u1',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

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
      { load: async (id: string) => (id === 'p1' ? project('p1') : undefined) } as never,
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

interface WireBody {
  settings: {
    pinned_sessions: string[];
    favorite_projects: string[];
    addon_rail_pins: Array<{ pack: string; panel: string; side: string }>;
    tree_sort_mode: string;
  };
}

const DEFAULTS: WireBody['settings'] = {
  pinned_sessions: [],
  favorite_projects: [],
  addon_rail_pins: [],
  tree_sort_mode: 'updated',
};

describe('User Settings API Routes (PROP-154 Ф2)', () => {
  it('GET / — свой документ в snake_case: нет записи → дефолты (200, без сохранения)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    const res = await app.request('/api/v2/user-settings');
    expect(res.status).toBe(200);
    const body = (await res.json()) as WireBody;
    // Контракт границы — snake_case (camelCase в тело ответа не попадает).
    expect(body.settings).toEqual(DEFAULTS);
    // ADR-166 §5: поле пинов рейки присутствует всегда (пустой список по умолчанию).
    expect(body.settings.addon_rail_pins).toEqual([]);
    expect(body.settings).not.toHaveProperty('pinnedSessions');
    expect(body.settings).not.toHaveProperty('addonRailPins');
    expect(await repo.get('u1')).toBeNull();
  });

  it('PUT / — snake_case-тело + ответ в snake_case + событие в личный канал (channel = userId)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', {
      pinned_sessions: ['s1', 's2'],
      tree_sort_mode: 'alpha',
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as WireBody).settings).toEqual({
      pinned_sessions: ['s1', 's2'],
      favorite_projects: [],
      addon_rail_pins: [],
      tree_sort_mode: 'alpha',
    });

    // Событие: канал = userId, payload — snake_case (UI читает именно так).
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![0]).toBe('u1');
    expect(publish.mock.calls[0]![1]).toBe('user_settings.updated');
    expect(publish.mock.calls[0]![2]).toEqual({
      user_id: 'u1',
      settings: {
        pinned_sessions: ['s1', 's2'],
        favorite_projects: [],
        addon_rail_pins: [],
        tree_sort_mode: 'alpha',
      },
    });

    // Повторный PUT — замена списков: отсутствующий список в теле → [] (не «сохранить старый»).
    const res2 = await jsonReq(app, '/api/v2/user-settings', 'PUT', { favorite_projects: ['p1'] });
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as WireBody).settings).toEqual({
      pinned_sessions: [],
      favorite_projects: ['p1'],
      addon_rail_pins: [],
      tree_sort_mode: 'alpha',
    });
  });

  it('PUT / — addon_rail_pins: сохранение пинов, замена на [] при отсутствии поля, событие несёт пины', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    const pins = [
      { pack: 'synth-media', panel: 'drafts', side: 'left' },
      { pack: '@itphx/synth-slides', panel: 'deck-view', side: 'none' },
    ];
    const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', {
      pinned_sessions: ['s1'],
      addon_rail_pins: pins,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as WireBody).settings).toEqual({
      pinned_sessions: ['s1'],
      favorite_projects: [],
      addon_rail_pins: pins,
      tree_sort_mode: 'updated',
    });
    // Событие в личный канал — та же wire-форма с пинами.
    const payload = publish.mock.calls[0]![2] as { user_id: string; settings: WireBody['settings'] };
    expect(payload.settings.addon_rail_pins).toEqual(pins);

    // GET отдаёт сохранённые пины.
    const got = (await (await app.request('/api/v2/user-settings')).json()) as WireBody;
    expect(got.settings.addon_rail_pins).toEqual(pins);

    // PUT без addon_rail_pins — замена на [] (как у списков).
    const res2 = await jsonReq(app, '/api/v2/user-settings', 'PUT', { pinned_sessions: ['s1'] });
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as WireBody).settings.addon_rail_pins).toEqual([]);
  });

  it('PUT / — addon_rail_pins: невалидные pack/panel/side → 400 VALIDATION_ERROR, документ не записан', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    const invalid: unknown[] = [
      'not-array',
      null,
      {},
      [null],
      ['synth-media'],
      [{ pack: 'Synth Media', panel: 'drafts', side: 'left' }],
      [{ pack: 'synth-media', panel: 'Drafts', side: 'left' }],
      [{ pack: 'synth-media', panel: '-bad', side: 'left' }],
      [{ pack: 'synth-media', panel: 'drafts', side: 'top' }],
      [{ pack: 'synth-media', panel: 'drafts' }],
      [{ panel: 'drafts', side: 'left' }],
      [{ pack: 42, panel: 'drafts', side: 'left' }],
    ];
    for (const value of invalid) {
      const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', { addon_rail_pins: value });
      expect(res.status, JSON.stringify(value)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
    expect(await repo.get('u1')).toBeNull();
    expect(publish).not.toHaveBeenCalled();
  });

  it('PUT / — addon_rail_pins: дубликаты по pack+panel обрезаются (первая побеждает), потолок 500', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', {
      addon_rail_pins: [
        { pack: 'synth-media', panel: 'drafts', side: 'left' },
        { pack: 'synth-media', panel: 'drafts', side: 'right' },
        { pack: 'synth-media', panel: 'queue', side: 'right' },
      ],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as WireBody).settings.addon_rail_pins).toEqual([
      { pack: 'synth-media', panel: 'drafts', side: 'left' },
      { pack: 'synth-media', panel: 'queue', side: 'right' },
    ]);

    const longList = Array.from({ length: USER_SETTINGS_LIST_MAX + 20 }, (_, i) => ({
      pack: 'synth-media',
      panel: `p-${i}`,
      side: 'left',
    }));
    const res2 = await jsonReq(app, '/api/v2/user-settings', 'PUT', { addon_rail_pins: longList });
    expect(res2.status).toBe(200);
    const pins2 = ((await res2.json()) as WireBody).settings.addon_rail_pins;
    expect(pins2).toHaveLength(USER_SETTINGS_LIST_MAX);
    expect(new Set(pins2.map((p) => `${p.pack}+${p.panel}`)).size).toBe(USER_SETTINGS_LIST_MAX);
  });

  it('PUT / — нормализация валидных списков: дубликаты обрезаются, потолок 500', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', {
      pinned_sessions: ['s1', 's2', 's1', 's3', 's2'],
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as WireBody).settings.pinned_sessions).toEqual(['s1', 's2', 's3']);

    const longList = Array.from({ length: USER_SETTINGS_LIST_MAX + 50 }, (_, i) => `s${i}`);
    const res2 = await jsonReq(app, '/api/v2/user-settings', 'PUT', { pinned_sessions: longList });
    const body2 = (await res2.json()) as WireBody;
    expect(body2.settings.pinned_sessions).toHaveLength(USER_SETTINGS_LIST_MAX);
    expect(new Set(body2.settings.pinned_sessions).size).toBe(USER_SETTINGS_LIST_MAX);
  });

  it('PUT / — 400 вместо молчаливого затирания (список не массив строк, режим вне enum, тело не объект)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });

    // Список присутствует, но это не массив строк → 400 (раньше поле молча
    // отбрасывалось, и PUT затирал список в []).
    for (const body of [
      { pinned_sessions: 'not-array' },
      { pinned_sessions: [1, 2] },
      { pinned_sessions: null },
      { favorite_projects: { a: 'b' } },
      { favorite_projects: ['p1', 42] },
    ]) {
      const res = await jsonReq(app, '/api/v2/user-settings', 'PUT', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }

    // Режим сортировки вне enum → 400.
    const badMode = await jsonReq(app, '/api/v2/user-settings', 'PUT', { tree_sort_mode: 'bogus' });
    expect(badMode.status).toBe(400);

    // Тело не объект / битый JSON → 400.
    expect((await jsonReq(app, '/api/v2/user-settings', 'PUT', 'junk')).status).toBe(400);
    expect((await jsonReq(app, '/api/v2/user-settings', 'PUT', ['a', 'b'])).status).toBe(400);
    const badJson = await app.request('/api/v2/user-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(badJson.status).toBe(400);

    // Ни одна невалидная попытка не записала документ и не опубликовала событие.
    expect(await repo.get('u1')).toBeNull();
    expect(publish).not.toHaveBeenCalled();

    // Пустой объект — валиден: замена списков на [] (не 400).
    const empty = await jsonReq(app, '/api/v2/user-settings', 'PUT', {});
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as WireBody).settings).toEqual(DEFAULTS);
  });

  it('POST /sessions/:id/pin — добавление/снятие закрепления в snake_case (200)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    let res = await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as WireBody).settings).toEqual({ ...DEFAULTS, pinned_sessions: ['s1'] });
    res = await jsonReq(app, '/api/v2/sessions/s2/pin', 'POST', { pinned: true });
    expect(((await res.json()) as WireBody).settings.pinned_sessions).toEqual(['s1', 's2']);
    res = await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: false });
    expect(((await res.json()) as WireBody).settings.pinned_sessions).toEqual(['s2']);
    expect(publish).toHaveBeenCalled();
  });

  it('POST /projects/:id/favorite — toggle «Избранного» в snake_case (200) + событие', async () => {
    const repo = new MemoryUserSettingsRepository();
    const publish = vi.fn();
    const app = makeApp(repo, { resolveUserId: () => 'u1', eventBus: { publish } });
    let res = await jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as WireBody).settings.favorite_projects).toEqual(['p1']);
    res = await jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: false });
    expect(((await res.json()) as WireBody).settings.favorite_projects).toEqual([]);
    // Payload события — тот же snake_case, что у HTTP-ответа.
    const lastPayload = publish.mock.calls[publish.mock.calls.length - 1]![2] as {
      user_id: string;
      settings: WireBody['settings'];
    };
    expect(lastPayload.user_id).toBe('u1');
    expect(lastPayload.settings).toEqual(DEFAULTS);
  });

  it('403 — resolveUserId не резолвит пользователя (чужой/аноним)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => '' });
    const results = await Promise.all([
      app.request('/api/v2/user-settings'),
      jsonReq(app, '/api/v2/user-settings', 'PUT', { pinned_sessions: ['s1'] }),
      jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: true }),
      jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: true }),
    ]);
    for (const r of results) {
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }
  });

  it('400 — pin/favorite: невалидное тело (не boolean / битый JSON)', async () => {
    const repo = new MemoryUserSettingsRepository();
    const app = makeApp(repo, { resolveUserId: () => 'u1' });
    expect((await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', { pinned: 'yes' })).status).toBe(400);
    expect((await jsonReq(app, '/api/v2/sessions/s1/pin', 'POST', {})).status).toBe(400);
    expect((await jsonReq(app, '/api/v2/projects/p1/favorite', 'POST', { favorite: 1 })).status).toBe(400);
    for (const path of ['/api/v2/sessions/s1/pin', '/api/v2/projects/p1/favorite']) {
      const bad = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not json',
      });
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
