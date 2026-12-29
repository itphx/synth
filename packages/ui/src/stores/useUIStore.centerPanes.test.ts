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

const tab = (id: string, title = id): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId: id },
})

const fileTab = (id: string, filePath: string): CenterTab => ({
  id,
  type: 'file-viewer',
  title: filePath.split('/').pop() ?? filePath,
  data: { projectId: 'p1', filePath },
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

describe('useUIStore — миграция и валидация колонок (PROP-165)', () => {
  beforeEach(() => reset())

  it('старое persisted-состояние без centerPanes → одна колонка со всеми вкладками', async () => {
    await rehydrateWith({
      centerTabs: [tab('chat-1'), tab('chat-2')],
      activeCenterTabId: 'chat-2',
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['chat-1', 'chat-2'], activeTabId: 'chat-2' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('chat-2')
    expect(s.centerPaneRatio).toBe(0.5)
    // Старое состояние без новых полей оси/вертикальной доли — дефолты.
    expect(s.centerPaneAxis).toBe('row')
    expect(s.centerPaneColumnRatio).toBe(0.5)
  })

  it('валидация оси и вертикальной доли: дефолты и clamp', async () => {
    await rehydrateWith({
      centerTabs: [],
      centerPaneAxis: 'column',
      centerPaneColumnRatio: 0.3,
    })
    expect(useUIStore.getState().centerPaneAxis).toBe('column')
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.3)

    await rehydrateWith({ centerTabs: [], centerPaneAxis: 'diagonal', centerPaneColumnRatio: 5 })
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.8)

    await rehydrateWith({ centerTabs: [], centerPaneAxis: null, centerPaneColumnRatio: 0.01 })
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.2)

    await rehydrateWith({ centerTabs: [], centerPaneColumnRatio: 'tall' })
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.5)
  })

  it('валидация: несуществующие id, дубли, третья колонка, чужой activeTabId, ratio', async () => {
    await rehydrateWith({
      centerTabs: [tab('a'), tab('b'), tab('c')],
      activeCenterTabId: 'c',
      centerPanes: [
        { id: 'pane-1', tabIds: ['a', 'ghost'], activeTabId: 'ghost' },
        { id: 'pane-2', tabIds: ['b', 'a'], activeTabId: 'a' },
        { id: 'pane-3', tabIds: ['c'], activeTabId: 'c' },
      ],
      activePaneId: 'missing',
      centerPaneRatio: 5,
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    // ghost выкинут, дубль `a` во второй колонке выкинут, `c` дописан в первую.
    expect(s.centerPanes[0]).toEqual({ id: 'pane-1', tabIds: ['a', 'c'], activeTabId: 'c' })
    expect(s.centerPanes[1]).toEqual({ id: 'pane-2', tabIds: ['b'], activeTabId: 'b' })
    expect(s.activePaneId).toBe('pane-1')
    expect(s.activeCenterTabId).toBe('c')
    expect(s.centerPaneRatio).toBe(0.8)
  })

  it('валидация: ratio ниже минимума зажимается в 0.2, мусор — в 0.5', async () => {
    await rehydrateWith({ centerTabs: [], centerPaneRatio: 0.01 })
    expect(useUIStore.getState().centerPaneRatio).toBe(0.2)

    await rehydrateWith({ centerTabs: [], centerPaneRatio: 'wide' })
    expect(useUIStore.getState().centerPaneRatio).toBe(0.5)
  })

  it('валидация: пустая вторая колонка не живёт, активная — существующая', async () => {
    await rehydrateWith({
      centerTabs: [tab('a')],
      activeCenterTabId: 'a',
      centerPanes: [
        { id: 'pane-1', tabIds: ['a'], activeTabId: 'a' },
        { id: 'pane-2', tabIds: [], activeTabId: null },
      ],
      activePaneId: 'pane-2',
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }])
    expect(s.activePaneId).toBe('pane-1')
    expect(s.activeCenterTabId).toBe('a')
  })

  it('normalizeCenterPanes: вкладки вне колонок дописываются в первую', () => {
    const norm = normalizeCenterPanes(
      [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      [tab('a'), tab('b')],
      'a',
      'pane-1',
    )
    expect(norm.centerPanes[0].tabIds).toEqual(['a', 'b'])
  })

  it('новые поля входят в partialize', () => {
    useUIStore.setState({
      centerPanes: [
        { id: 'pane-1', tabIds: ['a'], activeTabId: 'a' },
        { id: 'pane-2', tabIds: ['b'], activeTabId: 'b' },
      ],
      activePaneId: 'pane-2',
      centerPaneRatio: 0.4,
      centerPaneAxis: 'column',
      centerPaneColumnRatio: 0.35,
    })
    const partialize = useUIStore.persist.getOptions().partialize
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.centerPanes).toHaveLength(2)
    expect(persisted.activePaneId).toBe('pane-2')
    expect(persisted.centerPaneRatio).toBe(0.4)
    expect(persisted.centerPaneAxis).toBe('column')
    expect(persisted.centerPaneColumnRatio).toBe(0.35)
  })
})

describe('useUIStore — openTab и колонки', () => {
  beforeEach(() => reset())

  it('новая вкладка добавляется в активную колонку и становится активной', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'b' },
    ])
    expect(s.activeCenterTabId).toBe('b')
  })

  it('новая вкладка при двух колонках идёт в активную колонку', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    useUIStore.getState().openTab(tab('c'))

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a'])
    expect(s.centerPanes[1].tabIds).toEqual(['b', 'c'])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('c')
  })

  it('открытие существующей вкладки из другой колонки — фокус и переключение колонки', () => {
    useUIStore.getState().openTab(tab('a', 'A'))
    useUIStore.getState().openTab(tab('b', 'B'))
    useUIStore.getState().splitPane('b')
    expect(useUIStore.getState().activePaneId).toBe(CENTER_PANE_2)

    useUIStore.getState().openTab(tab('a', 'A2'))

    const s = useUIStore.getState()
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.centerPanes[0].activeTabId).toBe('a')
    expect(s.activeCenterTabId).toBe('a')
    expect(s.centerTabs.find((t) => t.id === 'a')?.title).toBe('A2')
    expect(s.centerTabs).toHaveLength(2)
  })
})

describe('useUIStore — closeTab и колонки', () => {
  beforeEach(() => reset())

  it('закрытие активной вкладки колонки активирует соседнюю в этой колонке', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().openTab(tab('c'))
    useUIStore.getState().setActiveCenterTab('b')

    useUIStore.getState().closeTab('b')

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'c'])
    expect(s.centerPanes[0].activeTabId).toBe('c')
    expect(s.activeCenterTabId).toBe('c')
  })

  it('опустевшая вторая колонка удаляется, активной становится первая', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')

    useUIStore.getState().closeTab('b')

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('закрытие последней вкладки: одна пустая колонка, activeTabId null', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    useUIStore.getState().closeTab('b')
    useUIStore.getState().closeTab('a')

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: [], activeTabId: null },
    ])
    expect(s.activeCenterTabId).toBeNull()
  })
})

describe('useUIStore — splitPane / openTabInOtherPane / moveTabToPane / closePane', () => {
  beforeEach(() => reset())

  it('splitPane переносит активную вкладку во вторую колонку', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))

    useUIStore.getState().splitPane()

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
      { id: CENTER_PANE_2, tabIds: ['b'], activeTabId: 'b' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('b')
  })

  it('splitPane с одной вкладкой — no-op', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().splitPane()
    expect(useUIStore.getState().centerPanes).toHaveLength(1)
  })

  it('splitPane при уже двух колонках — no-op', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane()
    const before = useUIStore.getState().centerPanes
    useUIStore.getState().splitPane('a')
    expect(useUIStore.getState().centerPanes).toBe(before)
  })

  it('splitPane с axis задаёт ось новой раскладки, без axis — row', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane(undefined, 'column')
    expect(useUIStore.getState().centerPaneAxis).toBe('column')
    expect(useUIStore.getState().centerPanes).toHaveLength(2)

    reset()
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().setCenterPaneAxis('column')
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane()
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
  })

  it('setCenterPaneAxis и setCenterPaneColumnRatio: clamp и валидация', () => {
    useUIStore.getState().setCenterPaneAxis('column')
    expect(useUIStore.getState().centerPaneAxis).toBe('column')
    useUIStore.getState().setCenterPaneAxis('weird' as never)
    expect(useUIStore.getState().centerPaneAxis).toBe('row')

    useUIStore.getState().setCenterPaneColumnRatio(0.1)
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.2)
    useUIStore.getState().setCenterPaneColumnRatio(0.95)
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.8)
    useUIStore.getState().setCenterPaneColumnRatio(Number.NaN)
    expect(useUIStore.getState().centerPaneColumnRatio).toBe(0.5)
  })

  it('openTabInOtherPane создаёт вторую колонку и переносит вкладку', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))

    useUIStore.getState().openTabInOtherPane('a')

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['b'], activeTabId: 'b' },
      { id: CENTER_PANE_2, tabIds: ['a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('openTabInOtherPane при двух колонках переносит вкладку в соседнюю', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2

    useUIStore.getState().openTabInOtherPane('b')

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'b' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('b')
  })

  it('moveTabToPane переносит вкладку и активирует её в целевой колонке', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().openTab(tab('c'))
    useUIStore.getState().splitPane('c')
    // pane-1 [a, b], pane-2 [c]

    useUIStore.getState().moveTabToPane('a', CENTER_PANE_2)

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['b'], activeTabId: 'b' },
      { id: CENTER_PANE_2, tabIds: ['c', 'a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('moveTabToPane: опустевшая исходная колонка удаляется', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b]

    useUIStore.getState().moveTabToPane('a', CENTER_PANE_2)

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_2, tabIds: ['b', 'a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('closePane сбрасывает ось в row, когда осталась одна секция', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b', 'column')
    expect(useUIStore.getState().centerPaneAxis).toBe('column')

    useUIStore.getState().closePane(CENTER_PANE_2)
    expect(useUIStore.getState().centerPanes).toHaveLength(1)
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
  })

  it('закрытие последней вкладки второй секции тоже сбрасывает ось в row', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b', 'column')
    useUIStore.getState().closeTab('b')
    expect(useUIStore.getState().centerPanes).toHaveLength(1)
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
  })

  it('closePane переносит вкладки в другую колонку, активной остаётся вкладка оставшейся колонки', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().openTab(tab('c'))
    useUIStore.getState().openTab(tab('d'))
    useUIStore.getState().splitPane('d')
    // pane-1 [a, b, c] (активна a), pane-2 [d]
    useUIStore.getState().setPaneActiveTab(CENTER_PANE_2, 'd')

    useUIStore.getState().closePane(CENTER_PANE_2)

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a', 'b', 'c', 'd'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('closePane первой колонки: вкладки сохраняют порядок слева направо, активной остаётся вкладка оставшейся колонки', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().openTab(tab('c'))
    useUIStore.getState().splitPane('c')
    // pane-1 [a, b], pane-2 [c] (активна)
    useUIStore.getState().setPaneActiveTab(CENTER_PANE_1, 'b')

    useUIStore.getState().closePane(CENTER_PANE_1)

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_2, tabIds: ['a', 'b', 'c'], activeTabId: 'c' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('c')
  })

  it('setActivePane и setPaneActiveTab синхронизируют activeCenterTabId', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2

    useUIStore.getState().setActivePane(CENTER_PANE_1)
    expect(useUIStore.getState().activePaneId).toBe(CENTER_PANE_1)
    expect(useUIStore.getState().activeCenterTabId).toBe('a')

    useUIStore.getState().setPaneActiveTab(CENTER_PANE_2, 'b')
    expect(useUIStore.getState().centerPanes[1].activeTabId).toBe('b')
    // активная колонка не сменилась — activeCenterTabId прежний
    expect(useUIStore.getState().activeCenterTabId).toBe('a')
  })
})

describe('useUIStore — openInOtherPane (вкладка-описание)', () => {
  beforeEach(() => reset())

  it('новая вкладка при двух колонках идёт в неактивную колонку и становится активной', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2

    useUIStore.getState().openInOtherPane(fileTab('file-p1/c.txt', 'c.txt'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a', 'file-p1/c.txt'], activeTabId: 'file-p1/c.txt' },
      { id: CENTER_PANE_2, tabIds: ['b'], activeTabId: 'b' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('file-p1/c.txt')
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'b', 'file-p1/c.txt'])
  })

  it('новая вкладка при одной колонке создаёт вторую, первая не тронута', () => {
    // Одна вкладка: `splitPane` недоступен (нужно ≥2), а `openInOtherPane` — можно.
    useUIStore.getState().openTab(tab('a'))

    useUIStore.getState().openInOtherPane(fileTab('file-p1/c.txt', 'c.txt'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
      { id: CENTER_PANE_2, tabIds: ['file-p1/c.txt'], activeTabId: 'file-p1/c.txt' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('file-p1/c.txt')
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'file-p1/c.txt'])
  })

  it('одна колонка, но она пустая: вторая не создаётся, вкладка ложится в первую', () => {
    useUIStore.getState().openInOtherPane(tab('a'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('существующая вкладка при одной колонке — перенос во вторую', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))

    useUIStore.getState().openInOtherPane(tab('a'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['b'], activeTabId: 'b' },
      { id: CENTER_PANE_2, tabIds: ['a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('существующая вкладка при двух колонках — перенос/фокус в соседней', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2

    useUIStore.getState().openInOtherPane(tab('b'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'b' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe('b')
    expect(s.centerTabs).toHaveLength(2)
  })

  it('существующая вкладка в неактивной колонке — перенос в соседнюю (как openTabInOtherPane)', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2

    useUIStore.getState().openInOtherPane(tab('a'))

    const s = useUIStore.getState()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_2, tabIds: ['b', 'a'], activeTabId: 'a' },
    ])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('a')
  })

  it('openInOtherPane: axis column и placement after — новая секция второй/снизу', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openInOtherPane(fileTab('file-p1/c.txt', 'c.txt'), { axis: 'column' })

    const s = useUIStore.getState()
    expect(s.centerPanes.map((p) => p.id)).toEqual([CENTER_PANE_1, CENTER_PANE_2])
    expect(s.centerPanes[0].tabIds).toEqual(['a'])
    expect(s.centerPanes[1].tabIds).toEqual(['file-p1/c.txt'])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.centerPaneAxis).toBe('column')
  })

  it('openInOtherPane: placement before — новая секция первая/сверху', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openInOtherPane(fileTab('file-p1/c.txt', 'c.txt'), {
      axis: 'column',
      placement: 'before',
    })

    const s = useUIStore.getState()
    // Новая секция (pane-2) встала первой (сверху), исходная — второй.
    expect(s.centerPanes.map((p) => p.id)).toEqual([CENTER_PANE_2, CENTER_PANE_1])
    expect(s.centerPanes[0].tabIds).toEqual(['file-p1/c.txt'])
    expect(s.centerPanes[1].tabIds).toEqual(['a'])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('file-p1/c.txt')
    expect(s.centerPaneAxis).toBe('column')
  })

  it('openInOtherPane: две секции row + axis column — вкладка в соседнюю, ось меняется', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2; ось row

    useUIStore.getState().openInOtherPane(fileTab('file-p1/c.txt', 'c.txt'), { axis: 'column' })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'file-p1/c.txt'])
    expect(s.centerPanes[1].tabIds).toEqual(['b'])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.centerPaneAxis).toBe('column')
  })

  it('openInOtherPane: уже открытая вкладка с axis/placement — перенос и смена оси/порядка', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))

    useUIStore.getState().openInOtherPane(tab('b'), { axis: 'column', placement: 'before' })

    const s = useUIStore.getState()
    expect(s.centerPanes.map((p) => p.id)).toEqual([CENTER_PANE_2, CENTER_PANE_1])
    expect(s.centerPanes[0].tabIds).toEqual(['b'])
    expect(s.centerPanes[1].tabIds).toEqual(['a'])
    expect(s.activePaneId).toBe(CENTER_PANE_2)
    expect(s.activeCenterTabId).toBe('b')
    expect(s.centerPaneAxis).toBe('column')
    expect(s.centerTabs).toHaveLength(2)
  })

  it('openInOtherPane: уже открытая вкладка в двух секциях с axis меняет ось', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().splitPane('b')
    // pane-1 [a], pane-2 [b], активна pane-2

    useUIStore.getState().openInOtherPane(tab('b'), { axis: 'column' })

    const s = useUIStore.getState()
    // Вкладка перенеслась в соседнюю (pane-1), но секция осталась одна — axis=row.
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a', 'b'], activeTabId: 'b' },
    ])
    expect(s.centerPaneAxis).toBe('row')
  })

  it('chat с sessionId снимает выделение проекта, файловая вкладка — сохраняет', () => {
    useUIStore.setState({ selectedProjectId: 'p1' })
    useUIStore.getState().openInOtherPane(tab('sess-1'))
    expect(useUIStore.getState().selectedProjectId).toBeNull()

    reset()
    useUIStore.setState({ selectedProjectId: 'p1' })
    useUIStore.getState().openInOtherPane(fileTab('file-p1/a.txt', 'a.txt'))
    expect(useUIStore.getState().selectedProjectId).toBe('p1')
  })

  it('незакреплённый мобильный дровер закрывается, как у openTab', () => {
    useUIStore.setState({ mobileLeftOpen: true, mobileLeftPinned: false })
    useUIStore.getState().openInOtherPane(tab('a'))
    expect(useUIStore.getState().mobileLeftOpen).toBe(false)

    reset()
    useUIStore.setState({ mobileLeftOpen: true, mobileLeftPinned: true })
    useUIStore.getState().openInOtherPane(fileTab('file-p1/a.txt', 'a.txt'))
    expect(useUIStore.getState().mobileLeftOpen).toBe(true)
  })
})

describe('useUIStore — reorderTabs / remapFileTabs / ratio', () => {
  beforeEach(() => reset())

  it('reorderTabs переставляет вкладки в пределах активной колонки', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().openTab(tab('c'))
    useUIStore.getState().splitPane('c')
    // pane-1 [a, b], pane-2 [c], активна pane-2
    useUIStore.getState().setActivePane(CENTER_PANE_1)

    useUIStore.getState().reorderTabs(0, 1)

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['b', 'a'])
    expect(s.centerPanes[1].tabIds).toEqual(['c'])
  })

  it('reorderPaneTabs переставляет вкладки указанной колонки', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('b'))
    useUIStore.getState().openTab(tab('c'))
    useUIStore.getState().splitPane('c')
    // pane-1 [a, b], pane-2 [c]

    useUIStore.getState().reorderPaneTabs(CENTER_PANE_1, 1, 0)

    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['b', 'a'])
  })

  it('remapFileTabs обновляет id вкладок в колонках и активные вкладки', () => {
    useUIStore.setState({
      centerTabs: [fileTab('file-p1/a.txt', 'a.txt'), fileTab('file-p1/b.txt', 'b.txt')],
      activeCenterTabId: 'file-p1/b.txt',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['file-p1/a.txt'], activeTabId: 'file-p1/a.txt' },
        { id: CENTER_PANE_2, tabIds: ['file-p1/b.txt'], activeTabId: 'file-p1/b.txt' },
      ],
      activePaneId: CENTER_PANE_2,
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'c.txt')

    const s = useUIStore.getState()
    expect(s.centerPanes[0]).toEqual({
      id: CENTER_PANE_1,
      tabIds: ['file-p1/c.txt'],
      activeTabId: 'file-p1/c.txt',
    })
    expect(s.centerPanes[1]).toEqual({
      id: CENTER_PANE_2,
      tabIds: ['file-p1/b.txt'],
      activeTabId: 'file-p1/b.txt',
    })
    expect(s.activeCenterTabId).toBe('file-p1/b.txt')
  })

  it('remapFileTabs: активная вкладка перемапленной колонки переводится на новый id', () => {
    useUIStore.setState({
      centerTabs: [fileTab('file-p1/a.txt', 'a.txt'), tab('chat-1')],
      activeCenterTabId: 'file-p1/a.txt',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['file-p1/a.txt'], activeTabId: 'file-p1/a.txt' },
        { id: CENTER_PANE_2, tabIds: ['chat-1'], activeTabId: 'chat-1' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'c.txt')

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['file-p1/c.txt'])
    expect(s.centerPanes[0].activeTabId).toBe('file-p1/c.txt')
    expect(s.activeCenterTabId).toBe('file-p1/c.txt')
  })

  it('setCenterPaneRatio зажимает значение в 0.2…0.8', () => {
    useUIStore.getState().setCenterPaneRatio(0.1)
    expect(useUIStore.getState().centerPaneRatio).toBe(0.2)

    useUIStore.getState().setCenterPaneRatio(0.95)
    expect(useUIStore.getState().centerPaneRatio).toBe(0.8)

    useUIStore.getState().setCenterPaneRatio(0.35)
    expect(useUIStore.getState().centerPaneRatio).toBe(0.35)

    useUIStore.getState().setCenterPaneRatio(Number.NaN)
    expect(useUIStore.getState().centerPaneRatio).toBe(0.5)
  })
})
