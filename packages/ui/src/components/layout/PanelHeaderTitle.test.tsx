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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useUIStore } from '@/stores/useUIStore'
import { Sidebar } from './Sidebar'
import { DockedPanel } from './DockedPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function render(element: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{element}</I18nProvider>)
  })
  return container
}

function title(container: HTMLElement, side: 'left' | 'right'): string | null {
  return container.querySelector(`[data-testid="panel-header-title-${side}"]`)?.textContent ?? null
}

describe('PanelHeaderTitle — имя открытой вкладки в шапке панели (ADR-166 §3)', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    useUIStore.setState({ leftPanelTab: 'projects', rightPanelTab: 'context' })
  })

  afterEach(async () => {
    while (roots.length > 0) {
      const { root, container } = roots.pop()!
      await act(async () => root.unmount())
      container.remove()
    }
    document.body.innerHTML = ''
  })

  it('шапка десктопной панели (Sidebar) показывает имя активной вкладки и меняет его при переключении', async () => {
    const left = await render(
      <Sidebar side="left" width={320} isOpen onWidthChange={() => {}}>
        <div />
      </Sidebar>,
    )
    expect(title(left, 'left')).toBe(enDict['leftPanel.tab.projects'])

    await act(async () => {
      useUIStore.setState({ leftPanelTab: 'git' })
    })
    expect(title(left, 'left')).toBe(enDict['leftPanel.tab.git'])

    const right = await render(
      <Sidebar side="right" width={320} isOpen onWidthChange={() => {}}>
        <div />
      </Sidebar>,
    )
    expect(title(right, 'right')).toBe(enDict['rightPanel.tab.context'])

    await act(async () => {
      useUIStore.setState({ rightPanelTab: 'secrets' })
    })
    expect(title(right, 'right')).toBe(enDict['rightPanel.tab.secrets'])
  })

  it('шапка мобильной панели (PanelShell/DockedPanel) показывает имя активной вкладки', async () => {
    const container = await render(
      <DockedPanel side="left" fullWidth={false} onClose={() => {}} onTogglePin={() => {}}>
        <div />
      </DockedPanel>,
    )
    expect(title(container, 'left')).toBe(enDict['leftPanel.tab.projects'])

    await act(async () => {
      useUIStore.setState({ leftPanelTab: 'files' })
    })
    expect(title(container, 'left')).toBe(enDict['leftPanel.tab.files'])
  })
})
