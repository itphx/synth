// ADR-166 §5: доступ к каталогу UI-панелей активных паков (`GET /addons/ui-catalog`).
//
// Подписывается на `packsStore` и при монтировании/смене `revision` вызывает
// `loadUiCatalog()` (single-flight стор сам схлопывает параллельные загрузки;
// при актуальном `ready` повторного запроса нет).

import { useCallback, useEffect } from 'react'

import { reconcileSingleAddonTabs } from '@/lib/addonTabs'
import { usePacksStore } from '@/stores/packsStore'

export interface UseAddonUiCatalogResult {
  /** Каталог UI-панелей (`null` — ещё не загружен). */
  catalog: ReturnType<typeof usePacksStore.getState>['uiCatalog']
  /** Псевдоним `catalog` (имя поля стора) — для однотипности с `usePacks`. */
  uiCatalog: ReturnType<typeof usePacksStore.getState>['uiCatalog']
  status: ReturnType<typeof usePacksStore.getState>['uiCatalogStatus']
  error: string | null
  /** Принудительно перечитать каталог (кнопка «Повторить»). */
  reload: () => Promise<void>
}

export function useAddonUiCatalog(): UseAddonUiCatalogResult {
  const catalog = usePacksStore((s) => s.uiCatalog)
  const status = usePacksStore((s) => s.uiCatalogStatus)
  const error = usePacksStore((s) => s.uiCatalogError)
  const revision = usePacksStore((s) => s.revision)
  const loadUiCatalog = usePacksStore((s) => s.loadUiCatalog)

  useEffect(() => {
    void loadUiCatalog()
  }, [loadUiCatalog, revision])

  // Решение владельца 2026-12-29: паки с `singleTab` держат одну вкладку
  // `addon-<pack>` — сохранённые вкладки сворачиваются после загрузки каталога
  // (идемпотентно; повторный вызов ничего не меняет).
  useEffect(() => {
    if (!catalog) return
    reconcileSingleAddonTabs(catalog)
  }, [catalog])

  const reload = useCallback(() => loadUiCatalog(true), [loadUiCatalog])

  return { catalog, uiCatalog: catalog, status, error, reload }
}
