// PROP-165 §3: доступ к реестру установленных пакетов расширений.
//
// Подписывается на `packsStore` и при монтировании/смене `revision` вызывает
// `load()` (single-flight стор сам схлопывает параллельные загрузки; при
// актуальном `ready` повторного запроса нет).

import { useCallback, useEffect } from 'react'

import { usePacksStore } from '@/stores/packsStore'

export interface UsePacksResult {
  packs: ReturnType<typeof usePacksStore.getState>['packs']
  status: ReturnType<typeof usePacksStore.getState>['status']
  error: string | null
  /** Принудительно перечитать реестр (кнопка «Повторить»/после мутации). */
  reload: () => Promise<void>
}

export function usePacks(): UsePacksResult {
  const packs = usePacksStore((s) => s.packs)
  const status = usePacksStore((s) => s.status)
  const error = usePacksStore((s) => s.error)
  const revision = usePacksStore((s) => s.revision)
  const load = usePacksStore((s) => s.load)

  useEffect(() => {
    void load()
  }, [load, revision])

  const reload = useCallback(() => load(true), [load])

  return { packs, status, error, reload }
}
