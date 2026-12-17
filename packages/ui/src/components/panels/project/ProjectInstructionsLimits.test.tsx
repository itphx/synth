import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
}))

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

const confirmMock = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import {
  DEFAULT_PROJECT_INSTRUCTIONS_LIMITS,
  type ProjectInstructionsLimits as Limits,
  type ProjectInstructionsSource,
} from '@/lib/api/projectInstructions'
import { ProjectInstructionsLimits } from './ProjectInstructionsLimits'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface FetchCall {
  url: string
  method: string
  body?: string
}

interface FetchResult {
  status?: number
  body: unknown
}

/** Стаб `fetch`: запоминает вызовы и отвечает по методу (GET/PUT/DELETE). */
function stubFetch(handler: (call: FetchCall) => FetchResult): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const call: FetchCall = {
        url: String(input),
        method: (init?.method ?? 'GET').toUpperCase(),
        body: typeof init?.body === 'string' ? init.body : undefined,
      }
      calls.push(call)
      const result = handler(call)
      const status = result.status ?? 200
      return {
        ok: status < 400,
        status,
        json: async () => result.body,
      } as unknown as Response
    }),
  )
  return calls
}

const PROJECT_LIMITS: Limits = { maxChars: 40_000, lazyMaxChars: 8_000 }

function response(
  limits: Limits = PROJECT_LIMITS,
  source: ProjectInstructionsSource = 'project',
) {
  return {
    limits,
    saved: source === 'project' ? { ...limits } : null,
    defaults: DEFAULT_PROJECT_INSTRUCTIONS_LIMITS,
    source,
    restartRequired: false,
  }
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
}

async function renderBlock(canManage = true): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ProjectInstructionsLimits projectId="p1" canManage={canManage} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

async function blur(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.focus()
    el.blur()
  })
  await flush()
}

async function click(el: HTMLElement | null): Promise<void> {
  expect(el).toBeTruthy()
  await act(async () => {
    el!.click()
  })
  await flush()
  await flush()
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mocks.notify.mockReset()
  confirmMock.mockResolvedValue(true)
  document.body.innerHTML = ''
})

describe('ProjectInstructionsLimits — загрузка', () => {
  it('показывает два поля, источник и кнопку сброса', async () => {
    const calls = stubFetch(() => ({ body: response() }))
    const container = await renderBlock()

    expect(calls[0]?.url).toBe('/api/v2/projects/p1/instructions')
    expect(byTestId(container, 'project-instructions-load-error')).toBeNull()
    expect(byTestId(container, 'project-instructions-source-badge')?.textContent).toContain(
      enDict['projectTab.instructionsLimits.source.project'],
    )
    expect((byTestId(container, 'project-instructions-max-chars') as HTMLInputElement).value).toBe(
      '40000',
    )
    expect(
      (byTestId(container, 'project-instructions-lazy-max-chars') as HTMLInputElement).value,
    ).toBe('8000')
    expect(byTestId(container, 'project-instructions-reset')).not.toBeNull()
  })

  it('ошибка загрузки показывается сообщением и повторяет запрос', async () => {
    let fail = true
    stubFetch(() => (fail ? { status: 500, body: { detail: 'boom' } } : { body: response() }))
    const container = await renderBlock()

    const error = byTestId(container, 'project-instructions-load-error')
    expect(error).not.toBeNull()
    expect(error?.textContent).toContain('boom')
    expect(byTestId(container, 'project-instructions-max-chars')).toBeNull()

    fail = false
    await click(byTestId(container, 'project-instructions-retry'))
    expect(byTestId(container, 'project-instructions-load-error')).toBeNull()
    expect(byTestId(container, 'project-instructions-max-chars')).not.toBeNull()
  })

  it('при источнике не из проекта кнопки сброса нет', async () => {
    stubFetch(() => ({ body: response(DEFAULT_PROJECT_INSTRUCTIONS_LIMITS, 'runtime') }))
    const container = await renderBlock()
    expect(byTestId(container, 'project-instructions-source-badge')?.textContent).toContain(
      enDict['projectTab.instructionsLimits.source.runtime'],
    )
    expect(byTestId(container, 'project-instructions-reset')).toBeNull()
  })

  it('без права записи показывает значения read-only', async () => {
    stubFetch(() => ({ body: response() }))
    const container = await renderBlock(false)

    expect(byTestId(container, 'project-instructions-readonly')).not.toBeNull()
    expect(byTestId(container, 'project-instructions-max-chars')).toBeNull()
    expect(container.textContent).toContain('40,000')
  })
})

describe('ProjectInstructionsLimits — сохранение', () => {
  it('изменение числа (blur) → PUT с частичным патчем limits', async () => {
    let state = PROJECT_LIMITS
    const calls = stubFetch((call) => {
      if (call.method === 'PUT') {
        const patch = JSON.parse(call.body ?? '{}').limits as Partial<Limits>
        state = { ...state, ...patch }
      }
      return { body: response(state) }
    })
    const container = await renderBlock()

    const input = byTestId(container, 'project-instructions-max-chars') as HTMLInputElement
    await act(async () => {
      setInputValue(input, '50000')
    })
    await blur(input)

    const put = calls.find((call) => call.method === 'PUT')
    expect(put?.url).toBe('/api/v2/projects/p1/instructions')
    expect(JSON.parse(put?.body ?? '{}')).toEqual({ limits: { maxChars: 50_000 } })
    expect(input.value).toBe('50000')
    expect(mocks.notify).toHaveBeenCalled()
  })

  it('значение вне границ не уходит в PUT, показывается ошибка поля', async () => {
    const calls = stubFetch(() => ({ body: response() }))
    const container = await renderBlock()

    const input = byTestId(container, 'project-instructions-lazy-max-chars') as HTMLInputElement
    await act(async () => {
      setInputValue(input, '999')
    })
    await blur(input)

    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0)
    expect(container.textContent).toContain('Enter an integer from 1000 to 200000')
  })

  it('400 от сервера → сообщение и откат к серверному значению', async () => {
    stubFetch((call) =>
      call.method === 'PUT'
        ? { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'invalid limits' } } }
        : { body: response() },
    )
    const container = await renderBlock()

    const input = byTestId(container, 'project-instructions-max-chars') as HTMLInputElement
    await act(async () => {
      setInputValue(input, '50000')
    })
    await blur(input)

    expect(byTestId(container, 'project-instructions-action-error')?.textContent).toContain(
      'invalid limits',
    )
    expect(input.value).toBe('40000')
  })
})

describe('ProjectInstructionsLimits — сброс', () => {
  it('при источнике project кнопка сброса вызывает DELETE и убирает себя', async () => {
    let source: ProjectInstructionsSource = 'project'
    const calls = stubFetch((call) => {
      if (call.method === 'DELETE') source = 'runtime'
      return {
        body: response(
          source === 'project' ? PROJECT_LIMITS : DEFAULT_PROJECT_INSTRUCTIONS_LIMITS,
          source,
        ),
      }
    })
    const container = await renderBlock()

    confirmMock.mockResolvedValueOnce(false)
    await click(byTestId(container, 'project-instructions-reset'))
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false)

    await click(byTestId(container, 'project-instructions-reset'))
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true)
    expect(byTestId(container, 'project-instructions-reset')).toBeNull()
    expect(byTestId(container, 'project-instructions-source-badge')?.textContent).toContain(
      enDict['projectTab.instructionsLimits.source.runtime'],
    )
    expect(mocks.notify).toHaveBeenCalled()
  })
})
