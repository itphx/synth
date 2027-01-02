import { describe, it, expect, beforeEach, vi } from 'vitest'

// persist (zustand) захватывает localStorage при импорте стора — заглушка до импорта.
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

import { useUIStore, type CenterTab } from './useUIStore'

/**
 * `remapFileTabs` — проектное перемещение/переименование пути. Оно относится к
 * `project.workspace`, поэтому session-scoped вкладки (worktree-сессия, другой
 * рабочий каталог) не трогаются: путь/id остаются прежними.
 */
describe('useUIStore.remapFileTabs — session-scoped вкладки', () => {
  beforeEach(() => {
    useUIStore.setState({ centerTabs: [], activeCenterTabId: null })
  })

  it('move проекта перемапливает проектную вкладку и не трогает session-вкладку', () => {
    const projectViewer: CenterTab = {
      id: 'file-p1/a.txt',
      type: 'file-viewer',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'a.txt' },
    }
    const sessionViewer: CenterTab = {
      id: 'file-s:s1/a.txt',
      type: 'file-viewer',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'a.txt', sessionId: 's1' },
    }
    useUIStore.setState({
      centerTabs: [projectViewer, sessionViewer],
      activeCenterTabId: 'file-s:s1/a.txt',
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'b.txt')

    const s = useUIStore.getState()
    // Project-вкладка перемаплена, session — нет.
    expect(s.centerTabs.map((t) => t.id)).toEqual(['file-p1/b.txt', 'file-s:s1/a.txt'])
    expect(s.centerTabs[0]!.data).toMatchObject({ projectId: 'p1', filePath: 'b.txt' })
    expect(s.centerTabs[1]!.data).toMatchObject({
      projectId: 'p1',
      filePath: 'a.txt',
      sessionId: 's1',
    })
    expect(s.activeCenterTabId).toBe('file-s:s1/a.txt')
  })

  it('move каталога проекта не ремапит session-вкладку внутри него (редактор тоже)', () => {
    const sessionEditor: CenterTab = {
      id: 'edit-s:s1/src/a.txt',
      type: 'file-editor',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'src/a.txt', sessionId: 's1' },
    }
    useUIStore.setState({
      centerTabs: [sessionEditor],
      activeCenterTabId: sessionEditor.id,
    })

    useUIStore.getState().remapFileTabs('p1', 'src', 'p1', 'lib')

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['edit-s:s1/src/a.txt'])
    expect(s.centerTabs[0]!.data).toMatchObject({
      projectId: 'p1',
      filePath: 'src/a.txt',
      sessionId: 's1',
    })
  })

  it('вкладка с id `-s:` без data.sessionId тоже исключается из ремапа', () => {
    const sessionViewer: CenterTab = {
      id: 'file-s:s9/a.txt',
      type: 'file-viewer',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'a.txt' },
    }
    useUIStore.setState({
      centerTabs: [sessionViewer],
      activeCenterTabId: sessionViewer.id,
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'b.txt')

    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['file-s:s9/a.txt'])
  })
})
