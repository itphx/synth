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
    clear: () => void data.clear(),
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
import { BackgroundSettings } from './BackgroundSettings'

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
          <BackgroundSettings />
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
})

const VIEW = {
  enabled: true,
  maxSubagentsPerSession: 2,
  maxProcessesPerSession: 3,
  maxRunsPerSession: 5,
  logMaxBytes: 1048576,
  retentionDays: 7,
  saved: null,
  defaults: {
    enabled: true,
    maxSubagentsPerSession: 1,
    maxProcessesPerSession: 1,
    maxRunsPerSession: 1,
    logMaxBytes: 0,
    retentionDays: 0,
  },
  source: 'config',
  sources: {},
  envLocked: false,
  envLockedFields: [],
  restartRequired: false,
}

/** Снимок секции `recovery` (ADR-149) — отдельный эндпоинт и свой ряд действий. */
const RECOVERY_DEFAULTS = {
  autoResume: true,
  maxAttempts: 3,
  crashLoop: { windowMinutes: 10, maxRestarts: 3 },
}

const RECOVERY_VIEW = {
  ...RECOVERY_DEFAULTS,
  saved: null as Record<string, unknown> | null,
  defaults: RECOVERY_DEFAULTS,
  source: 'default' as const,
  sources: {
    autoResume: 'default' as const,
    maxAttempts: 'default' as const,
    'crashLoop.windowMinutes': 'default' as const,
    'crashLoop.maxRestarts': 'default' as const,
  },
  envLocked: false,
  envLockedFields: [] as string[],
  restartRequired: true,
}

const isRecoveryCall = (call: FetchCall): boolean => call.url.endsWith('/settings/recovery')

/** Значение числового поля секции `recovery` (по `data-testid` обёртки). */
const recoveryInput = (container: HTMLElement, testId: string): HTMLInputElement =>
  byTestId(container, testId)?.querySelector('input') as HTMLInputElement

describe('BackgroundSettings', () => {
  it('рендерит значения, сохраняет частичный патч и сбрасывает runtime', async () => {
    const calls = stubFetch((call) => {
      if (call.method === 'PUT') {
        return { body: { ...VIEW, maxRunsPerSession: 9, saved: { maxRunsPerSession: 9 }, source: 'runtime' } }
      }
      if (call.method === 'DELETE') return { body: { ...VIEW, source: 'config' } }
      return { body: VIEW }
    })
    const container = await render()

    expect(byTestId(container, 'background-settings-source-badge')?.textContent).toContain('config')
    const input = byTestId(container, 'background-settings-max-runs')?.querySelector('input') as HTMLInputElement
    expect(input.value).toBe('5')

    await typeInto(input, '9')
    await act(async () => {
      buttonByText(container, 'Save').click()
    })

    const put = calls.find((c) => c.method === 'PUT')
    expect(put?.body).toBe(JSON.stringify({ maxRunsPerSession: 9 }))
    expect(byTestId(container, 'background-settings-source-badge')?.textContent).toContain('runtime')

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
    expect(byTestId(container, 'background-settings-source-badge')?.textContent).toContain('config')
  })

  it('409 ENV_LOCKED подсвечивает fields и блокирует поле', async () => {
    stubFetch((call) =>
      call.method === 'PUT'
        ? {
            status: 409,
            body: {
              error: {
                code: 'ENV_LOCKED',
                message: 'background: fixed',
                fields: ['maxRunsPerSession'],
              },
            },
          }
        : { body: VIEW },
    )
    const container = await render()

    const input = byTestId(container, 'background-settings-max-runs')?.querySelector('input') as HTMLInputElement
    await typeInto(input, '9')
    await act(async () => {
      buttonByText(container, 'Save').click()
    })

    expect(byTestId(container, 'background-settings-action-error')).not.toBeNull()
    expect(byTestId(container, 'background-settings-env-banner')).not.toBeNull()
    const locked = byTestId(container, 'background-settings-max-runs')?.querySelector('input') as HTMLInputElement
    expect(locked.disabled).toBe(true)
  })

  it('отрицательный лимит не отправляется', async () => {
    const calls = stubFetch(() => ({ body: VIEW }))
    const container = await render()

    const input = byTestId(container, 'background-settings-log-max-bytes')?.querySelector('input') as HTMLInputElement
    await typeInto(input, '-1')

    expect(buttonByText(container, 'Save').disabled).toBe(true)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })
})

describe('BackgroundSettings — секция «Восстановление после рестарта» (ADR-149)', () => {
  it('GET отдаёт значения секции — поля заполнены', async () => {
    stubFetch((call) => (isRecoveryCall(call) ? { body: RECOVERY_VIEW } : { body: VIEW }))
    const container = await render()

    expect(recoveryInput(container, 'background-recovery-max-attempts').value).toBe('3')
    expect(recoveryInput(container, 'background-recovery-window-minutes').value).toBe('10')
    expect(recoveryInput(container, 'background-recovery-max-restarts').value).toBe('3')

    const toggle = byTestId(container, 'background-recovery-auto-resume')?.querySelector(
      '[role="switch"]',
    )
    expect(toggle?.getAttribute('aria-checked')).toBe('true')
    expect(byTestId(container, 'background-recovery-source-badge')?.textContent).toContain('default')
  })

  it('Save отправляет только изменённые поля, включая вложенный crashLoop', async () => {
    const calls = stubFetch((call) => {
      if (isRecoveryCall(call) && call.method === 'PUT') {
        return {
          body: {
            ...RECOVERY_VIEW,
            maxAttempts: 5,
            crashLoop: { windowMinutes: 20, maxRestarts: 3 },
            saved: { maxAttempts: 5, crashLoop: { windowMinutes: 20 } },
            source: 'runtime',
          },
        }
      }
      return { body: isRecoveryCall(call) ? RECOVERY_VIEW : VIEW }
    })
    const container = await render()

    await typeInto(recoveryInput(container, 'background-recovery-max-attempts'), '5')
    await typeInto(recoveryInput(container, 'background-recovery-window-minutes'), '20')
    await act(async () => {
      byTestId(container, 'background-recovery-save')?.click()
    })

    const put = calls.find((c) => c.method === 'PUT' && isRecoveryCall(c))
    expect(put?.body).toBe(JSON.stringify({ maxAttempts: 5, crashLoop: { windowMinutes: 20 } }))
    expect(byTestId(container, 'background-recovery-source-badge')?.textContent).toContain('runtime')
  })

  it('409 ENV_LOCKED: поле помечено (disabled), ошибка показана, значение не сохранено', async () => {
    const calls = stubFetch((call) => {
      if (isRecoveryCall(call) && call.method === 'PUT') {
        return {
          status: 409,
          body: {
            error: { code: 'ENV_LOCKED', message: 'recovery: fixed', fields: ['maxAttempts'] },
          },
        }
      }
      return { body: isRecoveryCall(call) ? RECOVERY_VIEW : VIEW }
    })
    const container = await render()

    await typeInto(recoveryInput(container, 'background-recovery-max-attempts'), '9')
    await act(async () => {
      byTestId(container, 'background-recovery-save')?.click()
    })

    expect(byTestId(container, 'background-recovery-action-error')).not.toBeNull()
    expect(byTestId(container, 'background-recovery-env-banner')).not.toBeNull()
    expect(byTestId(container, 'background-recovery-env-field-maxAttempts')).not.toBeNull()
    expect(recoveryInput(container, 'background-recovery-max-attempts').disabled).toBe(true)
    // Ничего не применено: источник остался базовым, DELETE не вызывался.
    expect(byTestId(container, 'background-recovery-source-badge')?.textContent).toContain('default')
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
  })

  it('Reset вызывает DELETE и перечитывает значения из ответа', async () => {
    const overridden = {
      ...RECOVERY_VIEW,
      maxAttempts: 5,
      saved: { maxAttempts: 5 },
      source: 'runtime' as const,
      sources: { ...RECOVERY_VIEW.sources, maxAttempts: 'runtime' as const },
    }
    const calls = stubFetch((call) => {
      if (isRecoveryCall(call) && call.method === 'DELETE') {
        return { body: { ...RECOVERY_VIEW, source: 'config' } }
      }
      return { body: isRecoveryCall(call) ? overridden : VIEW }
    })
    const container = await render()

    expect(recoveryInput(container, 'background-recovery-max-attempts').value).toBe('5')
    confirmMock.mockResolvedValueOnce(false)
    await act(async () => {
      byTestId(container, 'background-recovery-reset')?.click()
    })
    await act(async () => {})
    expect(calls.filter((c) => c.method === 'DELETE' && isRecoveryCall(c))).toHaveLength(0)
    await act(async () => {
      byTestId(container, 'background-recovery-reset')?.click()
    })
    await act(async () => {})

    expect(calls.filter((c) => c.method === 'DELETE' && isRecoveryCall(c))).toHaveLength(1)
    // Перечитка: поле вернулось к базе из ответа DELETE.
    expect(recoveryInput(container, 'background-recovery-max-attempts').value).toBe('3')
    expect(byTestId(container, 'background-recovery-source-badge')?.textContent).toContain('config')
  })

  it('показывает предупреждение restartRequired', async () => {
    stubFetch((call) => (isRecoveryCall(call) ? { body: RECOVERY_VIEW } : { body: VIEW }))
    const container = await render()

    const banner = byTestId(container, 'background-recovery-restart-banner')
    expect(banner).not.toBeNull()
    expect(banner?.textContent ?? '').toMatch(/restart/i)
    expect(byTestId(container, 'background-recovery-restart-badge')?.textContent).toBe(
      'after restart',
    )
  })

  it('невалидное значение (0 или пусто) не отправляется', async () => {
    const calls = stubFetch((call) => (isRecoveryCall(call) ? { body: RECOVERY_VIEW } : { body: VIEW }))
    const container = await render()
    const save = () => byTestId(container, 'background-recovery-save') as HTMLButtonElement

    await typeInto(recoveryInput(container, 'background-recovery-max-attempts'), '0')
    expect(save().disabled).toBe(true)
    expect(container.textContent ?? '').toContain('Enter an integer ≥ 1')

    await typeInto(recoveryInput(container, 'background-recovery-max-attempts'), '')
    expect(save().disabled).toBe(true)
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })
})
