import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { SessionManager, QueueProcessorManager, ChatOrchestrator, EventBus } from '../../index.js';
import {
  generateStreamId,
  generateId,
  nowISO,
  MessageRole,
  MAX_STEER_INJECTIONS_PER_TURN,
  QUEUE_ERROR_CODES,
  STEERING_ERROR_CODES,
  SUBAGENT_INPUT_BLOCKED_CODE,
  isSubagentChildSession,
} from '@itphx/synth-shared';
import type {
  Message,
  QueueReturnMode,
  QueueStatePayload,
  SecurityAuditAction,
  SecurityAuditEntry,
  Session,
} from '@itphx/synth-shared';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { enqueueSteerMessage, publishQueueState, queueCounts, reorderPendingMessages } from '../../queue/processor.js';
import { continueWork } from '../../sessions/continue-work.js';
import type { ContinueWorkDeps } from '../../sessions/continue-work.js';
// ADR-118 §4: «сообщение взято в работу» — общее правило с DTO сессии
// (`pending_messages[].queue_status`) и `queue.state`.
import { pendingQueueStatuses, queueStreamId } from '../../queue/queue-status.js';
import { serializeEnqueuedMessage } from '../serialize.js';
import { isRemoteRef, toLocalId, remoteErrorToHttp } from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { createSessionAccessGuard, createSessionAccessPredicate } from '../session-access-guard.js';
import type { SessionAccessKind } from '../session-access-guard.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import { warning } from '../../logger.js';
import type { ActiveRunDetachReason } from '../../engine/background/active-runs.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface QueueRoutesAuth {
  requireAuth: Middleware;
}

/** Локализуемые сообщения: backend передаёт t(), core — русские литералы по умолчанию. */
export interface QueueRouteMessages {
  sessionNotFound: (c: Context) => string;
  messageNotFoundIndex: (c: Context) => string;
  /**
   * `POST /:sessionId/return?id=` — сообщения с таким id в очереди нет.
   *
   * Отдельный текст (а не «по индексу»): в id-режиме индекса в запросе нет, и
   * прежний текст вводил человека в заблуждение.
   */
  messageNotFoundId: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** `POST /:sessionId/steer` — активного хода нет (409 NO_ACTIVE_TURN). */
  noActiveTurn: (c: Context) => string;
  /** `POST /:sessionId/steer` — сообщение уже выполняется в текущем ходе (409). */
  messageAlreadyRunning: (c: Context) => string;
  /** `POST /:sessionId/steer` — превышен лимит инъекций (429). */
  steerLimitExceeded: (c: Context, limit: number) => string;
  /** `POST /:sessionId/reorder` — тело не массив уникальных непустых id (400). */
  invalidReorderIds: (c: Context) => string;
  /** `POST /:sessionId/reorder` — очередь изменилась, клиент должен перечитать (409). */
  queueChanged: (c: Context) => string;
  /**
   * `POST /:sessionId/steer` — ввод в дочернюю сессию саб-агента запрещён
   * (403 `SUBAGENT_INPUT_BLOCKED`).
   */
  subagentInputBlocked: (c: Context) => string;
}

export interface QueueRoutesOptions {
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<QueueRouteMessages>;
  /** userId запроса. Core — 'local'; backend — id из AuthKit. */
  resolveUserId?: (c: Context) => string | Promise<string>;
  /** Доступ к содержимому сессии. Core — local-owner; backend — owner|ADMIN. */
  canAccess?: (session: Session, c: Context, userId: string) => boolean | Promise<boolean>;
  /** Доп. правило доступа (например, участие в проекте; `access` — read/write). */
  resolveCanAccessExtra?: (
    session: Session,
    c: Context,
    userId: string,
    access: SessionAccessKind,
  ) => boolean | Promise<boolean>;
  /** Сквозной обзор (ADMIN/LEAD) — доступ ко всем сессиям. */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`)
   * при доступе к сессии. Managed не задаёт (id реальные).
   */
  localOwnerResolver?: LocalOwnerResolver;
  /**
   * ADR-036: обфускация user-сообщения перед постановкой в очередь инъекций
   * (`POST /:sessionId/steer`) — тот же колбэк, что у `POST /sessions/:id/prompt`.
   */
  obfuscate?: (sessionId: string, message: Message) => Promise<Message>;
  /**
   * ADR-111 §detach: авто-перевод блокирующих прогонов сессии в фон перед
   * **вклиниванием** сообщения из очереди (`POST /:sessionId/steer`) — тот же
   * контракт, что у `SessionRoutesDeps.autoDetachOnSteer`.
   *
   * Вклинивание — вмешательство пользователя (как `steer` в prompt-роуте), но
   * в отличие от обычной постановки в очередь (`/queue`, `/return`,
   * `/reorder`) оно применяется на границе шага: блокирующий прогон
   * (`execute_shell` foreground, `task`) держал бы ход до конца команды.
   *
   * Причина — `'message'` (тексты `background.detached.*_message`); гейт
   * `background.enabled` — внутри реализации шва (живой геттер оркестратора).
   * Не задан — перевода нет (фабрика не знает реестр активных прогонов).
   * Ошибка перевода не блокирует вклинивание (уходит в лог).
   */
  autoDetachOnSteer?: (req: {
    sessionId: string;
    enabled?: boolean;
    reason?: ActiveRunDetachReason;
  }) => Promise<unknown>;
  /**
   * Журнал безопасности (`scope:'queue'`): возврат в поле ввода (`return`),
   * очистка очереди (`clear`) и перенос «в разрыв» (`steer`).
   *
   * Не задан (точки сборки без аудита, lightweight-стенды) — аудит
   * **пропускается** (graceful skip), мутация и события выполняются как
   * обычно. Ошибка записи журнала не ломает запрос (best-effort, как в
   * `projects`/`providers`): мутация уже состоялась.
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * Внутренние входы восстановления (`sessions/continue-work.ts`):
   * `POST /:sessionId/resume` — «Продолжить», тот же шов, что «Повторить»
   * (`POST /sessions/:id/recovery/retry`) и «Продолжить» дочерней сессии
   * (`POST /sessions/:id/resume-subagent`).
   *
   * Задаются точкой сборки (там есть оркестратор); не заданы — продолжение
   * ограничено основной сессией (lightweight-стенды, тесты фабрики).
   */
  workResume?: Pick<ContinueWorkDeps, 'startSubagentResume' | 'replayOpenTaskCalls'>;
}

const LOCAL_USER_ID = 'local';

const DEFAULT_MESSAGES: QueueRouteMessages = {
  sessionNotFound: () => 'Сессия не найдена',
  messageNotFoundIndex: () => 'Сообщение не найдено по индексу',
  messageNotFoundId: () => 'Сообщение не найдено',
  forbidden: () => 'Доступ к сессии запрещён',
  noActiveTurn: () => 'Активного хода нет — отправьте сообщение обычной очередью',
  messageAlreadyRunning: () => 'Сообщение уже выполняется',
  steerLimitExceeded: (_c, limit) =>
    `Достигнут лимит вмешательств в ход (макс. ${limit})`,
  invalidReorderIds: () =>
    'Поле ids должно быть массивом уникальных непустых идентификаторов сообщений',
  queueChanged: () =>
    'Очередь изменилась — перечитайте её состояние и повторите перестановку',
  subagentInputBlocked: () =>
    'Ввод пользователя в дочернюю сессию саб-агента запрещён — указания передаёт родительский агент',
};

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/** 502, если гибрид не настроен, иначе undefined — обрабатываем удалённую сессию. */
function remoteUnavailable(c: Context): Response | undefined {
  return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
}

export function createQueueRoutes(
  auth: QueueRoutesAuth,
  sessionManager: SessionManager,
  queueManager: QueueProcessorManager,
  eventBus: EventBus,
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>,
  getRemoteClient?: () => RemoteBackendClient | null,
  opts?: QueueRoutesOptions,
): Hono {
  const app = new Hono();
  const resolveClient = (): RemoteBackendClient | undefined => getRemoteClient?.() ?? undefined;
  /**
   * Единая семантика с `createSessionRoutes`: `remote:<uuid>` пропускается только
   * при настроенном гибриде (геттер передан); в managed такой id даёт
   * предсказуемый 404, а не 502 «из-за отсутствия геттера».
   */
  const hasRemoteGetter = getRemoteClient !== undefined;
  const messages: QueueRouteMessages = { ...DEFAULT_MESSAGES, ...opts?.messages };
  const resolveUserId = opts?.resolveUserId ?? (() => LOCAL_USER_ID);
  const accessPredicate = createSessionAccessPredicate({
    canAccess: opts?.canAccess,
    resolveCanAccessExtra: opts?.resolveCanAccessExtra,
    localUserId: LOCAL_USER_ID,
    localOwnerResolver: opts?.localOwnerResolver,
  });

  /**
   * Запись в журнал безопасности (`scope:'queue'`, best-effort).
   *
   * Скоуп и форма записи — те же, что в `projects`/`providers`:
   * `SecurityAuditEntry` с `source:'runtime'`. В `after` попадают только id
   * элементов очереди, режим и счётчики: **текста сообщений и вложений нет**
   * (журнал — не хранилище пользовательского ввода).
   *
   * Аудит не задан (`opts.securityAudit` нет) — тихий пропуск: мутация и
   * события уже выполнены, отказ журнала не должен ломать ответ (ошибка записи
   * — предупреждение в лог).
   */
  const recordQueueAudit = async (
    c: Context,
    action: SecurityAuditAction,
    after: Record<string, unknown>,
  ): Promise<void> => {
    const sink = opts?.securityAudit;
    if (!sink) return;
    try {
      const entry: SecurityAuditEntry = {
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor: (await resolveUserId(c)) || LOCAL_USER_ID,
        scope: 'queue',
        action,
        source: 'runtime',
        before: null,
        after,
        version: 1,
      };
      await sink.append(entry);
    } catch (err) {
      warning(
        'QUEUE',
        `аудит очереди (${action}) не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // Авторизация очереди — инвариант на префиксе `/:sessionId`: guard до маршрутов
  // + `requireAuth` в цепочке. Remote-ref пропускается (ADR-042).
  // ADR-148 этап 2: guard'у нужны только `ownerId`/`userId`/`projectId` — метаданные
  // без истории (на длинной сессии полный документ стоил десятки мс на каждый запрос).
  const sessionAccessGuard = createSessionAccessGuard({
    param: 'sessionId',
    resolveSession: (id) => sessionManager.getSessionMeta(id),
    resolveUserId,
    isAllowed: async (session, c, userId, access) => {
      if ((await opts?.resolveElevated?.(c)) ?? false) return true;
      return accessPredicate(session, c, userId, access);
    },
    messages: { sessionNotFound: messages.sessionNotFound, forbidden: messages.forbidden },
    skipForId: (id) => hasRemoteGetter && isRemoteRef(id),
  });
  app.use('/:sessionId', auth.requireAuth);
  app.use('/:sessionId', sessionAccessGuard);
  app.use('/:sessionId/*', auth.requireAuth);
  app.use('/:sessionId/*', sessionAccessGuard);

  app.post('/:sessionId/clear', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.queueClear(toLocalId(sessionId));
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    let counts: QueueStatePayload = { pendingCount: 0, steerCount: 0, items: [] };
    /** Сколько элементов очереди снято (payload `queue.cleared` и аудит). */
    let clearedCount = 0;
    // Очередь — метаданные: правка атомарная, история не перезаписывается.
    const cleared = await sessionManager.mutateMeta(sessionId, (meta) => {
      clearedCount = meta.pendingMessages.length;
      meta.pendingMessages = [];
      return queueCounts(meta);
    });
    if (!cleared.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    counts = cleared.value;
    queueManager.stop(sessionId);
    // ADR-118 §4: очередь сброшена — состояние очереди (счётчики, без текста).
    publishQueueState(eventBus, sessionId, counts);
    // Инвариант 27: мутация очереди видна другим клиентам — событие в канал
    // сессии (счётчики `queue.state` говорят «стало меньше», но не **что**
    // произошло: очистка и возврат в поле ввода для клиента — разные действия).
    eventBus.publish(sessionId, 'queue.cleared', { count: clearedCount });
    await recordQueueAudit(c, 'clear', { sessionId, count: clearedCount });
    return c.json({ cleared: true });
  });

  app.post('/:sessionId/return', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const idParam = c.req.query('id');
    const targetId = idParam && idParam.trim() !== '' ? idParam : undefined;
    const indexStr = c.req.query('index');
    const index = indexStr !== undefined ? Number(indexStr) : undefined;
    // Legacy `?index=abc`/отрицательный — ошибка валидации, а не «вся очередь»
    // (и не 500 из remote-клиента): проверяем до hybrid-ветки.
    if (targetId === undefined && index !== undefined && (!Number.isInteger(index) || index < 0)) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: 'index должен быть неотрицательным целым' } },
        400,
      );
    }

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.queueReturn(
          toLocalId(sessionId),
          targetId !== undefined ? { id: targetId } : index,
        );
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // ADR-148: возврату в поле нужны очередь и активный стрим — это метаданные
    // (`getSessionMeta`); сама правка истории идёт `mutateHistory` (свежий
    // документ под локом порта), поэтому история здесь не читается.
    const session = await sessionManager.getSessionMeta(sessionId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    if (targetId !== undefined && !session.pendingMessages.some((m) => m.id === targetId)) {
      // Адресация по `?id=`: сообщения нет — 404 с **отдельным** текстом (в этом
      // режиме индекса в запросе нет, прежний текст «по индексу» вводил в
      // заблуждение).
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFoundId(c) } }, 404);
    }
    if (targetId === undefined && index !== undefined && !isNaN(index) && !session.pendingMessages[index]) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFoundIndex(c) } }, 404);
    }

    // Активный стрим (не отменённый) продолжает обрабатываться — его user-сообщение
    // из истории удалять нельзя. При зависшей сессии (cancelled=true) — можно.
    const activeStreamId = session.currentStream && !session.currentStream.cancelled
      ? session.currentStream.streamId
      : undefined;

    // Сообщение взято в работу (`starting`, его `stream_id` совпадает с живым
    // стримом): его ход уже идёт — вернуть его в поле ввода нельзя, иначе
    // человек получил бы реплику, на которую уже отвечают (тот же смысл, что у
    // 409 в `/steer`).
    if (targetId !== undefined) {
      const targeted = session.pendingMessages.find((m) => m.id === targetId);
      if (targeted && activeStreamId && queueStreamId(targeted) === activeStreamId) {
        return c.json(
          { error: { code: QUEUE_ERROR_CODES.messageRunning, message: messages.messageAlreadyRunning(c) } },
          409,
        );
      }
    }

    let texts: string[] = [];
    /**
     * ADR-118 §3 (аддитивно): возвращённые сообщения — снимки с частями.
     *
     * `texts` несут только текст, а вложения живут в `parts` (ADR-115): без
     * снимка возврат в поле ввода терял картинки/файлы — человек видел текст
     * с маркером `[image: …]`, но без самого вложения. Снимок — та же форма,
     * что у `message.enqueued` (без `ord`: записи в истории ещё нет).
     */
    let returnedMessages: Message[] = [];
    let remainingCount = 0;
    /** Найден ли элемент по `id` внутри мутации (гонка: исчез между чтениями). */
    let idRemoved = false;
    /** ADR-118 §4: id user-сообщений истории, реально удалённых возвратом в поле. */
    const removedMessageIds: string[] = [];
    /** ADR-118 §4: счётчики очереди после извлечения сообщений. */
    let counts: QueueStatePayload = { pendingCount: 0, steerCount: 0, items: [] };
    /**
     * Сколько сообщений реально вернулось в поле ввода.
     *
     * `0` — мутации не было: возвращать нечего (всё взято в работу) либо
     * элемент исчез между чтениями. Такой вызов **ничего не меняет** (ни
     * `blocked`/`currentStream`/`retry`, ни процессор) и событий не публикует.
     */
    let returnedCount = 0;
    /** id возвращённых элементов очереди — payload `queue.returned`. */
    let returnedIds: string[] = [];
    /**
     * Сообщение стало in-flight между чтением и мутацией (его взял процессор):
     * снимать его из очереди нельзя — отвечаем тем же 409, что и в предпроверке.
     */
    let runningConflict = false;

    // Возврат снимает user-копии из истории — это правка **истории**:
    // одна атомарная операция (чтение свежего документа внутри лока порта).
    const returned = await sessionManager.mutateHistory(sessionId, (s) => {
      // Свежие маркеры: между чтением метаданных и этой мутацией ход мог
      // начаться — тогда его реплика уже в работе.
      const liveStreamId = s.currentStream && !s.currentStream.cancelled
        ? s.currentStream.streamId
        : undefined;
      let picked: Message[];
      if (targetId !== undefined) {
        const msg = s.pendingMessages.find((m) => m.id === targetId);
        if (!msg) return;
        if (liveStreamId && queueStreamId(msg) === liveStreamId) {
          runningConflict = true;
          return;
        }
        idRemoved = true;
        picked = [msg];
      } else if (index !== undefined && !isNaN(index)) {
        const msg = s.pendingMessages[index];
        if (!msg) return;
        picked = [msg];
      } else {
        // «Вернуть всё» — только ждущие (`queued`). Сообщение, взятое в работу
        // (`starting`), остаётся в очереди: панель показывает только `queued`, и
        // возврат in-flight раздваивал бы состояние — человек получал в поле
        // ввода реплику, на которую уже отвечают (её ход идёт), а история такой
        // реплики не чистится (активный стрим не трогаем).
        const statuses = pendingQueueStatuses(s);
        picked = s.pendingMessages.filter(
          (m) => (statuses.get(queueStreamId(m)) ?? 'queued') === 'queued',
        );
      }
      if (picked.length === 0) {
        // Возвращать нечего — состояние сессии не меняем (запись не выполнится,
        // см. `shouldWrite` ниже).
        remainingCount = s.pendingMessages.length;
        return;
      }

      const pickedIds = new Set(picked.map((m) => m.id));
      texts = picked.map((m) => m.content);
      returnedMessages = picked.slice();
      returnedIds = picked.map((m) => m.id);
      returnedCount = picked.length;
      const removedStreamIds = picked
        .map((m) => m.metadata?.stream_id as string | undefined)
        .filter((id): id is string => !!id);
      s.pendingMessages = s.pendingMessages.filter((m) => !pickedIds.has(m.id));
      remainingCount = s.pendingMessages.length;

      // Удаляем возвращённые user-сообщения из истории по stream_id, чтобы при
      // повторной отправке из поля ввода не было дубля. Активный стрим не трогаем.
      if (removedStreamIds.length > 0) {
        const removedSet = new Set(removedStreamIds);
        s.messages = s.messages.filter((m) => {
          if (m.role !== MessageRole.USER) return true;
          const sid = m.metadata?.stream_id as string | undefined;
          if (!sid) return true;
          if (sid === liveStreamId) return true;
          if (!removedSet.has(sid)) return true;
          removedMessageIds.push(m.id);
          return false;
        });
      }

      // Разблокируем сессию: снимаем blocked и currentStream (иначе return
      // оставит сессию в «зависшем» состоянии с pending=0, но blocked).
      //
      // **Только когда хода нет**: живой стрим (не отменённый) или живой
      // процессор очереди означают, что работа идёт — «сброс» сессии снял бы
      // маркеры у чужого хода, и сессия выглядела бы свободной при идущем ответе.
      if (remainingCount === 0 && !liveStreamId && !queueManager.isRunning(sessionId)) {
        s.status.blocked = undefined;
        s.status.blockedAt = undefined;
        s.status.blockedOwner = undefined;
        s.currentStream = undefined;
        // Очередь сброшена — состояние ретрая (повтор) тоже неактуально.
        s.retry = undefined;
      }
      counts = queueCounts(s);
    }, {
      // Возвращать нечего / элемент исчез — мутация не пишется: безобидный
      // вызов не должен оживлять сессию в списках и перезаписывать документ.
      shouldWrite: () => returnedCount > 0,
    });

    if (!returned.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // Сообщение взял процессор между предпроверкой и мутацией — тот же 409.
    if (runningConflict) {
      return c.json(
        { error: { code: QUEUE_ERROR_CODES.messageRunning, message: messages.messageAlreadyRunning(c) } },
        409,
      );
    }

    // Элемент исчез между чтением и записью (параллельный `/return`/`/steer`) —
    // честный 404, а не «успех с пустым texts».
    if (targetId !== undefined && !idRemoved) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFoundId(c) } }, 404);
    }

    // Возвращать нечего (в очереди остались только сообщения в работе, либо
    // очередь пуста): **ничего не снимаем** и процессор не останавливаем.
    // Раньше этот случай снимал `blocked`/`currentStream`/`retry` и звал
    // `queueManager.stop` даже при живом ходе — сессия «сбрасывалась».
    if (returnedCount === 0) {
      return c.json({ texts: [], messages: [] });
    }

    // Остановка процессора — только при пустой очереди **и** отсутствии живого
    // хода (`activeStreamId` — не отменённый стрим; `isRunning` — цикл процессора).
    if (remainingCount === 0 && !activeStreamId && !queueManager.isRunning(sessionId)) {
      queueManager.stop(sessionId);
    }

    // ADR-118 §4: сообщения извлечены из очереди — состояние очереди.
    publishQueueState(eventBus, sessionId, counts);
    // ADR-118 §4/§7: возвращённые user-сообщения удалены из истории — другие
    // клиенты убирают их из ленты по `id`.
    for (const messageId of removedMessageIds) {
      eventBus.publish(sessionId, 'message.deleted', { message_id: messageId });
    }
    // Инвариант 27: мутация очереди видна другим клиентам — событие в канал
    // сессии с **точными** id (счётчики `queue.state` не говорят, что именно
    // вернулось). Текста в payload нет: он уже ушёл вызывающему в ответе.
    // Устаревший `?index=` (один элемент) отдаётся режимом `id`: тип `mode` не
    // расширяем — индекс в запросе остаётся heritage-путём.
    const mode: QueueReturnMode = targetId === undefined && (index === undefined || isNaN(index))
      ? 'all'
      : 'id';
    eventBus.publish(sessionId, 'queue.returned', {
      count: returnedCount,
      ids: returnedIds,
      mode,
    });
    // Журнал (`scope:'queue'`): без текста сообщений и вложений.
    await recordQueueAudit(c, 'return', {
      sessionId,
      mode,
      ids: returnedIds,
      count: returnedCount,
    });

    return c.json({
      texts,
      // Аддитивно: снимки возвращённых сообщений (части-вложения, метаданные) —
      // по ним клиент восстанавливает чипы вложений в композере. Значения
      // секретов вычищены (ADR-036): возврат в поле ввода их не раскрывает —
      // при повторной отправке придёт свежий снимок с нужным правом.
      ...(returnedMessages.length > 0
        ? { messages: returnedMessages.map((m) => serializeEnqueuedMessage(m)) }
        : {}),
    });
  });

  // POST /:sessionId/reorder — переупорядочить обычную очередь (DnD в UI).
  // Тело `{ ids: string[] }` — желаемый порядок; состав должен точно совпадать
  // с текущей очередью, иначе 409 QUEUE_CHANGED (клиент перечитывает очередь).
  // `steerInbox` не трогается (ADR-104: у инъекций своя очередь).
  app.post('/:sessionId/reorder', auth.requireAuth, async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => null) as { ids?: unknown } | null;
    const rawIds = body?.ids;
    if (
      !Array.isArray(rawIds)
      || rawIds.some((id) => typeof id !== 'string' || id.trim() === '')
      || new Set(rawIds as string[]).size !== rawIds.length
    ) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.invalidReorderIds(c) } },
        400,
      );
    }

    const result = await reorderPendingMessages(
      sessionManager,
      eventBus,
      sessionId,
      rawIds as string[],
    );
    if (!result.ok) {
      if (result.reason === 'not_found') {
        return c.json(
          { error: { code: 'SESSION_NOT_FOUND', message: messages.sessionNotFound(c) } },
          404,
        );
      }
      return c.json(
        { error: { code: 'QUEUE_CHANGED', message: messages.queueChanged(c) } },
        409,
      );
    }
    return c.json({ status: 'ok', order: result.order });
  });

  // POST /:sessionId/steer — отправить сообщение из очереди «в разрыв»
  // текущего хода (ADR-104 × ADR-111/ADR-113, как delivery `steer` в inbox).
  // Тело: `{ id?: string; index?: number }` (приоритет `id`, `index` — для
  // совместимости; по умолчанию 0). Сообщение снимается из `pendingMessages`,
  // его user-копия удаляется из истории (по `stream_id`, активный стрим не
  // трогаем — как в `/return`) и уходит в очередь инъекций.
  app.post('/:sessionId/steer', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => null) as { id?: unknown; index?: unknown } | null;
    const rawId = body?.id;
    const targetId = typeof rawId === 'string' && rawId.trim() !== '' ? rawId : undefined;
    const rawIndex = body?.index;
    const index = rawIndex === undefined
      ? 0
      : typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0
        ? rawIndex
        : Number.NaN;

    if (rawId !== undefined && targetId === undefined) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: 'id должен быть непустой строкой' } },
        400,
      );
    }
    if (targetId === undefined && Number.isNaN(index)) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: 'index должен быть неотрицательным целым' } },
        400,
      );
    }

    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.queueSteer(
          toLocalId(sessionId),
          targetId !== undefined ? { id: targetId } : { index },
        );
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // ADR-148: вклиниванию нужны очередь, тип сессии и активный стрим —
    // метаданные (`getSessionMeta`), история не читается.
    const session = await sessionManager.getSessionMeta(sessionId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Решение владельца: пользовательский ввод в дочернюю сессию саб-агента
    // **запрещён** (UI + ядро). Вклинивание сообщения из очереди — такой же
    // пользовательский ввод, поэтому дочерняя сессия отказывает. Проверка —
    // **до** снятия сообщения из очереди и постановки в очередь инъекций.
    if (isSubagentChildSession(session)) {
      return c.json({
        error: {
          code: SUBAGENT_INPUT_BLOCKED_CODE,
          message: messages.subagentInputBlocked(c),
        },
      }, 403);
    }
    const message = targetId !== undefined
      ? session.pendingMessages.find((m) => m.id === targetId)
      : session.pendingMessages[index];
    if (!message) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.messageNotFoundIndex(c) } }, 404);
    }

    // UI показывает кнопку только при активном ходе; без него сообщению некуда
    // вклиниваться — обычная очередь (`/sessions/:id/prompt`).
    const turnActive = Boolean(session.status?.blocked) || queueManager.isRunning(sessionId);
    if (!turnActive) {
      return c.json({ error: { code: 'NO_ACTIVE_TURN', message: messages.noActiveTurn(c) } }, 409);
    }

    // Активный стрим (не отменённый): его user-сообщение из истории не трогаем
    // (как в `/return`), а само сообщение нельзя отправить «в разрыв» —
    // оно уже выполняется (иначе инъекция вклинится в собственный ход).
    const activeStreamId = session.currentStream && !session.currentStream.cancelled
      ? session.currentStream.streamId
      : undefined;
    const messageStreamId = message.metadata?.stream_id as string | undefined;
    if (activeStreamId && messageStreamId === activeStreamId) {
      return c.json({
        error: { code: 'CONFLICT', message: messages.messageAlreadyRunning(c) },
      }, 409);
    }

    // ADR-111 §detach × ADR-104: вклинивание — **вмешательство** пользователя,
    // поэтому блокирующие прогоны (foreground `execute_shell`/`task`) уходят в
    // фон: иначе сообщение ждало бы конца команды, хотя применяется на границе
    // шага (как `steer` в prompt-роуте). Обычная постановка в очередь
    // (`/queue`, `/return`, `/reorder`) прогоны НЕ переводит.
    // Причина — `'message'`; гейт `background.enabled` — внутри шва (живой
    // геттер оркестратора). Ошибка перевода не блокирует вклинивание.
    if (opts?.autoDetachOnSteer) {
      try {
        await opts.autoDetachOnSteer({ sessionId, reason: 'message' });
      } catch (err) {
        warning(
          'QUEUE',
          `авто-detach при вклинивании не удался (${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // ADR-118 §4: отправитель (`userId` запроса) — адресат адресного события
    // `message.accepted`.
    const senderUserId = (await resolveUserId(c)) || '';

    // Сначала ставим в очередь инъекций — при отказе (лимит) очередь и история
    // остаются нетронутыми (сообщение не теряется). Перенос из обычной очереди
    // **атомарный** (`fromPending`): снятие из `pendingMessages` и снятие
    // user-копии из истории выполняются под тем же локом, что и постановка, —
    // поэтому к моменту публикации `message.enqueued` сообщения уже нет ни в
    // очереди, ни в истории (иначе клиент считал бы реплику «вернувшейся в
    // очередь» и удалял её из ленты).
    const steered = await enqueueSteerMessage(
      sessionManager,
      eventBus,
      sessionId,
      message,
      MAX_STEER_INJECTIONS_PER_TURN,
      opts?.obfuscate,
      {
        // ADR-118 §3/§4: подтверждение приёма — адресное `message.accepted`.
        messageId: message.id,
        ...(senderUserId ? { recipient: senderUserId } : {}),
        fromPending: { ...(activeStreamId ? { activeStreamId } : {}) },
      },
    );
    if (!steered.accepted) {
      // Сообщения нет в очереди (уже отправлено «в разрыв» или исчезло) —
      // честный 404, а не «успех».
      if (steered.reason === 'not_found') {
        return c.json({
          error: { code: 'NOT_FOUND', message: messages.messageNotFoundIndex(c) },
        }, 404);
      }
      return c.json({
        error: {
          code: STEERING_ERROR_CODES.limitExceeded,
          message: messages.steerLimitExceeded(c, MAX_STEER_INJECTIONS_PER_TURN),
        },
      }, 429);
    }

    // `pending_count` в семействе queue-роутов — длина `pendingMessages`
    // (как у `/clear`/`/resume`), а не размер steer-очереди.
    const updated = await sessionManager.getSessionMeta(sessionId);
    // ADR-118 §4: состояние очереди (счётчики, без текста и автора) уже
    // опубликовано `enqueueSteerMessage` — после атомарного переноса.
    // Инвариант 27: сама мутация очереди — событие в канал сессии с точным id
    // (текста нет: снимок уже ушёл адресным `message.enqueued`).
    eventBus.publish(sessionId, 'queue.steered', { id: message.id });
    await recordQueueAudit(c, 'steer', {
      sessionId,
      id: message.id,
      mode: targetId !== undefined ? 'id' : 'index',
    });
    return c.json({ steered: true, pending_count: updated?.pendingMessages.length ?? 0 }, 202);
  });

  app.post('/:sessionId/resume', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.queueResume(toLocalId(sessionId));
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148: продолжению нужны только очередь и статус останова — метаданные
    // (`getSessionMeta`), история не читается.
    const session = await sessionManager.getSessionMeta(sessionId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // «Продолжить» — **тот же шов**, что «Повторить» в баннере ошибки
    // (`sessions/continue-work.ts`): снять остановку → in-flight ход → упавший
    // ход → очередь; для дочерней сессии — возобновление прогона ребёнка.
    // Правила живут в шве, здесь только транспорт.
    //
    // Лок снимается только у **основной** сессии: «Продолжить» — путь
    // «расшевелить застрявшую сессию», проверки занятости там нет. У дочерней
    // лок держит сама `startSubagentResume` (захват → `currentStream` → снятие);
    // снятие чужого лока перед ней открыло бы второму нажатию дорогу к
    // параллельному прогону того же ребёнка (409 LOCKED вместо дубля).
    //
    // `stream_id` первого pending-сообщения берётся существующий (не
    // генерируется новый): иначе Phase 1 нового процессора повторно запушит
    // сообщение в историю.
    if (!isSubagentChildSession(session)) {
      const first = session.pendingMessages[0];
      if (first && !first.metadata?.stream_id) {
        await sessionManager.mutateMeta(sessionId, (meta) => {
          const p = meta.pendingMessages[0];
          if (!p) return;
          if (!p.metadata) p.metadata = {};
          if (!p.metadata.stream_id) p.metadata.stream_id = generateStreamId();
        });
      }
      await sessionManager.forceReleaseLock(sessionId);
    }

    const outcome = await continueWork(
      {
        sessionManager,
        queueManager,
        eventBus,
        processMessage: processMessage as never,
        ...opts?.workResume,
      },
      sessionId,
      { intent: 'continue' },
    );

    // ADR-118 §4: состояние очереди — счётчики и состав (`items`), без текста и
    // автора. Прежний `message.queued` удалён без dual-emit: сообщение не
    // принято заново (его приём уже подтверждён), а о материализации сообщает
    // `message.delivered` из процессора очереди.
    const fresh = await sessionManager.getSessionMeta(sessionId);
    if (fresh) publishQueueState(eventBus, sessionId, queueCounts(fresh));

    return c.json({
      resumed: outcome.status !== 'nothing_to_resume',
      status: outcome.status,
      pending_count: fresh?.pendingMessages.length ?? 0,
      // Дочерняя сессия: клиенту нужен id ребёнка и поток возобновлённого прогона.
      ...(outcome.status === 'child_started'
        ? { child_session_id: outcome.childSessionId, stream_id: outcome.streamId }
        : {}),
    });
  });

  // POST /:sessionId/retry-now — немедленный повтор при backoff (без ожидания паузы)
  app.post('/:sessionId/retry-now', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.queueRetryNow(toLocalId(sessionId));
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const retried = queueManager.retryNow(sessionId);
    if (!retried) {
      return c.json({ error: { code: 'CONFLICT', message: 'Процессор не находится в состоянии повтора' } }, 409);
    }
    return c.json({ retried: true });
  });

  // POST /:sessionId/cancel-retry — отменить повторные попытки (снять pending, разблокировать)
  app.post('/:sessionId/cancel-retry', auth.requireAuth, async (c) => {
    const remoteClient = resolveClient();
    const sessionId = c.req.param('sessionId');
    if (isRemoteRef(sessionId)) {
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = await remoteClient.queueCancelRetry(toLocalId(sessionId));
        return c.json(result);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const cancelled = await queueManager.cancelRetry(sessionId);
    if (!cancelled) {
      return c.json({ error: { code: 'CONFLICT', message: 'Процессор не найден' } }, 409);
    }
    return c.json({ cancelled: true });
  });

  return app;
}
