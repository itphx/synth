/**
 * Общий минимум зависимостей под-фабрик группы «сессии» (ADR-095, объект 2 —
 * декомпозиция роут-фабрики сессий, шаг S14).
 *
 * До шага S14 контракт жил в `routes/sessions-crud.ts`, и сводки со «Стопом»
 * импортировали его оттуда **как тип** (значения не брали — цикла не было).
 * После разделения CRUD на под-фабрики (`sessions-list.ts`,
 * `sessions-create.ts`, `sessions-item.ts`, `sessions-update.ts`) контракт
 * переехал сюда: он — общий предок всех под-фабрик группы, а не деталь одной
 * из них, поэтому «какой модуль CRUD главный» больше не вопрос.
 *
 * Здесь же — единственные хелперы группы с **двумя** потребителями
 * (`pendingApprovalCounts`/`pendingApprovalCount`: список `GET /` и сводка
 * `GET /:id`). Хелперы с одним потребителем живут в модуле потребителя —
 * копий правил не заводим.
 */
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { Session } from '@itphx/synth-shared';
import type { ChatOrchestrator } from '../../index.js';
import type { serializeSession } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { ScopeGuardFactory } from '../service-scope.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
export type Middleware = ReturnType<typeof createMiddleware>;

/** Локальный пользователь standalone (владелец/актор по умолчанию). */
export const LOCAL_USER_ID = 'local';

/**
 * Тексты ответов под-фабрик группы — CRUD, сводки и «Стоп» (i18n инстанса,
 * `SessionRouteMessages`); входит в общий минимум зависимостей, поэтому
 * сводки и «Стоп» получают их через `SessionRoutesCommonDeps`.
 */
export interface SessionCrudRouteMessages {
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `SESSION_ARCHIVED` — правка архивной сессии вне whitelist. */
  archived: (c: Context) => string;
  /** F-P1 (security-аудит): 400 — родительская сессия не найдена/недоступна. */
  parentNotFound: (c: Context) => string;
}

/** Сериализация сессии для читателя (очистка секретов — по праву раскрытия). */
export type SerializeSessionForReader = (
  c: Context,
  session: Session,
  userId?: string,
  serializeOpts?: Pick<
    SerializeSessionOptions,
    'includeMessages' | 'includePromptStates' | 'contextOptimizer' | 'pendingApprovals'
  >,
) => Promise<ReturnType<typeof serializeSession>>;

/** Общий минимум зависимостей всех под-фабрик группы (доступ, менеджер, гибрид). */
export interface SessionRoutesCommonDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`). */
  scoped: ScopeGuardFactory;
  sessionManager: SessionManager;
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionCrudRouteMessages;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /** Гибрид включён (`deps.getRemoteClient` передан) — `remote:`-ветки активны. */
  hasRemoteGetter: boolean;
  resolveClient: () => RemoteBackendClient | undefined;
  /** Преобразовать `RemoteError` в HTTP-ответ API v2 (общий шов фабрики). */
  mapRemoteError: (c: Context, err: unknown) => Response | undefined;
}

/**
 * ADR-029: число ожидающих ответа подтверждений по сессиям.
 *
 * Считается **один раз на запрос** (один проход по реестру ожиданий), а не
 * на каждую сессию страницы. Нужно дереву сессий: после перезагрузки
 * страницы живой стор клиента пуст, а метка «ждёт подтверждения прав»
 * должна остаться (поле DTO `pending_approvals`).
 *
 * Seam не задан (частичный мок оркестратора в тестах) — счётчик пустой,
 * поле `pending_approvals` = 0 (ожиданий нет).
 */
export function pendingApprovalCounts(orchestrator: ChatOrchestrator): Map<string, number> {
  return orchestrator.listPendingApprovalCounts?.() ?? new Map<string, number>();
}

/**
 * ADR-029: число ожиданий подтверждения для DTO сессии (`pending_approvals`).
 *
 * Источник — **менеджер ожиданий** (`PermissionApprovalManager.listPendingCounts`):
 * он считает и живые ожидания (реестр в памяти процесса), и восстановленные
 * после рестарта инстанса (снимок из хранилища ожиданий). Документ сессии
 * в этом не участвует: запись ожидания в него — полная замена истории, а
 * результаты параллельных тулов пишутся точечно (`appendMessage`,
 * ADR-118 §4) → гонка lost update.
 */
export function pendingApprovalCount(session: Session, liveCounts: Map<string, number>): number {
  return liveCounts.get(session.id) ?? 0;
}
