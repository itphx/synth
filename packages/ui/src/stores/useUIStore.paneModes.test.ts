import { describe, it, expect, beforeEach, vi } from 'vitest'

// persist (zustand) захватывает localStorage при импорте стора — заглушка до импорта.
const storage = vi.hoisted(() => {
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
  return ls
})

import { useUIStore, type CenterTab } from './useUIStore'
import { CENTER_PANE_1, CENTER_PANE_2 } from './centerTabs'

const tab = (id: string, title = id): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId: id },
})

function reset(): void {
  storage.clear()
  useUIStore.setState({
    centerTabs: [],
    activeCenterTabId: null,
    centerPanes: [{ id: CENTER_PANE_1, tabIds: [], activeTabId: null }],
    activePaneId: CENTER_PANE_1,
    centerPaneRatio: 0.5,
    centerPaneAxis: 'row',
    centerPaneColumnRatio: 0.5,
    centerExpandedPaneId: null,
    centerFullscreenPaneId: null,
    selectedProjectId: null,
    mobileLeftOpen: false,
    mobileLeftPinned: false,
  })
}

/** Одна секция с вкладками a,b. */
function onePane(): void {
  useUIStore.getState().openTab(tab('a'))
  useUIStore.getState().openTab(tab('b'))
}

/** Две секции: pane-1 [a], pane-2 [b]; активна pane-2. */
function twoPanes(): void {
  onePane()
  useUIStore.getState().splitPane('b')
}

describe('useUIStore — временно расширенная секция (centerExpandedPaneId)', () => {
  beforeEach(() => reset())

  it('при одной секции расширить нечего — togglePaneExpanded даёт null', () => {
    onePane()
    useUIStore.getState().togglePaneExpanded(CENTER_PANE_1)
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()

    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()
  })

  it('togglePaneExpanded: расширяет секцию, повторный клик — снимает; переключение на другую', () => {
    twoPanes()
    useUIStore.getState().togglePaneExpanded(CENTER_PANE_2)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_2)

    useUIStore.getState().togglePaneExpanded(CENTER_PANE_2)
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()

    useUIStore.getState().togglePaneExpanded(CENTER_PANE_1)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_1)

    // Расширение другой секции переключает, а не копит.
    useUIStore.getState().togglePaneExpanded(CENTER_PANE_2)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_2)
  })

  it('setCenterExpandedPane: устанавливает, снимает null; несуществующий id — null', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_1)

    useUIStore.getState().setCenterExpandedPane(null)
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()

    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_2)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_2)

    useUIStore.getState().setCenterExpandedPane('ghost')
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()
  })

  it('togglePaneExpanded с несуществующим id — null', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)
    useUIStore.getState().togglePaneExpanded('ghost')
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()
  })

  it('splitPane из одной секции: создаёт вторую, expanded остаётся null', () => {
    onePane()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()

    useUIStore.getState().splitPane('b')
    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerExpandedPaneId).toBeNull()
  })

  it('closePane закрываемой секции сбрасывает expanded', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_2)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_2)

    useUIStore.getState().closePane(CENTER_PANE_2)
    expect(useUIStore.getState().centerPanes).toHaveLength(1)
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()
  })

  it('переход к одной секции (closePane соседней) сбрасывает expanded', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_2)

    useUIStore.getState().closePane(CENTER_PANE_1)
    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerExpandedPaneId).toBeNull()
  })

  it('закрытие последней вкладки второй секции (остаётся одна) сбрасывает expanded', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)

    useUIStore.getState().closeTab('b')
    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerExpandedPaneId).toBeNull()
  })
})

describe('useUIStore — полноэкранная секция (centerFullscreenPaneId)', () => {
  beforeEach(() => reset())

  it('togglePaneFullscreen: вход активирует секцию, повторный клик — выход', () => {
    twoPanes()
    // Сразу после splitPane активна pane-2; переводим активность на pane-1.
    useUIStore.getState().setActivePane(CENTER_PANE_1)
    expect(useUIStore.getState().activePaneId).toBe(CENTER_PANE_1)
    expect(useUIStore.getState().activeCenterTabId).toBe('a')

    useUIStore.getState().togglePaneFullscreen(CENTER_PANE_2)
    let s = useUIStore.getState()
    expect(s.centerFullscreenPaneId).toBe(CENTER_PANE_2)
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('b')

    useUIStore.getState().togglePaneFullscreen(CENTER_PANE_2)
    s = useUIStore.getState()
    expect(s.centerFullscreenPaneId).toBeNull()
    expect(s.activePaneId).toBe(CENTER_PANE_2)
  })

  it('setCenterFullscreenPane: вход активирует секцию, null — выход', () => {
    twoPanes()
    useUIStore.getState().setActivePane(CENTER_PANE_2)
    expect(useUIStore.getState().activePaneId).toBe(CENTER_PANE_2)

    useUIStore.getState().setCenterFullscreenPane(CENTER_PANE_1)
    let s = useUIStore.getState()
    expect(s.centerFullscreenPaneId).toBe(CENTER_PANE_1)
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('a')

    useUIStore.getState().setCenterFullscreenPane(null)
    s = useUIStore.getState()
    expect(s.centerFullscreenPaneId).toBeNull()
    expect(s.activePaneId).toBe(CENTER_PANE_1)
  })

  it('несуществующий id — состояние не меняется', () => {
    twoPanes()
    const before = useUIStore.getState()
    useUIStore.getState().setCenterFullscreenPane('ghost')
    expect(useUIStore.getState()).toBe(before)
    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()

    useUIStore.getState().togglePaneFullscreen('ghost')
    expect(useUIStore.getState()).toBe(before)
    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
  })

  it('closePane закрываемой секции сбрасывает fullscreen', () => {
    twoPanes()
    useUIStore.getState().setCenterFullscreenPane(CENTER_PANE_2)
    expect(useUIStore.getState().centerFullscreenPaneId).toBe(CENTER_PANE_2)

    useUIStore.getState().closePane(CENTER_PANE_2)
    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerFullscreenPaneId).toBeNull()
  })

  it('закрытие последней вкладки второй секции сбрасывает fullscreen, если он был на ней', () => {
    twoPanes()
    useUIStore.getState().setCenterFullscreenPane(CENTER_PANE_2)

    useUIStore.getState().closeTab('b')
    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerPanes[0].id).toBe(CENTER_PANE_1)
    expect(s.centerFullscreenPaneId).toBeNull()
  })

  it('полноэкранная секция и expanded независимы: вход в fullscreen не сбрасывает expanded', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)
    useUIStore.getState().setCenterFullscreenPane(CENTER_PANE_2)
    const s = useUIStore.getState()
    expect(s.centerExpandedPaneId).toBe(CENTER_PANE_1)
    expect(s.centerFullscreenPaneId).toBe(CENTER_PANE_2)
  })
})

describe('useUIStore — временные режимы не персистятся', () => {
  beforeEach(() => reset())

  it('partialize не содержит centerExpandedPaneId/centerFullscreenPaneId', () => {
    twoPanes()
    useUIStore.getState().setCenterExpandedPane(CENTER_PANE_1)
    useUIStore.getState().setCenterFullscreenPane(CENTER_PANE_2)
    expect(useUIStore.getState().centerExpandedPaneId).toBe(CENTER_PANE_1)
    expect(useUIStore.getState().centerFullscreenPaneId).toBe(CENTER_PANE_2)

    const partialize = useUIStore.persist.getOptions().partialize
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect('centerExpandedPaneId' in persisted).toBe(false)
    expect('centerFullscreenPaneId' in persisted).toBe(false)
  })

  it('rehydrate сбрасывает режимы (даже если они были в сохранённом состоянии)', async () => {
    storage.setItem(
      'synth-ui-settings',
      JSON.stringify({
        state: {
          centerTabs: [tab('a')],
          activeCenterTabId: 'a',
          centerPanes: [
            { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
            { id: CENTER_PANE_2, tabIds: [], activeTabId: null },
          ],
          centerExpandedPaneId: CENTER_PANE_1,
          centerFullscreenPaneId: CENTER_PANE_1,
        },
        version: 0,
      }),
    )
    await useUIStore.persist.rehydrate()
    const s = useUIStore.getState()
    expect(s.centerExpandedPaneId).toBeNull()
    expect(s.centerFullscreenPaneId).toBeNull()
  })
})
