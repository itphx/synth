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
import { CENTER_PANE_1, CENTER_PANE_2, normalizeCenterPanes } from './centerTabs'

const tab = (id: string, extra: Partial<CenterTab> = {}): CenterTab => ({
  id,
  type: 'chat',
  title: id,
  data: { sessionId: id },
  ...extra,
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
    selectedProjectId: null,
    mobileLeftOpen: false,
    mobileLeftPinned: false,
  })
}

async function rehydrateWith(state: Record<string, unknown>): Promise<void> {
  storage.setItem('synth-ui-settings', JSON.stringify({ state, version: 0 }))
  await useUIStore.persist.rehydrate()
}

describe('useUIStore — закреплённые (pinned) вкладки', () => {
  beforeEach(() => reset())

  it('setTabPinned(true): вкладка в конец закреплённых и снимает preview', () => {
    useUIStore.setState({
      centerTabs: [
        tab('p1', { pinned: true }),
        tab('p2', { preview: true }),
        tab('u'),
      ],
      activeCenterTabId: 'u',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['p1', 'u', 'p2'], activeTabId: 'u' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().setTabPinned('p2', true)

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['p1', 'p2', 'u'])
    const p2 = s.centerTabs.find((t) => t.id === 'p2')
    expect(p2?.pinned).toBe(true)
    expect(p2?.preview).toBeUndefined()
  })

  it('setTabPinned(false): вкладка в начало группы незакреплённых', () => {
    useUIStore.setState({
      centerTabs: [
        tab('p1', { pinned: true }),
        tab('p2', { pinned: true }),
        tab('u1'),
        tab('u2'),
      ],
      activeCenterTabId: 'u1',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['p1', 'p2', 'u1', 'u2'], activeTabId: 'u1' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().setTabPinned('p1', false)

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['p2', 'p1', 'u1', 'u2'])
    expect(s.centerTabs.find((t) => t.id === 'p1')?.pinned).toBeUndefined()
    expect(s.centerPanes[0].activeTabId).toBe('u1')
  })

  it('setTabPinned: неизвестная вкладка — no-op, повтор идемпотентен', () => {
    useUIStore.setState({
      centerTabs: [tab('a', { pinned: true }), tab('b')],
      activeCenterTabId: 'a',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'a' }],
      activePaneId: CENTER_PANE_1,
    })
    const before = useUIStore.getState()

    useUIStore.getState().setTabPinned('ghost', true)
    expect(useUIStore.getState().centerTabs).toBe(before.centerTabs)

    useUIStore.getState().setTabPinned('a', true)
    const after = useUIStore.getState()
    expect(after.centerTabs).toBe(before.centerTabs)
    expect(after.centerPanes[0].tabIds).toEqual(['a', 'b'])
  })

  it('normalizeCenterPanes стабильно держит pinned впереди, сохраняя активную вкладку', () => {
    const norm = normalizeCenterPanes(
      [{ id: CENTER_PANE_1, tabIds: ['u1', 'p1', 'u2', 'p2'], activeTabId: 'u2' }],
      [
        tab('u1'),
        tab('p1', { pinned: true }),
        tab('u2'),
        tab('p2', { pinned: true }),
        tab('p3', { pinned: true }),
      ],
      'u2',
      CENTER_PANE_1,
    )

    expect(norm.centerPanes[0].tabIds).toEqual(['p1', 'p2', 'p3', 'u1', 'u2'])
    expect(norm.centerPanes[0].activeTabId).toBe('u2')
    expect(norm.activeCenterTabId).toBe('u2')
  })

  it('normalizeCenterPanes: pinned-first в каждой секции, пустая секция не живёт', () => {
    const norm = normalizeCenterPanes(
      [
        { id: CENTER_PANE_1, tabIds: ['u', 'p'], activeTabId: 'u' },
        { id: CENTER_PANE_2, tabIds: ['v', 'q'], activeTabId: 'q' },
      ],
      [
        tab('u'),
        tab('p', { pinned: true }),
        tab('v'),
        tab('q', { pinned: true }),
      ],
      null,
      CENTER_PANE_1,
    )

    expect(norm.centerPanes[0].tabIds).toEqual(['p', 'u'])
    expect(norm.centerPanes[1].tabIds).toEqual(['q', 'v'])
    expect(norm.centerPanes[0].activeTabId).toBe('u')
    expect(norm.centerPanes[1].activeTabId).toBe('q')

    const empty = normalizeCenterPanes(undefined, [], null)
    expect(empty.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: [], activeTabId: null },
    ])
  })

  it('reorderPaneTabs не смешивает группы, внутри группы перестановка работает', () => {
    useUIStore.setState({
      centerTabs: [
        tab('p1', { pinned: true }),
        tab('p2', { pinned: true }),
        tab('u1'),
        tab('u2'),
      ],
      activeCenterTabId: 'p1',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['p1', 'p2', 'u1', 'u2'], activeTabId: 'p1' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    // Закреплённую нельзя утащить в зону незакреплённых: индекс прижат к границе.
    useUIStore.getState().reorderPaneTabs(CENTER_PANE_1, 0, 3)
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p2', 'p1', 'u1', 'u2'])

    // Незакреплённую нельзя утащить в зону закреплённых.
    useUIStore.getState().reorderPaneTabs(CENTER_PANE_1, 2, 0)
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p2', 'p1', 'u1', 'u2'])

    // Внутри группы — свободно.
    useUIStore.getState().reorderPaneTabs(CENTER_PANE_1, 0, 1)
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p1', 'p2', 'u1', 'u2'])
    useUIStore.getState().reorderPaneTabs(CENTER_PANE_1, 2, 3)
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p1', 'p2', 'u2', 'u1'])
  })

  it('reorderTabs (активная секция) тоже не смешивает группы', () => {
    useUIStore.setState({
      centerTabs: [tab('p1', { pinned: true }), tab('p2', { pinned: true }), tab('u')],
      activeCenterTabId: 'u',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['p1', 'p2', 'u'], activeTabId: 'u' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().reorderTabs(2, 0)
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p1', 'p2', 'u'])

    useUIStore.getState().reorderTabs(0, 2)
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p2', 'p1', 'u'])
  })

  it('moveTabToPane сохраняет pinned-first в целевой секции', () => {
    useUIStore.setState({
      centerTabs: [
        tab('p1', { pinned: true }),
        tab('p2', { pinned: true }),
        tab('p3', { pinned: true }),
        tab('u1'),
        tab('u2'),
      ],
      activeCenterTabId: 'p3',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['p1', 'p2', 'u2'], activeTabId: 'p1' },
        { id: CENTER_PANE_2, tabIds: ['p3', 'u1'], activeTabId: 'p3' },
      ],
      activePaneId: CENTER_PANE_2,
    })

    useUIStore.getState().moveTabToPane('p2', CENTER_PANE_2)
    expect(useUIStore.getState().centerPanes[1].tabIds).toEqual(['p3', 'p2', 'u1'])
    expect(useUIStore.getState().centerPanes[1].activeTabId).toBe('p2')
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['p1', 'u2'])

    useUIStore.getState().moveTabToPane('u2', CENTER_PANE_2)
    expect(useUIStore.getState().centerPanes[1].tabIds).toEqual(['p3', 'p2', 'u1', 'u2'])
  })

  it('признак pinned сохраняется в centerTabs (persist) и нормализует порядок при rehydrate', async () => {
    useUIStore.setState({
      centerTabs: [tab('a', { pinned: true }), tab('b')],
      activeCenterTabId: 'b',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'b' }],
      activePaneId: CENTER_PANE_1,
    })
    const partialize = useUIStore.persist.getOptions().partialize
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect((persisted.centerTabs as CenterTab[])[0]?.pinned).toBe(true)

    await rehydrateWith({
      centerTabs: [tab('u'), tab('p', { pinned: true })],
      activeCenterTabId: 'u',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['u', 'p'], activeTabId: 'u' }],
      activePaneId: CENTER_PANE_1,
    })

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['p', 'u'])
    expect(s.centerPanes[0].activeTabId).toBe('u')
    expect(s.centerTabs.find((t) => t.id === 'p')?.pinned).toBe(true)
    // Старая вкладка без полей — постоянная и незакреплённая.
    const old = s.centerTabs.find((t) => t.id === 'u')
    expect(old?.pinned).toBeUndefined()
    expect(old?.preview).toBeUndefined()
  })

  it('старое persisted-состояние без полей pinned/preview не падает', async () => {
    await rehydrateWith({
      centerTabs: [tab('a'), tab('b')],
      activeCenterTabId: 'a',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'a' }],
      activePaneId: CENTER_PANE_1,
    })

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'b'])
    expect(s.centerTabs.every((t) => t.pinned === undefined && t.preview === undefined)).toBe(true)
  })

  it('setTabPinned не затирает активную вкладку секции', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('b')],
      activeCenterTabId: 'b',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'b' }],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().setTabPinned('a', true)

    const s = useUIStore.getState()
    expect(s.centerPanes[0]).toEqual({
      id: CENTER_PANE_1,
      tabIds: ['a', 'b'],
      activeTabId: 'b',
    })
    expect(s.activeCenterTabId).toBe('b')
  })

  it('setTabPinned(true) при активной preview: вкладка остаётся активной и становится постоянной', () => {
    useUIStore.setState({
      centerTabs: [tab('p', { preview: true }), tab('a')],
      activeCenterTabId: 'p',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'p'], activeTabId: 'p' }],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().setTabPinned('p', true)

    const s = useUIStore.getState()
    expect(s.centerPanes[0]).toEqual({
      id: CENTER_PANE_1,
      tabIds: ['p', 'a'],
      activeTabId: 'p',
    })
    const p = s.centerTabs.find((t) => t.id === 'p')
    expect(p?.pinned).toBe(true)
    expect(p?.preview).toBeUndefined()
  })
})
