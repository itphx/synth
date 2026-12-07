import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

/**
 * B (ADR-123, аддендум 2026-12-07): экран «Сервер недоступен» был тупиком.
 *
 * Инцидент владельца: cookie истекла, `/auth/status` ответил `401`, а UI показал
 * этот экран. В карточке как «причина» выводился текст баннера связи
 * («Восстанавливаем соединение…»), кнопки «войти заново» не было, и человек не
 * мог вернуться к форме входа без перезагрузки страницы.
 *
 * Здесь проверяется: честная причина вместо текста баннера, кнопка «Войти
 * заново» (переводит гейт в `guest`) и диагностическая строка с фактами.
 */

// Реальный ru-словарь: проверяем именно пользовательский текст, а не ключи.
vi.mock('@/lib/i18n', async () => {
  const { dict } = await import('@/lib/i18n/messages/ru')
  return {
    useI18n: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        const template = (dict as Record<string, string>)[key] ?? key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''))
      },
    }),
  }
})

import { useAuthStore, __resetAuthRetryForTests } from '@/stores/authStore'
import { UnreachableScreen } from './UnreachableScreen'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { host: HTMLElement; root: Root }[] = []

function resetAuth(overrides: Partial<ReturnType<typeof useAuthStore.getState>> = {}): void {
  __resetAuthRetryForTests()
  useAuthStore.setState({
    user: null,
    profile: null,
    isAuthenticated: false,
    isLoading: false,
    isInitialized: true,
    error: null,
    errorCode: null,
    authPhase: 'unreachable',
    deployment: 'managed',
    oidcEnabled: true,
    debugMode: false,
    lastStatusFailure: null,
    lastStatusSuccessAt: null,
    ...overrides,
  })
}

async function renderScreen(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(<UnreachableScreen />)
  })
  await act(async () => {})
  return host
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('localStorage', { removeItem: vi.fn() })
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
  __resetAuthRetryForTests()
  vi.unstubAllGlobals()
})

describe('UnreachableScreen: причина, «Войти заново» и факты', () => {
  it('в карточке — честная причина, а не текст баннера связи', async () => {
    const host = await renderScreen()

    const text = host.textContent ?? ''
    // Регресс: раньше здесь стоял `connection.banner.message`.
    expect(text).not.toContain('Восстанавливаем соединение')
    expect(text).toContain('Сервер не ответил на проверку входа')
    expect(text).toContain('Если сессия истекла — войдите заново')
  })

  it('кнопка «Войти заново» переводит гейт в guest', async () => {
    const host = await renderScreen()

    const relogin = host.querySelector('[data-testid="auth-unreachable-relogin"]')
    expect(relogin).toBeTruthy()
    expect(relogin!.textContent).toContain('Войти заново')

    await act(async () => {
      relogin!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const s = useAuthStore.getState()
    expect(s.authPhase).toBe('guest')
    expect(s.user).toBeNull()
    expect(s.isAuthenticated).toBe(false)
    // Возможности сервера описывают сервер, а не сессию — форма входа покажет
    // правильную ветку полей.
    expect(s.deployment).toBe('managed')
    expect(s.oidcEnabled).toBe(true)
  })

  it('без данных диагностики строки фактов нет', async () => {
    const host = await renderScreen()

    expect(host.querySelector('[data-testid="auth-unreachable-facts"]')).toBeNull()
    expect(host.querySelector('[data-testid="auth-unreachable-last-contact"]')).toBeNull()
    expect(host.querySelector('[data-testid="auth-unreachable-last-failure"]')).toBeNull()
  })

  it('при lastStatusSuccessAt и lastStatusFailure показывает факты', async () => {
    const successAt = new Date('2026-12-07T10:15:00').toISOString()
    resetAuth({
      lastStatusSuccessAt: successAt,
      lastStatusFailure: { status: 502, code: 'BAD_GATEWAY', at: new Date().toISOString() },
    })

    const host = await renderScreen()

    const facts = host.querySelector('[data-testid="auth-unreachable-facts"]')
    expect(facts).toBeTruthy()

    const contact = host.querySelector('[data-testid="auth-unreachable-last-contact"]')
    expect(contact).toBeTruthy()
    expect(contact!.textContent).toContain('Последний успешный ответ:')
    // Время отформатировано (не пустой плейсхолдер).
    expect(contact!.textContent).not.toContain('{time}')

    const failure = host.querySelector('[data-testid="auth-unreachable-last-failure"]')
    expect(failure).toBeTruthy()
    expect(failure!.textContent).toContain('HTTP 502')
    expect(failure!.textContent).toContain('BAD_GATEWAY')
  })

  it('сетевая ошибка без статуса и кода — строку отказа не показываем (нечего сказать)', async () => {
    resetAuth({ lastStatusFailure: { at: new Date().toISOString() } })

    const host = await renderScreen()

    // У сетевой ошибки нет ни HTTP-статуса, ни кода: пустая строка «Последний
    // отказ:» была бы шумом, поэтому её нет вовсе.
    expect(host.querySelector('[data-testid="auth-unreachable-last-failure"]')).toBeNull()
    expect(host.textContent ?? '').not.toContain('undefined')
  })

  it('блок «Диагностика» на месте (не тронут)', async () => {
    const host = await renderScreen()

    const toggle = host.querySelector('[data-testid="auth-unreachable-diagnostics-toggle"]')
    expect(toggle).toBeTruthy()

    await act(async () => {
      toggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(host.querySelector('[data-testid="auth-unreachable-diagnostics"]')).toBeTruthy()
  })
})
