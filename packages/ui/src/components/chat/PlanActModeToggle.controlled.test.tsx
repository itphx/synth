/**
 * PlanActModeToggle: управляемый режим (`value`/`onChange`) — для панелей, где
 * переключатель задаёт значение (умолчание проекта), а не режим сессии.
 *
 * Контракт:
 * - активна кнопка `value`; `value === null` — ни одна не активна;
 * - клик → только `onChange(mode)` — без `setSessionMode` (`PATCH .../mode`) и
 *   без тостов;
 * - `allowClear` — кнопка сброса в той же рамке, когда значение задано →
 *   `onChange(null)`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const notify = vi.hoisted(() => vi.fn())
vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: 'desktop', isTouch: false }),
}))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify }),
}))

const api = vi.hoisted(() => ({
  patchSessionMode: vi.fn(async () => ({ id: 's1', mode: 'act' })),
}))
vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return { ...actual, synthApi: { ...actual.synthApi, ...api } }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { PlanActModeToggle } from './PlanActModeToggle'
import { useSessionsStore } from '@/stores/sessionsStore'

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(props: Parameters<typeof PlanActModeToggle>[0]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<PlanActModeToggle {...props} />)
  })
  await flush()
  return container
}

function modeButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === label,
  ) as HTMLButtonElement | undefined
  expect(button).toBeDefined()
  return button!
}

async function click(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  useSessionsStore.setState({ sessions: [] })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('PlanActModeToggle: управляемый режим', () => {
  it('активна кнопка по value; клик → onChange без setSessionMode и тостов', async () => {
    const onChange = vi.fn()
    const container = await mount({ value: 'plan', onChange })

    expect(modeButton(container, 'chat.mode.plan').getAttribute('aria-pressed')).toBe('true')
    expect(modeButton(container, 'chat.mode.act').getAttribute('aria-pressed')).toBe('false')
    expect(modeButton(container, 'chat.mode.yolo').getAttribute('aria-pressed')).toBe('false')

    await click(modeButton(container, 'chat.mode.yolo'))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('yolo')
    expect(api.patchSessionMode).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('allowClear: кнопка сброса при заданном значении → onChange(null)', async () => {
    const onChange = vi.fn()
    const container = await mount({ value: 'act', onChange, allowClear: true })

    const clear = container.querySelector('[data-testid="mode-clear"]') as HTMLButtonElement | null
    expect(clear).not.toBeNull()
    await click(clear!)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(null)
    expect(api.patchSessionMode).not.toHaveBeenCalled()
  })

  it('value = null: ни одна кнопка не активна, кнопки сброса нет', async () => {
    const container = await mount({ value: null, onChange: vi.fn(), allowClear: true })

    for (const label of ['chat.mode.plan', 'chat.mode.act', 'chat.mode.yolo']) {
      expect(modeButton(container, label).getAttribute('aria-pressed')).toBe('false')
    }
    expect(container.querySelector('[data-testid="mode-clear"]')).toBeNull()
  })

  it('disabled отключает кнопки в управляемом режиме', async () => {
    const onChange = vi.fn()
    const container = await mount({ value: 'plan', onChange, disabled: true })

    const plan = modeButton(container, 'chat.mode.plan')
    expect(plan.disabled).toBe(true)
    await click(plan)
    expect(onChange).not.toHaveBeenCalled()
  })
})
