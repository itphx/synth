/**
 * PROP-154 (Ф2): компаратор элементов дерева (сессии/проекты/«Избранное»/«Архив»).
 *
 * Единый порядок для ВСЕХ списков дерева: «Избранное», активные
 * проекты/сессии, «Архив». Режим живёт в `userSettingsStore.treeSortMode`.
 *
 * @param mode режим сортировки (`added` | `alpha` | `updated`).
 * @param a первый элемент.
 * @param b второй элемент.
 * @param pinnedOrder порядок закреплённых id (список «Избранное» в сторе);
 *   в режиме `added` закреплённые идут в порядке списка (порядок = порядок
 *   отображения), незакреплённые — по `updated_at` DESC. В других режимах
 *   игнорируется (порядок списка «Избранного» задаёт стор, не компаратор).
 */
export type TreeSortable = { id: string; name?: string | null; updated_at?: string }

export function compareTreeItems(
  mode: 'added' | 'alpha' | 'updated',
  a: TreeSortable,
  b: TreeSortable,
  pinnedOrder?: string[],
): number {
  if (mode === 'added') {
    // Порядок списка «Избранного» (pinnedOrder) — только для элементов,
    // которые в нём есть; остальные — по updated_at DESC.
    const aPinned = pinnedOrder?.includes(a.id) ? pinnedOrder.indexOf(a.id) : -1
    const bPinned = pinnedOrder?.includes(b.id) ? pinnedOrder.indexOf(b.id) : -1
    if (aPinned !== -1 || bPinned !== -1) {
      if (aPinned === -1) return 1 // закреплённый — раньше
      if (bPinned === -1) return -1
      return aPinned - bPinned
    }
    return compareUpdatedDesc(a, b)
  }
  if (mode === 'alpha') {
    return (a.name ?? '').localeCompare(b.name ?? '', 'ru')
  }
  return compareUpdatedDesc(a, b)
}

function compareUpdatedDesc(a: TreeSortable, b: TreeSortable): number {
  const aTime = a.updated_at ?? ''
  const bTime = b.updated_at ?? ''
  if (aTime === bTime) return 0
  return aTime > bTime ? -1 : 1
}