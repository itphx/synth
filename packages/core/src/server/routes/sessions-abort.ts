/**
 * HTTP-контур «Стопа» сессии — `POST /:id/abort`.
 *
 * Вынесен из `routes/sessions-crud.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S13: разделение по нормам размера; до шага S11 жил в
 * `routes/sessions.ts`). Под-фабрика **монтируется внутрь** приложения сессий
 * (`app.route('/', …)`) ровно на месте прежнего блока — между историей сообщений
 * и durable-метками просмотра, поэтому порядок регистрации не менялся.
 *
 * Поведение дословно прежнее: `Perf P3` — ответ `202 {status:'aborting'}` уходит
 * сразу, побочные записи «после»-фазы доезжают событиями вне ответа (`?wait=1` —
 * прежний контракт: дождаться всего и вернуть итог `200 {status:'aborted', …}`);
 * семантика «Стоп» — общий шов `sessions/turn-abort.ts` (тот же путь у
 * инстансного тула `synth_session_stop`, ADR-092), мера `activity.aborts` —
 * ADR-102; доступ решает прежний prefix-guard (инвариант 16), гибрид
 * форвардится на сторону сессии (ADR-042).
 */
import { Hono } from 'hono';
import type { ChatOrchestrator, QueueProcessorManager } from '../../index.js';
import type { EventBus } from '../../events/bus.js';
import { isRemoteRef, toLocalId } from '../../remote/aggregate.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import { sessionAxes } from '../../analytics/recorder.js';
// Семантика «Стоп» (`POST /:id/abort`) — единая реализация: тот же путь
// использует инстансный тул `synth_session_stop` (ADR-092).
import { abortSessionTurn } from '../../sessions/turn-abort.js';
// Общий минимум зависимостей под-фабрик группы — только тип (значения не
// берём: цикла «фабрика ↔ под-фабрика» нет).
import type { SessionRoutesCommonDeps } from './sessions-common.js';

/** Зависимости «Стопа» (`POST /:id/abort`). */
export interface SessionAbortRoutesDeps extends SessionRoutesCommonDeps {
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  orchestrator: ChatOrchestrator;
  /** ADR-102: сборщик `activity` (aborts); не задан → no-op. */
  analytics?: AnalyticsRecorder;
}

/**
 * «Стоп» сессии (`POST /:id/abort`). Монтируется **внутрь** приложения сессий —
 * доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionAbortRoutes(deps: SessionAbortRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    orchestrator,
    messages,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    analytics,
  } = deps;

  // POST /api/v2/sessions/:id/abort — «Стоп».
  //
  // Перф длинных сессий: ответ уходит **сразу** после «начала» остановки
  // (`202 {status:'aborting'}`) — флаг отмены, отмена стрима и `requestStop`
  // дешёвые, а «после»-фаза (снятие флага/`queueStopped`, возврат steer-инъекций
  // в очередь) — записи в документ сессии, на истории в тысячи сообщений это
  // секунды. Побочные записи доезжают событиями (`stream.cancelled`,
  // `queue.stalled`/`queue.state`/`steer.dropped`, следующий `session.updated`).
  // `?wait=1` — прежнее поведение: дождаться всего и вернуть итог
  // (`200 {status:'aborted', …}`); им пользуются те, кому нужен полный результат.
  app.post('/:id/abort', requireAuth, async (c) => {
    const id = c.req.param('id');
    // `?wait=1` — дождаться «после»-фазы (прежний контракт ответа).
    const wait = c.req.query('wait') === '1';
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const result = await remoteClient.abortSession(toLocalId(id));
        // Удалённая сторона отвечает тем же контрактом: новое ядро —
        // `{status:'aborting'}` (ответ до «после»-фазы), старое — `{status:'aborted'}`.
        const aborting = (result as { status?: unknown } | null)?.status === 'aborting';
        return c.json(result, aborting ? 202 : 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Семантика «Стоп» (флаг отмены, отмена стрима, остановка процессора, снятие
    // инъекций) — единая реализация `sessions/turn-abort.ts`: тот же путь
    // использует инстансный тул `synth_session_stop` (ADR-092), чтобы правила
    // не разошлись между HTTP и чатом.
    const result = await abortSessionTurn({
      sessionManager,
      orchestrator,
      queueManager,
      eventBus: eventBus,
    }, id, session, wait ? undefined : {
      // «После»-фаза — вне ответа и вне запроса: `setTimeout(…, 0)` гарантирует,
      // что ответ уже сформирован и отдан, а сбой записи (уже перехваченный
      // внутри) не может превратиться в 500.
      defer: (run) => { setTimeout(() => { void run(); }, 0); },
    });

    // ADR-102: мера `activity.aborts` — на осях `user`/`project` сессии.
    void analytics?.recordActivity('aborts', sessionAxes(session));

    if (!wait) return c.json({ status: 'aborting' }, 202);
    return c.json({
      status: 'aborted',
      was_running: result?.wasRunning ?? false,
      processor_stopped: result?.processorStopped ?? false,
      queue_stopped: result?.queueStopped ?? false,
      pending: result?.pending ?? 0,
    });
  });
  return app;
}
