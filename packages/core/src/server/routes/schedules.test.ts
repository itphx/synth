import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { RouteDecision, ScheduleInput, SynthEvent } from '@itphx/synth-shared';
import { createSchedulerRoutes } from './schedules.js';
import type { SchedulerRoutesAuth, SchedulerRoutesOptions } from './schedules.js';
import { ScheduleStore } from '../../storage/schedule-store.js';
import { JobStore } from '../../storage/job-store.js';
import { SchedulerService } from '../../engine/scheduler/scheduler.js';
import type { EventIngestInput, EventIngress } from '../../engine/events/ingest.js';

const auth = {
  requireAuth: async (_c: Context, next: Next) => {
    await next();
  },
} as unknown as SchedulerRoutesAuth;

/**
 * PROP-141: резолвер «сессия → проект» (composition root). Все сессии теста
 * принадлежат проекту `proj_1`.
 */
const resolveSessionProject = async (): Promise<string | undefined> => 'proj_1';

function makeIngress() {
  const ingest = vi.fn(async (input: EventIngestInput) => ({
    event: { source: input.source, type: input.type, dedupKey: input.dedupKey } as SynthEvent,
    decision: { kind: 'bound', sessionId: 's1' } as RouteDecision,
    session: null,
  }));
  return { ingress: { ingest } as unknown as EventIngress, ingest };
}

describe('Schedules API Routes (ADR-051 / ADR-089)', () => {
  let tmpDir: string;
  let store: ScheduleStore;
  let jobStore: JobStore;
  let scheduler: SchedulerService;
  let ingest: ReturnType<typeof makeIngress>['ingest'];

  const makeApp = (
    writeGuard: MiddlewareHandler = auth.requireAuth as unknown as MiddlewareHandler,
    runGuard?: MiddlewareHandler,
    extraOpts: Partial<SchedulerRoutesOptions> = {},
  ) => {
    const app = new Hono();
    app.route(
      '/api/v2/schedules',
      createSchedulerRoutes(
        auth,
        { scheduleStore: store, scheduler, jobStore },
        // PROP-141: проект расписания выводится из цели; у `bound`/`queue` —
        // проект сессии-цели (резолвер даёт composition root).
        { writeGuard, runGuard, resolveSessionProject, ...extraOpts },
      ),
    );
    return app;
  };

  const json = (method: string, body: unknown) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-sched-routes-'));
    store = new ScheduleStore({ dataDir: tmpDir });
    jobStore = new JobStore({ dataDir: tmpDir });
    const mock = makeIngress();
    ingest = mock.ingest;
    scheduler = new SchedulerService({
      scheduleStore: store,
      ingress: mock.ingress,
      jobStore,
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
  });

  afterEach(async () => {
    scheduler.stop();
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('GET / — пустой список и после создания', async () => {
    const app = makeApp();
    const empty = await app.request('/api/v2/schedules');
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { schedules: unknown[] }).schedules).toEqual([]);

    await store.create({ name: 'x', enabled: true, projectId: 'proj_1', every: '1h', target: { mode: 'bound', sessionId: 's1' } });
    const list = await app.request('/api/v2/schedules');
    expect(((await list.json()) as { schedules: unknown[] }).schedules).toHaveLength(1);
  });

  it('POST / — 201 и вычисленный nextRunAt (every)', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'job', every: '1h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { schedule: { id: string; enabled: boolean; nextRunAt?: string } };
    expect(body.schedule.id.startsWith('sch_')).toBe(true);
    expect(body.schedule.enabled).toBe(true);
    expect(body.schedule.nextRunAt).toBe('2026-01-01T01:00:00.000Z');
  });

  it('POST / — 201 с cron', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'c', cron: '*/5 * * * *', target: { mode: 'queue', sessionId: 'o1' } }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { schedule: { nextRunAt?: string } };
    expect(body.schedule.nextRunAt).toBe('2026-01-01T00:05:00.000Z');
  });

  it('POST / — не задан ни cron, ни every → 400 VALIDATION_ERROR', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'x', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('POST / — заданы оба cron и every → 400', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', {
        name: 'x',
        cron: '* * * * *',
        every: '1h',
        target: { mode: 'bound', sessionId: 's1' },
      }),
    );
    expect(res.status).toBe(400);
  });

  it('POST / — некорректное cron-выражение → 400', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'x', cron: 'not-a-cron', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(400);
  });

  it('POST / — некорректный интервал → 400', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'x', every: '1w', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(400);
  });

  it('POST / — невалидный target → 400', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'x', every: '1h', target: { mode: 'bound' } }),
    );
    expect(res.status).toBe(400);
  });

  it('POST / — не-JSON тело → 400', async () => {
    const app = makeApp();
    const res = await app.request('/api/v2/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    });
    expect(res.status).toBe(400);
  });

  it('PUT /:id — обновление и 404 для неизвестного', async () => {
    const app = makeApp();
    const created = await store.create({
      name: 'old',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });

    const res = await app.request(
      `/api/v2/schedules/${created.id}`,
      json('PUT', { name: 'new', enabled: false, every: '30m', target: { mode: 'bound', sessionId: 's2' } }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schedule: { name: string; enabled: boolean } };
    expect(body.schedule.name).toBe('new');
    expect(body.schedule.enabled).toBe(false);

    const missing = await app.request(
      '/api/v2/schedules/sch_missing',
      json('PUT', { name: 'x', every: '1h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(missing.status).toBe(404);
  });

  it('PUT /:id — смена триггера cron → every очищает cron, nextRunAt по интервалу, повтор идемпотентен', async () => {
    const app = makeApp();
    const created = await store.create({
      name: 'switch',
      enabled: true,
      projectId: 'proj_1',
      cron: '0 9 * * *',
      target: { mode: 'bound', sessionId: 's1' },
    });
    const body = { name: 'switch', every: '30m', target: { mode: 'bound', sessionId: 's1' } };

    const res = await app.request(`/api/v2/schedules/${created.id}`, json('PUT', body));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      schedule: { cron?: string; every?: string; nextRunAt?: string };
    };
    expect(payload.schedule.cron).toBeUndefined();
    expect(payload.schedule.every).toBe('30m');
    // SchedulerService в тесте зафиксирован на 2026-01-01T00:00:00Z.
    expect(payload.schedule.nextRunAt).toBe('2026-01-01T00:30:00.000Z');

    const stored = await store.get(created.id);
    expect(stored?.cron).toBeUndefined();
    expect(stored?.every).toBe('30m');

    // Повтор того же тела — идемпотентно (старый cron не воскресает).
    const again = await app.request(`/api/v2/schedules/${created.id}`, json('PUT', body));
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as {
      schedule: { cron?: string; every?: string; nextRunAt?: string };
    };
    expect(againBody.schedule.cron).toBeUndefined();
    expect(againBody.schedule.every).toBe('30m');
    expect(againBody.schedule.nextRunAt).toBe(payload.schedule.nextRunAt);
  });

  it('DELETE /:id — 204 затем 404', async () => {
    const app = makeApp();
    const created = await store.create({
      name: 'del',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });

    expect((await app.request(`/api/v2/schedules/${created.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/v2/schedules/${created.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('POST /:id/run — принудительный запуск; 404 для неизвестного', async () => {
    const app = makeApp();
    const created = await store.create({
      name: 'run',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });

    const res = await app.request(`/api/v2/schedules/${created.id}/run`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schedule: { lastStatus?: string } };
    expect(body.schedule.lastStatus).toBe('ok');
    expect(ingest).toHaveBeenCalledTimes(1);

    const missing = await app.request('/api/v2/schedules/sch_missing/run', { method: 'POST' });
    expect(missing.status).toBe(404);
  });

  it('writeGuard применяется к мутациям', async () => {
    const deny = async (c: Context) => c.json({ error: { code: 'FORBIDDEN' } }, 403);
    const app = makeApp(deny as never);
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'x', every: '1h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(403);
  });

  it('GET /:id/jobs — история срабатываний; 404 для неизвестного', async () => {
    const app = makeApp();
    const created = await store.create({
      name: 'j',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });

    const empty = await app.request(`/api/v2/schedules/${created.id}/jobs`);
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { jobs: unknown[] }).jobs).toEqual([]);

    await app.request(`/api/v2/schedules/${created.id}/run`, { method: 'POST' });
    const jobsRes = await app.request(`/api/v2/schedules/${created.id}/jobs?limit=10`);
    expect(jobsRes.status).toBe(200);
    const jobs = ((await jobsRes.json()) as { jobs: { trigger: string; status: string }[] }).jobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ trigger: 'manual', status: 'ok' });

    const missing = await app.request('/api/v2/schedules/sch_missing/jobs');
    expect(missing.status).toBe(404);
  });

  it('GET /:id/jobs без jobStore → пустой список', async () => {
    const created = await store.create({
      name: 'j2',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });
    const app = new Hono();
    app.route(
      '/api/v2/schedules',
      createSchedulerRoutes(auth, { scheduleStore: store, scheduler }, { resolveSessionProject }),
    );
    const res = await app.request(`/api/v2/schedules/${created.id}/jobs`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { jobs: unknown[] }).jobs).toEqual([]);
  });

  it('runGuard применяется к POST /:id/run (независимо от writeGuard)', async () => {
    const deny = async (c: Context) => c.json({ error: { code: 'FORBIDDEN' } }, 403);
    const app = makeApp(auth.requireAuth as unknown as MiddlewareHandler, deny as never);
    const created = await store.create({
      name: 'g',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });

    // writeGuard на создание проходит, runGuard на запуск — нет.
    const createRes = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'y', every: '1h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(createRes.status).toBe(201);

    const runRes = await app.request(`/api/v2/schedules/${created.id}/run`, { method: 'POST' });
    expect(runRes.status).toBe(403);
  });

  it('POST / — цель pipeline: 201 (ADR-101)', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', {
        name: 'pl',
        every: '1h',
        target: {
          mode: 'pipeline',
          projectId: 'proj_1',
          pipelineId: 'pl_1',
          version: 2,
          payload: { sessionId: 'ses_1' },
        },
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      schedule: { target: { mode: string; projectId: string; pipelineId: string; version: number } };
    };
    expect(body.schedule.target).toEqual({
      mode: 'pipeline',
      projectId: 'proj_1',
      pipelineId: 'pl_1',
      version: 2,
      payload: { sessionId: 'ses_1' },
    });
  });

  it('POST / — цель pipeline с пустым pipelineId → 400', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', {
        name: 'pl',
        every: '1h',
        target: { mode: 'pipeline', projectId: 'proj_1', pipelineId: '' },
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('POST / — цель pipeline без projectId → 400', async () => {
    const app = makeApp();
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', {
        name: 'pl',
        every: '1h',
        target: { mode: 'pipeline', pipelineId: 'pl_1' },
      }),
    );
    expect(res.status).toBe(400);
  });

  it('проектная проекция service-key: цель pipeline на чужом проекте → 403 PROJECT_FORBIDDEN', async () => {
    const app = new Hono();
    // Симуляция service-key с проекльной проекцией (ADR-052).
    app.use(
      '*',
      createMiddleware(async (c, next) => {
        c.set('serviceKey' as never, {
          keyId: 'svk_1',
          label: 'installer',
          roles: [],
          scopes: ['schedules:read', 'schedules:write'],
          allowedProjects: ['proj_allowed'],
        } as never);
        await next();
      }),
    );
    app.route(
      '/api/v2/schedules',
      createSchedulerRoutes(
        auth,
        { scheduleStore: store, scheduler, jobStore },
        { resolveSessionProject },
      ),
    );

    const foreign = await app.request(
      '/api/v2/schedules',
      json('POST', {
        name: 'pl',
        every: '1h',
        target: { mode: 'pipeline', projectId: 'proj_foreign', pipelineId: 'pl_1' },
      }),
    );
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: { code: string } }).error.code).toBe('PROJECT_FORBIDDEN');

    const allowed = await app.request(
      '/api/v2/schedules',
      json('POST', {
        name: 'pl',
        every: '1h',
        target: { mode: 'pipeline', projectId: 'proj_allowed', pipelineId: 'pl_1' },
      }),
    );
    expect(allowed.status).toBe(201);
  });

  // ── Фильтры и скоуп списка (PROP-141, этап 5 B-1) ─────────────────────────

  /** Расписание в реестре (без HTTP) — фикстура фильтров/скоупа. */
  const seed = async (
    name: string,
    target: ScheduleInput['target'],
    extra: Partial<ScheduleInput> = {},
  ) =>
    store.create({
      name,
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target,
      ...extra,
    });

  const names = async (res: Response): Promise<string[]> => {
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schedules: { name: string }[] };
    return body.schedules.map((schedule) => schedule.name);
  };

  it('GET / — фильтр sessionId (цель bound/queue)', async () => {
    const app = makeApp();
    await seed('bound', { mode: 'bound', sessionId: 's1' });
    await seed('queue', { mode: 'queue', sessionId: 's2' });
    await seed('ephemeral', { mode: 'ephemeral', project: 'proj_1' });

    expect(await names(await app.request('/api/v2/schedules?sessionId=s2'))).toEqual(['queue']);
    expect(await names(await app.request('/api/v2/schedules?sessionId=s1'))).toEqual(['bound']);
  });

  it('GET / — фильтр projectId', async () => {
    const app = makeApp();
    await seed('in-1', { mode: 'bound', sessionId: 's1' }, { projectId: 'proj_1' });
    await seed('in-2', { mode: 'bound', sessionId: 's2' }, { projectId: 'proj_2' });

    expect(await names(await app.request('/api/v2/schedules?projectId=proj_2'))).toEqual(['in-2']);
    expect(await names(await app.request('/api/v2/schedules?projectId=proj_none'))).toEqual([]);
  });

  it('GET / — фильтры enabled и status', async () => {
    const app = makeApp();
    await seed('on', { mode: 'bound', sessionId: 's1' });
    const off = await seed('off', { mode: 'bound', sessionId: 's2' }, { enabled: false });
    await store.markRun(off.id, { at: '2026-01-01T00:00:00.000Z', status: 'error' });

    expect(await names(await app.request('/api/v2/schedules?enabled=true'))).toEqual(['on']);
    expect(await names(await app.request('/api/v2/schedules?enabled=false'))).toEqual(['off']);
    expect(await names(await app.request('/api/v2/schedules?status=error'))).toEqual(['off']);
    expect(await names(await app.request('/api/v2/schedules?status=ok'))).toEqual([]);
  });

  it('GET / — невалидный фильтр → 400 VALIDATION_ERROR', async () => {
    const app = makeApp();
    for (const query of ['sessionId=', 'projectId=', 'enabled=maybe', 'status=unknown']) {
      const res = await app.request(`/api/v2/schedules?${query}`);
      expect(res.status, query).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('GET / — без опции скоупа список не ограничен (прежнее поведение)', async () => {
    const app = makeApp();
    await seed('in-1', { mode: 'bound', sessionId: 's1' }, { projectId: 'proj_1' });
    await seed('in-2', { mode: 'bound', sessionId: 's2' }, { projectId: 'proj_2' });

    // Скоупа нет — видны все расписания инстанса (core/standalone).
    expect((await names(await app.request('/api/v2/schedules'))).sort()).toEqual(['in-1', 'in-2']);
  });

  it('GET / — listVisibleProjectIds: чужие расписания не раскрываются, свои — видны', async () => {
    await seed('visible', { mode: 'bound', sessionId: 's1' }, { projectId: 'proj_1' });
    await seed('foreign', { mode: 'bound', sessionId: 's2' }, { projectId: 'proj_2' });
    await seed('own', { mode: 'bound', sessionId: 's3' }, { projectId: 'proj_2', ownerId: 'u-1' });

    const scoped = new Hono();
    scoped.use('*', async (c, next) => {
      c.set('user' as never, { id: 'u-1' } as never);
      await next();
    });
    scoped.route(
      '/api/v2/schedules',
      createSchedulerRoutes(
        auth,
        { scheduleStore: store, scheduler, jobStore },
        { resolveSessionProject, listVisibleProjectIds: async () => ['proj_1'] },
      ),
    );

    // Видны расписание видимого проекта и собственное; чужое — нет.
    expect((await names(await scoped.request('/api/v2/schedules'))).sort()).toEqual([
      'own',
      'visible',
    ]);
  });

  it('GET / — listVisibleProjectIds: null — все расписания (ADMIN/LEAD)', async () => {
    await seed('in-1', { mode: 'bound', sessionId: 's1' }, { projectId: 'proj_1' });
    await seed('in-2', { mode: 'bound', sessionId: 's2' }, { projectId: 'proj_2' });

    const scoped = new Hono();
    scoped.route(
      '/api/v2/schedules',
      createSchedulerRoutes(
        auth,
        { scheduleStore: store, scheduler, jobStore },
        { resolveSessionProject, listVisibleProjectIds: async () => null },
      ),
    );

    expect((await names(await scoped.request('/api/v2/schedules'))).sort()).toEqual(['in-1', 'in-2']);
  });

  // PROP-154: архив проекта/сессии — read-only: расписание не создаётся и не мутируется.
  it('PROP-154: POST / в архивном проекте → 409 PROJECT_ARCHIVED', async () => {
    const projectStore = {
      load: async (id: string) => (id === 'proj_1' ? { archivedAt: '2026-01-01T00:00:00Z' } : null),
    };
    const app = makeApp(undefined, undefined, { projectStore });
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'job', every: '1h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    expect(await store.list()).toHaveLength(0);
  });

  it('PROP-154: POST / с архивной сессией-целью → 409 SESSION_ARCHIVED', async () => {
    const sessions = {
      getSessionMeta: async (id: string) => (id === 's1' ? { archivedAt: '2026-01-01T00:00:00Z' } : null),
    };
    const app = makeApp(undefined, undefined, { sessions });
    const res = await app.request(
      '/api/v2/schedules',
      json('POST', { name: 'job', every: '1h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('SESSION_ARCHIVED');
    expect(await store.list()).toHaveLength(0);
  });

  it('PROP-154: PUT/DELETE/run расписания архивного проекта → 409, запись не меняется', async () => {
    const schedule = await store.create({
      name: 'target',
      enabled: true,
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });
    const projectStore = {
      load: async (id: string) => (id === 'proj_1' ? { archivedAt: '2026-01-01T00:00:00Z' } : null),
    };
    const app = makeApp(undefined, undefined, { projectStore });
    const put = await app.request(
      `/api/v2/schedules/${schedule.id}`,
      json('PUT', { name: 'взлом', every: '2h', target: { mode: 'bound', sessionId: 's1' } }),
    );
    expect(put.status).toBe(409);
    expect(((await put.json()) as { error: { code: string } }).error.code).toBe('PROJECT_ARCHIVED');
    const run = await app.request(`/api/v2/schedules/${schedule.id}/run`, { method: 'POST' });
    expect(run.status).toBe(409);
    expect(ingest).not.toHaveBeenCalled();
    const del = await app.request(`/api/v2/schedules/${schedule.id}`, { method: 'DELETE' });
    expect(del.status).toBe(409);
    const saved = await store.get(schedule.id);
    expect(saved?.name).toBe('target');
    expect(saved?.every).toBe('1h');
  });
});
