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

const TABS: PanelTabItem[] = [
  { id: 'one', icon: 'folder-3', labelKey: 'leftPanel.tab.projects' },
  { id: 'two', icon: 'file-text', labelKey: 'leftPanel.tab.files' },
]

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderTabs(props: {
  activeId?: string
  iconsOnly?: boolean
  onSelect?: (id: string) => void
  isDisabled?: (tab: PanelTabItem) => boolean
  titleFor?: (tab: PanelTabItem, disabled: boolean) => string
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
          titleFor={props.titleFor}
        />
      </I18nProvider>,
    )
  })
  return container
}

const tabButton = (container: HTMLElement, id: string): HTMLButtonElement =>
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

describe('PanelTabs — общий переключатель вкладок панели', () => {
  it('рендерит по кнопке на вкладку с общим атрибутом data-panel-tab', async () => {
    const container = await renderTabs({})

    expect(container.querySelectorAll('[data-panel-tab]')).toHaveLength(TABS.length)
    expect(container.querySelector('[data-tab-id]')).toBeNull()
    expect(tabButton(container, 'one').textContent).toContain(enDict['leftPanel.tab.projects'])
  })

  it('активная вкладка выделена, остальные — нет', async () => {
    const container = await renderTabs({ activeId: 'two' })

    expect(tabButton(container, 'two').className).toContain('bg-primary/15')
    expect(tabButton(container, 'one').className).not.toContain('bg-primary/15')
  })

  it('iconsOnly: подписи скрыты, иконки остаются', async () => {
    const container = await renderTabs({ iconsOnly: true })

    expect(container.querySelector('[data-tab-label]')).toBeNull()
    expect(tabButton(container, 'one').querySelector('svg')).toBeTruthy()
  })

  it('клик по вкладке отдаёт её id', async () => {
    const onSelect = vi.fn()
    const container = await renderTabs({ onSelect })

    await act(async () => {
      tabButton(container, 'two').click()
    })

    expect(onSelect).toHaveBeenCalledWith('two')
  })

  it('недоступная вкладка не переключается и объясняет причину', async () => {
    const onSelect = vi.fn()
    const container = await renderTabs({
      onSelect,
      isDisabled: (tab) => tab.id === 'two',
      titleFor: (_tab, disabled) => (disabled ? 'needs session' : 'ok'),
    })

    const disabled = tabButton(container, 'two')
    expect(disabled.disabled).toBe(true)
    expect(disabled.getAttribute('aria-disabled')).toBe('true')
    expect(disabled.getAttribute('title')).toBe('needs session')

    await act(async () => {
      disabled.click()
    })
    expect(onSelect).not.toHaveBeenCalled()
  })
})
