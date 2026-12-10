import type { AuthorityPrincipal, Message, PromptMode, QueueItemState, QueueStatePayload, Session, SessionMeta } from '@itphx/synth-shared';
import { nowISO, generateStreamId, generateId, MessageRole, MAX_STEER_INJECTIONS_PER_TURN, STEER_METADATA_KEY, STEER_INTERRUPT_METADATA_KEY, STEERING_ERROR_CODES } from '@itphx/synth-shared';
import type { SessionManager } from '../sessions/manager.js';
import { t as sm, i18n as i18nMeta } from '../engine/system-messages.js';
import type { EventBus } from '../events/bus.js';
import type { ContextOptimizer } from '../engine/context/optimizer.js';
import { isLlmErrorRecoverable, clampMaxAttempts, LLM_MAX_ATTEMPTS, retryDelayMs } from '../engine/llm-error.js';
// ADR-118 §5 (addendum «живость хода»): heartbeat молчащего хода.
import { startTurnHeartbeat, TURN_HEARTBEAT_INTERVAL_MS } from '../engine/turn-heartbeat.js';
import type { AnalyticsRecorder } from '../analytics/recorder.js';
import { sessionAxes } from '../analytics/recorder.js';
// ADR-118 §4: снимок сообщения для события `message.enqueued` — та же
// сериализация, что у списка сообщений, но без `ord` (записи в истории ещё
// нет) и без реальных значений секретов (ADR-036).
import { serializeEnqueuedMessage, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../server/serialize.js';
import { appendStopRecord, hasStopRecord } from '../engine/stop-record.js';
import { warning } from '../logger.js';
// ADR-118 §4: состояние элемента очереди — общий хелпер (тот же, что в DTO
// сессии): правило «какой элемент в работе» не дублируется.
import { pendingQueueStatuses, queueStreamId } from './queue-status.js';

const MAX_PENDING = 5;

/**
 * ADR-118 §4: `queue.state` — состояние очереди сессии: **только счётчики**
 * (`pendingCount`, `steerCount`) и **состояния элементов** (`items`: id +
 * `queued`/`starting`), без текста и без автора (устранение утечки
 * `message.queued`).
 *
 * Публикуется в канал сессии при каждом изменении очереди: приём сообщения,
 * извлечение из очереди, отмена/сброс.
 */
export function publishQueueState(
  eventBus: EventBus,
  sessionId: string,
  state: QueueStatePayload,
): void {
  eventBus.publish(sessionId, 'queue.state', {
    pendingCount: Math.max(0, state.pendingCount),
    steerCount: Math.max(0, state.steerCount),
    // Состав очереди — обязателен (см. `QueueStatePayload.items`): по нему
    // клиент применяет панель без запроса к DTO.
    items: state.items,
  });
}

/**
 * Источник счётчиков очереди: полная сессия либо снимок метаданных
 * (`SessionMeta` из `mutateMeta` — очередь и `currentStream` в нём есть,
 * истории нет).
 */
export type QueueCountsSource = Pick<
  Session,
  'pendingMessages' | 'steerInbox' | 'currentStream'
>;

/**
 * Счётчики очереди сессии: обычная очередь + очередь вмешательств.
 *
 * `items` — элементы очереди с состоянием: обрабатываемое сообщение —
 * `starting` (его `streamId` совпадает с `currentStream.streamId`), остальные —
 * `queued`.
 *
 * Идентификаторов у элемента **два** (`QueueItemState`): `id` — идентификатор
 * элемента очереди (`Message.id`, тот же, что в `pending_messages[].id` и
 * `queuereturned.ids`), по нему клиент находит строку панели; `streamId` —
 * идентификатор потока (`metadata.stream_id`), по нему элемент связывается с
 * живым ходом. Раньше `id` был `stream_id`, и у служебных сообщений (отчёт
 * фонового саб-агента: `id` свой, `stream_id` из `generateStreamId()`) статус
 * не находил строку панели — сообщение висело «В очереди» весь ход.
 *
 * Состояния считает общий хелпер `pendingQueueStatuses` (тот же, что отдаёт
 * `pending_messages[].queue_status` в DTO сессии) — правило одно на сервер и
 * клиент, иначе UI снова начнёт угадывать «сообщение текущего хода» по позиции.
 */
export function queueCounts(session: QueueCountsSource | null | undefined): QueueStatePayload {
  const pending = session?.pendingMessages ?? [];
  const statuses = pendingQueueStatuses(session);
  const items: QueueItemState[] = pending.map((m) => {
    const streamId = queueStreamId(m);
    return { id: m.id, streamId, status: statuses.get(streamId) ?? 'queued' };
  });
  // Живой стрим без сообщения в очереди (например, после перезагрузки) —
  // элемент всё равно в очереди, но уже «в работе». Id сообщения здесь
  // неизвестен: отдаём stream_id в обоих полях — клиент увидит `starting`.
  const startingId = session?.currentStream?.streamId;
  if (startingId && !items.some((item) => item.streamId === startingId)) {
    items.unshift({ id: startingId, streamId: startingId, status: 'starting', synthetic: true });
  }
  return {
    pendingCount: pending.length,
    steerCount: session?.steerInbox?.length ?? 0,
    items,
  };
}

/**
 * ADR-118 §3/§4: подтверждение приёма сообщения — **адресное** событие
 * `message.accepted` (`messageId`, `mode`, `position`).
 *
 * Адресат — отправитель (`userId`): событие доставляется только подписчику с
 * совпадающим `recipient`. Отправитель известен на границе HTTP — он
 * приходит в опциях (`recipient`); не задан — событие уходит в канал сессии
 * (broadcast, единственный пользователь standalone).
 *
 * Публикуется только для пользовательского ввода: системные сообщения
 * (например, запрос суммаризации) вводом пользователя не являются.
 */
function publishMessageAccepted(
  eventBus: EventBus,
  sessionId: string,
  params: {
    messageId: string;
    mode: PromptMode;
    position: number | null;
    role: MessageRole;
    recipient?: string;
  },
): void {
  if (params.role !== MessageRole.USER) return;
  eventBus.publish(
    sessionId,
    'message.accepted',
    {
      messageId: params.messageId,
      mode: params.mode,
      position: params.position,
    },
    params.recipient ? { recipient: params.recipient } : {},
  );
}

interface RetryDelays {
  [streamId: string]: number;
}

/**
 * ADR-118 §4: событие «сообщение поставлено в очередь» — `message.enqueued`.
 *
 * **Всегда адресное**: получатель — отправитель (`options.recipient`), иначе
 * владелец сессии (`ownerId ?? userId`; в standalone это `local`). Снимок
 * содержит текст сообщения, поэтому в общий канал сессии он попадать не
 * должен: владельца определить не удалось — событие **не публикуется**
 * (fail-closed), сообщение всё равно появится по `message.delivered` при
 * материализации.
 *
 * В отличие от `message.accepted` событие несёт **снимок сообщения**: реплика,
 * отправленная посреди идущего хода, должна появиться в ленте сразу, не
 * дожидаясь материализации в истории (`message.delivered`). Снимок уже
 * обфусцирован (ADR-036) — реальных секретов в нём нет.
 *
 * Публикуется ровно один раз на сообщение: при отказе постановки (очередь
 * полна) события нет — сообщение не принято.
 */
function publishMessageEnqueued(
  eventBus: EventBus,
  sessionId: string,
  params: {
    messageId: string;
    delivery: 'queue' | 'steer';
    position: number | null;
    message: Message;
    recipient: string;
  },
): void {
  // Только пользовательский ввод: служебные сообщения (например, запрос
  // суммаризации) в ленте не рисуются.
  if (params.message.role !== MessageRole.USER) return;
  // Fail-closed: без адресата событие не публикуется — снимок с текстом в
  // общем канале сессии утекать не должен.
  if (!params.recipient) return;
  eventBus.publish(
    sessionId,
    'message.enqueued',
    {
      messageId: params.messageId,
      delivery: params.delivery,
      position: params.position,
      message: serializeEnqueuedMessage(params.message),
    },
    { recipient: params.recipient },
  );
}

/**
 * Владелец сессии — адресат `message.enqueued`, если отправитель не задан
 * (например, уведомление о завершении фоновой работы: отправителя-пользователя
 * у него нет).
 *
 * Тот же резолв, что в роутах сессий (`ownerId ?? userId`); пусто — владельца
 * нет, событие не публикуется (fail-closed, см. `publishMessageEnqueued`).
 */
function sessionOwnerId(session: Session | null | undefined): string {
  if (!session) return '';
  return session.ownerId ?? session.userId ?? '';
}

export type ProcessMessageFn = (
  session: Session,
  message: Message,
  signal: AbortSignal,
  publishChunk: (event: string, data: Record<string, unknown>) => void,
  /** Номер попытки (1-based) — для решения о терминальности сбоя (ADR-070 §2.6). */
  attempt?: number,
) => Promise<{ error?: string; errorType?: string; canRetry?: boolean; retryAfterMs?: number }>;

/**
 * Итог атомарного захвата сообщения процессором ({@link claimPending}).
 *
 * `claimed: false` — ход **не** начинается: очередь осознанно остановлена
 * (`queue_stopped`), элемента больше нет в очереди (`not_found`: его вернули в
 * поле ввода/очистили очередь между выбором и захватом) либо сессии уже нет
 * (`session_missing`).
 */
export type ClaimPendingOutcome =
  | {
    claimed: true;
    /** Состояние очереди после захвата — для `queue.state` (элемент `starting`). */
    counts: QueueStatePayload;
    /** Снимок метаданных после мутации (аналитика/оси). */
    session: SessionMeta;
  }
  | { claimed: false; reason: 'queue_stopped' | 'not_found' | 'session_missing' | 'budget_exhausted' };

/**
 * **Атомарный** захват сообщения процессором — одна мутация метаданных.
 *
 * Зачем отдельная функция (репорт владельца, D2): `_run` читал сессию, брал
 * `pendingMessages[0]` и только **потом** ставил `blocked`/`currentStream`.
 * В этот зазор попадал `POST /queue/:sessionId/return` (или `/clear`): он
 * успевал снять сообщение из очереди и удалить его user-копию из истории, а
 * ход всё равно стартовал — «призрачный ход» (ответ на реплику, которой в
 * сессии уже нет). Теперь наличие элемента проверяется **под тем же локом
 * порта**, что и запись маркеров: одна операция — либо элемент ещё в очереди и
 * ход захвачен, либо захвата нет и цикл завершается без `stream.start`.
 *
 * Сообщение **остаётся** в `pendingMessages` на весь ход (ADR-118 §4: строка
 * очереди живёт до завершения хода — на этом держатся `pendingCount` и
 * `pending_messages[].queue_status = 'starting'`); захват — это маркеры хода, а
 * не снятие из очереди.
 *
 * Исключение — восстановленное in-flight сообщение (`metadata.resumed: true`):
 * recovery снял его из очереди **сам** (ход пережил рестарт), поэтому такой
 * элемент законно отсутствует в `pendingMessages` и его отсутствие не означает
 * «вернули в поле ввода».
 *
 * Маркеры `blocked`/`blockedAt`/`blockedOwner`/`currentStream` ставятся в той же
 * мутации, что и проверка; `retry` снимается (первая попытка — сессия «busy», а
 * не «retry»). `status.queueStopped` — **отказ**: осознанную остановку снимает
 * только человек (`/queue/:sessionId/resume`) или новый пользовательский ввод.
 */
export async function claimPending(
  sessionManager: SessionManager,
  sessionId: string,
  message: Message,
  /**
   * Id потока хода, уже вычисленный вызывающим (`message.metadata.stream_id`
   * либо сгенерированный). Передаётся явно: маркеры `currentStream` и события
   * хода обязаны говорить об **одном** потоке.
   */
  streamId: string,
  /**
   * Пакет «индивидуальные параметры провайдера»: эффективное число попыток
   * ретрая хода пишется в метаданные сессии **на старте хода** (аддитивное
   * durable-поле `retryPolicy.maxAttempts`) — переживает reload и попадает в
   * `max_retries` stop-reason/события `stream.retry`. Не задано — не пишется
   * (прежнее поведение; значение доберётся из записи провайдера/глобального
   * дефолта в рантайме).
   */
  opts?: {
    retryPolicy?: { maxAttempts: number };
    /**
     * ADR-157: hard-лимит бюджета на **захвате** — второй шов принуждения.
     *
     * Пути, которые кладут сообщение в очередь мимо `enqueueUserMessage`
     * (`requeueMessages` после «Стопа», восстановление in-flight хода, прямая
     * дозапись в `pendingMessages`), обязаны упереться в тот же лимит: иначе
     * hard-бюджет обходится возвратом сообщения в очередь. Проверка идёт **до**
     * мутации маркеров — при отказе ход не стартует и ничего не пишется.
     */
    admission?: (sessionId: string, message: Message) => Promise<Error | null>;
  },
): Promise<ClaimPendingOutcome> {
  // ADR-157: hard-бюджет проверяется до захвата (вне лока порта — проверка
  // асинхронная, а мутация должна остаться одной операцией).
  if (opts?.admission) {
    const rejection = await opts.admission(sessionId, message);
    if (rejection) return { claimed: false, reason: 'budget_exhausted' };
  }
  type Outcome =
    | { claimed: false; reason: 'queue_stopped' | 'not_found' }
    | { claimed: true; counts: QueueStatePayload };

  const result = await sessionManager.mutateMeta<Outcome>(sessionId, (meta) => {
    // Очередь осознанно остановлена («Стоп»/терминальная ошибка/осиротевшая
    // очередь — `queue.stalled`) —
    // автозапуска нет: ход продолжит человек (`POST /queue/:id/resume`).
    if (meta.status.queueStopped === true) return { claimed: false, reason: 'queue_stopped' };

    // Элемент должен быть ещё в очереди: его мог снять `/return` (вернуть в
    // поле ввода), `/clear` (очистка) или `/steer` (перенос «в разрыв»).
    const inQueue = message.id
      ? meta.pendingMessages.some((m) => m.id === message.id)
      : false;
    if (!inQueue && message.metadata?.resumed !== true) {
      return { claimed: false, reason: 'not_found' };
    }

    meta.status.blocked = sessionId;
    meta.status.blockedAt = nowISO();
    // Владелец маркеров — этот процесс: после рестарта recovery по нему
    // отличает живой ход от маркера убитого процесса.
    meta.status.blockedOwner = sessionManager.instanceId;
    meta.currentStream = {
      streamId,
      message: message.content,
      agentRole: message.agentRole,
      startedAt: nowISO(),
      cancelled: false,
      owner: sessionManager.instanceId,
    };
    // Сообщение взято в работу — состояние ретрая (его не было: это первая
    // попытка) снимается: сессия теперь «busy», а не «retry».
    meta.retry = undefined;
    // Пакет «индивидуальные параметры провайдера»: предел попыток хода пишется
    // в метаданные на старте хода (durable: переживает reload, попадает в
    // `max_retries` stop-reason и в `stream.retry`). Аддитивное поле — у
    // сессий, созданных до пакета, его нет (рантайм добирает из записи
    // провайдера/глобального дефолта).
    if (opts?.retryPolicy) meta.retryPolicy = { maxAttempts: opts.retryPolicy.maxAttempts };
    return { claimed: true, counts: queueCounts(meta) };
  }, { shouldWrite: (outcome) => outcome.claimed });

  if (!result.found) return { claimed: false, reason: 'session_missing' };
  if (!result.value.claimed) return result.value;
  return { claimed: true, counts: result.value.counts, session: result.session };
}

/**
 * QueueProcessor — фоновый обработчик очереди сообщений для одной сессии.
 * Портирован из synth-legacy core/chat/queue_processor.py
 */
export class QueueProcessor {
  private _running = false;
  private _cancelled = false;
  /** Запрос «Стоп» от абонента (abort-роут/`requestStop`): останавливаем цикл. */
  private _stopRequested = false;
  /**
   * `queue.stalled` уже опубликован терминальной веткой (ошибка хода).
   *
   * Финальная проверка после цикла публикует тот же сигнал для осиротевшей
   * очереди; без флага после ошибки уходили бы **два** одинаковых события
   * (UI дважды мигал бы панелью «Обработка остановлена»).
   */
  private _queueStalledPublished = false;
  private _retryDelays: RetryDelays = {};
  private _ringBuffer: Map<string, Record<string, unknown>[]> = new Map();
  private _activeController: AbortController | null = null;
  private _backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private _backoffResolver: (() => void) | null = null;
  /**
   * Источник эффективного числа попыток ретрая для хода (пакет «индивидуальные
   * параметры провайдера»): запись провайдера сессии (`retry.maxAttempts`) →
   * глобальный `llm.maxRetries` → `LLM_MAX_ATTEMPTS`. Кламп 0..10 — в
   * `_turnMaxAttempts`; 0 — без ретраев (терминальный отказ с первого сбоя).
   */
  private _resolveMaxAttempts?: (providerName: string | undefined) => Promise<number | undefined>;
  private _globalMaxRetries?: number;

  constructor(
    private sessionId: string,
    private sessionManager: SessionManager,
    private eventBus: EventBus,
    private processMessage: ProcessMessageFn,
    private contextOptimizer?: ContextOptimizer,
    /** ADR-102: сборщик аналитики — точка персиста пользовательского сообщения. */
    private analytics?: AnalyticsRecorder,
    /**
     * Восстановленное после рестарта in-flight сообщение: обрабатывается первым,
     * хотя его нет в `pendingMessages`. Сбрасывается после успеха/терминальной
     * ошибки/«Стопа»; при recoverable-ретрае сохраняется.
     */
    private _resumeMessage?: Message,
    /**
     * Пакет «индивидуальные параметры провайдера»: резолвер числа попыток хода
     * по имени провайдера сессии (запись каталога `retry.maxAttempts`).
     * Не задан — глобальный дефолт (`_globalMaxRetries` → `LLM_MAX_ATTEMPTS`).
     */
    resolveMaxAttempts?: (providerName: string | undefined) => Promise<number | undefined>,
    /** Глобальный дефолт ретраев (`llm.maxRetries` из конфига инстанса). */
    globalMaxRetries?: number,
    /**
     * ADR-157: второй шов принуждения бюджета — на **захвате** сообщения.
     * Покрывает пути, которые кладут сообщение в очередь мимо
     * `enqueueUserMessage` (возврат остатка steer-очереди, восстановление
     * in-flight хода после рестарта, прямая дозапись в `pendingMessages`).
     */
    private _admission?: (sessionId: string, message: Message) => Promise<Error | null>,
  ) {
    this._resolveMaxAttempts = resolveMaxAttempts;
    this._globalMaxRetries = globalMaxRetries;
  }

  get isRunning(): boolean {
    return this._running;
  }

  async start(): Promise<void> {
    if (this._running) return;

    this._running = true;
    this._cancelled = false;
    this._stopRequested = false;
    // Новый прогон — новый цикл: признак «queue.stalled уже опубликован»
    // относится к текущему прогону (иначе повторный старт того же экземпляра
    // молчал бы об осиротевшей очереди).
    this._queueStalledPublished = false;

    try {
      await this._run();
    } finally {
      this._running = false;
    }
  }

  stop(): void {
    this._cancelled = true;
  }

  /**
   * Прерывание backoff-паузы: «Повторить сейчас» (немедленный повтор) и
   * «Отменить» (остановка ретраев) используют общий механизм пробуждения.
   * Если процессор не спит в backoff — no-op.
   */
  retryNow(): void {
    this.wakeBackoff();
  }

  /**
   * «Стоп» (abort-роут, `/stop`): останавливаем процессор целиком — цикл
   * прерывается на ближайшей границе, backoff будится, активный LLM-вызов
   * абортится. Снятие blocked/currentStream/флага выполняет `_run`
   * (`_handleStopRequest`) — так гарантируется, что состояние сессии снимается
   * под локом и только один раз. **Очередь сохраняется** («Стоп» останавливает
   * только активный ход) — её продолжит `/queue/:sessionId/resume` или новая
   * постановка сообщения.
   *
   * Запрос не теряется: если «Стоп» пришёл в окне между границей цикла и
   * стартом LLM-вызова (Phase 1 пишет сессию — окно реальное), `_run`
   * перепроверяет `_shouldStop` перед вызовом и LLM-вызов не запускает вовсе.
   */
  requestStop(): void {
    this._stopRequested = true;
    this.wakeBackoff();
    this._activeController?.abort();
  }

  /**
   * Нужно ли остановиться: in-memory запрос (`requestStop`) или персистентный
   * флаг `status.cancelRequested` в сессии (переживает рестарт процесса,
   * работает для событий из другого инстанса/шлюза).
   */
  private _shouldStop(session: Session | null | undefined): boolean {
    return this._stopRequested || session?.status?.cancelRequested === true;
  }

  /**
   * Сводка сессии в канал после снятия хода (`currentStream` очищен).
   *
   * Зачем: `activity` и `status.last_turn` клиент узнаёт только из списка
   * сессий (`GET /sessions`) и точечных перечитываний. Пока после снятия
   * `currentStream` ни одного `session.updated` не публиковалось, в клиенте
   * оставался `activity: busy` — точка «идёт работа» в левом дереве висела до
   * следующего перечитывания списка (репорт владельца), а свежий
   * `status.last_turn` (по нему красится имя сессии) приходил с задержкой.
   *
   * Публикуется **сводка** (`SUMMARY_SERIALIZE_OPTS` = `includeMessages: false`,
   * инвариант 27/ADR-148): история в событие не едет. `getSessionMeta` отдаёт
   * сессию с пустой историей — опции обязательны.
   *
   * Best-effort: сбой чтения/публикации не должен ломать завершение хода —
   * сводка лишь уточняет состояние, которое уже записано в сессии.
   */
  private async _publishSessionSummary(): Promise<void> {
    try {
      const meta = await this.sessionManager.getSessionMeta(this.sessionId);
      if (!meta) return;
      this.eventBus.publish(
        this.sessionId,
        'session.updated',
        serializeSession(meta, SUMMARY_SERIALIZE_OPTS),
      );
    } catch {
      /* сводка — уточнение, ход уже завершён */
    }
  }

  /**
   * Обработка остановки: под локом снимаем `blocked`/`cancelRequested` и
   * `currentStream` — а **очередь сохраняется целиком** («Стоп» останавливает
   * только активный ход; решение владельца 2026-11-01). Ни обычные сообщения,
   * ни уведомления о завершении фоновых прогонов (ADR-111/ADR-113), ни
   * возвращённые из `steerInbox` реплики не теряются: они ждут в панели
   * очереди.
   *
   * Автозапуска обработки нет: цикл прерывается (`_cancelled`), возобновление —
   * только `POST /queue/:sessionId/resume` (или новая постановка сообщения,
   * которая поднимает процессор и подхватывает сохранённую очередь).
   *
   * Если стрим ещё «висит» (graceful-отмена оркестратора его не сняла, напр.
   * backoff/очередь) — публикуем `stream.cancelled` ровно один раз.
   */
  private async _handleStopRequest(): Promise<void> {
    this._cancelled = true;
    // Восстановленное in-flight сообщение снимается вместе с ходом: после
    // «Стопа» продолжения не будет.
    this._resumeMessage = undefined;

    // Снятие маркеров — атомарная правка метаданных: история не перезаписывается
    // (параллельная дозапись сообщений не теряется).
    const stopped = await this.sessionManager.mutateMeta(this.sessionId, (s) => {
      const id = s.currentStream?.streamId;
      // Очередь НЕ чистится: «Стоп» останавливает только активный ход.
      s.status.blocked = undefined;
      s.status.blockedAt = undefined;
      s.status.blockedOwner = undefined;
      s.status.cancelRequested = undefined;
      s.status.cancelRequestedAt = undefined;
      s.currentStream = undefined;
      // Персистентное состояние ретрая снимается вместе с текущим стримом:
      // после «Стопа» повторной попытки не будет.
      s.retry = undefined;
      // Осознанная остановка при непустой очереди: после рестарта такую сессию
      // не автозапускаем (пользователь возобновляет сам).
      if (s.pendingMessages.length > 0) {
        s.status.queueStopped = true;
        s.status.queueStoppedAt = nowISO();
      }
      return { id, counts: queueCounts(s) };
    });
    // Сессии нет — снимать нечего (best-effort: процессор просто останавливается).
    if (!stopped.found) return;
    const { id: streamId, counts } = stopped.value;

    // ADR-118 §4: состояние очереди (счётчики — по фактической очереди).
    publishQueueState(this.eventBus, this.sessionId, counts);

    // Очередь осталась — явный сигнал UI: «Обработка остановлена» + «Продолжить».
    if (counts.pendingCount > 0) {
      this.eventBus.publish(this.sessionId, 'queue.stalled', {
        pending_count: counts.pendingCount,
      });
    }

    // Дублирующей публикации нет: если отмену уже отработал оркестратор
    // (graceful → `stream.cancelled` + успешная ветка сняла currentStream),
    // здесь streamId === undefined.
    if (streamId) {
      this.eventBus.publish(this.sessionId, 'stream.cancelled', {
        stream_id: streamId,
        content: '',
        status: 'cancelled',
      });
    }

    // Ход снят — сообщаем клиенту сводку: иначе `activity: busy` липнет (точка
    // в дереве не гаснет), а имя сессии не перекрашивается по `last_turn`.
    await this._publishSessionSummary();

    this.wakeBackoff();
  }

  /**
   * Остановка ретраев: прерываем backoff и активный LLM-вызов, удаляем текущее
   * сообщение из очереди, разблокируем сессию и публикуем финальный stream.error
   * (can_retry: false) — UI завершает стрим и показывает стандартное уведомление.
   */
  async cancelRetry(): Promise<void> {
    this._cancelled = true;

    // Порядок важен (фикс гонки): сначала снимаем pending/blocked/currentStream
    // одной атомарной правкой метаданных, и только ПОТОМ будим backoff и
    // абортим активный вызов. Иначе _run(), проснувшись, доходил до финальной
    // проверки pending раньше, чем мутация удаляла сообщение, и публиковал
    // ложный queue.stalled.
    const cancelled = await this.sessionManager.mutateMeta(this.sessionId, (s) => {
      const sid = s.currentStream?.streamId;
      const active = this._resumeMessage ?? s.pendingMessages[0];
      if (active) this._removeProcessed(s, active);
      s.status.blocked = undefined;
      s.status.blockedAt = undefined;
      s.status.blockedOwner = undefined;
      s.currentStream = undefined;
      // Ретраи отменены — состояние ретрая снимается (иначе DTO сессии
      // продолжал бы показывать «повтор» при отменённых ретраях).
      s.retry = undefined;
      return { streamId: sid, counts: queueCounts(s) };
    });
    const streamId = cancelled.found ? cancelled.value.streamId : undefined;
    if (cancelled.found) {
      // ADR-118 §4: очередь изменилась (отмена ретрая) — состояние очереди.
      publishQueueState(this.eventBus, this.sessionId, cancelled.value.counts);
      // `currentStream` снят: без сводки клиент остался бы с `activity: busy`.
      await this._publishSessionSummary();
    }

    this._resumeMessage = undefined;
    this.wakeBackoff();
    this._activeController?.abort();

    if (streamId) {
      this.eventBus.publish(this.sessionId, 'stream.error', {
        stream_id: streamId,
        error: sm('session.retry_cancelled'),
        error_type: 'retry_cancelled',
        can_retry: false,
        retry_count: this._retryDelays[streamId] || 0,
      });
      delete this._retryDelays[streamId];
    }
  }

  private wakeBackoff(): void {
    if (this._backoffTimer) {
      clearTimeout(this._backoffTimer);
      this._backoffTimer = null;
    }
    if (this._backoffResolver) {
      const resolve = this._backoffResolver;
      this._backoffResolver = null;
      resolve();
    }
  }

  private _sleepBackoff(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this._backoffResolver = resolve;
      this._backoffTimer = setTimeout(() => {
        this._backoffTimer = null;
        this._backoffResolver = null;
        resolve();
      }, ms);
    });
  }

  /**
   * Удалить обработанное сообщение из `pendingMessages` по id/`stream_id`.
   *
   * Нельзя удалять «первый элемент»: resume-сообщение после рестарта в очереди
   * отсутствует, и `splice(0, 1)` снял бы **следующее** (ещё не обработанное).
   */
  private _removeProcessed(session: Pick<Session, 'pendingMessages'>, message: Message): void {
    const streamId = message.metadata?.stream_id as string | undefined;
    const idx = session.pendingMessages.findIndex(
      (m) => (message.id ? m.id === message.id : false)
        || (streamId ? m.metadata?.stream_id === streamId : false),
    );
    if (idx >= 0) session.pendingMessages.splice(idx, 1);
  }

  private async _run(): Promise<void> {
    while (!this._cancelled) {
      let session: Session | null;

      try {
        session = await this.sessionManager.getSession(this.sessionId);
      } catch {
        break;
      }

      if (!session) break;

      // «Стоп» на любой границе цикла (в т.ч. после processMessage/_sleepBackoff —
      // все ветки возвращаются сюда): персистентный флаг сессии либо in-memory
      // запрос. Останавливаемся общей веткой — очередь не продолжаем (сама
      // очередь при этом сохраняется — см. `_handleStopRequest`).
      if (this._shouldStop(session)) {
        await this._handleStopRequest();
        break;
      }

      if (!this._resumeMessage && session.pendingMessages.length === 0) break;

      // Шаг 2б: после падения/рестарта (или doom-loop прежнего хода) в истории
      // могли остаться черновики частичного стрима (`metadata.streaming`) и
      // assistant(tool_calls) без парного tool. Ремонт — **перед каждым**
      // сообщением очереди, а не один раз на процессор: процессор переживает
      // несколько ходов, и битая цепочка предыдущего хода иначе роняла бы
      // первый же LLM-вызов следующего. Функция идемпотентна и пишет только
      // при изменениях. Сбой recovery не должен ломать очередь.
      try {
        await this.sessionManager.recoverStreamingMessages(this.sessionId);
      } catch {
        // best-effort
      }

      // Проверка: ожидается ли суммаризация перед следующим сообщением?
      if (this.contextOptimizer && session.summarizationPending) {
        try {
          // Режим сжатия считается по снимку (settings стабильны в ходе).
          const mode = this.contextOptimizer.effectiveMode(session) ?? 'summarization';
          // Инъекция служебного сообщения — правка очереди (метаданные).
          const injected = await this.sessionManager.mutateMeta(this.sessionId, (meta) => {
            // Вставить системное сообщение в начало очереди вместо блокирующего вызова
            const sysMsg: Message = {
              id: generateId(),
              role: MessageRole.SYSTEM,
              seq: 0,
              origin: 'local',
              parts: [{ id: generateId(), type: 'text', data: '' }],
              content: '',
              createdAt: nowISO(),
              disabled: false,
              pinned: false,
              hidden: false,
              metadata: {
                type: 'summarization_request',
                reason: 'auto',
                mode,
                stream_id: generateStreamId(),
              },
            };
            meta.pendingMessages = [sysMsg, ...meta.pendingMessages];
            meta.summarizationPending = false;
          });
          if (!injected.found) break;

          // Продолжить цикл — системное сообщение обработается следующим
          continue;
        } catch (err) {
          this.eventBus.publish(this.sessionId, 'stream.error', {
            stream_id: '',
            error: String(err),
            error_type: 'context.summarization_failed',
            can_retry: false,
          });

          // Откат флага — правка метаданных (история не трогается).
          await this.sessionManager.mutateMeta(this.sessionId, (meta) => {
            meta.summarizationPending = false;
          });
        }
      }

      const message = this._resumeMessage ?? session.pendingMessages[0]!;
      const streamId = message.metadata?.stream_id as string || generateStreamId();

      // Пакет «индивидуальные параметры провайдера»: эффективное число попыток
      // хода — запись провайдера сессии (`retry.maxAttempts`) → глобальный
      // `llm.maxRetries` → `LLM_MAX_ATTEMPTS` (0 — без ретраев). Дорогое чтение
      // каталога — только когда durable-поле `retryPolicy` ещё не записано
      // (первый ход после рестарта/правки записи); после захвата хода значение
      // лежит в метаданных сессии и переживает reload. Кламп 0..10 — страховка
      // от правки мимо API (границы отсекает `parseRetryInput` на записи).
      const turnMaxAttempts = await this._resolveTurnMaxAttempts(session);

      // Проверяем, не повторная ли это попытка
      const isRetry = streamId in this._retryDelays;

      if (!isRetry) {
        // Phase 1 — атомарный захват сообщения (блокировка + маркеры хода) и
        // материализация в историю (первый запуск).
        const isSystemMessage = message.role === MessageRole.SYSTEM;
        // Дедупликация — по снимку сессии, полученному в начале итерации:
        // если сообщение с тем же `stream_id` уже в истории (resume зависшей
        // сессии), повторно не пишем.
        const alreadyInHistory = !isSystemMessage && session.messages.some(
          (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
        );

        // Захват — **одна** мутация метаданных (проверка «элемент ещё в очереди»
        // и запись маркеров под тем же локом порта): между выбором сообщения
        // выше и записью маркеров был зазор, в который попадал `/return` —
        // сообщение уходило из очереди и из истории, а ход всё равно стартовал
        // («призрачный ход», D2).
        const claim = await claimPending(
          this.sessionManager, this.sessionId, message, streamId,
          {
            retryPolicy: { maxAttempts: turnMaxAttempts },
            ...(this._admission ? { admission: this._admission } : {}),
          },
        );
        if (!claim.claimed) {
          // Ход НЕ стартует: элемент вернули в поле ввода/очистили очередь
          // (claimPending не нашёл его в `pendingMessages`), очередь осознанно
          // остановлена (`queueStopped`) или сессии уже нет. Выходим без
          // `stream.start` и без материализации в историю; оставшуюся очередь
          // разберёт финальная проверка цикла.
          warning(
            'QUEUE',
            `захват сообщения ${message.id} не состоялся (${claim.reason}) — ход не стартует (${this.sessionId})`,
          );
          // ADR-157: hard-лимит бюджета — сообщение остаётся в очереди (оно не
          // отвергнуто, а отложено до сброса периода), процессор завершает цикл,
          // чтобы не крутиться вхолостую. Клиент видит панель «Обработка
          // остановлена» и подсказку бюджета.
          if (claim.reason === 'budget_exhausted') {
            this.eventBus.publish(this.sessionId, 'queue.stalled', {
              pending_count: session.pendingMessages.length,
            });
            this._queueStalledPublished = true;
          }
          break;
        }

        // Материализация в историю — точечная дозапись (`ord` выдаёт порт).
        if (!isSystemMessage && !alreadyInHistory) {
          // Сессия могла исчезнуть между снимком и записью: доставлять некуда,
          // поэтому здесь мягкий `null` (`appendMessage` на менеджере бросает).
          const delivered = await this.sessionManager
            .appendMessage(this.sessionId, message)
            .catch(() => null);
          if (!delivered) break;
          // `ord` — монотонный счётчик сессии: отдаём его дальше по циклу.
          if (!Number.isFinite(message.ord)) message.ord = delivered.ord;
          // ADR-118 §4: сообщение материализовано в истории — `message.delivered`
          // (канал сессии): `messageId`, `ord` (монотонный порядок записи), роль,
          // автор и принципал. Прежний `message.added` с усечённым содержимым
          // удалён без dual-emit.
          this.eventBus.publish(this.sessionId, 'message.delivered', {
            messageId: delivered.id,
            ord: Number.isFinite(delivered.ord) ? (delivered.ord as number) : 0,
            role: delivered.role,
            ...(delivered.author ? { author: delivered.author } : {}),
            ...(delivered.principal ? { principal: delivered.principal } : {}),
            // ADR-118 §4 (аддитивно): ход сообщения — если он уже известен.
            // Для реплики, с которой ход только начинается, `turnId` выдаёт
            // оркестратор позже (клиент берёт его из `turn.started`).
            ...(delivered.turnId ? { turnId: delivered.turnId } : {}),
          });
          // ADR-102: точка персиста пользовательского сообщения (ось `user`).
          void this.analytics?.recordActivity('messages_user', sessionAxes(claim.session));
        }

        this.eventBus.publish(this.sessionId, 'stream.start', {
          stream_id: streamId,
          // ADR-118 §4 (аддитивно): сообщение очереди, взятое в работу —
          // `Message.id`. Клиент держит строку панели по этому id и снимает её
          // адресом, **не полагаясь** на совпадение с `stream_id`: у реплики,
          // принятой по HTTP, они совпадают (клиент присылает
          // `streamId: messageId`), а у служебных сообщений
          // (`background_run_result` — отчёт фонового саб-агента, `requeue`
          // steer-остатка) `stream_id` выдаёт `enqueueUserMessage`/
          // `requeueMessages` через `generateStreamId()`, и строка висела
          // «В очереди» весь ход до сверки состава.
          messageId: message.id,
          agent_role: isSystemMessage
            ? (message.metadata?.type === 'debug_system_message' ? 'debug' : 'summary')
            : message.agentRole,
          provider: message.provider,
          model: message.model,
          ...(isSystemMessage && message.metadata?.type
            ? { metadata: { type: message.metadata.type } }
            : {}),
        });

        // ADR-118 §4: элемент очереди взят в работу — состояние очереди уходит
        // с новым `starting` (иначе клиент до следующего `queue.state` видел бы
        // элемент как `queued`, хотя ход уже идёт).
        publishQueueState(this.eventBus, this.sessionId, claim.counts);
      } else {
        // Повторная попытка: обновляем startedAt у currentStream (метаданные).
        const retried = await this.sessionManager.mutateMeta(this.sessionId, (s) => {
          if (s.currentStream) {
            s.currentStream.startedAt = nowISO();
          }
          // Новая попытка взяла сообщение в работу — состояние ретрая снимается
          // (пока идёт попытка, сессия «busy»; при следующей ошибке состояние
          // ретрая запишется заново).
          s.retry = undefined;
        });
        if (!retried.found) break;
      }

      // Свежий снимок для хода: Phase 1 менял только метаданные, а `processMessage`
      // получает историю (в ней уже есть материализованное сообщение и правки
      // recovery, сделанные в начале итерации).
      const fresh = await this.sessionManager.getSession(this.sessionId);
      if (!fresh) break;
      session = fresh;

      /**
       * Heartbeat хода объявлен **до** `try`: гасится он в `finally`, а
       * объявление внутри `try` блочной областью до `finally` не дотягивается.
       * `undefined` — ход до старта heartbeat не дошёл (ранний `break`).
       */
      let turnHeartbeat: { stop(): void } | undefined;

      try {
        // Phase 2 — вызов LLM через processMessage
        const abortController = new AbortController();

        /**
         * ADR-118 §5 (addendum «живость хода»): heartbeat хода.
         *
         * Пока идёт ход, бывают **легальные** паузы без единого события
         * (молчащий вызов модели, foreground-инструмент до 10 минут —
         * `TIMEOUT_FG_MAX_SEC`). UI считает ход живым только по событиям хода и
         * на 120-й секунде тишины гасит точку (`STALE_TURN_SILENCE_MS`), —
         * поэтому сервер сам раз в `TURN_HEARTBEAT_INTERVAL_MS` подтверждает
         * «ход жив», **только если канал молчит** (`EventBus.lastPublishAt`): на
         * здоровом ходе сигнал не публикуется. Гасится в `finally` блока
         * (успех, ошибка, отмена) — после хода публикаций нет.
         */
        turnHeartbeat = startTurnHeartbeat({
          publish: () => {
            this.eventBus.publish(this.sessionId, 'turnheartbeat', {
              stream_id: streamId,
              session_id: this.sessionId,
            });
          },
          isQuiet: () => {
            const last = this.eventBus.lastPublishAt(this.sessionId);
            return last === undefined || Date.now() - last >= TURN_HEARTBEAT_INTERVAL_MS;
          },
        });

        // «Стоп» мог прийти в окне между границей цикла (проверка выше) и
        // стартом LLM-вызова: Phase 1 пишет сессию (файл) и публикует
        // `message.added`/`stream.start` — окно реальное и достаточное, чтобы
        // попасть под нагрузкой. Раньше запрос «Стоп» здесь ТЕРЯЛСЯ: флаг
        // `_stopRequested` выставлялся, но `abort()` уходил в пустоту
        // (`_activeController` ещё не создан), и LLM-вызов уходил до конца,
        // хотя пользователь уже нажал «Стоп». Теперь запрос не теряем:
        // контроллер абортим, сам вызов НЕ запускаем — остановку разберёт цикл
        // на своей границе (`_handleStopRequest`: чистит очередь/blocked/
        // currentStream/флаг и публикует `stream.cancelled` ровно один раз).
        if (this._shouldStop(session)) {
          abortController.abort();
          continue;
        }

        this._activeController = abortController;

        // Микро-окно между проверкой выше и вызовом: если «Стоп» успел прийти
        // в этот момент — сигнал, который получит processMessage, уже aborted
        // (поздний подписчик не увидит событие 'abort' — потребитель обязан
        // проверять `signal.aborted`).
        if (this._shouldStop(session)) {
          abortController.abort();
        }

        const result = await this.processMessage(
          session!,
          message,
          abortController.signal,
          (event, data) => {
            this.eventBus.publish(this.sessionId, event as never, data);
            if (event === 'stream.chunk') {
              this._appendToRingBuffer(streamId, data);
            }
          },
          // ADR-070 §2.6: текущая попытка (1-based). _retryDelays хранит число
          // уже совершённых неудачных попыток.
          (this._retryDelays[streamId] ?? 0) + 1,
        );
        this._activeController = null;

        // Обработка результата
        if (result.error) {
          const retryCount = (this._retryDelays[streamId] || 0) + 1;
          this._retryDelays[streamId] = retryCount;

          const isRecoverable = result.canRetry !== undefined
            ? result.canRetry
            : this._isRecoverable(result.error, result.errorType);

          // Решение владельца: ход, принятый вопреки превышению контекстного
          // окна (`allowOverContext` → `metadata.context_override`), НЕ
          // повторяется автоматически — первый же сбой терминален. Повтор без
          // решения человека бессмыслен: причина (объём промпта) не изменилась,
          // а расход/шум растут. В durable-записи причины (`errors.ts`) ставится
          // `retry_suppressed: true`, по нему UI не показывает «Повторить».
          const contextOverride = message.metadata?.context_override === true;
          // Эффективный предел попыток хода (пакет «индивидуальные параметры
          // провайдера»): запись провайдера сессии (`retry.maxAttempts`) →
          // глобальный `llm.maxRetries` → `LLM_MAX_ATTEMPTS`. `turnMaxAttempts`
          // уже инкрементирован выше, поэтому сравнение нестрогое: иначе
          // основная сессия делала бы 4 попытки (attempts=4 в durable
          // stop-reason) при 3 у саб-агента (`attempt >= maxRetries`).
          const retriesExhausted = contextOverride
            ? retryCount >= 1
            : retryCount >= turnMaxAttempts;

          if (!isRecoverable || retriesExhausted) {
            // Unrecoverable или исчерпаны попытки — удалить из очереди
            // ADR-118 §4 (аддитивно): адресация ошибки — `message_id` реплики и
            // `turn_id` хода. `turnId` снимаем ДО очистки `currentStream`.
            // Снятие маркеров/очереди — метаданные; `last_error` — точечно на
            // user-сообщение (история не перезаписывается).
            //
            // Решение владельца: после терминальной ошибки очередь **встаёт**
            // (как «Стоп»: очередь сохраняется, автозапуска нет, продолжает
            // человек). Раньше цикл делал `continue` и следующий элемент
            // стартовал сам — сообщение материализовалось в историю и всплывало
            // в ленте без решения человека. Флаг ставится в **той же** мутации,
            // что снимает упавшее сообщение: иначе падение процесса между
            // операциями оставило бы очередь без маркера и после рестарта она
            // автозапустилась бы.
            const failed = await this.sessionManager.mutateMeta(this.sessionId, (s) => {
              const turnId = s.currentStream?.turnId;
              this._removeProcessed(s, message);
              s.status.blocked = undefined;
              s.status.blockedAt = undefined;
              s.status.blockedOwner = undefined;
              s.currentStream = undefined;
              // Терминальная ошибка — повторов не будет: состояние ретрая снимается.
              s.retry = undefined;
              const stalled = s.pendingMessages.length > 0;
              if (stalled) {
                s.status.queueStopped = true;
                s.status.queueStoppedAt = nowISO();
              }
              return { turnId, counts: queueCounts(s), stalled };
            });
            const failedTurnId = failed.found ? failed.value.turnId : undefined;
            if (failed.found) {
              // ADR-118 §4: сообщение извлечено из очереди — состояние очереди.
              publishQueueState(this.eventBus, this.sessionId, failed.value.counts);
            }
            // Косметика: id ищем по снимку; нет сообщения — пропускаем.
            const errorMessageId = session.messages.find(
              (m) => m.metadata?.stream_id === streamId && m.role === MessageRole.USER,
            )?.id;
            if (errorMessageId) {
              await this.sessionManager.mutateMessage(this.sessionId, errorMessageId, (target) => {
                target.metadata = { ...(target.metadata ?? {}), last_error: result.error };
              });
            }

            // ADR-150/ADR-155: **страховка** durable-следа терминальной остановки.
            //
            // Штатно запись пишет оркестратор (`errors.ts`, `isTerminal`), но
            // счётчики попыток у двух слоёв разные (процессор считает попытки
            // хода, оркестратор — полученный `attempt`): рассинхрон оставлял ход
            // без следа — ни `execution_stopped` в истории, ни assistant-ошибки
            // (её терминальная ошибка основной сессии по решению владельца не
            // создаёт) → после перезагрузки «обработка была, ничего нет»
            // (репорт: `mx6acwg8-5p4-y0qbntx7`). Дедуп по `streamId` делает
            // запись идемпотентной: есть запись от оркестратора — второй не будет.
            try {
              const already = await hasStopRecord(this.sessionManager, this.sessionId, streamId);
              if (!already) {
                await appendStopRecord({
                  sessionManager: this.sessionManager,
                  eventBus: this.eventBus,
                  sessionId: this.sessionId,
                  input: {
                    reason: 'provider_error',
                    errorType: result.errorType || 'unknown',
                    retryable: false,
                    attempts: retryCount,
                    // Эффективный предел (пакет «индивидуальные параметры
                    // провайдера»): durable `max_retries` совпадает с тем, что
                    // реально решало исчерпание (`turnMaxAttempts`), а не с
                    // голой константой — иначе после reload след остановки
                    // врал бы про 3 при записи провайдера на 5.
                    maxRetries: turnMaxAttempts,
                    error: result.error,
                    ...(failedTurnId ? { turnId: failedTurnId } : {}),
                    streamId,
                  },
                  dedupeKey: streamId,
                });
              }
            } catch (err) {
              warning(
                'QUEUE',
                `Не удалось записать причину остановки: ${err instanceof Error ? err.message : String(err)}`,
              );
            }

            this.eventBus.publish(this.sessionId, 'stream.error', {
              stream_id: streamId,
              error: result.error,
              error_type: result.errorType || 'unknown',
              retry_count: retryCount,
              can_retry: false,
              message_id: message.id,
              ...(failedTurnId ? { turn_id: failedTurnId } : {}),
            });

            // Сводка — **после** терминального события: `activity: idle` закрывает
            // локальный ход (`closeTurnIfServerIdle`), и обработчик `stream.error`
            // уже должен был получить свой кадр — иначе ошибка провайдера
            // отрисовалась бы как «остановлено».
            if (failed.found) await this._publishSessionSummary();

            // Очередь осталась — явный сигнал UI: «Обработка остановлена» +
            // «Продолжить» (тот же контракт, что у «Стопа» и осиротевшей
            // очереди). Возобновление — `POST /queue/:id/resume` либо новая
            // постановка сообщения (`addPendingMessage` снимает `queueStopped`).
            if (failed.found && failed.value.stalled) {
              this._queueStalledPublished = true;
              this.eventBus.publish(this.sessionId, 'queue.stalled', {
                pending_count: failed.value.counts.pendingCount,
              });
            }

            this._resumeMessage = undefined;
            delete this._retryDelays[streamId];
            // Автозапуска нет: выходим из цикла, а не берём следующий элемент.
            break;
          } else {
            // Recoverable — повторить через backoff. Перед паузой публикуем
            // stream.retry, чтобы UI показал «Повторная попытка N/MAX через X сек»
            // вместо вечной крутилки (раньше ретраи были полностью скрыты).
            // Пауза — из единой политики (`retryDelayMs`): `Retry-After` провайдера
            // приоритетнее лестницы, `rate_limit` — нарастающая эскалация (429
            // не лечится жёсткими паузами), остальное — базовая лестница + jitter.
            const delay = this._calcBackoff(retryCount, result.errorType, result.retryAfterMs);
            // Момент следующей попытки — **один** на durable-состояние и на кадр
            // события: UI считает остаток от дедлайна (`retry_at`), поэтому
            // расхождение между записью и кадром дало бы разный отсчёт до и
            // после reload. Считаем здесь, а не в двух местах.
            const retryAt = new Date(Date.now() + delay).toISOString();
            // Персистентное состояние ретрая: после reload/restart клиент видит
            // «повтор», а не «пусто» (значение переживает перезагрузку; метаданные).
            await this.sessionManager.mutateMeta(this.sessionId, (s) => {
              s.retry = {
                streamId,
                attempt: retryCount,
                // Эффективный предел хода (запись провайдера → глобальный
                // `llm.maxRetries` → `LLM_MAX_ATTEMPTS`) — durable-плашка
                // «повтор N/M» показывает M из политики, а не константу 3.
                maxRetries: turnMaxAttempts,
                retryAt,
                ...(result.error ? { error: result.error } : {}),
                // ADR-041 × durable: причина переживает перезагрузку — плашка,
                // восстановленная из `activity.retry`, тоже знает тип ошибки.
                ...(result.errorType ? { errorType: result.errorType } : {}),
              };
            });
            // `error_type` — аддитивное поле (как в `stream.error` ниже):
            // плашка автоповтора в ленте показывает **причину** локализованно
            // именно по нему, а сырой `error` уходит в свёрнутые детали.
            // Без классификации — `'unknown'`: так же поступает `stream.error`,
            // и UI не остаётся с пустой причиной.
            this.eventBus.publish(this.sessionId, 'stream.retry', {
              stream_id: streamId,
              attempt: retryCount,
              // Тот же эффективный предел, что решает исчерпание выше.
              max_retries: turnMaxAttempts,

              // Аддитивное поле: **момент** следующей попытки (то же значение,
              // что ушло в durable `retryAt`). По нему плашка считает остаток
              // от дедлайна — перемонтирование (переключение вкладки) продолжает
              // отсчёт, а не начинает его заново с `retry_in`.
              retry_at: retryAt,
              error: result.error,
              error_type: result.errorType || 'unknown',
            });
            await this._sleepBackoff(delay);
            continue; // не удаляем из очереди, пробуем снова
          }
        }

        // Успех — удалить сообщение из очереди (метаданные) и точечно очистить
        // устаревший `last_error` на user-сообщении (история не перезаписывается).
        const completed = await this.sessionManager.mutateMeta(this.sessionId, (s) => {
          this._removeProcessed(s, message);
          s.status.blocked = undefined;
          s.status.blockedAt = undefined;
          s.status.blockedOwner = undefined;
          s.currentStream = undefined;
          // Ход завершился успехом — состояние ретрая неактуально.
          s.retry = undefined;
          return queueCounts(s);
        });
        if (completed.found) {
          // ADR-118 §4: сообщение извлечено из очереди — состояние очереди.
          publishQueueState(this.eventBus, this.sessionId, completed.value);
          // Ход закончился: сводка сообщает клиенту `activity: idle` и свежий
          // `status.last_turn` (точка гаснет, имя красится зелёным/жёлтым).
          await this._publishSessionSummary();
        }
        const staleErrorMessageId = session.messages.find(
          (m) => m.metadata?.stream_id === streamId
            && m.role === MessageRole.USER
            && !!m.metadata?.last_error,
        )?.id;
        if (staleErrorMessageId) {
          await this.sessionManager.mutateMessage(this.sessionId, staleErrorMessageId, (target) => {
            if (target.metadata) delete target.metadata.last_error;
          });
        }

        this._resumeMessage = undefined;
        delete this._retryDelays[streamId];
      } catch (err) {
        // Непредвиденная ошибка — полная очистка состояния сессии, иначе
        // currentStream и зависшее pending-сообщение блокируют сессию навсегда:
        // снимаем blocked, чистим currentStream, удаляем сообщение из очереди
        // и фиксируем ошибку в last_error.
        let failedTurnId: string | undefined;
        // Мутация прочистила сессию — после терминального `stream.error`
        // публикуем сводку (порядок важен, см. ветку терминальной ошибки).
        let sessionCleared = false;
        // Очередь осталась после снятия упавшего сообщения — она встаёт
        // (решение владельца: автозапуска после терминальной ошибки нет).
        let stalled = false;
        let stalledCount = 0;
        try {
          const failed = await this.sessionManager.mutateMeta(this.sessionId, (s) => {
            const turnId = s.currentStream?.turnId;
            this._removeProcessed(s, message);
            s.status.blocked = undefined;
            s.status.blockedAt = undefined;
            s.status.blockedOwner = undefined;
            s.currentStream = undefined;
            // Полная очистка — состояние ретрая тоже.
            s.retry = undefined;
            // Маркер осознанной остановки — в той же мутации, что снимает
            // упавшее сообщение (иначе рестарт процесса автозапустил бы очередь).
            const queueLeft = s.pendingMessages.length > 0;
            if (queueLeft) {
              s.status.queueStopped = true;
              s.status.queueStoppedAt = nowISO();
            }
            return { turnId, counts: queueCounts(s), stalled: queueLeft };
          });
          failedTurnId = failed.found ? failed.value.turnId : undefined;
          if (failed.found) {
            // ADR-118 §4: сообщение извлечено из очереди — состояние очереди.
            publishQueueState(this.eventBus, this.sessionId, failed.value.counts);
            stalled = failed.value.stalled;
            stalledCount = failed.value.counts.pendingCount;
          }
          sessionCleared = failed.found;
          // `last_error` — точечно (косметика: нет сообщения — пропускаем).
          const errorMessageId = session.messages.find(
            (m) => m.metadata?.stream_id === streamId && m.role === MessageRole.USER,
          )?.id;
          if (errorMessageId) {
            await this.sessionManager.mutateMessage(this.sessionId, errorMessageId, (target) => {
              target.metadata = { ...(target.metadata ?? {}), last_error: String(err) };
            });
          }
        } catch (lockErr) {
          console.warn(`[QueueProcessor] Не удалось очистить сессию ${this.sessionId}: ${String(lockErr)}`);
        }
        this.eventBus.publish(this.sessionId, 'stream.error', {
          stream_id: streamId,
          error: String(err),
          error_type: 'internal',
          can_retry: false,
          message_id: message.id,
          ...(failedTurnId ? { turn_id: failedTurnId } : {}),
        });
        // Непредвиденное исключение тоже снимает ход — сводка после события:
        // без неё `activity` остался бы `busy`, и точка висела бы до
        // перечитывания списка.
        if (sessionCleared) await this._publishSessionSummary();
        // Очередь осталась — она встаёт: сигнал UI «Обработка остановлена» +
        // «Продолжить» (тот же контракт, что у «Стопа» и терминальной ошибки).
        if (stalled) {
          this._queueStalledPublished = true;
          this.eventBus.publish(this.sessionId, 'queue.stalled', {
            pending_count: stalledCount,
          });
        }
        this._resumeMessage = undefined;
        delete this._retryDelays[streamId];
        break;
      } finally {
        // Heartbeat живёт ровно один ход: гасим на **любом** исходе (успех,
        // ошибка, отмена — включая `continue`/`break` этого блока). Иначе
        // интервал пережил бы ход и продлевал «живость» вечно, а сторож
        // зависших ходов (`useStaleTurnGuard`) молчал бы.
        turnHeartbeat?.stop();
      }
    }

    // Гонка с cancelRetry(): если процессор отменён, не публикуем queue.stalled /
    // question.asked — отмена уже сняла pending и разблокировала сессию, иначе
    // UI кратковременно мигает панелью «Обработка остановлена».
    if (this._cancelled) return;

    // Проверка: остались ли pending сообщения
    try {
      // ADR-148: здесь нужны только `status.cancelRequested` и `pendingMessages`
      // (очередь — часть метаданных), история не читается.
      const session = await this.sessionManager.getSessionMeta(this.sessionId);
      // Финальная проверка останова: запрос «Стоп» мог прийти на последней
      // итерации перед выходом из цикла — не оставляем персистентный флаг.
      if (this._shouldStop(session)) {
        await this._handleStopRequest();
        return;
      }
      if (session && session.pendingMessages.length > 0) {
        // Очередь осиротела (процессор завершился, работа осталась) — это
        // осознанная остановка: после рестарта не автозапускаем. Маркер —
        // метаданные: правка атомарная, история не перезаписывается.
        //
        // Терминальная ошибка хода уже сделала то же самое (и опубликовала
        // `queue.stalled`) — второй раз не сигналим, но `question.asked` про
        // следующий элемент очереди остаётся нужным.
        if (!this._queueStalledPublished) {
          try {
            await this.sessionManager.mutateMeta(this.sessionId, (meta) => {
              if (meta.pendingMessages.length === 0) return false;
              meta.status.queueStopped = true;
              meta.status.queueStoppedAt = nowISO();
              return true;
            }, { shouldWrite: (changed) => changed });
          } catch {
            // состояние не записалось — баннер всё равно опубликуем
          }
          this.eventBus.publish(this.sessionId, 'queue.stalled', {
            pending_count: session.pendingMessages.length,
          });
        }

        const nextMsg = session.pendingMessages[0];
        if (nextMsg) {
          const content = nextMsg.content;
          const isQuestion = content?.includes('?') || content?.includes('？');
          if (isQuestion || nextMsg.role === 'assistant') {
            this.eventBus.publish(this.sessionId, 'question.asked', {
              message: content?.slice(0, 200),
              agent_role: nextMsg.agentRole,
              pending_count: session.pendingMessages.length,
            });
          }
        }
      }
    } catch {
      // ignore
    }
  }

  private _isRecoverable(errorStr: string, errorType?: string): boolean {
    // Единая точка истины — таксономия в llm-error.ts (та же, что в
    // саб-агенте task.ts и оркестраторе). Здесь только делегирование.
    return isLlmErrorRecoverable(undefined, errorStr, errorType);
  }

  /**
   * Эффективное число попыток ретрая хода (пакет «индивидуальные параметры
   * провайдера»): durable-поле сессии `retryPolicy.maxAttempts` (записано на
   * старте хода, переживает reload) → запись провайдера сессии
   * (`retry.maxAttempts`) → глобальный `llm.maxRetries` → `LLM_MAX_ATTEMPTS`.
   * Кламп 0..10 — страховка рантайма от правки мимо API (границы валидирует
   * `parseRetryInput` на записи провайдера); 0 — без ретраев (терминальный
   * отказ с первого сбоя, `stream.retry` не публикуется).
   */
  private async _resolveTurnMaxAttempts(session: Session | null | undefined): Promise<number> {
    const durable = session?.retryPolicy?.maxAttempts;
    if (durable !== undefined) return clampMaxAttempts(durable);
    const providerName = session?.settings?.provider;
    if (providerName && this._resolveMaxAttempts) {
      try {
        const fromProvider = await this._resolveMaxAttempts(providerName);
        if (fromProvider !== undefined) return clampMaxAttempts(fromProvider);
      } catch {
        // Каталог недоступен (деградация) — фоллбэк на глобальный дефолт.
      }
    }
    return clampMaxAttempts(this._globalMaxRetries ?? LLM_MAX_ATTEMPTS);
  }

  private _calcBackoff(attempt: number, errorType?: string, retryAfterMs?: number): number {
    // Одна политика пауз на весь проект (см. `retryDelayMs`): прежняя жёсткая
    // лестница `[5s, 15s, 30s]` для 429 гарантированно попадала в тот же лимит.
    // Попытки за `LLM_MAX_ATTEMPTS` сюда не доходят (ветка терминальна выше),
    // поэтому бывший «хвост» 60 с больше не нужен — последняя пауза лестницы
    // повторяется.
    return retryDelayMs({ attempt, errorType, retryAfterMs });
  }

  private _appendToRingBuffer(streamId: string, data: Record<string, unknown>): void {
    if (!this._ringBuffer.has(streamId)) {
      this._ringBuffer.set(streamId, []);
    }
    const buffer = this._ringBuffer.get(streamId)!;
    buffer.push(data);
    if (buffer.length > 100) buffer.shift();
  }

  getRingBuffer(streamId: string): Record<string, unknown>[] {
    return this._ringBuffer.get(streamId) || [];
  }
}

/**
 * QueueProcessorManager — singleton для управления процессорами.
 */
export class QueueProcessorManager {
  private _processors = new Map<string, QueueProcessor>();
  private _contextOptimizer?: ContextOptimizer;
  /** ADR-102: сборщик аналитики — прокидывается в создаваемые процессоры. */
  private _analytics?: AnalyticsRecorder;
  /**
   * Пакет «индивидуальные параметры провайдера»: резолвер эффективного числа
   * попыток хода по имени провайдера сессии (запись каталога `retry.maxAttempts`).
   */
  private _resolveMaxAttempts?: (providerName: string | undefined) => Promise<number | undefined>;
  /** Глобальный дефолт ретраев (`llm.maxRetries`) — реальный дефолт хода. */
  private _globalMaxRetries?: number;

  /**
   * ADR-157: шов принуждения бюджета на захвате сообщения (второй слой после
   * приёма). Один экземпляр на процесс — `server/app/deps.ts`.
   */
  private _admission?: (sessionId: string, message: Message) => Promise<Error | null>;

  setContextOptimizer(optimizer: ContextOptimizer): void {
    this._contextOptimizer = optimizer;
  }

  /** ADR-157: задать проверку бюджета на захвате сообщения. */
  setAdmission(
    admission: ((sessionId: string, message: Message) => Promise<Error | null>) | undefined,
  ): void {
    this._admission = admission;
  }

  /** ADR-102: включить запись `activity` из точек персиста сообщений. */
  setAnalytics(analytics: AnalyticsRecorder | undefined): void {
    this._analytics = analytics;
  }

  /**
   * Пакет «индивидуальные параметры провайдера»: источник эффективного числа
   * попыток хода — запись провайдера сессии (`retry.maxAttempts`) → глобальный
   * `llm.maxRetries` → `LLM_MAX_ATTEMPTS`. Резолвер читает каталог провайдеров
   * (точка сборки знает стор; процессор — нет). Не задан — прежнее поведение.
   */
  setMaxAttemptsResolver(
    resolve: (providerName: string | undefined) => Promise<number | undefined>,
    globalMaxRetries?: number,
  ): void {
    this._resolveMaxAttempts = resolve;
    this._globalMaxRetries = globalMaxRetries;
  }

  createProcessor(
    sessionId: string,
    sessionManager: SessionManager,
    eventBus: EventBus,
    processMessage: ProcessMessageFn,
    opts?: { resumeMessage?: Message },
  ): QueueProcessor {
    const existing = this._processors.get(sessionId);
    if (existing && existing.isRunning) return existing;

    const processor = new QueueProcessor(
      sessionId,
      sessionManager,
      eventBus,
      processMessage,
      this._contextOptimizer,
      this._analytics,
      opts?.resumeMessage,
      this._resolveMaxAttempts,
      this._globalMaxRetries,
      this._admission,
    );
    this._processors.set(sessionId, processor);

    processor.start().catch((err) => {
      console.error(`[QueueProcessorManager] Ошибка старта процессора ${sessionId}: ${String(err)}`);
    });

    return processor;
  }

  isRunning(sessionId: string): boolean {
    return this._processors.get(sessionId)?.isRunning ?? false;
  }

  getProcessor(sessionId: string): QueueProcessor | undefined {
    return this._processors.get(sessionId);
  }

  /** Немедленный повтор: прервать backoff-паузу, если процессор в ретрае. */
  retryNow(sessionId: string): boolean {
    const processor = this._processors.get(sessionId);
    if (!processor) return false;
    processor.retryNow();
    return true;
  }

  /**
   * «Стоп»: остановить активный процессор сессии. Возвращает `false`, если
   * процессора нет или он уже не выполняется (нечего останавливать).
   */
  requestStop(sessionId: string): boolean {
    const processor = this._processors.get(sessionId);
    if (!processor || !processor.isRunning) return false;
    processor.requestStop();
    return true;
  }

  /** Остановить ретраи: прервать backoff, очистить очередь и разблокировать сессию. */
  async cancelRetry(sessionId: string): Promise<boolean> {
    const processor = this._processors.get(sessionId);
    if (!processor) return false;
    await processor.cancelRetry();
    return true;
  }

  stop(sessionId: string): void {
    this._processors.get(sessionId)?.stop();
    this._processors.delete(sessionId);
  }

  stopAll(): void {
    for (const sessionId of this._processors.keys()) {
      this.stop(sessionId);
    }
  }

  getRingBuffer(streamId: string): Record<string, unknown>[] | null {
    for (const proc of this._processors.values()) {
      const buffer = proc.getRingBuffer(streamId);
      if (buffer.length > 0) return buffer;
    }
    return null;
  }
}

/**
 * Результат постановки сообщения в очередь инъекций (ADR-104).
 */
export interface SteerEnqueueResult {
  /** Сообщение принято в очередь инъекций. */
  accepted: boolean;
  /**
   * Причина отказа: `limit` — превышен лимит инъекций на ход; `not_found` —
   * сообщения нет в обычной очереди (перенос `fromPending`: оно уже отправлено
   * «в разрыв» или исчезло) — вызывающий отвечает 404.
   */
  reason?: 'limit' | 'not_found';
  /** Сколько сообщений ждёт в очереди инъекций. */
  pending: number;
}

/**
 * Опции постановки сообщения в очередь инъекций (ADR-104).
 */
export interface SteerEnqueueOptions {
  /**
   * Этап 2 — режим `interrupt`: сообщение не только вплетается в ход, но и
   * обрывает текущую генерацию (ход при этом НЕ завершается). На сообщение
   * ставится маркер `metadata.interrupt = true` (вместе с `metadata.steer`) —
   * по нему UI рисует «прерывание хода» вместо «вмешательства».
   */
  interrupt?: boolean;
  /**
   * ADR-106 Ф4: принципал ввода (кто отправил сообщение). Фиксируется **при
   * постановке в очередь** — инъекция не создаёт новый ход (ADR-104), поэтому
   * принципал текущего хода не меняется.
   */
  principal?: AuthorityPrincipal;
  /**
   * ADR-118 §3/§4: идентификатор принятого сообщения — тот же, что в HTTP-ответе
   * `202 {messageId, mode, position}`. Не задан — `message.id`.
   */
  messageId?: string;
  /**
   * ADR-118 §4: отправитель (`userId`) — адресат события `message.accepted`
   * (адресная доставка). Не задан — событие уходит в канал сессии.
   */
  recipient?: string;
  /**
   * ADR-104 × ADR-118: **атомарный перенос** сообщения из обычной очереди
   * (`pendingMessages`) в очередь инъекций. Снятие из очереди и снятие
   * user-копии из истории выполняются под тем же локом, что и постановка, —
   * поэтому к моменту публикации `message.enqueued` сообщения уже нет ни в
   * `pendingMessages`, ни в истории (иначе клиент считал бы реплику
   * «вернувшейся в очередь» и удалял её из ленты).
   *
   * `activeStreamId` — id активного стрима: его user-копию в истории не
   * снимаем (как в `/return`).
   */
  fromPending?: {
    activeStreamId?: string;
  };
}

/**
 * ADR-104: поставить сообщение в очередь инъекций (`steerInbox`) — отправка
 * во время активного хода (`mode: 'steer'`).
 *
 * Очередь отдельна от `pendingMessages`: её вычитывает оркестратор на границе
 * шага и вплетает сообщения в текущий ход (генерация не прерывается).
 *
 * Превышение лимита инъекций на ход — не 500: публикуется `steer.dropped`,
 * вызывающий отвечает понятной ошибкой API (`STEER_LIMIT_EXCEEDED`).
 */
export async function enqueueSteerMessage(
  sessionManager: SessionManager,
  eventBus: EventBus,
  sessionId: string,
  message: Message,
  maxInjections: number = MAX_STEER_INJECTIONS_PER_TURN,
  obfuscate?: (sessionId: string, message: Message) => Promise<Message>,
  options?: SteerEnqueueOptions,
): Promise<SteerEnqueueResult> {
  // ADR-036: обфускация user-сообщения ДО постановки в очередь — в историю
  // попадёт плейсхолдер, а не реальный секрет.
  if (obfuscate && message.role === MessageRole.USER) {
    message = await obfuscate(sessionId, message);
  }
  // ADR-106 Ф4: принципал ввода фиксируется **при приёме ввода** — после
  // обфускации (она подменяет объект сообщения) и до постановки в очередь.
  // Инъекция не создаёт новый ход (ADR-104): принципал текущего хода не меняется.
  if (!message.principal && options?.principal) {
    message.principal = options.principal;
  }
  // Признак инъекции — на самом сообщении (ADR-104): UI рисует маркер
  // «вмешательство в ход», а оркестратор персистит его как есть.
  // В режиме `interrupt` (этап 2) добавляется второй маркер — «прерывание
  // хода»: UI отличает его от обычного вмешательства.
  message.metadata = {
    ...(message.metadata ?? {}),
    [STEER_METADATA_KEY]: true,
    ...(options?.interrupt ? { [STEER_INTERRUPT_METADATA_KEY]: true } : {}),
  };

  const result = await sessionManager.enqueueSteerMessage(sessionId, message, maxInjections, {
    fromPending: options?.fromPending !== undefined,
    activeStreamId: options?.fromPending?.activeStreamId,
  });
  if (!result.accepted) {
    // Сообщения нет в обычной очереди (перенос `fromPending`) — это не отказ по
    // лимиту: событие `steer.dropped` не публикуем, вызывающий отвечает 404.
    if (result.reason === 'not_found') {
      return { accepted: false, reason: 'not_found', pending: result.pending };
    }
    eventBus.publish(sessionId, 'steer.dropped', {
      reason: 'limit',
      // Машинный код — тот же, что отдаёт API (429 STEER_LIMIT_EXCEEDED).
      code: STEERING_ERROR_CODES.limitExceeded,
      limit: maxInjections,
      pending_count: result.pending,
      error: sm('steer.limit_exceeded', { limit: String(maxInjections) }),
      i18n: i18nMeta('steer.limit_exceeded', { limit: String(maxInjections) }),
    });
    return { accepted: false, reason: 'limit', pending: result.pending };
  }

  // ADR-118 §3/§4: подтверждение приёма — адресное `message.accepted`.
  // Вмешательство не занимает позицию в обычной очереди (у него свой счётчик
  // `steerCount` в `queue.state`), поэтому `position` — `null`.
  publishMessageAccepted(eventBus, sessionId, {
    messageId: options?.messageId ?? message.id,
    mode: options?.interrupt ? 'interrupt' : 'steer',
    position: null,
    role: message.role,
    ...(options?.recipient ? { recipient: options.recipient } : {}),
  });
  // ADR-118 §4: состояние очереди — только счётчики (без текста и автора).
  // ADR-148: `steerInbox`/`pendingMessages`/`currentStream`/`ownerId` — метаданные.
  const session = await sessionManager.getSessionMeta(sessionId);
  // Сообщение принято в очередь вмешательств и ждёт применения на границе
  // шага — адресное событие `message.enqueued` со снимком (лента показывает
  // реплику сразу). Адресат — отправитель, иначе владелец сессии; владельца
  // нет — событие не публикуется (fail-closed).
  // Повторная постановка того же id — второй раз не публикуем.
  const sameIdInInbox = (session?.steerInbox ?? []).filter((m) => m.id === message.id).length;
  if (sameIdInInbox <= 1) {
    publishMessageEnqueued(eventBus, sessionId, {
      messageId: options?.messageId ?? message.id,
      delivery: 'steer',
      position: null,
      message,
      recipient: options?.recipient ?? sessionOwnerId(session),
    });
  }
  publishQueueState(eventBus, sessionId, queueCounts(session));

  return { accepted: true, pending: result.pending };
}

/**
 * Результат переупорядочивания очереди (`POST /queue/:sessionId/reorder`).
 *
 * `not_found` — сессии нет; `mismatch` — состав `ids` не совпал с текущей
 * очередью (клиент оперирует устаревшим состоянием и должен перечитать её).
 */
export type ReorderPendingResult =
  | { ok: true; order: string[] }
  | { ok: false; reason: 'not_found' | 'mismatch' };

/**
 * Переупорядочить обычную очередь (`pendingMessages`) по списку id сообщений.
 *
 * Порядок `ids` — желаемый; состав должен **точно** совпадать с текущей
 * очередью (иначе `mismatch` — очередь изменилась между чтением клиента и
 * запросом). Пустая очередь/один элемент — no-op `ok`. `steerInbox` не
 * трогается (у инъекций своя очередь, ADR-104).
 */
export async function reorderPendingMessages(
  sessionManager: SessionManager,
  eventBus: EventBus,
  sessionId: string,
  ids: string[],
): Promise<ReorderPendingResult> {
  if (
    !Array.isArray(ids)
    || ids.some((id) => typeof id !== 'string' || id.trim() === '')
    || new Set(ids).size !== ids.length
  ) {
    return { ok: false, reason: 'mismatch' };
  }

  // Перестановка — правка **метаданных** (очередь): история и child-наборы не
  // читаются и не перезаписываются. Состав `ids` сверяется внутри мутатора —
  // под тем же локом порта, что и запись (гонка с параллельной постановкой
  // сообщения даёт `mismatch`, а не потерю элемента).
  type ReorderOutcome =
    | { status: 'mismatch' }
    | { status: 'noop'; order: string[] }
    | { status: 'reordered'; order: string[]; counts: QueueStatePayload };

  const result = await sessionManager.mutateMeta<ReorderOutcome>(sessionId, (meta) => {
    const pending = meta.pendingMessages ?? [];
    const currentIds = pending.map((m) => m.id);
    const wanted = new Set(ids);
    if (
      currentIds.length !== ids.length
      || !currentIds.every((id) => wanted.has(id))
    ) {
      return { status: 'mismatch' };
    }
    // Пустая очередь/один элемент — переставлять нечего.
    if (pending.length <= 1) {
      return { status: 'noop', order: currentIds };
    }

    const byId = new Map(pending.map((m) => [m.id, m] as const));
    meta.pendingMessages = ids.map((id) => byId.get(id)!);
    return { status: 'reordered', order: ids.slice(), counts: queueCounts(meta) };
  }, { shouldWrite: (o) => o.status === 'reordered' });
  if (!result.found) return { ok: false, reason: 'not_found' };
  const outcome: ReorderOutcome = result.value;

  if (outcome.status === 'mismatch') return { ok: false, reason: 'mismatch' };
  if (outcome.status === 'reordered') {
    publishQueueState(eventBus, sessionId, outcome.counts);
  }
  return { ok: true, order: outcome.order };
}

/**
 * Опции постановки сообщения в очередь (ADR-106 Ф4).
 */
export interface EnqueueOptions {
  /**
   * ADR-106 Ф4: принципал ввода (кто отправил сообщение). Фиксируется **при
   * постановке в очередь** — с этого момента автор хода не пересчитывается
   * (ни при отложенном исполнении, ни после перезапуска).
   */
  principal?: AuthorityPrincipal;
  /**
   * ADR-118 §3/§4: идентификатор принятого сообщения — тот же, что в HTTP-ответе
   * `202 {messageId, mode, position}`. Не задан — `message.id`.
   */
  messageId?: string;
  /**
   * ADR-118 §4: отправитель (`userId`) — адресат события `message.accepted`
   * (адресная доставка). Не задан — событие уходит в канал сессии.
   */
  recipient?: string;
  /**
   * ADR-118 §3 (аддитивно): принятое сообщение **после** обфускации (ADR-036)
   * и постановки в очередь.
   *
   * Нужен роуту приёма: ответ `202` несёт снимок сообщения (`message`), и
   * клиент вставляет реплику сразу в окончательном виде — раскрытые сниппеты,
   * части-вложения, метаданные. Без колбэка роут видел бы только объект **до**
   * обфускации (с реальными значениями секретов) — отдавать его клиенту
   * нельзя.
   */
  onAccepted?: (message: Message) => void;
  /**
   * Приоритетная постановка в **начало** очереди (ADR-111/ADR-113): результат
   * уже выполненной фоновой работы (уведомление о завершении прогона) не
   * должен ждать, пока разберут очередь реплик человека. По умолчанию —
   * пользовательский ввод в конец (FIFO).
   */
  atFront?: boolean;
  /**
   * ADR-157: проверка бюджета перед постановкой — **общий шов доставки**.
   *
   * Вызывается **до** любой записи (обфускация, `pendingMessages`, события):
   * отказ (`BudgetExhaustedError`) означает, что в очередь не попадает ничего.
   * Один шов покрывает HTTP-приём промпта, WS-кадр `send_message`, cron/таймеры
   * и фоновые уведомления — свой правило-обход в каждом пути не заводится.
   *
   * Не задан — проверки нет (совместимость: служебные пути и тесты).
   */
  admission?: (sessionId: string, message: Message) => Promise<Error | null>;
}

/**
 * Постановка сообщения в очередь (AD-011).
 */
export async function enqueueUserMessage(
  sessionManager: SessionManager,
  eventBus: EventBus,
  sessionId: string,
  message: Message,
  processorManager: QueueProcessorManager,
  processMessage: ProcessMessageFn,
  obfuscate?: (sessionId: string, message: Message) => Promise<Message>,
  options?: EnqueueOptions,
): Promise<Session | null> {
  // ADR-157: hard-лимит бюджета — отказ **до** любой записи. Ошибка
  // пробрасывается вызывающему: HTTP-приём отдаёт `429 BUDGET_EXHAUSTED`,
  // WS — кадр `error`, cron/таймер — запись в лог без постановки в очередь.
  if (options?.admission) {
    const rejection = await options.admission(sessionId, message);
    if (rejection) throw rejection;
  }
  if (!message.metadata) message.metadata = {};
  if (!message.metadata.stream_id) message.metadata.stream_id = generateStreamId();

  // ADR-036: обфусцируем user-сообщение ДО сохранения в историю, чтобы в
  // session.messages и message.added попадал плейсхолдер, а не реальный секрет.
  // Если gateway выключен — колбэк возвращает сообщение без изменений
  // (обратная совместимость).
  if (obfuscate && message.role === MessageRole.USER) {
    message = await obfuscate(sessionId, message);
  }
  // ADR-106 Ф4: принципал хода фиксируется **при приёме ввода** (постановка в
  // очередь) — после обфускации (она подменяет объект сообщения) и до записи
  // в очередь. Дальше он не пересчитывается: при исполнении из
  // `pendingMessages` берётся принципал сообщения, а не текущий владелец
  // сессии. Не задан — fallback на владельца сессии (совместимость).
  if (!message.principal && options?.principal) {
    message.principal = options.principal;
  }

  const session = await sessionManager.addPendingMessage(sessionId, message, MAX_PENDING, {
    atFront: options?.atFront,
  });
  if (!session) return null;

  // ADR-118 §3: принятое (обфусцированное) сообщение — роуту приёма для снимка
  // в ответе `202`. Колбэк — после успешной постановки: отказ (очередь полна)
  // снимка не даёт.
  options?.onAccepted?.(message);

  // Синхронизируем настройки провайдера/модели с последним сообщением —
  // правка метаданных (история не перезаписывается).
  const newProvider = message.provider;
  const newModel = message.model;
  if (newProvider && newModel) {
    if (session.settings.provider !== newProvider || session.settings.model !== newModel) {
      await sessionManager.mutateMeta(sessionId, (meta) => {
        // Свежее чтение под локом: снимок мог устареть (например, другой ход
        // уже синхронизировал настройки) — тогда записи нет.
        if (meta.settings.provider === newProvider && meta.settings.model === newModel) {
          return false;
        }
        meta.settings.provider = newProvider;
        meta.settings.model = newModel;
        // ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
        // `contextWindow`) посчитан для окна **прежней** модели — после смены
        // пары он неверен (замер чужой модели против нового окна) и до
        // финализации хода показывал бы ложную занятость. Сбрасываем точечно
        // в той же мутации (ADR-144, полной записи нет).
        delete meta.contextTokens;
        delete meta.contextWindow;
        return true;
      }, { shouldWrite: (changed) => changed });
    }
  }

  // ADR-118 §3/§4: подтверждение приёма — **адресное** событие
  // `message.accepted` (`messageId`, `mode`, `position`). Позиция — 1-based
  // в очереди (`pendingMessages`), `null` — если сообщение уже материализовано
  // в истории (у нас это не так: очередь приняла его только что).
  // При `atFront` сообщение в начале очереди — позиция 1, а не `length`.
  const position = session.pendingMessages.findIndex((m) => m.id === message.id) + 1;
  publishMessageAccepted(eventBus, sessionId, {
    messageId: options?.messageId ?? message.id,
    mode: 'queue',
    position,
    role: message.role,
    ...(options?.recipient ? { recipient: options.recipient } : {}),
  });

  // ADR-118 §4: сообщение принято в очередь и ждёт материализации — адресное
  // событие `message.enqueued` со снимком сообщения (лента показывает реплику
  // сразу, не дожидаясь `message.delivered`).
  // Адресат — отправитель, иначе владелец сессии; владельца нет — событие не
  // публикуется (fail-closed, см. `publishMessageEnqueued`).
  // Повторная постановка того же id (ретрай клиента) — второй раз не
  // публикуем: в ленте сообщение одно (дедуп по `id`).
  const sameIdInQueue = session.pendingMessages.filter((m) => m.id === message.id).length;
  if (sameIdInQueue <= 1) {
    publishMessageEnqueued(eventBus, sessionId, {
      messageId: options?.messageId ?? message.id,
      delivery: 'queue',
      position,
      message,
      recipient: options?.recipient ?? sessionOwnerId(session),
    });
  }
  // ADR-118 §4: состояние очереди — только счётчики (без текста и автора).
  publishQueueState(eventBus, sessionId, queueCounts(session));

  processorManager.createProcessor(sessionId, sessionManager, eventBus, processMessage);

  return session;
}

/** Опции возврата сообщений в обычную очередь (`pendingMessages`). */
export interface RequeueMessagesOptions {
  /** Менеджер сессий — запись в `pendingMessages`. */
  sessionManager: SessionManager;
  /** Шина событий сессии — публикация `queue.state` (не задана — без события). */
  eventBus?: EventBus;
  /** Сессия, в очередь которой возвращаются сообщения. */
  sessionId: string;
  /** Сообщения для возврата (порядок сохраняется). */
  messages: Message[];
  /**
   * Автозапуск хода после возврата. Не задан — сообщения остаются в очереди
   * до следующего действия пользователя (например, после «Стопа»).
   */
  autostart?: {
    processorManager: QueueProcessorManager;
    processMessage: ProcessMessageFn;
    /** Шина сессии — процессор публикует в неё события хода. */
    eventBus: EventBus;
  };
}

/**
 * Вернуть сообщения в обычную очередь (`pendingMessages`).
 *
 * Общий путь для остатка steer-очереди (ADR-104 × ADR-111/ADR-113): уведомления
 * фоновых прогонов не теряются ни в конце хода, ни при «Стопе». Сообщение
 * получает `stream_id` (как в `enqueueUserMessage`), публикуется состояние
 * очереди (`queue.state` — только счётчики, ADR-118 §4) и — при `autostart` —
 * поднимается процессор очереди.
 *
 * Очередь переполнена (`MAX_PENDING`) — сообщение не принято: публикуется
 * `steer.dropped` (`reason: 'limit'`), как у `enqueueSteerMessage`; вызывающий
 * не получает ошибки: это уведомление, а не пользовательский ввод.
 */
export async function requeueMessages(
  opts: RequeueMessagesOptions,
): Promise<{ requeued: number; dropped: number }> {
  let requeued = 0;
  let dropped = 0;
  for (const message of opts.messages) {
    if (!message.metadata) message.metadata = {};
    // Возврат в обычную очередь — это уже не «вмешательство в ход»: маркеры
    // steer/interrupt снимаем, иначе UI рисует сообщение как инъекцию.
    delete message.metadata[STEER_METADATA_KEY];
    delete message.metadata[STEER_INTERRUPT_METADATA_KEY];
    const streamId = (message.metadata.stream_id as string | undefined) || generateStreamId();
    message.metadata.stream_id = streamId;
    const session = await opts.sessionManager.addPendingMessage(
      opts.sessionId, message, MAX_PENDING, { clearQueueStopped: false },
    );
    if (!session) {
      dropped++;
      opts.eventBus?.publish(opts.sessionId, 'steer.dropped', {
        reason: 'limit',
        code: STEERING_ERROR_CODES.limitExceeded,
        limit: MAX_PENDING,
        dropped_count: 1,
        error: sm('steer.limit_exceeded', { limit: String(MAX_PENDING) }),
        i18n: i18nMeta('steer.limit_exceeded', { limit: String(MAX_PENDING) }),
      });
      continue;
    }
    requeued++;
    // ADR-118 §4: очередь изменилась — состояние очереди (счётчики, без
    // текста и автора). Прежний `message.queued` удалён без dual-emit.
    if (opts.eventBus) {
      publishQueueState(opts.eventBus, opts.sessionId, queueCounts(session));
    }
  }
  if (requeued > 0 && opts.autostart) {
    opts.autostart.processorManager.createProcessor(
      opts.sessionId,
      opts.sessionManager,
      opts.autostart.eventBus,
      opts.autostart.processMessage,
    );
  }
  return { requeued, dropped };
}
