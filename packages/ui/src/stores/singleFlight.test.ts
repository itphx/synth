/**
 * Single-flight (ADR-162): поток проектных сигналов (`project.updated` и т.п.)
 * не должен плодить параллельные перечитывания одного и того же проекта.
 *
 * Контракт для `projectsStore.getProject`, `projectLogStore.refresh` и
 * `filesStore.refreshProject`:
 *  - параллельные вызовы → один запрос, все получают его результат;
 *  - вызов во время запроса помечает `dirty` → после завершения выполняется
 *    ровно один повторный запрос (latest-wins);
 *  - ошибка не залипает в карте in-flight — следующий вызов снова идёт в сеть.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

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

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  getProjectLogPage: vi.fn(),
  listDirectory: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { useProjectsStore } from './projectsStore'
import { useProjectLogStore } from './projectLogStore'
import { useFilesStore } from './filesStore'

/** Отложенный промис для управления моментом завершения запроса. */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Прогон микрозадач (резолв/повторный запрос/запись в стор). */
async function drain(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectsStore.setState({ projects: [], loading: false, error: null, total: 0, nextOffset: null, loadingMore: false })
  useProjectLogStore.setState({ byProject: {} })
  useFilesStore.setState({
    treesByProject: {},
    revisionByProject: {},
    fileRevisions: {},
    deletedFiles: {},
    truncatedDirs: {},
    expandedProjects: new Set<string>(),
    expandedDirs: new Set<string>(),
  })
})

describe('projectsStore.getProject: single-flight', () => {
  it('параллельные вызовы дают один запрос, все получают его результат', async () => {
    const d = deferred<{ id: string; name: string }>()
    mocks.getProject.mockReturnValue(d.promise)

    const p1 = useProjectsStore.getState().getProject('p1')
    const p2 = useProjectsStore.getState().getProject('p1')
    const p3 = useProjectsStore.getState().getProject('p1')
    // Микрозадача старта: запрос запущен.
    await Promise.resolve()
    expect(mocks.getProject).toHaveBeenCalledTimes(1)

    d.resolve({ id: 'p1', name: 'P1' })
    await drain()

    expect(await p1).toEqual({ id: 'p1', name: 'P1' })
    expect(await p2).toEqual({ id: 'p1', name: 'P1' })
    expect(await p3).toEqual({ id: 'p1', name: 'P1' })
    // Параллельные вызовы одного тика — ровно один запрос (dirty не ставился).
    expect(mocks.getProject).toHaveBeenCalledTimes(1)
  })

  it('вызов во время in-flight → один повторный запрос после завершения, latest-wins', async () => {
    const d1 = deferred<{ id: string; name: string }>()
    const d2 = deferred<{ id: string; name: string }>()
    mocks.getProject.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)

    const p1 = useProjectsStore.getState().getProject('p1')
    // Микрозадача старта: запрос уже в полёте.
    await Promise.resolve()
    expect(mocks.getProject).toHaveBeenCalledTimes(1)
    const p2 = useProjectsStore.getState().getProject('p1')
    expect(mocks.getProject).toHaveBeenCalledTimes(1)

    d1.resolve({ id: 'p1', name: 'old' })
    await drain()
    // Пока первый запрос завершился, но dirty-повтор ещё в полёте — второй вызов.
    expect(mocks.getProject).toHaveBeenCalledTimes(2)
    d2.resolve({ id: 'p1', name: 'new' })
    await drain()

    expect(await p1).toEqual({ id: 'p1', name: 'new' })
    expect(await p2).toEqual({ id: 'p1', name: 'new' })
    expect(useProjectsStore.getState().projects.find((p) => p.id === 'p1')?.name).toBe('new')
    expect(mocks.getProject).toHaveBeenCalledTimes(2)
  })

  it('ошибка не блокирует следующие вызовы', async () => {
    mocks.getProject.mockRejectedValueOnce(new Error('boom'))
    expect(await useProjectsStore.getState().getProject('p1')).toBeNull()
    expect(useProjectsStore.getState().error).toBe('boom')

    mocks.getProject.mockResolvedValueOnce({ id: 'p1', name: 'P1' })
    expect(await useProjectsStore.getState().getProject('p1')).toEqual({ id: 'p1', name: 'P1' })
    expect(mocks.getProject).toHaveBeenCalledTimes(2)
  })
})

describe('projectLogStore.refresh: single-flight', () => {
  it('параллельные вызовы дают один запрос страницы, loading снимается', async () => {
    const d = deferred<{ entries: never[]; total: number; offset: number; limit: number; next_offset: null }>()
    mocks.getProjectLogPage.mockReturnValue(d.promise)

    const p1 = useProjectLogStore.getState().refresh('p1')
    const p2 = useProjectLogStore.getState().refresh('p1')
    await Promise.resolve()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
    expect(useProjectLogStore.getState().page('p1')?.loading).toBe(true)

    d.resolve({ entries: [], total: 0, offset: 0, limit: 50, next_offset: null })
    await drain()

    await p1
    await p2
    expect(useProjectLogStore.getState().page('p1')?.loading).toBe(false)
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
  })

  it('вызов во время in-flight → один повторный запрос, latest-wins', async () => {
    const d1 = deferred<{ entries: Array<{ id: string }>; total: number; offset: number; limit: number; next_offset: null }>()
    const d2 = deferred<{ entries: Array<{ id: string }>; total: number; offset: number; limit: number; next_offset: null }>()
    mocks.getProjectLogPage.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)

    const p1 = useProjectLogStore.getState().refresh('p1')
    await Promise.resolve()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)
    const p2 = useProjectLogStore.getState().refresh('p1')
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)

    d1.resolve({ entries: [{ id: 'e1' }], total: 1, offset: 0, limit: 50, next_offset: null })
    await drain()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(2)
    d2.resolve({ entries: [{ id: 'e2' }, { id: 'e1' }], total: 2, offset: 0, limit: 50, next_offset: null })
    await drain()
    await p1
    await p2

    const page = useProjectLogStore.getState().page('p1')
    expect(page?.entries.map((e) => e.id)).toEqual(['e2', 'e1'])
    expect(page?.loading).toBe(false)
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(2)
  })

  it('ошибка не блокирует следующие вызовы', async () => {
    mocks.getProjectLogPage.mockRejectedValueOnce(new Error('boom'))
    await useProjectLogStore.getState().refresh('p1')
    expect(useProjectLogStore.getState().page('p1')?.error).toBe('boom')
    expect(useProjectLogStore.getState().page('p1')?.loading).toBe(false)

    mocks.getProjectLogPage.mockResolvedValueOnce({ entries: [], total: 0, offset: 0, limit: 50, next_offset: null })
    await useProjectLogStore.getState().refresh('p1')
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(2)
    expect(useProjectLogStore.getState().page('p1')?.error).toBeNull()
  })
})

describe('filesStore.refreshProject: single-flight', () => {
  it('параллельные вызовы дают один обход каталогов', async () => {
    useFilesStore.setState({ treesByProject: { p1: [] }, revisionByProject: {} })
    const d = deferred<{ entries: never[] }>()
    mocks.listDirectory.mockReturnValue(d.promise)

    const p1 = useFilesStore.getState().refreshProject('p1')
    const p2 = useFilesStore.getState().refreshProject('p1')
    await Promise.resolve()
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)

    d.resolve({ entries: [] })
    await drain()
    await p1
    await p2

    // Параллельные вызовы одного тика — один обход (dirty не ставился).
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    expect(mocks.listDirectory).toHaveBeenCalledWith('p1', '', false)
    expect(useFilesStore.getState().revisionByProject.p1).toBe(1)
  })

  it('вызов во время in-flight → один повторный обход после завершения', async () => {
    useFilesStore.setState({ treesByProject: { p1: [] }, revisionByProject: {} })
    const d1 = deferred<{ entries: never[] }>()
    const d2 = deferred<{ entries: never[] }>()
    mocks.listDirectory.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)

    const p1 = useFilesStore.getState().refreshProject('p1')
    await Promise.resolve()
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)
    const p2 = useFilesStore.getState().refreshProject('p1')
    expect(mocks.listDirectory).toHaveBeenCalledTimes(1)

    d1.resolve({ entries: [] })
    await drain()
    expect(mocks.listDirectory).toHaveBeenCalledTimes(2)
    d2.resolve({ entries: [] })
    await drain()
    await p1
    await p2

    expect(useFilesStore.getState().revisionByProject.p1).toBe(2)
    expect(mocks.listDirectory).toHaveBeenCalledTimes(2)
  })

  it('ошибка каталога не блокирует следующие вызовы', async () => {
    useFilesStore.setState({ treesByProject: { p1: [] }, revisionByProject: {} })
    mocks.listDirectory.mockRejectedValueOnce(new Error('gone'))
    await useFilesStore.getState().refreshProject('p1')
    // Ошибочный каталог убран из дерева, ревизия всё равно выросла.
    expect(useFilesStore.getState().treesByProject.p1).toBeUndefined()
    expect(useFilesStore.getState().revisionByProject.p1).toBe(1)

    // Следующий вызов не занят зависшим in-flight — снова пытается перечитать.
    useFilesStore.setState({ treesByProject: { p1: [] } })
    mocks.listDirectory.mockResolvedValueOnce({ entries: [] })
    await useFilesStore.getState().refreshProject('p1')
    expect(mocks.listDirectory).toHaveBeenCalledTimes(2)
    expect(useFilesStore.getState().revisionByProject.p1).toBe(2)
    expect(useFilesStore.getState().treesByProject.p1).toEqual([])
  })
})
