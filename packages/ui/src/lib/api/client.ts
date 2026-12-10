import { createTimeoutSignal, readRetryAfterSeconds } from './base'
import { handleUnauthorized } from './unauthorized'

export interface User {
  id: string
  username: string
  email: string | null
  roles: string[]
  /**
   * ADR-140 Ф2: снимок групп IdP на момент логина (claim `groups`,
   * отфильтрованный allowlist'ом `auth.oidc.groups.allow`).
   *
   * На права влияет **только** через `resolveProjectAccess` (гранты по
   * группам); само поле — пассивный снимок, не источник прав. Отсутствие
   * поля — групп нет (fail-closed).
   */
  groups?: string[]
  preferred_language?: string
  team_role?: string
  notes?: string
  created_at?: string
  interview_completed?: boolean
}

export interface UserPreferences {
  locale?: 'en' | 'ru'
  themeMode?: 'system' | 'light' | 'dark'
  theme?: string
  transportMode?: 'auto' | 'ws' | 'sse'
  avatar?: string | null
  favoriteModels?: string[]
  recentModels?: string[]
  intermediateTextDisplay?: 'inline' | 'bottom'
  uiScaleMobile?: number | null
  uiScaleDesktop?: number | null
  /** Вид ленты чата (личный выбор в профиле / серверное умолчание). */
  chatViewMode?: 'detailed' | 'feed' | null
  /** Плотность ленты чата (личный выбор в профиле / серверное умолчание). */
  chatDensity?: 'normal' | 'compact' | null
  /** Рендер сообщений пользователя: markdown-разметка или текст как набран. */
  userMessageMarkdown?: 'markdown' | 'plain' | null
  /** Режим рендера диаграмм Mermaid: SVG, текст (ASCII) или только код. */
  mermaidRenderingMode?: 'svg' | 'ascii' | 'off' | null
  /** Личный масштаб области чата (одно значение; клампится по устройству). */
  chatScale?: number | null
  /** Серверное умолчание масштаба области чата для мобильных. */
  chatScaleMobile?: number | null
  /** Серверное умолчание масштаба области чата для десктопа. */
  chatScaleDesktop?: number | null
  [key: string]: unknown
}

export interface Profile extends User {
  team_roles?: string[]
  is_active?: boolean
  preferences?: UserPreferences
  display_name?: string | null
  phone?: string | null
  created_at?: string
  updated_at?: string
  last_login?: string | null
}

export interface AuthStatus {
  oidc_enabled: boolean
  debug_mode: boolean
  authenticated: boolean
  /** Тип развёртывания: 'standalone' (synth-core) | 'managed' (synth-backend). Runtime-детекция. */
  deployment?: DeploymentKind
  user: User | null
}

/** Тип развёртывания сервера. 'standalone' — synth-core (имеет /api/v2/hybrid/status). */
export type DeploymentKind = 'standalone' | 'managed'

export interface AuthUsers {
  users: Array<{
    id: string
    username: string
  }>
}

export interface SPALoginRequest {
  api_key: string
  username?: string
}

export interface SPALoginResponse {
  deployment?: DeploymentKind
  user: User
  token: string
}

/** Ответ POST /auth/login (парольный runtime-вход в гибридном режиме). */
export interface PasswordLoginResponse {
  deployment?: DeploymentKind
  user?: User
  token?: string
}

const BASE_URL = '/auth'

/** Дедлайн `/auth/status`: недоступный сервер не должен держать спиннер минутами. */
const AUTH_STATUS_TIMEOUT_MS = 8_000
const DEFAULT_AUTH_TIMEOUT_MS = 15_000

interface AuthFetchOptions extends RequestInit {
  timeoutMs?: number
}

async function fetchJSON<T>(url: string, options: AuthFetchOptions = {}): Promise<T> {
  const { timeoutMs = DEFAULT_AUTH_TIMEOUT_MS, ...init } = options
  const { signal, cleanup } = createTimeoutSignal(timeoutMs)
  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...init.headers,
      },
      signal,
    })
  } finally {
    cleanup()
  }
  if (!response.ok) {
    // 401 в `/auth/*` — та же истёкшая сессия (кроме входа/выхода/пробера
    // `auth/status`: их `401` означает другое, см. `lib/api/sessionPulse.ts`).
    if (response.status === 401) handleUnauthorized(url)
    const body = await response.json().catch(() => ({}))
    const payload = body as { error?: { message?: string; code?: string }; detail?: string }
    // Машинный код/статус нужны вызывающему (форма входа различает «сервер
    // недоступен» и «неверный пароль») — прикрепляем как у `lib/api/base.ts`.
    const error = new Error(
      payload.error?.message || payload.detail || `HTTP ${response.status}`,
    ) as Error & { status?: number; code?: string; retryAfterSeconds?: number | null }
    error.status = response.status
    if (payload.error?.code) error.code = payload.error.code
    // `429 RATE_LIMITED` объясняет паузу только вместе с `Retry-After`; форма
    // входа по нему показывает обратный отсчёт и блокирует повторную отправку.
    error.retryAfterSeconds = readRetryAfterSeconds(response)
    throw error
  }
  return response.json()
}

export const api = {
  async getStatus(): Promise<AuthStatus> {
    return fetchJSON<AuthStatus>(`${BASE_URL}/status`, { timeoutMs: AUTH_STATUS_TIMEOUT_MS })
  },

  async getUsers(): Promise<AuthUsers> {
    return fetchJSON<AuthUsers>(`${BASE_URL}/users`)
  },

  async spaLogin(request: SPALoginRequest): Promise<SPALoginResponse> {
    return fetchJSON<SPALoginResponse>(`${BASE_URL}/spa-login`, {
      method: 'POST',
      body: JSON.stringify(request),
    })
  },

  async loginWithPassword(
    server: string | undefined,
    username: string,
    password: string,
  ): Promise<PasswordLoginResponse> {
    return fetchJSON<PasswordLoginResponse>(`${BASE_URL}/login`, {
      method: 'POST',
      body: JSON.stringify({ server: server || undefined, username, password }),
    })
  },

  async logout(): Promise<void> {
    // Best-effort: выход не должен «висеть» из-за недоступного сервера —
    // локальное состояние сбрасывает вызывающий, ошибку/таймаут глушим.
    const { signal, cleanup } = createTimeoutSignal(5_000)
    try {
      await fetch(`${BASE_URL}/logout`, {
        method: 'POST',
        credentials: 'include',
        signal,
      })
    } catch {
      // сервер недоступен — cookie протухнет сама, локальный выход уже произошёл
    } finally {
      cleanup()
    }
  },

  async getMe(): Promise<User> {
    return fetchJSON<User>(`${BASE_URL}/me`)
  },

  async getSession(): Promise<SPALoginResponse> {
    return fetchJSON<SPALoginResponse>(`${BASE_URL}/session`)
  },

  async getProfile(): Promise<Profile> {
    return fetchJSON<Profile>(`${BASE_URL}/profile`)
  },

  async updateProfile(data: Partial<Profile>): Promise<Profile> {
    const res = await fetchJSON<{ status: string; profile: Profile }>(`${BASE_URL}/profile`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
    return res.profile
  },

  async updatePreferences(data: Partial<UserPreferences>): Promise<{ status: string; preferences: UserPreferences }> {
    return fetchJSON<{ status: string; preferences: UserPreferences }>(`${BASE_URL}/profile/preferences`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  },

  async deletePreferences(): Promise<{ status: string; preferences: UserPreferences }> {
    return fetchJSON<{ status: string; preferences: UserPreferences }>(`${BASE_URL}/profile/preferences`, {
      method: 'DELETE',
    })
  },

  async getDefaults(): Promise<UserPreferences> {
    return fetchJSON<UserPreferences>(`${BASE_URL}/defaults`)
  },

  async updateDefaults(data: Partial<UserPreferences>): Promise<{ status: string; defaults: UserPreferences }> {
    return fetchJSON<{ status: string; defaults: UserPreferences }>(`${BASE_URL}/defaults`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  },

  async getLocales(): Promise<{ locales: Array<{ code: string; name: string; native_name: string }>; default: string }> {
    return fetchJSON<{ locales: Array<{ code: string; name: string; native_name: string }>; default: string }>(`${BASE_URL}/locales`)
  },
}