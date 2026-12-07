import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * B2: единая точка правил истечения сессии (`lib/api/sessionPulse.ts`).
 *
 * Поломка здесь возвращает исходный баг: живой WS + падающие REST-вызовы и
 * отсутствие формы входа (или наоборот — разлогин из-за сетевого сбоя).
 */

vi.mock('@/hooks/useNotification', () => ({ notifyMessage: vi.fn() }))
vi.mock('@/lib/i18n/text', () => ({ i18nText: (key: string) => key }))
vi.mock('@/lib/api/client', () => ({ api: { getStatus: vi.fn() } }))

import { api } from '@/lib/api/client'
import { notifyMessage } from '@/hooks/useNotification'
import { useAuthStore } from '@/stores/authStore'
import { useTransportStore } from '@/stores/transportStore'
import {
  SESSION_PULSE_INTERVAL_MS,
  SESSION_PULSE_RETRY_MS,
  __resetSessionPulseForTests,
  expireSession,
  handleUnauthorized,
  isUnauthorizedExempt,
  probeSession,
  startSessionPulse,
  stopSessionPulse,
} from './sessionPulse'

const getStatusMock = vi.mocked(api.getStatus)

const AUTHENTICATED = {
  user: { id: 'u1', username: 'dev', email: null, roles: ['USER'] },
  isAuthenticated: true,
  authPhase: 'authenticated' as const,
}

const STATUS_ALIVE = {
  authenticated: true,
  debug_mode: false,
  oidc_enabled: false,
  deployment: 'managed' as const,
  user: { id: 'u1', username: 'dev', email: null, roles: ['USER'] },
}

const STATUS_EXPIRED = {
  authenticated: false,
  debug_mode: false,
  oidc_enabled: false,
  deployment: 'managed' as const,
  user: null,
}

const realSessionExpired = useAuthStore.getState().sessionExpired
const realDisconnect = useTransportStore.getState().disconnect
let sessionExpiredSpy: ReturnType<typeof vi.fn>
let disconnectSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.clearAllMocks()
  __resetSessionPulseForTests()
  useAuthStore.setState({ ...AUTHENTICATED })
  sessionExpiredSpy = vi.fn(realSessionExpired)
  disconnectSpy = vi.fn(realDisconnect)
  useAuthStore.setState({ sessionExpired: sessionExpiredSpy as typeof realSessionExpired })
  useTransportStore.setState({ disconnect: disconnectSpy as typeof realDisconnect })
})

afterEach(() => {
  __resetSessionPulseForTests()
  useAuthStore.setState({ sessionExpired: realSessionExpired, authPhase: 'checking', user: null })
  useTransportStore.setState({ disconnect: realDisconnect })
  vi.useRealTimers()
})

describe('sessionPulse: expireSession — идемпотентный разлогин', () => {
  it('уведомляет, переводит в guest и останавливает транспорт с причиной auth', () => {
    expect(expireSession()).toBe(true)

    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'connection.sessionExpired', type: 'error', category: 'connection' }),
    )
    expect(useAuthStore.getState().authPhase).toBe('guest')
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(disconnectSpy).toHaveBeenCalledWith('auth')
  })

  it('повторные вызовы не дают шторма: одно уведомление и один сброс', () => {
    expect(expireSession()).toBe(true)
    expect(expireSession()).toBe(false)
    expect(expireSession()).toBe(false)

    expect(sessionExpiredSpy).toHaveBeenCalledTimes(1)
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
  })

  it('гостю сбрасывать нечего — вызов безвреден и молчалив', () => {
    useAuthStore.setState({ authPhase: 'guest', isAuthenticated: false, user: null })

    expect(expireSession()).toBe(false)
    expect(notifyMessage).not.toHaveBeenCalled()
    expect(disconnectSpy).not.toHaveBeenCalled()
  })

  /**
   * A2 (ADR-123, аддендум 2026-12-07): пока висел экран «Сервер недоступен»,
   * `401` из остальных запросов и закрытие канала `4401` были no-op — разлогина
   * не было, и экран становился тупиком. `unreachable` — это догадка о сети;
   * `401` — доказательство мёртвой сессии, поэтому разлогин разрешён.
   */
  it('unreachable + 401 → разлогин (доказательство мёртвой сессии, а не догадка)', () => {
    useAuthStore.setState({ authPhase: 'unreachable', isAuthenticated: false, user: null })

    expect(expireSession()).toBe(true)

    expect(useAuthStore.getState().authPhase).toBe('guest')
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledWith('auth')
  })

  it('unreachable: повторный вызов идемпотентен (одно уведомление и один сброс)', () => {
    useAuthStore.setState({ authPhase: 'unreachable', isAuthenticated: false, user: null })

    expect(expireSession()).toBe(true)
    expect(expireSession()).toBe(false)
    expect(expireSession()).toBe(false)

    expect(sessionExpiredSpy).toHaveBeenCalledTimes(1)
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)
  })

  it('checking — ещё не знаем, есть ли сессия: no-op', () => {
    useAuthStore.setState({ authPhase: 'checking', isAuthenticated: false, user: null })

    expect(expireSession()).toBe(false)
    expect(notifyMessage).not.toHaveBeenCalled()
  })
})

describe('sessionPulse: handleUnauthorized / isUnauthorizedExempt', () => {
  it('обычный путь API → разлогин', () => {
    handleUnauthorized('/api/v2/sessions')

    expect(useAuthStore.getState().authPhase).toBe('guest')
  })

  it('вход/выход — ошибка формы, а не истёкшая сессия', () => {
    for (const url of [
      '/api/v2/auth/login',
      '/api/v2/auth/spa-login',
      '/api/v2/auth/logout',
      '/auth/login',
      '/auth/spa-login',
      '/auth/logout',
    ]) {
      expect(isUnauthorizedExempt(url)).toBe(true)
      handleUnauthorized(url)
    }
    expect(useAuthStore.getState().authPhase).toBe('authenticated')
    expect(notifyMessage).not.toHaveBeenCalled()
  })

  it('публичные пути и пробер статуса — вне правила', () => {
    for (const url of [
      '/api/v2/health',
      '/api/v2/meta',
      '/api/v2/i18n/ru',
      '/api/v2/hybrid/status',
      '/auth/status',
    ]) {
      expect(isUnauthorizedExempt(url)).toBe(true)
    }
    expect(isUnauthorizedExempt('/api/v2/sessions')).toBe(false)
    // Query-строка не мешает сопоставлению.
    expect(isUnauthorizedExempt('/api/v2/meta?force=1')).toBe(true)
  })
})

describe('sessionPulse: probeSession', () => {
  it('authenticated: false → гость (сессия реально истекла)', async () => {
    getStatusMock.mockResolvedValue(STATUS_EXPIRED)

    await probeSession()

    expect(useAuthStore.getState().authPhase).toBe('guest')
    expect(notifyMessage).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledWith('auth')
  })

  it('сетевой сбой → состояние не меняется (связью занимается ConnectionStatus)', async () => {
    getStatusMock.mockRejectedValue(new TypeError('Failed to fetch'))

    // `false` — ответа не было: пульс повторит проверку через 30 с.
    await expect(probeSession()).resolves.toBe(false)

    expect(useAuthStore.getState().authPhase).toBe('authenticated')
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(notifyMessage).not.toHaveBeenCalled()
    expect(disconnectSpy).not.toHaveBeenCalled()
  })

  it('authenticated: true → ничего не меняется', async () => {
    getStatusMock.mockResolvedValue(STATUS_ALIVE)

    await expect(probeSession()).resolves.toBe(true)

    expect(useAuthStore.getState().authPhase).toBe('authenticated')
    expect(notifyMessage).not.toHaveBeenCalled()
  })

  it('single-flight: параллельные проверки — один запрос', async () => {
    getStatusMock.mockResolvedValue(STATUS_ALIVE)

    await Promise.all([probeSession(), probeSession(), probeSession()])

    expect(getStatusMock).toHaveBeenCalledTimes(1)
  })

  it('не для гостя — запрос не выполняется', async () => {
    useAuthStore.setState({ authPhase: 'guest', isAuthenticated: false, user: null })

    await expect(probeSession()).resolves.toBe(false)

    expect(getStatusMock).not.toHaveBeenCalled()
  })
})

describe('sessionPulse: таймер и пробуждение (один на приложение)', () => {
  it('проверка идёт раз в SESSION_PULSE_INTERVAL_MS, не чаще', async () => {
    vi.useFakeTimers()
    getStatusMock.mockResolvedValue(STATUS_ALIVE)

    startSessionPulse()
    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS - 1)
    expect(getStatusMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(getStatusMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS)
    expect(getStatusMock).toHaveBeenCalledTimes(2)

    stopSessionPulse()
  })

  it('истёкшая сессия по пульсу → форма входа (guest)', async () => {
    vi.useFakeTimers()
    getStatusMock.mockResolvedValue(STATUS_EXPIRED)

    startSessionPulse()
    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS)

    expect(useAuthStore.getState().authPhase).toBe('guest')
    expect(notifyMessage).toHaveBeenCalledTimes(1)
  })

  /**
   * C (ADR-123, аддендум 2026-12-07): интервал зависит от результата проверки.
   * Ошибка — 30 с (сервер мог подняться, а человек всё ещё работает «в пустоту»),
   * ответ — штатные 180 с (частый опрос живого сервера не нужен).
   */
  it('ошибка проба → следующий тик через 30 с, успех → 180 с', async () => {
    vi.useFakeTimers()
    getStatusMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    getStatusMock.mockResolvedValue(STATUS_ALIVE)

    startSessionPulse()
    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS)
    expect(getStatusMock).toHaveBeenCalledTimes(1)

    // Первый тик — ошибка: повтор через 30 с, а не через 3 минуты.
    await vi.advanceTimersByTimeAsync(SESSION_PULSE_RETRY_MS - 1)
    expect(getStatusMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(getStatusMock).toHaveBeenCalledTimes(2)

    // Второй тик — ответ получен: снова штатные 3 минуты.
    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS - 1)
    expect(getStatusMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(getStatusMock).toHaveBeenCalledTimes(3)

    stopSessionPulse()
  })

  it('повторный start не создаёт второй таймер', async () => {
    vi.useFakeTimers()
    getStatusMock.mockResolvedValue(STATUS_ALIVE)

    startSessionPulse()
    startSessionPulse()
    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS)

    expect(getStatusMock).toHaveBeenCalledTimes(1)

    stopSessionPulse()
  })

  it('возврат вкладки (visibilitychange) и фокус → немедленная проверка', async () => {
    getStatusMock.mockResolvedValue(STATUS_ALIVE)
    startSessionPulse()

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(getStatusMock).toHaveBeenCalledTimes(1))

    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(getStatusMock).toHaveBeenCalledTimes(2))

    stopSessionPulse()
  })

  it('скрытая вкладка (visibilitychange в hidden) проверку не запускает', async () => {
    getStatusMock.mockResolvedValue(STATUS_ALIVE)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      startSessionPulse()
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      expect(getStatusMock).not.toHaveBeenCalled()
    } finally {
      visibility.mockRestore()
      stopSessionPulse()
    }
  })

  it('stopSessionPulse снимает таймер и слушатели', async () => {
    vi.useFakeTimers()
    getStatusMock.mockResolvedValue(STATUS_ALIVE)

    startSessionPulse()
    stopSessionPulse()

    await vi.advanceTimersByTimeAsync(SESSION_PULSE_INTERVAL_MS * 3)
    expect(getStatusMock).not.toHaveBeenCalled()

    vi.useRealTimers()
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(getStatusMock).not.toHaveBeenCalled()
  })
})
