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

import { PanelTabs, type PanelTabItem } from './PanelTabs'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TABS: readonly PanelTabItem[] = [
  { id: 'one', icon: 'folder-3', labelKey: 'leftPanel.tab.projects' },
  { id: 'two', icon: 'file-text', labelKey: 'leftPanel.tab.files' },
  { id: 'three', icon: 'git-branch', labelKey: 'leftPanel.tab.git' },
]

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderTabs(props: {
  activeId?: string
  iconsOnly?: boolean
  isDisabled?: (tab: PanelTabItem) => boolean
  onSelect?: (id: string) => void
}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <PanelTabs
          tabs={TABS}
          activeId={props.activeId ?? 'one'}
          onSelect={props.onSelect ?? (() => {})}
          iconsOnly={props.iconsOnly ?? false}
          isDisabled={props.isDisabled}
        />
      </I18nProvider>,
    )
  })
  return container
}

const button = (container: HTMLElement, id: string): HTMLButtonElement =>
  container.querySelector(`[data-panel-tab="${id}"]`) as HTMLButtonElement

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

describe('PanelTabs — единый переключатель вкладок панели', () => {
  it('рендерит все вкладки с подписями', async () => {
    const container = await renderTabs({})

    expect(container.querySelectorAll('[data-panel-tab]')).toHaveLength(TABS.length)
    expect(button(container, 'one').textContent).toBe(enDict['leftPanel.tab.projects'])
    expect(button(container, 'two').textContent).toBe(enDict['leftPanel.tab.files'])
    expect(button(container, 'three').textContent).toBe(enDict['leftPanel.tab.git'])
  })

  it('активная вкладка выделена общим фоном', async () => {
    const container = await renderTabs({ activeId: 'two' })

    expect(button(container, 'two').className).toContain('bg-primary/15')
    expect(button(container, 'two').className).toContain('text-foreground')
    expect(button(container, 'one').className).not.toContain('bg-primary/15')
  })

  it('iconsOnly скрывает подписи, оставляя иконки', async () => {
    const container = await renderTabs({ iconsOnly: true })

    expect(container.querySelectorAll('[data-tab-label]')).toHaveLength(0)
    expect(container.querySelectorAll('svg')).toHaveLength(TABS.length)
    expect(button(container, 'one').className).toContain('min-w-0')
  })

  it('недоступная вкладка не вызывает onSelect и помечена aria-disabled', async () => {
    const onSelect = vi.fn()
    const container = await renderTabs({
      onSelect,
      isDisabled: (tab) => tab.id === 'two',
    })

    const disabled = button(container, 'two')
    expect(disabled.disabled).toBe(true)
    expect(disabled.getAttribute('aria-disabled')).toBe('true')
    expect(disabled.className).toContain('opacity-50')

    await act(async () => {
      disabled.click()
    })
    expect(onSelect).not.toHaveBeenCalled()

    // Доступная вкладка работает как обычно.
    await act(async () => {
      button(container, 'three').click()
    })
    expect(onSelect).toHaveBeenCalledWith('three')
  })

  it('кнопки несут data-panel-tab и не занимают data-tab-id центральных вкладок', async () => {
    const container = await renderTabs({})

    for (const tab of TABS) {
      expect(button(container, tab.id)).toBeTruthy()
    }
    // `data-tab-id` — атрибут центральных вкладок: его правило высоты/кнопки
    // закрытия не должно ловить панельные кнопки.
    expect(container.querySelector('[data-tab-id]')).toBeNull()
  })
})
