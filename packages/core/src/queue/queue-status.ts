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
 * Идентификатор **потока** сообщения очереди (`metadata.stream_id`), иначе `id`.
 *
 * По нему считается состояние элемента (`queue_status` в DTO и `streamId` в
 * `queue.state.items`), и он же сравнивается с `current_stream.stream_id`.
 *
 * Идентификатором **элемента очереди** (id строки панели) он **не** является —
 * это `Message.id` (`pending_messages[].id`, `queue.returned.ids`). Имя прежнее
 * (`queueItemId`) и было путаницей, которая и породила дефект: у служебных
 * сообщений (`background_run_result`) `id` свой, а `stream_id` выдаётся отдельно,
 * и подмена одного другим рвала сопоставление строки панели со статусом.
 */
export function queueStreamId(message: Pick<Message, 'id' | 'metadata'>): string {
  return (message.metadata?.stream_id as string | undefined) || message.id;
}

/**
 * Состояния элементов очереди: ключ — {@link queueStreamId}, значение —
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
    const id = queueStreamId(message);
    statuses.set(id, startingId && id === startingId ? 'starting' : 'queued');
  }
  return statuses;
}
