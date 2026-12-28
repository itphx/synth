import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) пишет в localStorage, useAdaptiveIcons — ResizeObserver; в jsdom нет.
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
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'ResizeObserver', { value: ResizeObserverStub, configurable: true })
  }
})

const state = vi.hoisted(() => ({
  deviceType: 'desktop' as 'desktop' | 'phone' | 'tablet',
  terminalOpen: vi.fn(),
}))

vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: state.deviceType, isTouch: state.deviceType !== 'desktop' }),
}))
vi.mock('@/hooks/useTerminalLauncher', () => ({
  useTerminalLauncher: () => ({
    liveTerminal: undefined,
    sessionTerminals: [],
    hasTerminal: false,
    open: state.terminalOpen,
    createAnother: vi.fn(),
    busy: false,
  }),
}))
// Тяжёлое содержимое вкладок в этом тесте не нужно: проверяется только шапка панели.
vi.mock('./left-panel/ProjectsTab', () => ({ ProjectsTab: () => null }))
vi.mock('./left-panel/FilesTab', () => ({ FilesTab: () => null }))
vi.mock('./left-panel/GitTab', () => ({ GitTab: () => null }))
vi.mock('./left-panel/PipelinesTab', () => ({ PipelinesTab: () => null }))
vi.mock('./ContextTab', () => ({ ContextTab: () => null }))
vi.mock('./ReferencesTab', () => ({ ReferencesTab: () => null }))
vi.mock('@/lib/api/synthApi', () => ({ synthApi: {} }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { LeftPanel } from './LeftPanel'
import { RightPanel } from './RightPanel'
import { LEFT_TABS, RIGHT_TABS } from '@/components/layout/panelTabsConfig'
import { usePacksStore } from '@/stores/packsStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const CATALOG = [
  {
    name: 'synth-media',
    version: '1.0.0',
    configured: true,
    panels: [
      { id: 'drafts', title: 'Черновики', icon: 'newspaper' },
      { id: 'ideas', title: 'Идеи' },
    ],
  },
]

async function renderPanel(node: React.ReactNode): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  await act(async () => {})
  return container
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

beforeEach(() => {
  vi.clearAllMocks()
  state.deviceType = 'desktop'
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: CATALOG,
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useUserSettingsStore.setState({
    pinnedSessions: [],
    favoriteProjects: [],
    treeSortMode: 'updated',
    addonRailPins: [{ pack: 'synth-media', panel: 'ideas', side: 'right' }],
    loading: false,
    error: null,
  })
  const ui = useUIStore.getState()
  useUIStore.setState({
    leftPanel: { ...ui.leftPanel, isOpen: true },
    rightPanel: { ...ui.rightPanel, isOpen: true },
    leftPanelTab: 'projects',
    rightPanelTab: 'context',
    selectedProjectId: null,
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
  })
  useAuthStore.setState({ user: { id: 'u1', username: 'admin', roles: ['ADMIN'] } as never })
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

describe('LeftPanel/RightPanel — десктоп: PanelTabs не рендерится (ADR-166 §3)', () => {
  it('левая панель на десктопе не рисует PanelTabs и мобильные ряды аддонов', async () => {
    const container = await renderPanel(<LeftPanel />)

    expect(container.querySelectorAll('[data-panel-tab]')).toHaveLength(0)
    expect(container.querySelector('[data-tab-row]')).toBeNull()
    expect(byTestId(container, 'panel-rail-addon-synth-media-drafts')).toBeNull()
  })

  it('правая панель на десктопе не рисует PanelTabs и мобильные ряды', async () => {
    const container = await renderPanel(<RightPanel />)

    expect(container.querySelectorAll('[data-panel-tab]')).toHaveLength(0)
    expect(container.querySelector('[data-tab-row]')).toBeNull()
    expect(byTestId(container, 'panel-rail-terminal')).toBeNull()
    expect(byTestId(container, 'panel-rail-kanban')).toBeNull()
  })
})

describe('LeftPanel/RightPanel — мобильный: системные вкладки + ряды аддонов (ADR-166 §3)', () => {
  beforeEach(() => {
    state.deviceType = 'phone'
  })

  it('левая панель: системные вкладки PanelTabs и ряд закреплённых за левую сторону аддонов', async () => {
    const container = await renderPanel(<LeftPanel />)

    const ids = [...container.querySelectorAll('[data-panel-tab]')].map((b) =>
      b.getAttribute('data-panel-tab'),
    )
    expect(ids).toEqual(LEFT_TABS.map((tab) => tab.id))
    // drafts — дефолт left; ideas закреплена справа — в левом ряду её нет.
    expect(byTestId(container, 'panel-rail-addon-synth-media-drafts')).toBeTruthy()
    expect(byTestId(container, 'panel-rail-addon-synth-media-ideas')).toBeNull()
  })

  it('левая панель: тап по кнопке аддона открывает вкладку addon-panel', async () => {
    const container = await renderPanel(<LeftPanel />)
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')

    await act(async () => {
      button!.click()
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'addon-synth-media-drafts')
    expect(tab).toBeTruthy()
    expect(tab?.type).toBe('addon-panel')
  })

  it('правая панель: PanelTabs (9), быстрые кнопки и ряд аддонов правой стороны', async () => {
    const container = await renderPanel(<RightPanel />)

    const ids = [...container.querySelectorAll('[data-panel-tab]')].map((b) =>
      b.getAttribute('data-panel-tab'),
    )
    expect(ids).toEqual(RIGHT_TABS.map((tab) => tab.id))
    expect(byTestId(container, 'panel-rail-terminal')).toBeTruthy()
    expect(byTestId(container, 'panel-rail-kanban')).toBeTruthy()
    expect(byTestId(container, 'panel-rail-addon-synth-media-ideas')).toBeTruthy()
    expect(byTestId(container, 'panel-rail-addon-synth-media-drafts')).toBeNull()
  })
})
