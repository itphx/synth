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
import { parseISODate } from '@/lib/formatDate'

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

/**
 * Момент времени из ISO-метки; `null` — метки нет или она не разбирается.
 *
 * Сравнивать метки **строками** нельзя: `2026-11-29T10:00:00+05:00` и
 * `2026-11-29T06:00:00Z` — один и тот же миг, но разные строки (а разная
 * точность/суффикс `Z` ломает порядок ещё сильнее). Разбираем через
 * `parseISODate` (он же достраивает `Z` метке без зоны).
 */
function toTime(value: string | undefined): number | null {
  if (!value) return null
  const time = parseISODate(value).getTime()
  return Number.isNaN(time) ? null : time
}

/** По убыванию `updated_at`; элемент без метки — в конец, равные метки — 0 (стабильно). */
function compareUpdatedDesc(a: TreeSortable, b: TreeSortable): number {
  const aTime = toTime(a.updated_at)
  const bTime = toTime(b.updated_at)
  if (aTime === null && bTime === null) return 0
  if (aTime === null) return 1
  if (bTime === null) return -1
  if (aTime === bTime) return 0
  return aTime > bTime ? -1 : 1
}
