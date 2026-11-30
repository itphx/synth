import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Моки внешних зависимостей диспетчера: сетевых вызовов и toast быть не должно.
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', project_id: 'p1', messages: [] }),
    getProjects: vi.fn().mockResolvedValue([]),
    // Список проектов пагинирован (ADR-089): стор грузит страницу.
    getProjectsPage: vi.fn().mockResolvedValue({
      projects: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    }),
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
}))

import { createDispatcher, __resetTreeRefreshForTests, TREE_REFRESH_DEBOUNCE_MS } from './transportStore'
import { useSessionsStore } from './sessionsStore'
import { useProjectsStore } from './projectsStore'
import { useFilesStore } from './filesStore'
import { synthApi } from '@/lib/api/synthApi'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data }
}

describe('transportStore dispatcher: session.moved (ADR-040)', () => {
  let loadSpy: ReturnType<typeof vi.spyOn>
  let refreshSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    // Перечитывание списков дерева склеено окном `TREE_REFRESH_DEBOUNCE_MS`.
    vi.useFakeTimers()
    __resetTreeRefreshForTests()
    useSessionsStore.setState({ sessions: [{ id: 's1', project_id: 'p0' } as never] })
    loadSpy = vi.spyOn(useProjectsStore.getState(), 'loadProjects').mockImplementation(async () => {})
    refreshSpy = vi.spyOn(useFilesStore.getState(), 'refreshProject').mockImplementation(async () => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    __resetTreeRefreshForTests()
    vi.useRealTimers()
  })

  it('патчит project_id сессии, перечитывает сессию, проекты и дерево Files', async () => {
    dispatch(makeEvent('session.moved', 's1', { session_id: 's1', project_id: 'p1' }))

    const patched = useSessionsStore.getState().sessions.find((s) => s.id === 's1')
    expect(patched!.project_id).toBe('p1')
    expect(synthApi.getSession).toHaveBeenCalledWith('s1')
    expect(refreshSpy).toHaveBeenCalledWith('p1')
    await vi.advanceTimersByTimeAsync(TREE_REFRESH_DEBOUNCE_MS + 50)
    expect(loadSpy).toHaveBeenCalledTimes(1)
  })

  it('отвязка от проекта (project_id=null): project_id сброшен, дерево не трогаем', async () => {
    dispatch(makeEvent('session.moved', 's1', { session_id: 's1', project_id: null }))

    const patched = useSessionsStore.getState().sessions.find((s) => s.id === 's1')
    expect(patched!.project_id).toBeNull()
    expect(refreshSpy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(TREE_REFRESH_DEBOUNCE_MS + 50)
    expect(loadSpy).toHaveBeenCalledTimes(1)
  })
})
