/**
 * Счётчики сессий проекта в DTO (`main_session_count`/`archived_session_count`).
 *
 * Дефект живого инстанса: счётчики приклеивались **только** в сводке списка
 * (`GET /projects`), а UI перечитывает **деталь** на каждое `project.updated` и
 * кладёт её в стор. Без полей в детали бейдж группы в дереве «схлопывался» до
 * числа уже загруженных строк (84 → 10), и итог «все 84» не рисовался вовсе.
 *
 * Здесь проверяется серверная сторона контракта: числа есть в детали и в
 * ответах мутаций, совпадают с листингом и не считают саб-агентские сессии.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { createProjectRoutes } from './projects.js';
import type { ProjectRoutesOptions } from './projects.js';
import { ProjectStore } from '../../storage/project-store.js';
import type { AuthKit } from '../../auth/local.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

describe('Project API Routes — счётчики сессий проекта в DTO (ADR-154)', () => {
  let tmpDir: string;
  let store: ProjectStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-projects-counts-'));
    store = new ProjectStore({ dataDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function header(user: string): Record<string, string> {
    return { Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' };
  }

  function makeApp(opts: ProjectRoutesOptions): Hono {
    const app = new Hono();
    app.route('/api/v2/projects', createProjectRoutes(createMockAuth(), store, undefined, opts));
    return app;
  }

  /** userId из заголовка; canManage/canEditContent — только владелец. */
  function ownerRbac(): ProjectRoutesOptions {
    return {
      getCurrentUserId: (c: Context) => /^Bearer (.+)$/.exec(c.req.header('Authorization') ?? '')?.[1] ?? '',
      canManage: (_c, project, userId) => project.ownerId === userId,
      canEditContent: (_c, project, userId) => project.ownerId === userId,
    };
  }

  async function seedOwner(name = 'P'): Promise<string> {
    const project = store.create(name, 'owner');
    await store.save(project);
    return project.id;
  }

  it('GET /:id: деталь проекта несёт те же счётчики сессий, что и листинг', async () => {
    const id = await seedOwner('Detail');
    const otherId = await seedOwner('Other');
    // Проект без сессий: карта посчитана — оба поля есть и равны нулю (не «поля нет»).
    const emptyId = await seedOwner('Empty');
    const listSessions = vi.fn().mockResolvedValue([
      { id: 'd1', projectId: id, sessionOrigin: 'user' },
      { id: 'd2', projectId: id, sessionOrigin: 'fork' },
      // Саб-агентская в счёт основных не входит ни в детали, ни в списке.
      { id: 'd3', projectId: id, sessionOrigin: 'subagent' },
      { id: 'd4', projectId: id, sessionOrigin: 'user', archivedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'd5', projectId: otherId, sessionOrigin: 'user' },
      // Сессия без проекта не адресует ни один проект.
      { id: 'd6', sessionOrigin: 'user' },
    ]);
    const app = makeApp({ ...ownerRbac(), sessionManager: { listSessions } });

    const detailRes = await app.request(`/api/v2/projects/${id}`, { headers: header('owner') });
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json() as {
      main_session_count?: number;
      archived_session_count?: number;
      plan?: unknown;
    };
    // Два основных активных (d1, d2) и одна архивная (d4); саб-агент — нет.
    expect(detail.main_session_count).toBe(2);
    expect(detail.archived_session_count).toBe(1);
    // Деталь остаётся деталью (`plan` на месте) — поля только аддитивные.
    expect('plan' in detail).toBe(true);

    // Числа детали и листинга не разъезжаются: это один и тот же шов счёта.
    const listRes = await app.request('/api/v2/projects', { headers: header('owner') });
    expect(listRes.status).toBe(200);
    const list = await listRes.json() as {
      projects: Array<{ id: string; main_session_count?: number; archived_session_count?: number }>;
    };
    const listed = new Map(list.projects.map((p) => [p.id, p]));
    expect(listed.get(id)!.main_session_count).toBe(detail.main_session_count);
    expect(listed.get(id)!.archived_session_count).toBe(detail.archived_session_count);
    // Соседний проект считает свои сессии сам (d5), счёт не «протекает».
    expect(listed.get(otherId)!.main_session_count).toBe(1);
    expect(listed.get(otherId)!.archived_session_count).toBe(0);

    // Фолбэк счётчика — 0, а не отсутствие полей: проект без сессий читается
    // одинаково и в списке, и в детали.
    const emptyDetail = await app.request(`/api/v2/projects/${emptyId}`, { headers: header('owner') });
    const empty = await emptyDetail.json() as {
      main_session_count?: number;
      archived_session_count?: number;
    };
    expect(empty.main_session_count).toBe(0);
    expect(empty.archived_session_count).toBe(0);

    // По-прежнему один лёгкий листинг метаданных на запрос (без историй).
    expect(listSessions).toHaveBeenCalledWith({}, { includeArchived: true });
  });

  it('GET /:id: без sessionManager счётчиков в детали нет (как в сводке списка)', async () => {
    const app = makeApp(ownerRbac());
    const id = await seedOwner('NoCounters');

    const res = await app.request(`/api/v2/projects/${id}`, { headers: header('owner') });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    // «Счётчики не посчитались» — полей нет вовсе (не ложный 0).
    expect('main_session_count' in body).toBe(false);
    expect('archived_session_count' in body).toBe(false);
  });

  it('PUT /:id: ответ мутации тоже несёт счётчики (UI обновляет запись из него)', async () => {
    const id = await seedOwner('Mutate');
    const listSessions = vi.fn().mockResolvedValue([
      { id: 'm1', projectId: id, sessionOrigin: 'user' },
      { id: 'm2', projectId: id, sessionOrigin: 'user', archivedAt: '2026-01-01T00:00:00.000Z' },
    ]);
    const app = makeApp({ ...ownerRbac(), sessionManager: { listSessions } });

    const res = await app.request(`/api/v2/projects/${id}`, {
      method: 'PUT', headers: header('owner'), body: JSON.stringify({ name: 'Переименован' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      name: string;
      main_session_count?: number;
      archived_session_count?: number;
    };
    expect(body.name).toBe('Переименован');
    expect(body.main_session_count).toBe(1);
    expect(body.archived_session_count).toBe(1);
  });
});
