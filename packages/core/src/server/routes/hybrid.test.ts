import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes, type SessionRoutesDeps } from './sessions.js';
import { createProjectRoutes } from './projects.js';
import { createHybridRoutes } from './hybrid.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import { ProjectStore } from '../../storage/project-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { RemoteError } from '../../remote/types.js';

// Реестр профилей изолируем: если граф теста дотянется до getHybridState/async
// hybrid-status (../../index.js реэкспортирует app.ts), чтение дефолтного пути
// ~/.config/synth/profiles.json не должно влиять на тесты. Мок = «реестр пуст».
vi.mock('../../profiles.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../profiles.js')>();
  return {
    ...actual,
    listProfiles: async () => [],
    getLastProfile: async () => null,
  };
});

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
    // Фейк: реализованы только requireAuth/getCurrentUser.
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
  };
}

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    obfuscateUserMessageForHistory: vi.fn().mockImplementation((_sid: string, msg: unknown) => Promise.resolve(msg)),
  };
}

/** Fake RemoteBackendClient: все вызовы записываются, ответы настраиваются. */
function createFakeRemoteClient(overrides: Record<string, unknown> = {}) {
  const fake = {
    listProjects: vi.fn().mockResolvedValue({
      // Контракт v2: список проектов — объект `{projects, total, next_offset}`.
      projects: [{ id: 'rp-1', name: 'Удалённый проект' }],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    }),
    listSessions: vi.fn().mockResolvedValue({
      // Контракт v2: список сессий — объект `{sessions, total, next_offset}`.
      sessions: [
        { id: 'rs-1', name: 'Удалённая сессия', project_id: 'rp-1', parent_id: null, references: [{ session_id: 'rs-0' }] },
      ],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
      paginationSupported: true,
    }),
    // Обход страниц удалённого списка целиком (merge гибрида, ADR-042).
    listAllProjects: vi.fn().mockResolvedValue({
      items: [{ id: 'rp-1', name: 'Удалённый проект' }],
      total: 1,
      truncated: false,
    }),
    listAllSessions: vi.fn().mockResolvedValue({
      items: [
        { id: 'rs-1', name: 'Удалённая сессия', project_id: 'rp-1', parent_id: null, references: [{ session_id: 'rs-0' }] },
      ],
      total: 1,
      truncated: false,
    }),
    getSession: vi.fn().mockResolvedValue({ id: 'rs-1', name: 'Удалённая сессия', project_id: 'rp-1' }),
    createSession: vi.fn().mockResolvedValue({ id: 'rs-new', name: 'Создана на бэке', project_id: 'rp-1' }),
    createProject: vi.fn().mockResolvedValue({ id: 'rp-new', name: 'Проект на бэке' }),
    updateSession: vi.fn().mockResolvedValue({ id: 'rs-1', name: 'Обновлено' }),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    getProject: vi.fn().mockResolvedValue({ id: 'rp-1', name: 'Удалённый проект' }),
    updateProject: vi.fn().mockResolvedValue({ id: 'rp-1', name: 'Обновлено' }),
    deleteProject: vi.fn().mockResolvedValue(undefined),
    promptSession: vi.fn().mockResolvedValue(
      new Response('data: {"type":"stream.done","data":{"content":"привет"}}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Upstream': 'yes' },
      }),
    ),
    abortSession: vi.fn().mockResolvedValue({ status: 'aborted' }),
    summarizeSession: vi.fn().mockResolvedValue({ status: 'enqueued' }),
    getSessionMessages: vi.fn().mockResolvedValue({
      messages: [{ index: 0, content: 'hi' }],
      session_id: 'rs-1',
    }),
    messagesBatch: vi.fn().mockResolvedValue({ ok: true }),
    messageToggle: vi.fn().mockResolvedValue({ disabled: true, success: true }),
    messagePin: vi.fn().mockResolvedValue({ pinned: true, success: true }),
    messageDelete: vi.fn().mockResolvedValue({ success: true }),
    messageRetry: vi.fn().mockResolvedValue({ content: 'hi', success: true }),
    messageDebug: vi.fn().mockResolvedValue({ role: 'user' }),
    queueClear: vi.fn().mockResolvedValue({ cleared: true }),
    queueReturn: vi.fn().mockResolvedValue({ texts: [] }),
    queueResume: vi.fn().mockResolvedValue({ resumed: true }),
    queueRetryNow: vi.fn().mockResolvedValue({ retried: true }),
    queueCancelRetry: vi.fn().mockResolvedValue({ cancelled: true }),
    fsList: vi.fn().mockResolvedValue({ path: '/', entries: [] }),
    fsRead: vi.fn().mockResolvedValue({ path: 'f', content: 'x', encoding: 'utf-8' }),
    fsWrite: vi.fn().mockResolvedValue({ path: 'f', content: 'x' }),
    fsDelete: vi.fn().mockResolvedValue({ deleted: true }),
    fsMkdir: vi.fn().mockResolvedValue({ created: true }),
    fsMove: vi.fn().mockResolvedValue({ moved: true }),
    fsDownload: vi.fn().mockResolvedValue(new Response('bytes', { status: 200 })),
    fsUpload: vi.fn().mockResolvedValue({ path: 'f', name: 'f' }),
    ...overrides,
  };
  // Фейк: реализованы только методы, которые дёргают гибридные ветки роутов.
  return fake as unknown as RemoteBackendClient & Record<string, ReturnType<typeof vi.fn>>;
}

interface TestWorld {
  app: Hono;
  remote: ReturnType<typeof createFakeRemoteClient>;
  sessionManager: SessionManager;
  projectStore: ProjectStore;
}

// ─────────────────── DTO гибридных ответов (формы сверены с `hybrid.ts`/`sessions.ts`,
// маршрутизация миров — ADR-042) ───────────────────

/** Тело ошибки HTTP-ответа: код и сообщение. */
interface ApiErrorBody {
  error: { code: string; message?: string };
}

/** Сводка сессии гибрида: у удалённой — `remote:`-id и `origin: 'remote'`. */
interface HybridSessionSummary {
  id: string;
  name?: string;
  origin?: string;
  project_id?: string;
  parent_id?: string | null;
  references?: Array<{ session_id?: string }>;
}

/** Страница сессий гибрида (локальные + удалённые) + признак offline-деградации. */
interface HybridSessionListPage {
  sessions: HybridSessionSummary[];
  total: number;
  next_offset: number | null;
  remote_offline?: boolean;
}

/** Деталь/создание/правка сессии гибрида — `origin` говорит, в каком мире запись. */
interface HybridSessionBody {
  id: string;
  name?: string;
  origin?: string;
  project_id?: string;
}

/** Сводка проекта гибрида: у удалённого — `remote:`-id и `origin: 'remote'`. */
interface HybridProjectSummary {
  id: string;
  name: string;
  origin?: string;
}

/** Страница проектов гибрида + признак offline-деградации. */
interface HybridProjectListPage {
  projects: HybridProjectSummary[];
  total: number;
  next_offset: number | null;
  remote_offline?: boolean;
}

/** Подтверждение приёма сообщения (ADR-118 §3): `{messageId, mode, position}`. */
interface PromptAcceptedBody {
  messageId: string;
  mode: string;
  position: number | null;
  /** ADR-118 §3 (аддитивно): снимок принятого сообщения от удалённой стороны. */
  message?: Record<string, unknown>;
}

/** Страница сообщений: `session_id` переписан в `remote:`-форму. */
interface RemoteMessagePageBody {
  session_id: string;
  messages: Array<{ content?: string }>;
  has_more: boolean;
  next_before: string | null;
}

function createTestApp(remote?: RemoteBackendClient, tmpDir?: string): TestWorld {
  const app = new Hono();
  const fileStore = new FileStore({ dataDir: tmpDir! });
  const sessionManager = new SessionManager(fileStore);
  const projectStore = new ProjectStore({ dataDir: tmpDir! });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator();

  app.route('/api/v2/sessions', createSessionRoutes(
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
      getRemoteClient: () => remote ?? null,
    },
  ));
  app.route('/api/v2/projects', createProjectRoutes(createMockAuth(), projectStore, remote ? () => remote : undefined));

  // Фейк: тест обращается к `vi.fn()`-мокам за интерфейсом клиента.
  const fakeRemote = remote as unknown as ReturnType<typeof createFakeRemoteClient> | undefined;
  return { app, remote: fakeRemote!, sessionManager, projectStore };
}

describe('Hybrid routes: агрегация миров (remoteClient)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-hybrid-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('GET /api/v2/sessions', () => {
    it('без remoteClient: только локальные с origin=local (поведение не изменилось)', async () => {
      const { app, sessionManager } = createTestApp(undefined, tmpDir);
      const s = await sessionManager.createSession({ title: 'Локальная', userId: 'local' });

      const res = await app.request('/api/v2/sessions');
      const body = (await res.json()) as HybridSessionListPage;
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0]!.id).toBe(s.id);
      expect(body.sessions[0]!.origin).toBe('local');
      expect(body.sessions[0]!.name).toBe('Локальная');
      expect(body.total).toBe(1);
      expect(body.next_offset).toBeNull();
      // Чисто локальный ответ не несёт признака offline-деградации.
      expect(body).not.toHaveProperty('remote_offline');
    });

    it('возвращает объединение локальных и удалённых с origin и remote-ссылками', async () => {
      const { app, sessionManager, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const s = await sessionManager.createSession({ title: 'Локальная', userId: 'local' });

      const res = await app.request('/api/v2/sessions');
      expect(res.status).toBe(200);
      const body = (await res.json()) as HybridSessionListPage;
      expect(body.sessions).toHaveLength(2);

      const local = body.sessions.find((x) => x.origin === 'local')!;
      expect(local.id).toBe(s.id);
      expect(local.name).toBe('Локальная');

      const remoteSes = body.sessions.find((x) => x.origin === 'remote')!;
      expect(remoteSes.id).toBe('remote:rs-1');
      expect(remoteSes.project_id).toBe('remote:rp-1');
      expect(remoteSes.parent_id).toBeNull();
      expect(remoteSes.references![0]!.session_id).toBe('remote:rs-0');

      // Сквозной курсор: merged-список (2 записи) помещается в страницу.
      expect(body.next_offset).toBeNull();
      expect(body.total).toBe(2);
      // Успешный ответ — без признака offline-деградации (аддитивное поле).
      expect(body).not.toHaveProperty('remote_offline');
      expect(remote.listAllSessions).toHaveBeenCalled();
    });

    it('удалённый backend недоступен → 200 с локальным миром и remote_offline', async () => {
      const remote = createFakeRemoteClient({
        listAllSessions: vi.fn().mockRejectedValue(new RemoteError('Сервер недоступен: timeout', 'OFFLINE')),
      });
      const { app, sessionManager } = createTestApp(remote, tmpDir);
      const s = await sessionManager.createSession({ title: 'Локальная', userId: 'local' });

      const res = await app.request('/api/v2/sessions');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { sessions: Array<{ id: string; origin?: string }>; remote_offline?: boolean };
      // Локальный мир отдан, удалённый отмечен признаком деградации.
      expect(body.remote_offline).toBe(true);
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0]!.id).toBe(s.id);
      expect(body.sessions[0]!.origin).toBe('local');
    });

    it('remote-проект недоступен → 200 с пустой страницей и remote_offline', async () => {
      const remote = createFakeRemoteClient({
        listAllSessions: vi.fn().mockRejectedValue(new RemoteError('Сервер недоступен: timeout', 'OFFLINE')),
      });
      const { app } = createTestApp(remote, tmpDir);

      const res = await app.request('/api/v2/sessions?project_id=remote:rp-1');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { sessions: unknown[]; remote_offline?: boolean };
      expect(body.remote_offline).toBe(true);
      expect(body.sessions).toHaveLength(0);
    });

    it('?project_id=remote:xxx — только удалённые, префикс снят для backend', async () => {
      const { app, sessionManager, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      await sessionManager.createSession({ title: 'Локальная', userId: 'local', projectId: 'prj-1' });

      const res = await app.request('/api/v2/sessions?project_id=remote:rp-1');
      const body = (await res.json()) as HybridSessionListPage;
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0]!.origin).toBe('remote');
      expect(body.sessions[0]!.id).toBe('remote:rs-1');
      expect(remote.listAllSessions).toHaveBeenCalledWith('rp-1');
    });

    it('?project_id=remote:xxx без remoteClient → 502 REMOTE_UNAVAILABLE', async () => {
      const { app } = createTestApp(undefined, tmpDir);
      const res = await app.request('/api/v2/sessions?project_id=remote:rp-1');
      expect(res.status).toBe(502);
      const body = (await res.json()) as ApiErrorBody;
      expect(body.error.code).toBe('REMOTE_UNAVAILABLE');
    });
  });

  describe('GET /api/v2/sessions/:id', () => {
    it('remote-ref → возвращает удалённую с origin и переписанными ссылками', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1');
      expect(res.status).toBe(200);
      const body = (await res.json()) as HybridSessionBody;
      expect(body.origin).toBe('remote');
      expect(body.id).toBe('remote:rs-1');
      expect(body.project_id).toBe('remote:rp-1');
      expect(remote.getSession).toHaveBeenCalledWith('rs-1');
    });

    it('локальный id не трогает remoteClient', async () => {
      const { app, sessionManager, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const s = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${s.id}`);
      expect(res.status).toBe(200);
      expect(remote.getSession).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/v2/sessions', () => {
    it('body.origin=remote → создание на backend, ответ annotate remote', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin: 'remote', name: 'Создана на бэке', project_id: 'remote:rp-1' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as HybridSessionBody;
      expect(body.origin).toBe('remote');
      expect(body.id).toBe('remote:rs-new');
      expect(body.project_id).toBe('remote:rp-1');
      // Префикс project_id снят перед отправкой на backend
      expect(remote.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Создана на бэке', project_id: 'rp-1' }),
      );
      // origin не пробрасывается на backend
      const forwarded = (remote.createSession as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(forwarded).not.toHaveProperty('origin');
    });

    it('без origin — создание локально, remoteClient не вызывается', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Локальная' }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as HybridSessionBody;
      expect(body.origin).toBe('local');
      expect(remote.createSession).not.toHaveBeenCalled();
    });
  });

  // ADR-118 §3: контракт приёма — всегда `202 {messageId, mode, position}`;
  // ответ `text/event-stream` больше не возвращается (поток хода не
  // проксируется, наблюдение — по шине событий).
  describe('POST /api/v2/sessions/:id/prompt (контракт приёма 202)', () => {
    it('remote-ref → проксирует подтверждение приёма 202, поток не проксируется', async () => {
      const remote = createFakeRemoteClient({
        promptSession: vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({ messageId: 'rm-1', mode: 'queue', position: null }),
            { status: 202, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });
      const { app } = createTestApp(remote, tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет' }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as PromptAcceptedBody;
      expect(body).toEqual({ messageId: 'rm-1', mode: 'queue', position: null });
      expect(remote.promptSession).toHaveBeenCalledWith('rs-1', { content: 'привет' }, expect.anything());
    });

    it('удалённая сторона прислала снимок `message` → локальный 202 несёт его же', async () => {
      // ADR-118 §3 (аддитивно): снимок принятого сообщения пробрасывается как
      // есть — политику раскрытия секретов применила сторона-владелец данных,
      // локальный core поля не пересобирает и не валидирует.
      const snapshot = {
        id: 'rm-2',
        role: 'user',
        author: 'local',
        content: 'проверь ТЕЛО СНИППЕТА',
        parts: [{ id: 'p-1', type: 'text', data: 'проверь ТЕЛО СНИППЕТА' }],
        metadata: { snippetExpansions: [{ name: 'foo' }] },
        created_at: '2026-01-01T00:00:00.000Z',
      };
      const remote = createFakeRemoteClient({
        promptSession: vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({ messageId: 'rm-2', mode: 'queue', position: null, message: snapshot }),
            { status: 202, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });
      const { app } = createTestApp(remote, tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет' }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as PromptAcceptedBody;
      expect(body.message).toEqual(snapshot);
    });

    it('локальный id — обычный локальный промпт (не remoteClient)', async () => {
      const { app, sessionManager, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const s = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${s.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет' }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as PromptAcceptedBody;
      expect(typeof body.messageId).toBe('string');
      expect(body.messageId.length).toBeGreaterThan(0);
      expect(body.mode).toBe('queue');
      expect(typeof body.position).toBe('number');
      expect(remote.promptSession).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/v2/sessions/:id/prompt — контракт режима (ADR-104 этап 3)', () => {
    it('mode доезжает до удалённой стороны (тело пробрасывается как есть)', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      await app.request('/api/v2/sessions/remote:rs-1/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет', mode: 'steer' }),
      });
      expect(remote.promptSession).toHaveBeenCalledWith(
        'rs-1',
        expect.objectContaining({ content: 'привет', mode: 'steer' }),
        expect.anything(),
      );
    });

    it('удалённая сторона применила режим (202) → mode из подтверждения', async () => {
      const remote = createFakeRemoteClient({
        promptSession: vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ messageId: 'st-1', mode: 'steer', position: null }), {
            status: 202,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      });
      const { app } = createTestApp(remote, tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет', mode: 'steer' }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as PromptAcceptedBody;
      expect(body.mode).toBe('steer');
      expect(body.messageId).toBe('st-1');
      expect(body.position).toBeNull();
    });

    it('удалённая сторона НЕ применила режим (старый ответ 200) → 202 queue, поток не проксируется', async () => {
      const { app } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет', mode: 'steer', messageId: 'st-9' }),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as PromptAcceptedBody;
      expect(body.mode).toBe('queue');
      expect(body.messageId).toBe('st-9');
      expect(body.position).toBeNull();
    });

    it('режим queue — подтверждение приёма без SSE', async () => {
      const { app } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'привет' }),
      });
      expect(res.status).toBe(202);
      const text = await res.text();
      expect(text).not.toContain('stream.done');
      expect((JSON.parse(text) as PromptAcceptedBody).mode).toBe('queue');
    });
  });

  describe('GET /api/v2/projects', () => {
    it('возвращает объединение проектов с origin', async () => {
      const { app, projectStore, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const p = projectStore.create('Локальный', 'local');
      await projectStore.save(p);

      const res = await app.request('/api/v2/projects');
      expect(res.status).toBe(200);
      const body = (await res.json()) as HybridProjectListPage;
      expect(body.projects).toHaveLength(2);
      expect(body.projects.find((x) => x.origin === 'local')!.name).toBe('Локальный');
      const remoteP = body.projects.find((x) => x.origin === 'remote')!;
      expect(remoteP.id).toBe('remote:rp-1');
      expect(remoteP.name).toBe('Удалённый проект');
      expect(remote.listAllProjects).toHaveBeenCalled();
      // Сквозной курсор: merged-список (2 записи) помещается в страницу.
      expect(body.next_offset).toBeNull();
      expect(body.total).toBe(2);
      // Успешный ответ — без признака offline-деградации (аддитивное поле).
      expect(body).not.toHaveProperty('remote_offline');
    });

    it('удалённый backend недоступен → 200 с локальным миром и remote_offline', async () => {
      const remote = createFakeRemoteClient({
        listAllProjects: vi.fn().mockRejectedValue(new RemoteError('Сервер недоступен: timeout', 'OFFLINE')),
      });
      const { app, projectStore } = createTestApp(remote, tmpDir);
      const p = projectStore.create('Локальный', 'local');
      await projectStore.save(p);

      const res = await app.request('/api/v2/projects');
      expect(res.status).toBe(200);
      const body = (await res.json()) as HybridProjectListPage;
      expect(body.remote_offline).toBe(true);
      expect(body.projects).toHaveLength(1);
      expect(body.projects[0]!.id).toBe(p.id);
      expect(body.projects[0]!.origin).toBe('local');
    });

    it('без remoteClient — только локальные', async () => {
      const { app, projectStore } = createTestApp(undefined, tmpDir);
      const p = projectStore.create('Локальный', 'local');
      await projectStore.save(p);
      const res = await app.request('/api/v2/projects');
      const body = (await res.json()) as HybridProjectListPage;
      expect(body.projects).toHaveLength(1);
      expect(body.projects[0]!.origin).toBe('local');
      expect(body.total).toBe(1);
      // Чисто локальный ответ не несёт признака offline-деградации.
      expect(body).not.toHaveProperty('remote_offline');
    });
  });

  describe('PATCH / DELETE удалённых сессий', () => {
    it('PATCH remote-ref → форвард на backend', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Обновлено' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as HybridSessionBody;
      expect(body.id).toBe('remote:rs-1');
      expect(body.origin).toBe('remote');
      expect(remote.updateSession).toHaveBeenCalledWith('rs-1', { name: 'Обновлено' });
    });

    it('DELETE remote-ref → 204, backend вызван', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1', { method: 'DELETE' });
      expect(res.status).toBe(204);
      expect(remote.deleteSession).toHaveBeenCalledWith('rs-1');
    });
  });

  describe('GET /api/v2/sessions/:id/messages (удалённая)', () => {
    it('форвард и переписывание session_id в remote-ref', async () => {
      const { app, remote } = createTestApp(createFakeRemoteClient(), tmpDir);
      const res = await app.request('/api/v2/sessions/remote:rs-1/messages');
      expect(res.status).toBe(200);
      const body = (await res.json()) as RemoteMessagePageBody;
      expect(body.session_id).toBe('remote:rs-1');
      expect(body.messages[0]!.content).toBe('hi');
      // Параметры пагинации пробрасываются в удалённый мир.
      expect(remote.getSessionMessages).toHaveBeenCalledWith('rs-1', { limit: 200, before: undefined });
      // Контракт страницы нормализуется (старый сервер без полей → дефолты).
      expect(body.has_more).toBe(false);
      expect(body.next_before).toBeNull();
    });
  });
});

describe('Remote-роуты: единый маппинг ошибок через remoteErrorToHttp (Часть 9)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-hybrid-err-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('RemoteError(OFFLINE) при GET remote-сессии → 502 { error: { code: OFFLINE } }', async () => {
    const remote = createFakeRemoteClient({
      getSession: vi.fn().mockRejectedValue(new RemoteError('Сервер недоступен: network down', 'OFFLINE')),
    });
    const { app } = createTestApp(remote, tmpDir);

    const res = await app.request('/api/v2/sessions/remote:rs-1');
    expect(res.status).toBe(502);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error.code).toBe('OFFLINE');
    expect(body.error.message).toContain('Сервер недоступен');
  });

  it('RemoteError(UNAUTHORIZED) при GET remote-проекта → 401 { error: { code: UNAUTHORIZED } }', async () => {
    const remote = createFakeRemoteClient({
      getProject: vi.fn().mockRejectedValue(new RemoteError('Не авторизован на удалённом сервере', 'UNAUTHORIZED')),
    });
    const { app } = createTestApp(remote, tmpDir);

    const res = await app.request('/api/v2/projects/remote:rp-1');
    expect(res.status).toBe(401);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('RemoteError(OFFLINE) при POST remote-создании сессии → 502, не 500', async () => {
    const remote = createFakeRemoteClient({
      createSession: vi.fn().mockRejectedValue(new RemoteError('Сервер недоступен: timeout', 'OFFLINE')),
    });
    const { app } = createTestApp(remote, tmpDir);

    const res = await app.request('/api/v2/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin: 'remote', name: 'X' }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.error.code).toBe('OFFLINE');
  });

  it('не-RemoteError (внутренняя ошибка) → 500 (Hono error handler), НЕ 502 OFFLINE', async () => {
    const remote = createFakeRemoteClient({
      getSession: vi.fn().mockRejectedValue(new Error('boom')),
    });
    const { app } = createTestApp(remote, tmpDir);

    const res = await app.request('/api/v2/sessions/remote:rs-1');
    // Внутренняя ошибка не маппится в OFFLINE — Hono отдаёт generic 500.
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('OFFLINE');
  });
});

describe('GET /api/v2/hybrid/status (статус гибридного режима, runtime-состояние)', () => {
  it('гибрид не настроен — { enabled: false, connected: false, backendUrl: null, serverConfigured: false }', async () => {
    const app = createHybridRoutes(() => ({
      enabled: false,
      connected: false,
      backendUrl: null,
      user: null,
      serverConfigured: false,
      serverLoginAvailable: false,
      knownServers: [],
      lastServer: null,
    }));
    const res = await app.request('/api/v2/hybrid/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: false,
      connected: false,
      backendUrl: null,
      user: null,
      serverConfigured: false,
      serverLoginAvailable: false,
      knownServers: [],
      lastServer: null,
    });
  });

  it('подключено и авторизовано — enabled/connected/backendUrl/user', async () => {
    const getState = vi.fn(() => ({
      enabled: true,
      connected: true,
      backendUrl: 'https://backend.example',
      user: { id: 'u1', username: 'dev', roles: ['USER'] },
      serverConfigured: false,
      serverLoginAvailable: true,
      knownServers: [],
      lastServer: null,
    }));
    const app = createHybridRoutes(getState);

    const res = await app.request('/api/v2/hybrid/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      connected: true,
      backendUrl: 'https://backend.example',
      user: { id: 'u1', username: 'dev', roles: ['USER'] },
      serverConfigured: false,
      serverLoginAvailable: true,
      knownServers: [],
      lastServer: null,
    });
    expect(getState).toHaveBeenCalled();
  });

  it('подключено, но user неизвестен — connected:true, user:null', async () => {
    const getState = () => ({
      enabled: true,
      connected: true,
      backendUrl: 'https://backend.example',
      user: null,
      serverConfigured: false,
      serverLoginAvailable: true,
      knownServers: [],
      lastServer: null,
    });
    const app = createHybridRoutes(getState);

    const res = await app.request('/api/v2/hybrid/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      connected: true,
      backendUrl: 'https://backend.example',
      user: null,
      serverConfigured: false,
      serverLoginAvailable: true,
      knownServers: [],
      lastServer: null,
    });
  });

  it('сервер известен (defaultBackendUrl), но не подключено — serverConfigured:true', async () => {
    const getState = () => ({
      enabled: true,
      connected: false,
      backendUrl: null,
      user: null,
      serverConfigured: true,
      serverLoginAvailable: true,
      knownServers: [],
      lastServer: null,
    });
    const app = createHybridRoutes(getState);

    const res = await app.request('/api/v2/hybrid/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      connected: false,
      backendUrl: null,
      user: null,
      serverConfigured: true,
      serverLoginAvailable: true,
      knownServers: [],
      lastServer: null,
    });
  });

  it('состояние читается на каждый запрос (getState вызывается повторно)', async () => {
    let connected = false;
    const getState = vi.fn(() => ({
      enabled: true,
      connected,
      backendUrl: connected ? 'https://backend.example' : null,
      user: connected ? { id: 'u1', username: 'dev', roles: ['USER'] } : null,
      serverConfigured: false,
      serverLoginAvailable: connected,
      knownServers: [],
      lastServer: null,
    }));
    const app = createHybridRoutes(getState);

    const first = await app.request('/api/v2/hybrid/status');
    expect(((await first.json()) as { connected: boolean }).connected).toBe(false);

    // Runtime-подключение произошло между запросами — статус изменился.
    connected = true;
    const second = await app.request('/api/v2/hybrid/status');
    const body = (await second.json()) as { connected: boolean; user: { username: string } | null };
    expect(body.connected).toBe(true);
    expect(body.user?.username).toBe('dev');
    expect(getState).toHaveBeenCalledTimes(2);
  });

  it('асинхронное состояние (Promise) поддерживается; knownServers/lastServer проходят как есть', async () => {
    const getState = vi.fn(async () => ({
      enabled: true,
      connected: false,
      backendUrl: null,
      user: null,
      serverConfigured: false,
      serverLoginAvailable: true,
      knownServers: ['https://synth.k3s.itphx.loc', 'https://beta.example.loc'],
      lastServer: 'https://synth.k3s.itphx.loc',
    }));
    const app = createHybridRoutes(getState);

    const res = await app.request('/api/v2/hybrid/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      connected: false,
      backendUrl: null,
      user: null,
      serverConfigured: false,
      serverLoginAvailable: true,
      knownServers: ['https://synth.k3s.itphx.loc', 'https://beta.example.loc'],
      lastServer: 'https://synth.k3s.itphx.loc',
    });
    expect(getState).toHaveBeenCalled();
  });
});
