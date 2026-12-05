/**
 * «Продолжить работу» — **один шов** для двух кнопок: «Повторить» (красный
 * баннер ошибки) и «Продолжить» (жёлтый баннер остановленной очереди).
 *
 * Почему один шов (решение владельца 2026-12-05): обе кнопки означают одно —
 * «работа должна идти дальше». Пока логика жила в двух роутах, они расходились:
 * `recovery/retry` продолжал упавший ход, но **не снимал** маркер остановки
 * очереди (жёлтый баннер продолжал висеть с «Продолжить»), а `queue/resume`
 * снимал маркер, но запускал **очередь**, оставляя упавший ход без ответа.
 * Человек видел два баннера, нажимал любую кнопку и получал разные последствия.
 *
 * Порядок (он же приоритет работы):
 *   1. снять маркер осознанной остановки (`queueStopped`) — это явное действие
 *      человека, автоматика ставит маркер только чтобы очередь не поднялась
 *      сама; сводка публикуется сразу (инвариант 27 — маркер виден в дереве);
 *   2. незавершённый in-flight ход (сообщение уже в истории) — продолжаем его
 *      как resume, иначе сообщение материализуется повторно;
 *   3. терминально упавший ход — продолжаем **тот же** ход с точки обрыва
 *      (шаги и их tool-результаты остаются в контексте, второй реплики нет);
 *   4. иначе — обычный запуск процессора очереди;
 *   5. продолжать нечего — `nothing_to_resume`.
 *
 * Решение «запускать ли» остаётся у вызывающего (он проверяет занятость и
 * дочерние сессии), шов делает исполнение одинаковым.
 */
import type { SessionManager } from './manager.js';
import type { QueueProcessorManager, ProcessMessageFn } from '../queue/processor.js';
import type { EventBus } from '../events/bus.js';
import { publishSessionSummary } from './session-events.js';

/** Зависимости шва «продолжить работу». */
export interface ContinueWorkDeps {
  sessionManager: SessionManager;
  queueManager: QueueProcessorManager;
  eventBus: EventBus;
  processMessage: ProcessMessageFn;
}

/** Исход «продолжить работу» — то, что роуты отдают клиенту. */
export type ContinueWorkResult =
  | { status: 'resumed'; streamId: string | null }
  | { status: 'retried'; messageId: string | null; streamId: string | null }
  | { status: 'queued' }
  | { status: 'nothing_to_resume' };

/**
 * Продолжить работу сессии: снять остановку очереди и запустить то, что ждёт.
 *
 * Идемпотентно по смыслу: повторный вызов при уже идущем ходе ничего не
 * ломает (вызывающий отсекает занятую сессию до вызова — `409 LOCKED`).
 */
export async function continueWork(
  deps: ContinueWorkDeps,
  sessionId: string,
): Promise<ContinueWorkResult> {
  const { sessionManager, queueManager, eventBus, processMessage } = deps;

  // 1. Явное действие человека снимает осознанную остановку очереди. Сводка —
  // сразу: `queue_stopped` виден в дереве (тон/точка), без неё клиент держал бы
  // «требуется действие» уже после возобновления.
  const cleared = await sessionManager.mutateMeta(sessionId, (meta) => {
    const changed = meta.status.queueStopped !== undefined;
    meta.status.queueStopped = undefined;
    meta.status.queueStoppedAt = undefined;
    return changed;
  }, { touchUpdatedAt: false });
  if (cleared.found && cleared.value) {
    await publishSessionSummary(eventBus, sessionManager, sessionId);
  }

  // 2. Незавершённый in-flight ход (сообщение уже в истории).
  const resume = await sessionManager.takePendingInFlight(sessionId);
  if (resume) {
    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
      resumeMessage: resume,
    });
    return {
      status: 'resumed',
      streamId: (resume.metadata?.stream_id as string | undefined) ?? null,
    };
  }

  // 3. Терминально упавший ход — продолжаем тот же ход с точки обрыва.
  const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
  if (retried) {
    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
      resumeMessage: retried,
    });
    return {
      status: 'retried',
      messageId: retried.id ?? null,
      streamId: (retried.metadata?.stream_id as string | undefined) ?? null,
    };
  }

  // 4. Очередь без активного хода — обычный запуск процессора.
  const meta = await sessionManager.getSessionMeta(sessionId);
  if (meta && meta.pendingMessages.length > 0) {
    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage);
    return { status: 'queued' };
  }

  return { status: 'nothing_to_resume' };
}
