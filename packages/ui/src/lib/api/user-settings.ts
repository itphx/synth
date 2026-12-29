// user-settings: per-user настройки UI (PROP-154, Ф2) — объект `userSettingsApi` и его DTO.
//
// Форма на проводе — **snake_case** и одна для всех четырёх точек контракта
// (`docToWire`/`wireToDoc` в core, `server/routes/user-settings.ts`):
//   `GET/PUT /user-settings`, `POST /sessions/:id/pin`, `POST /projects/:id/favorite`
// отвечают `{ settings: { pinned_sessions, favorite_projects, tree_sort_mode } }`,
// а событие `user_settings.updated` несёт ту же форму **вложенной** в payload
// (`{ user_id, settings: {...} }`).

import { BASE_URL, fetchJSON } from './base'

/** Режим сортировки дерева: `added` — по добавлению, `alpha` — по имени, `updated` — по обновлению. */
export type UserSettingsTreeSortMode = 'added' | 'alpha' | 'updated'

/** Сторона закрепления панели аддона на рейке (ADR-166 §5): `none` — откреплено явно. */
export type AddonRailPinSide = 'left' | 'right' | 'none'

/**
 * Закрепление панели аддона на рейке (ADR-166 §5, per-user документ `user-settings`):
 * храним только ключи пака/панели и сторону — кнопки резолвятся по каталогу UI-панелей.
 */
export interface AddonRailPin {
  pack: string
  panel: string
  side: AddonRailPinSide
}

/**
 * Документ per-user настроек UI (`GET/PUT /api/v2/user-settings`) — snake_case.
 *
 * Поля опциональны осознанно: старый сервер их не отдавал вовсе, а частичный
 * ответ не должен затирать уже загруженные списки (`undefined` — «сервер не
 * сказал», значение (включая `[]`) — авторитетно).
 */
export interface UserSettingsDoc {
  /** Закреплённые сессии — порядок списка = порядок отображения в «Избранном». */
  pinned_sessions?: string[]
  /** Избранные проекты — порядок списка = порядок отображения в «Избранном». */
  favorite_projects?: string[]
  /** Режим сортировки дерева (см. {@link UserSettingsTreeSortMode}). */
  tree_sort_mode?: UserSettingsTreeSortMode
  /** ADR-166 §5: закрепления панелей аддонов на рейках (snake_case на проводе). */
  addon_rail_pins?: AddonRailPin[]
}

/**
 * Ответ `GET/PUT /api/v2/user-settings`, `POST /sessions/:id/pin` и
 * `POST /projects/:id/favorite` — всегда объект `{ settings }` (нет записи —
 * дефолты).
 */
export interface UserSettingsResponse {
  settings: UserSettingsDoc
}

export const userSettingsApi = {
  /** `GET /api/v2/user-settings` — свой документ (нет записи — дефолты, без ошибки). */
  async getUserSettings(): Promise<UserSettingsResponse> {
    return fetchJSON<UserSettingsResponse>(`${BASE_URL}/user-settings`)
  },

  /**
   * `PUT /api/v2/user-settings` — **замена** списков: отсутствующий в теле
   * список сервер записывает как пустой (валидация — на границе).
   */
  async putUserSettings(body: UserSettingsDoc): Promise<UserSettingsResponse> {
    return fetchJSON<UserSettingsResponse>(`${BASE_URL}/user-settings`, {
      method: 'PUT',
      body: JSON.stringify(body),
    })
  },
}
