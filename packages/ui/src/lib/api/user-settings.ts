// user-settings: per-user настройки UI (PROP-154, Ф2) — объект `userSettingsApi` и его DTO.

import { BASE_URL, fetchJSON } from './base'

/** Документ per-user настроек UI (`GET/PUT /api/v2/user-settings`). */
export interface UserSettingsDoc {
  /** Закреплённые сессии — порядок списка = порядок отображения в «Избранном». */
  pinned_sessions?: string[]
  /** Избранные проекты — порядок списка = порядок отображения в «Избранном». */
  favorite_projects?: string[]
  /** Режим сортировки дерева: `added` — по добавлению, `alpha` — по имени, `updated` — по обновлению. */
  tree_sort_mode?: 'added' | 'alpha' | 'updated'
}

/** Ответ `GET /api/v2/user-settings` — всегда объект (нет записи — дефолты). */
export interface UserSettingsResponse {
  settings: UserSettingsDoc
}

export const userSettingsApi = {
  /** `GET /api/v2/user-settings` — свой документ (нет записи — дефолты, без ошибки). */
  async getUserSettings(): Promise<UserSettingsResponse> {
    return fetchJSON<UserSettingsResponse>(`${BASE_URL}/user-settings`)
  },

  /** `PUT /api/v2/user-settings` — замена списков (валидация видимости — серверная). */
  async putUserSettings(body: UserSettingsDoc): Promise<UserSettingsResponse> {
    return fetchJSON<UserSettingsResponse>(`${BASE_URL}/user-settings`, {
      method: 'PUT',
      body: JSON.stringify(body),
    })
  },
}