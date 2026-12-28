import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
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

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CenterTabs } from './CenterTabs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'
import { Icon, type IconName } from '@/components/icon/Icon'

const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// jsdom не реализует scrollIntoView — его зовёт эффект CenterTabs.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderTabs(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <CenterTabs />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

function tabIconColor(container: HTMLElement, tabId: string): string {
  const svg = container.querySelector(`[data-tab-id="${tabId}"] svg`) as SVGElement | null
  expect(svg, `иконка таба ${tabId}`).not.toBeNull()
  return svg!.style.color
}

beforeEach(() => {
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: [],
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [
      { id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } },
      { id: 'tab-2', type: 'file-viewer', title: 'File', data: { filePath: '/a.ts' } },
    ],
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: null }],
  } as never)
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
  vi.clearAllMocks()
})

async function iconMarkup(name: IconName): Promise<string> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Icon name={name} className="size-4 shrink-0" />)
  })
  return container.innerHTML
}

describe('CenterTabs — иконка вкладки addon-panel из каталога (ADR-166 §3)', () => {
  it('иконка берётся из каталога UI-панелей (panels[].icon)', async () => {
    usePacksStore.setState({
      uiCatalog: [
        {
          name: 'synth-media',
          version: '1.0.0',
          configured: true,
          panels: [{ id: 'drafts', title: 'Черновики', icon: 'newspaper' }],
        },
      ],
      uiCatalogStatus: 'ready',
    })
    useUIStore.setState({
      activeCenterTabId: 'addon-synth-media-drafts',
      centerTabs: [
        {
          id: 'addon-synth-media-drafts',
          type: 'addon-panel',
          title: 'Черновики',
          data: { addonPack: 'synth-media', addonPanelId: 'drafts' },
        },
      ],
    })
    const container = await renderTabs()
    const svg = container.querySelector('[data-tab-id="addon-synth-media-drafts"] svg')
    expect(svg).not.toBeNull()
    expect(svg!.outerHTML).toBe(await iconMarkup('newspaper'))
  })

  it('без записи в каталоге/с неизвестным именем — fallback rocket', async () => {
    useUIStore.setState({
      activeCenterTabId: 'addon-synth-media-drafts',
      centerTabs: [
        {
          id: 'addon-synth-media-drafts',
          type: 'addon-panel',
          title: 'Черновики',
          data: { addonPack: 'synth-media', addonPanelId: 'drafts' },
        },
      ],
    })
    const container = await renderTabs()
    const svg = container.querySelector('[data-tab-id="addon-synth-media-drafts"] svg')
    expect(svg).not.toBeNull()
    expect(svg!.outerHTML).toBe(await iconMarkup('rocket'))
  })
})

describe('CenterTabs — цвет иконки сессионного таба', () => {
  it('при пустом session.color иконка таба сессии — --primary', async () => {
    const container = await renderTabs()
    expect(tabIconColor(container, 'tab-1')).toBe('var(--primary)')
  })

  it('заданный session.color определяет цвет иконки таба', async () => {
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: null, color: 'a7' }],
    } as never)
    const container = await renderTabs()
    expect(tabIconColor(container, 'tab-1')).toBe('var(--palette-7)')
  })

  it('инлайн-цвет не зависит от активности таба (неактивный таб сессии тоже --primary)', async () => {
    useUIStore.setState({
      activeCenterTabId: 'tab-2',
      centerTabs: [
        { id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } },
        { id: 'tab-2', type: 'file-viewer', title: 'File', data: { filePath: '/a.ts' } },
      ],
    })
    const container = await renderTabs()
    expect(tabIconColor(container, 'tab-1')).toBe('var(--primary)')
  })

  it('не-сессионный таб рендерится без inline-цвета (нейтральный)', async () => {
    const container = await renderTabs()
    expect(tabIconColor(container, 'tab-2')).toBe('')
  })
})

describe('CenterTabs — подтверждение закрытия грязной вкладки', () => {
  const editor = (editingState?: CenterTab['editingState']): CenterTab => ({
    id: 'edit-1',
    type: 'file-editor',
    title: 'a.ts',
    data: { projectId: 'p1', filePath: 'a.ts' },
    editingState,
  })

  function closeButton(container: HTMLElement, tabId: string): HTMLButtonElement {
    const btn = container.querySelector(`[data-tab-id="${tabId}"] button`)
    expect(btn, `кнопка закрытия таба ${tabId}`).not.toBeNull()
    return btn as HTMLButtonElement
  }

  it('dirty: отказ в подтверждении — вкладка не закрывается', async () => {
    confirmMock.mockResolvedValue(false)
    useUIStore.setState({ centerTabs: [editor('dirty')], activeCenterTabId: 'edit-1' })
    const container = await renderTabs()

    await act(async () => {
      closeButton(container, 'edit-1').click()
    })
    await act(async () => {})

    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Unsaved changes. Close anyway?', variant: 'warning' }),
    )
    expect(useUIStore.getState().centerTabs).toHaveLength(1)
  })

  it('dirty: подтверждение — вкладка закрывается', async () => {
    confirmMock.mockResolvedValue(true)
    useUIStore.setState({ centerTabs: [editor('dirty')], activeCenterTabId: 'edit-1' })
    const container = await renderTabs()

    await act(async () => {
      closeButton(container, 'edit-1').click()
    })
    await act(async () => {})

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().centerTabs).toHaveLength(0)
  })

  it('saving: закрывается без подтверждения', async () => {
    useUIStore.setState({ centerTabs: [editor('saving')], activeCenterTabId: 'edit-1' })
    const container = await renderTabs()

    await act(async () => {
      closeButton(container, 'edit-1').click()
    })
    await act(async () => {})

    expect(confirmMock).not.toHaveBeenCalled()
    expect(useUIStore.getState().centerTabs).toHaveLength(0)
  })
})
