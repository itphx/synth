import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * B2 (репорт владельца): при истёкшей cookie-сессии UI продолжал «частично
 * работать» — события по WS обновляли список сессий, а REST отвечал `401`,
 * и формы входа не было. Здесь проверяется сквозной путь: настоящий HTTP-слой
 * (`lib/api/base.ts` + `lib/api/client.ts`) → общий обработчик
 * (`lib/api/sessionPulse.ts`) → `AuthGate` показывает форму входа.
 *
 * Клиент аутентификации **не** мокается (в отличие от `AuthGate.test.tsx`):
 * иначе `401` не дошёл бы до обработчика. Сеть заменена заглушкой `fetch`.
 */

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/lib/i18n/text', () => ({ i18nText: (key: string) => key }))
vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))
vi.mock('@/lib/api/profileService', () => ({
  profileService: { initialize: vi.fn().mockResolvedValue(undefined) },
}))

import { notifyMessage } from '@/hooks/useNotification'
import { api } from '@/lib/api/client'
import { fetchJSON } from '@/lib/api/base'
import { __resetSessionPulseForTests } from '@/lib/api/sessionPulse'
import { useAuthStore, __resetAuthRetryForTests } from '@/stores/authStore'
import { AuthGate } from './AuthGate'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { host: HTMLElement; root: Root }[] = []

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

const STATUS_AUTHENTICATED = {
  authenticated: true,
  debug_mode: false,
  oidc_enabled: false,
  deployment: 'managed' as const,
  user: { id: 'u1', username: 'dev', email: null, roles: ['USER'] },
}

function resetAuth(): void {
  __resetAuthRetryForTests()
  __resetSessionPulseForTests()
  useAuthStore.setState({
    user: null,
    profile: null,
    isAuthenticated: false,
    isLoading: false,
    isInitialized: false,
    error: null,
    authPhase: 'checking',
    deployment: null,
    oidcEnabled: false,
    debugMode: false,
  })
}

async function flush(): Promise<void> {
  await act(async () => {})
  await act(async () => {})
}

async function renderGate(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(
      <AuthGate>
        <div data-testid="app-content" />
      </AuthGate>,
    )
  })
  await flush()
  return host
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('localStorage', { removeItem: vi.fn() })
  fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith('/auth/status')) return jsonResponse(STATUS_AUTHENTICATED)
    // Все прочие вызовы — как при протухшей cookie: сессии больше нет.
    return jsonResponse({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } }, 401)
  })
  vi.stubGlobal('fetch', fetchMock)
  resetAuth()
})

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  __resetSessionPulseForTests()
  vi.unstubAllGlobals()
})

describe('AuthGate + 401 (B2): истёкшая сессия ведёт на форму входа', () => {
  it('401 от обычного REST-вызова → guest и форма входа вместо приложения', async () => {
    const host = await renderGate()
    expect(host.querySelector('[data-testid="app-content"]')).toBeTruthy()

    await act(async () => {
      await fetchJSON('/api/v2/sessions').catch(() => {})
    })
    await flush()

    expect(useAuthStore.getState().authPhase).toBe('guest')
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'connection.sessionExpired', type: 'error' }),
    )
    expect(host.querySelector('[data-testid="app-content"]')).toBeNull()
    expect(host.querySelector('form')).toBeTruthy()
  })

  it('401 от самой формы входа (/auth/spa-login) не разлогинивает и не трогает приложение', async () => {
    const host = await renderGate()
    expect(host.querySelector('[data-testid="app-content"]')).toBeTruthy()

    await act(async () => {
      await api.spaLogin({ api_key: 'bad-key' }).catch(() => {})
    })
    await flush()

    expect(useAuthStore.getState().authPhase).toBe('authenticated')
    expect(notifyMessage).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="app-content"]')).toBeTruthy()
    expect(host.querySelector('form')).toBeNull()
  })
})
