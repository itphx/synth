/**
 * HTTP-контур жизненного цикла сессии — `POST /:id/fork`, `POST /:id/archive`,
 * `POST /:id/unarchive`, `POST /:id/complete`, `POST /:id/pin`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S4). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - пути, коды (`409 ARCHIVE_BLOCKED`, `409 SESSION_NOT_COMPLETABLE`,
 *   `409 PROJECT_ARCHIVED`, `503`), события (`session.fork.created`,
 *   сводка `session.updated` через `publishSessionSummary`, личный канал
 *   `user_settings.updated` для закрепа) и форвард гибрида — дословно прежние;
 * - доступ к сессии решает существующий prefix-guard (`server/session-access-guard.ts`,
 *   инвариант 16) плюс надстройка «право на управление» (`requireSessionManage`:
 *   владелец сессии или сквозной доступ `ADMIN`/`LEAD`);
 * - инварианты ADR-154 держатся теми же средствами: служебные метки
 *   (архив/разархивация/«завершена») не двигают `updated_at`
 *   (`touchUpdatedAt: false`), форк и разархивация в архивном проекте дают
 *   `409 PROJECT_ARCHIVED` (`ensureSessionProjectNotArchived` уехал сюда — его
 *   единственные потребители в этой группе), закреп публикуется в **личный**
 *   канал, а не в `session.updated`.
 *
 * Зависимости переданы явным объектом (`SessionLifecycleRoutesDeps`) — только то,
 * что нужно группе: auth-middleware и сборка цепочки middleware (rate limiter
 * `forkMiddleware` backend'а), гибридный форвард и признак включённого гибрида
 * (`remote:`-проект проверяет удалённая сторона), менеджер сессий, шина событий
 * и реестр агентов (сериализация сводки), тексты ответов группы, шов «право на
 * управление» (`resolveElevated`), preflight архивации, per-user стор закрепа,
 * владелец форка и учёт ссылок на объекты вложений (ADR-115).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { nowISO } from '@itphx/synth-shared';
import type { Part, Session } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ContextOptimizer } from '../../index.js';
import type { ArchiveBlocker } from '../../sessions/archive-preflight.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
// Инвариант 27 / ADR-148: единая публикация сводки сессии (`session.updated` без
// истории) — вместо копий `getSessionMeta → serializeSession → publish` по роутам.
import { publishSessionSummary } from '../../sessions/session-events.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
// Per-user закреп (`POST /:id/pin`): общий публикатор личного канала и wire-форма
// документа настроек — тот же контракт, что у `GET/PUT /user-settings`.
import { docToWire, userSettingsEventPublisher } from './user-settings.js';
import { UserSettingsService } from '../../sessions/user-settings-service.js';
// Инвариант 7: id удалённых сущностей — `remote:` (ответ форка нормализуется).
import { isRemoteRef, toRemote } from '../../remote/aggregate.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Тексты ответов группы жизненного цикла (i18n инстанса, `SessionRouteMessages`). */
export interface SessionLifecycleRouteMessages {
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `ARCHIVE_BLOCKED` — preflight нашёл живые привязки. */
  archiveBlocked: (c: Context, reasons: string[]) => string;
}

/** Зависимости контура жизненного цикла сессии (узкий интерфейс группы роутов). */
export interface SessionLifecycleRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Сборка цепочки middleware в один (`auth → rate limiter → handler`) — из фабрики. */
  chainMiddleware: (middlewares: Middleware[]) => Middleware;
  /** Доп. middleware на `POST /:id/fork` (rate limiter; backend). */
  forkMiddleware: Middleware[];
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /** Реестр агентов для сериализации сводки сессии (`SummarySerializeOpts`). */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionLifecycleRouteMessages;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /**
   * ADR-089: сквозной обзор (ADMIN/LEAD) — надстройка «право на управление»
   * (`requireSessionManage`). Не задан — прав хватает только владельцу.
   */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** PROP-154 (Ф1): preflight архивации сессии — живые привязки. */
  archivePreflight?: (sessionId: string) => Promise<ArchiveBlocker[]>;
  /** PROP-154 (Ф2): per-user стор для `POST /:id/pin` (toggle закрепления). */
  userSettings?: UserSettingsRepository;
  /** Передавать владельца в `forkSession` (core — false; backend — true). */
  forkWithOwner: boolean;
  /** Владелец при создании форка (по умолчанию — `resolveUserId`). */
  resolveOwner: (c: Context) => string | Promise<string>;
  /** EventHub-хук (backend): подписка на канал форка до publish. */
  onSessionForked?: (userId: string, sessionId: string) => void | Promise<void>;
  /** ADR-119: занятость контекста в точечном ответе форка (`context_usage`). */
  contextOptimizer?: ContextOptimizer;
  /**
   * ADR-115: зафиксировать ссылки сообщения на объекты вложений (`blob_refs`).
   * Тот же помощник фабрики сессий (best-effort, сбой учёта не отменяет ответ).
   */
  registerAttachmentRefs: (
    blobRefs: BlobRefRepository | undefined,
    messageId: string,
    parts: Part[],
  ) => Promise<void>;
  /** ADR-115: blob-порт ссылок на объекты (`deps.attachments.blobRefs`) — форк копирует вложения. */
  blobRefs?: BlobRefRepository;
  /** Гибрид включён (`deps.getRemoteClient` передан) — `remote:`-проект проверяет удалённая сторона. */
  hasRemoteGetter: boolean;
  /** Хранилище проектов — проверка «проект сессии в архиве» (PROP-154 Ф4). */
  projectStore?: ProjectStoreLike;
}

/**
 * API жизненного цикла сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionLifecycleRoutes(deps: SessionLifecycleRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages, agentRegistry } = deps;

  /**
   * PROP-154 (Ф4): проект сессии в архиве → `409 PROJECT_ARCHIVED`.
   *
   * Каскад архивации проекта гасит все его сессии, поэтому «активная сессия в
   * архивном проекте» — состояние, которого быть не должно. Оно возникает двумя
   * путями: форк (`POST /:id/fork` создал бы активного ребёнка в замороженном
   * дереве) и разархивация отдельной сессии (подняла бы одну запись из
   * замороженного проекта). Оба пути закрываются на границе — до мутации.
   *
   * Это проверка **состояния**, а не прав: доступ к сессии уже проверил
   * prefix-guard (инвариант 16), поэтому `canEditProject` здесь не запрашивается
   * (иначе владелец сессии без прав редактора проекта получал бы 403 вместо
   * честного 409). `remote:` — проверяет удалённая сторона.
   */
  const ensureSessionProjectNotArchived = async (
    c: Context,
    session: Session,
  ): Promise<Response | null> => {
    if (!session.projectId || !deps.projectStore) return null;
    if (deps.hasRemoteGetter && isRemoteRef(session.projectId)) return null;
    // Проект мог исчезнуть (окружение/миграция) — «нет проекта» не архив:
    // сессия без проекта живёт по общим правилам (ADR-040).
    const project = await deps.projectStore.load(session.projectId).catch(() => null);
    if (!project?.archivedAt) return null;
    return c.json(
      { error: { code: 'PROJECT_ARCHIVED', message: 'Проект в архиве — изменения запрещены' } },
      409,
    );
  };

  app.post('/:id/fork', deps.chainMiddleware([deps.requireAuth, ...deps.forkMiddleware]), async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: форк — копия истории удалённого мира; ответ получает `remote:`.
    const forkedRemote = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.forkSession(localId, body as Record<string, unknown>),
      (result) => toRemote(result as Record<string, unknown>), 201,
    );
    if (forkedRemote) return forkedRemote;
    // PROP-154 (Ф4): в архивном проекте форк запрещён — ребёнок родился бы
    // активным в замороженном дереве (его file/shell/git-тулы писали бы в
    // архивный workspace). Проверка только для локального пути: `remote:`-ветка
    // выше — правила удалённого мира его же и проверяют.
    const forkSource = await sessionManager.getSessionMeta(id);
    if (forkSource) {
      const projectArchived = await ensureSessionProjectNotArchived(c, forkSource);
      if (projectArchived) return projectArchived;
    }
    const forkOptions: { messageId?: string; messageIndex?: number; title?: string; userId?: string; ownerId?: string } = {
      messageId: body.message_id ?? body.messageId,
      messageIndex: body.message_index ?? body.messageIndex,
      title: body.title,
    };
    if (deps.forkWithOwner) {
      const owner = await deps.resolveOwner(c);
      forkOptions.userId = owner;
      forkOptions.ownerId = owner;
    }
    const fork = await sessionManager.forkSession(id, forkOptions);
    // ADR-115: форк копирует сообщения (с вложениями) под новыми id — копия тоже
    // владелец объектов (`blob_refs`), иначе после удаления исходного сообщения
    // GC счёл бы объект сиротой, а форк показывал бы битую картинку.
    if (deps.blobRefs) {
      const blobRefs = deps.blobRefs;
      for (const message of fork.messages) {
        await deps.registerAttachmentRefs(blobRefs, message.id, message.parts);
      }
    }
    // См. POST /: подписка EventHub до publish (иначе session.fork.created теряется).
    await deps.onSessionForked?.(await deps.resolveUserId(c), fork.id);
    eventBus.publish(fork.id, 'session.fork.created', serializeSession(fork, { agentRegistry }));
    // Точечный ответ — сводка без истории.
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(fork, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
      201,
    );
  });

  /**
   * PROP-154 (Ф1–Ф3): право на **управление** сессией (архив, снятие архива,
   * отметка «завершена») — владелец сессии или сквозной доступ (ADMIN/LEAD).
   *
   * Один шов вместо копий проверки в каждом хендлере: копии уже начинали
   * расходиться, а пятый путь снова развёл бы правило (инвариант 16 — правило
   * на границе, но там только «доступ к ресурсу»; управление — его надстройка).
   * Возвращает готовый отказ 403 либо `null` — «можно».
   */
  const requireSessionManage = async (c: Context, session: Session): Promise<Response | null> => {
    const uid = await deps.resolveUserId(c);
    if ((await deps.resolveElevated?.(c)) ?? false) return null;
    if (session.ownerId === uid || session.userId === uid) return null;
    return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  };

  // POST /api/v2/sessions/:id/archive — PROP-154 (Ф1): архив (read-only). Владелец/ADMIN/LEAD.
  // PROP-154 (Ф4): ручной архив — маркер каскада (`archivedByProject`) не ставится:
  // разархивация проекта не должна поднимать сессию, которую погасил человек.
  // `updated_at` при этом не двигается (менеджер: `touchUpdatedAt: false`).
  app.post('/:id/archive', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = await requireSessionManage(c, session);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    if (!body.force) {
      const blockers = await deps.archivePreflight?.(id) ?? [];
      if (blockers.length > 0) {
        return c.json(
          {
            error: {
              code: 'ARCHIVE_BLOCKED',
              message: messages.archiveBlocked(c, blockers.map((b) => b.reason)),
              details: { reasons: blockers.map((b) => b.reason), blockers },
            },
          },
          409,
        );
      }
    }
    await sessionManager.archiveSession(id);
    // Инвариант 27: мутация видна другому клиенту — `session.updated` (сводка).
    // Хелпер сам читает свежие метаданные и публикует сводку (`SUMMARY_SERIALIZE_OPTS`,
    // без истории); DTO ответа — те же метаданные (нет — предварительное чтение).
    const meta = await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry }) ?? session;
    return c.json(serializeSession(meta, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }), 200);
  });

  // POST /api/v2/sessions/:id/unarchive — PROP-154 (Ф1): выход из архива (без preflight).
  // PROP-154 (Ф4): сессия архивного проекта не поднимается (`409 PROJECT_ARCHIVED`) —
  // каскад архивации проекта гасит его сессии целиком, и «одна активная запись в
  // замороженном проекте» — состояние, которого быть не должно. Сначала выход из
  // архива проекта, потом сессия.
  app.post('/:id/unarchive', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = await requireSessionManage(c, session);
    if (denied) return denied;
    const projectArchived = await ensureSessionProjectNotArchived(c, session);
    if (projectArchived) return projectArchived;
    // Идемпотентно: уже активная сессия остаётся активной (ответ — свежий DTO).
    // Мутация — в менеджере (`touchUpdatedAt: false`: служебная метка не двигает
    // сессию в дереве; маркер каскада снимается вместе с `archivedAt`).
    await sessionManager.unarchiveSession(id);
    const meta = await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry }) ?? session;
    return c.json(serializeSession(meta, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }), 200);
  });

  // POST /api/v2/sessions/:id/complete — PROP-154 (Ф3): отметка «сессия завершена».
  // Владелец/ADMIN/LEAD. Тело обязано нести boolean `completed` (нет ключа или
  // не boolean — 400: пустое тело не снимает отметку молча). `completed:true` —
  // только если все ToDo `completed` (пустой список — можно), иначе 409
  // `SESSION_NOT_COMPLETABLE`; снятие (`completed:false`) — всегда. Архивная
  // сессия — read-only (guard: `/:id/complete` не в whitelist → 409).
  app.post('/:id/complete', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const rawBody = await c.req.json().catch(() => undefined);
    const completedRaw = typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
      ? (rawBody as { completed?: unknown }).completed
      : undefined;
    if (typeof completedRaw !== 'boolean') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Поле completed должно быть boolean' } }, 400);
    }
    const completed = completedRaw;
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = await requireSessionManage(c, session);
    if (denied) return denied;
    const uid = await deps.resolveUserId(c);
    // `touchUpdatedAt: false` — отметка «завершена» служебная: она не должна
    // переставлять запись в дереве (сортировка по `updatedAt`), иначе снятие
    // галочки «оживляло» бы давно закрытую сессию наверху списка (PROP-154 Ф4).
    const result = await sessionManager.mutateMeta(id, (meta) => {
      if (completed) {
        const todos = meta.todos ?? [];
        const allDone = todos.length === 0 || todos.every((t) => t.status === 'completed');
        if (!allDone) return 'NOT_ALL_COMPLETED' as const;
        meta.completedAt = nowISO();
        meta.completedBy = uid;
      } else {
        meta.completedAt = undefined;
        meta.completedBy = undefined;
      }
      return 'OK' as const;
    }, { touchUpdatedAt: false, shouldWrite: (ok) => ok !== 'NOT_ALL_COMPLETED' });
    // Сессия исчезла между чтением и мутацией (TOCTOU) — для клиента это 404,
    // а не «не все ToDo выполнены» (409 — только про незакрытые пункты).
    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (result.value === 'NOT_ALL_COMPLETED') {
      return c.json(
        { error: { code: 'SESSION_NOT_COMPLETABLE', message: 'Не все пункты ToDo выполнены' } },
        409,
      );
    }
    const meta = await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry }) ?? session;
    return c.json(serializeSession(meta, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }), 200);
  });

  // POST /api/v2/sessions/:id/pin — PROP-154 (Ф2): закреп сессии у текущего пользователя.
  //
  // Публикация — **личный** канал (`user_settings.updated`), а не `session.updated`:
  // закреп — per-user факт, сама сессия не меняется (и сводка сессии чужим не нужна).
  // Общий публикатор — `userSettingsEventPublisher` (wire snake_case — ту же форму
  // читает UI); хелпер `publishSessionSummary` здесь не применим.
  app.post('/:id/pin', deps.requireAuth, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Невалидное тело pin-запроса' } }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof (body as Record<string, unknown>).pinned !== 'boolean') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Невалидное тело pin-запроса' } }, 400);
    }
    const userId = await deps.resolveUserId(c);
    if (!userId) return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    if (!deps.userSettings) return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Per-user настройки недоступны' } }, 503);
    const service = new UserSettingsService({
      userSettings: deps.userSettings,
      publishUserEvent: userSettingsEventPublisher(eventBus),
    });
    const settings = await service.togglePinnedSession(userId, c.req.param('id'), (body as Record<string, unknown>).pinned as boolean);
    // Ответ — wire-форма (snake_case), как у `GET/PUT /user-settings` и favorite.
    return c.json({ settings: docToWire(settings) }, 200);
  });

  return app;
}
