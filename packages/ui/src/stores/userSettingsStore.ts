/**
 * PROP-154 (Ф2): per-user настройки UI — закреплённые сессии, избранные проекты,
 * режим сортировки дерева.
 *
 * Единственный источник состояния «Избранного» в UI: порядок списка = порядок
 * отображения (drag&drop — не в объёме, порядок меняется только добавлением).
 * Событие `user_settings.updated` приходит в **личный** канал пользователя
 * (transportStore) и обновляет списки здесь; если транспорта нет — списки
 * перечитываются после каждого toggle (refetch в catch).
 */

import { create } from 'zustand'
import { userSettingsApi, type UserSettingsDoc } from '@/lib/api/user-settings'

/** Режим сортировки дерева (PROP-154 Ф2): `added` — по добавлению, `alpha` — по имени, `updated` — по обновлению. */
export type TreeSortMode = 'added' | 'alpha' | 'updated'

export interface UserSettingsStore {
  pinnedSessions: string[]
  favoriteProjects: string[]
  treeSortMode: TreeSortMode
  loading: boolean
  error: string | null
  /** `GET /api/v2/user-settings` при маунте/логине. 404 старого сервера → дефолты, не падаем. */
  load: () => Promise<void>
  /** Закрепить/раскрепить сессию (в конец списка / убрать). PUT на сервер, оптимистично + refetch при ошибке. */
  togglePinnedSession: (id: string) => Promise<void>
  /** Избранное проекта (в конец списка / убрать). PUT на сервер, оптимистично + refetch при ошибке. */
  toggleFavoriteProject: (id: string) => Promise<void>
  /** Режим сортировки дерева (циклический выбор в Sidebar). PUT на сервер. */
  setTreeSortMode: (mode: TreeSortMode) => Promise<void>
  /** Событие `user_settings.updated` из личного канала (transportStore). */
  applyEvent: (payload: unknown) => void
}

export const DEFAULT_TREE_SORT_MODE: TreeSortMode = 'updated'

function isSettingsDoc(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const useUserSettingsStore = create<UserSettingsStore>((set, get) => ({
  pinnedSessions: [],
  favoriteProjects: [],
  treeSortMode: DEFAULT_TREE_SORT_MODE,
  loading: false,
  error: null,

  load: async () => {
    set({ loading: true, error: null })
    try {
      const { settings } = await userSettingsApi.getUserSettings()
      set({
        pinnedSessions: settings.pinned_sessions ?? [],
        favoriteProjects: settings.favorite_projects ?? [],
        treeSortMode: settings.tree_sort_mode ?? DEFAULT_TREE_SORT_MODE,
        loading: false,
      })
    } catch (e) {
      // 404 старого сервера (рута нет) — дефолты, не падаем: дерево живёт как раньше.
      set({ loading: false, error: (e as Error).message })
    }
  },

  togglePinnedSession: async (id) => {
    const { pinnedSessions } = get()
    const next = pinnedSessions.includes(id)
      ? pinnedSessions.filter((s) => s !== id)
      : [...pinnedSessions, id]
    set({ pinnedSessions: next, error: null })
    try {
      await userSettingsApi.putUserSettings({
        pinned_sessions: next,
        favorite_projects: get().favoriteProjects,
        tree_sort_mode: get().treeSortMode,
      })
    } catch {
      // Оптимистичная правка не сошлась с сервером — перечитываем источник истины.
      void get().load()
    }
  },

  toggleFavoriteProject: async (id) => {
    const { favoriteProjects } = get()
    const next = favoriteProjects.includes(id)
      ? favoriteProjects.filter((p) => p !== id)
      : [...favoriteProjects, id]
    set({ favoriteProjects: next, error: null })
    try {
      await userSettingsApi.putUserSettings({
        pinned_sessions: get().pinnedSessions,
        favorite_projects: next,
        tree_sort_mode: get().treeSortMode,
      })
    } catch {
      void get().load()
    }
  },

  setTreeSortMode: async (mode) => {
    set({ treeSortMode: mode, error: null })
    try {
      await userSettingsApi.putUserSettings({
        pinned_sessions: get().pinnedSessions,
        favorite_projects: get().favoriteProjects,
        tree_sort_mode: mode,
      })
    } catch {
      void get().load()
    }
  },

  applyEvent: (payload) => {
    if (!isSettingsDoc(payload)) return
    const doc = payload as {
      pinned_sessions?: string[]
      favorite_projects?: string[]
      tree_sort_mode?: TreeSortMode
    }
    set({
      pinnedSessions: doc.pinned_sessions ?? get().pinnedSessions,
      favoriteProjects: doc.favorite_projects ?? get().favoriteProjects,
      treeSortMode: doc.tree_sort_mode ?? get().treeSortMode,
    })
  },
}))