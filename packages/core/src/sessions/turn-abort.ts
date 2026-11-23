/**
 * «Стоп» для сессии — единая реализация (HTTP-роут `POST /sessions/:id/abort`,
 * инстансный тул `synth_session_stop`).
 *
 * ## Зачем отдельный модуль
 *
 * Семантика «Стоп» накопила детали, которые не должны расходиться между
 * поверхностями:
 *
 * 1. персистентный флаг отмены (`status.cancelRequested` + `…At`) пишется
 *    **точечно** под локом порта (`mutateMeta`, ADR-144) — полный снимок затирал
 *    бы параллельную дозапись сообщений; он работает и когда `currentStream`/
 *    cancel-token ещё нет (сессия в очереди/backoff/между итерациями);
 * 2. активный стрим отменяется `orchestrator.cancel(streamId)` — он публикует
 *    `stream.cancelled` и сохраняет частичный ответ, если токен ещё жив;
 * 3. живой процессор очереди останавливается `queueManager.requestStop(id)`;
 *    **очередь сохраняется целиком** («Стоп» останавливает только активный ход,
 *    решение владельца 2026-11-01) — её продолжит `/queue/:sessionId/resume` или
 *    новая постановка сообщения. Процессора нет → флаг снимается, иначе
 *    следующий запуск ложно отменится; при непустой очереди выставляется
 *    `status.queueStopped` (баннер «Обработка остановлена») и публикуется
 *    `queue.stalled`;
 * 4. неприменённые steer-инъекции (ADR-104) снимаются best-effort: границы шага
 *    больше не будет, а пользовательский ввод и уведомления фоновых прогонов
 *    **возвращаются в очередь** (`requeueMessages`), а не теряются.
 *
 * ## Две фазы: «начало» и «после» (перф длинных сессий)
 *
 * Пункты 1–3 (флаг, отмена стрима, `requestStop`) — дешёвые и решают задачу
 * «ход остановлен»: вызывающий может ответить клиенту сразу после них. Пункты
 * 3 (снятие флага/`queueStopped`/`queue.stalled`) и 4 (`clearSteerInbox` +
 * возврат инъекций в очередь) — **записи в документ сессии**, и на длинной
 * истории (тысячи сообщений, монолитный документ) они стоят секунды. Поэтому
 * «после»-фаза вынесена в отдельную функцию, а `options.defer` позволяет
 * выполнить её **после** ответа (HTTP `202 {status:'aborting'}`).
 *
 * По умолчанию режим прежний — «после»-фаза дожидается и её итог попадает в
 * результат: инстансный тул `synth_session_stop` и `POST /:id/abort?wait=1`
 * должны знать, снята ли очередь и остались ли в ней сообщения.
 *
 * Фоновые прогоны (detached-саб-агенты, фоновые процессы) «Стоп» **не**
 * останавливает (решение 2026-10-31, модель opencode): их гасят явно
 * (`POST /processes/:id/stop`, «Стоп» их собственной сессии).
 *
 * Модуль сознательно не знает ни про HTTP, ни про тулы: он получает порты
 * (`SessionManager`/очередь/оркестратор/шина) и возвращает факт остановки — а
 * вызывающий решает, как это выглядит (404 ответа роута, `ToolResult` тула).
 */
import { nowISO } from '@itphx/synth-shared';
import type { Session } from '@itphx/synth-shared';
import type { SessionManager } from './manager.js';
import type { EventBus } from '../events/bus.js';
import type { QueueProcessorManager } from '../queue/processor.js';
import { requeueMessages } from '../queue/processor.js';
import { dropSteerInjections } from '../engine/steering/apply.js';

/** Зависимости остановки хода (ровно те порты, что нужны семантике «Стоп»). */
export interface AbortSessionTurnDeps {
  /** Менеджер сессий: чтение сессии и точечная правка `status` под локом порта. */
  sessionManager: SessionManager;
  /** Оркестратор: отмена активного стрима (`cancel(streamId)`). */
  orchestrator?: { cancel(streamId: string): void };
  /** Процессоры очереди: остановка активного процессора сессии. */
  queueManager: Pick<QueueProcessorManager, 'requestStop'>;
  /** Шина событий сессии (`queue.stalled`, `steer.dropped`, `queue.state`). */
  eventBus: EventBus;
  /**
   * Обработчик сбоя снятия steer-очереди (best-effort). Не задан — `console.warn`
   * (прежнее поведение роута).
   */
  onSteerDropError?: (error: unknown) => void;
}

/** Итог остановки хода. */
export interface AbortSessionTurnResult {
  /** Сессия, по которой пришёл «Стоп». */
  sessionId: string;
  /**
   * Что-то действительно шло: активный стрим, блокировка хода или живой
   * процессор очереди. `false` — «останавливать было нечего» (не ошибка).
   */
  wasRunning: boolean;
  /** Живой процессор очереди получил запрос остановки. */
  processorStopped: boolean;
  /** Очередь осознанно остановлена (`status.queueStopped`). */
  queueStopped: boolean;
  /** Сколько сообщений осталось в очереди сессии. */
  pending: number;
  /**
   * «После»-фаза не дождалась, а отложена (`options.defer`): `queueStopped` и
   * `pending` — значения **до** неё (очередь ещё не пересчитана, флаг отмены
   * ещё не снят). Итог виден клиенту событиями `queue.state`/`queue.stalled`
   * и следующим `session.updated`.
   */
  deferred?: boolean;
}

/** Как выполнять остановку хода. */
export interface AbortSessionTurnOptions {
  /**
   * Выполнить «после»-фазу **после** ответа вызывающего.
   *
   * Получает **безопасную** функцию: ошибки «после»-фазы уже перехвачены
   * (`onAfterError`/лог) и наружу не выходят — отказ записи не должен менять
   * ответ, который клиент уже получил. Ошибка при самом планировании (реализация
   * `defer`) — забота вызывающего; роут планирует через `setTimeout(..., 0)`.
   */
  defer?: (run: () => Promise<void>) => void;
  /**
   * Обработчик сбоя «после»-фазы (best-effort). Не задан — `console.warn`.
   * `onSteerDropError` остаётся отдельным: это сбой снятия инъекций, а сюда
   * попадает и сбой правки `status` (снятие флага/`queueStopped`).
   */
  onAfterError?: (error: unknown) => void;
}

/**
 * Прервать текущий ход сессии. Сессии нет — `null` (вызывающий решает, что
 * ответить: 404 у роута, `session.not_found` у тула).
 *
 * @param session уже прочитанная сессия (роут читает её до проверки доступа) —
 *                чтобы не делать второй `getSession`; не задана — читаем сами.
 * @param options `defer` — выполнить «после»-фазу после ответа вызывающего
 *                (HTTP `202`, перф длинных сессий); не задан — прежнее
 *                поведение (ждём всё, итог полный).
 */
export async function abortSessionTurn(
  deps: AbortSessionTurnDeps,
  sessionId: string,
  session?: Session | null,
  options?: AbortSessionTurnOptions,
): Promise<AbortSessionTurnResult | null> {
  // ADR-148: «Стоп» живёт полями записи сессии (`currentStream`/`status`/
  // `pendingMessages`) — история не нужна (был O(длины истории) на каждый Стоп).
  const current = session ?? (await deps.sessionManager.getSessionMeta(sessionId));
  if (!current) return null;

  // ── Фаза «начало»: вызывающий может отвечать клиенту сразу после неё ──────

  // 1. Персистентный флаг отмены: точечная правка под локом порта, `updatedAt`
  //    не двигаем — паритет с прежним `saveSession`.
  await deps.sessionManager.mutateMeta(sessionId, (meta) => {
    meta.status.cancelRequested = true;
    meta.status.cancelRequestedAt = nowISO();
  }, { touchUpdatedAt: false });

  // 2. Graceful-отмена активного стрима (публикует `stream.cancelled`).
  if (current.currentStream) {
    deps.orchestrator?.cancel(current.currentStream.streamId);
  }

  // 3. Живой процессор останавливаем; очередь при этом сохраняется целиком.
  const processorStopped = deps.queueManager.requestStop(sessionId);

  const result: AbortSessionTurnResult = {
    sessionId,
    wasRunning: Boolean(current.currentStream)
      || Boolean(current.status?.blocked)
      || processorStopped,
    processorStopped,
    // Итог «после»-фазы заполняется ниже: при `defer` он ещё неизвестен.
    queueStopped: false,
    pending: current.pendingMessages?.length ?? 0,
  };

  // ── Фаза «после»: тяжёлые записи документа сессии ─────────────────────────

  /** Снятие флага/`queueStopped`/`queue.stalled` — только если процессора нет. */
  const settleQueue = async (): Promise<void> => {
    if (processorStopped) return;
    // Снятие флага/остановка — метаданные: та же точечная правка под локом
    // порта (`updatedAt` не двигаем — паритет с прежним `saveSession`).
    let stopped = false;
    const reset = await deps.sessionManager.mutateMeta(sessionId, (meta) => {
      meta.status.cancelRequested = undefined;
      meta.status.cancelRequestedAt = undefined;
      // Осознанный «Стоп» при непустой очереди: после рестарта такую сессию не
      // автозапускаем, UI показывает баннер «Обработка остановлена».
      if (meta.pendingMessages.length > 0) {
        meta.status.queueStopped = true;
        meta.status.queueStoppedAt = nowISO();
        stopped = true;
      }
      return meta.pendingMessages.length;
    }, { touchUpdatedAt: false });
    result.pending = reset.found ? reset.value : 0;
    result.queueStopped = stopped;
    if (result.pending > 0 && stopped) {
      deps.eventBus.publish(sessionId, 'queue.stalled', { pending_count: result.pending });
    }
  };

  /** Снятие неприменённых инъекций (return в очередь) — best-effort. */
  const dropSteer = async (): Promise<void> => {
    try {
      await dropSteerInjections({
        sessionManager: deps.sessionManager,
        sessionId,
        reason: 'aborted',
        streamId: current.currentStream?.streamId,
        publishDropped: (event) => deps.eventBus.publish(sessionId, 'steer.dropped', event),
        // ADR-104 × ADR-111/ADR-113: ни ввод пользователя, ни уведомления
        // фоновых прогонов не теряем — весь остаток возвращается в очередь.
        // Автостарта нет: ход остановил пользователь, сообщение ждёт его решения
        // (видно в панели очереди).
        requeue: async (messages) => {
          return requeueMessages({
            sessionManager: deps.sessionManager,
            eventBus: deps.eventBus,
            sessionId,
            messages,
          });
        },
      });
    } catch (err) {
      if (deps.onSteerDropError) {
        deps.onSteerDropError(err);
      } else {
        console.warn(
          `[sessions] снятие очереди инъекций сессии ${sessionId} не удалось: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  const after = async (): Promise<void> => {
    await settleQueue();
    await dropSteer();
  };

  if (options?.defer) {
    // «После» уезжает за ответ (HTTP `202`): ошибка записи не должна менять
    // уже отправленный ответ — гасим её здесь и отдаём в лог/`onAfterError`.
    options.defer(async () => {
      try {
        await after();
      } catch (err) {
        if (options.onAfterError) {
          options.onAfterError(err);
        } else {
          console.warn(
            `[sessions] «после»-фаза остановки сессии ${sessionId} не удалась: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    });
    result.deferred = true;
    return result;
  }

  await after();
  return result;
}
