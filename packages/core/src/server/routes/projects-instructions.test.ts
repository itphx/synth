/**
 * Проектные лимиты инструкций — `/api/v2/projects/:id/instructions`.
 *
 * Контракт (согласован с UI):
 *  - `GET` — эффективные лимиты проекта, сохранённый проектный патч, база
 *    инстанса и источник;
 *  - `PUT` — частичный патч проектного слоя (`null` снимает поле);
 *  - `DELETE` — снять проектный слой целиком.
 *
 * Проверяется контракт, а не реализация резолвера:
 *  - приоритет **проект > runtime инстанса > config.yaml > дефолт схемы**;
 *  - `totalMaxChars` проект **не** перекрывает (поле инстансное) — попытка
 *    передать его в теле даёт 400 (схема strict);
 *  - `null` сбрасывает поле, отсутствующее поле значение не меняет;
 *  - права: чтение — `canRead`, запись — `canEditContent` (инвариант 21);
 *  - аудит `scope:'instructions'`, `action:'update'|'reset'`, `source:'project'`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { SecurityAuditEntry } from '@itphx/synth-shared';
import { createProjectInstructionsRoutes } from './projects-instructions.js';
import type { ProjectInstructionsView } from './projects-instructions.js';
import { ProjectStore } from '../../storage/project-store.js';
import { createLiveInstructionsLimits } from '../../storage/runtime-settings.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { AuthKit } from '../../auth/local.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/** Аудит-приёмник: копит записи в памяти. */
function createAudit(): SecurityAuditRepository & { entries: SecurityAuditEntry[] } {
  const entries: SecurityAuditEntry[] = [];
  return {
    entries,
    async append(entry: SecurityAuditEntry) {
      entries.push(entry);
    },
    async list() {
      return entries;
    },
    async prune() {
      return 0;
    },
  } as unknown as SecurityAuditRepository & { entries: SecurityAuditEntry[] };
}

interface AppOptions {
  canRead?: boolean;
  canEditContent?: boolean;
  audit?: SecurityAuditRepository;
  /** База инстанса (config.yaml) — без runtime-слоя. */
  config?: { maxChars?: number; lazyMaxChars?: number };
  /** Runtime-патч инстанса (settings.json/PG). */
  runtime?: { maxChars?: number; lazyMaxChars?: number };
}

describe('routes/projects: проектные лимиты инструкций', () => {
  let tmpDir: string;
  let store: ProjectStore;
  let app: Hono;
  let projectId: string;

  function createApp(options: AppOptions = {}): Hono {
    const live = createLiveInstructionsLimits({
      config: options.config,
      runtime: options.runtime,
    });
    const routes = new Hono();
    routes.route('/api/v2/projects', createProjectInstructionsRoutes(
      createMockAuth(),
      store,
      { live, ...(options.audit ? { securityAudit: options.audit } : {}) },
      {
        ...(options.canRead === false ? { canRead: () => false } : {}),
        ...(options.canEditContent === false ? { canEditContent: () => false } : {}),
      },
    ));
    return routes;
  }

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-project-instructions-'));
    store = new ProjectStore({ dataDir: tmpDir });
    const project = store.create('P', 'local');
    await store.save(project);
    projectId = project.id;
    app = createApp();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const json = { 'Content-Type': 'application/json' };

  async function get(target: Hono = app, id = projectId): Promise<Response> {
    return target.request(`/api/v2/projects/${id}/instructions`);
  }

  async function put(limits: unknown, target: Hono = app, id = projectId): Promise<Response> {
    return target.request(`/api/v2/projects/${id}/instructions`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ limits }),
    });
  }

  async function del(target: Hono = app, id = projectId): Promise<Response> {
    return target.request(`/api/v2/projects/${id}/instructions`, { method: 'DELETE' });
  }

  async function body(res: Response): Promise<ProjectInstructionsView> {
    return (await res.json()) as ProjectInstructionsView;
  }

  it('GET: без проектного слоя — дефолты схемы, источник default', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({
      limits: { maxChars: 10_000, lazyMaxChars: 3_000 },
      saved: null,
      defaults: { maxChars: 10_000, lazyMaxChars: 3_000 },
      source: 'default',
      restartRequired: false,
    });
  });

  it('GET: база инстанса (runtime) видна в defaults, источник runtime', async () => {
    const target = createApp({ runtime: { maxChars: 50_000, lazyMaxChars: 15_000 } });
    const res = await get(target);
    expect(await body(res)).toMatchObject({
      limits: { maxChars: 50_000, lazyMaxChars: 15_000 },
      defaults: { maxChars: 50_000, lazyMaxChars: 15_000 },
      source: 'runtime',
    });
  });

  it('PUT: проектный слой перебивает инстанс, источник project', async () => {
    const target = createApp({ runtime: { maxChars: 50_000, lazyMaxChars: 15_000 } });
    const res = await put({ maxChars: 60_000, lazyMaxChars: 20_000 }, target);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({
      limits: { maxChars: 60_000, lazyMaxChars: 20_000 },
      saved: { maxChars: 60_000, lazyMaxChars: 20_000 },
      defaults: { maxChars: 50_000, lazyMaxChars: 15_000 },
      source: 'project',
      restartRequired: false,
    });
    // Сохранено в проекте.
    expect((await store.load(projectId))!.instructions).toEqual({
      maxChars: 60_000,
      lazyMaxChars: 20_000,
    });
  });

  it('PUT: частичный патч — отсутствующее поле не меняет, null снимает поле', async () => {
    await put({ maxChars: 60_000, lazyMaxChars: 20_000 });
    const partial = await body(await put({ maxChars: 70_000 }));
    expect(partial.saved).toEqual({ maxChars: 70_000, lazyMaxChars: 20_000 });

    const cleared = await body(await put({ maxChars: null }));
    expect(cleared.saved).toEqual({ lazyMaxChars: 20_000 });
    expect(cleared.limits).toEqual({ maxChars: 10_000, lazyMaxChars: 20_000 });
    expect(cleared.source).toBe('project');
  });

  it('PUT: снятие последнего поля возвращает источник default', async () => {
    await put({ maxChars: 60_000 });
    const res = await body(await put({ maxChars: null }));
    expect(res.saved).toBeNull();
    expect(res.source).toBe('default');
    expect((await store.load(projectId))!.instructions).toBeUndefined();
  });

  it('PUT: totalMaxChars проект не перекрывает → 400 (схема strict)', async () => {
    const res = await put({ totalMaxChars: 524_288 });
    expect(res.status).toBe(400);
    const error = (await res.json()) as { error: { code: string } };
    expect(error.error.code).toBe('VALIDATION_ERROR');
  });

  it('PUT: невалидные значения → 400 VALIDATION_ERROR', async () => {
    for (const limits of [
      { maxChars: 999 },
      { maxChars: 500_001 },
      { lazyMaxChars: 999 },
      { lazyMaxChars: 200_001 },
      { maxChars: 1.5 },
      { maxChars: '60000' },
      { unknown: 1 },
      null,
      [],
    ]) {
      const res = await put(limits);
      expect(res.status, JSON.stringify(limits)).toBe(400);
      const error = (await res.json()) as { error: { code: string } };
      expect(error.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await store.load(projectId))!.instructions).toBeUndefined();
  });

  it('DELETE: снимает проектный слой целиком', async () => {
    await put({ maxChars: 60_000, lazyMaxChars: 20_000 });
    const res = await del();
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({
      limits: { maxChars: 10_000, lazyMaxChars: 3_000 },
      saved: null,
      source: 'default',
    });
    expect((await store.load(projectId))!.instructions).toBeUndefined();
  });

  it('404: неизвестный проект', async () => {
    expect((await get(app, 'nope')).status).toBe(404);
    expect((await put({ maxChars: 60_000 }, app, 'nope')).status).toBe(404);
    expect((await del(app, 'nope')).status).toBe(404);
  });

  it('403: чтение и запись разделены (инвариант 21)', async () => {
    const readDenied = createApp({ canRead: false });
    expect((await get(readDenied)).status).toBe(403);

    const writeDenied = createApp({ canEditContent: false });
    expect((await get(writeDenied)).status).toBe(200);
    expect((await put({ maxChars: 60_000 }, writeDenied)).status).toBe(403);
    expect((await del(writeDenied)).status).toBe(403);
  });

  it('аудит: scope instructions, action update/reset, source project', async () => {
    const audit = createAudit();
    const target = createApp({ audit });
    await put({ maxChars: 60_000 }, target);
    await del(target);

    expect(audit.entries).toHaveLength(2);
    expect(audit.entries[0]).toMatchObject({
      scope: 'instructions',
      action: 'update',
      source: 'project',
      before: null,
      after: { maxChars: 60_000 },
    });
    expect(audit.entries[1]).toMatchObject({
      scope: 'instructions',
      action: 'reset',
      source: 'project',
      before: { maxChars: 60_000 },
      after: null,
    });
  });
});
