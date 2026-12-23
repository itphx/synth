/**
 * Разбор `queue.state.items` (ADR-118 §4) — вынесено из `transport/queue.ts`
 * (ADR-095: бюджет размера файла). `queue.ts` реэкспортирует функцию —
 * публичная поверхность модуля не менялась.
 */

import type { QueueStateItem } from '../queueTypes'
import { asNonEmptyString } from './primitives'

/**
 * ADR-118 §4: `queue.state.items` — статусы элементов очереди без текста/автора.
 * Валидируем defensive: только объекты с непустым `id`, статус — из набора
 * (`queued`|`starting`), остальные элементы отбрасываются.
 *
 * `id` — идентификатор **элемента очереди** (`Message.id`, как
 * `pending_messages[].id`): по нему строка панели находит свой статус.
 * `streamId` (поток) — **второй адрес** той же строки, по нему её снимает
 * `stream.start`; здесь он читается как уточнение адреса (событие может обогнать
 * ответ API, из которого поток берётся, — `pending_messages[].metadata`).
 * У старого ядра поля нет вовсе (`streamId` не приходит, в `id` лежит
 * `stream_id`) — строка остаётся с тем адресом, что уже известен.
 */
export function extractQueueItems(raw: unknown): QueueStateItem[] {
  if (!Array.isArray(raw)) return []
  const items: QueueStateItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const id = asNonEmptyString(item.id)
    if (!id) continue
    const status = item.status === 'starting' ? 'starting' : item.status === 'queued' ? 'queued' : undefined
    const streamId = asNonEmptyString(item.streamId)
    items.push({
      id,
      ...(streamId ? { streamId } : {}),
      ...(status ? { status } : {}),
      // Синтетический элемент (живой стрим без сообщения в очереди) — не строка
      // панели: помечаем, чтобы `setQueueItems` его пропустил.
      ...(item.synthetic === true ? { synthetic: true as const } : {}),
    })
  }
  return items
}
