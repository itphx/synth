/**
 * ADR-148 этап 2 (роуты): `:id`-маршруты, которым история не нужна, читают
 * **метаданные сессии** (`SessionManager.getSessionMeta`), а страница истории —
 * из порта (`SessionManager.getMessagesPage`).
 *
 * Проверяется шов, а не реализация:
 *  - `POST /:id/abort`, `GET /:id/status`, `GET /:id/questions`,
 *    `GET /:id/permissions` не вызывают `getSession` (иначе стоимость запроса
 *    снова O(длины истории): замеры давали 16 с на сессии из 3829 сообщений —
 *    платил только prefix-guard), но вызывают `getSessionMeta`;
 *  - `GET /:id/messages` отдаёт ту же форму DTO (`messages`/`session_id`/
 *    `has_more`/`next_before`), `index` считается от **полной** истории
 *    (`startIndex`), курсор `before` работает; при отсутствии метода порта
 *    страницы — фоллбек с тем же ответом;
 *  - регресс: `PATCH /:id` (переименование) и `GET /:id` (сводка) по-прежнему
 *    читают сессию (`getSession`) — это не метаданные-only пути.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionRoutes } from './sessions.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import { QuestionService } from '../../engine/question/service.js';
import { MemoryQuestionRepository } from '../../storage/memory/questions.js';
import type { AuthKit } from '../../auth/local.js';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';

/** Страница истории (`GET /:id/messages`) — поля, которые использует тест. */
interface MessageListPage {
  messages: Array<{ index?: number; id?: string; content?: string; [key: string]: unknown }>;
  session_id: string;
  has_more: boolean;
  next_before: number | null;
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

/** Оркестратор-заглушка: `/permissions` читает реестр ожиданий (пустой). */
function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    getPromptInfo: vi.fn().mockResolvedValue({}),
    getModelPricing: vi.fn().mockReturnValue(null),
    listPendingApprovals: vi.fn().mockReturnValue([]),
  };
}

function makeMsg(content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

describe('ADR-148 этап 2: роуты на метаданных и странице истории', () => {
  let tmpDir: string;
  let store: FileStore;
  let sessionManager: SessionManager;
  let app: Hono;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-session-meta-routes-'));
    store = new FileStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(store);
    const eventBus = new EventBus();
    const orchestrator = createMockOrchestrator();
    const questionService = new QuestionService({
      repository: new MemoryQuestionRepository(),
      eventBus,
      timeoutMs: 60_000,
    });

    app = new Hono();
    app.route('/api/v2/sessions', createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus,
        queueManager: createMockQueueManager() as never,
        processMessage: orchestrator.createProcessMessage() as never,
        orchestrator: orchestrator as never,
        questionService,
      },
      { resolveUserId: () => 'local' },
    ));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Сессия владельца `local` с историей `m1..mN`. */
  async function seed(count: number): Promise<string> {
    const session = await sessionManager.createSession({
      title: 'S',
      userId: 'local',
      ownerId: 'local',
    });
    for (let i = 1; i <= count; i += 1) {
      await sessionManager.addMessage(session.id, makeMsg(`m${i}`));
    }
    return session.id;
  }

  describe(':id-маршруты читают метаданные, а не историю', () => {
    it('abort / status / questions / permissions: getSession не вызывается, getSessionMeta — да', async () => {
      const sessionId = await seed(5);
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');
      const metaSpy = vi.spyOn(sessionManager, 'getSessionMeta');

      const cases: Array<{ url: string; init?: RequestInit; status: number }> = [
        // `?wait=1` — прежний контракт ответа: «после»-фаза дождалась, ответ 200.
        { url: `/api/v2/sessions/${sessionId}/abort?wait=1`, init: { method: 'POST' }, status: 200 },
        { url: `/api/v2/sessions/${sessionId}/status`, status: 200 },
        { url: `/api/v2/sessions/${sessionId}/questions`, status: 200 },
        { url: `/api/v2/sessions/${sessionId}/permissions`, status: 200 },
      ];

      for (const { url, init, status } of cases) {
        const before = metaSpy.mock.calls.length;
        const res = await app.request(url, init);
        expect(res.status, url).toBe(status);
        // Метаданные прочитаны (guard + обработчик), история — нет.
        expect(metaSpy.mock.calls.length, url).toBeGreaterThan(before);
      }
      expect(getSessionSpy).not.toHaveBeenCalled();
    });

    it('status отдаёт очередь из метаданных (pending_count) без чтения истории', async () => {
      const session = await sessionManager.createSession({
        title: 'S',
        userId: 'local',
        ownerId: 'local',
      });
      await sessionManager.addMessage(session.id, makeMsg('m1'));
      await sessionManager.addPendingMessage(session.id, makeMsg('в очереди'));
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');

      const res = await app.request(`/api/v2/sessions/${session.id}/status`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { pending_count: number };
      // Очередь — часть метаданных (`loadMeta`), её потеря дала бы 0.
      expect(body.pending_count).toBe(1);
      expect(getSessionSpy).not.toHaveBeenCalled();
    });

    it('неизвестная сессия → 404 и без чтения истории', async () => {
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');

      for (const url of [
        '/api/v2/sessions/unknown/status',
        '/api/v2/sessions/unknown/questions',
        '/api/v2/sessions/unknown/permissions',
        '/api/v2/sessions/unknown/abort',
      ]) {
        const res = await app.request(url, url.endsWith('/abort') ? { method: 'POST' } : undefined);
        expect(res.status, url).toBe(404);
      }
      expect(getSessionSpy).not.toHaveBeenCalled();
    });
  });

  describe('GET /:id/messages — страница из порта', () => {
    it('форма ответа прежняя, index считается от полной истории', async () => {
      const sessionId = await seed(5);
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');
      const pageSpy = vi.spyOn(sessionManager, 'getMessagesPage');

      const res = await app.request(`/api/v2/sessions/${sessionId}/messages?limit=2`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      // DTO не менялся: ровно четыре поля.
      expect(Object.keys(body).sort()).toEqual(['has_more', 'messages', 'next_before', 'session_id']);
      expect(body.session_id).toBe(sessionId);
      expect(body.messages.map((m) => m.content)).toEqual(['m4', 'm5']);
      expect(body.has_more).toBe(true);
      expect(body.next_before).toBe(4);
      // `index` — позиция в ПОЛНОЙ истории (`startIndex` страницы = 3).
      expect(body.messages.map((m) => m.index)).toEqual([3, 4]);

      expect(pageSpy).toHaveBeenCalledWith(sessionId, { limit: 2 });
      expect(getSessionSpy).not.toHaveBeenCalled();
    });

    it('курсор before: страница строго старше, index продолжает полную нумерацию', async () => {
      const sessionId = await seed(5);
      const pageSpy = vi.spyOn(sessionManager, 'getMessagesPage');

      const res = await app.request(`/api/v2/sessions/${sessionId}/messages?limit=2&before=4`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as MessageListPage;
      expect(body.messages.map((m) => m.content)).toEqual(['m2', 'm3']);
      expect(body.messages.map((m) => m.index)).toEqual([1, 2]);
      expect(body.has_more).toBe(true);
      expect(body.next_before).toBe(2);
      expect(pageSpy).toHaveBeenCalledWith(sessionId, { limit: 2, before: 4 });
    });

    it('без метода страницы у порта — фоллбек: ответ тот же', async () => {
      const sessionId = await seed(5);
      const withPort = await (await app.request(
        `/api/v2/sessions/${sessionId}/messages?limit=2&before=4`,
      )).json() as MessageListPage;

      // Порт без страничного метода (внешняя/remote реализация): менеджер сам
      // грузит историю и режет её `selectMessagePage`.
      Object.defineProperty(store, 'getMessagesPage', { value: undefined, configurable: true });
      const loadSpy = vi.spyOn(store, 'load');
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');

      const res = await app.request(`/api/v2/sessions/${sessionId}/messages?limit=2&before=4`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(withPort);
      expect(loadSpy).toHaveBeenCalled();
      // Роут по-прежнему не зовёт `getSession` (фоллбек живёт в менеджере).
      expect(getSessionSpy).not.toHaveBeenCalled();
    });

    it('неизвестная сессия → 404 без чтения истории', async () => {
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');

      const res = await app.request('/api/v2/sessions/unknown/messages');

      expect(res.status).toBe(404);
      expect(getSessionSpy).not.toHaveBeenCalled();
    });
  });

  describe('регресс: PATCH /:id и GET /:id читают сессию', () => {
    it('PATCH /:id переименовывает сессию (путь не переведён на метаданные)', async () => {
      const sessionId = await seed(1);
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');

      const res = await app.request(`/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Новое имя' }),
      });

      expect(res.status).toBe(200);
      expect(getSessionSpy).toHaveBeenCalled();
      expect((await sessionManager.getSession(sessionId))!.title).toBe('Новое имя');
    });

    it('GET /:id отдаёт сводку без чтения истории (метаданные + child-наборы)', async () => {
      const sessionId = await seed(3);
      const getSessionSpy = vi.spyOn(sessionManager, 'getSession');
      const metaSpy = vi.spyOn(sessionManager, 'getSessionMeta');
      const extrasSpy = vi.spyOn(sessionManager, 'getSessionExtras');

      const res = await app.request(`/api/v2/sessions/${sessionId}`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        id: string;
        name?: string;
        messages?: unknown;
        sticky_notes?: unknown[];
        references?: unknown[];
        context_usage?: unknown;
      };
      expect(body.id).toBe(sessionId);
      expect(body.name).toBe('S');
      // Сводка: история живёт в `GET /:id/messages`.
      expect(body.messages).toBeUndefined();
      // DTO не меняется: child-наборы по-прежнему в ответе.
      expect(Array.isArray(body.sticky_notes)).toBe(true);
      expect(Array.isArray(body.references)).toBe(true);
      // ADR-148 этап 4/5: сводка НЕ читает документ — метаданные + extras.
      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(metaSpy).toHaveBeenCalled();
      expect(extrasSpy).toHaveBeenCalledWith(sessionId);
    });
  });
});
