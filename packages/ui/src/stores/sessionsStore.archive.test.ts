/**
 * PROP-154: слияние частичных DTO сессии (`mergeSession`) и работа с архивом.
 *
 * Дефекты ревью, которые здесь закреплены тестами:
 * - правила «отсутствие поля не затирает серверную метку» были размазаны по
 *   четырём местам композицией трёх функций — теперь один шов `mergeSession`
 *   (`pending_approvals`, `status.viewed_turn_key`, `archived_at`, `completed_at`,
 *   `completed_by`);
 * - отдельного списка архива больше нет: секции «Избранное»/«Архив» — только
 *   про проекты, а архивные сессии живут строками своих групп, поэтому дерево
 *   запрашивает `include_archived` тем же списком;
 * - `completeSession` возвращает исход, а не запись: `409
 *   SESSION_NOT_COMPLETABLE` (незакрытый ToDo-список) — объяснимое правило,
 *   и дерево показывает для него свой текст тоста.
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
  completeSession: vi.fn(),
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

describe('sessionsStore.loadSessions — архивные сессии в том же списке', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionsStore.setState({
      sessions: [],
      loading: false,
      error: null,
      nextOffset: null,
      loadingMore: false,
    })
  })

  it('первая страница запрашивается с include_archived (единый список, без второго запроса)', async () => {
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('active-1'), session('archived-1', { archived_at: '2026-02-01T00:00:00.000Z' })],
      total: 2,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessions()

    expect(mocks.getSessionsPage).toHaveBeenCalledWith({ project_id: undefined, include_archived: true, limit: 100 })
    // Архивная сессия не отфильтровывается: её раскладывает дерево (в группу проекта).
    expect(useSessionsStore.getState().sessions.map((s) => s.id)).toEqual(['active-1', 'archived-1'])
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(1)
  })

  it('догрузка страницы идёт с тем же флагом (курсор того же набора)', async () => {
    useSessionsStore.setState({ sessions: [session('s1')], nextOffset: 1 })
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s2')],
      total: 2,
      offset: 1,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadMoreSessions()

    expect(mocks.getSessionsPage).toHaveBeenCalledWith({
      project_id: undefined,
      include_archived: true,
      limit: 100,
      offset: 1,
    })
  })
})

describe('sessionsStore — архив и «завершена» меняют общий список', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionsStore.setState({ sessions: [session('s1')], error: null })
  })

  it('архивация применяет метку к записи в общем списке', async () => {
    mocks.archiveSession.mockResolvedValue(session('s1', { archived_at: '2026-02-01T00:00:00.000Z' }))

    await useSessionsStore.getState().archiveSession('s1')

    expect(mocks.archiveSession).toHaveBeenCalledWith('s1', { force: undefined })
    expect(useSessionsStore.getState().sessions[0]?.archived_at).toBe('2026-02-01T00:00:00.000Z')
    // Второго запроса списка нет: архивные приходят тем же списком.
    expect(mocks.getSessionsPage).not.toHaveBeenCalled()
  })

  it('разархивация снимает метку', async () => {
    useSessionsStore.setState({ sessions: [session('s1', { archived_at: '2026-02-01T00:00:00.000Z' })] })
    mocks.unarchiveSession.mockResolvedValue(session('s1', { archived_at: null }))

    await useSessionsStore.getState().unarchiveSession('s1')

    expect(useSessionsStore.getState().sessions[0]?.archived_at).toBeNull()
  })

  it('completeSession: успех — {ok: true} и отметка в записи', async () => {
    mocks.completeSession.mockResolvedValue(session('s1', { completed_at: '2026-02-02T00:00:00.000Z', completed_by: 'u1' }))

    const result = await useSessionsStore.getState().completeSession('s1', true)

    expect(result).toEqual({ ok: true })
    expect(useSessionsStore.getState().sessions[0]?.completed_at).toBe('2026-02-02T00:00:00.000Z')
  })

  it('completeSession: 409 SESSION_NOT_COMPLETABLE — код отказа наружу, запись не тронута', async () => {
    // Незакрытый ToDo-список: сервер отказывает кодом, дерево покажет свой тост.
    mocks.completeSession.mockRejectedValue(
      Object.assign(new Error('ToDo list is not closed'), { status: 409, code: 'SESSION_NOT_COMPLETABLE' }),
    )

    const result = await useSessionsStore.getState().completeSession('s1', true)

    expect(result.ok).toBe(false)
    expect(result.code).toBe('SESSION_NOT_COMPLETABLE')
    expect(result.error).toBe('ToDo list is not closed')
    expect(useSessionsStore.getState().sessions[0]?.completed_at).toBeUndefined()
    expect(useSessionsStore.getState().error).toBe('ToDo list is not closed')
  })
})
