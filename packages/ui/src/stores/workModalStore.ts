// ADR-166 §3: разовый запрос открыть рабочее окно проекта (`WorkModal`) на
// нужной вкладке — кнопка «Канбан» на рейке панелей.
//
// Отдельный runtime-стор (не персистится): `useUIStore` сохраняется в
// localStorage, а запрос — одноразовое действие; `nonce` различает повторные
// нажатия (даже на ту же вкладку `board`, когда пользователь уже переключался
// внутри окна).

import { create } from 'zustand'

/** Вкладка рабочего окна проекта (`WorkModal`). */
export type WorkModalTab = 'board' | 'todos' | 'journal' | 'invariants' | 'stats'

/** Запрос открытия окна: вкладка + номер нажатия. */
export interface WorkModalRequest {
  tab: WorkModalTab
  nonce: number
}

interface WorkModalStore {
  request: WorkModalRequest | null
  /** Запросить открытие окна на вкладке (nonce растёт на каждом вызове). */
  requestWorkModal: (tab: WorkModalTab) => void
  /** Сбросить запрос (тесты/перемонтирование). */
  resetRequest: () => void
}

export const useWorkModalStore = create<WorkModalStore>((set) => ({
  request: null,
  requestWorkModal: (tab) =>
    set((state) => ({
      request: { tab, nonce: (state.request?.nonce ?? 0) + 1 },
    })),
  resetRequest: () => set({ request: null }),
}))
