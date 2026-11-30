// auth-session: время жизни cookie-сессии инстанса (`auth.sessionMaxAgeMinutes`),
// в минутах.
//
// `GET/PUT/DELETE /api/v2/settings/auth`: чтение, runtime-override
// (применяется к новым логинам сразу, без рестарта) и сброс к env/config/default.
// При env-фиксации сервер отвечает 409 `ENV_LOCKED`.

import { BASE_URL, fetchJSON } from './base'

/** Источник эффективного значения (env > runtime > config > default). */
export type AuthSessionSource = 'env' | 'runtime' | 'config' | 'default'

export interface AuthSessionSettings {
  /** Эффективное время жизни cookie-сессии, минут. */
  sessionMaxAgeMinutes: number
  /** Сохранённое runtime-значение (`null` — не задано). */
  saved: number | null
  /** База без runtime/env. */
  defaults: number
  source: AuthSessionSource
  envLocked: boolean
  restartRequired: boolean
}

const SOURCES: readonly AuthSessionSource[] = ['env', 'runtime', 'config', 'default']

function isSource(value: unknown): value is AuthSessionSource {
  return typeof value === 'string' && (SOURCES as readonly string[]).includes(value)
}

function isMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function normalize(raw: unknown): AuthSessionSettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const value = isMinutes(body.sessionMaxAgeMinutes) ? body.sessionMaxAgeMinutes : 1440
  return {
    sessionMaxAgeMinutes: value,
    saved: isMinutes(body.saved) ? body.saved : null,
    defaults: isMinutes(body.defaults) ? body.defaults : 1440,
    source: isSource(body.source) ? body.source : 'default',
    envLocked: body.envLocked === true,
    restartRequired: body.restartRequired === true,
  }
}

export const authSessionApi = {
  async getAuthSession(): Promise<AuthSessionSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/auth`)
    return normalize(raw)
  },

  async setAuthSession(sessionMaxAgeMinutes: number): Promise<AuthSessionSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/auth`, {
      method: 'PUT',
      body: JSON.stringify({ sessionMaxAgeMinutes }),
    })
    return normalize(raw)
  },

  async resetAuthSession(): Promise<AuthSessionSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/auth`, {
      method: 'DELETE',
    })
    return normalize(raw)
  },
}
