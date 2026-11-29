/**
 * PROP-154: слияние частичных DTO сессии (`mergeSession`) и архив сессий.
 *
 * Дефекты ревью, которые здесь закреплены тестами:
 * - правила «отсутствие поля не затирает серверную метку» были размазаны по
 *   четырём местам композицией трёх функций — теперь один шов `mergeSession`
 *   (`pending_approvals`, `status.viewed_turn_key`, `archived_at`, `completed_at`,
 *   `completed_by`);
 * - `loadArchivedSessions` поднимал общий `loading` (спиннер всего дерева) и
 *   не фильтровал ответ: с `include_archived=true` сервер отдаёт и активные,
 *   поэтому архивный список содержал всё подряд.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { SessionData } from '@/lib/api/synthApi'

// persist (zustand) захватывает localStorage при импорте useUIStore, а Node/vitest
// без --localstorage-file его не даёт — ставим заглушку до импорта стора.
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
  getSessionsPage: vi.fn(),
  archiveSession: vi.fn(),
  unarchiveSession: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
// Транспорт в тестах не подключён — локальное применение ответа (как при офлайне).
vi.mock('./transportStore', () => ({ isTransportConnected: () => false }))

import { useSessionsStore, mergeSession } from './sessionsStore'

function session(id: string, extra: Partial<SessionData> = {}): SessionData {
  return {
    id,
    name: id,
    user_id: 'u1',
    owner_id: 'u1',
    project_id: null,
    messages: [],
    pending_messages: [],
    status: { blocked: null },
    settings: {},
    sticky_notes: [],
    summarization_pending: false,
    can_summarize: false,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    processor_running: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

describe('mergeSession — частичный DTO не затирает серверные метки', () => {
  it('сохраняет pending_approvals, если поля нет в payload', () => {
    const prev = session('s1', { pending_approvals: 2 })
    const merged = mergeSession(prev, session('s1', { name: 'Новое имя' }))

    expect(merged.pending_approvals).toBe(2)
    expect(merged.name).toBe('Новое имя')
  })

  it('pending_approvals из payload авторитетен, включая 0', () => {
    const prev = session('s1', { pending_approvals: 2 })

    expect(mergeSession(prev, session('s1', { pending_approvals: 0 })).pending_approvals).toBe(0)
  })

  it('сохраняет status.viewed_turn_key', () => {
    const prev = session('s1', { status: { blocked: null, viewed_turn_key: 'turn-1' } })
    const merged = mergeSession(prev, session('s1', { name: 'Имя' }))

    expect(merged.status?.viewed_turn_key).toBe('turn-1')
    expect(merged.status?.blocked).toBeNull()
  })

  it('viewed_turn_key = null из payload — значимое значение (сбрасывает метку)', () => {
    const prev = session('s1', { status: { blocked: null, viewed_turn_key: 'turn-1' } })
    const merged = mergeSession(prev, session('s1', { status: { blocked: null, viewed_turn_key: null } }))

    expect(merged.status?.viewed_turn_key).toBeNull()
  })

  it('сохраняет status.dismissed_error_turn_key (снятие плашки ошибки)', () => {
    // Метка сквозного снятия плашки: частичный payload без поля не должен
    // возвращать плашку финальной ошибки тому, кто её уже снял.
    const prev = session('s1', {
      status: { blocked: null, dismissed_error_turn_key: 'error|2026-11-03T00:00:05.000Z' },
    })
    const merged = mergeSession(prev, session('s1', { name: 'Имя' }))

    expect(merged.status?.dismissed_error_turn_key).toBe('error|2026-11-03T00:00:05.000Z')
    expect(merged.status?.blocked).toBeNull()
  })

  it('dismissed_error_turn_key = null из payload — значимое значение (сбрасывает метку)', () => {
    const prev = session('s1', { status: { blocked: null, dismissed_error_turn_key: 'error|t1' } })
    const merged = mergeSession(prev, session('s1', { status: { blocked: null, dismissed_error_turn_key: null } }))

    expect(merged.status?.dismissed_error_turn_key).toBeNull()
  })

  it('сохраняет archived_at/completed_at/completed_by', () => {
    const prev = session('s1', {
      archived_at: '2026-02-01T00:00:00.000Z',
      completed_at: '2026-02-02T00:00:00.000Z',
      completed_by: 'u2',
    })
    const merged = mergeSession(prev, session('s1', { name: 'Имя' }))

    expect(merged.archived_at).toBe('2026-02-01T00:00:00.000Z')
    expect(merged.completed_at).toBe('2026-02-02T00:00:00.000Z')
    expect(merged.completed_by).toBe('u2')
  })

  it('метки из payload авторитетны, включая null (разархивация/снятие отметки)', () => {
    const prev = session('s1', {
      archived_at: '2026-02-01T00:00:00.000Z',
      completed_at: '2026-02-02T00:00:00.000Z',
      completed_by: 'u2',
    })
    const merged = mergeSession(prev, session('s1', {
      archived_at: null,
      completed_at: null,
      completed_by: null,
    }))

    expect(merged.archived_at).toBeNull()
    expect(merged.completed_at).toBeNull()
    expect(merged.completed_by).toBeNull()
  })

  it('без предыдущей записи возвращает payload как есть', () => {
    const next = session('s1', { completed_at: null })
    expect(mergeSession(undefined, next)).toBe(next)
  })
})

describe('sessionsStore.loadArchivedSessions — архив сессий', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionsStore.setState({
      sessions: [],
      archivedSessions: [],
      loading: false,
      archivedLoading: false,
      error: null,
    })
  })

  it('запрашивает include_archived и оставляет только архивные', async () => {
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [
        session('active-1'),
        session('archived-1', { archived_at: '2026-02-01T00:00:00.000Z' }),
        session('active-2'),
        session('archived-2', { archived_at: '2026-03-01T00:00:00.000Z' }),
      ],
      total: 4,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadArchivedSessions()

    expect(mocks.getSessionsPage).toHaveBeenCalledWith({ include_archived: true, limit: 100 })
    expect(useSessionsStore.getState().archivedSessions.map((s) => s.id)).toEqual([
      'archived-1',
      'archived-2',
    ])
  })

  it('поднимает archivedLoading, а не общий loading', async () => {
    const stateBefore: boolean[] = []
    mocks.getSessionsPage.mockImplementation(async () => {
      const s = useSessionsStore.getState()
      stateBefore.push(s.loading, s.archivedLoading)
      return { sessions: [], total: 0, offset: 0, limit: 100, next_offset: null }
    })

    await useSessionsStore.getState().loadArchivedSessions()

    // Во время загрузки: общий `loading` не тронут (дерево не мигает спиннером).
    expect(stateBefore).toEqual([false, true])
    expect(useSessionsStore.getState().archivedLoading).toBe(false)
    expect(useSessionsStore.getState().loading).toBe(false)
  })

  it('ошибка — archivedLoading снят, error заполнен, список не затёрт', async () => {
    useSessionsStore.setState({
      archivedSessions: [session('keep', { archived_at: '2026-02-01T00:00:00.000Z' })],
    })
    mocks.getSessionsPage.mockRejectedValue(new Error('сеть'))

    await useSessionsStore.getState().loadArchivedSessions()

    const s = useSessionsStore.getState()
    expect(s.archivedLoading).toBe(false)
    expect(s.error).toBe('сеть')
    expect(s.archivedSessions.map((x) => x.id)).toEqual(['keep'])
  })

  it('архивация сессии перечитывает список архива', async () => {
    mocks.archiveSession.mockResolvedValue(session('s1', { archived_at: '2026-02-01T00:00:00.000Z' }))
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s1', { archived_at: '2026-02-01T00:00:00.000Z' })],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    useSessionsStore.setState({ sessions: [session('s1')] })

    await useSessionsStore.getState().archiveSession('s1')

    expect(mocks.archiveSession).toHaveBeenCalledWith('s1', { force: undefined })
    expect(mocks.getSessionsPage).toHaveBeenCalledWith({ include_archived: true, limit: 100 })
    expect(useSessionsStore.getState().archivedSessions.map((s) => s.id)).toEqual(['s1'])
  })

  it('разархивация убирает сессию из списка архива', async () => {
    mocks.unarchiveSession.mockResolvedValue(session('s1', { archived_at: null }))
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s1', { archived_at: null })],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    useSessionsStore.setState({
      sessions: [session('s1', { archived_at: '2026-02-01T00:00:00.000Z' })],
      archivedSessions: [session('s1', { archived_at: '2026-02-01T00:00:00.000Z' })],
    })

    await useSessionsStore.getState().unarchiveSession('s1')

    expect(useSessionsStore.getState().archivedSessions).toEqual([])
  })
})
