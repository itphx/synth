import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в сторах пишет в localStorage — в Node/vitest его нет.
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

import { DockedPanel, dockPanelWidth } from './DockedPanel'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderDock(props: {
  side?: 'left' | 'right'
  fullWidth?: boolean
  onClose?: () => void
  onTogglePin?: () => void
}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <DockedPanel
          side={props.side ?? 'left'}
          fullWidth={props.fullWidth ?? false}
          onClose={props.onClose ?? (() => {})}
          onTogglePin={props.onTogglePin ?? (() => {})}
        >
          <div data-testid="dock-body">body</div>
        </DockedPanel>
      </I18nProvider>,
    )
  })
  return container
}

const aside = (container: HTMLElement): HTMLElement =>
  container.querySelector('aside') as HTMLElement

const buttonByTitle = (container: HTMLElement, title: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((b) => b.getAttribute('title') === title) as HTMLButtonElement

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

describe('DockedPanel — закреплённая панель в потоке', () => {
  it('рендерится без backdrop и без оверлей-обёртки', async () => {
    const container = await renderDock({})

    expect(container.querySelector('.mobile-drawer-root')).toBeNull()
    expect(container.querySelector('.mobile-drawer-backdrop')).toBeNull()
    expect(aside(container)).toBeTruthy()
    expect(container.querySelector('[data-testid="dock-body"]')).toBeTruthy()
  })

  it('fullWidth: панель занимает всю ширину', async () => {
    const container = await renderDock({ fullWidth: true })

    expect(aside(container).style.width).toBe('100%')
    expect(aside(container).style.minWidth).toBe('100%')
  })

  it('иначе — ширина дока min(22.5rem, 86vw)', async () => {
    const container = await renderDock({ fullWidth: false })

    // jsdom не разбирает `min()` в inline-стиле (значение отбрасывается целиком),
    // поэтому саму ширину проверяем по хелперу, а разметку — по отсутствию
    // растяжения на весь экран.
    expect(dockPanelWidth(false)).toBe('min(22.5rem, 86vw)')
    expect(dockPanelWidth(true)).toBe('100%')
    expect(aside(container).style.minWidth).toBe('')
  })

  it('сторона задаёт границу панели', async () => {
    const left = await renderDock({ side: 'left' })
    expect(aside(left).className).toContain('border-r')

    const right = await renderDock({ side: 'right' })
    expect(aside(right).className).toContain('border-l')
  })

  it('кнопка закрепления нажата (aria-pressed) и открепляет панель', async () => {
    const onTogglePin = vi.fn()
    const container = await renderDock({ onTogglePin })

    const pin = buttonByTitle(container, enDict['header.unpinPanel'])
    expect(pin).toBeTruthy()
    expect(pin.getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      pin.click()
    })
    expect(onTogglePin).toHaveBeenCalledTimes(1)
  })

  it('крестик закрывает панель', async () => {
    const onClose = vi.fn()
    const container = await renderDock({ onClose })

    const close = buttonByTitle(container, enDict['header.hideLeftPanel'])
    expect(close).toBeTruthy()

    await act(async () => {
      close.click()
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('в шапке левой панели крестик в левом углу (close → pin)', async () => {
    const container = await renderDock({ side: 'left' })

    const header = container.querySelector('aside > div')!
    const titles = [...header.querySelectorAll('button')].map((b) => b.getAttribute('title'))

    expect(titles).toEqual([enDict['header.hideLeftPanel'], enDict['header.unpinPanel']])
  })

  it('в шапке правой панели крестик в правом углу (pin → close)', async () => {
    const container = await renderDock({ side: 'right' })

    const header = container.querySelector('aside > div')!
    const titles = [...header.querySelectorAll('button')].map((b) => b.getAttribute('title'))

    expect(titles).toEqual([enDict['header.unpinPanel'], enDict['header.hideRightPanel']])
  })
})
