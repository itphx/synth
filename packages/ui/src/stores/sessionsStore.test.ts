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
  updateSession: vi.fn(),
  getSessions: vi.fn(),
  getSessionsPage: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
// Транспорт в тестах не подключён — локальное применение ответа (как при офлайне).
vi.mock('./transportStore', () => ({ isTransportConnected: vi.fn(() => false) }))

import { useSessionsStore } from './sessionsStore'
import { useHybridStore } from './hybridStore'
import { useUIStore, type CenterTab } from './useUIStore'
import { isTransportConnected } from './transportStore'

function session(id: string, name: string | null): SessionData {
  return {
    id,
    name,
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
  }
}

function chatTab(sessionId: string, title: string): CenterTab {
  return { id: `chat-${sessionId}`, type: 'chat', title, data: { sessionId } }
}

describe('sessionsStore.regenerateSessionTitle', () => {
  beforeEach(() => {
    mocks.updateSession.mockReset()
    useSessionsStore.setState({ sessions: [session('s1', 'Старое название')], error: null })
    useUIStore.setState({ centerTabs: [chatTab('s1', 'Старое название')], activeCenterTabId: 'chat-s1' })
  })

  it('запрашивает перегенерацию (PATCH { title: "" }) и обновляет сессию в сторе', async () => {
    mocks.updateSession.mockResolvedValue(session('s1', 'Новое название'))

    const result = await useSessionsStore.getState().regenerateSessionTitle('s1')

    expect(mocks.updateSession).toHaveBeenCalledWith('s1', { title: '' })
    expect(result?.name).toBe('Новое название')
    expect(useSessionsStore.getState().sessions[0]!.name).toBe('Новое название')
  })

  it('обновляет заголовок открытого таба', async () => {
    mocks.updateSession.mockResolvedValue(session('s1', 'Новое название'))

    await useSessionsStore.getState().regenerateSessionTitle('s1')

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'chat-s1')
    expect(tab?.title).toBe('Новое название')
  })

  it('ошибка: error в сторе, null на выходе, таб не трогаем', async () => {
    mocks.updateSession.mockRejectedValue(new Error('генерация не удалась'))

    const result = await useSessionsStore.getState().regenerateSessionTitle('s1')

    expect(result).toBeNull()
    expect(useSessionsStore.getState().error).toBe('генерация не удалась')
    expect(useSessionsStore.getState().sessions[0]!.name).toBe('Старое название')
    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'chat-s1')
    expect(tab?.title).toBe('Старое название')
  })
})

describe('sessionsStore.renameSession', () => {
  beforeEach(() => {
    mocks.updateSession.mockReset()
    useSessionsStore.setState({ sessions: [session('s1', 'Старое название')], error: null })
  })

  it('переименование не сломано: PATCH { name }, обновление сессии', async () => {
    mocks.updateSession.mockResolvedValue(session('s1', 'Своё имя'))

    const result = await useSessionsStore.getState().renameSession('s1', 'Своё имя')

    expect(mocks.updateSession).toHaveBeenCalledWith('s1', { name: 'Своё имя' })
    expect(result?.name).toBe('Своё имя')
    expect(useSessionsStore.getState().sessions[0]!.name).toBe('Своё имя')
  })

  it('ошибка: error в сторе, null на выходе', async () => {
    mocks.updateSession.mockRejectedValue(new Error('отказ'))

    const result = await useSessionsStore.getState().renameSession('s1', 'Своё имя')

    expect(result).toBeNull()
    expect(useSessionsStore.getState().error).toBe('отказ')
  })
})

/**
 * Пагинация списка сессий (ADR-089): `GET /sessions` всегда отдаёт страницу
 * `{sessions, total, offset, limit, next_offset}` — дерево показывает первую
 * страницу и догружает остальное по кнопке «Показать ещё».
 */
describe('sessionsStore — пагинация списка', () => {
  beforeEach(() => {
    mocks.getSessionsPage.mockReset()
    useSessionsStore.setState({
      sessions: [],
      total: 0,
      listProjectId: null,
      error: null,
    })
  })

  it('loadSessions грузит первую страницу (limit=100) и помнит total', async () => {
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s1', 'Первая')],
      total: 250,
      offset: 0,
      limit: 100,
      next_offset: 100,
    })

    await useSessionsStore.getState().loadSessions()

    // PROP-154: список один — вместе с архивными (`include_archived`), без второго запроса.
    expect(mocks.getSessionsPage).toHaveBeenCalledWith({ project_id: undefined, include_archived: true, limit: 100 })
    const state = useSessionsStore.getState()
    expect(state.sessions.map((s) => s.id)).toEqual(['s1'])
    expect(state.total).toBe(250)
  })

  it('loadSessions с фильтром проекта передаёт project_id', async () => {
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessions('p1')

    expect(mocks.getSessionsPage).toHaveBeenCalledWith({ project_id: 'p1', include_archived: true, limit: 100 })
    expect(useSessionsStore.getState().listProjectId).toBe('p1')
  })

  it('loadSessionScope грузит страницу своей группы (project_id) и помнит курсор', async () => {
    mocks.getSessionsPage.mockResolvedValueOnce({
      sessions: [session('p1-s1', 'Первая')],
      total: 3,
      main_total: 2,
      offset: 0,
      limit: 100,
      next_offset: 1,
    })
    mocks.getSessionsPage.mockResolvedValueOnce({
      sessions: [session('p1-s2', 'Вторая')],
      total: 3,
      main_total: 2,
      offset: 1,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessionScope('p1')

    // Первая страница scope адресна: только этот проект, тот же флаг архива.
    expect(mocks.getSessionsPage).toHaveBeenLastCalledWith({
      project_id: 'p1',
      include_archived: true,
      limit: 100,
      offset: 0,
    })
    expect(useSessionsStore.getState().scopes['p1']).toEqual({
      nextOffset: 1,
      total: 3,
      mainTotal: 2,
      loading: false,
    })

    await useSessionsStore.getState().loadSessionScope('p1')

    expect(mocks.getSessionsPage).toHaveBeenLastCalledWith({
      project_id: 'p1',
      include_archived: true,
      limit: 100,
      offset: 1,
    })
    const state = useSessionsStore.getState()
    expect(state.sessions.map((s) => s.id)).toEqual(['p1-s1', 'p1-s2'])
    expect(state.scopes['p1']?.nextOffset).toBeNull()
    expect(state.scopes['p1']?.loading).toBe(false)
  })

  it('loadSessionScope для группы «Без проекта» уходит как project_id=none', async () => {
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('n1', 'Без проекта')],
      total: 1,
      main_total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessionScope('__none__')

    expect(mocks.getSessionsPage).toHaveBeenLastCalledWith({
      project_id: 'none',
      include_archived: true,
      limit: 100,
      offset: 0,
    })
    expect(useSessionsStore.getState().scopes['__none__']?.mainTotal).toBe(1)
  })

  it('loadSessionScope не дублирует сессии (мёрж по id)', async () => {
    useSessionsStore.setState({ sessions: [session('s1', 'Первая')], total: 2, error: null })
    mocks.getSessionsPage.mockResolvedValueOnce({
      sessions: [session('s1', 'Первая (обновлённая)'), session('s2', 'Вторая')],
      total: 2,
      main_total: 2,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessionScope('p1')

    const state = useSessionsStore.getState()
    expect(state.sessions.map((s) => s.id)).toEqual(['s1', 's2'])
    // Пришедшая запись приоритетнее уже известной (сервер — источник истины).
    expect(state.sessions[0]?.name).toBe('Первая (обновлённая)')
  })

  it('main_total не пришёл (старый сервер) — mainTotal = null, счёт по загруженному', async () => {
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s1', 'Первая')],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessionScope('p1')

    expect(useSessionsStore.getState().scopes['p1']?.mainTotal).toBeNull()
  })

  it('повторный вход во время загрузки — no-op (второго запроса нет)', async () => {
    let release: (() => void) | undefined
    mocks.getSessionsPage.mockImplementation(
      () => new Promise((resolve) => {
        release = () =>
          resolve({
            sessions: [session('s1', 'Первая')],
            total: 1,
            main_total: 1,
            offset: 0,
            limit: 100,
            next_offset: null,
          })
      }) as never,
    )

    const first = useSessionsStore.getState().loadSessionScope('p1')
    // Пока запрос висит — `loading` истинно, повторный вход ничего не делает.
    expect(useSessionsStore.getState().scopes['p1']?.loading).toBe(true)
    await useSessionsStore.getState().loadSessionScope('p1')
    expect(mocks.getSessionsPage).toHaveBeenCalledTimes(1)

    release!()
    await first
    expect(useSessionsStore.getState().scopes['p1']?.loading).toBe(false)
  })

  it('ошибка догрузки — error в сторе, список не теряется', async () => {
    useSessionsStore.setState({ sessions: [session('s1', 'Первая')], total: 2, error: null })
    mocks.getSessionsPage.mockRejectedValueOnce(new Error('сеть'))

    await useSessionsStore.getState().loadSessionScope('p1')

    const state = useSessionsStore.getState()
    expect(state.error).toBe('сеть')
    expect(state.sessions.map((s) => s.id)).toEqual(['s1'])
    expect(state.scopes['p1']?.loading).toBe(false)
  })
})

describe('sessionsStore: offline-деградация гибрида (remote_offline)', () => {
  beforeEach(() => {
    mocks.getSessionsPage.mockReset()
    useHybridStore.setState({ remoteDegraded: false })
  })

  it('remote_offline не затирает ранее загруженный remote-список, stale=true', async () => {
    const remoteSession: SessionData = { ...session('remote:r1', 'Удалённая'), origin: 'remote' }
    useSessionsStore.setState({ sessions: [remoteSession], total: 1, stale: false })
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
      remote_offline: true,
    })

    await useSessionsStore.getState().loadSessions()

    const s = useSessionsStore.getState()
    expect(s.sessions.map((x) => x.id)).toEqual(['remote:r1'])
    expect(s.total).toBe(1)
    expect(s.stale).toBe(true)
    expect(useHybridStore.getState().remoteDegraded).toBe(true)
  })

  it('remote_offline без прежнего списка — принимает локальный мир, stale=true', async () => {
    useSessionsStore.setState({ sessions: [], total: 0, stale: false })
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s1', 'Локальная')],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
      remote_offline: true,
    })

    await useSessionsStore.getState().loadSessions()

    const s = useSessionsStore.getState()
    expect(s.sessions.map((x) => x.id)).toEqual(['s1'])
    expect(s.stale).toBe(true)
  })

  it('обычный ответ принимается, stale=false и флаг деградации снят', async () => {
    useHybridStore.setState({ remoteDegraded: true })
    useSessionsStore.setState({ sessions: [session('s1', 'Старая')], stale: true })
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s2', 'Новая')],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessions()

    const s = useSessionsStore.getState()
    expect(s.sessions.map((x) => x.id)).toEqual(['s2'])
    expect(s.stale).toBe(false)
    expect(useHybridStore.getState().remoteDegraded).toBe(false)
  })
})

/**
 * Счётчик висящих подтверждений (`pending_approvals`, ADR-029).
 *
 * **Отсутствие поля в DTO ≠ «ожиданий нет»**: старый сервер (или точечный
 * ответ `GET /sessions/:id` без счётчика) поле не отдаёт — прежнее значение
 * сохраняем, иначе метка «ждёт подтверждения прав» пропала бы вслед за любым
 * точечным обновлением сессии. Поле есть — доверяем (даже `0`).
 */
describe('sessionsStore: счётчик pending_approvals', () => {
  beforeEach(() => {
    mocks.getSessionsPage.mockReset()
    mocks.updateSession.mockReset()
    useSessionsStore.setState({ sessions: [], total: 0, error: null })
  })

  it('upsertSession с DTO без pending_approvals сохраняет прежний счётчик', () => {
    useSessionsStore.setState({
      sessions: [{ ...session('s1', 'Сессия'), pending_approvals: 2 }],
    })

    useSessionsStore.getState().upsertSession({ ...session('s1', 'Сессия'), name: 'Переименовано' })

    const stored = useSessionsStore.getState().sessions[0]!
    expect(stored.name).toBe('Переименовано')
    expect(stored.pending_approvals).toBe(2)
  })

  it('upsertSession с pending_approvals: 0 обнуляет счётчик (поле есть — доверяем)', () => {
    useSessionsStore.setState({
      sessions: [{ ...session('s1', 'Сессия'), pending_approvals: 2 }],
    })

    useSessionsStore.getState().upsertSession({
      ...session('s1', 'Сессия'),
      pending_approvals: 0,
    })

    expect(useSessionsStore.getState().sessions[0]!.pending_approvals).toBe(0)
  })

  it('upsertSession без прежней записи добавляет сессию как есть', () => {
    useSessionsStore.getState().upsertSession({
      ...session('s2', 'Новая'),
      pending_approvals: 1,
    })

    const stored = useSessionsStore.getState().sessions[0]!
    expect(stored.id).toBe('s2')
    expect(stored.pending_approvals).toBe(1)
  })

  it('переименование (PATCH) без счётчика не обнуляет прежнее значение', async () => {
    useSessionsStore.setState({
      sessions: [{ ...session('s1', 'Старое название'), pending_approvals: 1 }],
    })
    mocks.updateSession.mockResolvedValue(session('s1', 'Новое название'))

    await useSessionsStore.getState().renameSession('s1', 'Новое название')

    expect(useSessionsStore.getState().sessions[0]!.pending_approvals).toBe(1)
  })

  it('перенос сессии (PATCH project_id) без счётчика не обнуляет прежнее значение', async () => {
    useSessionsStore.setState({
      sessions: [{ ...session('s1', 'Сессия'), pending_approvals: 1 }],
    })
    mocks.updateSession.mockResolvedValue({ ...session('s1', 'Сессия'), project_id: 'p2' })

    await useSessionsStore.getState().moveSession('s1', 'p2')

    expect(useSessionsStore.getState().sessions[0]!.pending_approvals).toBe(1)
  })

  describe('перенос сессии между проектами (DnD/контекстное меню)', () => {
    beforeEach(() => {
      vi.mocked(isTransportConnected).mockReturnValue(false)
    })

    it('при подключённом транспорте обновляет project_id в сторе сразу (не ждёт session.moved)', async () => {
      useSessionsStore.setState({ sessions: [session('s1', 'Сессия')], error: null })
      mocks.updateSession.mockResolvedValue({ ...session('s1', 'Сессия'), project_id: 'p2' })
      vi.mocked(isTransportConnected).mockReturnValue(true)

      await useSessionsStore.getState().moveSession('s1', 'p2')

      expect(useSessionsStore.getState().sessions[0]!.project_id).toBe('p2')
      expect(mocks.updateSession).toHaveBeenCalledWith('s1', { project_id: 'p2' })
    })

    it('передаёт move_consent в тело, когда согласие дано', async () => {
      useSessionsStore.setState({ sessions: [session('s1', 'Сессия')], error: null })
      mocks.updateSession.mockResolvedValue({ ...session('s1', 'Сессия'), project_id: 'p2' })

      await useSessionsStore.getState().moveSession('s1', 'p2', {
        stop_running: true,
        cancel_automations: true,
      })

      expect(mocks.updateSession).toHaveBeenCalledWith('s1', {
        project_id: 'p2',
        move_consent: { stop_running: true, cancel_automations: true },
      })
    })

    it('при 409 откатывает project_id и пробрасывает ошибку (не глотает)', async () => {
      useSessionsStore.setState({ sessions: [session('s1', 'Сессия')], error: null })
      const blocker = Object.assign(new Error('У сессии есть живые ресурсы — остановите их и повторите перенос'), {
        code: 'SESSION_HAS_ATTACHED_STATE',
        status: 409,
        details: { processes: { count: 1, items: [{ id: 'r1', kind: 'process' }] } },
      })
      mocks.updateSession.mockRejectedValue(blocker)

      await expect(useSessionsStore.getState().moveSession('s1', 'p2')).rejects.toThrow(
        'У сессии есть живые ресурсы',
      )

      expect(useSessionsStore.getState().sessions[0]!.project_id).toBeNull()
      expect(useSessionsStore.getState().error).toBe(blocker.message)
    })

    it('при сетевой ошибке откатывает project_id и пробрасывает ошибку', async () => {
      useSessionsStore.setState({ sessions: [{ ...session('s1', 'Сессия'), project_id: 'p1' }], error: null })
      mocks.updateSession.mockRejectedValue(new Error('сеть недоступна'))

      await expect(useSessionsStore.getState().moveSession('s1', 'p2')).rejects.toThrow('сеть недоступна')

      expect(useSessionsStore.getState().sessions[0]!.project_id).toBe('p1')
    })
  })

  it('loadSessions без счётчика в DTO сохраняет прежнее значение', async () => {
    useSessionsStore.setState({
      sessions: [{ ...session('s1', 'Сессия'), pending_approvals: 3 }],
    })
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [session('s1', 'Сессия')],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessions()

    expect(useSessionsStore.getState().sessions[0]!.pending_approvals).toBe(3)
  })

  it('loadSessions со счётчиком в DTO доверяет серверу', async () => {
    useSessionsStore.setState({
      sessions: [{ ...session('s1', 'Сессия'), pending_approvals: 3 }],
    })
    mocks.getSessionsPage.mockResolvedValue({
      sessions: [{ ...session('s1', 'Сессия'), pending_approvals: 0 }],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })

    await useSessionsStore.getState().loadSessions()

    expect(useSessionsStore.getState().sessions[0]!.pending_approvals).toBe(0)
  })
})
