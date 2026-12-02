/**
 * ADR-118 §4: разделение `pending_messages` на «в работе» и «ждёт».
 *
 * Правило приходит с сервера (`queue_status`), а **не** выводится из позиции:
 *  - in-flight сообщения может не быть в `pending_messages` (восстановлено
 *    после рестарта, `QueueProcessor._resumeMessage`) — тогда «первый элемент»
 *    это уже реальная строка очереди;
 *  - `reorderPendingMessages` переставляет очередь целиком — in-flight может
 *    оказаться не первым.
 *
 * Позиционный срез (`pending.slice(1)`) в обоих случаях отбрасывал **реальную**
 * строку: при единственном сообщении панель очереди исчезала целиком, а само
 * сообщение не было видно нигде (в ленте `delivery: 'queue'` не показывается).
 *
 * `starting` — элемент, взятый в работу текущим ходом (в панели не показывается:
 * он уже в ленте); `rows` — остальные, в серверном порядке.
 *
 * Модуль без зависимостей: правило нужно и компонентам (`ChatTab`,
 * `useSessionComposer`), и стору транспорта (`reconcileQueueFromApi`).
 */
export function splitQueueRows<T extends { queue_status?: string | null }>(
  pending: readonly T[] | null | undefined,
): { rows: T[]; starting: T | null } {
  let starting: T | null = null
  const rows: T[] = []
  for (const item of pending ?? []) {
    // Второй `starting` ядро не присылает; если пришлёт — не теряем его.
    if (item.queue_status === 'starting' && !starting) {
      starting = item
      continue
    }
    rows.push(item)
  }
  return { rows, starting }
}
