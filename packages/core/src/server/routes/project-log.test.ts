import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { MARKDOWN_LIMITS } from '@itphx/synth-shared';
import { ProjectStore } from '../../storage/project-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { EventBus } from '../../events/bus.js';
import { projectEventChannel } from '@itphx/synth-shared';
import { RemoteError } from '../../remote/types.js';
import {
  createFakeRemoteClient,
  remoteJson,
  remoteNoContent,
  type FakeRemoteCall,
  type FakeRemoteHandler,
} from '../../test-helpers/fake-remote-client.js';
import { createProjectLogRoutes } from './project-log.js';
import type { ProjectLogRoutesOptions } from './project-log.js';

/**
 * HTTP-контур журнала и инвариантов проекта (PROP-054): постраничный журнал,
 * CRUD записей, инварианты и событие `project.updated` с `kind`.
 */
describe('HTTP журнала и инвариантов проекта (PROP-054)', () => {
  let tmpDir: string;
  let store: ProjectStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let projectId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-log-routes-'));
    store = new ProjectStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();

    const project = store.create('Журнал', 'owner');
    projectId = project.id;
    await store.save(project);

  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeApp(opts: Partial<ProjectLogRoutesOptions> = {}): Hono {
    const app = new Hono();
    app.route(
      '/api/v2/projects',
      createProjectLogRoutes(
        { requireAuth: async (_c: Context, next: Next) => { await next(); } },
        store,
        { sessionManager, eventBus, ...opts },
      ),
    );
    return app;
  }

  it('POST /log создаёт запись; GET /log отдаёт страницу (новые сверху)', async () => {
    const app = makeApp();
    for (const text of ['первая', 'вторая']) {
      const res = await app.request(`/api/v2/projects/${projectId}/log`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      expect(res.status).toBe(201);
    }

    const list = await app.request(`/api/v2/projects/${projectId}/log`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      entries: Array<{ text: string; created_at: string }>;
      total: number;
      offset: number;
      limit: number;
      next_offset: number | null;
    };
    expect(body.total).toBe(2);
    expect(body.limit).toBe(50);
    expect(body.next_offset).toBeNull();
    expect(body.entries[0]!.text).toBe('вторая');
  });

  it('GET /log уважает limit/offset', async () => {
    const app = makeApp();
    for (const text of ['a', 'b', 'c']) {
      await app.request(`/api/v2/projects/${projectId}/log`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
    }
    const res = await app.request(`/api/v2/projects/${projectId}/log?limit=2&offset=1`);
    const body = (await res.json()) as { entries: unknown[]; total: number; next_offset: number | null };
    expect(body.entries).toHaveLength(2);
    expect(body.total).toBe(3);
    expect(body.next_offset).toBeNull();
  });

  it('нечисловой limit — 400 VALIDATION_ERROR', async () => {
    const app = makeApp();
    const res = await app.request(`/api/v2/projects/${projectId}/log?limit=abc`);
    expect(res.status).toBe(400);
  });

  it('инварианты: PUT фиксирует invariants_meta (createdBy/createdAt и updatedBy/updatedAt)', async () => {
    let actor = 'alice';
    const app = makeApp({ getCurrentUserId: () => actor });

    const put1 = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: '# v1' }),
    });
    expect(put1.status).toBe(200);
    const b1 = (await put1.json()) as {
      invariants: string;
      updated_at: string;
      invariants_meta: { createdBy?: string; createdAt?: string; updatedBy?: string; updatedAt?: string };
    };
    expect(b1.invariants).toBe('# v1');
    expect(b1.invariants_meta.createdBy).toBe('alice');
    expect(b1.invariants_meta.createdAt).toBeTruthy();
    expect(b1.invariants_meta.updatedBy).toBe('alice');

    actor = 'bob';
    const put2 = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: '# v2' }),
    });
    const b2 = (await put2.json()) as typeof b1;
    expect(b2.invariants_meta.createdBy).toBe('alice');
    expect(b2.invariants_meta.createdAt).toBe(b1.invariants_meta.createdAt);
    expect(b2.invariants_meta.updatedBy).toBe('bob');

    const get = await app.request(`/api/v2/projects/${projectId}/invariants`);
    const read = (await get.json()) as typeof b1;
    expect(read.invariants_meta.createdBy).toBe('alice');
    expect(read.invariants_meta.updatedBy).toBe('bob');
  });

  it('текст длиннее лимита Markdown — 400 VALIDATION_ERROR', async () => {
    const app = makeApp();
    const res = await app.request(`/api/v2/projects/${projectId}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(MARKDOWN_LIMITS.journalEntry + 1) }),
    });
    expect(res.status).toBe(400);
  });

  it('PATCH /log/:entryId меняет текст и проставляет updated_at', async () => {
    const app = makeApp();
    const created = await app.request(`/api/v2/projects/${projectId}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'черновик' }),
    });
    const body = (await created.json()) as { entry: { id: string } };

    const patched = await app.request(`/api/v2/projects/${projectId}/log/${body.entry.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'готово' }),
    });
    expect(patched.status).toBe(200);
    const after = (await patched.json()) as { entry: { text: string; updated_at: string | null } };
    expect(after.entry.text).toBe('готово');
    expect(after.entry.updated_at).toBeTruthy();
  });

  it('DELETE /log/:entryId удаляет запись; неизвестная — 404', async () => {
    const app = makeApp();
    const created = await app.request(`/api/v2/projects/${projectId}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'запись' }),
    });
    const body = (await created.json()) as { entry: { id: string } };

    const deleted = await app.request(`/api/v2/projects/${projectId}/log/${body.entry.id}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(204);

    const missing = await app.request(`/api/v2/projects/${projectId}/log/nope`, {
      method: 'DELETE',
    });
    expect(missing.status).toBe(404);
  });

  it('инварианты: GET/PUT, лимит 64 КиБ', async () => {
    const app = makeApp();
    const put = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: '# Правила' }),
    });
    expect(put.status).toBe(200);
    const body = (await put.json()) as { invariants: string; updated_at: string };
    expect(body.invariants).toBe('# Правила');
    expect(body.updated_at).toBeTruthy();

    const get = await app.request(`/api/v2/projects/${projectId}/invariants`);
    const read = (await get.json()) as { invariants: string };
    expect(read.invariants).toBe('# Правила');

    const tooLong = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: 'x'.repeat(MARKDOWN_LIMITS.invariants + 1) }),
    });
    expect(tooLong.status).toBe(400);
  });

  it('инварианты: GET/PUT отдают items; PUT заменяет список одним элементом', async () => {
    let actor = 'alice';
    const app = makeApp({ getCurrentUserId: () => actor });
    const put = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: '# Правила' }),
    });
    const body = (await put.json()) as {
      invariants: string;
      items: Array<{ id: string; text: string; createdBy?: string; createdAt?: string }>;
    };
    expect(body.invariants).toBe('# Правила');
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.text).toBe('# Правила');
    expect(body.items[0]!.createdBy).toBe('alice');
    expect(body.items[0]!.createdAt).toBeTruthy();

    actor = 'bob';
    const cleared = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: '' }),
    });
    const clearedBody = (await cleared.json()) as { invariants: string; items: unknown[] };
    expect(clearedBody.invariants).toBe('');
    expect(clearedBody.items).toEqual([]);
  });

  it('инварианты: POST/PATCH/DELETE items — CRUD списка и событие', async () => {
    const events: Array<Record<string, unknown>> = [];
    eventBus.subscribe(projectEventChannel(projectId), (e) => { events.push(e.data); });
    const app = makeApp({ getCurrentUserId: () => 'alice' });

    const created = await app.request(`/api/v2/projects/${projectId}/invariants/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Правило 1' }),
    });
    expect(created.status).toBe(200);
    const c1 = (await created.json()) as {
      invariants: string;
      items: Array<{ id: string; text: string; createdBy?: string; createdAt?: string }>;
    };
    expect(c1.invariants).toBe('Правило 1');
    expect(c1.items).toHaveLength(1);
    const itemId = c1.items[0]!.id;
    expect(c1.items[0]!.createdBy).toBe('alice');
    expect(c1.items[0]!.createdAt).toBeTruthy();

    const patched = await app.request(
      `/api/v2/projects/${projectId}/invariants/items/${itemId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Правило 1 (новое)' }),
      },
    );
    expect(patched.status).toBe(200);
    const p1 = (await patched.json()) as typeof c1 & {
      items: Array<{ id: string; text: string; createdBy?: string; updatedBy?: string; createdAt?: string }>;
    };
    expect(p1.invariants).toBe('Правило 1 (новое)');
    expect(p1.items[0]!.id).toBe(itemId);
    expect(p1.items[0]!.createdBy).toBe('alice');
    expect(p1.items[0]!.updatedBy).toBe('alice');
    expect(p1.items[0]!.createdAt).toBe(c1.items[0]!.createdAt);

    const removed = await app.request(
      `/api/v2/projects/${projectId}/invariants/items/${itemId}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(200);
    const r1 = (await removed.json()) as { invariants: string; items: unknown[] };
    expect(r1.invariants).toBe('');
    expect(r1.items).toEqual([]);

    expect(events).toHaveLength(3);
    for (const event of events) expect(event.kind).toBe('invariants');
  });

  it('инварианты: валидация и 404 элементов списка', async () => {
    const app = makeApp();
    const empty = await app.request(`/api/v2/projects/${projectId}/invariants/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '' }),
    });
    expect(empty.status).toBe(400);

    const tooLong = await app.request(`/api/v2/projects/${projectId}/invariants/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(MARKDOWN_LIMITS.invariantItem + 1) }),
    });
    expect(tooLong.status).toBe(400);

    const missingPatch = await app.request(
      `/api/v2/projects/${projectId}/invariants/items/nope`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'x' }),
      },
    );
    expect(missingPatch.status).toBe(404);

    const missingDelete = await app.request(
      `/api/v2/projects/${projectId}/invariants/items/nope`,
      { method: 'DELETE' },
    );
    expect(missingDelete.status).toBe(404);
  });

  it('инварианты: legacy-проект отдаёт один элемент id legacy', async () => {
    await store.mutate(projectId, (p) => {
      p.invariants = 'старое правило';
    });
    const app = makeApp();
    const res = await app.request(`/api/v2/projects/${projectId}/invariants`);
    const body = (await res.json()) as { items: Array<{ id: string; text: string }> };
    expect(body.items).toEqual([{ id: 'legacy', text: 'старое правило' }]);
  });

  it('правка журнала/инвариантов публикует project.updated с kind', async () => {
    const events: Array<Record<string, unknown>> = [];
    eventBus.subscribe(projectEventChannel(projectId), (e) => { events.push(e.data); });

    const app = makeApp();
    await app.request(`/api/v2/projects/${projectId}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'запись' }),
    });
    await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: 'правила' }),
    });

    expect(events).toHaveLength(2);
    expect(events[0]!.project_id).toBe(projectId);
    expect(events[0]!.kind).toBe('log');
    expect(events[1]!.kind).toBe('invariants');
  });

  it('VIEWER читает журнал, но не мутирует его', async () => {
    const app = makeApp({ canRead: () => true, canEditContent: () => false });
    const read = await app.request(`/api/v2/projects/${projectId}/log`);
    expect(read.status).toBe(200);

    const write = await app.request(`/api/v2/projects/${projectId}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'запись' }),
    });
    expect(write.status).toBe(403);
  });
});

/**
 * Гибрид (ADR-042/ADR-130): журнал и инварианты удалённого проекта
 * (`remote:<uuid>`) живут на сервере — запрос форвардится на удалённый backend,
 * и права/валидация решает **он**.
 */
describe('Гибрид: журнал и инварианты удалённого проекта форвардятся (ADR-130)', () => {
  let tmpDir: string;
  let store: ProjectStore;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let projectId: string;
  const REMOTE_ID = 'remote:log-remote-1';
  const LOCAL_ID = 'log-remote-1';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-log-remote-'));
    store = new ProjectStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    const project = store.create('Журнал', 'owner');
    projectId = project.id;
    await store.save(project);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeApp(
    handler?: FakeRemoteHandler,
  ): { app: Hono; calls: FakeRemoteCall[] } {
    const fake = createFakeRemoteClient(
      handler ?? (() => remoteJson({ entries: [], total: 0, offset: 0, limit: 50, next_offset: null })),
    );
    const app = new Hono();
    app.route(
      '/api/v2/projects',
      createProjectLogRoutes(
        { requireAuth: async (_c: Context, next: Next) => { await next(); } },
        store,
        { sessionManager, eventBus, getRemoteClient: () => fake.client },
      ),
    );
    return { app, calls: fake.calls };
  }

  it('GET /log форвардится с limit/offset', async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`/api/v2/projects/${REMOTE_ID}/log?limit=10&offset=5`);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/log?limit=10&offset=5`);
  });

  it('POST /log форвардится с телом', async () => {
    const { app, calls } = makeApp(() => remoteJson({ entry: { id: 'e1' } }, 201));
    const res = await app.request(`/api/v2/projects/${REMOTE_ID}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'запись' }),
    });
    expect(res.status).toBe(201);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/log`);
    expect(calls[0]!.body).toEqual({ text: 'запись' });
  });

  it('PATCH /log/:entryId форвардится с телом', async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`/api/v2/projects/${REMOTE_ID}/log/e-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'правка' }),
    });
    expect(res.status).toBe(200);
    expect(calls[0]!.method).toBe('PATCH');
    expect(calls[0]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/log/e-1`);
    expect(calls[0]!.body).toEqual({ text: 'правка' });
  });

  it('DELETE /log/:entryId форвардится; 204 возвращается пустым телом', async () => {
    const { app, calls } = makeApp(() => remoteNoContent());
    const res = await app.request(`/api/v2/projects/${REMOTE_ID}/log/e-1`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[0]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/log/e-1`);
  });

  it('инварианты: GET/PUT форвардятся', async () => {
    const { app, calls } = makeApp(() => remoteJson({ invariants: '# Правила', updated_at: 'now' }));
    const get = await app.request(`/api/v2/projects/${REMOTE_ID}/invariants`);
    expect(get.status).toBe(200);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/invariants`);

    const put = await app.request(`/api/v2/projects/${REMOTE_ID}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: '# Правила' }),
    });
    expect(put.status).toBe(200);
    expect(calls[1]!.method).toBe('PUT');
    expect(calls[1]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/invariants`);
    expect(calls[1]!.body).toEqual({ invariants: '# Правила' });
  });

  it('инварианты: items POST/PATCH/DELETE форвардятся', async () => {
    const { app, calls } = makeApp(() => remoteJson({ invariants: '', updated_at: 'now', items: [] }));
    const post = await app.request(`/api/v2/projects/${REMOTE_ID}/invariants/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'новое' }),
    });
    expect(post.status).toBe(200);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/invariants/items`);
    expect(calls[0]!.body).toEqual({ text: 'новое' });

    const patch = await app.request(`/api/v2/projects/${REMOTE_ID}/invariants/items/i-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'правка' }),
    });
    expect(patch.status).toBe(200);
    expect(calls[1]!.method).toBe('PATCH');
    expect(calls[1]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/invariants/items/i-1`);
    expect(calls[1]!.body).toEqual({ text: 'правка' });

    const del = await app.request(`/api/v2/projects/${REMOTE_ID}/invariants/items/i-1`, {
      method: 'DELETE',
    });
    expect(del.status).toBe(200);
    expect(calls[2]!.method).toBe('DELETE');
    expect(calls[2]!.path).toBe(`/api/v2/projects/${LOCAL_ID}/invariants/items/i-1`);
  });

  it('локальный проект обслуживается локально (удалённый клиент не вызывается)', async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`/api/v2/projects/${projectId}/log`);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  it('удалённый backend недоступен — 502', async () => {
    const { app } = makeApp(() => {
      throw new RemoteError('сервер недоступен', 'OFFLINE');
    });
    const res = await app.request(`/api/v2/projects/${REMOTE_ID}/log`);
    expect(res.status).toBe(502);
  });

  it('гибрид не настроен (клиента нет) — 502 REMOTE_UNAVAILABLE', async () => {
    const app = new Hono();
    app.route(
      '/api/v2/projects',
      createProjectLogRoutes(
        { requireAuth: async (_c: Context, next: Next) => { await next(); } },
        store,
        { sessionManager, eventBus, getRemoteClient: () => null },
      ),
    );
    const res = await app.request(`/api/v2/projects/${REMOTE_ID}/log`);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('REMOTE_UNAVAILABLE');
  });

  // PROP-154: архивный проект — read-only. Шов хранения бросает
  // `ProjectArchivedError` на мутации — роут маппит его в 409 (было — 500).
  it('POST /log в архивном проекте → 409 PROJECT_ARCHIVED (не 500), запись без изменений', async () => {
    const project = (await store.load(projectId))!;
    await store.save({ ...project, archivedAt: new Date().toISOString() });
    const { app } = makeApp();
    const res = await app.request(`/api/v2/projects/${projectId}/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'запись в архив' }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('PROJECT_ARCHIVED');
    // Записи не произошло: журнал не изменился.
    expect((await store.load(projectId))?.log ?? []).toHaveLength(0);
  });

  it('PUT /invariants в архивном проекте → 409 PROJECT_ARCHIVED', async () => {
    const project = (await store.load(projectId))!;
    await store.save({ ...project, archivedAt: new Date().toISOString() });
    const { app } = makeApp();
    const res = await app.request(`/api/v2/projects/${projectId}/invariants`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invariants: 'не менять' }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('PROJECT_ARCHIVED');
  });
});
