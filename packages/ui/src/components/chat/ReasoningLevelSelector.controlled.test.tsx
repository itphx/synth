/**
 * ReasoningLevelSelector: управляемый режим (`value`/`onChange`) — для панелей,
 * где селектор задаёт значение, а не настройку сессии (проектные умолчания).
 *
 * Контракт:
 * - набор уровней — по `providerName` (провайдер переданного имени, а не стор);
 * - выбор → только `onChange(level)` (без `synthApi.updateSession`);
 * - `allowClear` — пункт «Не задано» → `onChange(null)`;
 * - `value === null` — триггер показывает «по умолчанию».
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: 'desktop', isTouch: false }),
}))

const api = vi.hoisted(() => ({
  updateSession: vi.fn(async () => ({ id: 's1', settings: {} })),
}))
vi.mock('@/lib/api/synthApi', () => ({ synthApi: api }))

if (typeof Element.prototype.scrollTo !== 'function') Element.prototype.scrollTo = () => {}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { ReasoningLevelSelector } from './ReasoningLevelSelector'
import { useProvidersStore } from '@/stores/providersStore'

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(props: Parameters<typeof ReasoningLevelSelector>[0]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ReasoningLevelSelector {...props} />)
  })
  await flush()
  return container
}

async function openMenu(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector('button[aria-haspopup]') as HTMLElement
  expect(trigger).toBeTruthy()
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  })
  await flush()
}

function menuItems(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll('[role="menuitem"]')) as HTMLElement[]
}

async function clickItem(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  useProvidersStore.setState({
    providers: [
      { name: 'anthropic-on', type: 'anthropic', icon: '', url: '', model: '', enabled: true },
      { name: 'openai-on', type: 'openai', icon: '', url: '', model: '', enabled: true },
    ],
    selectedProviderName: 'openai-on',
  })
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

describe('ReasoningLevelSelector: управляемый режим', () => {
  it('набор уровней — по providerName (anthropic: default/none/high), выбор → onChange без записи', async () => {
    const onChange = vi.fn()
    const container = await mount({
      value: 'low',
      onChange,
      providerName: 'anthropic-on',
      allowClear: true,
    })

    await openMenu(container)
    const text = document.body.textContent ?? ''
    expect(text).toContain('chat.reasoning.high')
    expect(text).toContain('chat.reasoning.none')
    // У anthropic нет medium, хотя выбранный в сторе провайдер (openai) его даёт.
    expect(text).not.toContain('chat.reasoning.medium')

    const high = menuItems().find((el) => el.textContent?.includes('chat.reasoning.high'))
    expect(high).toBeDefined()
    await clickItem(high!)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('high')
    expect(api.updateSession).not.toHaveBeenCalled()
  })

  it('allowClear: пункт «Не задано» → onChange(null)', async () => {
    const onChange = vi.fn()
    const container = await mount({
      value: 'high',
      onChange,
      providerName: 'anthropic-on',
      allowClear: true,
    })

    await openMenu(container)
    const clear = menuItems().find((el) => el.textContent?.includes('chat.reasoning.notSet'))
    expect(clear).toBeDefined()
    await clickItem(clear!)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(null)
    expect(api.updateSession).not.toHaveBeenCalled()
  })

  it('value = null показывает «по умолчанию»', async () => {
    const container = await mount({ value: null, onChange: vi.fn(), providerName: 'anthropic-on' })
    expect(container.textContent).toContain('chat.reasoning.default')
  })
})
