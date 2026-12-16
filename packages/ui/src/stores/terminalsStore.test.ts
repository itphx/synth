import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { TerminalDto } from '@/lib/api/terminals'

const apiMock = {
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  input: vi.fn(),
  resize: vi.fn(),
  update: vi.fn(),
  close: vi.fn(),
  outputSince: vi.fn(),
}

vi.mock('@/lib/api/terminals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/terminals')>()
  return { ...actual, terminalsApi: apiMock }
})

const { useTerminalsStore, selectTerminal, selectTerminalList } = await import('./terminalsStore')

function terminal(overrides: Partial<TerminalDto> = {}): TerminalDto {
  return {
    id: 't1',
    projectId: 'p1',
    sessionId: null,
    ownerId: 'local',
    cwd: '/work',
    shell: '/bin/bash',
    status: 'running',
    cols: 80,
    rows: 24,
    title: null,
    can_write: true,
    attached_clients: 1,
    createdAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    exitCode: null,
    signal: null,
    target: 'inline',
    ...overrides,
  }
}

/** Страница списка терминалов (сервер отдаёт объект-страницу). */
function page(terminals: TerminalDto[]) {
  return {
    terminals,
    total: terminals.length,
    offset: 0,
    limit: 50,
    nextOffset: null,
  }
}

describe('стор терминалов (PROP-132)', () => {
  beforeEach(() => {
    useTerminalsStore.setState({ terminalsById: {}, order: [], loading: false, error: null })
    vi.clearAllMocks()
  })

  it('load заполняет реестр и порядок', async () => {
    apiMock.list.mockResolvedValue(
      page([
        terminal({ id: 'a', lastActivityAt: 1_700_000_001_000 }),
        terminal({ id: 'b', lastActivityAt: 1_700_000_002_000 }),
      ]),
    )
    await useTerminalsStore.getState().load({ projectId: 'p1' })
    const state = useTerminalsStore.getState()
    expect(apiMock.list).toHaveBeenCalledWith({ projectId: 'p1' })
    expect(Object.keys(state.terminalsById).sort()).toEqual(['a', 'b'])
    // Свежие сверху.
    expect(state.order).toEqual(['b', 'a'])
  })

  it('load сохраняет ошибку', async () => {
    apiMock.list.mockRejectedValue(new Error('boom'))
    await useTerminalsStore.getState().load()
    expect(useTerminalsStore.getState().error).toBe('boom')
    expect(useTerminalsStore.getState().loading).toBe(false)
  })

  it('load пробрасывает includeExited в запрос списка', async () => {
    apiMock.list.mockResolvedValue(page([]))
    await useTerminalsStore.getState().load({ sessionId: 's1', includeExited: true })
    expect(apiMock.list).toHaveBeenCalledWith({ sessionId: 's1', includeExited: true })
  })

  it('завершённый терминал не вычищается «живой» выборкой (восстановленный не мигает)', async () => {
    // Срез с завершёнными (include_exited) — терминал там есть.
    apiMock.list.mockResolvedValue(page([terminal({ id: 'x', status: 'exited' })]))
    await useTerminalsStore.getState().load({ projectId: 'p1', includeExited: true })
    expect(selectTerminal(useTerminalsStore.getState(), 'x')).toBeDefined()

    // Та же выборка, но «живая» (без include_exited): сервер её не отдаёт —
    // запись всё равно остаётся (её мог прийти в другой срез).
    apiMock.list.mockResolvedValue(page([]))
    await useTerminalsStore.getState().load({ projectId: 'p1' })
    expect(selectTerminal(useTerminalsStore.getState(), 'x')).toBeDefined()
  })

  it('create добавляет терминал в начало списка', async () => {
    apiMock.create.mockResolvedValue(terminal({ id: 'new' }))
    const created = await useTerminalsStore.getState().create({ projectId: 'p1' })
    expect(created?.id).toBe('new')
    expect(useTerminalsStore.getState().order[0]).toBe('new')
  })

  it('terminal.created (плоский payload) заводит запись', () => {
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', {
      terminal_id: 'x',
      project_id: 'p1',
      status: 'running',
      cols: 100,
      rows: 30,
      title: 'one',
    })
    const created = selectTerminal(useTerminalsStore.getState(), 'x')
    expect(created?.id).toBe('x')
    expect(created?.projectId).toBe('p1')
    expect(created?.cols).toBe(100)
    expect(created?.title).toBe('one')
  })

  it('terminal.updated — точечный патч, не замена записи', () => {
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x', cwd: '/work' }) })
    store.applyEvent('terminal.updated', { terminal_id: 'x', cols: 120, rows: 40 })
    const updated = selectTerminal(useTerminalsStore.getState(), 'x')
    expect(updated?.cols).toBe(120)
    expect(updated?.rows).toBe(40)
    // Поля, которых событие не несло, остались прежними.
    expect(updated?.cwd).toBe('/work')
  })

  it('terminal.exited ставит статус и код выхода', () => {
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x' }) })
    store.applyEvent('terminal.exited', { terminal_id: 'x', exit_code: 3 })
    const exited = selectTerminal(useTerminalsStore.getState(), 'x')
    expect(exited?.status).toBe('exited')
    expect(exited?.exitCode).toBe(3)
  })

  it('terminal.deleted убирает терминал', () => {
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x' }) })
    store.applyEvent('terminal.deleted', { terminal_id: 'x' })
    expect(selectTerminal(useTerminalsStore.getState(), 'x')).toBeUndefined()
    expect(useTerminalsStore.getState().order).not.toContain('x')
  })

  it('terminal.data не обрабатывается — потока вывода по шине нет', () => {
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x' }) })
    store.applyEvent('terminal.data', { terminal_id: 'x', data: 'chunk' })
    // В сторе только метаданные — вывода там нет и не будет.
    expect(JSON.stringify(useTerminalsStore.getState().terminalsById)).not.toContain('chunk')
  })

  it('close убирает терминал из реестра', async () => {
    apiMock.close.mockResolvedValue(undefined)
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x' }) })
    await useTerminalsStore.getState().close('x')
    expect(apiMock.close).toHaveBeenCalledWith('x')
    expect(selectTerminal(useTerminalsStore.getState(), 'x')).toBeUndefined()
  })

  it('селекторы отдают упорядоченный список', () => {
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', {
      terminal: terminal({ id: 'a', lastActivityAt: 1 }),
    })
    store.applyEvent('terminal.created', {
      terminal: terminal({ id: 'b', lastActivityAt: 2 }),
    })
    expect(selectTerminalList(useTerminalsStore.getState()).map((t) => t.id)).toEqual(['b', 'a'])
  })

  it('rename сохраняет новое имя терминала в реестре', async () => {
    apiMock.update.mockResolvedValue(terminal({ id: 'x', title: 'Сборка' }))
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x', title: 'Старое' }) })

    const updated = await useTerminalsStore.getState().rename('x', 'Сборка')

    expect(apiMock.update).toHaveBeenCalledWith('x', { title: 'Сборка' })
    expect(updated?.title).toBe('Сборка')
    expect(selectTerminal(useTerminalsStore.getState(), 'x')?.title).toBe('Сборка')
  })

  it('rename с пустым именем сбрасывает заголовок (title: null)', async () => {
    apiMock.update.mockResolvedValue(terminal({ id: 'x', title: null }))
    const store = useTerminalsStore.getState()
    store.applyEvent('terminal.created', { terminal: terminal({ id: 'x', title: 'Старое' }) })

    await useTerminalsStore.getState().rename('x', null)

    expect(apiMock.update).toHaveBeenCalledWith('x', { title: null })
    expect(selectTerminal(useTerminalsStore.getState(), 'x')?.title).toBeNull()
  })

  it('rename при ошибке возвращает null и пишет ошибку', async () => {
    apiMock.update.mockRejectedValue(new Error('boom'))

    const result = await useTerminalsStore.getState().rename('x', 'Имя')

    expect(result).toBeNull()
    expect(useTerminalsStore.getState().error).toBe('boom')
  })
})

describe('стор терминалов — страницы списка', () => {
  beforeEach(() => {
    useTerminalsStore.setState({
      terminalsById: {},
      order: [],
      queryIds: {},
      pageMeta: {},
      loading: false,
      error: null,
    })
    vi.clearAllMocks()
  })

  it('load сохраняет total и nextOffset выборки', async () => {
    apiMock.list.mockResolvedValue({
      terminals: [terminal({ id: 'a' })],
      total: 120,
      offset: 0,
      limit: 50,
      nextOffset: 50,
    })

    await useTerminalsStore.getState().load({ projectId: 'p1' })

    const meta = useTerminalsStore.getState().pageMeta['project:p1']
    expect(meta).toEqual({ total: 120, nextOffset: 50, loadingMore: false })
  })

  it('loadMore просит offset = nextOffset и дописывает записи в реестр и срез', async () => {
    apiMock.list.mockResolvedValueOnce({
      terminals: [terminal({ id: 'a' })],
      total: 2,
      offset: 0,
      limit: 50,
      nextOffset: 1,
    })
    await useTerminalsStore.getState().load({ projectId: 'p1' })

    apiMock.list.mockResolvedValueOnce({
      terminals: [terminal({ id: 'b', lastActivityAt: 1_700_000_009_000 })],
      total: 2,
      offset: 1,
      limit: 50,
      nextOffset: null,
    })
    await useTerminalsStore.getState().loadMore({ projectId: 'p1' })

    expect(apiMock.list).toHaveBeenLastCalledWith({ projectId: 'p1', offset: 1 })
    const state = useTerminalsStore.getState()
    expect(state.queryIds['project:p1']).toEqual(['a', 'b'])
    expect(Object.keys(state.terminalsById).sort()).toEqual(['a', 'b'])
    expect(state.pageMeta['project:p1']).toEqual({ total: 2, nextOffset: null, loadingMore: false })
  })

  it('loadMore без следующей страницы не шлёт запрос', async () => {
    apiMock.list.mockResolvedValueOnce({
      terminals: [terminal({ id: 'a' })],
      total: 1,
      offset: 0,
      limit: 50,
      nextOffset: null,
    })
    await useTerminalsStore.getState().load({ projectId: 'p1' })
    apiMock.list.mockClear()

    await useTerminalsStore.getState().loadMore({ projectId: 'p1' })

    expect(apiMock.list).not.toHaveBeenCalled()
  })

  it('поллинг (load) не вычищает догруженные страницы и просит то же окно', async () => {
    // Срез развёрнут до 60 записей (больше дефолтной страницы 50).
    const first = Array.from({ length: 50 }, (_, i) => terminal({ id: `a${i}` }))
    const second = Array.from({ length: 10 }, (_, i) => terminal({ id: `b${i}` }))
    apiMock.list.mockResolvedValueOnce({
      terminals: first,
      total: 120,
      offset: 0,
      limit: 50,
      nextOffset: 50,
    })
    await useTerminalsStore.getState().load({ projectId: 'p1' })
    apiMock.list.mockResolvedValueOnce({
      terminals: second,
      total: 120,
      offset: 50,
      limit: 50,
      nextOffset: 60,
    })
    await useTerminalsStore.getState().loadMore({ projectId: 'p1' })
    expect(useTerminalsStore.getState().queryIds['project:p1']).toHaveLength(60)

    // Поллинг: сервер отдаёт то же окно в 60 записей.
    apiMock.list.mockResolvedValueOnce({
      terminals: [...first, ...second],
      total: 120,
      offset: 0,
      limit: 60,
      nextOffset: 60,
    })
    await useTerminalsStore.getState().load({ projectId: 'p1' })

    expect(apiMock.list).toHaveBeenLastCalledWith({ projectId: 'p1', limit: 60 })
    const state = useTerminalsStore.getState()
    expect(state.queryIds['project:p1']).toHaveLength(60)
    expect(Object.keys(state.terminalsById)).toHaveLength(60)
    expect(state.pageMeta['project:p1']?.nextOffset).toBe(60)
  })
})
