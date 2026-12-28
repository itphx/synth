// Реестр установленных пакетов расширений (PROP-165 §3: UI-панели аддонов).
//
// Вкладке `addon-panel` (и её иконке в таб-стрипе) нужен реестр паков:
// `provides.ui.panels` (подпись/иконка/путь/скоуп) и `uiBaseUrl` — адрес
// стенда UI аддона. Реестр — ресурс инстанса, поэтому стор один на клиент и
// перечитывается по событию шины `packs.updated` (`applyEvent` поднимает
// `revision` и сбрасывает готовность; следующий потребитель перечитает).

import { create } from 'zustand'

import { synthApi, type PackInstallation } from '@/lib/api/synthApi'

/** Состояние загрузки реестра паков. */
export type PacksStatus = 'idle' | 'loading' | 'ready' | 'error'

interface PacksStore {
  /** Установленные паки (`null` — ещё не загружены). */
  packs: PackInstallation[] | null
  /** Статус загрузки (`ready` — реестр актуален). */
  status: PacksStatus
  /** Текст последней ошибки загрузки. */
  error: string | null
  /** Счётчик изменений реестра (событие шины `packs.updated`). */
  revision: number
  /**
   * Загрузить реестр. Single-flight: параллельные вызовы получают один запрос;
   * при `status === 'ready'` и `force !== true` повторное чтение не делается.
   */
  load: (force?: boolean) => Promise<void>
  /** Реестр изменился на сервере — поднять `revision` и сбросить готовность. */
  applyEvent: () => void
}

/** Текущий запрос загрузки (single-flight). */
let inFlight: Promise<void> | null = null
/** Во время загрузки пришёл запрос на перечитывание (force/событие). */
let reloadRequested = false

export const usePacksStore = create<PacksStore>((set, get) => ({
  packs: null,
  status: 'idle',
  error: null,
  revision: 0,

  load: async (force = false) => {
    if (inFlight) {
      if (force) reloadRequested = true
      return inFlight
    }
    if (!force && get().status === 'ready') return

    const run = async (): Promise<void> => {
      do {
        reloadRequested = false
        const revAtStart = get().revision
        set({ status: 'loading', error: null })
        try {
          const packs = await synthApi.getPacks()
          // Событие `packs.updated` во время запроса: данные могут быть
          // устаревшими — оставляем `idle` и перечитываем (latest-wins).
          const changed = get().revision !== revAtStart
          set({ packs, status: changed ? 'idle' : 'ready', error: null })
          if (changed) reloadRequested = true
        } catch (err) {
          set({
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          })
        }
      } while (reloadRequested)
    }

    const promise = run().finally(() => {
      if (inFlight === promise) inFlight = null
    })
    inFlight = promise
    return promise
  },

  applyEvent: () =>
    set((s) => ({
      revision: s.revision + 1,
      // Реестр устарел: следующий потребитель (хук `usePacks`) перечитает его
      // по смене `revision`.
      status: s.status === 'loading' ? s.status : 'idle',
    })),
}))
