// PROP-145 (фаза 5e): инвентарь секретов — **чистые** правила блока «Инвентарь».
//
// Блок показывает не только то, что заведено вручную: он собирает метаданные
// обоих скоупов (инстанс + проекты). Поэтому здесь нет ни сети, ни React: только
// фильтры (вид/скоуп/авто) и сводка. Данные приносит
// `lib/vault/inventoryData.ts`, рисует `components/vault/SecretsInventory.tsx`.
//
// **Значений секретов здесь нет и быть не может**: на вход идут только
// `VaultSecretMeta` (метаданные записи).
import {
  VAULT_AUTO_CAPTURE_CREATED_BY,
  VAULT_SECRET_KINDS,
  type VaultSecretKind,
  type VaultSecretMeta,
  type VaultSecretScope,
  type VaultSecretState,
} from '@itphx/synth-shared/types'

/** Фильтр по виду записи: `all` — без отсева. */
export type InventoryKindFilter = VaultSecretKind | 'all'

/** Фильтр по скоупу записи: `all` — инстанс и проекты вместе. */
export type InventoryScopeFilter = VaultSecretScope | 'all'

/**
 * Фильтр по состоянию записи (ADR-151): `all` — любое состояние.
 *
 * Состояние приходит готовым в метаданных (`VaultSecretMeta.state`), поэтому
 * фильтр чисто клиентский и не дублирует правила сервера (`pending` → нельзя
 * использовать, `revoked` → нужен `restore`).
 */
export type InventoryStateFilter = VaultSecretState | 'all'

/** Клиентские фильтры блока «Инвентарь» (серверная фильтрация не дублируется). */
export interface InventoryFilters {
  kind: InventoryKindFilter
  scope: InventoryScopeFilter
  /** Состояние записи (ADR-151): `pending`/`active`/`expired`/`revoked`. */
  state: InventoryStateFilter
  /** Только авто-записи обфускации (`createdBy: 'system:obfuscation'`). */
  autoOnly: boolean
}

/** Начальное состояние фильтров: показываем всё. */
export const EMPTY_INVENTORY_FILTERS: InventoryFilters = {
  kind: 'all',
  scope: 'all',
  state: 'all',
  autoOnly: false,
}

/**
 * Запись создана **авто-захватом** обфускации, а не человеком (PROP-145 фаза 4b).
 * Признак один на весь UI: `createdBy` служебного автора.
 */
export function isAutoCapturedSecret(meta: Pick<VaultSecretMeta, 'createdBy'>): boolean {
  return meta.createdBy === VAULT_AUTO_CAPTURE_CREATED_BY
}

/** Проходит ли запись через клиентские фильтры (значения не участвуют). */
export function matchesInventoryFilters(
  meta: VaultSecretMeta,
  filters: InventoryFilters,
): boolean {
  if (filters.kind !== 'all' && meta.kind !== filters.kind) return false
  if (filters.scope !== 'all' && meta.scope !== filters.scope) return false
  if (filters.state !== 'all' && meta.state !== filters.state) return false
  if (filters.autoOnly && !isAutoCapturedSecret(meta)) return false
  return true
}

/** Количество записей одного вида. */
export interface InventoryKindCount {
  kind: VaultSecretKind
  count: number
}

/** Сводка инвентаря: всего, по скоупам, авто-записи и разбивка по видам. */
export interface InventorySummary {
  total: number
  instance: number
  project: number
  /** Сколько записей создано авто-захватом обфускации. */
  auto: number
  /**
   * Сколько записей ждёт значения (`pending`, ADR-151) — их нельзя
   * использовать, пока человек не впишет значение. Счётчик нужен сводке: это
   * единственный класс записей, который «есть» и одновременно не работает.
   */
  pending: number
  /** Виды с ненулевым количеством — в каноническом порядке `VAULT_SECRET_KINDS`. */
  byKind: InventoryKindCount[]
}

/**
 * Сводка по уже загруженным метаданным.
 *
 * Виды с нулём не показываются: строка «hash 0» ничего не сообщает, а список
 * видов остаётся полным в фильтре (там нули осмысленны — фильтр по виду).
 */
export function summarizeInventory(items: readonly VaultSecretMeta[]): InventorySummary {
  const counts = new Map<VaultSecretKind, number>()
  let instance = 0
  let project = 0
  let auto = 0
  let pending = 0

  for (const item of items) {
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
    if (item.scope === 'instance') instance += 1
    else project += 1
    if (isAutoCapturedSecret(item)) auto += 1
    if (item.state === 'pending') pending += 1
  }

  const byKind: InventoryKindCount[] = []
  for (const kind of VAULT_SECRET_KINDS) {
    const count = counts.get(kind) ?? 0
    if (count > 0) byKind.push({ kind, count })
  }

  return { total: items.length, instance, project, auto, pending, byKind }
}
