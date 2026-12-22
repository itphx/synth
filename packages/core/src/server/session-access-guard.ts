// Авторизация сессий как инвариант на префиксе роутера, а не вызов «по списку»
// в каждом хендлере. Guard вешается один раз (`app.use('/:id', …)` +
// `app.use('/:id/*', …)`) до регистрации маршрутов, поэтому покрывает все
// `:id`-маршруты (включая будущие). Один факт нарушения доступа → один код (403),
// отсутствие сессии → 404; смешения 403/404 для «чужой/недоступна» нет.
//
// PROP-154 (Ф1): тот же guard — точка read-only для архивных сессий: write-метод
// на архивной сессии → 409 `SESSION_ARCHIVED` (кроме whitelist-путей: форк,
// разархивация, view-state-метки `POST /:id/view` и `POST /:id/dismiss-error`
// (durable-метка чтения, не правка содержимого) и `PATCH` на сам ресурс —
// перенос; тело PATCH guard не читает, поэтому «перенос без правок» доверяет
// хендлер `PATCH /:id`). Whitelist методо-зависимый: `POST` на view-state-путь
// разрешён, `PATCH` на том же пути — нет. Чтение архивных — по праву чтения
// (списки «Архив» через `includeArchived`). Одна точка, не размазано по
// хендлерам (инвариант 16).
//
// Порядок отказов: 404 (нет сессии) → 403 (нет доступа) → 409 (архивная + write
// вне whitelist). Именно в этом порядке: 409 раньше 403 сообщал бы постороннему,
// что сессия существует и лежит в архиве (утечка факта существования).
import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import type { Session } from '@itphx/synth-shared';
import type { LocalOwnerResolver } from './local-owner.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Локализуемые сообщения guard'а доступа к сессии (core — литералы, backend — i18n). */
export interface SessionAccessMessages {
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `SESSION_ARCHIVED` — write в архивную сессию вне whitelist. */
  archived?: (c: Context) => string;
}

/**
 * Вид доступа к ресурсу сессии, выводится из HTTP-метода на prefix-guard'е:
 * чтение (`GET`/`HEAD`) или мутация (`POST`/`PATCH`/`PUT`/`DELETE`). Это позволяет
 * развести read/write в ОДНОЙ точке (guard), а не размазывать по хендлерам:
 * участник проекта с ролью просмотра (VIEWER) читает, но не мутирует.
 */
export type SessionAccessKind = 'read' | 'write';

/** `GET`/`HEAD` — чтение; всё остальное (POST/PATCH/PUT/DELETE) — мутация. */
export function accessKindOf(method: string): SessionAccessKind {
  const m = method.toUpperCase();
  return m === 'GET' || m === 'HEAD' ? 'read' : 'write';
}

/** Функция проверки доступа к сессии (владелец/роль/участие в проекте). */
export type SessionAccessPredicate = (
  session: Session,
  c: Context,
  userId: string,
  access: SessionAccessKind,
) => boolean | Promise<boolean>;

export interface SessionAccessPredicateOptions {
  /**
   * Базовое правило (backend — владелец|ADMIN). Не задано — standalone-дефолт:
   * владелец `local` или сессия без владельца — доступ.
   */
  canAccess?: SessionAccessPredicate;
  /**
   * Доп. правило (например, участие в проекте) — если базовое отказало.
   * Получает `access`: для `read` — «проектное чтение» (любая роль участника),
   * для `write` — «проектное редактирование» (OWNER/EDITOR).
   */
  resolveCanAccessExtra?: SessionAccessPredicate;
  /** Standalone-идентификатор локального пользователя (`local`). */
  localUserId?: string;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца локального профиля
   * (UUID `ProfileData.id` до фикса резолвера внешней идентичности) к `local`.
   * Managed не задаёт — id пользователей реальные.
   */
  localOwnerResolver?: LocalOwnerResolver;
}

/**
 * Единое правило доступа к содержимому сессии (владелец → роль → участие в
 * проекте). Standalone (без `canAccess`): сессии с владельцем `local` или без
 * владельца доступны (легаси-данные), иначе — владелец/`resolveCanAccessExtra`.
 */
export function createSessionAccessPredicate(
  opts: SessionAccessPredicateOptions = {},
): SessionAccessPredicate {
  const localUserId = opts.localUserId ?? 'local';
  return async (session, c, userId, access) => {
    if (opts.canAccess) {
      if (await opts.canAccess(session, c, userId, access)) return true;
    } else {
      const owner = session.ownerId ?? session.userId;
      // Standalone-правило: «своя» сессия доступна самому пользователю
      // (`owner === userId` — гибрид: локальный вход даёт `local`, вход на
      // сервер — UUID серверного пользователя), а также сессии с владельцем
      // `local`/без владельца (однопользовательские легаси-данные).
      if (!owner || owner === localUserId || owner === userId) return true;
      // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) — доступен.
      if (opts.localOwnerResolver && (await opts.localOwnerResolver.isLocalOwner(owner))) return true;
    }
    if (opts.resolveCanAccessExtra) return opts.resolveCanAccessExtra(session, c, userId, access);
    return false;
  };
}

export interface SessionAccessGuardOptions {
  /** Имя path-параметра с id сессии (`id` в sessions, `sessionId` в messages/queue). */
  param?: string;
  /** Загрузка сессии по id (обычно `sessionManager.getSessionMeta`). */
  resolveSession: (id: string) => Promise<Session | null>;
  /** Итоговое правило доступа (см. `createSessionAccessPredicate`). */
  isAllowed: SessionAccessPredicate;
  /** userId запроса (core — `local`; backend — id из AuthKit). */
  resolveUserId: (c: Context) => string | Promise<string>;
  messages: SessionAccessMessages;
  /**
   * id, для которых локальная проверка невозможна (remote-ref `remote:<uuid>`) —
   * запрос пропускается: сессия живёт на удалённой стороне, доступ проверяет она.
   */
  skipForId?: (id: string) => boolean;
  /**
   * Пути (полный `c.req.path`), на которых вид доступа принудительно `read`
   * независимо от HTTP-метода.
   *
   * `POST /sessions/:id/view` и `POST /sessions/:id/dismiss-error` пишут
   * durable-метки **просмотра** (`viewedTurnKey` / `dismissedErrorTurnKey`), но
   * право на них даёт **чтение** сессии: человек, открывший чат (в т.ч. VIEWER
   * проекта), может отметить — иначе цвет названия/плашка ошибки снимались бы
   * только у редакторов, а инвариант «любой клиент снимает у всех» требует
   * отметки от читателя.
   *
   * Внимание: архивная проверка ниже идёт по **фактическому** HTTP-методу
   * (`accessKindOf`), поэтому путь с forced-`read` и `POST` в архивной сессии
   * всё равно получит `409`, если не добавлен в `allowArchivedWrite`
   * (`view`/`dismiss-error` — добавлены: это метки просмотра, не правка
   * содержимого; whitelist там методо-зависимый).
   */
  forceReadAccess?: (path: string) => boolean;
  /**
   * PROP-154 (Ф1): путь (полный `c.req.path`) + метод + id сессии, на которых
   * write в архивную сессию **разрешён** (форк — ребёнок активный, не архивный;
   * разархивация — снятие самой метки; `POST` на view-state-метки `view`/
   * `dismiss-error` — durable-метка чтения, а не правка замороженного
   * содержимого; `PATCH` на сам ресурс — перенос).
   *
   * Метод передаётся потому, что whitelist **методо-зависимый**: `POST /:id/view`
   * разрешён, а `PATCH /:id/view` — нет (иначе whitelist открывал бы любой метод
   * на этом пути).
   *
   * `sessionId` передаётся, чтобы вызывающий сравнивал конец пути с id, а не
   * считал сегменты: арифметика сегментов зависит от монтажного префикса
   * (на `/sessions` она пропускала `PATCH /:id/view`).
   *
   * Тело запроса guard не читает, поэтому «архивная → только перенос»
   * досматривает хендлер `PATCH /:id` (единственное исключение из «одной точки»).
   */
  allowArchivedWrite?: (path: string, method: string, sessionId: string) => boolean;
}

/**
 * Prefix-guard доступа к сессии по path-параметру. Регистрируется ДО маршрутов и
 * вешается вместе с `requireAuth` (`app.use('/:id', auth.requireAuth, guard)`) —
 * иначе guard выполнился бы раньше аутентификации и `resolveUserId` не имел бы
 * пользователя. Возвращает 404 (нет сессии), 403 (нет доступа) или 409
 * (архивная, write вне whitelist) единообразно — именно в этом порядке.
 */
export function createSessionAccessGuard(opts: SessionAccessGuardOptions): Middleware {
  const param = opts.param ?? 'id';
  return createMiddleware(async (c, next) => {
    const id = c.req.param(param);
    if (!id || opts.skipForId?.(id)) {
      await next();
      return;
    }
    const session = await opts.resolveSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: opts.messages.sessionNotFound(c) } }, 404);
    }
    const method = c.req.method;
    const userId = await opts.resolveUserId(c);
    const access = opts.forceReadAccess?.(c.req.path) ? 'read' : accessKindOf(method);
    // Доступ — ДО архивной проверки: иначе посторонний по коду 409 отличает
    // «сессия есть и в архиве» от «сессии нет/нет доступа».
    if (!(await opts.isAllowed(session, c, userId, access))) {
      return c.json({ error: { code: 'FORBIDDEN', message: opts.messages.forbidden(c) } }, 403);
    }
    // PROP-154 (Ф1): read-only для архивных. Чтение — всем с правом чтения.
    const archived = !!session.archivedAt;
    if (archived && accessKindOf(method) === 'write' && !(opts.allowArchivedWrite?.(c.req.path, method.toUpperCase(), id))) {
      return c.json(
        { error: { code: 'SESSION_ARCHIVED', message: opts.messages.archived?.(c) ?? 'Сессия в архиве — изменения запрещены' } },
        409,
      );
    }
    await next();
  });
}
