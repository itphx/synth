/**
 * PROP-154 (Ф1/Ф3): архив сессии — **read-only**, кроме переноса; отметка
 * «завершена» — строгая валидация тела.
 *
 * Дефекты ревью b6e7649c, которые здесь закреплены тестами:
 *  1. `PATCH /:id` пропускал ЛЮБОЕ тело, если в нём был ключ `projectId` —
 *     `{project_id, name}` переименовывал архивную сессию (обход read-only).
 *     Теперь разрешён только перенос: тело без ключей, кроме
 *     `projectId`/`project_id`, и хотя бы один из них;
 *  2. whitelist guard'а считал сегменты пути (зависел от монтажного префикса) —
 *     `PATCH /:id/<подресурс>` на архивной проходил. Теперь сравнение с концом
 *     пути (+ метод) и id сессии: `PATCH /:id` — перенос, `PATCH /:id/prompt` — 409;
 *     и при этом `POST /:id/view`/`POST /:id/dismiss-error` (view-state-метки)
 *     архивная сессия **разрешает** — иначе цвет названия в дереве у архивной не
 *     снимался бы никогда;
 *  3. guard отдавал 409 «архивная» ДО проверки доступа: посторонний по коду
 *     отличал «есть и в архиве» от «нет доступа». Порядок: 404 → 403 → 409;
 *  4. `GET /sessions` игнорировал `include_archived` — секция «Архив» в UI
 *     показывала активные сессии;
 *  5. `POST /:id/complete {}` молча снимал отметку; исчезнувшая в процессе
 *     мутации сессия отдавала 409 вместо 404.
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
import type { BusEvent } from '@itphx/synth-shared';

/** Пользователь запроса — из заголовка (`x-user`), роли — `x-role`. */
interface RequestActor {
  userId: string;
  elevated: boolean;
}

function actorOf(c: Context): RequestActor {
  const role = c.req.header('x-role') ?? 'USER';
  return {
    userId: c.req.header('x-user') ?? 'local',
    elevated: role === 'ADMIN' || role === 'LEAD',
  };
}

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
  eventBus: EventBus;
}

/**
 * Песочница core-фабрики: доступ — владелец сессии (иначе 403 от guard'а),
 * сквозной доступ — ADMIN/LEAD из заголовка. `mount` — префикс монтирования:
 * whitelist архивного guard'а не должен зависеть от его глубины.
 */
function createTestApp(tmpDir: string, mount = '/api/v2/sessions'): TestWorld {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };

  app.route(mount, createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
      projectStore,
    },
    {
      resolveUserId: (c) => actorOf(c).userId,
      canAccess: (session, _c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId;
      },
      resolveElevated: (c) => actorOf(c).elevated,
    },
  ));
  return { app, sessionManager, projectStore, eventBus };
}

function headersOf(actor: RequestActor): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-user': actor.userId,
    'x-role': actor.elevated ? 'ADMIN' : 'USER',
  };
}

type ErrorBody = { error: { code: string } };

const OWNER: RequestActor = { userId: 'alice', elevated: false };
const STRANGER: RequestActor = { userId: 'bob', elevated: false };

describe('PROP-154: архив сессии read-only (PATCH, guard, список, complete)', () => {
  let tmpDir: string;
  let world: TestWorld;
  let sessionId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-archive-'));
    world = createTestApp(tmpDir);
    const session = await world.sessionManager.createSession({
      title: 'Архивная',
      userId: OWNER.userId,
      ownerId: OWNER.userId,
    });
    sessionId = session.id;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Архивирует сессию (метка ставится напрямую — путь архива проверяется отдельно). */
  async function markArchived(id: string): Promise<void> {
    await world.sessionManager.mutateMeta(id, (meta) => { meta.archivedAt = new Date().toISOString(); });
    expect((await world.sessionManager.getSessionMeta(id))?.archivedAt).toBeTruthy();
  }

  const req = (
    actor: RequestActor,
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<Response> => Promise.resolve(world.app.request(path, {
    method: init?.method ?? 'GET',
    headers: headersOf(actor),
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }));

  describe('архивная сессия: чтение можно, мутации — нет', () => {
    beforeEach(async () => {
      await markArchived(sessionId);
    });

    it('GET /:id → 200 (чтение архивной разрешено)', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}`);

      expect(res.status).toBe(200);
      const dto = (await res.json()) as { id: string; archived_at: string | null };
      expect(dto.id).toBe(sessionId);
      expect(dto.archived_at).toBeTruthy();
    });

    it('POST /:id/prompt → 409 SESSION_ARCHIVED', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/prompt`, {
        method: 'POST',
        body: { content: 'привет' },
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorBody).error.code).toBe('SESSION_ARCHIVED');
    });

    it('PATCH /:id {name} → 409, имя не изменилось', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        body: { name: 'Взлом' },
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorBody).error.code).toBe('SESSION_ARCHIVED');
      expect((await world.sessionManager.getSessionMeta(sessionId))?.title).toBe('Архивная');
    });

    it('PATCH /:id {project_id} → проходит (перенос разрешён), имя не меняется', async () => {
      const project = world.projectStore.create('Целевой', OWNER.userId);
      await world.projectStore.save(project);

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        body: { project_id: project.id },
      });

      expect(res.status).toBe(200);
      const meta = await world.sessionManager.getSessionMeta(sessionId);
      expect(meta?.projectId).toBe(project.id);
      // Перенос — не правка: имя осталось прежним.
      expect(meta?.title).toBe('Архивная');

      // Вторая форма ключа (`projectId`, camelCase) — тоже перенос, тоже 200.
      const camel = await req(OWNER, `/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        body: { projectId: project.id },
      });
      expect(camel.status).toBe(200);
      expect((await world.sessionManager.getSessionMeta(sessionId))?.title).toBe('Архивная');
    });

    it('PATCH /:id {project_id, name} → 409 (обход read-only закрыт)', async () => {
      const project = world.projectStore.create('Целевой', OWNER.userId);
      await world.projectStore.save(project);

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        body: { project_id: project.id, name: 'Взлом' },
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorBody).error.code).toBe('SESSION_ARCHIVED');
      const meta = await world.sessionManager.getSessionMeta(sessionId);
      expect(meta?.title).toBe('Архивная');
      // Перенос не выполнен: тело отклонено целиком.
      expect(meta?.projectId ?? null).toBeNull();
    });

    it('POST /:id/view → 200: view-state-метка пишется и в архивной сессии', async () => {
      const turnAt = '2026-02-03T04:05:06.000Z';
      await world.sessionManager.mutateMeta(sessionId, (meta) => {
        meta.status.lastTurn = { outcome: 'completed', at: turnAt };
      });

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/view`, { method: 'POST' });

      // Симметрия с `dismiss-error`: `viewedTurnKey` — durable-метка просмотра,
      // а не правка содержимого замороженной сессии. Раньше путь попадал под
      // `409` и цвет названия архивной сессии в дереве не снимался никогда.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ viewed_turn_key: `completed|${turnAt}` });
      const meta = await world.sessionManager.getSessionMeta(sessionId);
      expect(meta?.status.viewedTurnKey).toBe(`completed|${turnAt}`);
      // Содержимое архивной сессии не изменилось — только метка.
      expect(meta?.title).toBe('Архивная');
      expect(meta?.archivedAt).toBeTruthy();
    });

    it('PATCH /:id/<подресурс> → 409: whitelist не по числу сегментов', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/prompt`, {
        method: 'PATCH',
        body: {},
      });

      // Главное: послабление для view-state-меток **методо-зависимое** — `POST`
      // на `/:id/view` разрешён, но `PATCH` на под-ресурс (тот же путь по форме)
      // по-прежнему упирается в read-only. Иначе whitelist открыл бы любой метод
      // на любом `/:…`-пути.
      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorBody).error.code).toBe('SESSION_ARCHIVED');
    });

    it('POST /:id/complete {completed:true} → 409', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: { completed: true },
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorBody).error.code).toBe('SESSION_ARCHIVED');
    });

    it('POST /:id/dismiss-error → 200 (метка снятия — view-state, архив не мешает)', async () => {
      const turnAt = '2026-02-03T04:05:06.000Z';
      await world.sessionManager.mutateMeta(sessionId, (meta) => {
        meta.status.lastTurn = { outcome: 'error', reason: 'provider_error', at: turnAt };
      });

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });

      // Снятие плашки ошибки — такая же durable-метка просмотра, как
      // `viewedTurnKey` у `/:id/view`, а не изменение содержимого замороженной
      // сессии: она не пишет историю/имя/проект, поэтому архив read-only её не
      // запрещает (`allowArchivedWrite`).
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ dismissed_turn_key: `error|${turnAt}` });
      const meta = await world.sessionManager.getSessionMeta(sessionId);
      expect(meta?.status.dismissedErrorTurnKey).toBe(`error|${turnAt}`);
      // Содержимое архивной сессии не изменилось — только метка.
      expect(meta?.title).toBe('Архивная');
      expect(meta?.archivedAt).toBeTruthy();
    });

    it('POST /:id/fork → не 409 (форк разрешён из архива)', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/fork`, {
        method: 'POST',
        body: {},
      });

      expect(res.status).not.toBe(409);
      expect(res.status).toBe(201);
      const dto = (await res.json()) as { id: string; archived_at: string | null };
      expect(dto.id).not.toBe(sessionId);
      // Ребёнок активный: архивная метка не наследуется.
      expect(dto.archived_at).toBeNull();
    });

    it('POST /:id/unarchive → 200, после этого PATCH разрешён', async () => {
      const unarchived = await req(OWNER, `/api/v2/sessions/${sessionId}/unarchive`, { method: 'POST' });

      expect(unarchived.status).toBe(200);
      expect(((await unarchived.json()) as { archived_at: string | null }).archived_at).toBeNull();
      expect((await world.sessionManager.getSessionMeta(sessionId))?.archivedAt).toBeUndefined();

      const patched = await req(OWNER, `/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        body: { name: 'Снова активная' },
      });
      expect(patched.status).toBe(200);
      expect((await world.sessionManager.getSessionMeta(sessionId))?.title).toBe('Снова активная');
    });

    it('посторонний на архивной сессии → 403 (не 409: факт архива не выдаётся)', async () => {
      for (const [path, method] of [
        [`/api/v2/sessions/${sessionId}`, 'GET'],
        [`/api/v2/sessions/${sessionId}`, 'PATCH'],
        [`/api/v2/sessions/${sessionId}/unarchive`, 'POST'],
      ] as const) {
        const res = await req(STRANGER, path, { method, ...(method === 'PATCH' ? { body: { project_id: null } } : {}) });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(((await res.json()) as ErrorBody).error.code).toBe('FORBIDDEN');
      }
    });
  });

  describe('whitelist guard не зависит от монтажного префикса', () => {
    it('на коротком префиксе `/sessions`: PATCH /:id и POST /:id/view — можно, PATCH /:id/<подресурс> — 409', async () => {
      const shortDir = await mkdtemp(join(tmpdir(), 'synth-session-archive-short-'));
      try {
        const shortWorld = createTestApp(shortDir, '/sessions');
        const created = await shortWorld.sessionManager.createSession({
          title: 'Архивная',
          userId: OWNER.userId,
          ownerId: OWNER.userId,
        });
        await shortWorld.sessionManager.mutateMeta(created.id, (meta) => {
          meta.archivedAt = new Date().toISOString();
        });
        const project = shortWorld.projectStore.create('Целевой', OWNER.userId);
        await shortWorld.projectStore.save(project);

        const patchResource = await shortWorld.app.request(`/sessions/${created.id}`, {
          method: 'PATCH',
          headers: headersOf(OWNER),
          body: JSON.stringify({ project_id: project.id }),
        });
        expect(patchResource.status).toBe(200);

        // View-state-метка разрешена и здесь: whitelist сравнивает конец пути
        // (не число сегментов), поэтому глубина монтажа на неё не влияет.
        const postedView = await shortWorld.app.request(`/sessions/${created.id}/view`, {
          method: 'POST',
          headers: headersOf(OWNER),
        });
        expect(postedView.status).toBe(200);

        // Главное: под-ресурс на том же префиксе под **другим** методом — не
        // whitelist (раньше счёт сегментов пропускал его, и запрос доходил до
        // маршрутов или 404; теперь послабление методо-зависимое).
        const patchSubresource = await shortWorld.app.request(`/sessions/${created.id}/prompt`, {
          method: 'PATCH',
          headers: headersOf(OWNER),
          body: JSON.stringify({}),
        });
        expect(patchSubresource.status).toBe(409);
        expect(((await patchSubresource.json()) as ErrorBody).error.code).toBe('SESSION_ARCHIVED');
      } finally {
        await rm(shortDir, { recursive: true, force: true });
      }
    });
  });

  describe('GET /sessions: параметр include_archived', () => {
    beforeEach(async () => {
      await markArchived(sessionId);
      await world.sessionManager.createSession({
        title: 'Активная',
        userId: OWNER.userId,
        ownerId: OWNER.userId,
      });
    });

    it('без параметра архивная скрыта', async () => {
      const res = await req(OWNER, '/api/v2/sessions');

      expect(res.status).toBe(200);
      const body = (await res.json()) as { sessions: Array<{ id: string }>; total: number };
      expect(body.sessions.map((s) => s.id)).not.toContain(sessionId);
      expect(body.total).toBe(1);
    });

    it('include_archived=true — архивная в списке, total по тому же набору', async () => {
      const res = await req(OWNER, '/api/v2/sessions?include_archived=true');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        sessions: Array<{ id: string; archived_at: string | null }>;
        total: number;
        next_offset: number | null;
      };
      const ids = body.sessions.map((s) => s.id);
      expect(ids).toContain(sessionId);
      expect(ids).toHaveLength(2);
      // `total`/`next_offset` считаются по тому же набору (пагинация после фильтра).
      expect(body.total).toBe(2);
      expect(body.next_offset).toBeNull();
      expect(body.sessions.find((s) => s.id === sessionId)?.archived_at).toBeTruthy();
    });

    it('include_archived=1 — то же самое (короткая форма)', async () => {
      const res = await req(OWNER, '/api/v2/sessions?include_archived=1');

      expect(res.status).toBe(200);
      const body = (await res.json()) as { sessions: Array<{ id: string }>; total: number };
      expect(body.sessions.map((s) => s.id)).toContain(sessionId);
      expect(body.total).toBe(2);
    });

    it('include_archived=false — архив по-прежнему скрыт', async () => {
      const res = await req(OWNER, '/api/v2/sessions?include_archived=false');

      const body = (await res.json()) as { sessions: Array<{ id: string }> };
      expect(body.sessions.map((s) => s.id)).not.toContain(sessionId);
    });
  });

  describe('POST /:id/complete: тело и предусловия', () => {
    it('{} → 400 VALIDATION_ERROR (пустое тело не снимает отметку)', async () => {
      const completedBefore = (await world.sessionManager.getSessionMeta(sessionId))?.completedAt;
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: {},
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');
      expect((await world.sessionManager.getSessionMeta(sessionId))?.completedAt).toBe(completedBefore);
    });

    it('{completed:"true"} (строка) → 400', async () => {
      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: { completed: 'true' },
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe('VALIDATION_ERROR');
    });

    it('{completed:true} при незакрытом ToDo → 409 SESSION_NOT_COMPLETABLE', async () => {
      await world.sessionManager.mutateMeta(sessionId, (meta) => {
        meta.todos = [{ id: 't1', content: 'сделать', status: 'pending', priority: 'medium' }];
      });

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: { completed: true },
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorBody).error.code).toBe('SESSION_NOT_COMPLETABLE');
      expect((await world.sessionManager.getSessionMeta(sessionId))?.completedAt).toBeUndefined();
    });

    it('{completed:true} при всех выполненных → 200 и completed_at в DTO', async () => {
      await world.sessionManager.mutateMeta(sessionId, (meta) => {
        meta.todos = [{ id: 't1', content: 'сделать', status: 'completed', priority: 'medium' }];
      });

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: { completed: true },
      });

      expect(res.status).toBe(200);
      const dto = (await res.json()) as { completed_at: string | null; completed_by: string | null };
      expect(dto.completed_at).toBeTruthy();
      expect(dto.completed_by).toBe(OWNER.userId);
      expect((await world.sessionManager.getSessionMeta(sessionId))?.completedAt).toBeTruthy();
    });

    it('{completed:false} снимает отметку', async () => {
      await world.sessionManager.mutateMeta(sessionId, (meta) => {
        meta.completedAt = new Date().toISOString();
        meta.completedBy = OWNER.userId;
      });

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: { completed: false },
      });

      expect(res.status).toBe(200);
      expect(((await res.json()) as { completed_at: string | null }).completed_at).toBeNull();
      expect((await world.sessionManager.getSessionMeta(sessionId))?.completedAt).toBeUndefined();
    });

    it('сессия исчезла в процессе мутации → 404 (не 409)', async () => {
      // Гонка: гард прочитал сессию, а мутация уже не находит запись.
      vi.spyOn(world.sessionManager, 'mutateMeta').mockResolvedValueOnce({
        found: false,
        session: undefined as never,
      } as never);

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/complete`, {
        method: 'POST',
        body: { completed: true },
      });

      expect(res.status).toBe(404);
      expect(((await res.json()) as ErrorBody).error.code).toBe('NOT_FOUND');
    });
  });

  describe('публикация session.updated', () => {
    it('POST /:id/archive публикует сводку (payload без messages)', async () => {
      const events: BusEvent[] = [];
      world.eventBus.subscribe(sessionId, (event) => { events.push(event); });

      const res = await req(OWNER, `/api/v2/sessions/${sessionId}/archive`, {
        method: 'POST',
        body: { force: true },
      });

      expect(res.status).toBe(200);
      const updated = events.filter((e) => e.type === 'session.updated');
      expect(updated).toHaveLength(1);
      const payload = updated[0]!.data as Record<string, unknown>;
      // Инвариант 27/ADR-148: в событии сводка, а не документ сессии.
      expect(payload.messages).toBeUndefined();
      expect(payload.id).toBe(sessionId);
      expect(payload.archived_at).toBeTruthy();
      // Точечный ответ — та же сводка (DTO ответа = payload события).
      const dto = (await res.json()) as Record<string, unknown>;
      expect(dto.archived_at).toBe(payload.archived_at);
    });
  });
});

describe('PROP-154 (Ф1): архивный проект — новая сессия в нём не создаётся', () => {
  let tmpDir: string;
  let world: TestWorld;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-archive-project-'));
    world = createTestApp(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const req = (
    actor: RequestActor,
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<Response> => Promise.resolve(world.app.request(path, {
    method: init?.method ?? 'GET',
    headers: headersOf(actor),
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }));

  it('POST /sessions {project_id архивного проекта} → 409 PROJECT_ARCHIVED', async () => {
    // `create` только собирает объект — проект нужно сохранить, иначе рут его
    // не найдёт (`PROJECT_NOT_FOUND`).
    const project = await world.projectStore.create('Замороженный', OWNER.userId);
    await world.projectStore.save(project);
    await world.projectStore.mutate(project.id, (p) => { p.archivedAt = new Date().toISOString(); });

    const res = await req(OWNER, '/api/v2/sessions', {
      method: 'POST',
      body: { name: 'новая', project_id: project.id },
    });

    expect(res.status).toBe(409);
    expect(((await res.json()) as ErrorBody).error.code).toBe('PROJECT_ARCHIVED');
  });

  it('POST /sessions {project_id активного проекта} → 201 (контроль)', async () => {
    const project = await world.projectStore.create('Активный', OWNER.userId);
    await world.projectStore.save(project);

    const res = await req(OWNER, '/api/v2/sessions', {
      method: 'POST',
      body: { name: 'новая', project_id: project.id },
    });

    expect(res.status).toBe(201);
  });
});
