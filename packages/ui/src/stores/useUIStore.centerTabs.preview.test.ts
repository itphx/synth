import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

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
import { useFilesStore } from './filesStore'
import { CENTER_PANE_1, CENTER_PANE_2 } from './centerTabs'

const tab = (id: string, extra: Partial<CenterTab> = {}): CenterTab => ({
  id,
  type: 'chat',
  title: id,
  data: { sessionId: id },
  ...extra,
})

const fileViewer = (filePath: string, extra: Partial<CenterTab> = {}): CenterTab => ({
  id: `file-p1/${filePath}`,
  type: 'file-viewer',
  title: filePath.split('/').pop() ?? filePath,
  data: { projectId: 'p1', filePath },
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
  useFilesStore.setState({ draftContents: {} })
}

function stubCoarsePointer(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

describe('useUIStore — preview-вкладки (жизненный цикл)', () => {
  beforeEach(() => reset())
  afterEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.classList.remove('pointer-coarse')
  })

  it('переход на другую вкладку секции закрывает прежнюю preview', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('p', { preview: true }))
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['a', 'p'])

    useUIStore.getState().setActiveCenterTab('a')

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a'])
    expect(s.centerPanes[0]).toEqual({
      id: CENTER_PANE_1,
      tabIds: ['a'],
      activeTabId: 'a',
    })
    expect(s.activeCenterTabId).toBe('a')
  })

  it('setPaneActiveTab закрывает прежнюю preview своей секции, не трогая другую секцию', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('c'), tab('p', { preview: true })],
      activeCenterTabId: 'c',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['a', 'c'], activeTabId: 'c' },
        { id: CENTER_PANE_2, tabIds: ['p'], activeTabId: 'p' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    // Переключение вкладки в первой секции не закрывает preview во второй.
    useUIStore.getState().setPaneActiveTab(CENTER_PANE_1, 'a')
    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toContain('p')

    // Переключение вкладки в секции с preview закрывает её (setPaneActiveTab).
    useUIStore.setState({
      centerTabs: [tab('a'), tab('c'), tab('p', { preview: true }), tab('b')],
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['a', 'c'], activeTabId: 'a' },
        { id: CENTER_PANE_2, tabIds: ['p', 'b'], activeTabId: 'p' },
      ],
      activePaneId: CENTER_PANE_2,
      activeCenterTabId: 'p',
    })
    useUIStore.getState().setPaneActiveTab(CENTER_PANE_2, 'b')

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'c', 'b'])
    expect(s.centerPanes[1]).toEqual({
      id: CENTER_PANE_2,
      tabIds: ['b'],
      activeTabId: 'b',
    })
  })

  it('новая preview в той же секции заменяет прежнюю и встаёт на её позицию', () => {
    useUIStore.setState({
      centerTabs: [
        tab('a'),
        tab('p1', { preview: true }),
        tab('b'),
      ],
      activeCenterTabId: 'p1',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['a', 'p1', 'b'], activeTabId: 'p1' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().openTab(tab('p2', { preview: true }))

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'p2', 'b'])
    expect(s.centerPanes[0].activeTabId).toBe('p2')
    expect(s.activeCenterTabId).toBe('p2')
    expect(s.centerTabs.map((t) => t.id)).not.toContain('p1')
    expect(s.centerTabs.find((t) => t.id === 'p2')?.preview).toBe(true)
  })

  it('открытие постоянной вкладки при активной preview закрывает preview', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab(tab('p', { preview: true }))

    useUIStore.getState().openTab(tab('b'))

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'b'])
    expect(s.centerPanes[0]).toEqual({
      id: CENTER_PANE_1,
      tabIds: ['a', 'b'],
      activeTabId: 'b',
    })
    expect(s.activeCenterTabId).toBe('b')
  })

  it('повторное открытие постоянной/закреплённой не понижает её до preview', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openTab({ ...tab('a'), preview: true })
    expect(useUIStore.getState().centerTabs[0]?.preview).toBeUndefined()

    useUIStore.getState().setTabPinned('a', true)
    useUIStore.getState().openTab({ ...tab('a', { title: 'A2' }), preview: true })

    const a = useUIStore.getState().centerTabs.find((t) => t.id === 'a')
    expect(a?.pinned).toBe(true)
    expect(a?.preview).toBeUndefined()
    expect(a?.title).toBe('A2')
  })

  it('открытие существующей preview без preview-флага делает её постоянной', () => {
    useUIStore.getState().openTab(tab('p', { preview: true }))
    expect(useUIStore.getState().centerTabs[0]?.preview).toBe(true)

    useUIStore.getState().openTab(tab('p'))

    const s = useUIStore.getState()
    expect(s.centerTabs).toHaveLength(1)
    expect(s.centerTabs[0]?.preview).toBeUndefined()
    expect(s.activeCenterTabId).toBe('p')
  })

  it('setTabEditingState(dirty) снимает preview', () => {
    useUIStore.getState().openTab(tab('p', { preview: true }))

    useUIStore.getState().setTabEditingState('p', 'dirty')

    expect(useUIStore.getState().centerTabs[0]?.preview).toBeUndefined()
    expect(useUIStore.getState().centerTabs[0]?.editingState).toBe('dirty')
  })

  it('makeTabPermanent снимает preview и идемпотентен', () => {
    useUIStore.getState().openTab(tab('p', { preview: true }))

    useUIStore.getState().makeTabPermanent('p')
    expect(useUIStore.getState().centerTabs[0]?.preview).toBeUndefined()

    const before = useUIStore.getState().centerTabs
    useUIStore.getState().makeTabPermanent('p')
    expect(useUIStore.getState().centerTabs).toBe(before)
  })

  it('при coarse pointer preview не ставится — вкладка сразу постоянная', () => {
    stubCoarsePointer()
    useUIStore.getState().openTab(tab('p1', { preview: true }))
    expect(useUIStore.getState().centerTabs[0]?.preview).toBeUndefined()

    useUIStore.getState().openTab(tab('p2', { preview: true }))
    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['p1', 'p2'])
    expect(s.centerTabs.find((t) => t.id === 'p2')?.preview).toBeUndefined()
  })

  it('moveTabToPane снимает preview у перемещаемой вкладки', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('p', { preview: true }), tab('b')],
      activeCenterTabId: 'b',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['a', 'p'], activeTabId: 'p' },
        { id: CENTER_PANE_2, tabIds: ['b'], activeTabId: 'b' },
      ],
      activePaneId: CENTER_PANE_2,
    })

    useUIStore.getState().moveTabToPane('p', CENTER_PANE_2)

    const s = useUIStore.getState()
    expect(s.centerTabs.find((t) => t.id === 'p')?.preview).toBeUndefined()
    expect(s.centerPanes).toEqual([
      { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
      { id: CENTER_PANE_2, tabIds: ['b', 'p'], activeTabId: 'p' },
    ])
  })

  it('reorderPaneTabs и reorderTabs снимают preview у перемещаемой вкладки', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('p', { preview: true }), tab('b')],
      activeCenterTabId: 'a',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'p', 'b'], activeTabId: 'a' }],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().reorderPaneTabs(CENTER_PANE_1, 1, 2)

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'b', 'p'])
    expect(s.centerTabs.find((t) => t.id === 'p')?.preview).toBeUndefined()

    // reorderTabs (активная секция) тоже снимает preview у перемещаемой вкладки.
    useUIStore.setState({
      centerTabs: [tab('a'), tab('p2', { preview: true }), tab('b')],
      activeCenterTabId: 'a',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'p2', 'b'], activeTabId: 'a' }],
      activePaneId: CENTER_PANE_1,
    })
    useUIStore.getState().reorderTabs(1, 2)
    expect(useUIStore.getState().centerTabs.find((t) => t.id === 'p2')?.preview).toBeUndefined()
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['a', 'b', 'p2'])
  })

  it('splitPane / openTabInOtherPane / openInOtherPane снимают preview при переносе', () => {
    // splitPane
    useUIStore.setState({
      centerTabs: [tab('a'), tab('p', { preview: true })],
      activeCenterTabId: 'p',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'p'], activeTabId: 'p' }],
      activePaneId: CENTER_PANE_1,
    })
    useUIStore.getState().splitPane('p')
    expect(useUIStore.getState().centerTabs.find((t) => t.id === 'p')?.preview).toBeUndefined()

    // openTabInOtherPane
    reset()
    useUIStore.setState({
      centerTabs: [tab('a'), tab('p', { preview: true })],
      activeCenterTabId: 'p',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'p'], activeTabId: 'p' }],
      activePaneId: CENTER_PANE_1,
    })
    useUIStore.getState().openTabInOtherPane('p')
    expect(useUIStore.getState().centerTabs.find((t) => t.id === 'p')?.preview).toBeUndefined()

    // openInOtherPane для уже открытой вкладки
    reset()
    useUIStore.setState({
      centerTabs: [tab('a'), tab('p', { preview: true })],
      activeCenterTabId: 'a',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['a'], activeTabId: 'a' },
        { id: CENTER_PANE_2, tabIds: ['p'], activeTabId: 'p' },
      ],
      activePaneId: CENTER_PANE_1,
    })
    useUIStore.getState().openInOtherPane(tab('p'))
    expect(useUIStore.getState().centerTabs.find((t) => t.id === 'p')?.preview).toBeUndefined()
  })

  it('openInOtherPane новая вкладка приходит как есть (preview сохраняется)', () => {
    useUIStore.getState().openTab(tab('a'))
    useUIStore.getState().openInOtherPane(tab('p', { preview: true }))

    const s = useUIStore.getState()
    expect(s.centerTabs.find((t) => t.id === 'p')?.preview).toBe(true)
    expect(s.centerPanes).toHaveLength(2)
  })

  it('закрытие preview очищает черновик файловой вкладки', () => {
    const file = fileViewer('a.txt', { preview: true })
    useUIStore.setState({
      centerTabs: [file, tab('chat')],
      activeCenterTabId: file.id,
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: [file.id, 'chat'], activeTabId: file.id },
      ],
      activePaneId: CENTER_PANE_1,
    })
    useFilesStore.setState({ draftContents: { 'p1::a.txt': 'changed' } })

    useUIStore.getState().setActiveCenterTab('chat')

    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['chat'])
    expect(useFilesStore.getState().draftContents['p1::a.txt']).toBeUndefined()
  })

  it('замена preview другой preview очищает черновик прежней файловой вкладки', () => {
    const file = fileViewer('a.txt', { preview: true })
    useUIStore.setState({
      centerTabs: [file],
      activeCenterTabId: file.id,
      centerPanes: [{ id: CENTER_PANE_1, tabIds: [file.id], activeTabId: file.id }],
      activePaneId: CENTER_PANE_1,
    })
    useFilesStore.setState({ draftContents: { 'p1::a.txt': 'changed' } })

    useUIStore.getState().openTab(tab('p2', { preview: true }))

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['p2'])
    expect(s.centerPanes[0].tabIds).toEqual(['p2'])
    expect(useFilesStore.getState().draftContents['p1::a.txt']).toBeUndefined()
  })

  it('признак preview сохраняется в centerTabs (persist)', () => {
    useUIStore.setState({ centerTabs: [tab('p', { preview: true })] })
    const partialize = useUIStore.persist.getOptions().partialize
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    const tabs = persisted.centerTabs as CenterTab[]
    expect(tabs[0]?.preview).toBe(true)
  })
})

describe('useUIStore — openTab с insertAfterActive (preview справа от активной)', () => {
  beforeEach(() => reset())
  afterEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.classList.remove('pointer-coarse')
  })

  it('активная вкладка в середине секции: preview встаёт сразу после неё', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('chat'), tab('b')],
      activeCenterTabId: 'chat',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'chat', 'b'], activeTabId: 'chat' }],
      activePaneId: CENTER_PANE_1,
    })

    const file = fileViewer('docs/README.md', { preview: true })
    useUIStore.getState().openTab(file, { insertAfterActive: true })

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'chat', file.id, 'b'])
    expect(s.centerPanes[0].activeTabId).toBe(file.id)
    expect(s.activeCenterTabId).toBe(file.id)
    expect(s.centerTabs.find((t) => t.id === file.id)?.preview).toBe(true)
  })

  it('повторное открытие другой preview-вкладки заменяет прежнюю на её позиции', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('chat'), tab('b')],
      activeCenterTabId: 'chat',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'chat', 'b'], activeTabId: 'chat' }],
      activePaneId: CENTER_PANE_1,
    })
    const first = fileViewer('docs/a.md', { preview: true })
    const second = fileViewer('docs/b.md', { preview: true })
    useUIStore.getState().openTab(first, { insertAfterActive: true })
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['a', 'chat', first.id, 'b'])

    useUIStore.getState().openTab(second, { insertAfterActive: true })

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'chat', second.id, 'b'])
    expect(s.centerPanes[0].activeTabId).toBe(second.id)
    expect(s.centerTabs.map((t) => t.id)).not.toContain(first.id)
  })

  it('переход на постоянную вкладку закрывает preview (поведение сохранено)', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('chat'), tab('b')],
      activeCenterTabId: 'chat',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'chat', 'b'], activeTabId: 'chat' }],
      activePaneId: CENTER_PANE_1,
    })
    const file = fileViewer('docs/a.md', { preview: true })
    useUIStore.getState().openTab(file, { insertAfterActive: true })
    expect(useUIStore.getState().centerPanes[0].tabIds).toEqual(['a', 'chat', file.id, 'b'])

    useUIStore.getState().setActiveCenterTab('b')

    const s = useUIStore.getState()
    expect(s.centerPanes[0]).toEqual({
      id: CENTER_PANE_1,
      tabIds: ['a', 'chat', 'b'],
      activeTabId: 'b',
    })
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'chat', 'b'])
    expect(s.activeCenterTabId).toBe('b')
  })

  it('openTab без опций по-прежнему дописывает вкладку в конец секции', () => {
    useUIStore.setState({
      centerTabs: [tab('a'), tab('chat'), tab('b')],
      activeCenterTabId: 'chat',
      centerPanes: [{ id: CENTER_PANE_1, tabIds: ['a', 'chat', 'b'], activeTabId: 'chat' }],
      activePaneId: CENTER_PANE_1,
    })

    useUIStore.getState().openTab(tab('c'))

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'chat', 'b', 'c'])
    expect(s.centerPanes[0].activeTabId).toBe('c')
  })

  it('активной вкладки нет — вставка в конец, как раньше', () => {
    reset()
    const file = fileViewer('docs/a.md', { preview: true })
    useUIStore.getState().openTab(file, { insertAfterActive: true })

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual([file.id])
    expect(s.centerPanes[0].activeTabId).toBe(file.id)
    expect(s.activeCenterTabId).toBe(file.id)
  })

  it('якорь берётся из активной секции при двух секциях', () => {
    useUIStore.setState({
      centerTabs: [tab('x'), tab('y'), tab('z')],
      activeCenterTabId: 'x',
      centerPanes: [
        { id: CENTER_PANE_1, tabIds: ['x', 'y'], activeTabId: 'x' },
        { id: CENTER_PANE_2, tabIds: ['z'], activeTabId: 'z' },
      ],
      activePaneId: CENTER_PANE_1,
    })

    const file = fileViewer('docs/a.md', { preview: true })
    useUIStore.getState().openTab(file, { insertAfterActive: true })

    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['x', file.id, 'y'])
    expect(s.centerPanes[1].tabIds).toEqual(['z'])
    expect(s.activePaneId).toBe(CENTER_PANE_1)
    expect(s.activeCenterTabId).toBe(file.id)
  })
})
