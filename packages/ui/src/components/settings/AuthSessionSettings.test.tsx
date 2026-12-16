import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({ notify: vi.fn() }))

vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))
const confirmMock = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AuthSessionSettings } from './AuthSessionSettings'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface FetchCall { url: string; method: string; body?: string }
interface FetchResult { status?: number; body: unknown }

function stubFetch(handler: (call: FetchCall) => FetchResult): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      method: (init?.method ?? 'GET').toUpperCase(),
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    const result = handler(call)
    const status = result.status ?? 200
    return { ok: status < 400, status, json: async () => result.body } as unknown as Response
  }))
  return calls
}

const byTestId = (container: HTMLElement, id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`)

const buttonByText = (container: HTMLElement, text: string): HTMLButtonElement =>
  Array.from(container.querySelectorAll('button'))
    .find((btn) => (btn.textContent ?? '').includes(text)) as HTMLButtonElement

/** Изменить controlled-инпут так, чтобы React увидел `onChange`. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function render(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <AuthSessionSettings />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  mocks.notify.mockClear()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => root.unmount())
    container.remove()
  }
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const VIEW = {
  sessionMaxAgeMinutes: 1440,
  saved: null,
  defaults: 1440,
  source: 'config',
  envLocked: false,
  restartRequired: false,
}

describe('AuthSessionSettings', () => {
  it('загружает TTL, сохраняет (PUT с числом минут) и сбрасывает (DELETE)', async () => {
    const calls = stubFetch((call) => {
      if (call.method === 'PUT') {
        return { body: { ...VIEW, sessionMaxAgeMinutes: 60, saved: 60, source: 'runtime' } }
      }
      if (call.method === 'DELETE') return { body: { ...VIEW, source: 'config' } }
      return { body: VIEW }
    })
    const container = await render()

    expect(byTestId(container, 'auth-session-source-badge')?.textContent).toContain('config')
    const input = byTestId(container, 'auth-session-input') as HTMLInputElement
    expect(input.value).toBe('1440')
    // Подсказка про уже выданные сессии присутствует в тексте секции.
    expect(container.textContent).toContain('sessions already issued')

    await typeInto(input, '60')
    await act(async () => {
      buttonByText(container, 'Save').click()
    })
    const put = calls.find((c) => c.method === 'PUT')
    expect(put?.url).toContain('/settings/auth')
    expect(JSON.parse(put?.body ?? '{}')).toEqual({ sessionMaxAgeMinutes: 60 })
    // После сохранения источник — runtime, доступен Reset.
    expect(byTestId(container, 'auth-session-source-badge')?.textContent).toContain('runtime')

    confirmMock.mockResolvedValueOnce(false)
    await act(async () => {
      buttonByText(container, 'Reset').click()
    })
    await act(async () => {})
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await act(async () => {
      buttonByText(container, 'Reset').click()
    })
    await act(async () => {})
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true)
  })

  it('env-фиксация блокирует поле, показывает баннер и не даёт сохранить', async () => {
    const calls = stubFetch(() => ({
      body: { ...VIEW, source: 'env', envLocked: true, sessionMaxAgeMinutes: 100 },
    }))
    const container = await render()

    expect(byTestId(container, 'auth-session-env-banner')).not.toBeNull()
    expect(byTestId(container, 'auth-session-source-badge')?.textContent).toContain('env')
    const input = byTestId(container, 'auth-session-input') as HTMLInputElement
    expect(input.disabled).toBe(true)
    expect(buttonByText(container, 'Save').disabled).toBe(true)
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0)
  })

  it('409 при сохранении показывает конфликт env-фиксации', async () => {
    stubFetch((call) => call.method === 'PUT'
      ? { status: 409, body: { error: { code: 'ENV_LOCKED' } } }
      : { body: VIEW })
    const container = await render()

    const input = byTestId(container, 'auth-session-input') as HTMLInputElement
    await typeInto(input, '90')
    await act(async () => {
      buttonByText(container, 'Save').click()
    })

    const error = byTestId(container, 'auth-session-action-error')
    expect(error?.textContent).toContain('env')
    // После конфликта контрол блокируется.
    expect(byTestId(container, 'auth-session-env-banner')).not.toBeNull()
    expect((byTestId(container, 'auth-session-input') as HTMLInputElement).disabled).toBe(true)
  })

  it('ошибка загрузки показывается, компонент не падает', async () => {
    stubFetch(() => ({ status: 500, body: { error: { message: 'boom' } } }))
    const container = await render()

    const alert = byTestId(container, 'auth-session-load-error')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('boom')
    expect(byTestId(container, 'auth-session-input')).toBeNull()
  })

  it('нулевое и дробное значение не отправляются', async () => {
    const calls = stubFetch(() => ({ body: VIEW }))
    const container = await render()
    const input = byTestId(container, 'auth-session-input') as HTMLInputElement

    await typeInto(input, '0')
    expect(buttonByText(container, 'Save').disabled).toBe(true)

    await typeInto(input, '1.5')
    expect(buttonByText(container, 'Save').disabled).toBe(true)

    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })
})
