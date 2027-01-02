/**
 * IDOR-класс: авторизация сессий — инвариант на ПРЕФИКСЕ роутера, а не вызов
 * «по списку» в каждом хендлере.
 *
 * Что проверяет этот файл:
 *
 * 1) **Тест-перепись по СМОНТИРОВАННОМУ приложению.** Перечень `:id`/`:sessionId`-
 *    маршрутов ресурса сессий снимается с реально смонтированного приложения
 *    (`createBackendApp()`), а не с отдельных фабрик. Собранная для матрицы
 *    песочница (`buildWorld`) монтирует ровно тот же полный перечень фабрик
 *    (`/api/v2/{sessions,messages,queue}`) — равенство наборов маршрутов с
 *    `createBackendApp` утверждается тестом. Добавили фабрику/маршрут — тест падает.
 *
 * 2) **Негативная матрица** — чужой USER → 403 на КАЖДОМ маршруте ресурса.
 *
 * 3) **Позитивная матрица** — явный ожидаемый код по столбцам:
 *    `владелец сессии | VIEWER-участник | EDITOR-участник | OWNER проекта |
 *     ADMIN | LEAD | AUDITOR | чужой USER`.
 *
 * 4) **Матрица shared-проекта** (PROP-133, отдельный мини-мир) — проект в
 *    режиме «всем пользователям» (`everyone_role='viewer'`): сессия чужого
 *    пользователя ЧИТАЕТСЯ посторонним (`GET /:id` → 200), но НЕ пишется
 *    (`POST /:id/prompt`, `PATCH /:id` → 403) — read-уровень доступа не
 *    расширяет права на изменение (инвариант 21). Контрольная строка — та же
 *    матрица для проекта в режиме «только автору» (чужому → 403 везде).
 *
 *    Правило доступа (в ЕДИНОЙ точке — prefix-guard, метод-зависимо):
 *    - чтение (`GET`/`HEAD`): владелец сессии, ADMIN/LEAD (сквозной обзор) либо
 *      проектное чтение (`canReadProject`: owner проекта или любой участник);
 *    - мутация (`POST`/`PATCH`/`PUT`/`DELETE`): владелец сессии, ADMIN/LEAD либо
 *      проектное редактирование (`canEditProjectContent`: owner/EDITOR проекта).
 *
 *    Явные исключения (не «проектное» правило, задокументированы в коде):
 *    - `/:id/mcp` — владелец сессии|ADMIN (ADR-071 §2.4): настройка MCP-скоупа
 *      сессии, не проектные данные;
 *    - `/:id/secrets` — маски: владелец сессии|ADMIN|AUDITOR, значения
 *      (`?with_secrets=1`): владелец|ADMIN (ADR-151, аудит F-4);
 *    - `/:id/export` — маршрут ПОД prefix-guard'ом (доступ к сессии решает он,
 *      отдельного правила в обработчике нет — инвариант 16), привилегия карты
 *      обфускации — route-level guard core (`createSessionExportGuard`):
 *      полный экспорт (с картой обфускации LLM Gateway и
 *      `messages[].metadata.secrets`) — только владелец сессии|ADMIN; прочие
 *      ЧИТАТЕЛИ сессии (участник проекта VIEWER/EDITOR, владелец проекта,
 *      LEAD, AUDITOR) — 200 с ОЧИЩЕННЫМ экспортом (секретов в ответе нет,
 *      разговор переносится — publish/fork не ломается); без доступа на
 *      чтение → 403 (security-фикс 0.11.3; ADR-151: аудит видит маски, не
 *      материал — маски остаются на `GET /:id/secrets`).
 *
 *    Поведение LEAD/ADMIN (мутация чужих сессий) — осознанное решение, НЕ менялось.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SessionManager,
  EventBus,
  FileStore,
  ProjectStore,
  VaultSecretStore,
  createSessionSkillScopeRoutes,
  ActiveRunRegistry,
  MemoryQuestionRepository,
  QuestionService,
  // ADR-115: вложения сообщений — файловые порты (blob-хранилище + `blob_refs`).
  FileBlobStore,
  FileBlobRefRepository,
} from '@itphx/synth-core';
import type { ChatOrchestrator, ScriptService } from '@itphx/synth-core';
import type { Message, Project, User } from '@itphx/synth-shared';
import { MessageRole, ProjectRole, nowISO, makeTextPart, defaultConfig } from '@itphx/synth-shared';
import { createSessionRoutes as createBackendSessionRoutes } from './sessions.js';
import { createMessageRoutes as createBackendMessageRoutes } from './messages.js';
import { createQueueRoutes as createBackendQueueRoutes } from './queue.js';
import { createSecretsRoutes as createBackendSecretsRoutes } from './secrets.js';
import { createBackendApp } from '../app.js';
import type { BackendAppHandle } from '../app.js';
import { rmDataDir } from '../test-helpers/rm-data-dir.js';

// ---------------------------------------------------------------------------
// Типы матрицы
// ---------------------------------------------------------------------------

type Actor =
  | 'owner' // владелец сессии
  | 'viewer' // участник проекта (VIEWER)
  | 'editor' // участник проекта (EDITOR)
  | 'projectOwner' // владелец проекта (не владелец сессии)
  | 'admin'
  | 'lead'
  | 'auditor'
  | 'stranger'; // чужой USER

type Base = 'sessions' | 'messages' | 'queue';

interface Row {
  base: Base;
  method: string;
  path: string;
  expected: Record<Actor, number>;
}

const ALL_ACTORS: Actor[] = [
  'owner',
  'viewer',
  'editor',
  'projectOwner',
  'admin',
  'lead',
  'auditor',
  'stranger',
];

const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Базовые ожидания: чтение — владелец/VIEWER/EDITOR/owner проекта/ADMIN/LEAD;
 * мутация — владелец/EDITOR/owner проекта/ADMIN/LEAD; прочие (вне elevated и
 * проектных ролей) — 403. `status` переопределяет код РАЗРЕШЁННЫХ акторов;
 * явные per-actor значения — поверх.
 */
function row(
  base: Base,
  method: string,
  path: string,
  opts: { status?: number } & Partial<Record<Actor, number>> = {},
): Row {
  const write = !READ_METHODS.has(method.toUpperCase());
  const allowed: Actor[] = write
    ? ['owner', 'editor', 'projectOwner', 'admin', 'lead']
    : ['owner', 'viewer', 'editor', 'projectOwner', 'admin', 'lead'];
  const expected = {} as Record<Actor, number>;
  for (const a of ALL_ACTORS) expected[a] = allowed.includes(a) ? (opts.status ?? 200) : 403;
  for (const a of ALL_ACTORS) if (opts[a] !== undefined) expected[a] = opts[a]!;
  return { base, method, path, expected };
}

/**
 * Единственный источник правды — перечень маршрутов ресурса сессий и их
 * ожидаемые коды. Пропуск маршрута или расхождение кода роняет тест.
 */
const MATRIX: Row[] = [
  // --- core session routes (backend-mounted) ---
  row('sessions', 'GET', '/:id'),
  row('sessions', 'PATCH', '/:id'),
  row('sessions', 'DELETE', '/:id', { status: 204 }),
  row('sessions', 'GET', '/:id/status'),
  row('sessions', 'GET', '/:id/prompt'),
  // ADR-107: агрегаты памяти для вкладки «Память» — чтение сессии.
  row('sessions', 'GET', '/:id/memory'),
  // Этап 1 roadmap 0.13 (блок 3): вопросы пользователю (`ask_user`).
  // Чтение — по правилу чтения сессии; ответ/отмена — по правилу мутации
  // (владелец/участник с правом изменения): ответ — действие пользователя.
  row('sessions', 'GET', '/:id/questions'),
  row('sessions', 'POST', '/:id/questions/:qid/answer', { status: 404 }),
  row('sessions', 'POST', '/:id/questions/:qid/cancel', { status: 404 }),
  row('sessions', 'GET', '/:id/stats'),
  row('sessions', 'POST', '/:id/prompt', { status: 400 }), // пустое тело → VALIDATION_ERROR
  row('sessions', 'GET', '/:id/messages'),
  // ADR-118: одно сообщение истории (точечная догрузка) — правило чтения сессии;
  // неизвестный id → 404 (объект не раскрывается).
  row('sessions', 'GET', '/:id/messages/:messageId', { status: 404 }),
  // Поиск по истории сессии (серверный, on-demand): правило чтения сессии;
  // без `q` обработчик отвечает 400 валидации (доступ уже проверен guard'ом).
  row('sessions', 'GET', '/:id/messages/search', { status: 400 }),
  row('sessions', 'POST', '/:id/clear'),
  // Перф длинных сессий (ADR-148, этап 0): «Стоп» отвечает сразу — `202`
  // `{status:'aborting'}`; тяжёлая «после»-фаза уезжает за ответ и доезжает
  // событиями. Прежний `200 {status:'aborted'}` — только `?wait=1`.
  row('sessions', 'POST', '/:id/abort', { status: 202 }),
  // PROP-154 (Ф1): архив сессии (read-only) — доступ решает владелец|elevated
  // (ADMIN/LEAD), а не проектное право редактирования: editor/projectOwner → 403.
  row('sessions', 'POST', '/:id/archive', { status: 200, editor: 403, projectOwner: 403 }),
  // PROP-154 (Ф1): выход из архива — тот же доступ, что у `/:id/archive`.
  row('sessions', 'POST', '/:id/unarchive', { status: 200, editor: 403, projectOwner: 403 }),
  // PROP-154 (Ф3): отметка «сессия завершена» — владелец|ADMIN|LEAD.
  // Тело `{completed:false}` (снятие отметки) — иначе хендлер ответил бы 400
  // валидацией и доступ по-настоящему не проверялся бы (см. `bodyFor`).
  row('sessions', 'POST', '/:id/complete', { status: 200, editor: 403, projectOwner: 403 }),
  // PROP-154 (Ф2): закреп сессии у текущего пользователя (per-user стор).
  // Тело без `pinned:boolean` → 400 валидации до проверки права (и до userSettings).
  row('sessions', 'POST', '/:id/pin', { status: 400 }),
  // Серверная метка «исход просмотрен»: право на неё — чтение сессии (вид
  // доступа принудительно `read` на guard'е), поэтому VIEWER проходит (200),
  // чужой — 403 (как и у GET /:id).
  row('sessions', 'POST', '/:id/view', { status: 200, viewer: 200 }),
  // Серверное снятие плашки финальной ошибки (`status.dismissedErrorTurnKey`):
  // та же природа, что у `/:id/view` — durable-метка **просмотра**, а не правка
  // содержимого сессии, поэтому право — чтение: VIEWER проекта снимает плашку у
  // всех клиентов (200), чужой — 403. Архивная сессия разрешена (PROP-154:
  // архив read-only касается содержимого, а метка добавлена в
  // `allowArchivedWrite`). Исхода у фикстурной сессии нет → 200 `{dismissed_turn_key: null}`.
  row('sessions', 'POST', '/:id/dismiss-error', { status: 200, viewer: 200 }),
  // ADR-111 §detach: перевод идущих блокирующих прогонов в фон — мутация
  // сессии (право изменения содержимого проекта, VIEWER → 403).
  row('sessions', 'POST', '/:id/background'),
  row('sessions', 'POST', '/:id/resume-subagent', { status: 202 }),
  // ADR-149: ручной повтор восстановления — мутация сессии (право изменения
  // содержимого проекта, VIEWER → 403). Нечего восстанавливать → 200.
  row('sessions', 'POST', '/:id/recovery/retry'),
  row('sessions', 'POST', '/:id/summarize', { status: 400 }),
  // P3-core: ручная компактизация контекста («Сжать контекст») — мутация
  // сессии: право владельца/редактирования проекта/ADMIN/LEAD; VIEWER и
  // посторонний — 403. Сообщение не отправляется и ход не начинается.
  row('sessions', 'POST', '/:id/context/compact'),
  row('sessions', 'GET', '/:id/children'),
  row('sessions', 'GET', '/:id/tree'),
  row('sessions', 'POST', '/:id/fork', { status: 201 }),
  row('sessions', 'GET', '/:id/references'),
  // «Файлы сессии» — агрегат из истории; правило чтения сессии.
  row('sessions', 'GET', '/:id/files'),
  // F-P1c: `source_session_id` в теле — источник должен быть доступен на чтение,
  // поэтому участники проекта (viewer/editor/projectOwner) получают 403: их
  // доступ — по проекту, а источник в фикстуре без проекта (личная сессия
  // `owner`). Владелец/ADMIN/LEAD — 201.
  row('sessions', 'POST', '/:id/references', { status: 201, viewer: 403, editor: 403, projectOwner: 403 }),
  row('sessions', 'DELETE', '/:id/references/:refSid', { status: 204 }),
  row('sessions', 'POST', '/:id/messages/merge', { status: 400 }), // пустое тело → VALIDATION_ERROR
  // HTTP-ответ на подтверждение (SSE/не-WS): мутация сессии (право изменения
  // содержимого проекта, VIEWER → 403). Пустое тело → 400 VALIDATION_ERROR.
  row('sessions', 'POST', '/:id/permissions/:approvalId', { status: 400 }),
  // Восстановление полосы подтверждения после перезагрузки страницы
  // (ADR-029): список ожидающих ответа подтверждений — **чтение** сессии
  // (владелец/участник проекта с правом чтения/ADMIN/LEAD).
  row('sessions', 'GET', '/:id/permissions'),

  // --- ADR-115: вложения сообщений (core-фабрика внутри приложения сессий) ---
  // Чтение байтов — правило чтения сессии; неизвестная часть → 404 (объект не
  // раскрывается). Загрузка — мутация; тело не multipart → 400 валидации.
  row('sessions', 'GET', '/:id/attachments/:partId', { status: 404 }),
  row('sessions', 'POST', '/:id/attachments', { status: 400 }),
  // B2a (ADR-115): chunked-загрузка — мутация сессии (право изменения
  // содержимого проекта). Сессия загрузки в матрице не создаётся: init с пустым
  // телом валиден (201), остальные шаги упираются в неизвестный `:uploadId`
  // (404) либо отсутствие `offset` (400), отмена идемпотентна (204).
  row('sessions', 'POST', '/:id/attachments/uploads', { status: 201 }),
  row('sessions', 'PUT', '/:id/attachments/uploads/:uploadId', { status: 400 }),
  row('sessions', 'POST', '/:id/attachments/uploads/:uploadId/complete', { status: 404 }),
  row('sessions', 'DELETE', '/:id/attachments/uploads/:uploadId', { status: 204 }),

  // --- backend-only session routes ---
  // MCP-скоуп сессии: владелец|ADMIN (ADR-071 §2.4) — участники/LEAD НЕ имеют доступа.
  row('sessions', 'GET', '/:id/mcp', { viewer: 403, editor: 403, projectOwner: 403, lead: 403 }),
  // PUT с пустым телом у разрешённых (владелец/ADMIN) → 400 (валидация схемы).
  row('sessions', 'PUT', '/:id/mcp', { status: 400, viewer: 403, editor: 403, projectOwner: 403, lead: 403 }),
  // Карта обфускации сессии (ADR-151, аудит F-4): маршрут даёт МАСКИ
  // (плейсхолдеры + источник) владельцу сессии, `ADMIN` и `AUDITOR`;
  // раскрытие значений (`?with_secrets=1`) — только владелец сессии и `ADMIN`
  // (запрос с намерением раскрыть аудитором → 403, проверка — в
  // `sessions-access.test.ts`). `LEAD`/участники проекта — 403: право
  // редактировать сессию не даёт права на её секреты.
  row('sessions', 'GET', '/:id/secrets', {
    viewer: 403, editor: 403, projectOwner: 403, lead: 403, admin: 200, auditor: 200,
  }),
  // security-фикс 0.11.3: экспорт сессии — доступ на ЧТЕНИЕ + различие по
  // привилегии. Читатели сессии (участник проекта VIEWER/EDITOR, владелец
  // проекта, LEAD, AUDITOR) получают 200 с ОЧИЩЕННЫМ ответом (без карты
  // обфускации `obfuscationMap` и `messages[].metadata.secrets`); полный
  // экспорт с картой — только владельцу сессии и ADMIN (ADR-151: аудит видит
  // маски, не материал; маски — на `GET /:id/secrets`); без доступа на чтение
  // (посторонний) → 403.
  // Матрица фиксирует КОДЫ доступа; очистку ответа проверяет
  // `sessions-access.test.ts`.
  row('sessions', 'GET', '/:id/export', { auditor: 200 }),
  row('sessions', 'POST', '/:id/debug-system-message'),
  row('sessions', 'GET', '/:id/optimization'),
  row('sessions', 'PATCH', '/:id/optimization'),
  row('sessions', 'POST', '/:id/optimization/check'),
  row('sessions', 'POST', '/:id/optimization/cancel-summarization'),
  row('sessions', 'GET', '/:id/notes'),
  row('sessions', 'POST', '/:id/notes', { status: 201 }),
  row('sessions', 'PATCH', '/:id/notes/:noteId'),
  row('sessions', 'DELETE', '/:id/notes/:noteId'),

  // --- ToDo сессии (PROP-054) ---
  // Чтение — правило чтения сессии; мутации — правило мутации (владелец/
  // EDITOR проекта; VIEWER → 403). Пустое тело → 400 валидации; неизвестный
  // пункт → 404 (объект не раскрывается).
  row('sessions', 'GET', '/:id/todos'),
  row('sessions', 'POST', '/:id/todos', { status: 400 }),
  row('sessions', 'PATCH', '/:id/todos/:todoId', { status: 404 }),
  row('sessions', 'DELETE', '/:id/todos/:todoId', { status: 404 }),
  row('sessions', 'PUT', '/:id/todos/order', { status: 400 }),
  row('sessions', 'POST', '/:id/todos/clear'),

  // --- session skill-scope routes (отдельная фабрика на том же префиксе) ---
  // Та же семантика, что у ресурса сессии: GET — проектное чтение (VIEWER ок),
  // PUT — проектное редактирование (VIEWER → 403).
  row('sessions', 'GET', '/:id/skills'),
  row('sessions', 'GET', '/:id/skills/effective'),
  row('sessions', 'PUT', '/:id/skills'),

  // --- ADR-126 §5: реестр скриптов проекта (`!`-запуск) ---
  // Чтение — правило чтения сессии; запуск — правило мутации (VIEWER → 403).
  row('sessions', 'GET', '/:id/scripts'),
  row('sessions', 'GET', '/:id/scripts/:name'),
  row('sessions', 'POST', '/:id/scripts/:name/run', { status: 202 }),

  // --- core message routes ---
  row('messages', 'POST', '/:sessionId/batch'),
  // ADR-118 §7: адресация мутаций — по id сообщения.
  row('messages', 'PATCH', '/:sessionId/:messageId/toggle'),
  row('messages', 'PATCH', '/:sessionId/:messageId/pin'),
  row('messages', 'DELETE', '/:sessionId/:messageId'),
  row('messages', 'POST', '/:sessionId/:messageId/retry'),
  row('messages', 'GET', '/:sessionId/:messageId/debug'),

  // --- core queue routes ---
  row('queue', 'POST', '/:sessionId/clear'),
  row('queue', 'POST', '/:sessionId/return'),
  row('queue', 'POST', '/:sessionId/steer', { status: 404 }), // нет pending-сообщения
  row('queue', 'POST', '/:sessionId/resume'),
  row('queue', 'POST', '/:sessionId/retry-now'),
  row('queue', 'POST', '/:sessionId/cancel-retry'),
  // ADR-118: reorder — мутация (право изменения содержимого); пустое/невалидное тело → 400.
  row('queue', 'POST', '/:sessionId/reorder', { status: 400 }),
];

const PREFIX: Record<Base, string> = {
  sessions: '/api/v2/sessions',
  messages: '/api/v2/messages',
  queue: '/api/v2/queue',
};

function fullPath(r: Row): string {
  return `${PREFIX[r.base]}${r.path}`;
}

function declaredRoutes(): string[] {
  return MATRIX.map((r) => `${r.method} ${fullPath(r)}`).sort();
}

// ---------------------------------------------------------------------------
// Интроспекция Hono по смонтированному приложению
// ---------------------------------------------------------------------------

interface HonoRoute {
  method: string;
  path: string;
}

function routesOf(app: Hono): HonoRoute[] {
  return (app as unknown as { routes: HonoRoute[] }).routes;
}

/** `:id`/`:sessionId`-маршруты ресурса сессий с СМОНТИРОВАННОГО приложения. */
function resourceRoutes(app: Hono): string[] {
  const set = new Set<string>();
  for (const r of routesOf(app)) {
    if (r.method === 'ALL') continue;
    if (!/^\/api\/v2\/(sessions|messages|queue)\//.test(r.path)) continue;
    if (!r.path.includes(':id') && !r.path.includes(':sessionId')) continue;
    set.add(`${r.method} ${r.path}`);
  }
  return [...set].sort();
}

function allMiddlewarePaths(app: Hono): string[] {
  return routesOf(app)
    .filter((r) => r.method === 'ALL')
    .map((r) => r.path);
}

// ---------------------------------------------------------------------------
// Акторы
// ---------------------------------------------------------------------------

type MockUser = User & { roles: string[] };

const USERS: Record<string, MockUser> = {
  owner: { id: 'owner', username: 'owner', roles: ['USER'] } as MockUser,
  viewer: { id: 'viewer', username: 'viewer', roles: ['USER'] } as MockUser,
  editor: { id: 'editor', username: 'editor', roles: ['USER'] } as MockUser,
  projectOwner: { id: 'projectOwner', username: 'projectOwner', roles: ['USER'] } as MockUser,
  admin: { id: 'admin', username: 'admin', roles: ['ADMIN'] } as MockUser,
  lead: { id: 'lead', username: 'lead', roles: ['LEAD'] } as MockUser,
  auditor: { id: 'auditor', username: 'auditor', roles: ['AUDITOR'] } as MockUser,
  stranger: { id: 'stranger', username: 'stranger', roles: ['USER'] } as MockUser,
  // ADR-052: service-key — синтетический пользователь (роли/скоупы ключа). На
  // vault-маршрутах scope-гейт не вешается, поэтому проверяются именно роли:
  // `USER` без участия в проектах не получает ни чтения, ни записи.
  serviceKey: {
    id: 'service:svc-vault',
    username: 'svc-vault',
    roles: ['USER'],
    scopes: ['secrets:read'],
  } as MockUser & { scopes: string[] },
};

function userFromHeader(header: string | undefined): MockUser | null {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  return m ? USERS[m[1]!] ?? null : null;
}

/** Мок-AuthKit: пользователь из `Authorization`, роли из фикстуры. */
function createMockKit() {
  const requireAuth = async (c: Context, next: Next) => {
    const user = userFromHeader(c.req.header('Authorization'));
    if (!user) return c.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401);
    c.set('user' as never, user as never);
    await next();
  };
  return {
    requireAuth,
    requirePermission: (...roles: string[]) => async (c: Context, next: Next) => {
      const user = c.get('user') as MockUser | undefined;
      if (!user || !roles.some((r) => user.roles.includes(r))) {
        return c.json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403);
      }
      await next();
    },
    getCurrentUser: async (c: Context) => userFromHeader(c.req.header('Authorization')),
    isAdmin: (c: { get(key: 'user'): unknown }) =>
      ((c.get('user') as User | undefined)?.roles ?? []).includes('ADMIN'),
    hasRole: (c: { get(key: 'user'): unknown }, ...roles: string[]) =>
      roles.some((r) => ((c.get('user') as User | undefined)?.roles ?? []).includes(r)),
  };
}

// ---------------------------------------------------------------------------
// Песочница: полный перечень фабрик, смонтированных на /api/v2/{sessions,messages,queue}
// ---------------------------------------------------------------------------

interface World {
  app: Hono;
  sessionManager: SessionManager;
  projectStore: ProjectStore;
  projectId: string;
  sourceSessionId: string;
  /** PROP-145/ADR-151: порт секретов (маршруты `/api/v2/secrets`). */
  secrets: VaultSecretStore;
  /** Чужой проект (владелец `stranger`) — контроль scope/vault-матрицы. */
  foreignProjectId: string;
}

function createMockQueueManager() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
    retryNow: vi.fn().mockReturnValue(true),
    cancelRetry: vi.fn().mockResolvedValue(true),
  };
}

function createMockContextOptimizer() {
  return {
    canSummarize: vi.fn().mockReturnValue(false),
    shouldApplySlidingWindow: vi.fn().mockReturnValue({ triggered: false }),
    shouldSummarize: vi.fn().mockReturnValue({ triggered: false }),
  };
}

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    getPromptInfo: vi.fn().mockResolvedValue({}),
    getModelPricing: vi.fn().mockReturnValue(null),
    resolveMcpServers: vi.fn().mockResolvedValue([]),
    startSubagentResume: vi.fn().mockResolvedValue({ status: 'resumed' }),
    // ADR-029: восстановление полосы подтверждения после перезагрузки
    // страницы — `GET /:id/permissions` отдаёт список ожиданий сессии.
    listPendingApprovals: vi.fn().mockReturnValue([]),
    // ADR-111 §detach: реестр активных (блокирующих) прогонов сессии —
    // `POST /:id/background` без зарегистрированных прогонов отвечает 200
    // пустой сводкой (нечего переводить).
    activeRuns: new ActiveRunRegistry(),
  };
}

/** Проектное чтение: owner проекта или любой участник. */
function projectRead(project: Project, userId: string): boolean {
  return project.ownerId === userId || userId in (project.members ?? {});
}
/** Проектное редактирование: owner проекта, OWNER/EDITOR участник. */
function projectWrite(project: Project, userId: string): boolean {
  const role = project.members?.[userId];
  return project.ownerId === userId || role === ProjectRole.OWNER || role === ProjectRole.EDITOR;
}

async function buildWorld(tmpDir: string): Promise<World> {
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator();
  const contextOptimizer = createMockContextOptimizer();
  const eventHub = {
    subscribeToSession: vi.fn().mockResolvedValue(undefined),
    unsubscribeFromSession: vi.fn(),
  };
  // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» — те же
  // маршруты, что и в реальном приложении (`GET /:id/questions`,
  // `POST /:id/questions/:qid/answer|cancel`).
  const questionService = new QuestionService({
    repository: new MemoryQuestionRepository(),
    eventBus,
    timeoutMs: 60_000,
  });

  // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск) — тот же
  // контур, что в production (`GET/POST /:id/scripts*`).
  const scriptService = {
    list: async () => ({
      scripts: [{
        name: 'dev',
        description: 'Локальная отладка',
        origin: 'project',
        available: true,
        trusted: true,
        background: true,
      }],
      diagnostics: [],
    }),
    get: async (name: string) => (name === 'dev' ? {
      name: 'dev',
      description: 'Локальная отладка',
      origin: 'project',
      available: true,
      trusted: true,
      background: true,
      run: './scripts/dev.sh',
      shell: false,
      args: false,
      file: '.synth/scripts/dev.md',
      body: 'Локальная отладка.',
    } : null),
    run: async () => ({
      run_id: 'bgr_matrix',
      process_id: 'proc_matrix',
      log_path: 'processes/bgr_matrix.log',
      status: 'running' as const,
    }),
  } as unknown as ScriptService;

  // Проект: владелец `projectOwner`, участники `viewer` (VIEWER) и `editor` (EDITOR).
  const project = projectStore.create('Shared', 'projectOwner', { workspace: tmpDir });
  project.members['viewer'] = ProjectRole.VIEWER;
  project.members['editor'] = ProjectRole.EDITOR;
  await projectStore.save(project);

  // PROP-145/ADR-151: чужой проект (владелец `stranger`) — контроль того, что
  // проектный секрет не пересекает границу проекта (403 чтения, 404 на чужой id).
  const foreignProject = projectStore.create('Foreign', 'stranger', { workspace: join(tmpDir, 'foreign') });
  await projectStore.save(foreignProject);

  // PROP-145: единый слой секретов (тот же порт, что в production).
  const secrets = new VaultSecretStore({ dataDir: tmpDir });

  const app = new Hono();
  const kit = createMockKit();

  // Паритет с production `attachUser`: пользователь в контексте глобально, чтобы
  // ролевые guard'ы (`requirePermission('ADMIN','AUDITOR')`) его видели.
  app.use('*', async (c, next) => {
    const user = userFromHeader(c.req.header('Authorization'));
    if (user) c.set('user' as never, user as never);
    await next();
  });

  // Полный перечень фабрик на трёх префиксах — ровно как в `mount-routes.ts`.
  app.route('/api/v2/sessions', createBackendSessionRoutes(
    kit as never,
    sessionManager,
    eventBus,
    queueManager as never,
    orchestrator.createProcessMessage(),
    orchestrator as unknown as ChatOrchestrator,
    eventHub as never,
    contextOptimizer as never,
    projectStore,
    // profilesStore / resolveDefaultAgent / requestSessionService / analytics /
    // memory — в песочнице не заданы.
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    // Этап 1 roadmap 0.13 (блок 3): сервис вопросов пользователю.
    questionService,
    // ADR-114: сервис worktree в песочнице не задан.
    undefined,
    // ADR-115: вложения — тот же контур, что в production (`POST/GET :id/attachments`).
    {
      blobs: new FileBlobStore({ root: join(tmpDir, 'blobs') }),
      blobRefs: new FileBlobRefRepository({ dataDir: tmpDir }),
      config: {
        enabled: true,
        modalities: { image: true, pdf: true, audio: true, video: true },
        maxBytesPerFile: 1024 * 1024,
        maxFilesPerMessage: 10,
        maxBytesPerSession: 10 * 1024 * 1024,
        allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
        workspaceFallback: true,
        gcDays: 30,
        // ADR-115: сжатие/миниатюры/chunked-загрузка — дефолты схемы.
        compression: defaultConfig.attachments.compression,
        thumbnail: defaultConfig.attachments.thumbnail,
        maxChunkBytes: defaultConfig.attachments.maxChunkBytes,
        maxActiveUploadsPerSession: defaultConfig.attachments.maxActiveUploadsPerSession,
        maxActiveUploads: defaultConfig.attachments.maxActiveUploads,
        // Квота staging-загрузок на владельца (находка аудита раунда 4 §7).
        maxStagingBytesPerOwner: defaultConfig.attachments.maxStagingBytesPerOwner,
        maxStagingObjectsPerOwner: defaultConfig.attachments.maxStagingObjectsPerOwner,
      },
    },
    // backgroundService / approvalRegistry / getStickyNoteLimits /
    // llmAvailability / getSessionOpsPerMinute / executionProfileCatalog /
    // browserProfileCatalog / snippetService / resolveProjectWorkspace —
    // в песочнице не заданы.
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    // ADR-126 §5: сервис реестра скриптов — тот же контур, что в production.
    scriptService,
  ));
  app.route('/api/v2/messages', createBackendMessageRoutes(
    kit as never,
    sessionManager,
    contextOptimizer as never,
    eventBus,
    projectStore,
  ));
  app.route('/api/v2/queue', createBackendQueueRoutes(
    kit as never,
    sessionManager,
    queueManager as never,
    eventBus,
    orchestrator.createProcessMessage(),
    projectStore,
  ));
  app.route('/api/v2/sessions', createSessionSkillScopeRoutes(
    { requireAuth: kit.requireAuth } as never,
    { sessionManager, projectStore },
    {
      writeGuard: kit.requireAuth,
      resolveUserId: async (c) => userFromHeader(c.req.header('Authorization'))?.id ?? '',
      canAccess: (session, _c, userId) =>
        (session.ownerId ?? session.userId) === userId || userId === 'admin',
      resolveElevated: (c) => {
        const u = userFromHeader(c.req.header('Authorization'));
        return !!u && (u.roles.includes('ADMIN') || u.roles.includes('LEAD'));
      },
      resolveCanAccessExtra: async (session, _c, userId, access) => {
        if (!session.projectId) return false;
        const p = await projectStore.load(session.projectId);
        if (!p) return false;
        return access === 'read' ? projectRead(p, userId) : projectWrite(p, userId);
      },
    },
  ));

  const source = await sessionManager.createSession({ title: 'Source', userId: 'owner', ownerId: 'owner' });

  // PROP-145/ADR-151: HTTP-контур секретов («Секреты») — тот же backend-монтаж
  // (`createSecretsRoutes` → core-фабрика с managed-RBAC), что в production.
  app.route('/api/v2/secrets', createBackendSecretsRoutes(kit as never, {
    secrets,
    projectStore: projectStore as never,
    options: {
      // Каталог данных — ротация мастер-ключа (`POST /secrets/rotate-master-key`).
      dataDir: tmpDir,
      // Пустое окружение: тест не зависит от `SYNTH_SECRET_KEY` машины.
      env: {},
    },
  }));

  return {
    app,
    sessionManager,
    projectStore,
    projectId: project.id,
    sourceSessionId: source.id,
    secrets,
    foreignProjectId: foreignProject.id,
  };
}

// ---------------------------------------------------------------------------
// Мини-мир «проект, открытый всем» (PROP-133)
// ---------------------------------------------------------------------------

/**
 * Цель строки матрицы shared-проекта: проект в режиме «всем пользователям»
 * (`everyone_role='viewer'`) либо контрольный проект в режиме «только автору».
 */
type SharedTarget = 'shared' | 'authorOnly';

interface SharedRow {
  method: string;
  path: string;
  target: SharedTarget;
  /**
   * Ожидаемый код: `owner` — владелец сессии (автор проекта), `stranger` —
   * посторонний USER (не участник проекта).
   */
  expected: Record<'owner' | 'stranger', number>;
}

/**
 * Матрица shared-проекта (PROP-133 §1/§6): видимость проекта распространяется
 * на его сессии, но **роль** остаётся read-only для постороннего:
 * - `everyone_role='viewer'` → `GET /:id` 200, `POST /:id/prompt` 403,
 *   `PATCH /:id` 403;
 * - контрольный проект «только автору» → постороннему 403 на всех строках.
 *
 * Основная `MATRIX` живёт в проекте с грантами по `members` (режимы
 * `author`/`selected`) — режим `all` проверяется отдельным мини-миром, чтобы
 * правила двух режимов не смешивались.
 */
const SHARED_MATRIX: SharedRow[] = [
  // Проект в режиме «всем пользователям» (`everyone_role='viewer'`).
  { method: 'GET', path: '/:id', target: 'shared', expected: { owner: 200, stranger: 200 } },
  { method: 'POST', path: '/:id/prompt', target: 'shared', expected: { owner: 400, stranger: 403 } },
  { method: 'PATCH', path: '/:id', target: 'shared', expected: { owner: 200, stranger: 403 } },
  // Контроль: проект в режиме «только автору» — постороннему 403 везде.
  { method: 'GET', path: '/:id', target: 'authorOnly', expected: { owner: 200, stranger: 403 } },
  { method: 'POST', path: '/:id/prompt', target: 'authorOnly', expected: { owner: 400, stranger: 403 } },
  { method: 'PATCH', path: '/:id', target: 'authorOnly', expected: { owner: 200, stranger: 403 } },
];

interface SharedWorld {
  app: Hono;
  sessionManager: SessionManager;
  sharedSessionId: string;
  authorOnlySessionId: string;
}

/**
 * Мини-мир shared-проекта: два проекта автора `owner` — опубликованный для
 * всех (`everyone_role='viewer'`) и закрытый («только автору»), в каждом — своя
 * сессия. Монтируется **тот же** backend-роутер сессий, что и в основной
 * песочнице: правило доступа — единый prefix-guard + `resolveProjectAccess`.
 */
async function buildSharedWorld(tmpDir: string): Promise<SharedWorld> {
  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const queueManager = createMockQueueManager();
  const orchestrator = createMockOrchestrator();
  const contextOptimizer = createMockContextOptimizer();
  const eventHub = {
    subscribeToSession: vi.fn().mockResolvedValue(undefined),
    unsubscribeFromSession: vi.fn(),
  };

  // Режим `all`: роль для всех пользователей по умолчанию — `viewer`.
  const shared = projectStore.create('SharedAll', 'owner', { everyoneRole: ProjectRole.VIEWER });
  await projectStore.save(shared);
  // Режим `author`: список доступа пуст (грантов нет).
  const authorOnly = projectStore.create('AuthorOnly', 'owner');
  await projectStore.save(authorOnly);

  const app = new Hono();
  const kit = createMockKit();
  app.use('*', async (c, next) => {
    const user = userFromHeader(c.req.header('Authorization'));
    if (user) c.set('user' as never, user as never);
    await next();
  });
  app.route('/api/v2/sessions', createBackendSessionRoutes(
    kit as never,
    sessionManager,
    eventBus,
    queueManager as never,
    orchestrator.createProcessMessage(),
    orchestrator as unknown as ChatOrchestrator,
    eventHub as never,
    contextOptimizer as never,
    projectStore,
  ));

  const sharedSession = await sessionManager.createSession({
    title: 'Shared session',
    userId: 'owner',
    ownerId: 'owner',
    projectId: shared.id,
  });
  const authorOnlySession = await sessionManager.createSession({
    title: 'Author-only session',
    userId: 'owner',
    ownerId: 'owner',
    projectId: authorOnly.id,
  });

  return {
    app,
    sessionManager,
    sharedSessionId: sharedSession.id,
    authorOnlySessionId: authorOnlySession.id,
  };
}

/** Тело запроса по строке shared-матрицы (тот же принцип, что у `bodyFor`). */
function sharedBodyFor(row: SharedRow): string | undefined {
  if (row.method === 'GET') return undefined;
  if (row.path === '/:id') return JSON.stringify({ name: 'переименовано' });
  return JSON.stringify({});
}

async function callShared(
  world: SharedWorld,
  row: SharedRow,
  actor: 'owner' | 'stranger',
): Promise<Response> {
  const sessionId = row.target === 'shared' ? world.sharedSessionId : world.authorOnlySessionId;
  const body = sharedBodyFor(row);
  return world.app.request(urlFor('sessions', row.path, sessionId), {
    method: row.method,
    headers: {
      Authorization: `Bearer ${actor}`,
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body } : {}),
  });
}

// ---------------------------------------------------------------------------
// Матрица — единый прогон по всем клеткам
// ---------------------------------------------------------------------------

function urlFor(base: Base, path: string, sessionId: string): string {
  const replaced = path
    .replace(':qid', 'qst-none')
    .replace(':sessionId', sessionId)
    .replace(':id', sessionId)
    .replace(':messageId', MATRIX_MESSAGE_ID)
    .replace(':refSid', 'ref-1')
    .replace(':noteId', 'note-1')
    // ADR-126 §5: имя скрипта в `:name`-маршрутах реестра скриптов.
    .replace(':name', 'dev');
  return `${PREFIX[base]}${replaced}`;
}

/** Тело запроса по маршруту (чтобы «разрешённый» путь доходил до осмысленного кода). */
function bodyFor(row: Row, world: World): string | undefined {
  if (row.method === 'GET' || row.method === 'DELETE') return undefined;
  const p = row.path;
  // ADR-115: загрузка вложения — raw-body (тело = файл). JSON-тело к файлу
  // отношения не имеет, поэтому в матрице тело не отправляется: авторизованный
  // запрос доходит до обработчика и получает 400 «файл не передан».
  if (p === '/:id/attachments') return undefined;
  if (row.base === 'messages' && p.endsWith('/batch')) {
    return JSON.stringify({ action: 'pin', messageIds: [MATRIX_MESSAGE_ID] });
  }
  if (p.endsWith('/references')) return JSON.stringify({ source_session_id: world.sourceSessionId });
  if (p.endsWith('/notes')) return JSON.stringify({ content: 'note' });
  if (p.includes('/notes/')) return JSON.stringify({ content: 'updated' });
  if (p.endsWith('/skills')) return JSON.stringify({ name: 'skill-x', enabled: true });
  // Этап 1 roadmap 0.13 (блок 3): ответ на вопрос (вопроса с таким id нет →
  // 404, а не 400 валидации).
  if (p.includes('/questions/') && p.endsWith('/answer')) {
    return JSON.stringify({ answers: [['a']] });
  }
  if (p.endsWith('/optimization')) return JSON.stringify({ summarization_enabled: true });
  // PROP-154 (Ф3): `POST /:id/complete` требует явного boolean `completed`
  // (пустое тело → 400), поэтому матрица шлёт «снять отметку» — тогда доступ
  // проверяется по-настоящему (владелец → 200, чужой → 403).
  if (p.endsWith('/complete')) return JSON.stringify({ completed: false });
  return JSON.stringify({});
}

/** id единственного сообщения сидированной сессии (адресация матрицы по id, ADR-118 §7). */
const MATRIX_MESSAGE_ID = 'matrix-message-1';

function makeMessage(): Message {
  return {
    id: MATRIX_MESSAGE_ID,
    role: MessageRole.USER,
    seq: 1,
    origin: 'local',
    parts: [makeTextPart('hi')],
    content: 'hi',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

/** Свежая сессия владельца `owner` в общем проекте; при необходимости — с сообщением/заметкой. */
async function seedSession(world: World, row: Row | null): Promise<string> {
  const session = await world.sessionManager.createSession({
    title: 'S',
    userId: 'owner',
    ownerId: 'owner',
    projectId: world.projectId,
  });
  if (row?.base === 'messages') {
    await world.sessionManager.addMessage(session.id, makeMessage());
  }
  if (row && row.method !== 'POST' && row.path.includes('/notes/')) {
    await world.sessionManager.withLock(session.id, async (s) => {
      s.stickyNotes.push({
        id: 'note-1',
        content: 'note',
        createdAt: nowISO(),
        updatedAt: nowISO(),
        disabled: false,
      } as never);
      await world.sessionManager.saveSession(s);
    });
  }
  return session.id;
}

async function call(world: World, row: Row, sessionId: string, actor: Actor): Promise<number> {
  const body = bodyFor(row, world);
  const res = await world.app.request(urlFor(row.base, row.path, sessionId), {
    method: row.method,
    headers: {
      Authorization: `Bearer ${actor}`,
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body } : {}),
  });
  return res.status;
}

let tmpDir: string;
let world: World;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-idor-matrix-'));
  world = await buildWorld(tmpDir);
});

afterEach(async () => {
  await rmDataDir(tmpDir);
});

// ---------------------------------------------------------------------------
// 1. Перепись: смонтированное приложение + полный перечень фабрик
// ---------------------------------------------------------------------------

describe('IDOR: перепись :id-маршрутов (защита от «фикса по списку»)', () => {
  it('песочница монтирует ровно тот же перечень, что и реальный createBackendApp()', async () => {
    const backendDir = await mkdtemp(join(tmpdir(), 'synth-idor-backend-'));
    let backend: BackendAppHandle | undefined;
    try {
      backend = await createBackendApp({ dataDir: backendDir, authDebug: true });
      expect(resourceRoutes(world.app)).toEqual(resourceRoutes(backend.app));
    } finally {
      backend?.stopScheduler();
      backend?.stopEphemeralSweeper();
      backend?.stopEventJournalPruner();
      backend?.stopWebhookService();
      backend?.stopWebhookDeliveryPruner();
      await rmDataDir(backendDir);
    }
  });

  it('перечень :id-маршрутов песочницы === матрица', () => {
    expect(resourceRoutes(world.app)).toEqual(declaredRoutes());
  });

  it('на префиксе зарегистрированы guard-middleware `/:id`, `/:id/*`, `/:sessionId`', () => {
    const all = allMiddlewarePaths(world.app);
    expect(all).toContain('/api/v2/sessions/:id');
    expect(all).toContain('/api/v2/sessions/:id/*');
    expect(all).toContain('/api/v2/messages/:sessionId');
    expect(all).toContain('/api/v2/messages/:sessionId/*');
    expect(all).toContain('/api/v2/queue/:sessionId');
    expect(all).toContain('/api/v2/queue/:sessionId/*');
  });

  it('перепись ловит искусственно добавленный `:id`-маршрут', () => {
    world.app.get('/api/v2/sessions/:id/__probe', (c) => c.text('probe'));
    expect(resourceRoutes(world.app)).not.toEqual(declaredRoutes());
  });
});

// ---------------------------------------------------------------------------
// 2. Негативная матрица: чужой USER → 403 на каждом маршруте
// ---------------------------------------------------------------------------

describe('IDOR: негативная матрица — чужой USER → 403', () => {
  it('каждый :id-маршрут ресурса защищён', async () => {
    for (const r of MATRIX) {
      const sessionId = await seedSession(world, r);
      const status = await call(world, r, sessionId, 'stranger');
      expect(status, `${r.method} ${fullPath(r)}`).toBe(403);
    }
  });

  it('несуществующая сессия → 404, а не 403 (не смешиваем коды)', async () => {
    const res = await world.app.request('/api/v2/sessions/non-existent/messages', {
      headers: { Authorization: 'Bearer owner' },
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// 3. Позитивная матрица: ожидаемый код на каждую клетку
// ---------------------------------------------------------------------------

describe('IDOR: позитивная матрица — ожидаемый код по ролям', () => {
  for (const r of MATRIX) {
    it(`${r.method} ${fullPath(r)}`, async () => {
      for (const actor of ALL_ACTORS) {
        const sessionId = await seedSession(world, r);
        const status = await call(world, r, sessionId, actor);
        expect(status, `${actor} → ${r.method} ${fullPath(r)}`).toBe(r.expected[actor]);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Регресс F1: LEAD (сквозной обзор) получает тот же ответ, что владелец/ADMIN
// ---------------------------------------------------------------------------

describe('F1: LEAD не заблокирован на status/prompt/stats/prompt', () => {
  it('владелец/ADMIN/LEAD — один и тот же ответ на всех маршрутах ресурса', async () => {
    const routes: Array<[string, string, number]> = [
      ['GET', '/:id/status', 200],
      ['GET', '/:id/prompt', 200],
      ['GET', '/:id/stats', 200],
      ['POST', '/:id/prompt', 400],
    ];
    for (const [method, path, expectedStatus] of routes) {
      const r = MATRIX.find((m) => m.base === 'sessions' && m.method === method && m.path === path)!;
      for (const actor of ['owner', 'admin', 'lead'] as Actor[]) {
        const sessionId = await seedSession(world, r);
        const status = await call(world, r, sessionId, actor);
        expect(status, `${actor} ${method} ${path}`).toBe(expectedStatus);
      }
    }
  });

  it('LEAD/ADMIN мутируют чужую сессию (решение пользователя, поведение НЕ изменено)', async () => {
    for (const actor of ['lead', 'admin'] as Actor[]) {
      const sessionId = await seedSession(world, null);
      const res = await world.app.request(`/api/v2/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${actor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'renamed-by-elevated' }),
      });
      expect(res.status, actor).toBe(200);
      const session = await world.sessionManager.getSession(sessionId);
      expect(session?.title, actor).toBe('renamed-by-elevated');
    }
  });
});

// ---------------------------------------------------------------------------
// 5. PROP-133: shared-проект (`everyone_role='viewer'`) — чтение есть, записи нет
// ---------------------------------------------------------------------------

describe('IDOR: shared-проект (`everyone_role=viewer`) — чтение постороннему, запись запрещена', () => {
  let sharedTmpDir: string;
  let sharedWorld: SharedWorld;

  beforeEach(async () => {
    sharedTmpDir = await mkdtemp(join(tmpdir(), 'synth-idor-shared-'));
    sharedWorld = await buildSharedWorld(sharedTmpDir);
  });

  afterEach(async () => {
    await rmDataDir(sharedTmpDir);
  });

  it('матрица shared-проекта: ожидаемый код по каждой строке', async () => {
    for (const r of SHARED_MATRIX) {
      for (const actor of ['owner', 'stranger'] as const) {
        const res = await callShared(sharedWorld, r, actor);
        expect(
          res.status,
          `${actor} → ${r.method} ${PREFIX.sessions}${r.path} (${r.target})`,
        ).toBe(r.expected[actor]);
      }
    }
  });

  it('сессия shared-проекта читается посторонним (GET → 200)', async () => {
    const res = await sharedWorld.app.request(`/api/v2/sessions/${sharedWorld.sharedSessionId}`, {
      headers: { Authorization: 'Bearer stranger' },
    });
    expect(res.status).toBe(200);
    const dto = (await res.json()) as { id: string };
    expect(dto.id).toBe(sharedWorld.sharedSessionId);
  });

  it('посторонний не пишет в сессию shared-проекта (POST /:id/prompt → 403 FORBIDDEN)', async () => {
    const res = await sharedWorld.app.request(`/api/v2/sessions/${sharedWorld.sharedSessionId}/prompt`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stranger', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'привет' }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('посторонний не мутирует сессию shared-проекта (PATCH /:id → 403, содержимое не изменилось)', async () => {
    const res = await sharedWorld.app.request(`/api/v2/sessions/${sharedWorld.sharedSessionId}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer stranger', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'переименовано посторонним' }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    const session = await sharedWorld.sessionManager.getSession(sharedWorld.sharedSessionId);
    expect(session?.title).toBe('Shared session');
  });

  it('сессия проекта «только автору» постороннему не видна (GET /:id → 403)', async () => {
    const res = await sharedWorld.app.request(`/api/v2/sessions/${sharedWorld.authorOnlySessionId}`, {
      headers: { Authorization: 'Bearer stranger' },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });

  it('владелец сессии shared-проекта сохраняет полный доступ (GET 200, PATCH 200)', async () => {
    const read = await sharedWorld.app.request(`/api/v2/sessions/${sharedWorld.sharedSessionId}`, {
      headers: { Authorization: 'Bearer owner' },
    });
    expect(read.status).toBe(200);

    const patch = await sharedWorld.app.request(`/api/v2/sessions/${sharedWorld.sharedSessionId}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'переименовано владельцем' }),
    });
    expect(patch.status).toBe(200);
    const session = await sharedWorld.sessionManager.getSession(sharedWorld.sharedSessionId);
    expect(session?.title).toBe('переименовано владельцем');
  });
});

// ---------------------------------------------------------------------------
// 6. F-P1/F-P1b/F-P2 (security-аудит): идентификатор в ТЕЛЕ (`parentId`,
//    `projectId`) и security-поля `PATCH /:id` — матрица «кто что может»
// ---------------------------------------------------------------------------
//
// Prefix-guard (`:id`) видит только идентификаторы в ПУТИ. Случаи, где
// объект адресуется иначе, вынесены в отдельные таблицы ТОГО ЖЕ файла — это
// часть матрицы IDOR (инвариант 17), а не «отдельные проверки в обработчике»:
//
// 1) `POST /sessions { parentId }` — идентификатор чужой сессии в теле запроса.
//    Ребёнок наследует её правила (ADR-029) и пишет в неё гранты, поэтому
//    родитель обязан быть **доступен на запись** (владелец/участник с правом
//    изменения/ADMIN/LEAD); несуществующий id → 400 (существование чужой
//    сессии отдельным кодом не подтверждается).
//
// 1b) `POST /sessions { projectId }` и `PATCH /sessions/:id { projectId }`
//    (F-P1b) — проект из тела: сессия получает рабочую директорию проекта
//    (`project.workspace`), поэтому нужен уровень **редактирования** проекта
//    (owner/EDITOR; ADMIN/LEAD — сквозной доступ). Участник VIEWER → 403
//    (инвариант 21: read не расширяет права на изменение); несуществующий
//    проект → 400 `PROJECT_NOT_FOUND`. "Эхо" ТЕКУЩЕГО `projectId` при PATCH
//    проверку не запускает — переноса нет.
//
// 2) `PATCH /sessions/:id { settings.permission | mcpToolSettings |
//    executorProfile | browserProfile }` — security-поля меняют политику
//    исполнения, поэтому их правит только владелец сессии (либо сессия без
//    владельца) и сквозной доступ ADMIN/LEAD. Право редактирования проекта
//    (EDITOR) их **не** даёт.
//
// Ключевая особенность строк «эхо снимка»: UI присылает `settings` целиком
// (`{ ...session.settings, permission: nextPermission }`), поэтому неизменённое
// security-поле в теле не должно давать 403 — блокируется фактическое изменение.

/** Тело запроса по актору: строки таблиц ниже строятся функциями. */
type BodyOf = (world: World, sessionId: string) => Promise<Record<string, unknown>>;

interface BodyRow {
  method: 'POST' | 'PATCH';
  /** Путь без префикса: `''` — коллекция (`POST /sessions`), `/:id` — сессия. */
  path: '' | '/:id';
  body: BodyOf;
  expected: Record<Actor, number>;
}

/**
 * Родительская сессия для строк `parentId`: свежая сессия `owner` в общем
 * проекте (участники: `viewer` VIEWER, `editor` EDITOR; владелец проекта
 * `projectOwner`). Доступ на запись: owner/editor/projectOwner/ADMIN/LEAD.
 */
async function seedParentSession(world: World): Promise<string> {
  const parent = await world.sessionManager.createSession({
    title: 'Parent',
    userId: 'owner',
    ownerId: 'owner',
    projectId: world.projectId,
  });
  return parent.id;
}

const PARENT_MATRIX: BodyRow[] = [
  {
    // F-P1: доступный родитель → ребёнок создаётся у всех, кто вправе писать
    // в проект; VIEWER/посторонний/AUDITOR — 403.
    method: 'POST',
    path: '',
    body: async (world) => ({ title: 'child', parentId: await seedParentSession(world) }),
    expected: {
      owner: 201,
      viewer: 403,
      editor: 201,
      projectOwner: 201,
      admin: 201,
      lead: 201,
      auditor: 403,
      stranger: 403,
    },
  },
  {
    // F-P1: несуществующий родитель — 400 независимо от роли (id не подтверждён).
    method: 'POST',
    path: '',
    body: async () => ({ title: 'child', parentId: 'no-such-session' }),
    expected: {
      owner: 400,
      viewer: 400,
      editor: 400,
      projectOwner: 400,
      admin: 400,
      lead: 400,
      auditor: 400,
      stranger: 400,
    },
  },
  {
    // Контроль: создание без `parentId` не затронуто (проверки нет).
    method: 'POST',
    path: '',
    body: async () => ({ title: 'plain' }),
    expected: {
      owner: 201,
      viewer: 201,
      editor: 201,
      projectOwner: 201,
      admin: 201,
      lead: 201,
      auditor: 201,
      stranger: 201,
    },
  },
];

const SECURITY_FIELD_MATRIX: BodyRow[] = [  {
    // F-P2: правка `settings.permission` — только владелец/ADMIN/LEAD.
    method: 'PATCH',
    path: '/:id',
    body: async () => ({ settings: { permission: { rules: { execute_shell: 'allow' } } } }),
    expected: {
      owner: 200,
      viewer: 403,
      editor: 403,
      projectOwner: 403,
      admin: 200,
      lead: 200,
      auditor: 403,
      stranger: 403,
    },
  },
  {
    // F-P2: профиль исполнения — security-поле (контур исполнения кода).
    method: 'PATCH',
    path: '/:id',
    body: async () => ({ settings: { executorProfile: 'devops' } }),
    expected: {
      owner: 200,
      viewer: 403,
      editor: 403,
      projectOwner: 403,
      admin: 200,
      lead: 200,
      auditor: 403,
      stranger: 403,
    },
  },
  {
    // F-P2: обычное поле настроек — прежнее правило мутации (EDITOR проекта ок).
    method: 'PATCH',
    path: '/:id',
    body: async () => ({ settings: { temperature: 0.3 } }),
    expected: {
      owner: 200,
      viewer: 403,
      editor: 200,
      projectOwner: 200,
      admin: 200,
      lead: 200,
      auditor: 403,
      stranger: 403,
    },
  },
  {
    // F-P2, регресс на UI-эхо: полный снимок `settings` с НЕИЗМЕНЁННЫМ
    // `permission` + изменённое обычное поле → 200 для EDITOR.
    method: 'PATCH',
    path: '/:id',
    body: async (world, sessionId) => {
      const session = await world.sessionManager.getSessionMeta(sessionId);
      return {
        settings: { ...(session?.settings as unknown as Record<string, unknown>), temperature: 0.6 },
      };
    },
    expected: {
      owner: 200,
      viewer: 403,
      editor: 200,
      projectOwner: 200,
      admin: 200,
      lead: 200,
      auditor: 403,
      stranger: 403,
    },
  },
];

/**
 * F-P1b: целевой (второй) проект для строк переноса — «чужой» для большинства
 * акторов. Владелец — не актор матрицы (`targetOwner`), участники: `viewer`
 * (VIEWER), `editor` и `projectOwner` (EDITOR). Один проект на песочницу.
 */
const TARGET_PROJECTS = new WeakMap<World, Promise<string>>();

function seedTargetProject(world: World): Promise<string> {
  let pending = TARGET_PROJECTS.get(world);
  if (!pending) {
    pending = (async () => {
      const project = world.projectStore.create('Target', 'targetOwner');
      project.members['viewer'] = ProjectRole.VIEWER;
      project.members['editor'] = ProjectRole.EDITOR;
      project.members['projectOwner'] = ProjectRole.EDITOR;
      await world.projectStore.save(project);
      return project.id;
    })();
    TARGET_PROJECTS.set(world, pending);
  }
  return pending;
}

/**
 * F-P1b (security-аудит, HIGH): `projectId` — идентификатор чужого ресурса в
 * ТЕЛЕ запроса.
 *
 * `POST /` с чужим `projectId` создаёт сессию в чужом проекте, а рабочая
 * директория сессии — `project.workspace` (file/shell/git-тулы работают в
 * чужом дереве); `PATCH /:id { projectId }` переносит сессию в проект без
 * прав. Поэтому оба пути требуют **редактирования** целевого проекта
 * (owner/EDITOR) либо сквозного доступа ADMIN/LEAD; VIEWER → 403 (инвариант
 * 21). Несуществующий проект → 400 `PROJECT_NOT_FOUND` — независимо от роли.
 */
const PROJECT_BODY_MATRIX: BodyRow[] = [
  {
    // F-P1b: создание сессии в проекте песочницы (участники: viewer VIEWER,
    // editor EDITOR, владелец projectOwner; `owner` — НЕ участник).
    method: 'POST',
    path: '',
    body: async (world) => ({ title: 'in-project', projectId: world.projectId }),
    expected: {
      owner: 403,
      viewer: 403,
      editor: 201,
      projectOwner: 201,
      admin: 201,
      lead: 201,
      auditor: 403,
      stranger: 403,
    },
  },
  {
    // F-P1b: несуществующий проект — 400 независимо от роли (id не подтверждён).
    method: 'POST',
    path: '',
    body: async () => ({ title: 'ghost', projectId: 'no-such-project' }),
    expected: {
      owner: 400,
      viewer: 400,
      editor: 400,
      projectOwner: 400,
      admin: 400,
      lead: 400,
      auditor: 400,
      stranger: 400,
    },
  },
  {
    // F-P1b: перенос в чужой проект — только редактирование целевого
    // (editor/projectOwner — EDITOR цели; ADMIN/LEAD — сквозной доступ).
    method: 'PATCH',
    path: '/:id',
    body: async (world) => ({ projectId: await seedTargetProject(world) }),
    expected: {
      owner: 403,
      viewer: 403,
      editor: 200,
      projectOwner: 200,
      admin: 200,
      lead: 200,
      auditor: 403,
      stranger: 403,
    },
  },
  {
    // F-P1b, регресс «эхо»: `projectId` ТЕКУЩЕГО проекта сессии — переноса нет,
    // проверка права на проект не запускается (участник VIEWER по-прежнему 403
    // по write-доступу к сессии, EDITOR — 200).
    method: 'PATCH',
    path: '/:id',
    body: async (world) => ({ projectId: world.projectId }),
    expected: {
      owner: 200,
      viewer: 403,
      editor: 200,
      projectOwner: 200,
      admin: 200,
      lead: 200,
      auditor: 403,
      stranger: 403,
    },
  },
];

describe('IDOR: идентификатор в теле (`parentId`/`projectId`) и security-поля `PATCH /:id` (F-P1/F-P1b/F-P2)', () => {
  const tables: Array<{ title: string; rows: BodyRow[] }> = [
    { title: 'POST /sessions { parentId } (F-P1)', rows: PARENT_MATRIX },
    { title: 'POST /sessions { projectId } / PATCH /sessions/:id { projectId } (F-P1b)', rows: PROJECT_BODY_MATRIX },
    { title: 'PATCH /sessions/:id { settings.<security> } (F-P2)', rows: SECURITY_FIELD_MATRIX },
  ];

  for (const table of tables) {
    it(`${table.title}: ожидаемый код по каждому актору`, async () => {
      for (const [index, row] of table.rows.entries()) {
        for (const actor of ALL_ACTORS) {
          // Своя сессия на каждую клетку: строки не влияют друг на друга.
          const sessionId = await seedSession(world, null);
          const body = await row.body(world, sessionId);
          // Путь строится через общий `urlFor`: `:id` в `row.path` — шаблон,
          // его нужно подставить (иначе запрос уходит на литеральный `:id` и
          // PATCH-строки получают 404 по несуществующей сессии).
          const res = await world.app.request(urlFor('sessions', row.path, sessionId), {
            method: row.method,
            headers: {
              Authorization: `Bearer ${actor}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          });
          expect(
            res.status,
            `${table.title} строка ${index + 1}: ${actor} → ${row.method} ${row.path}`,
          ).toBe(row.expected[actor]);
        }
      }
    });
  }

  it('F-P1: чужой parentId не даёт наследования — сессия не создаётся и политика не читается', async () => {
    const parent = await world.sessionManager.createSession({
      title: 'Секреты родителя',
      userId: 'owner',
      ownerId: 'owner',
      settings: { permission: { rules: { execute_shell: { 'rm -rf *': 'allow' } }, askTimeoutMs: 30_000 } },
    });

    const res = await world.app.request(`${PREFIX.sessions}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stranger', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'child', parentId: parent.id }),
    });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('rm -rf');

    // Своей сессии с чужим родителем у постороннего не появилось.
    const mine = await world.sessionManager.listSessions({ userId: 'stranger' });
    expect(mine).toHaveLength(0);
  });

  it('F-P1b: POST с чужим projectId — сессии в чужом проекте нет (403 и записи нет)', async () => {
    const res = await world.app.request(`${PREFIX.sessions}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stranger', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'leak', projectId: world.projectId }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    // Сессии в чужом проекте не появилось (workspace проекта не выдан).
    const inProject = await world.sessionManager.listSessions({ projectId: world.projectId });
    expect(inProject.filter((s) => s.title === 'leak')).toHaveLength(0);
  });

  it('F-P1b: перенос в чужой проект отклонён — projectId сессии прежний', async () => {
    const sessionId = await seedSession(world, null);
    const targetProjectId = await seedTargetProject(world);

    const res = await world.app.request(`${PREFIX.sessions}/${sessionId}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: targetProjectId }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const after = (await world.sessionManager.getSessionMeta(sessionId))!;
    expect(after.projectId).toBe(world.projectId);
  });

  it('F-P2: EDITOR не меняет security-поле — значение в сессии прежнее', async () => {
    const sessionId = await seedSession(world, null);
    const before = (await world.sessionManager.getSessionMeta(sessionId))!;

    const res = await world.app.request(`${PREFIX.sessions}/${sessionId}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer editor', 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { permission: { rules: { execute_shell: 'allow' } } } }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const after = (await world.sessionManager.getSessionMeta(sessionId))!;
    expect(after.settings.permission).toEqual(before.settings.permission);
    expect(after.updatedAt).toBe(before.updatedAt);
  });
});

// ---------------------------------------------------------------------------
// 7. F-P1c (security-аудит): `source_session_id` в ТЕЛЕ (`POST /:id/messages/merge`,
//    `POST /:id/references`) — источник читается только тем, кому он доступен
//    на **чтение**; иначе можно было скопировать сообщения любой сессии в свою.
// ---------------------------------------------------------------------------
describe('IDOR: source_session_id в теле (F-P1c)', () => {
  it('чужой источник: merge → 403 постороннему/аудитору, копии нет', async () => {
    // Источник — сессия `owner` в общем проекте (участники проекта читают её,
    // поэтому проверяем именно тех, у кого нет ни владения, ни участия).
    const source = await world.sessionManager.createSession({
      title: 'Чужая сессия',
      userId: 'owner',
      ownerId: 'owner',
      projectId: world.projectId,
    });
    await world.sessionManager.addMessage(source.id, makeMessage());

    for (const actor of ['stranger', 'auditor'] as const) {
      const targetId = await seedSession(world, null);
      const res = await world.app.request(`${PREFIX.sessions}/${targetId}/messages/merge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${actor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_session_id: source.id, source_range: [1, 1] }),
      });
      expect(res.status, `${actor} → merge`).toBe(403);

      const target = await world.sessionManager.getSession(targetId);
      expect(target?.messages).toHaveLength(0);
    }
  });

  it('свой источник merge → 201; ссылка на чужую сессию → 403', async () => {
    const source = await world.sessionManager.createSession({
      title: 'Свой источник',
      userId: 'owner',
      ownerId: 'owner',
      projectId: world.projectId,
    });
    await world.sessionManager.addMessage(source.id, makeMessage());
    const targetId = await seedSession(world, null);

    const ok = await world.app.request(`${PREFIX.sessions}/${targetId}/messages/merge`, {
      method: 'POST',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_session_id: source.id, source_range: [1, 1] }),
    });
    expect(ok.status).toBe(201);

    const refTarget = await seedSession(world, null);
    const denied = await world.app.request(`${PREFIX.sessions}/${refTarget}/references`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stranger', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_session_id: source.id }),
    });
    expect(denied.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// 8. F-P6 (security-аудит): `parent_id` в теле ИМПОРТА (`POST /sessions/import`,
//    `/import-batch`) — тот же идентификатор чужого ресурса, что F-P1 проверяет
//    на создании. Импорт его раньше не проверял: созданная сессия наследовала
//    правила чужой сессии и писала ей гранты.
// ---------------------------------------------------------------------------
describe('IDOR: parent_id в теле импорта (F-P6)', () => {
  async function importWith(
    actor: Actor,
    parentId: string,
    path = '/import',
  ): Promise<Response> {
    return world.app.request(`${PREFIX.sessions}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${actor}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'imported', parent_id: parentId }),
    });
  }

  it('чужой parent_id в импорте → 403 (сессия не создана)', async () => {
    const parent = await world.sessionManager.createSession({
      title: 'Родитель',
      userId: 'owner',
      ownerId: 'owner',
    });

    const before = (await world.sessionManager.listSessions({ userId: 'stranger' })).length;
    const res = await importWith('stranger', parent.id);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    const after = (await world.sessionManager.listSessions({ userId: 'stranger' })).length;
    expect(after).toBe(before);

    // Пакетный импорт идёт тем же швом — тоже 403.
    const batch = await world.app.request(`${PREFIX.sessions}/import-batch`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stranger', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [{ title: 'b', parent_id: parent.id }] }),
    });
    expect(batch.status === 403 || batch.status === 207).toBe(true);
  });

  it('свой parent_id и отсутствующий родитель — импорт разрешён', async () => {
    const parent = await world.sessionManager.createSession({
      title: 'Мой родитель',
      userId: 'owner',
      ownerId: 'owner',
    });
    const own = await importWith('owner', parent.id);
    expect(own.status).toBe(201);

    // Импорт из другого мира: родителя локально нет — наследовать нечего.
    const foreign = await importWith('owner', 'remote:00000000-0000-4000-8000-000000000000');
    expect(foreign.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------
// 9. PROP-145 / ADR-151: vault-матрица доступа к `/api/v2/secrets*`
//    (инвариант 17 — перепись `:id`-маршрутов ресурса + негативные и
//    положительные клетки по субъектам).
// ---------------------------------------------------------------------------
//
// Тот же принцип, что у матрицы сессий: правило проверяется **на границе**
// (core-фабрика `createSecretsRoutes` → `canRead`/`canWrite`), а не в обработчике,
// поэтому таблица ниже — единственный источник правды о доступе к секретам:
//
// - **instance-скоуп**: чтение — сквозное (`ADMIN`/`LEAD`/`AUDITOR`), запись —
//   только `ADMIN`;
// - **project-скоуп**: чтение — право чтения проекта (владелец/участник; сквозные
//   роли тоже), запись — право **редактирования** содержимого (`OWNER`/`EDITOR`,
//   а также `LEAD`/`ADMIN`); `VIEWER` читает, но не мутирует (инвариант 21);
// - **чужой проект**: чтение/запись → 403; адресация чужого id **в своём скоупе**
//   → 404 (запись не подтверждается существованием — `NOT_FOUND`, не `403`);
// - **`AUDITOR`**: читает instance и любые проектные записи (обзор), но ни одной
//   мутации — ни `POST`, ни `PATCH`, ни `rotate`, ни `DELETE`, ни
//   `rotate-master-key` (там только `ADMIN`);
// - **service-key** (`roles:['USER']`, scope `secrets:read`): scope-гейт на vault
//   не вешается, роли/участие проверяются как у пользователя → везде 403;
// - значение секрета не появляется ни в одном ответе (наружу — `VaultSecretMeta`
//   с необратимой маской) — это тоже проверяется ниже.

type VaultScope = 'instance' | 'team' | 'foreign';

type VaultActor =
  | 'teamOwner'
  | 'teamEditor'
  | 'teamViewer'
  | 'admin'
  | 'lead'
  | 'auditor'
  | 'stranger'
  | 'serviceKey';

const VAULT_ACTORS: VaultActor[] = [
  'teamOwner',
  'teamEditor',
  'teamViewer',
  'admin',
  'lead',
  'auditor',
  'stranger',
  'serviceKey',
];

/** Субъект vault-матрицы → фикстура пользователя (id и роли — те же). */
const VAULT_USER: Record<VaultActor, string> = {
  teamOwner: 'projectOwner',
  teamEditor: 'editor',
  teamViewer: 'viewer',
  admin: 'admin',
  lead: 'lead',
  auditor: 'auditor',
  stranger: 'stranger',
  serviceKey: 'serviceKey',
};

const VAULT_PREFIX = '/api/v2/secrets';

/** Строка vault-матрицы: маршрут + адресуемый скоуп + ожидаемые коды. */
interface VaultRow {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Путь под префиксом (`''` — коллекция). */
  path:
    | ''
    | '/status'
    | '/:id'
    | '/:id/refs'
    | '/:id/rotate'
    | '/:id/revoke'
    | '/:id/restore'
    | '/rotate-master-key';
  /** Скоуп в адресе (query `scope`/`project_id`; для создания — и в теле). */
  scope?: VaultScope;
  /** Запись, на которую адресован `:id` (`'unknown'` — несуществующий id). */
  target?: VaultScope | 'unknown';
  expected: Record<VaultActor, number>;
}

/**
 * Строка vault-матрицы: базовое ожидание — **403 у всех** (vault закрыт по
 * умолчанию, fail-closed), разрешённые клетки перечисляются явно.
 */
function vaultRow(
  method: VaultRow['method'],
  path: VaultRow['path'],
  opts: { scope?: VaultScope; target?: VaultRow['target'] } & Partial<Record<VaultActor, number>> = {},
): VaultRow {
  const { scope, target, ...cells } = opts;
  const expected = {} as Record<VaultActor, number>;
  for (const actor of VAULT_ACTORS) expected[actor] = cells[actor] ?? 403;
  return {
    method,
    path,
    ...(scope ? { scope } : {}),
    ...(target ? { target } : {}),
    expected,
  };
}

/** Сквозное чтение vault (коды одинаковы у всех трёх ролей). */
const VAULT_READERS = { admin: 200, lead: 200, auditor: 200 } as const;

const VAULT_MATRIX: VaultRow[] = [
  // --- instance-скоуп: чтение ADMIN/LEAD/AUDITOR, запись только ADMIN ---
  vaultRow('GET', '', { scope: 'instance', ...VAULT_READERS }),
  vaultRow('GET', '/status', VAULT_READERS),
  vaultRow('GET', '/:id', { scope: 'instance', target: 'instance', ...VAULT_READERS }),
  vaultRow('GET', '/:id/refs', { scope: 'instance', target: 'instance', ...VAULT_READERS }),
  vaultRow('POST', '', { scope: 'instance', admin: 201 }),
  vaultRow('PATCH', '/:id', { scope: 'instance', target: 'instance', admin: 200 }),
  vaultRow('DELETE', '/:id', { scope: 'instance', target: 'instance', admin: 204 }),
  // PROP-145 (состояния): отзыв/восстановление — мутации, как rotate/patch.
  vaultRow('POST', '/:id/revoke', { scope: 'instance', target: 'instance', admin: 200 }),
  vaultRow('POST', '/:id/restore', { scope: 'instance', target: 'instance', admin: 200 }),
  // Ротация мастер-ключа — необратимая операция инстанса: только ADMIN
  // (`LEAD`/`AUDITOR` читают vault, но материалом не управляют).
  vaultRow('POST', '/rotate-master-key', { admin: 200 }),

  // --- project-скоуп своего проекта: чтение — право чтения проекта ---
  vaultRow('GET', '', {
    scope: 'team',
    teamOwner: 200,
    teamEditor: 200,
    teamViewer: 200,
    ...VAULT_READERS,
  }),
  vaultRow('GET', '/:id', {
    scope: 'team',
    target: 'team',
    teamOwner: 200,
    teamEditor: 200,
    teamViewer: 200,
    ...VAULT_READERS,
  }),
  vaultRow('GET', '/:id/refs', {
    scope: 'team',
    target: 'team',
    teamOwner: 200,
    teamEditor: 200,
    teamViewer: 200,
    ...VAULT_READERS,
  }),
  // Запись в проект — право редактирования содержимого: VIEWER → 403
  // (инвариант 21); `LEAD`/`ADMIN` проходят как сквозные.
  vaultRow('POST', '', { scope: 'team', teamOwner: 201, teamEditor: 201, admin: 201, lead: 201 }),
  vaultRow('PATCH', '/:id', {
    scope: 'team',
    target: 'team',
    teamOwner: 200,
    teamEditor: 200,
    admin: 200,
    lead: 200,
  }),
  vaultRow('DELETE', '/:id', {
    scope: 'team',
    target: 'team',
    teamOwner: 204,
    teamEditor: 204,
    admin: 204,
    lead: 204,
  }),
  vaultRow('POST', '/:id/rotate', {
    scope: 'team',
    target: 'team',
    teamOwner: 200,
    teamEditor: 200,
    admin: 200,
    lead: 200,
  }),

  // --- чужой проект: 403 на всё, сквозные роли читают/пишут (обзор) ---
  vaultRow('GET', '', { scope: 'foreign', stranger: 200, ...VAULT_READERS }),
  vaultRow('GET', '/:id', { scope: 'foreign', target: 'foreign', stranger: 200, ...VAULT_READERS }),
  vaultRow('GET', '/:id/refs', { scope: 'foreign', target: 'foreign', stranger: 200, ...VAULT_READERS }),
  vaultRow('POST', '', { scope: 'foreign', stranger: 201, admin: 201, lead: 201 }),
  vaultRow('PATCH', '/:id', { scope: 'foreign', target: 'foreign', stranger: 200, admin: 200, lead: 200 }),
  vaultRow('DELETE', '/:id', { scope: 'foreign', target: 'foreign', stranger: 204, admin: 204, lead: 204 }),

  // --- адресация чужого id в СВОЁМ скоупе: 404, а не 403 ---
  // Правом чтения instance-скоупа обладают сквозные роли — они и получают
  // NOT_FOUND (существование проектной записи в другом шарде не подтверждается).
  vaultRow('GET', '/:id', {
    scope: 'instance',
    target: 'team',
    admin: 404,
    lead: 404,
    auditor: 404,
  }),
  // Несуществующая запись в скоупе, который читателю доступен, — тоже 404
  // (а кому скоуп не доступен — 403: до чтения записи дело не доходит).
  vaultRow('GET', '/:id', {
    scope: 'team',
    target: 'unknown',
    teamOwner: 404,
    teamEditor: 404,
    teamViewer: 404,
    admin: 404,
    lead: 404,
    auditor: 404,
  }),
];

/** Уникальные `METHOD /path` vault-матрицы (без подстановок). */
function declaredVaultRoutes(): string[] {
  return [...new Set(VAULT_MATRIX.map((row) => `${row.method} ${VAULT_PREFIX}${row.path}`))].sort();
}

/** Фактические маршруты vault на смонтированном приложении. */
function vaultRoutes(app: Hono): string[] {
  const set = new Set<string>();
  for (const route of routesOf(app)) {
    if (route.method === 'ALL') continue;
    if (!/^\/api\/v2\/secrets(\/|$)/.test(route.path)) continue;
    set.add(`${route.method} ${route.path}`);
  }
  return [...set].sort();
}

let vaultSeq = 0;

interface VaultSeed {
  instanceId: string;
  teamId: string;
  foreignId: string;
}

/**
 * Свежие секреты в трёх скоупах на каждую клетку матрицы.
 *
 * Мутации матрицы (DELETE/rotate/PATCH) не должны влиять на соседние клетки,
 * поэтому сид создаётся заново для каждой пары (строка, субъект).
 */
async function seedVaultSecrets(world: World): Promise<VaultSeed> {
  vaultSeq += 1;
  const create = async (
    label: string,
    scope: 'instance' | 'project',
    projectId: string | null,
  ): Promise<string> =>
    (await world.secrets.create({
      name: `${label}-${vaultSeq}`,
      scope,
      projectId,
      kind: 'token',
      value: 'vault-value-do-not-leak',
      createdBy: 'admin',
    })).id;

  return {
    instanceId: await create('instance', 'instance', null),
    teamId: await create('team', 'project', world.projectId),
    foreignId: await create('foreign', 'project', world.foreignProjectId),
  };
}

/** Скоуп адреса строки → фрагмент query. */
function vaultScopeQuery(world: World, scope: VaultScope): string {
  if (scope === 'instance') return 'scope=instance';
  const projectId = scope === 'team' ? world.projectId : world.foreignProjectId;
  return `scope=project&project_id=${projectId}`;
}

/** URL строки с подстановкой id записи. */
function vaultUrl(world: World, row: VaultRow, seed: VaultSeed): string {
  const idOf: Record<NonNullable<VaultRow['target']>, string> = {
    instance: seed.instanceId,
    team: seed.teamId,
    foreign: seed.foreignId,
    unknown: 'vs_unknown',
  };
  const path = row.path.replace(':id', row.target ? idOf[row.target] : '');
  const query = row.scope ? `?${vaultScopeQuery(world, row.scope)}` : '';
  return `${VAULT_PREFIX}${path}${query}`;
}

/** Тело запроса строки (по маршруту и адресуемому скоупу). */
function vaultBody(world: World, row: VaultRow): Record<string, unknown> | undefined {
  if (row.method === 'GET' || row.method === 'DELETE') return undefined;
  if (row.path === '') {
    vaultSeq += 1;
    const projectId = row.scope === 'team'
      ? world.projectId
      : row.scope === 'foreign' ? world.foreignProjectId : '';
    return {
      name: `cell-${vaultSeq}`,
      scope: projectId ? 'project' : 'instance',
      ...(projectId ? { project_id: projectId } : {}),
      kind: 'token',
      value: 'vault-value-do-not-leak',
    };
  }
  if (row.path === '/:id') {
    vaultSeq += 1;
    return { name: `renamed-${vaultSeq}` };
  }
  if (row.path === '/:id/rotate') return { value: 'vault-rotated-do-not-leak' };
  if (row.path === '/rotate-master-key') return { confirm: true };
  return {};
}

/** Запрос клетки vault-матрицы: код ответа + текст (для проверки «значения нет»). */
async function callVault(
  world: World,
  row: VaultRow,
  actor: VaultActor,
): Promise<{ status: number; text: string; body: unknown }> {
  const seed = await seedVaultSecrets(world);
  const body = vaultBody(world, row);
  const res = await world.app.request(vaultUrl(world, row, seed), {
    method: row.method,
    headers: {
      Authorization: `Bearer ${VAULT_USER[actor]}`,
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

describe('IDOR: vault — перепись маршрутов `/api/v2/secrets*` (инвариант 17)', () => {
  it('перечень маршрутов vault === матрица', () => {
    expect(vaultRoutes(world.app)).toEqual(declaredVaultRoutes());
  });

  it('песочница монтирует тот же vault-контур, что и реальный createBackendApp()', async () => {
    const backendDir = await mkdtemp(join(tmpdir(), 'synth-idor-vault-'));
    let backend: BackendAppHandle | undefined;
    try {
      backend = await createBackendApp({ dataDir: backendDir, authDebug: true });
      expect(vaultRoutes(world.app)).toEqual(vaultRoutes(backend.app));
    } finally {
      backend?.stopScheduler();
      backend?.stopEphemeralSweeper();
      backend?.stopEventJournalPruner();
      backend?.stopWebhookService();
      backend?.stopWebhookDeliveryPruner();
      await rmDataDir(backendDir);
    }
  });

  it('аноним на vault-маршрутах → 401 UNAUTHORIZED (гейт границы)', async () => {
    for (const row of VAULT_MATRIX) {
      const seed = await seedVaultSecrets(world);
      const res = await world.app.request(vaultUrl(world, row, seed), { method: row.method });
      expect(res.status, `${row.method} ${row.path}`).toBe(401);
    }
  });
});

describe('IDOR: vault — матрица доступа по субъектам', () => {
  for (const row of VAULT_MATRIX) {
    it(`${row.method} ${VAULT_PREFIX}${row.path}${row.scope ? ` (адрес: ${row.scope}, запись: ${row.target ?? '—'})` : ''}`, async () => {
      for (const actor of VAULT_ACTORS) {
        const { status } = await callVault(world, row, actor);
        expect(status, `${actor} → ${row.method} ${row.path}`).toBe(row.expected[actor]);
      }
    });
  }
});

describe('IDOR: vault — семантика отказов и отсутствие значений', () => {
  it('AUDITOR: читает instance и любой проектный скоуп, но ни одной мутации', async () => {
    const seed = await seedVaultSecrets(world);
    const auth = { Authorization: `Bearer ${VAULT_USER.auditor}` };

    // Чтение — сквозное (обзор политики), значения при этом не отдаются.
    for (const url of [
      `${VAULT_PREFIX}?scope=instance`,
      `${VAULT_PREFIX}?scope=project&project_id=${world.projectId}`,
      `${VAULT_PREFIX}?scope=project&project_id=${world.foreignProjectId}`,
      `${VAULT_PREFIX}/${seed.instanceId}?scope=instance`,
    ]) {
      const res = await world.app.request(url, { headers: auth });
      expect(res.status, url).toBe(200);
      expect(await res.text(), url).not.toContain('vault-value-do-not-leak');
    }

    // Мутации закрыты: ни instance, ни чужой проект.
    for (const [method, url, body] of [
      ['POST', `${VAULT_PREFIX}?scope=instance`, { name: 'by-auditor', scope: 'instance', kind: 'token', value: 'x' }],
      ['POST', `${VAULT_PREFIX}/${seed.instanceId}/rotate?scope=instance`, { value: 'y' }],
      ['DELETE', `${VAULT_PREFIX}/${seed.foreignId}?scope=project&project_id=${world.foreignProjectId}`, undefined],
      ['POST', `${VAULT_PREFIX}/rotate-master-key`, { confirm: true }],
    ] as const) {
      const res = await world.app.request(url, {
        method,
        headers: { ...auth, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `AUDITOR ${method} ${url}`).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    }
  });

  it('чужой проект: чтение 403, мутация 403 (граница проекта, не роль)', async () => {
    const seed = await seedVaultSecrets(world);
    const foreign = `scope=project&project_id=${world.foreignProjectId}`;
    for (const actor of ['teamOwner', 'teamEditor', 'teamViewer'] as const) {
      const read = await world.app.request(`${VAULT_PREFIX}/${seed.foreignId}?${foreign}`, {
        headers: { Authorization: `Bearer ${VAULT_USER[actor]}` },
      });
      expect(read.status, `${actor} → чтение чужого проекта`).toBe(403);

      const del = await world.app.request(`${VAULT_PREFIX}/${seed.foreignId}?${foreign}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${VAULT_USER[actor]}` },
      });
      expect(del.status, `${actor} → удаление в чужом проекте`).toBe(403);
    }
    // Запись жива (её не удалили).
    expect(await world.secrets.get(
      { scope: 'project', projectId: world.foreignProjectId },
      seed.foreignId,
    )).not.toBeNull();
  });

  it('адресация записи чужого скоупа своим адресом → 404 NOT_FOUND (не 403)', async () => {
    const seed = await seedVaultSecrets(world);
    const res = await world.app.request(`${VAULT_PREFIX}/${seed.teamId}?scope=instance`, {
      headers: { Authorization: `Bearer ${VAULT_USER.admin}` },
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
  });

  it('значение секрета не появляется ни в одном ответе (создание, чтение, ссылки)', async () => {
    const created = await world.app.request(`${VAULT_PREFIX}?scope=instance`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${VAULT_USER.admin}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `leak-probe-${(vaultSeq += 1)}`,
        scope: 'instance',
        kind: 'token',
        value: 'vault-value-do-not-leak',
      }),
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain('vault-value-do-not-leak');
    const meta = JSON.parse(createdText) as { id: string };

    for (const url of [
      `${VAULT_PREFIX}/${meta.id}?scope=instance`,
      `${VAULT_PREFIX}/${meta.id}/refs?scope=instance`,
      `${VAULT_PREFIX}?scope=instance`,
    ]) {
      const res = await world.app.request(url, {
        headers: { Authorization: `Bearer ${VAULT_USER.admin}` },
      });
      expect(res.status, url).toBe(200);
      expect(await res.text(), url).not.toContain('vault-value-do-not-leak');
    }
  });

  it('service-key с ролями USER не обходит RBAC vault (скоуп ключа — не право роли)', async () => {
    const seed = await seedVaultSecrets(world);
    for (const [method, url, body] of [
      ['GET', `${VAULT_PREFIX}?scope=instance`, undefined],
      ['GET', `${VAULT_PREFIX}/${seed.instanceId}?scope=instance`, undefined],
      ['POST', `${VAULT_PREFIX}?scope=instance`, { name: 'svc', scope: 'instance', kind: 'token', value: 'x' }],
      ['GET', `${VAULT_PREFIX}?scope=project&project_id=${world.projectId}`, undefined],
    ] as const) {
      const res = await world.app.request(url, {
        method,
        headers: { Authorization: `Bearer ${VAULT_USER.serviceKey}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `serviceKey ${method} ${url}`).toBe(403);
    }
  });
});
