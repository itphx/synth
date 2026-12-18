import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes, dropTerminalContextFromHistory, type SessionRoutesDeps } from './sessions.js';
import {
  SessionManager,
  EventBus,
  FileStore,
  FileProfileStore,
  DEFAULT_AGENT_ID,
  BackgroundRunService,
  MemoryBackgroundRunRepository,
} from '../../index.js';
import { ProjectStore } from '../../storage/project-store.js';
// PROP-141 (Часть D): сервис переноса сессии между проектами.
import { SessionMoveService } from '../../sessions/move-service.js';
import { WorktreeService } from '../../engine/worktree/service.js';
import { MemoryWorktreeRepository } from '../../storage/memory/worktrees.js';
import type { AuthKit } from '../../auth/local.js';
import { projectEventChannel, MessageRole, generateId, makeTextPart, nowISO, ProjectRole, DEFAULT_CONTEXT_WINDOW } from '@itphx/synth-shared';
import type {
  ContextWindowPolicy,
  Message,
  ProfileStore,
  Project,
  ProviderConfig,
  Session,
  BackgroundRunRecord,
  SessionStats,
} from '@itphx/synth-shared';
// P3-core: проверка «влезает ли промпт» и ручная компактизация — код движка.
import { ChatOrchestrator } from '../../engine/orchestrator.js';
import type { ContextBuilder } from '../../engine/context/builder.js';
import type { MutateMetaOptions, SessionMeta } from '../../storage/ports/session-repository.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import type { PromptDiagnostics } from '../../engine/orchestrator.js';
import { recordLastTurn } from '../../engine/orchestrator/last-turn.js';

const execFileAsync = promisify(execFile);

/** Тип middleware (как в `createSessionRoutes`). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * Страница списка сессий (`GET /api/v2/sessions`): контракт v2 — объект
 * `{sessions, total, offset, limit, next_offset}` (массив больше не возвращается).
 */
interface SessionListPage {
  sessions: Array<{
    id?: string;
    name?: string | null;
    project_id?: string | null;
    owner_id?: string | null;
    pending_count?: number;
    pending_messages?: Array<{ content?: string }>;
    status?: Record<string, unknown>;
    [key: string]: unknown;
  }>;
  total: number;
  /** Число основных (не саб-агентских) сессий в фильтре (аддитивное поле). */
  main_total?: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

/**
 * Тело ошибки HTTP-ответа: код, сообщение и детали привязанного состояния
 * (PROP-141, Часть D — `409 SESSION_HAS_ATTACHED_STATE`).
 */
interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: {
      active_turn?: boolean;
      processes?: { count?: number; items?: Array<{ id?: string; kind?: string; name?: string }> };
    };
  };
}

/** Страница истории сообщений (`GET /api/v2/sessions/:id/messages`). */
interface MessageListPage {
  messages: Array<{
    index?: number;
    id?: string;
    seq?: number;
    content?: string;
    [key: string]: unknown;
  }>;
  session_id: string;
  has_more: boolean;
  next_before: number | null;
}

/**
 * DTO одной сессии (`POST /sessions`, `GET/PATCH /sessions/:id`) — поля
 * `serializeSession` (`snake_case`); описаны только используемые тестами.
 */
interface SessionDetail {
  id: string;
  name?: string | null;
  mode?: string;
  mode_applicable?: boolean;
  project_id?: string | null;
  icon?: string | null;
  color?: string | null;
  context_usage?: { tokens?: number; limit?: number; estimated?: boolean } | null;
  [key: string]: unknown;
}

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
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

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    // ADR-036: обфускация user-сообщения перед записью в историю. Без неё
    // `POST /:id/prompt` падает `TypeError` (роут зовёт метод у оркестратора).
    obfuscateUserMessageForHistory: vi.fn(async (_sessionId: string, message: unknown) => message),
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

function createTestApp(
  tmpDir: string,
  profilesStore?: ProfileStore,
  opts?: {
    resolveDefaultAgent?: () => string | Promise<string>;
    /** userId запроса (core — 'local'; backend — id пользователя). */
    resolveUserId?: (c: Context) => string | Promise<string>;
    /**
     * ADR-140 Ф2: снимок групп пользователя запроса (claim IdP) — кладётся в
     * принципал хода при приёме ввода. Не задан/`undefined` — групп нет
     * (fail-closed).
     */
    resolveUserGroups?: (c: Context) => readonly string[] | undefined;
    /**
     * Правило доступа к сессии по id (prefix-guard). Как в managed backend:
     * владелец сессии или `ADMIN`.
     */
    canAccess?: (session: Session, c: Context, userId: string) => boolean | Promise<boolean>;
  },
  requestSessionService?: unknown,
  /**
   * Доп. зависимости роутов. Объект — как есть; функция — получает собранные
   * инстансы (нужно для сервисов, которые строятся вокруг них, напр. сервиса
   * переноса сессии — PROP-141, Часть D).
   */
  extraDeps?:
    | Partial<SessionRoutesDeps>
    | ((ctx: {
      sessionManager: SessionManager;
      projectStore: ProjectStore;
      eventBus: EventBus;
    }) => Partial<SessionRoutesDeps>),
  /** Middleware до регистрации роутов (напр. подстановка service-key). */
  beforeRoutes?: Middleware,
) {
  const app = new Hono();
  const fileStore = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(fileStore);
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator();

  const resolvedExtraDeps = typeof extraDeps === 'function'
    ? extraDeps({ sessionManager, projectStore, eventBus })
    : extraDeps ?? {};

  const sessionRoutes = createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus,
      // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
      queueManager: queueManager as unknown as SessionRoutesDeps['queueManager'],
      processMessage: orchestrator.createProcessMessage(),
      // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
      orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
      projectStore,
      profilesStore,
      // Фейк: вместо funnel-сервиса тест передаёт шпион с `request`.
      ...(requestSessionService ? { requestSessionService: requestSessionService as SessionRoutesDeps['requestSessionService'] } : {}),
      ...resolvedExtraDeps,
    },
    opts ?? {},
  );

  if (beforeRoutes) app.use('*', beforeRoutes);
  app.route('/api/v2/sessions', sessionRoutes);
  return { app, sessionManager, projectStore, eventBus, queueManager };
}

describe('Session API Routes (PATCH mode)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-mode-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('PATCH /api/v2/sessions/:id с полем mode', () => {
    it('переключает режим сессии в plan', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'plan' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDetail;
      expect(body.mode).toBe('plan');
    });

    it('переключает режим сессии в act', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'act' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDetail;
      expect(body.mode).toBe('act');
    });

    it('переключает режим сессии в yolo', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'yolo' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDetail;
      expect(body.mode).toBe('yolo');
      const reloaded = await sessionManager.getSession(session.id);
      expect(reloaded?.mode).toBe('yolo');
    });

    it('сериализованная сессия содержит mode_applicable', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'plan' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDetail;
      expect(typeof body.mode_applicable).toBe('boolean');
    });

    it('сохраняет mode в хранилище (переживает чтение сессии)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'plan' }),
      });
      const reloaded = await sessionManager.getSession(session.id);
      expect(reloaded?.mode).toBe('plan');
    });

    it('отклоняет невалидный mode', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'auto' }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error?.code).toBe('VALIDATION_ERROR');
      const reloaded = await sessionManager.getSession(session.id);
      expect(reloaded?.mode).toBeUndefined();
    });

    it('отклоняет mode не-строку', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 42 }),
      });
      expect(res.status).toBe(400);
    });

    it('отклоняет невалидный settings.reasoningLevel', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { reasoningLevel: 'bogus' } }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error?.code).toBe('VALIDATION_ERROR');
      const reloaded = await sessionManager.getSession(session.id);
      expect(reloaded?.settings.reasoningLevel).toBeUndefined();
    });

    it('обновляет валидные settings и сохраняет их', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { reasoningLevel: 'medium' } }),
      });
      expect(res.status).toBe(200);
      const reloaded = await sessionManager.getSession(session.id);
      expect(reloaded?.settings.reasoningLevel).toBe('medium');
    });

    it('mode обновляется вместе с другими полями в одном PATCH', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'Old', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Title', mode: 'plan' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDetail;
      expect(body.name).toBe('New Title');
      expect(body.mode).toBe('plan');
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'plan' }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  describe('PATCH /api/v2/sessions/:id с полем project_id', () => {
    it('привязывает сессию к существующему проекту', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('Proj', 'u1');
      await projectStore.save(project);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: project.id }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionDetail;
      expect(body.project_id).toBe(project.id);
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.projectId).toBe(project.id);
    });

    it('валидирует несуществующий проект и возвращает 400 PROJECT_NOT_FOUND', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await app.request(`/api/v2/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: 'missing' }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error?.code).toBe('PROJECT_NOT_FOUND');
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.projectId).toBeUndefined();
    });

    it('смена проекта сбрасывает planApproved', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const p1 = projectStore.create('P1', 'u1');
      const p2 = projectStore.create('P2', 'u1');
      await projectStore.save(p1);
      await projectStore.save(p2);

      const session = await sessionManager.createSession({ title: 'S', userId: 'local', projectId: p1.id });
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
      const p1 = projectStore.create('P1', 'u1');
      const p2 = projectStore.create('P2', 'u1');
      await projectStore.save(p1);
      await projectStore.save(p2);

      const session = await sessionManager.createSession({ title: 'S', userId: 'local', projectId: p1.id });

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

    /**
     * ADR-114 §3.4: привязка к worktree принадлежит проекту — при переносе
     * сессии в другой проект она снимается, и факт снятия виден в событии
     * `session.moved` (`worktree_detached`).
     */
    it('смена проекта снимает привязку к worktree (session.moved: worktree_detached)', async () => {
      const { app, sessionManager, projectStore, eventBus } = createTestApp(tmpDir);
      const p1 = projectStore.create('P1', 'u1');
      const p2 = projectStore.create('P2', 'u1');
      await projectStore.save(p1);
      await projectStore.save(p2);

      const session = await sessionManager.createSession({ title: 'S', userId: 'local', projectId: p1.id });
      await sessionManager.withLock(session.id, async (s) => {
        s.worktree = {
          worktreeId: 'wkt_test',
          projectId: p1.id,
          directory: join(tmpDir, 'worktrees', 'feature-x'),
          branch: 'feature/x',
        };
        await sessionManager.saveSession(s);
      });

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
      expect(moved?.worktree_detached).toBe(true);

      // Привязка снята и сохранена в хранилище.
      const persisted = await sessionManager.getSession(session.id);
      expect(persisted?.projectId).toBe(p2.id);
      expect(persisted?.worktree).toBeUndefined();
    });

    it('смена проекта без привязки к worktree: worktree_detached не публикуется', async () => {
      const { app, sessionManager, projectStore, eventBus } = createTestApp(tmpDir);
      const p1 = projectStore.create('P1', 'u1');
      const p2 = projectStore.create('P2', 'u1');
      await projectStore.save(p1);
      await projectStore.save(p2);

      const session = await sessionManager.createSession({ title: 'S', userId: 'local', projectId: p1.id });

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
      expect(moved?.worktree_detached).toBeUndefined();
    });
  });

  describe('GET /api/v2/sessions/:id/prompt (ADR-070 §2.5)', () => {
    it('возвращает манифест и promptMeta для существующей сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as PromptDiagnostics;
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
      expect(body.error?.code).toBe('NOT_FOUND');
    });
  });

  describe('GET /api/v2/sessions/:id/messages — QC-поля (ADR-034)', () => {
    it('отдаёт персистентные qa_pass/qa_reason сообщения', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
        parts: [makeTextPart('answer')], content: 'answer', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false,
        qa_pass: true, qa_reason: 'qc.all_passed',
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/messages`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      expect(body.session_id).toBe(session.id);
      expect(body.messages[0]!.qa_pass).toBe(true);
      expect(body.messages[0]!.qa_reason).toBe('qc.all_passed');
    });

    it('legacy-сообщение без QC-полей не содержит ключей (бейдж не появляется)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
        parts: [makeTextPart('legacy')], content: 'legacy', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false,
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/messages`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      expect('qa_pass' in body.messages[0]!).toBe(false);
      expect('qa_reason' in body.messages[0]!).toBe(false);
    });
  });

  describe('GET /api/v2/sessions/:id/messages — пагинация истории', () => {
    /** Сессия с N сообщениями (`seq` 1..N, по порядку). */
    async function seedHistory(count: number) {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      for (let i = 1; i <= count; i += 1) {
        await sessionManager.addMessage(session.id, {
          id: generateId(), role: MessageRole.USER, seq: i, origin: 'local',
          parts: [makeTextPart(`m${i}`)], content: `m${i}`, createdAt: nowISO(),
          disabled: false, pinned: false, hidden: false,
        });
      }
      return { app, sessionManager, session };
    }

    it('последняя страница: без before отдаются самые новые, has_more=false', async () => {
      const { app, session } = await seedHistory(5);

      const res = await app.request(`/api/v2/sessions/${session.id}/messages?limit=2`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      expect(body.messages.map((m) => m.content)).toEqual(['m4', 'm5']);
      expect(body.session_id).toBe(session.id);
      expect(body.has_more).toBe(true);
      expect(body.next_before).toBe(4);
      // `index` — позиция в ПОЛНОЙ истории, а не в странице.
      expect(body.messages.map((m) => m.index)).toEqual([3, 4]);
    });

    it('последняя страница без before: has_more=false, next_before=null', async () => {
      const { app, session } = await seedHistory(3);

      const res = await app.request(`/api/v2/sessions/${session.id}/messages`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      expect(body.messages).toHaveLength(3);
      expect(body.has_more).toBe(false);
      expect(body.next_before).toBeNull();
    });

    it('before — исключающий курсор: страница строго старше', async () => {
      const { app, session } = await seedHistory(5);

      const res = await app.request(`/api/v2/sessions/${session.id}/messages?limit=2&before=4`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      expect(body.messages.map((m) => m.content)).toEqual(['m2', 'm3']);
      expect(body.has_more).toBe(true);
      expect(body.next_before).toBe(2);
    });

    it('постраничный обход до конца истории (next_before → before)', async () => {
      const { app, session } = await seedHistory(5);
      const pages: string[][] = [];
      let before: number | undefined;
      for (let step = 0; step < 5; step += 1) {
        const query = before === undefined ? '?limit=2' : `?limit=2&before=${before}`;
        const res = await app.request(`/api/v2/sessions/${session.id}/messages${query}`);
        const body = (await res.json()) as MessageListPage;
        pages.push(body.messages.map((m) => m.content ?? ''));
        if (!body.has_more || body.next_before === null) break;
        before = body.next_before;
      }
      // Страницы идут от новых к старым; внутри страницы порядок хронологический.
      expect(pages).toEqual([['m4', 'm5'], ['m2', 'm3'], ['m1']]);
    });

    /**
     * Сессия с историей произвольной формы (`seq`/`ord` задаются вручную).
     * `addMessage` перезаписывает `seq = 0` (falsy) на позицию, поэтому
     * legacy-форму кладём в `session.messages` и сохраняем целиком.
     */
    async function seedCustomHistory(
      entries: Array<{ seq?: number; ord?: number; content: string }>,
    ) {
      const { app, sessionManager } = createTestApp(tmpDir);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      session.messages = entries.map((entry) => ({
        id: generateId(),
        role: MessageRole.USER,
        seq: entry.seq ?? 0,
        ord: entry.ord,
        origin: 'local',
        parts: [makeTextPart(entry.content)],
        content: entry.content,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
      }));
      await sessionManager.saveSession(session);
      return { app, sessionManager, session };
    }

    it('legacy с немонотонным seq (0,0,0,1,2,3): обход по позиции отдаёт всю историю без пустых страниц', async () => {
      const { app, session } = await seedCustomHistory([
        { seq: 0, content: 'm1' },
        { seq: 0, content: 'm2' },
        { seq: 0, content: 'm3' },
        { seq: 1, content: 'm4' },
        { seq: 2, content: 'm5' },
        { seq: 3, content: 'm6' },
      ]);

      const pages: string[][] = [];
      const cursors: Array<number | null> = [];
      let before: number | undefined;
      for (let step = 0; step < 6; step += 1) {
        const query = before === undefined ? '?limit=2' : `?limit=2&before=${before}`;
        const res = await app.request(`/api/v2/sessions/${session.id}/messages${query}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as MessageListPage;
        expect(body.messages.length).toBeGreaterThan(0);
        pages.push(body.messages.map((m) => m.content ?? ''));
        cursors.push(body.next_before);
        // Курсор позиции не может быть 0: `before=0` отдал бы пустую страницу.
        if (body.has_more) expect(body.next_before).not.toBe(0);
        if (!body.has_more || body.next_before === null) break;
        before = body.next_before;
      }

      // Все 6 сообщений ровно по одному разу, ни одной пустой страницы.
      expect(pages.flat().sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
      expect(pages.flat()).toHaveLength(6);
      expect(cursors.at(-1)).toBeNull();
    });

    it('дубли seq, но монотонный ord: курсор строится по ord, обход корректен', async () => {
      const { app, session } = await seedCustomHistory([
        { seq: 1, ord: 1, content: 'm1' },
        { seq: 1, ord: 2, content: 'm2' },
        { seq: 2, ord: 3, content: 'm3' },
        { seq: 2, ord: 4, content: 'm4' },
        { seq: 3, ord: 5, content: 'm5' },
        { seq: 3, ord: 6, content: 'm6' },
      ]);

      const pages: string[][] = [];
      const cursors: number[] = [];
      let before: number | undefined;
      for (let step = 0; step < 6; step += 1) {
        const query = before === undefined ? '?limit=2' : `?limit=2&before=${before}`;
        const res = await app.request(`/api/v2/sessions/${session.id}/messages${query}`);
        const body = (await res.json()) as MessageListPage;
        expect(body.messages.length).toBeGreaterThan(0);
        pages.push(body.messages.map((m) => m.content ?? ''));
        if (!body.has_more || body.next_before === null) {
          expect(body.next_before).toBeNull();
          break;
        }
        cursors.push(body.next_before);
        before = body.next_before;
      }

      expect(pages).toEqual([['m5', 'm6'], ['m3', 'm4'], ['m1', 'm2']]);
      // Курсор — значение `ord` первой записи страницы (seq дал бы 3, 2).
      expect(cursors).toEqual([5, 3]);
    });

    it('limit больше длины истории → вся история одной страницей', async () => {
      const { app, session } = await seedHistory(3);

      const res = await app.request(`/api/v2/sessions/${session.id}/messages?limit=500`);

      const body = (await res.json()) as MessageListPage;
      expect(body.messages).toHaveLength(3);
      expect(body.has_more).toBe(false);
      expect(body.next_before).toBeNull();
    });

    it('невалидный before → 400 VALIDATION_ERROR', async () => {
      const { app, session } = await seedHistory(2);

      const res = await app.request(`/api/v2/sessions/${session.id}/messages?before=abc`);

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('невалидный limit → 400 VALIDATION_ERROR', async () => {
      const { app, session } = await seedHistory(2);

      const res = await app.request(`/api/v2/sessions/${session.id}/messages?limit=-1`);

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /api/v2/sessions — пагинация списка', () => {
    it('limit/offset режут страницу, next_offset указывает следующую', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      await sessionManager.createSession({ title: 'A', userId: 'local' });
      await sessionManager.createSession({ title: 'B', userId: 'local' });
      await sessionManager.createSession({ title: 'C', userId: 'local' });

      const first = (await (await app.request('/api/v2/sessions?limit=2')).json()) as SessionListPage;
      expect(first.sessions).toHaveLength(2);
      expect(first.total).toBe(3);
      expect(first.offset).toBe(0);
      expect(first.limit).toBe(2);
      expect(first.next_offset).toBe(2);

      const second = (await (await app.request('/api/v2/sessions?limit=2&offset=2')).json()) as SessionListPage;
      expect(second.sessions).toHaveLength(1);
      expect(second.total).toBe(3);
      expect(second.offset).toBe(2);
      expect(second.next_offset).toBeNull();
    });

    it('limit выше максимума обрезается до 500', async () => {
      const { app } = createTestApp(tmpDir);

      const body = (await (await app.request('/api/v2/sessions?limit=100000')).json()) as SessionListPage;
      expect(body.limit).toBe(500);
    });

    it('невалидный limit/offset → 400 VALIDATION_ERROR', async () => {
      const { app } = createTestApp(tmpDir);

      const badLimit = await app.request('/api/v2/sessions?limit=abc');
      expect(badLimit.status).toBe(400);
      expect(((await badLimit.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

      const badOffset = await app.request('/api/v2/sessions?offset=-5');
      expect(badOffset.status).toBe(400);
      expect(((await badOffset.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    });

    it('offset за концом выборки → пустая страница, next_offset=null (курсор не застревает)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      await sessionManager.createSession({ title: 'A', userId: 'local' });

      const body = (await (await app.request('/api/v2/sessions?offset=99')).json()) as SessionListPage;
      expect(body.sessions).toHaveLength(0);
      expect(body.total).toBe(1);
      expect(body.next_offset).toBeNull();
    });

    /**
     * Левое дерево красит название сессии по `status.last_turn` (durable-исход
     * последнего хода), не читая историю. Сессия без записи (legacy/первый ход)
     * отдаёт `null` и не ломает снимок списка.
     */
    it('status.last_turn: null у сессии без завершённого хода, объект — после записи', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const created = await sessionManager.createSession({ title: 'A', userId: 'local' });

      const fresh = (await (await app.request('/api/v2/sessions')).json()) as SessionListPage;
      expect(fresh.sessions).toHaveLength(1);
      expect((fresh.sessions[0]!.status as Record<string, unknown>).last_turn).toBeNull();

      // Запись исхода (та же точечная мутация, что у финализатора хода).
      await recordLastTurn(sessionManager, created.id, {
        outcome: 'completed',
        now: new Date('2026-01-02T03:04:05.000Z'),
      });

      const after = (await (await app.request('/api/v2/sessions')).json()) as SessionListPage;
      expect((after.sessions[0]!.status as Record<string, unknown>).last_turn).toEqual({
        outcome: 'completed',
        at: '2026-01-02T03:04:05.000Z',
      });
    });
  });

  /**
   * Адресная догрузка групп дерева (репорт владельца):
   *
   * - `?project_id=none` — сессии **без проекта**. Другого способа выразить
   *   это у `GET /sessions` нет (пустой параметр = «фильтра нет»), а группе
   *   «Без проекта» нужна своя страница, а не глобальная;
   * - `main_total` — число основных (не саб-агентских) сессий в фильтре, не
   *   зависит от `limit`/`offset`: бейдж группы и обещание «Показать ещё N»
   *   не должны зависеть от пагинации. Раньше остаток считался от глобального
   *   `nextOffset` и кликал кнопку, добавлявшую 4 строки вместо 11.
   */
  describe('GET /api/v2/sessions — project_id=none и main_total', () => {
    it('project_id=none отдаёт только сессии без проекта (total/sessions)', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('P', 'local');
      await sessionManager.createSession({ title: 'NoProject-1', userId: 'local' });
      await sessionManager.createSession({ title: 'NoProject-2', userId: 'local' });
      await sessionManager.createSession({ title: 'InProject', userId: 'local', projectId: project.id });

      const body = (await (await app.request('/api/v2/sessions?project_id=none')).json()) as SessionListPage;

      expect(body.sessions).toHaveLength(2);
      expect(body.total).toBe(2);
      expect(body.sessions.every((s) => s.project_id === null || s.project_id === undefined)).toBe(true);
      // `none` — не remote-ref: гибридного отказа `REMOTE_UNAVAILABLE` нет.
      expect(body.offset).toBe(0);
    });

    it('project_id=none не мешает фильтру по конкретному проекту', async () => {
      const { app, sessionManager, projectStore } = createTestApp(tmpDir);
      const project = projectStore.create('P', 'local');
      await sessionManager.createSession({ title: 'NoProject', userId: 'local' });
      await sessionManager.createSession({ title: 'InProject', userId: 'local', projectId: project.id });

      const body = (await (await app.request(`/api/v2/sessions?project_id=${project.id}`)).json()) as SessionListPage;

      expect(body.sessions).toHaveLength(1);
      expect(body.total).toBe(1);
      expect(body.sessions[0]!.project_id).toBe(project.id);
    });

    it('main_total не считает саб-агентские сессии', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const parent = await sessionManager.createSession({ title: 'Main', userId: 'local' });
      await sessionManager.createSession({ title: 'Main-2', userId: 'local' });
      await sessionManager.createSession({
        title: 'Child',
        userId: 'local',
        parentId: parent.id,
        sessionOrigin: 'subagent',
      });

      const body = (await (await app.request('/api/v2/sessions')).json()) as SessionListPage;

      // В странице три записи (саб-агент — тоже сессия), а основных — две.
      expect(body.total).toBe(3);
      expect(body.main_total).toBe(2);
    });

    it('main_total одинаков при limit=1&offset=0 и limit=100 (не зависит от пагинации)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      for (let i = 0; i < 5; i += 1) {
        await sessionManager.createSession({ title: `S${i}`, userId: 'local' });
      }

      const narrow = (await (await app.request('/api/v2/sessions?limit=1&offset=0')).json()) as SessionListPage;
      const wide = (await (await app.request('/api/v2/sessions?limit=100')).json()) as SessionListPage;
      const last = (await (await app.request('/api/v2/sessions?limit=1&offset=4')).json()) as SessionListPage;

      expect(narrow.sessions).toHaveLength(1);
      expect(wide.sessions).toHaveLength(5);
      expect(narrow.main_total).toBe(5);
      expect(wide.main_total).toBe(5);
      // Последняя страница пустого остатка — тот же счёт.
      expect(last.main_total).toBe(5);
      // Архивная (скрытая по умолчанию) в счёт не входит — она не в фильтре.
      expect(narrow.main_total).toBe(narrow.total);
    });
  });

  describe('POST /api/v2/sessions — агент по умолчанию', () => {
    it('без settings.agentRole берёт значение из resolveDefaultAgent', async () => {
      const { app, sessionManager } = createTestApp(tmpDir, undefined, { resolveDefaultAgent: () => 'researcher' });
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'S' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDetail;
      const stored = await sessionManager.getSession(body.id);
      expect(stored?.settings.agentRole).toBe('researcher');
    });

    it('явный settings.agentRole приоритетнее resolveDefaultAgent', async () => {
      const { app, sessionManager } = createTestApp(tmpDir, undefined, { resolveDefaultAgent: () => 'researcher' });
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'S', settings: { agentRole: 'fixer' } }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDetail;
      const stored = await sessionManager.getSession(body.id);
      expect(stored?.settings.agentRole).toBe('fixer');
    });

    it('без resolveDefaultAgent использует DEFAULT_AGENT_ID', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'S' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDetail;
      const stored = await sessionManager.getSession(body.id);
      expect(stored?.settings.agentRole).toBe(DEFAULT_AGENT_ID);
    });
  });

  describe('POST /api/v2/sessions — settings размышлений (reasoning/effort)', () => {
    it('сохраняет settings.reasoningLevel (без PATCH настройка уже действует)', async () => {
      const { app, sessionManager } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'S', settings: { reasoningLevel: 'high' } }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as SessionDetail;
      const stored = await sessionManager.getSession(body.id);
      expect(stored?.settings.reasoningLevel).toBe('high');
    });
  });

  describe('GET /api/v2/sessions/:id/stats (ADR-070 §2.6)', () => {
    it('возвращает агрегацию по агентам и пользователям', async () => {
      const profilesStore = new FileProfileStore({ dataDir: tmpDir });
      await profilesStore.getOrCreateProfile({ username: 'local' });
      const profile = (await profilesStore.getProfileByUsername('local'))!;
      await profilesStore.saveProfile({ ...profile, displayName: 'Local Dev' });

      const { app, sessionManager } = createTestApp(tmpDir, profilesStore);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.USER, seq: 0, origin: 'local',
        parts: [makeTextPart('hi')], content: 'hi', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false, author: 'local',
      });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
        parts: [makeTextPart('ok')], content: 'ok', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false, agentRole: 'fixer',
        model: 'm', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        metadata: { duration_ms: 1000 },
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/stats`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionStats;
      expect(body.session_id).toBe(session.id);
      expect(Array.isArray(body.agents)).toBe(true);
      expect(Array.isArray(body.users)).toBe(true);
      const dev = body.agents.find((a) => a.agent_role === 'fixer');
      expect(dev).toBeTruthy();
      expect(dev!.messages).toBe(1);
      expect(dev!.input_tokens).toBe(100);
      expect(dev!.output_tps).toBe(10);
      const local = body.users.find((u) => u.author === 'local');
      expect(local).toBeTruthy();
      expect(local!.messages).toBe(1);
      expect(local!.display_name).toBe('Local Dev');
    });

    it('возвращает 404 для отсутствующей сессии', async () => {
      const { app } = createTestApp(tmpDir);
      const res = await app.request('/api/v2/sessions/non-existent/stats');
      expect(res.status).toBe(404);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('fallback на username при пустом displayName', async () => {
      const profilesStore = new FileProfileStore({ dataDir: tmpDir });
      await profilesStore.getOrCreateProfile({ username: 'local' });
      const profile = (await profilesStore.getProfileByUsername('local'))!;
      await profilesStore.saveProfile({ ...profile, displayName: '' });

      const { app, sessionManager } = createTestApp(tmpDir, profilesStore);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      await sessionManager.addMessage(session.id, {
        id: generateId(), role: MessageRole.USER, seq: 0, origin: 'local',
        parts: [makeTextPart('hi')], content: 'hi', createdAt: nowISO(),
        disabled: false, pinned: false, hidden: false, author: 'local',
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/stats`);
      const body = (await res.json()) as SessionStats;
      expect(body.users.find((u) => u.author === 'local')!.display_name).toBe('local');
    });
  });
});

describe('Session API Routes (icon/color)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-meta-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('POST сохраняет валидные icon/color и отдаёт их в DTO', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const res = await app.request('/api/v2/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'S', icon: 'rocket', color: 'a11' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as SessionDetail;
    expect(body.icon).toBe('rocket');
    expect(body.color).toBe('a11');
    const stored = await sessionManager.getSession(body.id);
    expect(stored?.icon).toBe('rocket');
    expect(stored?.color).toBe('a11');
  });

  it('POST невалидный icon → 400 VALIDATION_ERROR с перечнем ключей', async () => {
    const { app } = createTestApp(tmpDir);
    const res = await app.request('/api/v2/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'S', icon: '🚀' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('VALIDATION_ERROR');
    expect(body.error?.message ?? '').toContain('code');
  });

  it('PATCH обновляет icon/color', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ icon: 'heart', color: 'a1' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionDetail;
    expect(body.icon).toBe('heart');
    expect(body.color).toBe('a1');
    const reloaded = await sessionManager.getSession(session.id);
    expect(reloaded?.icon).toBe('heart');
    expect(reloaded?.color).toBe('a1');
  });

  it('PATCH невалидный color (алиас red при записи не принимается) → 400, значение не меняется', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local', color: 'a11' });
    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ color: 'red' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    expect((await sessionManager.getSession(session.id))?.color).toBe('a11');
  });

  it('PATCH null сбрасывает icon/color', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', icon: 'rocket', color: 'a7',
    });
    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ icon: null, color: null }),
    });
    expect(res.status).toBe(200);
    const reloaded = await sessionManager.getSession(session.id);
    expect(reloaded?.icon).toBeUndefined();
    expect(reloaded?.color).toBeUndefined();
    const body = (await res.json()) as SessionDetail;
    expect(body.icon).toBeNull();
    expect(body.color).toBeNull();
  });

  it('GET отдаёт null для сессии без icon/color', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const res = await app.request(`/api/v2/sessions/${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionDetail;
    expect(body.icon).toBeNull();
    expect(body.color).toBeNull();
  });
});

describe('POST /api/v2/sessions — ADR-089 funnel', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-funnel-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('при заданном funnel вызывает request с ожидаемым SessionRequest', async () => {
    // F-P1 (security-аудит): `parentId` — ссылка на ресурс, поэтому создание
    // ребёнка с несуществующим id теперь отклоняется (400). Родитель — реальная
    // сессия того же владельца: проверяется именно проводка funnel, а не доступ.
    // F-P1b (security-аудит): то же для `projectId` — несуществующий проект
    // отклоняется (400 PROJECT_NOT_FOUND), поэтому проект тоже реальный.
    const request = vi.fn();
    const { app, sessionManager, projectStore } = createTestApp(tmpDir, undefined, undefined, { request });
    const parent = await sessionManager.createSession({ title: 'Родитель', userId: 'local' });
    const project = projectStore.create('Funnel project', 'local');
    await projectStore.save(project);
    const created = await sessionManager.createSession({ title: 'Funnel session', userId: 'local' });
    request.mockResolvedValue(created);

    const res = await app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Funnel session',
        project_id: project.id,
        icon: 'rocket',
        color: 'a1',
        session_origin: 'subagent',
        parent_id: parent.id,
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as SessionDetail;
    expect(body.id).toBe(created.id);
    expect(request).toHaveBeenCalledOnce();
    const [reqArg, optsArg] = request.mock.calls[0]!;
    expect(reqArg).toMatchObject({
      initiator: 'user',
      intent: 'explicit',
      title: 'Funnel session',
      projectId: project.id,
      icon: 'rocket',
      color: 'a1',
      sessionOrigin: 'subagent',
      parentId: parent.id,
    });
    expect(optsArg).toEqual({ userId: 'local' });
  });

  it('без funnel создаёт сессию напрямую и сохраняет sessionOrigin (fallback)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const res = await app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Fallback', session_origin: 'subagent' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as SessionDetail;
    const stored = await sessionManager.getSession(body.id);
    expect(stored?.title).toBe('Fallback');
    expect(stored?.sessionOrigin).toBe('subagent');
  });
});

describe('GET /api/v2/sessions — фильтр project_id', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-project-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('?project_id=<local> возвращает только сессии этого проекта', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    await sessionManager.createSession({ title: 'A', userId: 'local', projectId: 'proj-1' });
    await sessionManager.createSession({ title: 'B', userId: 'local', projectId: 'proj-2' });
    await sessionManager.createSession({ title: 'C', userId: 'local' });

    const res = await app.request('/api/v2/sessions?project_id=proj-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]!.project_id).toBe('proj-1');
    expect(body.total).toBe(1);
  });

  it('без project_id возвращает все сессии', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    await sessionManager.createSession({ title: 'A', userId: 'local', projectId: 'proj-1' });
    await sessionManager.createSession({ title: 'B', userId: 'local', projectId: 'proj-2' });
    await sessionManager.createSession({ title: 'C', userId: 'local' });

    const res = await app.request('/api/v2/sessions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions).toHaveLength(3);
    expect(body.total).toBe(3);
    expect(body.next_offset).toBeNull();
  });

  it('?project_id=<несуществующий> возвращает пустой список', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    await sessionManager.createSession({ title: 'A', userId: 'local', projectId: 'proj-1' });

    const res = await app.request('/api/v2/sessions?project_id=missing');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  it('remote:-ref не фильтруется локально (без remote-клиента)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    await sessionManager.createSession({ title: 'A', userId: 'local', projectId: 'proj-1' });
    await sessionManager.createSession({ title: 'B', userId: 'local' });

    const res = await app.request('/api/v2/sessions?project_id=remote:abc');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions).toHaveLength(2);
  });
});

describe('GET /api/v2/sessions — видимость по ролям/проектам (ADR-089)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-visibility-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Приложение с RBAC-хуками: роль из заголовка, проекты-участия — из store. */
  function makeApp(opts: {
    userId: string;
    elevated?: boolean;
  }) {
    const app = new Hono();
    const fileStore = new FileStore({ dataDir: tmpDir });
    const sessionManager = new SessionManager(fileStore);
    const projectStore = new ProjectStore({ dataDir: tmpDir });
    const orchestrator = createMockOrchestrator();
    const routes = createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus: new EventBus(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        queueManager: createMockQueueManager() as unknown as SessionRoutesDeps['queueManager'],
        processMessage: orchestrator.createProcessMessage(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
        projectStore,
      },
      {
        resolveUserId: () => opts.userId,
        resolveElevated: () => opts.elevated ?? false,
        resolveMemberProjectIds: async () => (await projectStore.list({ userId: opts.userId })).map((p) => p.id),
        resolveCanAccessExtra: async (session) => {
          if (!session.projectId) return false;
          const project = await projectStore.load(session.projectId);
          if (!project) return false;
          return project.ownerId === opts.userId || opts.userId in (project.members ?? {});
        },
      },
    );
    app.route('/api/v2/sessions', routes);
    return { app, sessionManager, projectStore };
  }

  it('член проекта видит проектные сессии, но не чужие личные', async () => {
    const { app, sessionManager, projectStore } = makeApp({ userId: 'member' });
    const project = projectStore.create('P1', 'owner');
    project.members['member'] = ProjectRole.VIEWER;
    await projectStore.save(project);

    await sessionManager.createSession({ title: 'mine', userId: 'member' });
    await sessionManager.createSession({ title: 'project', userId: 'owner', projectId: project.id });
    await sessionManager.createSession({ title: 'foreign', userId: 'stranger' });

    const res = await app.request('/api/v2/sessions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions.map((s) => s.name).sort()).toEqual(['mine', 'project']);
  });

  it('elevated (ADMIN/LEAD) видит все сессии', async () => {
    const { app, sessionManager } = makeApp({ userId: 'lead', elevated: true });
    await sessionManager.createSession({ title: 'a', userId: 'u1' });
    await sessionManager.createSession({ title: 'b', userId: 'u2' });

    const res = await app.request('/api/v2/sessions');
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions).toHaveLength(2);
    expect(body.total).toBe(2);
  });

  it('elevated: список всегда лёгкий, ответ — страница без истории', async () => {
    const { app, sessionManager } = makeApp({ userId: 'lead', elevated: true });
    const created = await sessionManager.createSession({ title: 'a', userId: 'u1' });
    await sessionManager.addMessage(created.id, {
      id: generateId(), role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
      parts: [makeTextPart('history')], content: 'history', createdAt: nowISO(),
      disabled: false, pinned: false, hidden: false,
    });
    await sessionManager.addPendingMessage(created.id, {
      id: generateId(), role: MessageRole.USER, seq: 1, origin: 'local',
      parts: [makeTextPart('queued')], content: 'queued', createdAt: nowISO(),
      disabled: false, pinned: false, hidden: false,
    });

    const spy = vi.spyOn(sessionManager, 'listSessions');
    const res = await app.request('/api/v2/sessions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;

    expect(spy).toHaveBeenCalledTimes(1);
    // `listSessions` **всегда** лёгкий — опции `light` больше нет.
    expect(spy).toHaveBeenCalledWith({});
    expect(body.sessions).toHaveLength(1);
    // Ключа `messages` в DTO списка нет вовсе (не пустой массив).
    expect('messages' in body.sessions[0]!).toBe(false);
    expect('prompt_states' in body.sessions[0]!).toBe(false);
    // Очередь и счётчики списка сохранены (лёгкая выборка их не срезает).
    expect(body.sessions[0]!.pending_count).toBe(1);
    expect(body.sessions[0]!.pending_messages).toHaveLength(1);
    expect(body.sessions[0]!.pending_messages?.[0]?.content).toBe('queued');
    // Форма ответа — страница.
    expect(body.total).toBe(1);
    expect(body.offset).toBe(0);
    expect(body.limit).toBe(100);
    expect(body.next_offset).toBeNull();

    // Детальная выдача — сводка: истории нет, она живёт в `/messages`.
    const detail = await app.request(`/api/v2/sessions/${created.id}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as Record<string, unknown>;
    expect('messages' in detailBody).toBe(false);
    expect(detailBody.pending_count).toBe(1);
  });

  it('обычная ветка: listSessions вызывается без опции light (метод всегда лёгкий)', async () => {
    const { app, sessionManager } = makeApp({ userId: 'member' });
    const spy = vi.spyOn(sessionManager, 'listSessions');
    const res = await app.request('/api/v2/sessions');
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith({ userId: 'member', ownerIds: undefined });
  });

  it('elevated повышает приоритет над projectIds (все сессии)', async () => {
    const { app, sessionManager, projectStore } = makeApp({ userId: 'lead', elevated: true });
    const project = projectStore.create('P', 'lead');
    await projectStore.save(project);
    await sessionManager.createSession({ title: 'foreign', userId: 'u2' });
    const res = await app.request('/api/v2/sessions');
    expect(((await res.json()) as SessionListPage).sessions).toHaveLength(1);
  });

  it('?project_id= фильтрует поверх проектной видимости', async () => {
    const { app, sessionManager, projectStore } = makeApp({ userId: 'member' });
    const p1 = projectStore.create('P1', 'member');
    const p2 = projectStore.create('P2', 'member');
    await projectStore.save(p1);
    await projectStore.save(p2);
    await sessionManager.createSession({ title: 's1', userId: 'member', projectId: p1.id });
    await sessionManager.createSession({ title: 's2', userId: 'member', projectId: p2.id });

    const res = await app.request(`/api/v2/sessions?project_id=${p1.id}`);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]!.name).toBe('s1');
  });

  it('участник проекта получает доступ к её сессии по id (resolveCanAccessExtra)', async () => {
    const { app, sessionManager, projectStore } = makeApp({ userId: 'member' });
    const project = projectStore.create('P1', 'owner');
    project.members['member'] = ProjectRole.VIEWER;
    await projectStore.save(project);
    const session = await sessionManager.createSession({ title: 'shared', userId: 'owner', projectId: project.id });

    const res = await app.request(`/api/v2/sessions/${session.id}/status`);
    expect(res.status).toBe(200);
  });

  it('посторонний не получает доступ к сессии чужого проекта по id → 403', async () => {
    const { app, sessionManager, projectStore } = makeApp({ userId: 'outsider' });
    const project = projectStore.create('P1', 'owner');
    await projectStore.save(project);
    const session = await sessionManager.createSession({ title: 'shared', userId: 'owner', projectId: project.id });

    const res = await app.request(`/api/v2/sessions/${session.id}/status`);
    expect(res.status).toBe(403);
  });
});

describe('POST /api/v2/sessions/:id/abort — персистентный флаг отмены', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-abort-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Приложение с «Стопом».
   *
   * `wrapManager` — обёртка менеджера сессий (без создания второго стора):
   * перф-тесты дают порт, который «висит» в «после»-фазе
   * (`mutateMeta`/`addPendingMessage`), и проверяют, что ответ уходит, не
   * дожидаясь его.
   */
  function makeApp(
    backgroundService?: BackgroundRunService,
    wrapManager?: (base: SessionManager) => SessionManager,
  ) {
    const app = new Hono();
    const fileStore = new FileStore({ dataDir: tmpDir });
    const sessionManager = new SessionManager(fileStore);
    const orchestrator = createMockOrchestrator();
    const queueManager = createMockQueueManager();
    const routes = createSessionRoutes(
      createMockAuth(),
      {
        sessionManager: wrapManager ? wrapManager(sessionManager) : sessionManager,
        eventBus: new EventBus(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        queueManager: queueManager as unknown as SessionRoutesDeps['queueManager'],
        processMessage: orchestrator.createProcessMessage(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
        ...(backgroundService ? { backgroundService } : {}),
      },
    );
    app.route('/api/v2/sessions', routes);
    return { app, sessionManager, orchestrator, queueManager };
  }

  it('несуществующая сессия → 404', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/v2/sessions/missing/abort', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('ставит флаг, отменяет активный стрим и просит остановку процессора', async () => {
    const { app, sessionManager, orchestrator, queueManager } = makeApp();
    queueManager.requestStop.mockReturnValue(true);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    session.currentStream = {
      streamId: 'st1',
      message: '',
      startedAt: nowISO(),
      cancelled: false,
    };
    session.status.blocked = session.id;
    session.status.blockedAt = nowISO();
    await sessionManager.updateSession(session);

    // `?wait=1` — прежний контракт: дождаться «после»-фазы и вернуть итог.
    const res = await app.request(`/api/v2/sessions/${session.id}/abort?wait=1`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'aborted',
      was_running: true,
      processor_stopped: true,
    });

    const s = await sessionManager.getSession(session.id);
    expect(s!.status.cancelRequested).toBe(true);
    expect(typeof s!.status.cancelRequestedAt).toBe('string');
    expect(orchestrator.cancel).toHaveBeenCalledWith('st1');
    expect(queueManager.requestStop).toHaveBeenCalledWith(session.id);
  });

  it('нет запущенного процессора — флаг не оставляем (следующий запуск не отменится)', async () => {
    const { app, sessionManager, queueManager } = makeApp();
    queueManager.requestStop.mockReturnValue(false);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/abort?wait=1`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'aborted', processor_stopped: false, pending: 0 });

    const s = await sessionManager.getSession(session.id);
    expect(s!.status.cancelRequested).toBeUndefined();
    expect(s!.status.cancelRequestedAt).toBeUndefined();
  });

  it('«Стоп» прерывает только активный ход: фоновые прогоны продолжают работу', async () => {
    const background = new BackgroundRunService({
      repository: new MemoryBackgroundRunRepository(),
      eventBus: new EventBus(),
      limits: { maxSubagentsPerSession: 0, maxProcessesPerSession: 0, maxRunsPerSession: 0 },
    });
    const stopBySession = vi.spyOn(background, 'stopBySession');
    const { app, sessionManager } = makeApp(background);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const subagent = await background.startSubagent({ sessionId: session.id, childSessionId: 'child-1' });
    const finished = await background.startSubagent({ sessionId: session.id, childSessionId: 'child-2' });
    const process = await background.startProcess({ sessionId: session.id, command: 'sleep 60', cwd: '/tmp' });
    await background.finish(finished.id, { status: 'completed', summary: 'ok' });

    const abortSubagent = vi.fn();
    const abortFinished = vi.fn();
    const abortProcess = vi.fn();
    background.registerAbort(subagent.id, abortSubagent);
    background.registerAbort(finished.id, abortFinished);
    background.registerAbort(process.id, abortProcess);

    const res = await app.request(`/api/v2/sessions/${session.id}/abort?wait=1`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'aborted' });

    // Решение 2026-10-31 (модель opencode): «Стоп» = прерывание активного хода.
    // Фоновые прогоны (детached-саб-агенты и процессы) не гасятся — их
    // останавливают явно (`POST /processes/:id/stop`, «Стоп» дочерней сессии).
    expect(stopBySession).not.toHaveBeenCalled();
    expect(abortSubagent).not.toHaveBeenCalled();
    expect(abortFinished).not.toHaveBeenCalled();
    expect(abortProcess).not.toHaveBeenCalled();
    expect((await background.get(subagent.id))!.status).toBe('running');
    expect((await background.get(process.id))!.status).toBe('running');
    expect((await background.get(finished.id))!.status).toBe('completed');

    stopBySession.mockRestore();
  });

  it('сбой реестра фоновых прогонов не влияет на ответ — abort его не вызывает', async () => {
    const background = new BackgroundRunService({
      repository: new MemoryBackgroundRunRepository(),
      eventBus: new EventBus(),
      limits: { maxSubagentsPerSession: 0, maxProcessesPerSession: 0, maxRunsPerSession: 0 },
    });
    const stopBySession = vi
      .spyOn(background, 'stopBySession')
      .mockRejectedValue(new Error('реестр недоступен'));
    const { app, sessionManager } = makeApp(background);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/abort?wait=1`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'aborted' });
    expect(stopBySession).not.toHaveBeenCalled();

    stopBySession.mockRestore();
  });

  /**
   * Перф длинных сессий: «Стоп» отвечает `202 {status:'aborting'}` сразу после
   * «начала» (флаг отмены + отмена стрима + `requestStop`), а «после»-фаза
   * (снятие флага/`queueStopped`, возврат steer-инъекций в очередь) — записи в
   * документ сессии — уезжает за ответ. Проверяется «висящим» портом.
   */
  describe('202 сразу: «после»-фаза не держит ответ', () => {
    /** «Висящий» менеджер: n-й вызов метода ждёт `release` (эмуляция медленной записи). */
    class HangingManager {
      calls = 0;
      constructor(
        private readonly base: SessionManager,
        private readonly method: 'mutateMeta' | 'addPendingMessage',
        private readonly hangFrom: number,
        private readonly gate: Promise<void>,
        private readonly onHang: () => void,
      ) {}

      getSession = (id: string) => this.base.getSession(id);

      // ADR-148 этап 2: `/abort` читает сессию через метаданные (`getSessionMeta`),
      // заглушка проксирует тот же метод базового менеджера.
      getSessionMeta = (id: string) => this.base.getSessionMeta(id);

      clearSteerInbox = (id: string) => this.base.clearSteerInbox(id);

      mutateMeta = async <T>(
        id: string,
        mutator: (meta: SessionMeta) => T,
        opts?: MutateMetaOptions<T>,
      ) => {
        if (this.method === 'mutateMeta') await this.maybeHang();
        return this.base.mutateMeta(id, mutator, opts);
      };

      addPendingMessage = async (
        id: string,
        message: Message,
        maxPending?: number,
        opts?: { clearQueueStopped?: boolean },
      ) => {
        if (this.method === 'addPendingMessage') await this.maybeHang();
        // `undefined` не пробрасываем: у параметра есть дефолт в менеджере.
        return maxPending === undefined
          ? this.base.addPendingMessage(id, message)
          : this.base.addPendingMessage(id, message, maxPending, opts);
      };

      private async maybeHang(): Promise<void> {
        this.calls += 1;
        if (this.calls < this.hangFrom) return;
        this.onHang();
        await this.gate;
      }
    }

    /** Шлюз: `release()` открывает «висящую» запись; `started` — она уже началась. */
    function gate() {
      let release!: () => void;
      const opened = new Promise<void>((resolve) => { release = resolve; });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      return { opened, started, release, markStarted };
    }

    it('медленный mutateMeta («после»-фаза) не задерживает ответ; cancel/requestStop — до него', async () => {
      const g = gate();
      let manager!: HangingManager;
      const { app, sessionManager, orchestrator, queueManager } = makeApp(
        undefined,
        (base) => {
          manager = new HangingManager(base, 'mutateMeta', 2, g.opened, g.markStarted);
          return manager as unknown as SessionManager;
        },
      );
      queueManager.requestStop.mockReturnValue(false);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      session.currentStream = {
        streamId: 'st1',
        message: '',
        startedAt: nowISO(),
        cancelled: false,
      };
      await sessionManager.updateSession(session);

      const startedAt = Date.now();
      const res = await app.request(`/api/v2/sessions/${session.id}/abort`, { method: 'POST' });
      const elapsed = Date.now() - startedAt;

      // Ответ — сразу, «после»-фаза (2-й `mutateMeta`) ещё висит.
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'aborting' });
      expect(elapsed).toBeLessThan(2000);
      // «Начало» выполнено до ответа: стрим отменён, процессору сказано стоп.
      expect(orchestrator.cancel).toHaveBeenCalledWith('st1');
      expect(queueManager.requestStop).toHaveBeenCalledWith(session.id);
      // Флаг отмены записан (первый `mutateMeta` — до ответа).
      expect((await sessionManager.getSession(session.id))!.status.cancelRequested).toBe(true);

      // Отпускаем «после»-фазу: второй `mutateMeta` дошёл до реального порта.
      await g.started;
      g.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(manager.calls).toBe(2);
      expect((await sessionManager.getSession(session.id))!.status.cancelRequested).toBeUndefined();
    });

    it('медленный возврат steer-инъекций (requeue) не задерживает ответ', async () => {
      const g = gate();
      const { app, sessionManager } = makeApp(undefined, (base) => new HangingManager(
        base, 'addPendingMessage', 1, g.opened, g.markStarted,
      ) as unknown as SessionManager);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const steer: Message = {
        id: generateId(),
        role: MessageRole.USER,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart('правка на ходу')],
        content: 'правка на ходу',
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        metadata: { steer: true },
      };
      expect((await sessionManager.enqueueSteerMessage(session.id, steer)).accepted).toBe(true);

      const startedAt = Date.now();
      const res = await app.request(`/api/v2/sessions/${session.id}/abort`, { method: 'POST' });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'aborting' });
      expect(Date.now() - startedAt).toBeLessThan(2000);
      // «После»-фаза ещё висит: инъекция пока в `steerInbox`, очередь не тронута.
      expect((await sessionManager.getSession(session.id))!.steerInbox).toHaveLength(1);

      await g.started;
      g.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Отпустили — инъекция вернулась в обычную очередь, а не потерялась.
      const settled = await sessionManager.getSession(session.id);
      expect(settled!.steerInbox ?? []).toHaveLength(0);
      expect(settled!.pendingMessages.map((m) => m.id)).toContain(steer.id);
    });

    it('сбой «после»-фазы не влияет на ответ: 202 + warning в лог', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { app, sessionManager } = makeApp(undefined, (base) => {
        const broken = {
          getSession: (id: string) => base.getSession(id),
          // ADR-148 этап 2: `/abort` резолвит сессию через метаданные.
          getSessionMeta: (id: string) => base.getSessionMeta(id),
          // Первый вызов (флаг отмены) — настоящий, второй («после»-фаза) — сбой.
          mutateMeta: (() => {
            let calls = 0;
            return async <T>(id: string, mutator: (meta: SessionMeta) => T, opts?: MutateMetaOptions<T>) => {
              calls += 1;
              if (calls >= 2) throw new Error('порт недоступен');
              return base.mutateMeta(id, mutator, opts);
            };
          })(),
          clearSteerInbox: (id: string) => base.clearSteerInbox(id),
          addPendingMessage: (id: string, message: Message) => base.addPendingMessage(id, message),
        };
        return broken as unknown as SessionManager;
      });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await app.request(`/api/v2/sessions/${session.id}/abort`, { method: 'POST' });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ status: 'aborting' });

      await new Promise((resolve) => setTimeout(resolve, 20));
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages.some((line) => line.includes('«после»-фаза остановки сессии'))).toBe(true);
      warn.mockRestore();
    });

    it('?wait=1 — прежний контракт: 200 и полный результат «Стопа»', async () => {
      const { app, sessionManager, queueManager } = makeApp();
      queueManager.requestStop.mockReturnValue(false);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const queued: Message = {
        id: generateId(),
        role: MessageRole.USER,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart('очередь')],
        content: 'очередь',
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
      };
      await sessionManager.addPendingMessage(session.id, queued);

      const res = await app.request(`/api/v2/sessions/${session.id}/abort?wait=1`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        status: 'aborted',
        was_running: false,
        processor_stopped: false,
        // Очередь непустая и осознанно остановлена — итог «после»-фазы виден сразу.
        queue_stopped: true,
        pending: 1,
      });
    });
  });
});

/**
 * ADR-114 §3/§6: привязка сессии к worktree —
 * `PATCH /api/v2/sessions/:id { worktreeId }`.
 *
 * Привязка принадлежит **проекту** сессии: запись чужого проекта выглядит
 * как отсутствующая (404), а сессия без проекта — 400. Привязка/отвязка
 * публикует `worktree.updated` в каналы сессий проекта (ADR-024).
 */
describe('PATCH /api/v2/sessions/:id — привязка к worktree (ADR-114)', () => {
  let tmpDir: string;
  let workspacesRoot: string;
  let projectDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-worktree-'));
    workspacesRoot = join(tmpDir, 'workspaces');
    projectDir = join(workspacesRoot, 'projects', 'prj-1');
    await mkdir(projectDir, { recursive: true });
    await execFileAsync('git', ['init', '--initial-branch', 'main'], { cwd: projectDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: projectDir });
    await execFileAsync('git', ['config', 'user.name', 'Тест'], { cwd: projectDir });
    await writeFile(join(projectDir, 'README.md'), 'hello\n');
    await execFileAsync('git', ['add', '--', 'README.md'], { cwd: projectDir });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: projectDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Приложение с сервисом worktree (memory-порт + временный репозиторий). */
  function makeApp() {
    const app = new Hono();
    const fileStore = new FileStore({ dataDir: tmpDir });
    const sessionManager = new SessionManager(fileStore);
    const projectStore = new ProjectStore({ dataDir: tmpDir });
    const eventBus = new EventBus();
    const orchestrator = createMockOrchestrator();
    const queueManager = createMockQueueManager();
    const worktreeService = new WorktreeService({
      repository: new MemoryWorktreeRepository(),
      workspacesRoot,
      defaultWorkingDir: projectDir,
    });

    const routes = createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus,
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        queueManager: queueManager as unknown as SessionRoutesDeps['queueManager'],
        processMessage: orchestrator.createProcessMessage(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
        projectStore,
        worktreeService,
      },
    );
    app.route('/api/v2/sessions', routes);
    return { app, sessionManager, projectStore, eventBus, worktreeService };
  }

  it('привязка: worktreeId → 200, session.worktree заполнен, событие worktree.updated', async () => {    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    const created = await world.worktreeService.create(project.id, project, { branch: 'feature/x', name: 'wt' });
    const session = await world.sessionManager.createSession({
      title: 'S', userId: 'local', projectId: project.id,
    });

    const events: Array<{ type: string; data: unknown }> = [];
    world.eventBus.subscribe(projectEventChannel(project.id), (e) => events.push({ type: e.type, data: e.data }));

    const res = await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: created.worktree.id }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { worktree: Record<string, unknown> | null };
    expect(body.worktree).toMatchObject({
      worktree_id: created.worktree.id,
      project_id: project.id,
      directory: created.worktree.directory,
      branch: 'feature/x',
    });

    // Привязка сохранена в хранилище.
    const persisted = await world.sessionManager.getSession(session.id);
    expect(persisted?.worktree?.worktreeId).toBe(created.worktree.id);

    // ADR-162: событие `worktree.updated` опубликовано в канал проекта.
    const updated = events.find((e) => e.type === 'worktree.updated');
    expect(updated).toBeTruthy();
    expect((updated!.data as { project_id?: string }).project_id).toBe(project.id);
  });

  it('отвязка: worktreeId=null → привязка снята', async () => {
    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    const created = await world.worktreeService.create(project.id, project, { branch: 'feature/x', name: 'wt' });
    const session = await world.sessionManager.createSession({
      title: 'S', userId: 'local', projectId: project.id,
    });

    await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: created.worktree.id }),
    });

    const res = await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: null }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { worktree: unknown };
    expect(body.worktree).toBeNull();
    const persisted = await world.sessionManager.getSession(session.id);
    expect(persisted?.worktree).toBeUndefined();
  });

  it('worktree чужого проекта → 404, привязка не изменилась', async () => {
    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    const other = world.projectStore.create('Other', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    await world.projectStore.save(other);
    const foreign = await world.worktreeService.create(other.id, other, { branch: 'feature/foreign', name: 'foreign' });
    const session = await world.sessionManager.createSession({
      title: 'S', userId: 'local', projectId: project.id,
    });

    const res = await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: foreign.worktree.id }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('WORKTREE_NOT_FOUND');
    const persisted = await world.sessionManager.getSession(session.id);
    expect(persisted?.worktree).toBeUndefined();
  });

  it('неизвестный worktreeId → 404 WORKTREE_NOT_FOUND', async () => {
    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    const session = await world.sessionManager.createSession({
      title: 'S', userId: 'local', projectId: project.id,
    });

    const res = await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: 'wkt-none' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('WORKTREE_NOT_FOUND');
  });

  it('сессия без проекта → 400', async () => {
    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    const created = await world.worktreeService.create(project.id, project, { branch: 'feature/x', name: 'wt' });
    const session = await world.sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: created.worktree.id }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('worktreeId не-строка → 400', async () => {
    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    const session = await world.sessionManager.createSession({
      title: 'S', userId: 'local', projectId: project.id,
    });

    const res = await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: 42 }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('GET /:id отдаёт worktree в ответе (привязанная и не привязанная сессия)', async () => {
    const world = makeApp();
    const project = world.projectStore.create('P', 'u1', { workspace: projectDir });
    await world.projectStore.save(project);
    const created = await world.worktreeService.create(project.id, project, { branch: 'feature/x', name: 'wt' });
    const session = await world.sessionManager.createSession({
      title: 'S', userId: 'local', projectId: project.id,
    });

    const before = await world.app.request(`/api/v2/sessions/${session.id}`);
    expect(before.status).toBe(200);
    expect(((await before.json()) as { worktree: unknown }).worktree).toBeNull();

    await world.app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: created.worktree.id }),
    });

    const after = await world.app.request(`/api/v2/sessions/${session.id}`);
    expect(after.status).toBe(200);
    const body = await after.json() as { worktree: Record<string, unknown> | null };
    expect(body.worktree).toMatchObject({
      worktree_id: created.worktree.id,
      project_id: project.id,
      branch: 'feature/x',
    });
  });

  it('сервис worktree не подключён → worktreeId игнорируется (привязки нет)', async () => {
    const app = new Hono();
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const orchestrator = createMockOrchestrator();
    const routes = createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus: new EventBus(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        queueManager: createMockQueueManager() as unknown as SessionRoutesDeps['queueManager'],
        processMessage: orchestrator.createProcessMessage(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
      },
    );
    app.route('/api/v2/sessions', routes);

    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: 'wkt-none' }),
    });

    // Сервиса нет — привязка недоступна: 400, сессия не тронута.
    expect(res.status).toBe(400);
    const persisted = await sessionManager.getSession(session.id);
    expect(persisted?.worktree).toBeUndefined();
  });

  /**
   * ADR-114 §3.4 — гонка привязки: проект сессии читается **до** лока, а
   * параллельный перенос меняет его между чтением и локом.
   *
   * Имитация детерминированная: чтение инвентаря (`worktreeService.list`)
   * — точка гонки — **во время вызова** переносит сессию в другой проект
   * (запись в хранилище мимо лока порта — как чужой PATCH, успевший раньше).
   *
   * Ожидание: сессия не получает **чужой** worktree. Резолв записи идёт по
   * проекту, прочитанному до мутации, поэтому принадлежность перепроверяется
   * внутри `mutateMeta` по **свежему** `projectId`: перенос конкурента не
   * откатывается (точечная запись не затирает его — прежний снапшотный `save`
   * «возвращал» сессию в проект A), а привязка не применяется — для запроса это
   * тот же «чужой worktree», что и при отсутствии записи в проекте (404).
   */
  it('гонка: сессия, перенесённая между резолвом worktree и мутацией, не получает чужой worktree', async () => {
    const app = new Hono();
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const projectStore = new ProjectStore({ dataDir: tmpDir });
    const eventBus = new EventBus();
    const orchestrator = createMockOrchestrator();
    const worktreeService = new WorktreeService({
      repository: new MemoryWorktreeRepository(),
      workspacesRoot,
      defaultWorkingDir: projectDir,
    });

    const projectA = projectStore.create('A', 'u1', { workspace: projectDir });
    const projectB = projectStore.create('B', 'u1', { workspace: projectDir });
    await projectStore.save(projectA);
    await projectStore.save(projectB);

    const inA = await worktreeService.create(projectA.id, projectA, { branch: 'feature/a', name: 'wt-a' });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', projectId: projectA.id,
    });

    // Чтение инвентаря — точка гонки: переносим сессию в проект B.
    const originalList = worktreeService.list.bind(worktreeService);
    const listCalls: string[] = [];
    worktreeService.list = async (projectId: string, project?: Project) => {
      listCalls.push(projectId);
      const current = await sessionManager.getSession(session.id);
      if (current) {
        await sessionManager.updateSession({ ...current, projectId: projectB.id });
      }
      return originalList(projectId, project);
    };

    const routes = createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus,
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        queueManager: createMockQueueManager() as unknown as SessionRoutesDeps['queueManager'],
        processMessage: orchestrator.createProcessMessage(),
        // Фейк: у мока реализованы лишь методы, которые дёргают роуты.
        orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
        projectStore,
        worktreeService,
      },
    );
    app.route('/api/v2/sessions', routes);

    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeId: inA.worktree.id }),
    });

    // Привязка не применена: запись искалась в проекте сессии на момент чтения,
    // а сессия уже в другом проекте — «чужой worktree» = не найден.
    expect(res.status).toBe(404);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('WORKTREE_NOT_FOUND');
    expect(listCalls).toEqual([projectA.id]);

    const persisted = await sessionManager.getSession(session.id);
    expect(persisted?.worktree).toBeUndefined();
    // Точечная правка не откатывает конкурентный перенос (нет lost update).
    expect(persisted?.projectId).toBe(projectB.id);
  });
});

describe('POST /api/v2/sessions/:id/clear — события синхронизации', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-clear-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeMessage(content: string, pinned = false) {
    return {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local' as const,
      parts: [makeTextPart(content)],
      content,
      createdAt: nowISO(),
      disabled: false,
      pinned,
      hidden: false,
      author: 'local',
    };
  }

  it('оставляет закреплённые и публикует session.messages.cleared + queue.state с нулями', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'C', userId: 'local' });
    await sessionManager.addMessage(session.id, makeMessage('keep', true));
    await sessionManager.addMessage(session.id, makeMessage('drop'));

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe(session.id, (e) => {
      events.push({ type: e.type, data: e.data as Record<string, unknown> });
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/clear`, { method: 'POST' });
    expect(res.status).toBe(200);

    const cleared = (await sessionManager.getSession(session.id))!;
    expect(cleared.messages.map((m) => m.content)).toEqual(['keep']);
    expect(cleared.pendingMessages).toEqual([]);

    expect(events).toEqual([
      { type: 'session.messages.cleared', data: { session_id: session.id } },
      { type: 'queue.state', data: { pendingCount: 0, steerCount: 0, items: [] } },
    ]);
  });

  it('несуществующая сессия → 404 и событий нет', async () => {
    const { app, eventBus } = createTestApp(tmpDir);
    const published: string[] = [];
    const original = eventBus.publish.bind(eventBus);
    eventBus.publish = ((...args: Parameters<typeof original>) => {
      published.push(args[1]);
      return original(...args);
    }) as typeof eventBus.publish;

    const res = await app.request('/api/v2/sessions/missing/clear', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(published).toEqual([]);
  });
});

/**
 * ADR-119: занятость контекстного окна в DTO сессии.
 *
 * Поле считается только для **одной** сессии (detail `GET /:id` и точечные
 * ответы) — в списочной сводке его нет: оценка линейна по истории.
 */
describe('Session API Routes — context_usage (ADR-119)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-ctx-usage-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Стаб оптимизатора: счётчик занятости и окно модели. */
  function contextOptimizerStub() {
    return {
      estimatePromptTokens: vi.fn(() => 12_345),
      getContextWindow: vi.fn(() => 100_000),
    } as unknown as SessionRoutesDeps['contextOptimizer'];
  }

  it('GET /api/v2/sessions/:id отдаёт context_usage {tokens, limit, estimated}', async () => {
    const { app, sessionManager } = createTestApp(
      tmpDir, undefined, undefined, undefined, { contextOptimizer: contextOptimizerStub() },
    );
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionDetail;
    expect(body.context_usage).toEqual({ tokens: 12_345, limit: 100_000, estimated: false });
  });

  it('GET /api/v2/sessions (список) не содержит context_usage', async () => {
    const { app, sessionManager } = createTestApp(
      tmpDir, undefined, undefined, undefined, { contextOptimizer: contextOptimizerStub() },
    );
    await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request('/api/v2/sessions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListPage;
    expect(body.sessions.length).toBeGreaterThan(0);
    expect('context_usage' in body.sessions[0]!).toBe(false);
  });

  /**
   * Стаб с окном по модели: у прежней (`old-model`) 100k, у новой (`new-model`)
   * 1M. Возвращаются зависимость и шпион счётчика — тесты проверяют и сам факт
   * пересчёта кэша занятости при смене модели (P3.2).
   */
  function modelAwareOptimizerStub() {
    const estimatePromptTokens = vi.fn(() => 12_345);
    const optimizer = {
      estimatePromptTokens,
      getContextWindow: vi.fn((model?: string) => (model === 'new-model' ? 1_000_000 : 100_000)),
    } as unknown as SessionRoutesDeps['contextOptimizer'];
    return { optimizer, estimatePromptTokens };
  }

  /** Кэш занятости в записи — как его пишут финализация хода и сжатие. */
  async function seedContextCache(sessionManager: SessionManager, sessionId: string): Promise<void> {
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.contextTokens = 150_000;
      meta.contextWindow = 100_000;
    });
  }

  function patchSession(app: Hono, sessionId: string, settings: Record<string, unknown>): Promise<Response> {
    return Promise.resolve(app.request(`/api/v2/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    }));
  }

  it('смена модели пересчитывает кэш занятости → context_usage по новой модели', async () => {
    const { optimizer, estimatePromptTokens } = modelAwareOptimizerStub();
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      contextOptimizer: optimizer,
    });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { model: 'old-model' },
    });
    await seedContextCache(sessionManager, session.id);

    // До смены — кэш (замер прежней модели против её окна).
    const before = await app.request(`/api/v2/sessions/${session.id}`);
    expect(((await before.json()) as SessionDetail).context_usage)
      .toEqual({ tokens: 150_000, limit: 100_000, estimated: false });

    const res = await patchSession(app, session.id, { model: 'new-model' });
    expect(res.status).toBe(200);
    // P3.2: кэш **пересчитан** для новой модели (`estimatePromptTokens` +
    // окно новой модели), а не удалён — иначе pre-flight приёма сообщения
    // (`POST /prompt`) видел бы ≈0 токенов и не блокировал отправку в историю,
    // которая в новое (меньшее) окно не влезает.
    expect(estimatePromptTokens).toHaveBeenCalledTimes(1);
    expect(((await res.json()) as SessionDetail).context_usage)
      .toEqual({ tokens: 12_345, limit: 1_000_000, estimated: false });
    const stored = await sessionManager.getSession(session.id);
    expect(stored!.contextTokens).toBe(12_345);
    expect(stored!.contextWindow).toBe(1_000_000);
  });

  it('смена провайдера тоже пересчитывает кэш занятости', async () => {
    const { optimizer } = modelAwareOptimizerStub();
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      contextOptimizer: optimizer,
    });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'old-provider', model: 'old-model' },
    });
    await seedContextCache(sessionManager, session.id);

    const res = await patchSession(app, session.id, { provider: 'new-provider' });
    expect(res.status).toBe(200);
    const stored = await sessionManager.getSession(session.id);
    expect(stored!.contextTokens).toBe(12_345);
    // Модель не менялась — окно её же (100k).
    expect(stored!.contextWindow).toBe(100_000);
  });

  it('«эхо» той же модели/провайдера кэш не сбрасывает', async () => {
    const { optimizer, estimatePromptTokens } = modelAwareOptimizerStub();
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      contextOptimizer: optimizer,
    });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'mock', model: 'old-model' },
    });
    await seedContextCache(sessionManager, session.id);

    const res = await patchSession(app, session.id, { provider: 'mock', model: 'old-model' });
    expect(res.status).toBe(200);
    // Неизменённые значения — не смена модели: кэш остаётся прежним (и не
    // пересчитывается вовсе — история под локом не читается).
    expect(((await res.json()) as SessionDetail).context_usage)
      .toEqual({ tokens: 150_000, limit: 100_000, estimated: false });
    expect(estimatePromptTokens).not.toHaveBeenCalled();
    expect((await sessionManager.getSession(session.id))!.contextTokens).toBe(150_000);
  });

  it('окно новой модели неизвестно (0) — токены пересчитаны, ключ окна снят', async () => {
    // Граница: каталог окна не знает — писать `contextWindow: 0` нечем; ключ
    // снимается, DTO отдаёт фолбэк-оценку и `estimated: true`, а pre-flight
    // такое окно не блокирует (`windowSource: 'fallback'`).
    const optimizer = {
      estimatePromptTokens: vi.fn(() => 42_000),
      getCatalogContextWindow: vi.fn(() => 0),
      getContextWindow: vi.fn(() => 0),
    } as unknown as SessionRoutesDeps['contextOptimizer'];
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      contextOptimizer: optimizer,
    });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { model: 'old-model' },
    });
    await seedContextCache(sessionManager, session.id);

    const res = await patchSession(app, session.id, { model: 'new-model' });
    expect(res.status).toBe(200);
    const stored = await sessionManager.getSession(session.id);
    expect(stored!.contextTokens).toBe(42_000);
    expect(stored!.contextWindow).toBeUndefined();
    expect(((await res.json()) as SessionDetail).context_usage).toEqual({
      tokens: 42_000,
      limit: DEFAULT_CONTEXT_WINDOW,
      estimated: true,
    });
  });

  it('без оптимизатора контекста — прежнее поведение: кэш удаляется', async () => {    // Тесты/альтернативные сборки без `deps.contextOptimizer`: пересчитать
    // нечем — кэш сбрасывается, DTO и pre-flight посчитают своим путём.
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { model: 'old-model' },
    });
    await seedContextCache(sessionManager, session.id);

    const res = await patchSession(app, session.id, { model: 'new-model' });
    expect(res.status).toBe(200);
    const stored = await sessionManager.getSession(session.id);
    expect(stored!.contextTokens).toBeUndefined();
    expect(stored!.contextWindow).toBeUndefined();
  });
});

/**
 * P3-core: предохранитель контекстного окна на приёме сообщения и ручная
 * компактизация (`engine/context/context-fit.ts` → `orchestrator.checkContextFit`).
 *
 * Контракты:
 *  - `policy=enforce` + окно ИЗ КАТАЛОГА + превышение → `409` с
 *    `code='CONTEXT_WINDOW_EXCEEDED'` и полными `details`; сообщение в историю
 *    не добавлено, очередь пуста;
 *  - `allowOverContext: true` — решение человека: сообщение принято, у него
 *    `metadata.context_override` (авторетраи такого хода отключены);
 *  - `policy=warn` и «примерное» окно (`windowSource='fallback'`) не блокируют;
 *  - `POST /:id/context/compact` — служебная операция: сообщение не
 *    отправляется, при успехе публикуется `session.updated` без истории
 *    (инвариант 27), ощибка сжатия — штатный `{compressed:false}`, не 500.
 *
 * Оркестратор здесь **настоящий** (шаг проверки и сжатие — код движка),
 * заглушён только оптимизатор контекста.
 */
describe('предохранитель контекстного окна и компактизация (P3-core)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-context-fit-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * Оптимизатор контекста: окно из каталога плюс рабочая заглушка сжатия
   * (её дёргает `POST /:id/context/compact`).
   */
  function optimizerStub(opts: { catalogWindow: number; window?: number; failPrepare?: Error }) {
    const stub = {
      setGatewayHooks: () => {},
      estimateTokens: () => 0,
      // Занятость контекста = число активных сообщений (после сжатия меньше).
      estimatePromptTokens: (sessionObj: { messages: Message[] }) =>
        sessionObj.messages.filter((m) => !m.disabled).length,
      getCatalogContextWindow: () => opts.catalogWindow,
      getContextWindow: () => opts.window ?? opts.catalogWindow,
      getMessagesForLlm: (sessionObj: { messages: Message[] }) =>
        sessionObj.messages.filter((m) => !m.disabled),
      canSummarize: () => true,
      effectiveMode: () => 'summarization',
      shouldCompress: () => ({ triggered: false }),
      clearCompressionFailure: () => {},
      prepareCompression: () => {
        if (opts.failPrepare) throw opts.failPrepare;
        return {
          mode: 'summarization',
          provider: {},
          llmMessages: [],
          systemPrompt: 'SUMMARIZER',
          messagesToCompress: [],
          coveredIndices: [0],
          keepFromIndex: -1,
          keepMessages: [],
        };
      },
      completeCompression: async () => ({
        content: 'резюме',
        response: {
          content: 'резюме',
          model: 'm',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      }),
    };
    return stub as unknown as SessionRoutesDeps['contextOptimizer'];
  }

  /** Приложение с настоящим оркестратором: проверяется цепочка роут → движок. */
  function createFitApp(opts: {
    policy?: ContextWindowPolicy;
    catalogWindow: number;
    window?: number;
    failPrepare?: Error;
  }) {
    return createTestApp(tmpDir, undefined, undefined, undefined, ({ sessionManager, eventBus }) => ({
      orchestrator: new ChatOrchestrator({
        sessionManager,
        eventBus,
        contextBuilder: {
          buildSystemPrompt: async () => 'system prompt',
          buildBaseBlocks: async () => [],
        } as unknown as ContextBuilder,
        contextOptimizer: optimizerStub(opts),
        providerLoader: (name: string) => ({
          name,
          type: 'mockcontextfit',
          baseUrl: '',
          apiKey: '',
          defaultModel: 'm',
        }) as unknown as ProviderConfig,
        defaultWorkingDir: tmpDir,
        contextWindowPolicy: () => opts.policy ?? 'enforce',
      }) as unknown as SessionRoutesDeps['orchestrator'],
    }));
  }

  async function postPrompt(
    app: Hono,
    sessionId: string,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return app.request(`/api/v2/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /**
   * Оптимизатор «тяжёлой истории»: занятость не зависит от модели (250 000
   * токенов), окно — из каталога по модели: `big-model` — 1M, `small-model` —
   * 200k. Один и тот же источник получают и роут (пересчёт кэша в `PATCH /:id`),
   * и оркестратор (pre-flight приёма сообщения).
   */
  function heavyHistoryOptimizer() {
    const windowOf = (model?: string): number => (model === 'small-model' ? 200_000 : 1_000_000);
    return {
      setGatewayHooks: () => {},
      estimateTokens: (chars: number) => Math.ceil(chars / 4),
      estimatePromptTokens: () => 250_000,
      getCatalogContextWindow: windowOf,
      getContextWindow: windowOf,
      canSummarize: () => false,
      canCompress: () => false,
      effectiveMode: () => false,
      shouldCompress: () => ({ triggered: false }),
      clearCompressionFailure: () => {},
    } as unknown as SessionRoutesDeps['contextOptimizer'];
  }

  /** Приложение с **одним** оптимизатором и на роуте, и в оркестраторе. */
  function createShrinkApp(opts?: { policy?: ContextWindowPolicy }) {
    const optimizer = heavyHistoryOptimizer();
    return createTestApp(tmpDir, undefined, undefined, undefined, ({ sessionManager, eventBus }) => ({
      contextOptimizer: optimizer,
      orchestrator: new ChatOrchestrator({
        sessionManager,
        eventBus,
        contextBuilder: {
          buildSystemPrompt: async () => 'system prompt',
          buildBaseBlocks: async () => [],
        } as unknown as ContextBuilder,
        contextOptimizer: optimizer,
        providerLoader: (name: string) => ({
          name,
          type: 'mockcontextfit',
          baseUrl: '',
          apiKey: '',
          defaultModel: 'm',
        }) as unknown as ProviderConfig,
        defaultWorkingDir: tmpDir,
        contextWindowPolicy: () => opts?.policy ?? 'enforce',
      }) as unknown as SessionRoutesDeps['orchestrator'],
    }));
  }

  it('смена модели на меньшую: pre-flight POST /prompt сразу даёт 409 (кэш пересчитан)', async () => {
    const { app, sessionManager } = createShrinkApp();
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'mock', model: 'big-model' },
    });
    // История «на 250k токенов»: сам счётчик — заглушка оптимизатора; важно, что
    // pre-flight берёт базу оценки из кэша занятости (`contextTokens`), потому
    // что в роуте `session` — метaданные без истории.
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.contextTokens = 250_000;
      meta.contextWindow = 1_000_000;
    });

    // Прежняя модель (окно 1M) — 250k влезает: сообщение принято.
    const before = await postPrompt(app, session.id, { content: 'короткий вопрос' });
    expect(before.status).toBe(202);

    // Переключение на модель с окном 200k — кэш **пересчитан** в той же мутации.
    const patch = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { model: 'small-model' } }),
    });
    expect(patch.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.contextTokens).toBe(250_000);
    expect(stored.contextWindow).toBe(200_000);

    // Сразу после смены модели pre-flight блокирует отправку: история (250k)
    // в новое окно (200k) не влезает. С прежним поведением (удаление кэша)
    // проверка видела бы ≈0 токенов и пропускала сообщение.
    const pendingBefore = stored.pendingMessages.length;
    const res = await postPrompt(app, session.id, { content: 'ещё вопрос' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('CONTEXT_WINDOW_EXCEEDED');
    expect(body.error?.details).toMatchObject({
      model: 'small-model',
      windowTokens: 200_000,
      windowSource: 'catalog',
    });
    // Сообщение не принято: очередь не выросла.
    expect((await sessionManager.getSession(session.id))!.pendingMessages)
      .toHaveLength(pendingBefore);
  });

  it('превышение при enforce + окно из каталога → 409 CONTEXT_WINDOW_EXCEEDED с details', async () => {
    const { app, sessionManager } = createFitApp({ catalogWindow: 1_000 });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'mock', model: 'm' },
    });

    const res = await postPrompt(app, session.id, { content: 'привет' });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('CONTEXT_WINDOW_EXCEEDED');
    const details = body.error?.details as unknown as Record<string, unknown>;
    expect(details).toMatchObject({
      model: 'm',
      windowTokens: 1_000,
      windowSource: 'catalog',
    });
    // Все поля контракта `ContextFitDetails` на месте и согласованы.
    expect(details.estimatedTokens).toBeGreaterThan(0);
    expect(details.allowLimit).toBeLessThan(details.windowTokens as number);
    expect(details.overBy).toBe((details.estimatedTokens as number) - (details.allowLimit as number));
    expect(body.error?.message).toBeTruthy();

    // Сообщение не создано: истории нет, очередь пуста.
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.messages).toEqual([]);
    expect(stored.pendingMessages).toEqual([]);
  });

  it('allowOverContext: сообщение принято и помечено context_override', async () => {
    const { app, sessionManager } = createFitApp({ catalogWindow: 1_000 });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'mock', model: 'm' },
    });

    const res = await postPrompt(app, session.id, { content: 'привет', allowOverContext: true });

    expect(res.status).toBe(202);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages).toHaveLength(1);
    // Метка решения человека: по ней `QueueProcessor` не повторяет ход
    // автоматически, а durable-запись причины несёт `retry_suppressed`.
    expect(stored.pendingMessages[0]!.metadata?.context_override).toBe(true);
  });

  it('policy=warn: блокировки нет даже при превышении', async () => {
    const { app, sessionManager } = createFitApp({ policy: 'warn', catalogWindow: 1_000 });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'mock', model: 'm' },
    });

    const res = await postPrompt(app, session.id, { content: 'привет' });

    expect(res.status).toBe(202);
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages).toHaveLength(1);
    // Политика warn — блокировки нет, но и метки override нет (её не просили).
    expect(stored.pendingMessages[0]!.metadata?.context_override).toBeUndefined();
  });

  it('окно из справочника (fallback) при enforce → блокировки нет', async () => {
    // Каталог модели окна не задаёт: источник отдаёт оценку — по ней блокировать нельзя.
    const { app, sessionManager } = createFitApp({ catalogWindow: 0, window: 1_000 });
    const session = await sessionManager.createSession({
      title: 'S', userId: 'local', settings: { provider: 'mock', model: 'm' },
    });

    const res = await postPrompt(app, session.id, { content: 'привет' });

    expect(res.status).toBe(202);
    expect((await sessionManager.getSession(session.id))!.pendingMessages).toHaveLength(1);
  });

  it('POST /:id/context/compact: 200 {compressed:true}, session.updated без истории, ход не начат', async () => {
    const { app, sessionManager, eventBus } = createFitApp({ catalogWindow: 100_000 });
    const session = await sessionManager.createSession({
      title: 'C', userId: 'local', settings: { provider: 'mock', model: 'm' },
    });
    for (const content of ['вопрос', 'ответ']) {
      await sessionManager.addMessage(session.id, {
        id: generateId(),
        role: content === 'вопрос' ? MessageRole.USER : MessageRole.ASSISTANT,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(content)],
        content,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        author: content === 'вопрос' ? 'user' : 'assistant',
      });
    }

    const published: Array<Record<string, unknown>> = [];
    eventBus.subscribe(session.id, (event) => {
      if (event.type === 'session.updated') published.push(event.data as Record<string, unknown>);
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/context/compact`, {
      method: 'POST',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.compressed).toBe(true);
    expect(typeof body.before_tokens).toBe('number');
    expect(typeof body.after_tokens).toBe('number');

    // Инвариант 27: занятость контекста видна другому клиенту — сводка без истории.
    expect(published).toHaveLength(1);
    expect(published[0]!.id).toBe(session.id);
    expect(published[0]!.messages).toBeUndefined();

    // Сообщение не отправлено и ход не начат.
    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.pendingMessages).toEqual([]);
    expect(stored.messages.filter((m) => m.role === MessageRole.USER)).toHaveLength(1);
    expect(stored.currentStream).toBeUndefined();
    // Кэш занятости обновлён точечной мутацией (ADR-148 этап 5).
    expect(stored.contextTokens).toBe(body.after_tokens);
  });

  it('POST /:id/context/compact: ошибка сжатия → 200 {compressed:false}, не 500', async () => {
    const { app, sessionManager, eventBus } = createFitApp({
      catalogWindow: 100_000,
      failPrepare: new Error('No messages to compress'),
    });
    const session = await sessionManager.createSession({
      title: 'C', userId: 'local', settings: { provider: 'mock', model: 'm' },
    });
    await sessionManager.addMessage(session.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('вопрос')],
      content: 'вопрос',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
    });

    const published: string[] = [];
    eventBus.subscribe(session.id, (event) => published.push(event.type));

    const res = await app.request(`/api/v2/sessions/${session.id}/context/compact`, {
      method: 'POST',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.compressed).toBe(false);
    expect(body.reason).toBeTruthy();
    // Неуспех — не повод рассылать `session.updated` и трогать кэш.
    expect(published).not.toContain('session.updated');
    expect((await sessionManager.getSession(session.id))!.contextTokens).toBeUndefined();
  });
});

/**
 * PROP-135 Ф6a: профиль исполнения сессии (`PATCH /:id { settings: { executorProfile } }`).
 *
 * При доступном каталоге профилей неизвестное имя → `400 VALIDATION_ERROR`;
 * пустая строка — явный сброс (ключ не сохраняется). Без каталога
 * (inline/instance-пул) проверка существования пропускается.
 */
describe('Session API Routes — executor profile (PROP-135 Ф6a)', () => {
  let tmpDir: string;

  const catalog = { profiles: ['default', 'devops'], defaultProfile: 'default' };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-exec-profile-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function patchProfile(sessionId: string, app: Hono, profile: unknown): Promise<Response> {
    return app.request(`/api/v2/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { executorProfile: profile } }),
    });
  }

  it('известный профиль → 200 и сохраняется в settings', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      executionProfileCatalog: catalog,
    });
    const session = await sessionManager.createSession({ title: 'S' });
    const res = await patchProfile(session.id, app, 'devops');
    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.executorProfile).toBe('devops');
  });

  it('неизвестный профиль → 400 VALIDATION_ERROR, настройка не меняется', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      executionProfileCatalog: catalog,
    });
    const session = await sessionManager.createSession({ title: 'S', settings: { executorProfile: 'default' } });
    const res = await patchProfile(session.id, app, 'ghost');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect((await sessionManager.getSession(session.id))!.settings.executorProfile).toBe('default');
  });

  it('пустая строка → 200 и сброс профиля', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      executionProfileCatalog: catalog,
    });
    const session = await sessionManager.createSession({ title: 'S', settings: { executorProfile: 'devops' } });
    const res = await patchProfile(session.id, app, '');
    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.executorProfile).toBeUndefined();
  });

  it('без каталога профилей проверка существования пропускается', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S' });
    const res = await patchProfile(session.id, app, 'anything');
    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.executorProfile).toBe('anything');
  });

  it('профиль вне списка разрешённых проекта → 400 (ADR-135: пустой список = ничего)', async () => {
    const { app, sessionManager, projectStore } = createTestApp(tmpDir, undefined, undefined, undefined, {
      executionProfileCatalog: catalog,
    });
    const project = projectStore.create('P', 'local');
    project.executor = { allowedProfiles: ['devops'] };
    await projectStore.save(project);
    const session = await sessionManager.createSession({
      title: 'S',
      projectId: project.id,
      settings: { executorProfile: 'default' },
    });

    const res = await patchProfile(session.id, app, 'default');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('должен входить в список разрешённых');
    expect((await sessionManager.getSession(session.id))!.settings.executorProfile).toBe('default');

    // Профиль из списка — принимается.
    const ok = await patchProfile(session.id, app, 'devops');
    expect(ok.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.executorProfile).toBe('devops');
  });
});

/**
 * ADR-071 §2.3: сброс per-session политик инструментов
 * (`PATCH /:id { settings: { toolsPolicy: '', mcpPolicy: '' } }`) — ключ
 * снимается с `session.settings`, сессия наследует глобальную политику.
 */
describe('Session API Routes — сброс per-session политик инструментов (ADR-071 §2.3)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-policy-reset-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function patchSettings(
    sessionId: string,
    app: Hono,
    settings: Record<string, unknown>,
  ): Promise<Response> {
    return app.request(`/api/v2/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    });
  }

  it('toolsPolicy: "" снимает ключ из settings, ответ без toolsPolicy', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      settings: { toolsPolicy: 'consistency' },
    });
    const res = await patchSettings(session.id, app, { toolsPolicy: '' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: Record<string, unknown> };
    expect('toolsPolicy' in body.settings).toBe(false);
    const stored = (await sessionManager.getSession(session.id))!;
    expect('toolsPolicy' in stored.settings).toBe(false);
    expect(stored.settings.toolsPolicy).toBeUndefined();
  });

  it('mcpPolicy: "" снимает ключ из settings, ответ без mcpPolicy', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      settings: { mcpPolicy: 'available' },
    });
    const res = await patchSettings(session.id, app, { mcpPolicy: '' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: Record<string, unknown> };
    expect('mcpPolicy' in body.settings).toBe(false);
    const stored = (await sessionManager.getSession(session.id))!;
    expect('mcpPolicy' in stored.settings).toBe(false);
    expect(stored.settings.mcpPolicy).toBeUndefined();
  });

  it('toolsMode: "" снимает ключ из settings, ответ без toolsMode', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      settings: { toolsMode: 'search' },
    });
    const res = await patchSettings(session.id, app, { toolsMode: '' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: Record<string, unknown> };
    expect('toolsMode' in body.settings).toBe(false);
    const stored = (await sessionManager.getSession(session.id))!;
    expect('toolsMode' in stored.settings).toBe(false);
    expect(stored.settings.toolsMode).toBeUndefined();
  });

  it('сброс одной политики не трогает вторую', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({
      title: 'S',
      settings: { toolsPolicy: 'consistency', mcpPolicy: 'available' },
    });
    const res = await patchSettings(session.id, app, { toolsPolicy: '' });
    expect(res.status).toBe(200);
    const stored = (await sessionManager.getSession(session.id))!;
    expect('toolsPolicy' in stored.settings).toBe(false);
    expect(stored.settings.mcpPolicy).toBe('available');
  });
});

/**
 * PROP-135 (браузерный контур): профиль браузерного пула сессии
 * (`PATCH /:id { settings: { browserProfile } }`). Каталог — отдельный:
 * exec-имена не принимаются; пустая строка — сброс (наследование).
 */
describe('Session API Routes — browser profile (PROP-135)', () => {
  let tmpDir: string;

  const browserCatalog = { profiles: ['browser', 'browser-full'], defaultProfile: 'browser' };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-browser-profile-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function patchProfile(sessionId: string, app: Hono, profile: unknown): Promise<Response> {
    return app.request(`/api/v2/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { browserProfile: profile } }),
    });
  }

  it('известный браузерный профиль → 200 и сохраняется в settings', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      browserProfileCatalog: browserCatalog,
    });
    const session = await sessionManager.createSession({ title: 'S' });
    const res = await patchProfile(session.id, app, 'browser-full');
    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.browserProfile).toBe('browser-full');
  });

  it('неизвестный/exec-профиль → 400 VALIDATION_ERROR, настройка не меняется', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      browserProfileCatalog: browserCatalog,
    });
    const session = await sessionManager.createSession({
      title: 'S',
      settings: { browserProfile: 'browser' },
    });
    for (const profile of ['ghost', 'devops']) {
      const res = await patchProfile(session.id, app, profile);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.message).toContain('Профиль браузера не найден');
    }
    expect((await sessionManager.getSession(session.id))!.settings.browserProfile).toBe('browser');
  });

  it('пустая строка → 200 и сброс профиля', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, undefined, undefined, {
      browserProfileCatalog: browserCatalog,
    });
    const session = await sessionManager.createSession({
      title: 'S',
      settings: { browserProfile: 'browser-full' },
    });
    const res = await patchProfile(session.id, app, '');
    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.browserProfile).toBeUndefined();
  });

  it('без каталога браузерных профилей проверка пропускается', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S' });
    const res = await patchProfile(session.id, app, 'anything');
    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))!.settings.browserProfile).toBe('anything');
  });
});

/**
 * ADR-140 Ф2: снимок групп пользователя фиксируется в принципале хода **при
 * приёме ввода** (`POST /:id/prompt`) — гранты по группам применяются к этому
 * снимку (ADR-106 Ф4: принципал не пересчитывается в середине хода).
 */
describe('POST /api/v2/sessions/:id/prompt — принципал хода несёт группы (ADR-140 Ф2)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-principal-groups-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function postPrompt(sessionId: string, app: Hono, content: string): Promise<Response> {
    return app.request(`/api/v2/sessions/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  }

  /** Доступ к сессии — как в managed backend: владелец сессии (prefix-guard). */
  const ownerAccess = (session: Session, _c: Context, userId: string): boolean =>
    (session.ownerId ?? session.userId) === userId;

  it('сообщение в очереди сохраняет принципал с группами пользователя', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, {
      resolveUserId: () => 'u1',
      resolveUserGroups: () => ['team'],
      canAccess: ownerAccess,
    });
    const session = await sessionManager.createSession({ title: 'S', userId: 'u1' });

    const res = await postPrompt(session.id, app, 'Привет');
    expect(res.status).toBe(202);

    const updated = await sessionManager.getSession(session.id);
    const principal = updated?.pendingMessages[0]?.principal;
    expect(principal).toEqual({ kind: 'user', id: 'u1', roles: [], groups: ['team'] });
  });

  it('без `resolveUserGroups` — группы пустые (fail-closed)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, {
      resolveUserId: () => 'u1',
      canAccess: ownerAccess,
    });
    const session = await sessionManager.createSession({ title: 'S', userId: 'u1' });

    const res = await postPrompt(session.id, app, 'Привет');
    expect(res.status).toBe(202);

    const updated = await sessionManager.getSession(session.id);
    const principal = updated?.pendingMessages[0]?.principal;
    expect(principal).toEqual({ kind: 'user', id: 'u1', roles: [], groups: [] });
  });

  it('`resolveUserGroups` → `undefined` — группы пустые (fail-closed)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir, undefined, {
      resolveUserId: () => 'u1',
      resolveUserGroups: () => undefined,
      canAccess: ownerAccess,
    });
    const session = await sessionManager.createSession({ title: 'S', userId: 'u1' });

    const res = await postPrompt(session.id, app, 'Привет');
    expect(res.status).toBe(202);

    const updated = await sessionManager.getSession(session.id);
    const principal = updated?.pendingMessages[0]?.principal;
    expect(principal).toEqual({ kind: 'user', id: 'u1', roles: [], groups: [] });
  });
});

/**
 * PROP-141 (Часть D): перенос сессии между проектами через HTTP.
 *
 * Контракт: `PATCH /api/v2/sessions/:id { project_id }` — при блокерах 409
 * `SESSION_HAS_ATTACHED_STATE` с `details` (counts + компактный список);
 * повтор с `move_consent` — перенос; service-key с согласием — 403;
 * удалённая (`remote:`) сессия — 409; `session.moved` несёт `effects`.
 */
describe('PATCH /api/v2/sessions/:id — перенос между проектами (PROP-141, Часть D)', () => {
  /** Payload события `session.moved` (фактические последствия переноса). */
  interface MoveEventData {
    session_id?: string;
    project_id?: string | null;
    prev_project_id?: string | null;
    effects?: Array<{ kind: string; action: string; id: string }>;
  }

  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-move-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Реестр фоновых прогонов (для блокеров и переатрибуции). */
  function createRuns() {
    return new MemoryBackgroundRunRepository();
  }

  /** Запись фонового прогона (упрощённая). */
  function runningRun(sessionId: string, id = 'bgr_1'): BackgroundRunRecord {
    return {
      id,
      kind: 'process',
      status: 'running',
      sessionId,
      projectId: 'p1',
      startedAt: nowISO(),
      updatedAt: nowISO(),
    };
  }

  /** Приложение с сервисом переноса сессии. */
  function createMoveApp(options?: {
    runs?: MemoryBackgroundRunRepository;
    beforeRoutes?: Middleware;
  }) {
    const runs = options?.runs ?? createRuns();
    const created = createTestApp(
      tmpDir,
      undefined,
      undefined,
      undefined,
      ({ sessionManager, eventBus }) => ({
        moveService: new SessionMoveService({
          sessionManager,
          eventBus,
          backgroundRuns: runs,
        }),
      }),
      options?.beforeRoutes,
    );
    return { ...created, runs };
  }

  it('без согласия при блокерах — 409 SESSION_HAS_ATTACHED_STATE с details', async () => {
    const runs = createRuns();
    const { app, sessionManager, projectStore } = createMoveApp({ runs });
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const project = projectStore.create('Target', 'local');
    await projectStore.save(project);
    await sessionManager.withLock(session.id, async (s) => {
      s.projectId = 'p1';
      await sessionManager.updateSession(s);
    });
    await runs.save(runningRun(session.id));

    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: project.id }),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('SESSION_HAS_ATTACHED_STATE');
    expect(body.error?.details?.active_turn).toBe(false);
    expect(body.error?.details?.processes?.count).toBe(1);
    expect(body.error?.details?.processes?.items?.[0]).toMatchObject({ id: 'bgr_1', kind: 'process' });
    // Запись не перенесена.
    expect((await sessionManager.getSession(session.id))?.projectId).toBe('p1');
  });

  it('с move_consent — перенос выполнен, событие session.moved несёт effects', async () => {
    const runs = createRuns();
    const { app, sessionManager, projectStore, eventBus } = createMoveApp({ runs });
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const project = projectStore.create('Target', 'local');
    await projectStore.save(project);
    await sessionManager.withLock(session.id, async (s) => {
      s.projectId = 'p1';
      await sessionManager.updateSession(s);
    });

    const moved: MoveEventData[] = [];
    eventBus.subscribe(session.id, (event) => {
      if (event.type === 'session.moved') moved.push(event.data as MoveEventData);
    });

    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: project.id,
        move_consent: { stop_running: true, cancel_automations: true },
      }),
    });

    expect(res.status).toBe(200);
    expect((await sessionManager.getSession(session.id))?.projectId).toBe(project.id);
    expect(moved).toHaveLength(1);
    expect(moved[0]?.project_id).toBe(project.id);
    expect(Array.isArray(moved[0]?.effects)).toBe(true);
    expect(moved[0]?.effects?.some((e) => e.kind === 'session' && e.action === 'moved')).toBe(true);
  });

  it('service-key с move_consent — 403 (согласие даёт только человек)', async () => {
    const serviceKeyMiddleware: Middleware = async (c, next) => {
      c.set('serviceKey' as never, {
        keyId: 'svk_1',
        label: 'test',
        roles: [],
        scopes: ['sessions:prompt'],
      } as never);
      await next();
    };
    const { app, sessionManager, projectStore } = createMoveApp({ beforeRoutes: serviceKeyMiddleware });
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const project = projectStore.create('Target', 'local');
    await projectStore.save(project);

    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: project.id,
        move_consent: { stop_running: true },
      }),
    });

    expect(res.status).toBe(403);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('FORBIDDEN');
  });

  it('удалённая сессия (remote:) — 409 (перенос не поддерживается)', async () => {
    // Гибридный клиент нужен, чтобы сработала remote-ветка PATCH.
    const { app } = createTestApp(
      tmpDir,
      undefined,
      undefined,
      undefined,
      { getRemoteClient: () => ({}) as never },
    );

    const res = await app.request('/api/v2/sessions/remote:abc', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: 'p2' }),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('SESSION_MOVE_REMOTE_UNSUPPORTED');
  });

  it('невалидный move_consent — 400 VALIDATION_ERROR', async () => {
    const { app, sessionManager, projectStore } = createMoveApp();
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const project = projectStore.create('Target', 'local');
    await projectStore.save(project);

    const res = await app.request(`/api/v2/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: project.id, move_consent: 'yes' }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error?.code).toBe('VALIDATION_ERROR');
  });
});

/**
 * Этап 3a-2: очистка истории и откат контекста терминала — точечные мутации
 * (`mutateHistory`) вместо полной записи снимка.
 *
 * Контракты (паритет с прежним `withLock`+`updateSession`/`saveSession`):
 *  - `clear` оставляет `pinned`, чистит очередь и счётчики расхода, двигает
 *    `updatedAt`, публикует `session.messages.cleared` + `queue.state`;
 *  - параллельная дозапись сообщения не теряется (lost update исключён);
 *  - откат контекста терминала удаляет только контекст, двигает `updatedAt` и
 *    публикует `message.deleted` + `session.updated`; контекста нет — ни
 *    записи, ни событий.
 */
describe('очистка истории и откат контекста — точечные мутации (этап 3a-2)', () => {
  let tmpDir: string;
  const FROZEN_AT = '2024-01-01T00:00:00.000Z';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-history-mut-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeHistoryMessage(content: string, pinned = false) {
    return {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local' as const,
      parts: [makeTextPart(content)],
      content,
      createdAt: nowISO(),
      disabled: false,
      pinned,
      hidden: false,
      author: 'local',
    };
  }

  async function freezeUpdatedAt(sessionManager: SessionManager, sessionId: string): Promise<void> {
    await sessionManager.withLock(sessionId, async (s) => {
      s.updatedAt = FROZEN_AT;
      await sessionManager.saveSession(s);
    });
    expect((await sessionManager.getSession(sessionId))!.updatedAt).toBe(FROZEN_AT);
  }

  it('clear: pinned остаются, очередь и счётчики обнулены, bump, события', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'C', userId: 'local' });
    await sessionManager.addMessage(session.id, makeHistoryMessage('keep', true));
    await sessionManager.addMessage(session.id, makeHistoryMessage('drop'));
    await sessionManager.withLock(session.id, async (s) => {
      s.pendingMessages = [makeHistoryMessage('pending')];
      s.inputTokens = 10;
      s.outputTokens = 20;
      s.totalTokens = 30;
      s.inputCost = 1.5;
      s.outputCost = 2.5;
      s.cacheReadCost = 0.5;
      s.cacheWriteCost = 0.25;
      await sessionManager.saveSession(s);
    });
    await freezeUpdatedAt(sessionManager, session.id);

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe(session.id, (e) => {
      events.push({ type: e.type, data: e.data as Record<string, unknown> });
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/clear`, { method: 'POST' });
    expect(res.status).toBe(200);

    const cleared = (await sessionManager.getSession(session.id))!;
    expect(cleared.messages.map((m) => m.content)).toEqual(['keep']);
    expect(cleared.pendingMessages).toEqual([]);
    expect(cleared.inputTokens).toBe(0);
    expect(cleared.outputTokens).toBe(0);
    expect(cleared.totalTokens).toBe(0);
    expect(cleared.inputCost).toBe(0);
    expect(cleared.outputCost).toBe(0);
    expect(cleared.cacheReadCost).toBe(0);
    expect(cleared.cacheWriteCost).toBe(0);
    expect(cleared.updatedAt).not.toBe(FROZEN_AT);

    // Ответ — сводка **после** мутации (история уже очищена).
    const body = (await res.json()) as { id: string; messages?: unknown[] };
    expect(body.id).toBe(session.id);
    expect(body.messages).toBeUndefined();

    expect(events).toEqual([
      { type: 'session.messages.cleared', data: { session_id: session.id } },
      { type: 'queue.state', data: { pendingCount: 0, steerCount: 0, items: [] } },
    ]);
  });

  it('clear ∥ appendMessage: параллельная дозапись закреплённого сообщения не теряется', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'C', userId: 'local' });
    await sessionManager.addMessage(session.id, makeHistoryMessage('drop'));

    const witness = makeHistoryMessage('witness', true);
    const [res] = await Promise.all([
      app.request(`/api/v2/sessions/${session.id}/clear`, { method: 'POST' }),
      sessionManager.appendMessage(session.id, witness),
    ]);
    expect(res.status).toBe(200);

    const cleared = (await sessionManager.getSession(session.id))!;
    // Закреплённый свидетель либо пришёл до мутации (остался как `pinned`),
    // либо после — но в любом случае не потерян.
    expect(cleared.messages.map((m) => m.id)).toContain(witness.id);
    expect(cleared.messages.every((m) => m.pinned === true)).toBe(true);
  });

  it('dropTerminalContextFromHistory: удаляет только контекст, bump, события', async () => {
    const { sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'T', userId: 'local' });
    await sessionManager.addMessage(session.id, makeHistoryMessage('вопрос'));
    const context = makeHistoryMessage('контекст терминала');
    await sessionManager.addMessage(session.id, context);
    await freezeUpdatedAt(sessionManager, session.id);

    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    eventBus.subscribe(session.id, (e) => {
      events.push({ type: e.type, data: e.data as Record<string, unknown> });
    });

    await dropTerminalContextFromHistory(sessionManager, eventBus, session.id, context);

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.messages.map((m) => m.content)).toEqual(['вопрос']);
    expect(stored.updatedAt).not.toBe(FROZEN_AT);
    expect(events.map((e) => e.type)).toEqual(['message.deleted', 'session.updated']);
    expect(events[0]!.data).toEqual({ message_id: context.id });
  });

  it('dropTerminalContextFromHistory: контекста нет — ни записи, ни событий', async () => {
    const { sessionManager, eventBus } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'T', userId: 'local' });
    await sessionManager.addMessage(session.id, makeHistoryMessage('вопрос'));
    await freezeUpdatedAt(sessionManager, session.id);

    const events: Array<{ type: string }> = [];
    eventBus.subscribe(session.id, (e) => { events.push({ type: e.type }); });

    await dropTerminalContextFromHistory(sessionManager, eventBus, session.id, makeHistoryMessage('чужой'));

    const stored = (await sessionManager.getSession(session.id))!;
    expect(stored.messages.map((m) => m.content)).toEqual(['вопрос']);
    // `shouldWrite` — реального удаления нет, поэтому записи и bump нет.
    expect(stored.updatedAt).toBe(FROZEN_AT);
    expect(events).toEqual([]);
  });

  it('dropTerminalContextFromHistory: сессии нет — молча выходит (429 не ломается)', async () => {
    const { sessionManager, eventBus } = createTestApp(tmpDir);
    const published: string[] = [];
    const original = eventBus.publish.bind(eventBus);
    eventBus.publish = ((...args: Parameters<typeof original>) => {
      published.push(args[1]);
      return original(...args);
    }) as typeof eventBus.publish;

    await expect(
      dropTerminalContextFromHistory(sessionManager, eventBus, 'missing', makeHistoryMessage('ctx')),
    ).resolves.toBeUndefined();
    expect(published).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v2/sessions/:id/view — серверная метка «исход просмотрен»
// ---------------------------------------------------------------------------

describe('POST /api/v2/sessions/:id/view — серверная метка «просмотрено»', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-view-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const TURN_AT = '2026-01-02T03:04:05.000Z';
  const TURN_KEY = `error|${TURN_AT}`;

  /** Сессия с исходом последнего хода (durable `status.lastTurn`). */
  async function sessionWithTurn(
    sessionManager: SessionManager,
    userId: string,
    outcome: 'completed' | 'error' = 'error',
    at: string = TURN_AT,
  ): Promise<string> {
    const session = await sessionManager.createSession({ title: 'S', userId });
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.lastTurn = { outcome, at };
    });
    return session.id;
  }

  it('пишет viewedTurnKey из status.lastTurn и публикует session.updated', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    const published: Array<Record<string, unknown>> = [];
    eventBus.subscribe(sessionId, (e) => {
      if (e.type === 'session.updated') published.push(e.data as Record<string, unknown>);
    });

    const res = await app.request(`/api/v2/sessions/${sessionId}/view`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viewed_turn_key: TURN_KEY });

    const meta = await sessionManager.getSessionMeta(sessionId);
    expect(meta?.status.viewedTurnKey).toBe(TURN_KEY);
    // Событие со сводкой (без истории) — поле доезжает до дерева у всех клиентов.
    expect(published).toHaveLength(1);
    const status = (published[0]!.status ?? {}) as Record<string, unknown>;
    expect(status.viewed_turn_key).toBe(TURN_KEY);
    expect((published[0]!.messages as unknown) ?? undefined).toBeUndefined();
  });

  it('идемпотентно: ключ уже совпадает — 200 без записи и без события', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.viewedTurnKey = TURN_KEY;
    });
    const published: string[] = [];
    eventBus.subscribe(sessionId, (e) => {
      if (e.type === 'session.updated') published.push(e.type);
    });

    const res = await app.request(`/api/v2/sessions/${sessionId}/view`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viewed_turn_key: TURN_KEY });
    // Ни повторной записи, ни события: метка не «дёргает» подписчиков.
    expect(published).toEqual([]);
    const meta = await sessionManager.getSessionMeta(sessionId);
    expect(meta?.status.viewedTurnKey).toBe(TURN_KEY);
  });

  it('новый исход после метки — ключ перезаписывается и событие публикуется', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local', 'completed', TURN_AT);
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.viewedTurnKey = `completed|${TURN_AT}`;
    });
    // Ход завершился новым исходом (ключ сменился).
    const NEXT_AT = '2026-01-03T09:00:00.000Z';
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.lastTurn = { outcome: 'error', at: NEXT_AT };
    });
    const published: Array<Record<string, unknown>> = [];
    eventBus.subscribe(sessionId, (e) => {
      if (e.type === 'session.updated') published.push(e.data as Record<string, unknown>);
    });

    const res = await app.request(`/api/v2/sessions/${sessionId}/view`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viewed_turn_key: `error|${NEXT_AT}` });

    const meta = await sessionManager.getSessionMeta(sessionId);
    expect(meta?.status.viewedTurnKey).toBe(`error|${NEXT_AT}`);
    expect(published).toHaveLength(1);
  });

  it('исхода нет (lastTurn null) — 200 {viewed_turn_key: null}, метка не пишется', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/view`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viewed_turn_key: null });

    const meta = await sessionManager.getSessionMeta(session.id);
    expect(meta?.status.viewedTurnKey).toBeUndefined();
  });

  it('404 на несуществующую сессию (не 403)', async () => {
    const { app } = createTestApp(tmpDir);
    const res = await app.request('/api/v2/sessions/00000000-0000-4000-8000-000000000000/view', {
      method: 'POST',
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('NOT_FOUND');
  });

  it('403 без доступа (владелец не local — read-правило guard’а не проходит)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'other-user');

    const res = await app.request(`/api/v2/sessions/${sessionId}/view`, { method: 'POST' });
    expect(res.status).toBe(403);
  });

  it('сводка GET /sessions/:id отдаёт viewed_turn_key', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.viewedTurnKey = TURN_KEY;
    });

    const res = await app.request(`/api/v2/sessions/${sessionId}`, { method: 'GET' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status?: { viewed_turn_key?: string | null } };
    expect(body.status?.viewed_turn_key).toBe(TURN_KEY);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v2/sessions/:id/dismiss-error — снятие плашки финальной ошибки
// ---------------------------------------------------------------------------

describe('POST /api/v2/sessions/:id/dismiss-error — сквозное снятие плашки ошибки', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-dismiss-error-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const TURN_AT = '2026-01-02T03:04:05.000Z';
  const TURN_KEY = `error|${TURN_AT}`;

  /** Сессия с исходом последнего хода (durable `status.lastTurn`). */
  async function sessionWithTurn(
    sessionManager: SessionManager,
    userId: string,
    outcome: 'completed' | 'error' = 'error',
    at: string = TURN_AT,
  ): Promise<string> {
    const session = await sessionManager.createSession({ title: 'S', userId });
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.lastTurn = { outcome, reason: 'provider_error', at };
    });
    return session.id;
  }

  it('пишет dismissedErrorTurnKey из status.lastTurn и публикует сводку session.updated', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    // История сессии — чтобы проверить, что событие идёт **без** неё.
    await sessionManager.appendMessage(sessionId, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('вопрос')],
      content: 'вопрос',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'local',
    });
    const published: Array<Record<string, unknown>> = [];
    eventBus.subscribe(sessionId, (e) => {
      if (e.type === 'session.updated') published.push(e.data as Record<string, unknown>);
    });

    const res = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dismissed_turn_key: TURN_KEY });

    const meta = await sessionManager.getSessionMeta(sessionId);
    expect(meta?.status.dismissedErrorTurnKey).toBe(TURN_KEY);
    // Метка «просмотрено» не затрагивается — это разные отметки.
    expect(meta?.status.viewedTurnKey).toBeUndefined();

    // Событие — сводка: поле есть, истории нет (инвариант 27/ADR-148).
    expect(published).toHaveLength(1);
    const status = (published[0]!.status ?? {}) as Record<string, unknown>;
    expect(status.dismissed_error_turn_key).toBe(TURN_KEY);
    expect((published[0]!.messages as unknown) ?? undefined).toBeUndefined();
  });

  it('идемпотентно: второй вызов — 200 без второго события', async () => {
    const { app, sessionManager, eventBus } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    const published: string[] = [];
    eventBus.subscribe(sessionId, (e) => {
      if (e.type === 'session.updated') published.push(e.type);
    });

    const first = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ dismissed_turn_key: TURN_KEY });
    expect(published).toHaveLength(1);

    const second = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ dismissed_turn_key: TURN_KEY });
    // Повторная запись и событие не делаются: метка не «дёргает» подписчиков.
    expect(published).toHaveLength(1);
  });

  it('новый исход после отметки — ключ перезаписывается (плашка снова снимается)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });

    // Ход упал заново — другой `at`, значит другой ключ: старую отметку он не
    // накрывает, плашка показывается снова и снимается новым вызовом.
    const NEXT_AT = '2026-01-03T09:00:00.000Z';
    await sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.lastTurn = { outcome: 'error', reason: 'provider_error', at: NEXT_AT };
    });

    const res = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dismissed_turn_key: `error|${NEXT_AT}` });
    const meta = await sessionManager.getSessionMeta(sessionId);
    expect(meta?.status.dismissedErrorTurnKey).toBe(`error|${NEXT_AT}`);
  });

  it('исхода нет (lastTurn null) — 200 {dismissed_turn_key: null}, метка не пишется', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

    const res = await app.request(`/api/v2/sessions/${session.id}/dismiss-error`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dismissed_turn_key: null });

    const meta = await sessionManager.getSessionMeta(session.id);
    expect(meta?.status.dismissedErrorTurnKey).toBeUndefined();
  });

  it('404 на несуществующую сессию (не 403)', async () => {
    const { app } = createTestApp(tmpDir);
    const res = await app.request(
      '/api/v2/sessions/00000000-0000-4000-8000-000000000000/dismiss-error',
      { method: 'POST' },
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('NOT_FOUND');
  });

  it('403 без доступа на чтение (владелец не local — read-право guard’а не проходит)', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'other-user');

    const res = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });
    expect(res.status).toBe(403);
  });

  /**
   * ADR-052: подстановка service-key в контекст запроса (scopes — как выдал
   * администратор). Интерактивные креды scope-гейт не ограничивает.
   */
  function withServiceKey(scopes: string[]): Middleware {
    return async (c, next) => {
      c.set('serviceKey' as never, {
        keyId: 'svk_1',
        label: 'test',
        roles: [],
        scopes,
      } as never);
      await next();
    };
  }

  // Scope-контракт — «**или**» (`requireScope(required)` → `required.some`):
  // `sessions:read` (паритет с `/view`) или `sessions:prompt` (совместимость
  // scoped-ключей: ключ с правом на промпты уже умел писать в сессию и не должен
  // получать 403 на снятии плашки её же ошибки). RBAC при этом решает граничный
  // guard (`forceReadAccess` → вид доступа `read`), а не scope'ы.
  for (const scope of ['sessions:read', 'sessions:prompt']) {
    it(`service-key со scope ${scope} → 200 (scope-контракт «или»)`, async () => {
      const { app, sessionManager } = createTestApp(
        tmpDir, undefined, undefined, undefined, {}, withServiceKey([scope]),
      );
      const sessionId = await sessionWithTurn(sessionManager, 'local');

      const res = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ dismissed_turn_key: TURN_KEY });
    });
  }

  it('service-key без sessions:read и без sessions:prompt → 403 SCOPE_REQUIRED', async () => {
    const { app, sessionManager } = createTestApp(
      tmpDir, undefined, undefined, undefined, {}, withServiceKey(['sessions:create']),
    );
    const sessionId = await sessionWithTurn(sessionManager, 'local');

    const res = await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });

    // «Или» не превратилось в «любой scope»: без обоих требуемых — отказ.
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('SCOPE_REQUIRED');
  });

  it('сводка GET /sessions/:id отдаёт dismissed_error_turn_key', async () => {
    const { app, sessionManager } = createTestApp(tmpDir);
    const sessionId = await sessionWithTurn(sessionManager, 'local');
    await app.request(`/api/v2/sessions/${sessionId}/dismiss-error`, { method: 'POST' });

    const res = await app.request(`/api/v2/sessions/${sessionId}`, { method: 'GET' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status?: { dismissed_error_turn_key?: string | null } };
    expect(body.status?.dismissed_error_turn_key).toBe(TURN_KEY);
  });
});

/**
 * ADR-155 (аддендум B2): `POST /api/v2/sessions/:id/permissions/:approvalId` для
 * **восстановленного** после рестарта ожидания.
 *
 * Ответ больше не превращается в грант в сессии: он фиксирует durable-решение
 * (`record.decision`), а исполняет его резолвер начала хода. Поэтому роут обязан
 * честно отобразить исход резолвера в HTTP: `deferred`/`already_decided` — `200`,
 * `legacy` — прежнее поведение (грант + снятие, запись опубликована до B2),
 * `not_replayable` — `409` (исполнить решение не на чем), `not_recorded` —
 * `500` («принято» отвечать нельзя: решение не сохранилось).
 *
 * Оркестратор — мок: проверяется **маппинг исхода в ответ роута**, а поведение
 * самого резолвера покрыто `engine/orchestrator-pending-approvals.test.ts`.
 */
describe('Session API Routes (permissions, восстановленное ожидание — ADR-155 B2)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-restored-answer-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Запись ожидания, которая осталась от «умершего» процесса (снимок B2). */
  function restoredRecord(
    sessionId: string,
    overrides: Partial<PendingApprovalRecord> = {},
  ): PendingApprovalRecord {
    return {
      approvalId: 'ap-restored',
      sessionId,
      toolName: 'gated_tool',
      callId: 'call_a',
      arguments: {},
      reason: 'правило gated_tool → ask',
      askedAt: nowISO(),
      timeoutMs: 0,
      ...overrides,
    };
  }

  type RestoredOutcome =
    | { kind: 'deferred'; record: PendingApprovalRecord }
    | { kind: 'already_decided'; record: PendingApprovalRecord }
    | { kind: 'legacy'; record: PendingApprovalRecord }
    | { kind: 'not_replayable' }
    | { kind: 'not_recorded' };

  /**
   * Приложение с мок-оркестратором: `resolvePendingApproval` говорит
   * «восстановленное», `answerRestoredApproval` отдаёт заданный исход.
   */
  function makeApp(outcome: RestoredOutcome, opts: { held?: boolean } = {}) {
    const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const eventBus = new EventBus();
    const answerRestoredApproval = vi.fn().mockResolvedValue(outcome);
    const holdPendingApproval = vi.fn().mockResolvedValue(opts.held ?? true);
    const grantSessionToolAllow = vi.fn().mockResolvedValue({});
    const clearPendingApproval = vi.fn().mockResolvedValue(undefined);
    const orchestrator = {
      createProcessMessage: () => vi.fn().mockResolvedValue({}),
      cancel: vi.fn(),
      // Восстановленное ожидание: живого waiter'а нет.
      resolvePendingApproval: (session: Session, approvalId: string) =>
        approvalId === 'ap-restored'
          ? {
              kind: 'restored',
              record: {
                approvalId: 'ap-restored',
                sessionId: session.id,
                toolName: 'gated_tool',
                callId: 'call_a',
                askedAt: nowISO(),
                timeoutMs: 0,
                held: true,
              },
              decided: false,
            }
          : undefined,
      answerRestoredApproval,
      holdPendingApproval,
      grantSessionToolAllow,
      clearPendingApproval,
    };
    const app = new Hono();
    app.route('/api/v2/sessions', createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus,
        queueManager: createMockQueueManager() as unknown as SessionRoutesDeps['queueManager'],
        processMessage: orchestrator.createProcessMessage(),
        // Фейк: у мока реализованы лишь методы, которые дёргает роут.
        orchestrator: orchestrator as unknown as SessionRoutesDeps['orchestrator'],
      },
    ));
    return {
      app,
      sessionManager,
      eventBus,
      answerRestoredApproval,
      holdPendingApproval,
      grantSessionToolAllow,
      clearPendingApproval,
    };
  }

  async function reply(
    world: { app: Hono; sessionManager: SessionManager; eventBus: EventBus },
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown>; events: Array<Record<string, unknown>> }> {
    const session = await world.sessionManager.createSession({ title: 'S', userId: 'local' });
    const events: Array<Record<string, unknown>> = [];
    world.eventBus.subscribe(session.id, (event) => {
      if (String(event.type).startsWith('permission.')) {
        events.push({ type: event.type, ...(event.data as Record<string, unknown>) });
      }
    });
    const res = await world.app.request(`/api/v2/sessions/${session.id}/permissions/ap-restored`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown>, events };
  }

  it('deferred: решение записано, ответ 200, гранта в сессии нет', async () => {
    const sessionId = 'session-x';
    const world = makeApp({ kind: 'deferred', record: restoredRecord(sessionId, { decision: 'allow' }) });
    const result = await reply(world, { action: 'allow' });

    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: 'ok', action: 'allow', deferred: true });
    // Решение durable: роут его только фиксирует (исполнит ближайший ход).
    expect(world.answerRestoredApproval).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(String) }),
      'ap-restored',
      'allow',
      expect.anything(),
    );
    // Гранта в сессии нет — иначе он покрыл бы любые будущие вызовы инструмента.
    expect(world.grantSessionToolAllow).not.toHaveBeenCalled();
    // Карточка снимается у всех клиентов тем же сигналом, что у живой ветки.
    expect(result.events).toEqual([
      expect.objectContaining({
        type: 'permission.replied',
        approval_id: 'ap-restored',
        approved: true,
        action: 'allow',
        restored: true,
        deferred: true,
      }),
    ]);
  });

  it('once: false из тела доезжает до решения (durable «Разрешить в сессии»)', async () => {
    // Без проброса `once` намерение «в сессии» терялось: перевзведённое ожидание
    // исполняло инструмент, но правило не писалось, и следующий вызов спрашивал
    // заново (ADR-155, аддендум B2).
    const sessionId = 'session-x';
    const world = makeApp({ kind: 'deferred', record: restoredRecord(sessionId, { decision: 'allow' }) });
    await reply(world, { action: 'allow', once: false });

    expect(world.answerRestoredApproval).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(String) }),
      'ap-restored',
      'allow',
      expect.objectContaining({ once: false }),
    );
  });

  it('already_decided: первое решение в силе, ответ 200 без флага deferred', async () => {
    // Повторный ответ (двойной клик, два открытых клиента): решение «allow» уже
    // записано, второй ответ «deny» его не переписывает.
    const world = makeApp({
      kind: 'already_decided',
      record: restoredRecord('session-y', { decision: 'allow' }),
    });
    const result = await reply(world, { action: 'deny' });

    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: 'ok', action: 'allow', deferred: false });
    expect(result.events).toEqual([
      expect.objectContaining({ approved: true, action: 'allow', already_decided: true }),
    ]);
  });

  it('legacy: запись без callId — прежнее поведение (грант + снятие)', async () => {
    const world = makeApp({ kind: 'legacy', record: restoredRecord('session-z') });
    const result = await reply(world, { action: 'allow' });

    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: 'ok', action: 'allow' });
    // Связки «ожидание ↔ вызов» нет: доигрывать нечего, поэтому разблокируем
    // повторный вызов грантом и снимаем ожидание.
    expect(world.grantSessionToolAllow).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(String) }),
      'gated_tool',
      {},
      undefined,
      // ADR-029: автор allow-правила (метаданные) — ответивший принципал.
      'local',
    );
    expect(world.clearPendingApproval).toHaveBeenCalledWith(expect.any(String), 'ap-restored');
    expect(result.events).toEqual([
      expect.objectContaining({ type: 'permission.replied', restored: true, legacy: true }),
    ]);
  });

  it('not_replayable: открытого вызова нет → 409 APPROVAL_NOT_REPLAYABLE', async () => {
    const world = makeApp({ kind: 'not_replayable' });
    const result = await reply(world, { action: 'allow' });

    expect(result.status).toBe(409);
    expect((result.json.error as { code: string }).code).toBe('APPROVAL_NOT_REPLAYABLE');
    // Честный отказ, а не тихое «принято»: решение исполнить не на чем.
    expect(result.events).toEqual([
      expect.objectContaining({ approved: false, reason: 'not_replayable' }),
    ]);
  });

  it('not_recorded: решение не сохранилось → 500 APPROVAL_NOT_RECORDED', async () => {
    const world = makeApp({ kind: 'not_recorded' });
    const result = await reply(world, { action: 'allow' });

    // Отвечать «принято» нельзя: после рестарта решение бы исчезло, а вызов
    // закрылся бы tombstone'ом.
    expect(result.status).toBe(500);
    expect((result.json.error as { code: string }).code).toBe('APPROVAL_NOT_RECORDED');
    expect(world.grantSessionToolAllow).not.toHaveBeenCalled();
  });

  it('hold: пауза восстановленного ожидания — 200 и событие permission.hold', async () => {
    const world = makeApp({ kind: 'deferred', record: restoredRecord('session-h') });
    const result = await reply(world, { action: 'hold' });

    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: 'ok', action: 'hold', restored: true });
    // Пауза durable: у восстановленного ожидания таймера в памяти нет.
    expect(world.holdPendingApproval).toHaveBeenCalledWith(expect.any(String), 'ap-restored');
    expect(world.answerRestoredApproval).not.toHaveBeenCalled();
    expect(result.events).toEqual([
      expect.objectContaining({ type: 'permission.hold', approval_id: 'ap-restored' }),
    ]);
  });

  it('hold на исчезнувшем ожидании — 404 (пауза не подтверждена)', async () => {
    const world = makeApp({ kind: 'deferred', record: restoredRecord('session-h') }, { held: false });
    const result = await reply(world, { action: 'hold' });

    expect(result.status).toBe(404);
    expect((result.json.error as { code: string }).code).toBe('NOT_FOUND');
  });
});

/**
 * `POST /:id/recovery/retry` при непустой **остановленной** очереди.
 *
 * Репорт владельца: после терминальной ошибки с непустой очередью кнопка
 * «Повторить» не работала — маркер `queueStopped` (его ставит автоматика, чтобы
 * очередь не поднялась сама) отсекал ветку запуска процессора, и роут отвечал
 * `nothing_to_resume`. «Повторить» — явное действие человека, поэтому маркер
 * снимается, а очередь продолжает обработку.
 */
describe('POST /api/v2/sessions/:id/recovery/retry — непустая остановленная очередь', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-retry-queue-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('очередь непустая и остановлена → 202 queued, маркер снят, процессор запущен', async () => {
    const { app, sessionManager, queueManager } = createTestApp(tmpDir);
    const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
    const queued: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('в очереди')],
      content: 'в очереди',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { stream_id: generateId() },
    };
    await sessionManager.addPendingMessage(session.id, queued);
    // Терминальная ошибка с непустой очередью ставит маркер остановки.
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    });

    const res = await app.request(`/api/v2/sessions/${session.id}/recovery/retry`, { method: 'POST' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'queued' });
    // Маркер снят — очередь снова живая (иначе следующий кадр снова «стоит»).
    const after = await sessionManager.getSessionMeta(session.id);
    expect(after?.status.queueStopped).toBeUndefined();
    expect(queueManager.createProcessor).toHaveBeenCalled();
  });
});
