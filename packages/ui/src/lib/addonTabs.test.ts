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

import {
  addonPanelTab,
  addonTabId,
  openAddonPanel,
  reconcileSingleAddonTabs,
} from './addonTabs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import type { AddonUiCatalogEntry } from '@/lib/api/packs'

const PANEL = { id: 'drafts', title: 'Черновики' }
const IDEAS = { id: 'ideas', title: 'Идеи' }

const addonTab = (
  id: string,
  pack: string,
  panelId: string,
  title = panelId,
): CenterTab => ({
  id,
  type: 'addon-panel',
  title,
  data: { addonPack: pack, addonPanelId: panelId },
})

const catalogOf = (
  name: string,
  singleTab: boolean,
  panels: Array<{ id: string; title: string }>,
): AddonUiCatalogEntry => ({
  name,
  version: '1.0.0',
  configured: true,
  singleTab,
  panels,
})

beforeEach(() => {
  useUIStore.setState({
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
    centerPaneAxis: 'row',
    selectedProjectId: null,
  })
})

describe('lib/addonTabs — единый путь открытия панели аддона (ADR-166 §5)', () => {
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

  it('addonPanelTab: singleTab — id addon-<pack>, title и data — панели', () => {
    expect(addonPanelTab('synth-media', PANEL, 'p1', { singleTab: true })).toEqual({
      id: 'addon-synth-media',
      type: 'addon-panel',
      title: 'Черновики',
      data: {
        addonPack: 'synth-media',
        addonPanelId: 'drafts',
        projectId: 'p1',
      },
    })
    expect(addonTabId('synth-media', 'drafts')).toBe('addon-synth-media-drafts')
    expect(addonTabId('synth-media', 'drafts', true)).toBe('addon-synth-media')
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

  it('openAddonPanel: singleTab создаёт вкладку addon-<pack> с panelId entry-панели', () => {
    openAddonPanel('synth-media', PANEL, { singleTab: true })

    const s = useUIStore.getState()
    expect(s.centerTabs).toEqual([
      {
        id: 'addon-synth-media',
        type: 'addon-panel',
        title: 'Черновики',
        data: { addonPack: 'synth-media', addonPanelId: 'drafts', projectId: undefined },
      },
    ])
    expect(s.activeCenterTabId).toBe('addon-synth-media')
  })

  it('openAddonPanel: singleTab и вкладка уже есть — только фокус, раздел не сбрасывается', () => {
    useUIStore.setState({
      centerTabs: [
        { id: 'chat-1', type: 'chat', title: 'Чат', data: { sessionId: 's1' } },
        addonTab('addon-synth-media', 'synth-media', 'ideas', 'Идеи'),
      ],
      centerPanes: [
        { id: 'pane-1', tabIds: ['chat-1'], activeTabId: 'chat-1' },
        { id: 'pane-2', tabIds: ['addon-synth-media'], activeTabId: 'addon-synth-media' },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'chat-1',
    })

    openAddonPanel('synth-media', PANEL, { singleTab: true })

    const s = useUIStore.getState()
    expect(s.centerTabs).toHaveLength(2)
    const tab = s.centerTabs.find((t) => t.id === 'addon-synth-media')!
    expect(tab.title).toBe('Идеи')
    expect(tab.data.addonPanelId).toBe('ideas')
    expect(s.activePaneId).toBe('pane-2')
    expect(s.activeCenterTabId).toBe('addon-synth-media')
  })

  it('openAddonPanel: singleTab + navigate меняет panelId/заголовок существующей вкладки', () => {
    useUIStore.setState({
      centerTabs: [addonTab('addon-synth-media', 'synth-media', 'ideas', 'Идеи')],
      centerPanes: [{ id: 'pane-1', tabIds: ['addon-synth-media'], activeTabId: 'addon-synth-media' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-media',
    })

    openAddonPanel('synth-media', PANEL, { singleTab: true, navigate: true })

    const s = useUIStore.getState()
    expect(s.centerTabs).toHaveLength(1)
    expect(s.centerTabs[0]!.id).toBe('addon-synth-media')
    expect(s.centerTabs[0]!.title).toBe('Черновики')
    expect(s.centerTabs[0]!.data.addonPanelId).toBe('drafts')
  })
})

describe('reconcileSingleAddonTabs / collapseAddonTabs — одна вкладка на singleTab-пак', () => {
  it('reconcile сворачивает вкладки только паков с singleTab: true', () => {
    useUIStore.setState({
      centerTabs: [
        addonTab('addon-synth-media-ideas', 'synth-media', 'ideas', 'Идеи'),
        addonTab('addon-synth-media-drafts', 'synth-media', 'drafts', 'Черновики'),
        addonTab('addon-other-drafts', 'other', 'drafts', 'Другое'),
      ],
      centerPanes: [
        {
          id: 'pane-1',
          tabIds: [
            'addon-synth-media-ideas',
            'addon-synth-media-drafts',
            'addon-other-drafts',
          ],
          activeTabId: 'addon-synth-media-drafts',
        },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-media-drafts',
    })

    reconcileSingleAddonTabs([
      catalogOf('synth-media', true, [PANEL, IDEAS]),
      catalogOf('other', false, [PANEL]),
    ])

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['addon-synth-media', 'addon-other-drafts'])
    const kept = s.centerTabs[0]!
    // Сохраняется первая по порядку вкладка: её data.addonPanelId и title.
    expect(kept.title).toBe('Идеи')
    expect(kept.data.addonPanelId).toBe('ideas')
    expect(s.centerPanes[0]!.tabIds).toEqual(['addon-synth-media', 'addon-other-drafts'])
    expect(s.activeCenterTabId).toBe('addon-synth-media')
  })

  it('несколько вкладок пака в одной секции → одна; активная удалённая → фокус на оставленную', () => {
    useUIStore.setState({
      centerTabs: [
        addonTab('addon-synth-media-drafts', 'synth-media', 'drafts', 'Черновики'),
        addonTab('addon-synth-media-ideas', 'synth-media', 'ideas', 'Идеи'),
      ],
      centerPanes: [
        {
          id: 'pane-1',
          tabIds: ['addon-synth-media-drafts', 'addon-synth-media-ideas'],
          activeTabId: 'addon-synth-media-ideas',
        },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-media-ideas',
    })

    useUIStore.getState().collapseAddonTabs(['synth-media'])

    const s = useUIStore.getState()
    expect(s.centerTabs).toEqual([
      addonTab('addon-synth-media', 'synth-media', 'drafts', 'Черновики'),
    ])
    expect(s.centerPanes).toEqual([
      { id: 'pane-1', tabIds: ['addon-synth-media'], activeTabId: 'addon-synth-media' },
    ])
    expect(s.activeCenterTabId).toBe('addon-synth-media')
    expect(s.activePaneId).toBe('pane-1')
  })

  it('вкладки пака в двух секциях → одна в первой секции; активная из второй перенаправляется', () => {
    useUIStore.setState({
      centerTabs: [
        addonTab('addon-synth-media-ideas', 'synth-media', 'ideas', 'Идеи'),
        addonTab('addon-synth-media-drafts', 'synth-media', 'drafts', 'Черновики'),
        { id: 'chat-1', type: 'chat', title: 'Чат', data: { sessionId: 's1' } },
      ],
      centerPanes: [
        { id: 'pane-1', tabIds: ['addon-synth-media-ideas'], activeTabId: 'addon-synth-media-ideas' },
        {
          id: 'pane-2',
          tabIds: ['addon-synth-media-drafts', 'chat-1'],
          activeTabId: 'addon-synth-media-drafts',
        },
      ],
      activePaneId: 'pane-2',
      activeCenterTabId: 'addon-synth-media-drafts',
    })

    useUIStore.getState().collapseAddonTabs(['synth-media'])

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['addon-synth-media', 'chat-1'])
    expect(s.centerPanes).toEqual([
      { id: 'pane-1', tabIds: ['addon-synth-media'], activeTabId: 'addon-synth-media' },
      { id: 'pane-2', tabIds: ['chat-1'], activeTabId: 'chat-1' },
    ])
    // Удалённая активная вкладка → активной становится оставленная в её секции.
    expect(s.activePaneId).toBe('pane-1')
    expect(s.activeCenterTabId).toBe('addon-synth-media')
  })

  it('одна сохранённая вкладка addon-<pack>-<panel> переименовывается в addon-<pack>', () => {
    useUIStore.setState({
      centerTabs: [addonTab('addon-synth-media-drafts', 'synth-media', 'drafts', 'Черновики')],
      centerPanes: [
        { id: 'pane-1', tabIds: ['addon-synth-media-drafts'], activeTabId: 'addon-synth-media-drafts' },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-media-drafts',
    })

    useUIStore.getState().collapseAddonTabs(['synth-media'])

    const s = useUIStore.getState()
    expect(s.centerTabs).toEqual([
      addonTab('addon-synth-media', 'synth-media', 'drafts', 'Черновики'),
    ])
    expect(s.centerPanes[0]!.tabIds).toEqual(['addon-synth-media'])
    expect(s.activeCenterTabId).toBe('addon-synth-media')
  })

  it('идемпотентность: повторный вызов ничего не меняет и не уведомляет подписчиков', () => {
    useUIStore.setState({
      centerTabs: [
        addonTab('addon-synth-media-drafts', 'synth-media', 'drafts', 'Черновики'),
        addonTab('addon-synth-media-ideas', 'synth-media', 'ideas', 'Идеи'),
      ],
      centerPanes: [
        {
          id: 'pane-1',
          tabIds: ['addon-synth-media-drafts', 'addon-synth-media-ideas'],
          activeTabId: 'addon-synth-media-drafts',
        },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-media-drafts',
    })

    useUIStore.getState().collapseAddonTabs(['synth-media'])
    const after = useUIStore.getState().centerTabs
    const listener = vi.fn()
    const unsubscribe = useUIStore.subscribe(listener)
    try {
      useUIStore.getState().collapseAddonTabs(['synth-media'])
      expect(listener).not.toHaveBeenCalled()
      expect(useUIStore.getState().centerTabs).toBe(after)
    } finally {
      unsubscribe()
    }
  })

  it('reconcile с пустым каталогом / без singleTab — no-op', () => {
    const tabs = [addonTab('addon-synth-media-drafts', 'synth-media', 'drafts', 'Черновики')]
    useUIStore.setState({
      centerTabs: tabs,
      centerPanes: [
        { id: 'pane-1', tabIds: ['addon-synth-media-drafts'], activeTabId: 'addon-synth-media-drafts' },
      ],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-media-drafts',
    })
    const listener = vi.fn()
    const unsubscribe = useUIStore.subscribe(listener)
    try {
      reconcileSingleAddonTabs(null)
      reconcileSingleAddonTabs([catalogOf('synth-media', false, [PANEL])])
      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })
})
