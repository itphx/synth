import { describe, it, expect, beforeEach, vi } from 'vitest'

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

import { addonPanelTab, openAddonPanel } from './addonTabs'
import { useUIStore } from '@/stores/useUIStore'

const PANEL = { id: 'drafts', title: 'Черновики' }

beforeEach(() => {
  useUIStore.setState({
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
    selectedProjectId: null,
  })
})

describe('lib/addonTabs — единый путь открытия панели аддона (ADR-166 §3)', () => {
  it('addonPanelTab: id, тип, заголовок и data (projectId опционален)', () => {
    expect(addonPanelTab('synth-media', PANEL)).toEqual({
      id: 'addon-synth-media-drafts',
      type: 'addon-panel',
      title: 'Черновики',
      data: {
        addonPack: 'synth-media',
        addonPanelId: 'drafts',
        projectId: undefined,
      },
    })
    expect(addonPanelTab('synth-media', PANEL, 'p1').data.projectId).toBe('p1')
  })

  it('openAddonPanel: открывает вкладку с projectId выделенного проекта', () => {
    useUIStore.setState({ selectedProjectId: 'p9' })

    openAddonPanel('synth-media', PANEL)

    const s = useUIStore.getState()
    expect(s.centerTabs).toHaveLength(1)
    expect(s.centerTabs[0]).toEqual({
      id: 'addon-synth-media-drafts',
      type: 'addon-panel',
      title: 'Черновики',
      data: { addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p9' },
    })
    expect(s.activeCenterTabId).toBe('addon-synth-media-drafts')
  })

  it('openAddonPanel: повторное открытие фокусирует существующую вкладку, не дублирует', () => {
    openAddonPanel('synth-media', PANEL)
    openAddonPanel('synth-media', PANEL)

    expect(useUIStore.getState().centerTabs).toHaveLength(1)
  })

  it('openAddonPanel: без выделенного проекта projectId не задан', () => {
    openAddonPanel('synth-media', PANEL)
    expect(useUIStore.getState().centerTabs[0]!.data.projectId).toBeUndefined()
  })
})
