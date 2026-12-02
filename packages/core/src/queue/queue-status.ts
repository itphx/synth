/**
 * ADR-118 §4: состояние элемента очереди — **единый источник истины**.
 *
 * Правило «какой элемент очереди взят в работу» нужно в двух местах:
 *  - счётчики/состояния очереди (`queueCounts` в `processor.ts`, событие
 *    `queue.state`);
 *  - DTO сессии (`server/serialize.ts`: `pending_messages[].queue_status`).
 *
 * Импортировать `server/` отсюда нельзя: `queue/processor.ts` уже импортирует
 * `server/serialize.ts`, и обратная зависимость замкнула бы цикл. Поэтому
 * правило живёт в отдельном модуле без зависимостей от `server/`.
 *
 * Почему это важно (репорт владельца): клиент определял «сообщение текущего
 * хода» **по позиции** в `pending_messages` (первый элемент) и отбрасывал его из
 * панели очереди. Ядро такой инвариант не держит:
 *  - восстановленное после рестарта in-flight сообщение обрабатывается первым,
 *    хотя его **нет** в `pendingMessages` (`QueueProcessor._resumeMessage`);
 *  - `reorderPendingMessages` переставляет очередь целиком — in-flight может
 *    оказаться не первым.
 * Итог: UI отбрасывал реальную строку очереди (при единственном сообщении
 * панель исчезала целиком). Теперь состояние элемента едет в DTO явно.
 */
import type { Message, PendingQueueStatus, Session } from '@itphx/synth-shared';

/**
 * Состояние элемента очереди (`starting` — взят в работу, `queued` — ждёт).
 *
 * Тип объявлен в `@itphx/synth-shared` (это wire-контракт DTO и `queue.state`),
 * здесь — ре-экспорт, чтобы потребители ядра не тянули два имени одного союза.
 */
export type { PendingQueueStatus };

/**
 * Ключ элемента очереди: id потока сообщения (`metadata.stream_id`), иначе `id`.
 *
 * По этому ключу клиент связывает элемент очереди с живым ходом
 * (`current_stream.stream_id`), поэтому он же — идентификатор в `queue.state.items`
 * и в `pending_messages[].queue_status`.
 */
export function queueItemId(message: Pick<Message, 'id' | 'metadata'>): string {
  return (message.metadata?.stream_id as string | undefined) || message.id;
}

/**
 * Состояния элементов очереди: ключ — {@link queueItemId}, значение —
 * `starting` (совпал с `currentStream.streamId`) либо `queued`.
 *
 * Синтетического элемента «живой стрим без сообщения в очереди» здесь **нет**:
 * карта описывает только фактические элементы `pendingMessages`. Синтетический
 * `starting` добавляет `queueCounts` — он нужен событию `queue.state`, но не DTO
 * (в DTO элемента, которого нет в очереди, тоже нет).
 */
export function pendingQueueStatuses(
  session: Pick<Session, 'pendingMessages' | 'currentStream'> | null | undefined,
): Map<string, PendingQueueStatus> {
  const startingId = session?.currentStream?.streamId;
  const statuses = new Map<string, PendingQueueStatus>();
  for (const message of session?.pendingMessages ?? []) {
    const id = queueItemId(message);
    statuses.set(id, startingId && id === startingId ? 'starting' : 'queued');
  }
  return statuses;
}
