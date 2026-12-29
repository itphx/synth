/**
 * PROP-154 (Ф2): per-user настройки UI — закреплённые сессии, избранные проекты,
 * режим сортировки дерева, закрепления панелей аддонов на рейках (ADR-166 §5).
 *
 * Единственный источник состояния «Избранного» в UI: порядок списка = порядок
 * отображения (drag&drop — не в объёме, порядок меняется только добавлением).
 *
 * Контракт сервера (все точки — `{ settings: { pinned_sessions, favorite_projects,
 * tree_sort_mode, addon_rail_pins } }`, snake_case): `GET/PUT /user-settings`,
 * `POST /sessions/:id/pin`, `POST /projects/:id/favorite`. Toggle закрепа идёт
 * **своим** рутом (ответ — уже готовый документ, применяем целиком), а не
 * полным `PUT`: иначе две вкладки одного пользователя затирали бы списки друг
 * друга (PUT — замена).
 *
 * Событие `user_settings.updated` приходит в **личный** канал пользователя
 * (transportStore) и несёт ту же форму **вложенной**: `{ user_id, settings: {...} }`.
 * Если транспорта нет — состояние берётся из ответа toggle, при ошибке — refetch.
 */

import { create } from 'zustand'
import { synthApi } from '@/lib/api/synthApi'
import type {
  AddonRailPin,
  AddonRailPinSide,
  UserSettingsDoc,
  UserSettingsTreeSortMode,
} from '@/lib/api/user-settings'

/** Режим сортировки дерева (PROP-154 Ф2): `added` — по добавлению, `alpha` — по имени, `updated` — по обновлению. */
export type TreeSortMode = UserSettingsTreeSortMode
export type { AddonRailPin, AddonRailPinSide }

export interface UserSettingsStore {
  pinnedSessions: string[]
  favoriteProjects: string[]
  treeSortMode: TreeSortMode
  /** ADR-166 §5: закрепления панелей аддонов на рейках (ключ `{pack, panel}` → `side`). */
  addonRailPins: AddonRailPin[]
  loading: boolean
  error: string | null
  /** `GET /api/v2/user-settings` при маунте/логине. 404 старого сервера → дефолты, не падаем. */
  load: () => Promise<void>
  /**
   * Закрепить/раскрепить сессию (`POST /sessions/:id/pin {pinned}`): в конец
   * списка / убрать. Оптимистично, ответ-документ применяется целиком, при
   * ошибке — откат к предыдущему состоянию и refetch источника истины.
   */
  togglePinnedSession: (id: string) => Promise<void>
  /** Избранное проекта (`POST /projects/:id/favorite {favorite}`); семантика — как у `togglePinnedSession`. */
  toggleFavoriteProject: (id: string) => Promise<void>
  /** Режим сортировки дерева (циклический выбор в Sidebar). `PUT /user-settings` с текущими списками. */
  setTreeSortMode: (mode: TreeSortMode) => Promise<void>
  /**
   * ADR-166 §5: закрепить панель аддона за стороной рейки (`left`/`right`) или
   * открепить (`none`). Оптимистично, затем `PUT /user-settings` полным
   * документом; при ошибке — откат и `load()`.
   */
  setAddonRailPin: (pack: string, panel: string, side: AddonRailPinSide) => Promise<void>
  /** Событие `user_settings.updated` из личного канала (transportStore): читает **вложенный** `settings`. */
  applyEvent: (payload: unknown) => void
}

export const DEFAULT_TREE_SORT_MODE: TreeSortMode = 'updated'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Вложенный документ настроек: у события форма `{ user_id, settings: {...} }`,
 * у HTTP-ответа — `{ settings: {...} }`. Верхний уровень — не документ: читать
 * его напрямую значило бы не увидеть ни одного поля (дефект ревью PROP-154).
 */
function readSettingsDoc(payload: unknown): UserSettingsDoc | null {
  if (!isRecord(payload)) return null
  const settings = payload.settings
  if (!isRecord(settings)) return null
  return settings as UserSettingsDoc
}

/** Только массивы строк — остальное считаем «сервер не сказал» (не затираем). */
function readList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((item): item is string => typeof item === 'string')
}

function readSortMode(value: unknown): TreeSortMode | null {
  return value === 'added' || value === 'alpha' || value === 'updated' ? value : null
}

function readPinSide(value: unknown): AddonRailPinSide | null {
  return value === 'left' || value === 'right' || value === 'none' ? value : null
}

/**
 * Пины панелей аддонов из wire-поля: не массив — «сервер не сказал» (`null`,
 * прежнее значение не затирается); невалидные элементы отбрасываются.
 */
function readPins(value: unknown): AddonRailPin[] | null {
  if (!Array.isArray(value)) return null
  const pins: AddonRailPin[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const pack = item.pack
    const panel = item.panel
    const side = readPinSide(item.side)
    if (typeof pack !== 'string' || pack === '' || typeof panel !== 'string' || panel === '' || !side) {
      continue
    }
    pins.push({ pack, panel, side })
  }
  return pins
}

/**
 * Сторона рейки для панели аддона: запись в пинах — авторитетна (включая
 * `none`); панели без записи — `left` (решение владельца: при установке аддона
 * его панели появляются на левой рейке, ADR-166 §5).
 */
export function resolveAddonRailSide(
  pins: readonly AddonRailPin[],
  pack: string,
  panel: string,
): AddonRailPinSide {
  const pin = pins.find((entry) => entry.pack === pack && entry.panel === panel)
  return pin?.side ?? 'left'
}

/** Записать сторону панели в список пинов (замена существующей записи, порядок сохраняется). */
function withPin(
  pins: readonly AddonRailPin[],
  pack: string,
  panel: string,
  side: AddonRailPinSide,
): AddonRailPin[] {
  const index = pins.findIndex((entry) => entry.pack === pack && entry.panel === panel)
  if (index < 0) return [...pins, { pack, panel, side }]
  return pins.map((entry, i) => (i === index ? { pack, panel, side } : entry))
}

export const useUserSettingsStore = create<UserSettingsStore>((set, get) => {
  /**
   * Применить документ с сервера: поле есть — авторитетно (включая пустой
   * список), поля нет — прежнее значение (старый сервер/частичный ответ).
   */
  const applySettings = (doc: UserSettingsDoc) => {
    const pinned = readList(doc.pinned_sessions)
    const favorites = readList(doc.favorite_projects)
    const sortMode = readSortMode(doc.tree_sort_mode)
    const pins = readPins(doc.addon_rail_pins)
    set((state) => ({
      pinnedSessions: pinned ?? state.pinnedSessions,
      favoriteProjects: favorites ?? state.favoriteProjects,
      treeSortMode: sortMode ?? state.treeSortMode,
      addonRailPins: pins ?? state.addonRailPins,
    }))
  }

  return {
    pinnedSessions: [],
    favoriteProjects: [],
    treeSortMode: DEFAULT_TREE_SORT_MODE,
    addonRailPins: [],
    loading: false,
    error: null,

    load: async () => {
      set({ loading: true, error: null })
      try {
        const { settings } = await synthApi.getUserSettings()
        set((state) => ({
          pinnedSessions: readList(settings.pinned_sessions) ?? [],
          favoriteProjects: readList(settings.favorite_projects) ?? [],
          treeSortMode: readSortMode(settings.tree_sort_mode) ?? DEFAULT_TREE_SORT_MODE,
          // Поле отсутствует (старый сервер) — прежние пины не затираем.
          addonRailPins: readPins(settings.addon_rail_pins) ?? state.addonRailPins,
          loading: false,
        }))
      } catch (e) {
        // 404 старого сервера (рута нет) — дефолты, не падаем: дерево живёт как раньше.
        set({ loading: false, error: (e as Error).message })
      }
    },

    togglePinnedSession: async (id) => {
      const prev = get().pinnedSessions
      const pinned = !prev.includes(id)
      // Оптимистичное состояние: булавка в дереве реагирует сразу.
      set({
        pinnedSessions: pinned ? [...prev, id] : prev.filter((s) => s !== id),
        error: null,
      })
      try {
        const { settings } = await synthApi.pinSession(id, pinned)
        applySettings(settings)
      } catch (e) {
        // Откат оптимистичной правки + перечитывание источника истины.
        set({ pinnedSessions: prev, error: (e as Error).message })
        void get().load()
      }
    },

    toggleFavoriteProject: async (id) => {
      const prev = get().favoriteProjects
      const favorite = !prev.includes(id)
      set({
        favoriteProjects: favorite ? [...prev, id] : prev.filter((p) => p !== id),
        error: null,
      })
      try {
        const { settings } = await synthApi.favoriteProject(id, favorite)
        applySettings(settings)
      } catch (e) {
        set({ favoriteProjects: prev, error: (e as Error).message })
        void get().load()
      }
    },

    setTreeSortMode: async (mode) => {
      const prev = get().treeSortMode
      set({ treeSortMode: mode, error: null })
      try {
        // Режим живёт в том же документе: уходит полной заменой вместе со списками и пинами.
        const { settings } = await synthApi.putUserSettings({
          pinned_sessions: get().pinnedSessions,
          favorite_projects: get().favoriteProjects,
          tree_sort_mode: mode,
          addon_rail_pins: get().addonRailPins,
        })
        applySettings(settings)
      } catch (e) {
        set({ treeSortMode: prev, error: (e as Error).message })
        void get().load()
      }
    },

    setAddonRailPin: async (pack, panel, side) => {
      const prev = get().addonRailPins
      const next = withPin(prev, pack, panel, side)
      // Оптимистичное состояние: кнопка на рейке переезжает сразу.
      set({ addonRailPins: next, error: null })
      try {
        const doc: UserSettingsDoc = {
          pinned_sessions: get().pinnedSessions,
          favorite_projects: get().favoriteProjects,
          tree_sort_mode: get().treeSortMode,
          addon_rail_pins: next,
        }
        const { settings } = await synthApi.putUserSettings(doc)
        applySettings(settings)
      } catch (e) {
        set({ addonRailPins: prev, error: (e as Error).message })
        void get().load()
      }
    },

    applyEvent: (payload) => {
      const doc = readSettingsDoc(payload)
      if (doc) applySettings(doc)
    },
  }
})
