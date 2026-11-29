import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore, FileProfileStore } from '@itphx/synth-core';
import { ProjectStore } from '@itphx/synth-core';
import type { Session, User } from '@itphx/synth-shared';
import type { ProfileStore } from '@itphx/synth-shared';
import { MessageRole, ProjectRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';

/**
 * Фейк-зависимости фабрики роутов: типы берём у её же параметров (в тесте
 * реализованы только методы, которые фабрика реально дёргает).
 */
type SessionRoutesKit = Parameters<typeof createSessionRoutes>[0];
type SessionRoutesQueue = Parameters<typeof createSessionRoutes>[3];
type SessionRoutesOrchestrator = Parameters<typeof createSessionRoutes>[5];
type SessionRoutesEventHub = Parameters<typeof createSessionRoutes>[6];

/**
 * Сериализованная сессия (`serializeSession`, snake_case) — ответ
 * `POST /sessions`, `GET/PATCH /sessions/:id`, `fork`, `clear`, `import`.
 * Поля, которые тест не проверяет, опущены.
 */
interface SessionDto {
  id: string;
  name?: string | null;
  project_id?: string | null;
  parent_id?: string | null;
  mode?: string;
}

/**
 * Страница списка сессий (`GET /api/v2/sessions`): контракт v2 — объект
 * `{sessions, total, offset, limit, next_offset}` (массив не возвращается).
 */
interface SessionListPage {
  sessions: Array<{ id?: string; name?: string | null }>;
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

/** Тело ошибки HTTP-ответа: `{ error: { code, message } }`. */
interface ApiErrorBody {
  error: { code: string; message: string };
}

/** Статус сессии (`GET /sessions/:id/status`). */
interface SessionStatusBody {
  blocked: boolean;
  pending_count: number;
  processor_running: boolean;
}

/** Дерево сессий (`GET /sessions/:id/tree`): узел — сессия и её дети. */
interface SessionTreeBody {
  session: { id: string };
  children: Array<{ session: { id: string } }>;
}

/** Манифест промпта (`GET /sessions/:id/prompt`, ADR-070 §2.5). */
interface PromptInfoBody {
  manifest: { totalChars: number };
  history: {
    messages: { count: number };
    stateMessages: Array<{ type: string }>;
    excluded: { info: number };
  };
  promptState: unknown;
  lastPromptMeta: unknown;
}

/** Агрегаты статистики сессии (`GET /sessions/:id/stats`, ADR-070 §2.6). */
interface SessionStatsBody {
  session_id: string;
  agents: Array<{ agent_role?: string; input_tokens?: number }>;
  users: Array<{ author?: string; messages?: number; display_name?: string | null }>;
}

const testUser: User = {
  id: 'test-user',
  username: 'test-user',
  roles: ['USER'],
  preferredLanguage: 'ru',
  createdAt: '',
  teamRole: 'USER',
  notes: '',
  interviewCompleted: false,
};

function createMockKit() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
    requirePermission: () => async (_c: Context, next: Next) => { await next(); },
    getCurrentUser: () => testUser,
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
  };
}

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    getPromptInfo: vi.fn().mockResolvedValue({
      manifest: { totalChars: 10, estTokens: 3, staticPrefixChars: 5, entries: [] },
      history: {
        messages: { count: 2, chars: 20, estTokens: 5 },
        stateMessages: [{ type: 'mode_change', count: 1, chars: 40, estTokens: 10 }],
        excluded: { disabled: 0, hidden: 0, info: 1 },
        attachments: { count: 0, chars: 0 },
        secretPlaceholders: 0,
      },
      promptState: null,
      lastPromptMeta: null,
    }),
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

function createMockEventHub() {
  return {
    subscribeToSession: vi.fn().mockResolvedValue(undefined),
    unsubscribeFromSession: vi.fn(),
    registerClient: vi.fn().mockResolvedValue(undefined),
    unregisterClient: vi.fn(),
    shutdown: vi.fn(),
  };
}

function createTestApp(
  tmpDir: string,
  profilesStore?: ProfileStore,
  getSessionOpsPerMinute?: () => number,
) {
  const app = new Hono();
  const kit = createMockKit();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator();
  const eventHub = createMockEventHub();

  // Фейк: kit/queueManager/orchestrator/eventHub реализуют только методы,
  // которые дёргает фабрика роутов (guard'ы, очередь, промпт, подписки).
  const sessionRoutes = createSessionRoutes(
    kit as unknown as SessionRoutesKit,
    sessionManager,
    eventBus,
    queueManager as unknown as SessionRoutesQueue,
    orchestrator.createProcessMessage(),
    orchestrator as unknown as SessionRoutesOrchestrator,
    eventHub as unknown as SessionRoutesEventHub,
    undefined,
    projectStore,
    profilesStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    getSessionOpsPerMinute,
  );

  app.route('/api/v2/sessions', sessionRoutes);
  return { app, sessionManager, projectStore, eventBus, queueManager, orchestrator, eventHub, fileStore };
}

describe('Session API Routes', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('GET /api/v2/sessions', () => {
    it('возвращает пустую страницу', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions');
      expect(res.status).toBe(200);
      // Контракт v2: список сессий — объект-страница `{sessions, total, ...}`.
      const body = (await res.json()) as SessionListPage;
      expect(body.sessions).toEqual([]);
      expect(body.total).toBe(0);
      expect(body.next_offset).toBeNull();
    });

    it('возвращает страницу списка сессий', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      await sessionManager.createSession({ title: 'S1', userId: 'test-user' });
      await sessionManager.createSession({ title: 'S2', userId: 'test-user' });
      const res = await app.request('/api/v2/sessions');
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionListPage;
      expect(body.sessions).toHaveLength(2);
      expect(body.total).toBe(2);
      expect(body.offset).toBe(0);
      expect(body.limit).toBe(100);
      expect(body.next_offset).toBeNull();
    });
  });

  describe('POST /api/v2/sessions', () => {
    it('создаёт сессию и возвращает 201', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Session' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.id).toBeTruthy();
      expect(body.name).toBe('Test Session');
    });

    it('создаёт сессию с project_id', async () => {
      const { app, projectStore } = createTestApp(tmpDir);
      // F-P1b (security-аудит): проект в теле проверяется на существование и
      // право редактирования — несуществующий даёт 400 PROJECT_NOT_FOUND,
      // поэтому фикстура — реальный проект (проверка стоит на границе).
      const project = projectStore.create('P', 'test-user');
      await projectStore.save(project);
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'P', project_id: project.id }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.project_id).toBe(project.id);
    });
  });

  describe('GET /api/v2/sessions/:id', () => {
    it('возвращает сессию по id', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'GetMe', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto;
      expect(body.id).toBe(session.id);
      expect(body.name).toBe('GetMe');
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent');
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('PATCH /api/v2/sessions/:id', () => {
    it('обновляет заголовок сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Old', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Title' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto;
      expect(body.name).toBe('New Title');
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      });
      expect(res.status).toBe(404);
    });

    it('переключает mode в plan и возвращает его в сериализованной сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Mode', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'plan' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto;
      expect(body.mode).toBe('plan');
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.mode).toBe('plan');
    });

    it('переключает mode в act', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Mode', userId: 'test-user' });
      await sessionManager.updateSession({ ...session, mode: 'plan' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'act' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto;
      expect(body.mode).toBe('act');
    });

    it('возвращает 400 VALIDATION_ERROR для невалидного mode', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Mode', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'review' }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.mode).toBeUndefined();
    });

    it('возвращает 400 VALIDATION_ERROR для невалидного settings.reasoningLevel', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Mode', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { reasoningLevel: 'bogus' } }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.message).toContain('reasoningLevel');
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.settings.reasoningLevel).toBeUndefined();
    });

    it('обновляет валидные settings и сохраняет их', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Mode', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { reasoningLevel: 'high' } }),
      });
      expect(res.status).toBe(200);
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.settings.reasoningLevel).toBe('high');
    });

    it('привязывает сессию к существующему проекту', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('Proj', 'test-user');
      await projectStore.save(project);
      const session = await sessionManager.createSession({ title: 'S', userId: 'test-user' });

      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: project.id }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto;
      expect(body.project_id).toBe(project.id);
    });

    it('валидирует несуществующий проект и возвращает 400 PROJECT_NOT_FOUND', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'test-user' });

      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: 'missing' }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('смена проекта сбрасывает planApproved', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const p1 = projectStore.create('P1', 'test-user');
      const p2 = projectStore.create('P2', 'test-user');
      await projectStore.save(p1);
      await projectStore.save(p2);

      const session = await sessionManager.createSession({ title: 'S', userId: 'test-user', projectId: p1.id });
      await sessionManager.updateSession({ ...session, planApproved: true });

      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: p2.id }),
      });
      expect(res.status).toBe(200);
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.projectId).toBe(p2.id);
      expect(persisted?.planApproved).toBe(false);
    });

    it('публикует session.moved при смене проекта', async () => {
      const { app, sessionManager, projectStore, eventBus } = createTestApp(tmpDir);
      const p1 = projectStore.create('P1', 'test-user');
      const p2 = projectStore.create('P2', 'test-user');
      await projectStore.save(p1);
      await projectStore.save(p2);

      const session = await sessionManager.createSession({ title: 'S', userId: 'test-user', projectId: p1.id });

      let moved: Record<string, unknown> | undefined;
      eventBus.subscribe(session.id, (e) => {
        if (e.type === 'session.moved') moved = e.data as Record<string, unknown>;
      });

      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: p2.id }),
      });
      expect(res.status).toBe(200);
      expect(moved).toBeTruthy();
      expect(moved?.project_id).toBe(p2.id);
      expect(moved?.prev_project_id).toBe(p1.id);
    });
  });

  describe('DELETE /api/v2/sessions/:id', () => {
    it('удаляет сессию и возвращает 204', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Del', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, { method: 'DELETE' });
      expect(res.status).toBe(204);
      expect(await sessionManager.getSession(session.id)).toBeNull();
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent', { method: 'DELETE' });
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v2/sessions/:id/fork', () => {
    it('создаёт ответвление сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const source = await sessionManager.createSession({ title: 'Source', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${source.id}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.id).toBeTruthy();
      expect(body.parent_id).toBe(source.id);
      expect(body.name).toContain('Source');
    });

    it('создаёт форк с указанием title', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const source = await sessionManager.createSession({ title: 'Source', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${source.id}/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Forked Session' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.name).toBe('Forked Session');
    });
  });

  describe('GET /api/v2/sessions/:id/children', () => {
    it('возвращает дочерние сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const parent = await sessionManager.createSession({ title: 'Parent', userId: 'test-user' });
      const child = await sessionManager.forkSession(parent.id, { title: 'Child', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${parent.id}/children`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto[];
      expect(body).toHaveLength(1);
      expect(body[0]!.id).toBe(child.id);
    });

    it('возвращает пустой массив когда нет детей', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Leaf', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}/children`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto[];
      expect(body).toEqual([]);
    });
  });

  describe('GET /api/v2/sessions/:id/status', () => {
    it('возвращает статус сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Status', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}/status`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionStatusBody;
      expect(body).toHaveProperty('blocked');
      expect(body).toHaveProperty('pending_count');
      expect(body).toHaveProperty('processor_running');
      expect(body.blocked).toBe(false);
      expect(body.pending_count).toBe(0);
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent/status');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/v2/sessions/:id/tree', () => {
    it('возвращает дерево сессий', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const parent = await sessionManager.createSession({ title: 'Root', userId: 'test-user' });
      const child = await sessionManager.forkSession(parent.id, { title: 'Child', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${parent.id}/tree`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionTreeBody;
      expect(body.session.id).toBe(parent.id);
      expect(body.children).toHaveLength(1);
      expect(body.children[0]!.session.id).toBe(child.id);
    });
  });

  describe('POST /api/v2/sessions/:id/clear', () => {
    it('очищает сообщения сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Clear', userId: 'test-user' });
      const res = await app.request(`/api/v2/sessions/${session.id}/clear`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDto;
      expect(body.id).toBe(session.id);
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent/clear', { method: 'POST' });
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v2/sessions/:id/dismiss-error', () => {
    it('пишет метку снятия плашки ошибки (view-state, не мутация содержимого)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Err', userId: 'test-user' });
      const turnAt = '2026-02-03T04:05:06.000Z';
      await sessionManager.mutateMeta(session.id, (meta) => {
        meta.status.lastTurn = { outcome: 'error', reason: 'provider_error', at: turnAt };
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/dismiss-error`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ dismissed_turn_key: `error|${turnAt}` });
      expect((await sessionManager.getSessionMeta(session.id))?.status.dismissedErrorTurnKey)
        .toBe(`error|${turnAt}`);
    });

    it('архивная сессия → 200 (PROP-154: метка просмотра не нарушает read-only)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Архивная', userId: 'test-user' });
      const turnAt = '2026-02-03T04:05:06.000Z';
      await sessionManager.mutateMeta(session.id, (meta) => {
        meta.status.lastTurn = { outcome: 'error', reason: 'provider_error', at: turnAt };
        meta.archivedAt = new Date().toISOString();
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/dismiss-error`, { method: 'POST' });

      // Не 409 `SESSION_ARCHIVED`: путь в `allowArchivedWrite` — метка ничего не
      // пишет, кроме `status.dismissedErrorTurnKey`.
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ dismissed_turn_key: `error|${turnAt}` });
      const meta = await sessionManager.getSessionMeta(session.id);
      expect(meta?.status.dismissedErrorTurnKey).toBe(`error|${turnAt}`);
      expect(meta?.title).toBe('Архивная');
      expect(meta?.archivedAt).toBeTruthy();
    });

    it('доступ — чтение: не-владелец без elevated → 403 (метка не «публичная»)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Чужая', userId: 'other-user' });

      const res = await app.request(`/api/v2/sessions/${session.id}/dismiss-error`, { method: 'POST' });

      expect(res.status).toBe(403);
      expect((await sessionManager.getSessionMeta(session.id))?.status.dismissedErrorTurnKey)
        .toBeUndefined();
    });
  });

  describe('GET /api/v2/sessions/:id/export', () => {
    it('возвращает полный объект сессии с историей, todos и настройками', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Exp', userId: 'test-user' });
      session.todos = [{ id: 't1', content: 'task', status: 'pending', priority: 'medium' }];
      await sessionManager.updateSession(session);
      await sessionManager.addMessage(session.id, {
        id: 'm1', role: MessageRole.USER, seq: 1, origin: 'local' as const,
        parts: [{ id: 'p1', type: 'text' as const, data: 'hello' }],
        content: 'hello', createdAt: new Date().toISOString(),
        disabled: false, pinned: false, hidden: false,
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/export`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Session;
      expect(body.id).toBe(session.id);
      expect(body.title).toBe('Exp');
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]!.content).toBe('hello');
      expect(body.todos).toEqual([{ id: 't1', content: 'task', status: 'pending', priority: 'medium' }]);
      expect(body.settings).toBeTruthy();
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent/export');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/v2/sessions/import', () => {
    it('создаёт сессию с историей сообщений из экспорта', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const proj = projectStore.create('Proj1', 'test-user');
      await projectStore.save(proj);
      const source = await sessionManager.createSession({ title: 'Src', userId: 'test-user' });
      await sessionManager.addMessage(source.id, {
        id: 'm1', role: MessageRole.USER, seq: 1, origin: 'local' as const,
        parts: [{ id: 'p1', type: 'text' as const, data: 'привет' }],
        content: 'привет', createdAt: '2026-01-01T00:00:00.000Z',
        disabled: false, pinned: false, hidden: false,
      });
      await sessionManager.addMessage(source.id, {
        id: 'm2', role: MessageRole.ASSISTANT, seq: 2, origin: 'local' as const,
        parts: [{ id: 'p2', type: 'text' as const, data: 'ответ' }],
        content: 'ответ', createdAt: '2026-01-01T00:00:01.000Z',
        disabled: false, pinned: false, hidden: false,
      });
      const exported = await sessionManager.getSession(source.id);

      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...exported, import: { project_id: proj.id } }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.id).not.toBe(source.id);
      expect(body.name).toBe('Src');
      expect(body.project_id).toBe(proj.id);

      const created = await sessionManager.getSession(body.id);
      expect(created?.messages).toHaveLength(2);
      expect(created?.messages[0]?.content).toBe('привет');
      expect(created?.messages[1]?.content).toBe('ответ');
      expect(created?.messages[1]?.seq).toBe(2);
    });

    it('принимает тело в snake_case формате', async () => {
      const { app, projectStore } = createTestApp(tmpDir);
      const proj = projectStore.create('Proj2', 'test-user');
      await projectStore.save(proj);
      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Snake',
          session_origin: 'user',
          project_id: proj.id,
          messages: [{
            id: 'm1', role: MessageRole.USER, seq: 1, origin: 'local',
            parts: [{ id: 'p1', type: 'text', data: 'x' }],
            content: 'x', created_at: '2026-01-01T00:00:00.000Z',
            disabled: false, pinned: false, hidden: false,
          }],
          todos: [{ id: 't1', content: 'task', status: 'pending', priority: 'high' }],
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.name).toBe('Snake');
      expect(body.project_id).toBe(proj.id);
    });

    it('сохраняет parentId из экспорта (publish переписывает его на remote-id)', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const proj = projectStore.create('Proj3', 'test-user');
      await projectStore.save(proj);
      const parent = await sessionManager.createSession({ title: 'Parent', userId: 'test-user' });
      const source = await sessionManager.createSession({ title: 'Child', userId: 'test-user', parentId: parent.id });
      const exported = await sessionManager.getSession(source.id);

      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...exported, import: { project_id: proj.id } }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDto;
      expect(body.id).not.toBe(source.id);
      // parentId — как в экспорте (переписанный publish-ом remote-id).
      expect(body.parent_id).toBe(parent.id);
      const created = await sessionManager.getSession(body.id);
      expect(created?.parentId).toBe(parent.id);
    });

    it('возвращает 400 PROJECT_NOT_FOUND для несуществующего проекта', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'X', import: { project_id: 'no-such-project' } }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('PROJECT_NOT_FOUND');
    });

    it('чужой проект → 403 (не выдаём workspace чужого проекта)', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const foreign = projectStore.create('Foreign', 'someone-else');
      await projectStore.save(foreign);

      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'X', import: { project_id: foreign.id } }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
      // Сессия не создана.
      const created = (await sessionManager.listSessions({ userId: 'test-user' })).filter(
        (s) => s.title === 'X',
      );
      expect(created).toHaveLength(0);
    });

    // Инвариант 21: read-уровень доступа к проекту НЕ расширяет права на изменение.
    // Импорт сессии В ПРОЕКТ — это ЗАПИСЬ (сессия привязывается к проекту и его
    // workspace), поэтому нужен уровень «редактирование контента проекта»
    // (`canEditProjectContent`: owner / EDITOR / LEAD / ADMIN). VIEWER-участник
    // получает 403 FORBIDDEN, и сессия не создаётся.
    it('проект участника (VIEWER) → 403 (импорт в проект — запись, а не чтение)', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('Shared', 'someone-else');
      project.members['test-user'] = 'viewer' as never;
      await projectStore.save(project);

      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'X', import: { project_id: project.id } }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
      // Сессия не создана.
      const created = (await sessionManager.listSessions({ userId: 'test-user' })).filter(
        (s) => s.title === 'X',
      );
      expect(created).toHaveLength(0);
    });

    // Тот же инвариант с другой стороны: право записи в проект импорт даёт.
    // Участник с ролью EDITOR и владелец проекта получают 201, и сессия
    // действительно создана и привязана к целевому проекту.
    it('проект участника (EDITOR) и проект владельца → 201 (есть право записи)', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const memberProject = projectStore.create('Shared', 'someone-else');
      memberProject.members['test-user'] = 'editor' as never;
      await projectStore.save(memberProject);
      const ownProject = projectStore.create('Own', 'test-user');
      await projectStore.save(ownProject);

      for (const project of [memberProject, ownProject]) {
        const res = await app.request('/api/v2/sessions/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'X', import: { project_id: project.id } }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as SessionDto;
        expect(body.project_id).toBe(project.id);
        // Сессия создана и привязана к проекту.
        const stored = await sessionManager.getSession(body.id);
        expect(stored?.projectId).toBe(project.id);
        expect(stored?.title).toBe('X');
      }
      const created = (await sessionManager.listSessions({ userId: 'test-user' })).filter(
        (s) => s.title === 'X',
      );
      expect(created).toHaveLength(2);
    });

    // Дедупликация повторного импорта по маркеру источника.
    it('повторный импорт с тем же source_session_id → 200 updated:true, сессий не прибавилось', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('Dedup', 'test-user');
      await projectStore.save(project);

      const payload = {
        title: 'Imported',
        messages: [
          {
            id: 'm1', role: MessageRole.USER, seq: 1, origin: 'local',
            parts: [{ id: 'p1', type: 'text', data: 'v1' }],
            content: 'v1', created_at: '2026-01-01T00:00:00.000Z',
            disabled: false, pinned: false, hidden: false,
          },
        ],
        import: { project_id: project.id, source_session_id: 'src-remote-1' },
      };

      const first = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(first.status).toBe(201);
      const firstBody = (await first.json()) as { id: string; updated: boolean };
      expect(firstBody.updated).toBe(false);
      const firstId = firstBody.id;
      expect((await sessionManager.getSession(firstId))?.sourceSessionId).toBe('src-remote-1');

      const second = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          messages: [
            {
              id: 'm1', role: MessageRole.USER, seq: 1, origin: 'local',
              parts: [{ id: 'p1', type: 'text', data: 'v2' }],
              content: 'v2', created_at: '2026-01-01T00:00:00.000Z',
              disabled: false, pinned: false, hidden: false,
            },
          ],
        }),
      });
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as { id: string; updated: boolean };
      expect(secondBody.updated).toBe(true);
      expect(secondBody.id).toBe(firstId);

      // Та же запись обновлена, дубля нет.
      const sessions = await sessionManager.listSessions({ projectId: project.id });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.id).toBe(firstId);
      const updated = await sessionManager.getSession(firstId);
      expect(updated?.messages).toHaveLength(1);
      expect(updated?.messages[0]?.content).toBe('v2');
    });

    it('без маркера — прежнее поведение: каждый импорт создаёт новую сессию (201, updated:false)', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('NoDedup', 'test-user');
      await projectStore.save(project);
      const payload = { title: 'NoMarker', import: { project_id: project.id } };

      for (let i = 0; i < 2; i++) {
        const res = await app.request('/api/v2/sessions/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(201);
        expect(((await res.json()) as { updated: boolean }).updated).toBe(false);
      }
      const sessions = await sessionManager.listSessions({ projectId: project.id });
      expect(sessions).toHaveLength(2);
    });

    it('без проекта маркер ЧУЖОЙ сессии не обновляет её — создаётся новая', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const foreign = await sessionManager.createSession({ title: 'Foreign', userId: 'other-user' });
      foreign.sourceSessionId = 'shared-marker';
      await sessionManager.saveSession(foreign);

      const res = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Mine', import: { source_session_id: 'shared-marker' } }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string; updated: boolean };
      expect(body.updated).toBe(false);
      expect(body.id).not.toBe(foreign.id);

      // Чужая сессия не тронута.
      const foreignAfter = await sessionManager.getSession(foreign.id);
      expect(foreignAfter?.title).toBe('Foreign');
      expect(foreignAfter?.ownerId).toBe('other-user');

      // Создана новая запись с маркером, принадлежащая текущему пользователю.
      const created = await sessionManager.getSession(body.id);
      expect(created?.sourceSessionId).toBe('shared-marker');
      expect(created?.ownerId).toBe('test-user');
    });

    it('без проекта маркер СВОЕЙ сессии → 200 updated:true, сессий не прибавилось', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const payload = { title: 'Mine', import: { source_session_id: 'own-marker' } };

      const first = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(first.status).toBe(201);
      const firstBody = (await first.json()) as { id: string; updated: boolean };

      const second = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as { id: string; updated: boolean };
      expect(secondBody.updated).toBe(true);
      expect(secondBody.id).toBe(firstBody.id);
      expect(await sessionManager.listSessions({ userId: 'test-user' })).toHaveLength(1);
    });

    it('повторный импорт в проект перезаписывает title/settings, сохраняя id/createdAt/ownerId', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('Rewrite', 'test-user');
      await projectStore.save(project);
      const base = { import: { project_id: project.id, source_session_id: 'rewrite-1' } };

      const first = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, title: 'V1', settings: { temperature: 0.1 } }),
      });
      expect(first.status).toBe(201);
      const firstId = ((await first.json()) as { id: string }).id;
      const before = (await sessionManager.getSession(firstId))!;

      const second = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...base, title: 'V2', settings: { temperature: 0.9 } }),
      });
      expect(second.status).toBe(200);
      expect(((await second.json()) as { updated: boolean }).updated).toBe(true);

      const after = (await sessionManager.getSession(firstId))!;
      expect(after.title).toBe('V2');
      expect(after.settings.temperature).toBe(0.9);
      // Идентичность записи сохранена.
      expect(after.id).toBe(firstId);
      expect(after.createdAt).toBe(before.createdAt);
      expect(after.ownerId).toBe(before.ownerId);
      expect(after.userId).toBe(before.userId);
    });

    it('заархивированная ранее импортированная сессия не дублируется и остаётся архивной', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('Archived', 'test-user');
      await projectStore.save(project);
      const payload = {
        title: 'Archived import',
        import: { project_id: project.id, source_session_id: 'archived-1' },
      };

      const first = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const firstId = ((await first.json()) as { id: string }).id;
      await sessionManager.archiveSession(firstId);

      const second = await app.request('/api/v2/sessions/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as { id: string; updated: boolean };
      expect(secondBody.updated).toBe(true);
      expect(secondBody.id).toBe(firstId);

      // Дубля нет: видимых — 0, с архивом — ровно одна запись.
      expect(await sessionManager.listSessions({ projectId: project.id })).toHaveLength(0);
      expect(
        await sessionManager.listSessions({ projectId: project.id }, { includeArchived: true }),
      ).toHaveLength(1);
      // Архив не снимается повторным импортом.
      expect((await sessionManager.getSession(firstId))?.archivedAt).toBeTruthy();
    });
  });

  describe('POST /api/v2/sessions/import-batch', () => {
    it('импортирует 2 сессии одним запросом и идемпотентен при повторе', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('BatchProject', 'test-user');
      await projectStore.save(project);

      const body = {
        sessions: [
          { title: 'Batch A', import: { project_id: project.id, source_session_id: 'src-a' } },
          { title: 'Batch B', import: { project_id: project.id, source_session_id: 'src-b' } },
        ],
      };

      const first = await app.request('/api/v2/sessions/import-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        imported: number;
        updated: number;
        sessions: Array<{ id: string; source_session_id: string | null; updated: boolean }>;
      };
      expect(firstBody.imported).toBe(2);
      expect(firstBody.updated).toBe(0);
      expect(firstBody.sessions).toHaveLength(2);
      expect(firstBody.sessions.map((s) => s.source_session_id)).toEqual(['src-a', 'src-b']);
      expect(firstBody.sessions.every((s) => s.updated === false)).toBe(true);
      expect(await sessionManager.listSessions({ projectId: project.id })).toHaveLength(2);

      // Повтор — те же сессии обновляются, дублей нет.
      const second = await app.request('/api/v2/sessions/import-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(second.status).toBe(200);
      const secondBody = (await second.json()) as {
        imported: number;
        updated: number;
        sessions: Array<{ id: string; source_session_id: string | null; updated: boolean }>;
      };
      expect(secondBody.imported).toBe(0);
      expect(secondBody.updated).toBe(2);
      expect(secondBody.sessions.map((s) => s.id)).toEqual(
        firstBody.sessions.map((s) => s.id),
      );
      expect(await sessionManager.listSessions({ projectId: project.id })).toHaveLength(2);
    });

    it('больше 200 сессий → 400 VALIDATION_ERROR', async () => {
      const { app } = createTestApp(tmpDir);
      const sessions = Array.from({ length: 201 }, (_v, i) => ({ title: `S${i}` }));
      const res = await app.request('/api/v2/sessions/import-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessions }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    });

    it('пустой список → 400 VALIDATION_ERROR', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/import-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessions: [] }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe('rate limit тяжёлых операций ресурса сессий', () => {
    it('GET /:id/export — 10/60c, 11-й → 429', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'E', userId: 'test-user' });
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push((await app.request(`/api/v2/sessions/${session.id}/export`)).status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
      expect(statuses[10]).toBe(429);
    });

    it('POST /:id/fork — 10/60c, 11-й → 429', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'F', userId: 'test-user' });
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push((await app.request(`/api/v2/sessions/${session.id}/fork`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })).status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
      expect(statuses[10]).toBe(429);
    });

    it('порог читается из live-геттера и применяется без рестарта (0 — без лимита)', async () => {
      let limit = 2;
      const { app, sessionManager } = createTestApp(tmpDir, undefined, () => limit);
      const session = await sessionManager.createSession({ title: 'L', userId: 'test-user' });

      const firstTwo: number[] = [];
      for (let i = 0; i < 2; i++) {
        firstTwo.push((await app.request(`/api/v2/sessions/${session.id}/export`)).status);
      }
      expect(firstTwo).toEqual([200, 200]);
      expect((await app.request(`/api/v2/sessions/${session.id}/export`)).status).toBe(429);

      // Runtime-смена порога на «без лимита» действует на следующий же запрос.
      limit = 0;
      expect((await app.request(`/api/v2/sessions/${session.id}/export`)).status).toBe(200);
    });
  });

  describe('GET /api/v2/sessions/:id/prompt (ADR-070 §2.5)', () => {
    it('возвращает манифест для существующей сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: testUser.id });

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as PromptInfoBody;
      expect(body.manifest).toBeTruthy();
      expect(body.manifest.totalChars).toBe(10);
      expect(body.history).toBeTruthy();
      expect(body.history.messages.count).toBe(2);
      expect(body.history.stateMessages[0]!.type).toBe('mode_change');
      expect(body.history.excluded.info).toBe(1);
      expect(body.promptState).toBeNull();
      expect(body.lastPromptMeta).toBeNull();
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent/prompt');
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('GET /api/v2/sessions/:id/stats (ADR-070 §2.6)', () => {
    it('возвращает агрегацию по агентам и пользователям', async () => {
      const profilesStore = new FileProfileStore({ dataDir: tmpDir });
      await profilesStore.getOrCreateProfile({ username: testUser.username });
      const profile = (await profilesStore.getProfileByUsername(testUser.username))!;
      await profilesStore.saveProfile({ ...profile, displayName: 'Test User' });

      const { app, sessionManager } = createTestApp(tmpDir, profilesStore);
      const session = await sessionManager.createSession({ title: 'S', userId: testUser.id });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.USER, seq: 0, origin: 'local',
        parts: [makeTextPart('hi')], content: 'hi', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false, author: testUser.username,
      });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
        parts: [makeTextPart('ok')], content: 'ok', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false, agentRole: 'developer',
        model: 'm', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        metadata: { duration_ms: 1000 },
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/stats`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionStatsBody;
      expect(body.session_id).toBe(session.id);
      const dev = body.agents.find((a) => a.agent_role === 'developer');
      expect(dev).toBeTruthy();
      expect(dev!.input_tokens).toBe(100);
      const user = body.users.find((u) => u.author === testUser.username);
      expect(user).toBeTruthy();
      expect(user!.messages).toBe(1);
      expect(user!.display_name).toBe('Test User');
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent/stats');
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('NOT_FOUND');
    });
  });
});

// ---------------------------------------------------------------------------
// ADR-089: видимость сессий/проектов по ролям и проектам (backend RBAC)
// ---------------------------------------------------------------------------

interface VisUser extends User {
  roles: string[];
}

const VIS_USERS: Record<string, VisUser> = {
  admin: { id: 'admin', username: 'admin', roles: ['ADMIN'] } as VisUser,
  lead: { id: 'lead', username: 'lead', roles: ['LEAD'] } as VisUser,
  member: { id: 'member', username: 'member', roles: ['USER'] } as VisUser,
  outsider: { id: 'outsider', username: 'outsider', roles: ['USER'] } as VisUser,
};

function visUserFromHeader(header: string | undefined): VisUser | null {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  return m ? VIS_USERS[m[1]!] ?? null : null;
}

function createVisibilityApp(
  tmpDir: string,
  opts: { projectStore: ProjectStore },
) {
  const app = new Hono();
  const kit = {
    requireAuth: async (c: Context, next: Next) => {
      const user = visUserFromHeader(c.req.header('Authorization'));
      if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
      c.set('user', user);
      await next();
    },
    requirePermission: () => async (_c: Context, next: Next) => { await next(); },
    getCurrentUser: async (c: Context) => visUserFromHeader(c.req.header('Authorization')),
    isAdmin: (c: { get(key: 'user'): unknown }) => {
      const u = c.get('user') as VisUser | undefined;
      return !!u && u.roles.includes('ADMIN');
    },
    hasRole: (c: { get(key: 'user'): unknown }, ...roles: string[]) => {
      const u = c.get('user') as VisUser | undefined;
      return !!u && roles.some((r) => u.roles.includes(r));
    },
  };
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const orchestrator = createMockOrchestrator();

  // Фейк: тот же минимальный набор guard'ов и заглушек, что и в createTestApp.
  const routes = createSessionRoutes(
    kit as unknown as SessionRoutesKit,
    sessionManager,
    new EventBus(),
    createMockQueueManager() as unknown as SessionRoutesQueue,
    orchestrator.createProcessMessage(),
    orchestrator as unknown as SessionRoutesOrchestrator,
    createMockEventHub() as unknown as SessionRoutesEventHub,
    undefined,
    opts.projectStore,
    undefined,
  );
  app.route('/api/v2/sessions', routes);
  return { app, sessionManager };
}

describe('Session visibility (ADR-089, backend RBAC)', () => {
  let tmpDir: string;
  let projectStore: ProjectStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-vis-'));
    projectStore = new ProjectStore({ dataDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function auth(user: string) {
    return { Authorization: `Bearer ${user}` };
  }

  it('LEAD/ADMIN видят все сессии', async () => {
    const { app, sessionManager } = createVisibilityApp(tmpDir, { projectStore });
    await sessionManager.createSession({ title: 'a', userId: 'outsider' });
    await sessionManager.createSession({ title: 'b', userId: 'member' });

    for (const role of ['lead', 'admin']) {
      const res = await app.request('/api/v2/sessions', { headers: auth(role) });
      expect(res.status, role).toBe(200);
      // Контракт v2: список сессий — объект-страница `{sessions, total, ...}`.
      const body = (await res.json()) as { sessions: unknown[] };
      expect(body.sessions.length, role).toBe(2);
    }
  });

  it('USER видит свои и сессии своих проектов, но не чужие личные', async () => {
    const { app, sessionManager } = createVisibilityApp(tmpDir, { projectStore });
    const project = projectStore.create('P', 'member');
    await projectStore.save(project);

    await sessionManager.createSession({ title: 'mine', userId: 'member' });
    await sessionManager.createSession({ title: 'project', userId: 'lead', projectId: project.id });
    await sessionManager.createSession({ title: 'foreign', userId: 'outsider' });

    const res = await app.request('/api/v2/sessions', { headers: auth('member') });
    const body = (await res.json()) as { sessions: Array<{ name: string }> };
    expect(body.sessions.map((s) => s.name).sort()).toEqual(['mine', 'project']);
  });

  it('участник проекта открывает сессию проекта по id (не 403)', async () => {
    const { app, sessionManager } = createVisibilityApp(tmpDir, { projectStore });
    const project = projectStore.create('P', 'lead');
    project.members['member'] = ProjectRole.VIEWER;
    await projectStore.save(project);
    const session = await sessionManager.createSession({ title: 'shared', userId: 'lead', projectId: project.id });

    const res = await app.request(`/api/v2/sessions/${session.id}/status`, { headers: auth('member') });
    expect(res.status).toBe(200);
  });

  it('посторонний не открывает сессию чужого проекта по id → 403', async () => {
    const { app, sessionManager } = createVisibilityApp(tmpDir, { projectStore });
    const project = projectStore.create('P', 'lead');
    await projectStore.save(project);
    const session = await sessionManager.createSession({ title: 'shared', userId: 'lead', projectId: project.id });

    const res = await app.request(`/api/v2/sessions/${session.id}/status`, { headers: auth('outsider') });
    expect(res.status).toBe(403);
  });
});
