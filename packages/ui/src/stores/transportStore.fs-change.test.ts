import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'

// Моки внешних зависимостей диспетчера: сетевых вызовов и toast быть не должно.
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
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

/**
 * Git-стор: `fs.changed` и `turn.finished` перечитывают статус рабочего дерева,
 * сеть в тесте не нужна — только факт вызова.
 */
const gitMocks = vi.hoisted(() => ({
  loadRepos: vi.fn(async () => {}),
  loadStatus: vi.fn(async () => {}),
}))

vi.mock('@/stores/gitStore', () => ({
  useGitStore: { getState: () => gitMocks },
}))

import { createDispatcher } from './transportStore'
import { PROJECT_REFRESH_DEBOUNCE_MS, __resetProjectSignalsForTests } from './transport/dispatcher/project-signals'
import { useFilesStore } from './filesStore'
import { useSessionFilesStore } from './sessionFilesStore'
import { useUIStore } from './useUIStore'
import { useSessionsStore } from './sessionsStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, sessionId: string, data: Record<string, unknown>): WSEvent {
  return { type, session_id: sessionId, data }
}

describe('transportStore dispatcher: fs.changed / project.updated', () => {
  let scheduleSpy: ReturnType<typeof vi.spyOn>
  let refreshSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    __resetProjectSignalsForTests()
    useSessionsStore.setState({ sessions: [] })
    const state = useFilesStore.getState()
    scheduleSpy = vi.spyOn(state, 'scheduleRefresh').mockImplementation(() => {})
    refreshSpy = vi.spyOn(state, 'refreshProject').mockImplementation(async () => {})
  })

  afterEach(() => {
    __resetProjectSignalsForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('fs.changed вызывает scheduleRefresh с project_id из payload', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      tool: 'write_file',
    }))
    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'file',
      paths: ['a.txt'],
      workspaceChanged: false,
      op: undefined,
    })
  })

  it('fs.changed пробрасывает op в scheduleRefresh', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      op: 'delete',
      tool: 'delete_file',
    }))
    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'file',
      paths: ['a.txt'],
      workspaceChanged: false,
      op: 'delete',
    })
  })

  it('fs.changed с некорректным op не пробрасывает его', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      op: 'bogus',
      tool: 'write_file',
    }))
    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'file',
      paths: ['a.txt'],
      workspaceChanged: false,
      op: undefined,
    })
  })

  it("fs.changed op:'move' синхронно ремапит дерево и вкладки, затем scheduleRefresh", () => {
    const remapSpy = vi.spyOn(useFilesStore.getState(), 'remapPath').mockImplementation(() => {})
    const remapTabsSpy = vi.spyOn(useUIStore.getState(), 'remapFileTabs').mockImplementation(() => {})

    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt', 'b.txt'],
      op: 'move',
      from: 'a.txt',
      to: 'b.txt',
      tool: 'execute_shell',
    }))

    expect(remapSpy).toHaveBeenCalledWith('p1', 'a.txt', 'p1', 'b.txt')
    expect(remapTabsSpy).toHaveBeenCalledWith('p1', 'a.txt', 'p1', 'b.txt')
    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'file',
      paths: ['a.txt', 'b.txt'],
      workspaceChanged: false,
      op: 'move',
    })
    // Порядок: дерево (черновики) → вкладки → refresh.
    expect(remapSpy.mock.invocationCallOrder[0]).toBeLessThan(remapTabsSpy.mock.invocationCallOrder[0]!)
    expect(remapTabsSpy.mock.invocationCallOrder[0]!).toBeLessThan(scheduleSpy.mock.invocationCallOrder[0]!)
  })

  it('fs.changed без move не трогает вкладки', () => {
    const remapTabsSpy = vi.spyOn(useUIStore.getState(), 'remapFileTabs').mockImplementation(() => {})
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      op: 'write',
      tool: 'write_file',
    }))
    expect(remapTabsSpy).not.toHaveBeenCalled()
  })

  it('fs.changed с session_id/scope:file/paths попадает в live-хвост файлов сессии', () => {
    useSessionFilesStore.getState().clearLive('s1')
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['src/a.ts'],
      op: 'write',
      tool: 'write_file',
    }))
    const live = useSessionFilesStore.getState().liveBySession['s1']
    expect(live?.['src/a.ts']?.ops).toEqual(['changed'])
    expect(live?.['src/a.ts']?.count).toBe(1)
  })

  it('fs.changed с scope:all не попадает в live-хвост файлов сессии', () => {
    useSessionFilesStore.getState().clearLive('s1')
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'all',
      paths: ['src/a.ts'],
      op: 'write',
      tool: 'execute_shell',
    }))
    expect(useSessionFilesStore.getState().liveBySession['s1']).toBeUndefined()
  })

  it('fs.changed без project_id — fallback на проект сессии', () => {
    useSessionsStore.setState({ sessions: [{ id: 's1', project_id: 'p2' } as never] })
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: null,
      scope: 'all',
      tool: 'execute_shell',
    }))
    expect(scheduleSpy).toHaveBeenCalledWith('p2', {
      scope: 'all',
      paths: undefined,
      workspaceChanged: false,
      op: undefined,
    })
  })

  it('fs.changed без проекта — событие не инвалидирует дерево', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: null,
      scope: 'all',
      tool: 'task',
    }))
    expect(scheduleSpy).not.toHaveBeenCalled()
  })

  it('fs.changed с workspace_changed пробрасывает флаг', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'all',
      workspace_changed: true,
      tool: 'project_workspace_set',
    }))
    expect(scheduleSpy).toHaveBeenCalledWith('p1', {
      scope: 'all',
      paths: undefined,
      workspaceChanged: true,
      op: undefined,
    })
  })

  it('fs.changed не расширяет инвалидацию до полного перечитывания дерева', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      op: 'write',
      tool: 'write_file',
    }))
    // Инвалидация остаётся точечной (`scope:'file'` + пути): полный `scope:'all'`
    // перевёл бы `applyFsChange` на ветку refreshProject и выключил учёт
    // fileRevisions/deletedFiles — открытый редактор не увидел бы изменение
    // файла на диске.
    expect(scheduleSpy.mock.calls.length).toBeGreaterThan(0)
    for (const call of scheduleSpy.mock.calls) {
      expect(call[1]).toMatchObject({ scope: 'file', paths: ['a.txt'] })
    }
  })

  it('project.updated перечитывает дерево Files', async () => {
    dispatch(makeEvent('project.updated', 's1', { project_id: 'p1' }))
    // Немедленных перечитываний нет — работа коалесится окном (ADR-162).
    expect(refreshSpy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(PROJECT_REFRESH_DEBOUNCE_MS + 50)
    expect(refreshSpy).toHaveBeenCalledWith('p1')
  })

  it('fs.changed перечитывает статус рабочего дерева (после debounce)', () => {
    dispatch(makeEvent('fs.changed', 's1', {
      session_id: 's1',
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      tool: 'write_file',
    }))
    // До истечения окна коалесинга — запроса нет.
    expect(gitMocks.loadStatus).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(400)
    })

    expect(gitMocks.loadStatus).toHaveBeenCalledWith('p1')
  })

  it('turn.finished принудительно перечитывает статус проекта сессии', () => {
    useSessionsStore.setState({ sessions: [{ id: 's1', project_id: 'p2' } as never] })

    dispatch(makeEvent('turn.finished', 's1', { turnId: 'turn-1', status: 'completed' }))

    // `force`: ход мог изменить файлы, клиентский TTL не должен съесть запрос.
    expect(gitMocks.loadStatus).toHaveBeenCalledWith('p2', { force: true })
  })

  it('turn.finished без проекта у сессии статус не трогает', () => {
    useSessionsStore.setState({ sessions: [{ id: 's1', project_id: null } as never] })

    dispatch(makeEvent('turn.finished', 's1', { turnId: 'turn-1', status: 'completed' }))

    expect(gitMocks.loadStatus).not.toHaveBeenCalled()
  })
})
