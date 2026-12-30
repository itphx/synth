// Кэш результата проверки доступности панели аддона (мерцание «Проверка
// доступности аддона…» при переключении секций/вкладок).
//
// CenterPanel держит вкладки `addon-panel` смонтированными (keep-alive), но
// переключение секции/раскладки всё равно размонтирует `AddonPanelTab`, и при
// возврате он заново проходил `phase='checking'`: надпись мелькала, содержимое
// пропадало, iframe перезагружался. Поэтому успешная проверка запоминается по
// ключу (`пак|configured|панель|путь|скоуп|проект|сессия`): следующее
// монтирование сразу рисует iframe, а проверка идёт фоном (не возвращая UI в
// `checking`; ошибка фоновой проверки — `error`).
//
// Кэшируется только `ready`: ошибки не запоминаются (следующий показ обязан
// проверить заново). Инвалидация — TTL (`ADDON_READY_CACHE_TTL_MS`) и смена
// каталога UI-панелей (`syncAddonCheckCatalog` — перечитанный `ui-catalog`).

/** Сколько живёт запись кэша (мс): дольше — панель проверяется с ожиданием. */
export const ADDON_READY_CACHE_TTL_MS = 5 * 60_000

/** `key` → момент успешной проверки (мс). Только `ready`, ошибок здесь нет. */
const readyAt = new Map<string, number>()

/** Известна ли готовая панель по ключу проверки (с учётом TTL). */
export function isAddonCheckReady(key: string, now: number = Date.now()): boolean {
  const ts = readyAt.get(key)
  if (ts === undefined) return false
  if (now - ts > ADDON_READY_CACHE_TTL_MS) {
    readyAt.delete(key)
    return false
  }
  return true
}

/** Запомнить успешную проверку панели. */
export function markAddonCheckReady(key: string, now: number = Date.now()): void {
  readyAt.set(key, now)
}

/** Проверка не удалась — запись снимается (следующий показ проверит заново). */
export function markAddonCheckFailed(key: string): void {
  readyAt.delete(key)
}

/** Сбросить кэш целиком (перечитанный каталог UI-панелей, ручной reload). */
export function invalidateAddonCheckCache(): void {
  readyAt.clear()
}

/**
 * Следить за сменой каталога UI-панелей: **новый** объект каталога (каталог
 * перечитан — `reload`/`packs.updated`) инвалидирует кэш, тот же самый — нет
 * (иначе монтирование вкладки после переключения секции теряло бы кэш).
 */
let lastCatalog: unknown = undefined

export function syncAddonCheckCatalog(catalog: unknown): void {
  if (catalog === undefined) return
  if (catalog === lastCatalog) return
  const first = lastCatalog === undefined
  lastCatalog = catalog
  // Первый увиденный каталог сбрасывать нечего (кэш ещё пуст/от прошлых данных).
  if (!first) readyAt.clear()
}

/** Только для тестов: забыть наблюдённый каталог вместе с кэшем. */
export function resetAddonCheckCache(): void {
  readyAt.clear()
  lastCatalog = undefined
}
