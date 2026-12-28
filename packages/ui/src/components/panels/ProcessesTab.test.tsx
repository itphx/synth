import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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
  listProcesses: vi.fn(),
  listProcessesWithBlocking: vi.fn(),
  /** Снимок блокирующих, который вернёт `listProcessesWithBlocking` в тесте. */
  blocking: [] as Array<Record<string, unknown>>,
  getProcessLogs: vi.fn(),
  stopProcess: vi.fn(),
  stopBlockingRun: vi.fn(),
  removeProcess: vi.fn(),
  runSessionScript: vi.fn(),
  resumeSubagent: vi.fn(),
  recoveryRetry: vi.fn(),
  confirm: vi.fn(),
  notify: vi.fn(),
  listTerminals: vi.fn(),
  openProcessLogTab: vi.fn(),
  openBlockingLogTab: vi.fn(),
  moveSessionToBackground: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    listProcesses: mocks.listProcesses,
    listProcessesWithBlocking: mocks.listProcessesWithBlocking,
    getProcessLogs: mocks.getProcessLogs,
    stopProcess: mocks.stopProcess,
    stopBlockingRun: mocks.stopBlockingRun,
    removeProcess: mocks.removeProcess,
    runSessionScript: mocks.runSessionScript,
    resumeSubagent: mocks.resumeSubagent,
    recoveryRetry: mocks.recoveryRetry,
  },
}))
// Список терминалов проекта — серверный; в тесте перехватываем запрос.
vi.mock('@/lib/api/terminals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/terminals')>()
  return {
    ...actual,
    terminalsApi: { ...actual.terminalsApi, list: mocks.listTerminals },
  }
})
// Экран вывода — отдельная центральная вкладка; в тесте проверяем вызов.
vi.mock('@/lib/processTabs', () => ({
  openProcessLogTab: mocks.openProcessLogTab,
  openBlockingLogTab: mocks.openBlockingLogTab,
}))
// Перевод блокирующего прогона в фон — общий шов (сеть и тост внутри).
vi.mock('@/lib/backgroundDetach', () => ({
  moveSessionToBackground: mocks.moveSessionToBackground,
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: mocks.notify,
  useNotification: () => ({ notify: mocks.notify }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { Icon } from '@/components/icon/Icon'
import { ProcessesTab } from './ProcessesTab'
import { useUIStore } from '@/stores/useUIStore'
import { useProcessesStore } from '@/stores/processesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useTerminalsStore } from '@/stores/terminalsStore'
import type { TerminalDto } from '@/lib/api/terminals'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Фоновый прогон (процесс или саб-агент). */
function makeRun(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'process',
    status: 'running',
    sessionId: 's1',
    startedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  }
}

/** Снимок терминала проекта. */
function makeTerminal(id: string, overrides: Partial<TerminalDto> = {}): TerminalDto {
  return {
    id,
    projectId: 'p1',
    sessionId: 's1',
    ownerId: null,
    cwd: '/workspace/demo',
    shell: '/bin/bash',
    status: 'running',
    cols: 80,
    rows: 24,
    title: `Terminal ${id}`,
    can_write: true,
    attached_clients: 0,
    createdAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    exitCode: null,
    signal: null,
    target: null,
    ...overrides,
  }
}

/** Доводит отложенные промисы эффектов/обработчиков до завершения. */
async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderProcesses(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ProcessesTab />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await flush()
  return container
}

/** Клик по кнопке с указанным `data-testid`. */
async function click(container: HTMLElement, testId: string): Promise<void> {
  const button = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null
  expect(button, `элемент ${testId} не найден`).toBeTruthy()
  await act(async () => {
    button!.click()
  })
  await flush()
}

/** Клик по тумблеру «Весь проект». */
async function toggleWholeProject(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector(
    '[data-testid="processes-whole-project"] [role="switch"]',
  ) as HTMLElement | null
  expect(toggle, 'тумблер «Весь проект» не найден').toBeTruthy()
  await act(async () => {
    toggle!.click()
  })
  await flush()
}

/**
 * Внутренняя разметка иконки из реестра — для сверки, что в `summary`
 * стоит именно ожидаемая стрелка (класс сравнить нельзя: у стрелки он свой).
 */
async function iconMarkup(name: string): Promise<string> {
  const container = document.createElement('div')
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Icon name={name} />)
  })
  return container.querySelector('svg')!.innerHTML
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listProcesses.mockResolvedValue([])
  mocks.blocking = []
  mocks.listProcessesWithBlocking.mockImplementation(
    async (opts?: { kind?: string } | undefined) => {
      // Сервер фильтрует и прогоны, и блокирующие по `kind` (секции панели
      // грузятся отдельными выборками).
      const allRuns = await mocks.listProcesses(opts)
      const runs = opts?.kind
        ? allRuns.filter((run: Record<string, unknown>) => run.kind === opts.kind)
        : allRuns
      const blocking = opts?.kind
        ? mocks.blocking.filter((run) => run.kind === opts.kind)
        : mocks.blocking
      return { runs, blocking }
    },
  )
  mocks.listTerminals.mockResolvedValue({
    terminals: [],
    total: 0,
    offset: 0,
    limit: 50,
    nextOffset: null,
  })
  mocks.getProcessLogs.mockResolvedValue({
    content: 'вывод процесса\n',
    offset: 0,
    nextOffset: 15,
    totalBytes: 15,
    truncated: false,
  })
  mocks.stopProcess.mockResolvedValue({ status: 'stopping' })
  mocks.stopBlockingRun.mockResolvedValue({ stopped: true })
  mocks.removeProcess.mockResolvedValue(undefined)
  mocks.moveSessionToBackground.mockResolvedValue({ sessionId: 's1', detached: [] })
  mocks.resumeSubagent.mockResolvedValue({ status: 'started' })
  mocks.recoveryRetry.mockResolvedValue({ status: 'started' })
  mocks.runSessionScript.mockResolvedValue({
    run_id: 'bgr_2',
    process_id: 'proc_2',
    log_path: 'processes/bgr_2.log',
    status: 'running',
  })
  mocks.confirm.mockResolvedValue(true)

  useProcessesStore.setState({
    byId: {},
    order: [],
    blocking: [],
    blockingLoaded: false,
    blockingScope: null,
    blockingScopeKey: null,
    blockingKnownIds: [],
    logs: {},
    pendingIds: [],
    queryIds: {},
    pageMeta: {},
    listScope: null,
    listLoaded: false,
    error: null,
  })

  useTerminalsStore.setState({
    terminalsById: {},
    order: [],
    queryIds: {},
    loading: false,
    error: null,
  })

  // Сессия s1 в проекте p1, s2 — тоже в p1, s3 — в чужом проекте.
  useSessionsStore.setState({
    sessions: [
      { id: 's1', name: 'Session one', project_id: 'p1' },
      { id: 's2', name: 'Session two', project_id: 'p1' },
      { id: 's3', name: 'Session three', project_id: 'p9' },
    ] as never,
  })

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
    selectedProjectId: null,
  })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('ProcessesTab — реестр фоновой работы (PROP-096/097)', () => {
  it('рендерит карточки прогонов: вид, статус, команда', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { command: 'npm run build', cwd: '/work' }),
      makeRun('bgr_2', {
        kind: 'subagent',
        status: 'completed',
        childSessionId: 'child-1',
        description: 'Рефакторинг',
        exitCode: 0,
        finishedAt: '2026-10-01T00:05:00.000Z',
      }),
    ])

    const container = await renderProcesses()

    expect(mocks.listProcesses).toHaveBeenCalled()
    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_2"]')).not.toBeNull()

    // Вид прогона и статус.
    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')?.getAttribute('data-kind')).toBe(
      'process',
    )
    expect(container.querySelector('[data-testid="processes-item-bgr_2"]')?.getAttribute('data-kind')).toBe(
      'subagent',
    )
    expect(container.querySelector('[data-testid="processes-status-bgr_1"]')?.textContent).toContain('running')
    expect(container.querySelector('[data-testid="processes-status-bgr_2"]')?.textContent).toContain('completed')

    // Команда и каталог процесса.
    const text = container.textContent ?? ''
    expect(text).toContain('npm run build')
    expect(text).toContain('/work')
    expect(text).toContain('Рефакторинг')
  })

  it('в карточке прогона есть строка «Время работы»', async () => {
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1', { command: 'npm test' })])

    const container = await renderProcesses()

    expect(container.textContent).toContain('Uptime')
  })

  it('результат саб-агента — в сворачиваемом блоке, свёрнутом по умолчанию', async () => {
    const summary = 'Готово: переименовал модуль.\n\nВторой абзац результата.'
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_sub', {
        kind: 'subagent',
        status: 'completed',
        childSessionId: 'child-1',
        summary,
      }),
    ])

    const container = await renderProcesses()

    const block = container.querySelector('[data-testid="processes-summary-bgr_sub"]') as HTMLDetailsElement | null
    expect(block).not.toBeNull()
    // Нативный `details` — свёрнут, содержимое (с переносами) внутри.
    expect(block!.tagName).toBe('DETAILS')
    expect(block!.open).toBe(false)
    expect(block!.querySelector('summary')?.textContent).toBe('Result')
    const body = block!.querySelector('div') as HTMLElement
    expect(body.className).toContain('whitespace-pre-wrap')
    expect(body.className).toContain('max-h-64')
    expect(body.className).toContain('overflow-y-auto')
    expect(body.textContent).toBe(summary)

    // Стрелка: свёрнуто — вправо (`arrow-right-s`), раскрыто — вниз (+90°).
    const arrow = block!.querySelector('summary svg') as SVGElement
    expect(arrow.getAttribute('class')).toContain('rotate-90')
    expect(arrow.getAttribute('class')).not.toContain('rotate-180')
    expect(arrow.innerHTML).toBe(await iconMarkup('arrow-right-s'))
  })

  it('результат шелл-процесса — тоже сворачиваемый блок, свёрнутый по умолчанию', async () => {
    // Результат процесса — хвост лога: бывает многострочным.
    const summary = 'хвост лога\nвторая строка'
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_proc', { summary }),
    ])

    const container = await renderProcesses()

    const block = container.querySelector('[data-testid="processes-summary-bgr_proc"]') as HTMLDetailsElement | null
    expect(block).not.toBeNull()
    expect(block!.tagName).toBe('DETAILS')
    expect(block!.open).toBe(false)
    expect(block!.querySelector('summary')?.textContent).toBe('Result')
    const body = block!.querySelector('div') as HTMLElement
    expect(body.className).toContain('whitespace-pre-wrap')
    expect(body.className).toContain('max-h-64')
    expect(body.className).toContain('overflow-y-auto')
    expect(body.textContent).toBe(summary)

    // Та же стрелка, что у саб-агента — вправо (`arrow-right-s`).
    const arrow = block!.querySelector('summary svg') as SVGElement
    expect(arrow.getAttribute('class')).toContain('rotate-90')
    expect(arrow.innerHTML).toBe(await iconMarkup('arrow-right-s'))
  })

  it('три секции с заголовками и счётчиками', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { command: 'npm test' }),
      makeRun('bgr_2', { kind: 'subagent', childSessionId: 'child-1' }),
    ])
    mocks.listTerminals.mockResolvedValue({
      terminals: [makeTerminal('t1')],
      total: 1,
      offset: 0,
      limit: 50,
      nextOffset: null,
    })

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="terminals-section-title"]')?.textContent).toBe(
      'Terminals',
    )
    expect(container.querySelector('[data-testid="terminals-section-count"]')?.textContent).toBe(
      '1',
    )
    expect(container.querySelector('[data-testid="processes-section-process-title"]')?.textContent).toBe(
      'Background processes',
    )
    expect(
      container.querySelector('[data-testid="processes-section-process-count"]')?.textContent,
    ).toBe('1')
    expect(container.querySelector('[data-testid="processes-section-subagent-title"]')?.textContent).toBe(
      'Background subagents',
    )
    expect(
      container.querySelector('[data-testid="processes-section-subagent-count"]')?.textContent,
    ).toBe('1')

    // Решение владельца (2026-12-28): порядок секций — терминалы → блокирующие саб-агенты → фоновые саб-агенты → блокирующие процессы → фоновые процессы.
    const sectionIds = [...container.querySelectorAll('section[data-testid]')].map((el) => el.getAttribute('data-testid'))
    expect(sectionIds).toEqual(['terminals-section', 'processes-section-blocking-subagent', 'processes-section-subagent', 'processes-section-blocking-process', 'processes-section-process'])
  })

  it('пустые состояния секций — крупные блоки без кнопок', async () => {
    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-empty-process"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-empty-process"]')?.textContent).toContain(
      'No background processes',
    )
    expect(container.querySelector('[data-testid="processes-empty-subagent"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-empty-subagent"]')?.textContent).toContain(
      'No sub-agents',
    )
    expect(container.querySelector('[data-testid="terminals-empty"]')).not.toBeNull()
    // Кнопка создания терминала в пустом блоке не осталась — только «+» в шапке.
    expect(container.querySelector('[data-testid="terminals-create"]')).toBeNull()
    expect(container.querySelector('[data-testid="terminals-create-header"]')).not.toBeNull()
  })

  it('счётчиков «N прогонов» и «N выполняется» больше нет', async () => {
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1', { command: 'npm test' })])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-count"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-running-count"]')).toBeNull()
  })

  it('инлайн-лога в панели нет — вывод открывается отдельным экраном', async () => {
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1', { command: 'npm test' })])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-log"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-log-content"]')).toBeNull()
    expect(mocks.getProcessLogs).not.toHaveBeenCalled()
  })

  it('«Вывод» открывает экран вывода процесса', async () => {
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1', { command: 'npm test' })])

    const container = await renderProcesses()
    await click(container, 'processes-output-bgr_1')

    expect(mocks.openProcessLogTab).toHaveBeenCalledTimes(1)
    expect(mocks.openProcessLogTab.mock.calls[0]?.[0]).toMatchObject({ id: 'bgr_1' })
  })

  it('фильтр вида «Саб-агенты» оставляет только фоновых саб-агентов', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1'),
      makeRun('bgr_2', { kind: 'subagent', childSessionId: 'child-1' }),
    ])

    const container = await renderProcesses()
    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).not.toBeNull()

    await click(container, 'processes-filter-subagent')

    expect(container.querySelector('[data-testid="processes-item-bgr_2"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).toBeNull()
    // Остальные секции скрыты.
    expect(container.querySelector('[data-testid="processes-section-process"]')).toBeNull()
    expect(container.querySelector('[data-testid="terminals-section"]')).toBeNull()
  })

  it('«Остановить» вызывает stopProcess (после подтверждения)', async () => {
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1', { command: 'sleep 100' })])

    const container = await renderProcesses()
    await click(container, 'processes-stop-bgr_1')

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.stopProcess).toHaveBeenCalledWith('bgr_1')
  })

  it('отказ в подтверждении не вызывает stopProcess', async () => {
    mocks.confirm.mockResolvedValue(false)
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1')])

    const container = await renderProcesses()
    await click(container, 'processes-stop-bgr_1')

    expect(mocks.stopProcess).not.toHaveBeenCalled()
  })

  it('«Удалить» вызывает removeProcess и убирает запись', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { status: 'completed', finishedAt: '2026-10-01T00:05:00.000Z' }),
    ])

    const container = await renderProcesses()
    await click(container, 'processes-remove-bgr_1')

    expect(mocks.removeProcess).toHaveBeenCalledWith('bgr_1')
    expect(useProcessesStore.getState().byId['bgr_1']).toBeUndefined()
  })

  it('«Открыть сессию» открывает дочернюю сессию в центральной вкладке', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { kind: 'subagent', childSessionId: 'child-1' }),
    ])

    const container = await renderProcesses()
    await click(container, 'processes-open-bgr_1')

    const tabs = useUIStore.getState().centerTabs
    const opened = tabs.find((tab) => tab.data.sessionId === 'child-1')
    expect(opened).toBeDefined()
    expect(opened?.type).toBe('chat')
  })

  it('у саб-агента кнопки «Вывод» нет (лог есть только у процесса)', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { kind: 'subagent', childSessionId: 'child-1' }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-output-bgr_1"]')).toBeNull()
  })

  it('ошибка загрузки списка показывается в баннере', async () => {
    mocks.listProcesses.mockRejectedValue(new Error('доступ запрещён'))

    const container = await renderProcesses()

    const error = container.querySelector('[data-testid="processes-error"]')
    expect(error?.textContent).toContain('доступ запрещён')
    expect(error?.getAttribute('role')).toBe('alert')
  })

  it('«нет ответа» на первой загрузке — нейтральная плашка без технического текста', async () => {
    // Так браузер отклоняет fetch при дедлайне `fetchJSON` (AbortController
    // без reason): сообщение в UI попадать не должно.
    mocks.listProcesses.mockRejectedValue(
      Object.assign(new Error('signal is aborted without reason'), { name: 'AbortError' }),
    )

    const container = await renderProcesses()

    const banner = container.querySelector('[data-testid="processes-error"]')
    expect(banner?.textContent).toBe(enDict['processes.loadTimeout'])
    expect(banner?.getAttribute('role')).toBe('status')
    expect(container.textContent).not.toContain('aborted')
  })

  it('компактные кнопки: фильтры и действия строк без min-h-10/min-w-10 (десктоп)', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { command: 'npm test' }),
      makeRun('bgr_2', { status: 'completed', finishedAt: '2026-10-01T00:05:00.000Z' }),
    ])

    const container = await renderProcesses()

    // Фильтры — как сегментные кнопки в других вкладках: без принудительных 40px.
    const filter = container.querySelector('[data-testid="processes-filter-all"]') as HTMLElement
    expect(filter).not.toBeNull()
    expect(filter.className).not.toContain('min-h-10')
    expect(filter.className).not.toContain('min-w-10')

    // Кнопки-действия строк — высота контрола панели (токен 30px / 40px на touch).
    for (const testId of ['processes-stop-bgr_1', 'processes-output-bgr_1', 'processes-remove-bgr_2']) {
      const button = container.querySelector(`[data-testid="${testId}"]`) as HTMLElement
      expect(button, `элемент ${testId} не найден`).toBeTruthy()
      expect(button.className).not.toContain('min-h-10')
      expect(button.className).not.toContain('min-w-10')
      expect(button.className).toContain('size-[var(--panel-control-height)]')
      expect(button.className).not.toContain('pointer-coarse:size-10')
    }
  })
})

describe('ProcessesTab — продолжение потерянного прогона саб-агента (ADR-149)', () => {
  it('у потерянного саб-агента есть «Продолжить»: клик возобновляет дочернюю сессию', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { kind: 'subagent', status: 'orphaned', childSessionId: 'child-1' }),
    ])

    const container = await renderProcesses()

    const button = container.querySelector('[data-testid="processes-resume-bgr_1"]')
    expect(button).not.toBeNull()

    await click(container, 'processes-resume-bgr_1')

    // Адресат — дочерняя сессия прогона, а не запись реестра.
    expect(mocks.resumeSubagent).toHaveBeenCalledWith('child-1')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Subagent run resumed', type: 'success' }),
    )
  })

  it('у шелл-процесса кнопки «Продолжить» нет, даже при status=orphaned', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', {
        kind: 'process',
        status: 'orphaned',
        childSessionId: 'child-1',
        command: 'npm test',
      }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-resume-bgr_1"]')).toBeNull()
  })

  it('у завершённого саб-агента (не orphaned) кнопки «Продолжить» нет', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', {
        kind: 'subagent',
        status: 'completed',
        childSessionId: 'child-1',
        finishedAt: '2026-10-01T00:05:00.000Z',
      }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-resume-bgr_1"]')).toBeNull()
  })

  it('ошибка продолжения показывается тостом ошибки', async () => {
    mocks.resumeSubagent.mockRejectedValue(new Error('нельзя продолжить'))
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { kind: 'subagent', status: 'orphaned', childSessionId: 'child-1' }),
    ])

    const container = await renderProcesses()
    await click(container, 'processes-resume-bgr_1')

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('нельзя продолжить'),
        type: 'error',
      }),
    )
  })
})

/**
 * ADR-149 (остаток п.1): ручной повтор восстановления дочерней сессии прогона.
 *
 * Источник флага — уже загруженный список сессий (`status.recovery_exhausted`),
 * отдельных запросов на карточку нет. Нет записи сессии в сторе — нет кнопки
 * (fail-closed).
 */
describe('ProcessesTab — повтор восстановления прогона (ADR-149)', () => {
  it('без исчерпанного бюджета кнопки нет (регресс)', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { kind: 'subagent', status: 'orphaned', childSessionId: 'child-1' }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-recovery-retry-bgr_1"]')).toBeNull()
    expect(mocks.recoveryRetry).not.toHaveBeenCalled()
  })

  it('исчерпанный бюджет → кнопка есть, клик зовёт recoveryRetry дочерней сессии', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { kind: 'subagent', status: 'orphaned', childSessionId: 'child-1' }),
    ])
    useSessionsStore.setState({
      sessions: [
        {
          id: 'child-1',
          name: 'Child',
          project_id: 'p1',
          status: { blocked: null, recovery_exhausted: true },
        },
      ] as never,
    })

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-recovery-retry-bgr_1"]')).not.toBeNull()

    await click(container, 'processes-recovery-retry-bgr_1')

    // Адресат — дочерняя сессия прогона.
    expect(mocks.recoveryRetry).toHaveBeenCalledWith('child-1')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Recovery started', type: 'success' }),
    )
  })
})

describe('ProcessesTab — скоуп показа (сессия / проект)', () => {
  it('список грузится с серверным фильтром сессии (выборки по видам)', async () => {
    await renderProcesses()

    expect(mocks.listProcesses).toHaveBeenCalledWith({ sessionId: 's1', kind: 'process' })
    expect(mocks.listProcesses).toHaveBeenCalledWith({ sessionId: 's1', kind: 'subagent' })
  })

  it('после «Весь проект» список перечитывается с фильтром проекта', async () => {
    const container = await renderProcesses()
    expect(mocks.listProcesses).toHaveBeenCalledWith({ sessionId: 's1', kind: 'process' })

    await toggleWholeProject(container)

    expect(mocks.listProcesses).toHaveBeenCalledWith({ projectId: 'p1', kind: 'process' })
    expect(mocks.listProcesses).toHaveBeenCalledWith({ projectId: 'p1', kind: 'subagent' })
  })

  it('в режиме выделенного проекта список грузится с фильтром проекта', async () => {
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })

    await renderProcesses()

    // Набор id сессий скоупа — клиентский (на провод не уходит).
    expect(mocks.listProcesses).toHaveBeenCalledWith({ projectId: 'p1', kind: 'process' })
    expect(mocks.listProcesses).toHaveBeenCalledWith({ projectId: 'p1', kind: 'subagent' })
  })

  it('карточка прогона дочерней сессии без projectId исчезает, когда сервер её не отдаёт', async () => {
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'Session one', project_id: 'p1' },
        { id: 'child-1', name: 'Child', project_id: 'p1' },
      ] as never,
    })
    // Запись пришла live-событием из канала дочерней сессии — без `projectId`;
    // процесс уже завершился, и сервер в проектной выборке её не отдаёт.
    useProcessesStore.getState().upsert(makeRun('bgr_child', { sessionId: 'child-1' }) as never)
    mocks.listProcesses.mockResolvedValue([])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-item-bgr_child"]')).toBeNull()
    expect(useProcessesStore.getState().byId['bgr_child']).toBeUndefined()
  })

  it('запись другой сессии того же проекта, которую сервер отдал, остаётся', async () => {
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_s2', { sessionId: 's2', projectId: 'p1' }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-item-bgr_s2"]')).not.toBeNull()
  })

  it('по умолчанию видны только записи текущей сессии', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { sessionId: 's1' }),
      makeRun('bgr_2', { sessionId: 's2' }),
      makeRun('bgr_3', { sessionId: 's3' }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_2"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_3"]')).toBeNull()
  })

  it('тумблер «Весь проект» показывает записи других сессий проекта', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { sessionId: 's1' }),
      makeRun('bgr_2', { sessionId: 's2' }),
      makeRun('bgr_3', { sessionId: 's3' }),
    ])

    const container = await renderProcesses()
    expect(container.querySelector('[data-testid="processes-whole-project"]')).not.toBeNull()

    await toggleWholeProject(container)

    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_2"]')).not.toBeNull()
    // Чужой проект — не показываем.
    expect(container.querySelector('[data-testid="processes-item-bgr_3"]')).toBeNull()
  })

  it('прогон с собственным projectId попадает в скоуп проекта', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { sessionId: 's1' }),
      makeRun('bgr_4', { sessionId: 's5', projectId: 'p1' }),
    ])

    const container = await renderProcesses()
    await toggleWholeProject(container)

    expect(container.querySelector('[data-testid="processes-item-bgr_4"]')).not.toBeNull()
  })

  it('в режиме выделенного проекта тумблера нет, скоуп всегда проектный', async () => {
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', { sessionId: 's1' }),
      makeRun('bgr_2', { sessionId: 's2' }),
      makeRun('bgr_3', { sessionId: 's3' }),
    ])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-whole-project"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_2"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-item-bgr_3"]')).toBeNull()
  })

  it('без сессии и проекта — пустое состояние «Выберите сессию или проект»', async () => {
    useUIStore.setState({ activeCenterTabId: null, centerTabs: [], selectedProjectId: null })

    const container = await renderProcesses()

    const empty = container.querySelector('[data-testid="processes-no-context"]')
    expect(empty).not.toBeNull()
    expect(empty?.textContent).toContain('Select a session or a project')
    expect(container.querySelector('[data-testid="processes-section-process"]')).toBeNull()
  })
})

describe('ProcessesTab — скриптовые прогоны (ADR-126 §5)', () => {
  it('скриптовый прогон помечен бейджем «скрипт: <имя>»', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', {
        command: './scripts/dev.sh',
        metadata: { script: 'dev' },
      }),
    ])

    const container = await renderProcesses()

    const badge = container.querySelector('[data-testid="processes-script-bgr_1"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toContain('script: dev')
  })

  it('у обычного процесса бейджа и кнопки «Запустить снова» нет', async () => {
    mocks.listProcesses.mockResolvedValue([makeRun('bgr_1', { command: 'npm test' })])

    const container = await renderProcesses()

    expect(container.querySelector('[data-testid="processes-script-bgr_1"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-rerun-bgr_1"]')).toBeNull()
  })

  it('«Запустить снова» вызывает runSessionScript без аргументов и сообщает об успехе', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', {
        command: './scripts/dev.sh',
        metadata: { script: 'dev' },
      }),
    ])

    const container = await renderProcesses()
    await click(container, 'processes-rerun-bgr_1')

    expect(mocks.runSessionScript).toHaveBeenCalledWith('s1', 'dev')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Script started', type: 'success' }),
    )
  })

  it('ошибка повторного запуска показывается тостом', async () => {
    mocks.runSessionScript.mockRejectedValue(new Error('скрипт запрещён'))
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_1', {
        command: './scripts/dev.sh',
        metadata: { script: 'dev' },
      }),
    ])

    const container = await renderProcesses()
    await click(container, 'processes-rerun-bgr_1')

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('скрипт запрещён'), type: 'error' }),
    )
  })
})

describe('ProcessesTab — терминалы при активной вкладке терминала (PROP-132)', () => {
  /** Активная вкладка — терминал сессии s1 проекта p1. */
  function activateTerminalTab(): void {
    useUIStore.setState({
      activeCenterTabId: 'tab-term',
      centerTabs: [
        {
          id: 'tab-term',
          type: 'terminal',
          title: 'Terminal',
          data: { terminalId: 't1', projectId: 'p1', sessionId: 's1' },
        },
      ],
    })
  }

  it('терминалы проекта видны (живые и завершённые)', async () => {
    activateTerminalTab()
    mocks.listTerminals.mockResolvedValue({
      terminals: [
        makeTerminal('t1'),
        makeTerminal('t2', { status: 'exited', sessionId: 's2', restored: true }),
      ],
      total: 2,
      offset: 0,
      limit: 50,
      nextOffset: null,
    })

    const container = await renderProcesses()

    // Проект взят из данных вкладки терминала (useActiveProject).
    expect(mocks.listTerminals).toHaveBeenCalledWith({ projectId: 'p1', includeExited: true })
    expect(container.querySelector('[data-testid="terminals-item-t1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="terminals-no-project"]')).toBeNull()

    // Скоуп сессии: терминал чужой сессии скрыт.
    expect(container.querySelector('[data-testid="terminals-item-t2"]')).toBeNull()

    // «Весь проект» — терминалы всех сессий проекта.
    await toggleWholeProject(container)
    expect(container.querySelector('[data-testid="terminals-item-t2"]')).not.toBeNull()
  })

  it('скоуп сессии оставляет терминалы только этой сессии', async () => {
    activateTerminalTab()
    mocks.listTerminals.mockResolvedValue({
      terminals: [makeTerminal('t1', { sessionId: 's1' }), makeTerminal('t2', { sessionId: 's2' })],
      total: 2,
      offset: 0,
      limit: 50,
      nextOffset: null,
    })

    const container = await renderProcesses()
    expect(container.querySelector('[data-testid="terminals-item-t1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="terminals-item-t2"]')).toBeNull()

    await toggleWholeProject(container)

    expect(container.querySelector('[data-testid="terminals-item-t1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="terminals-item-t2"]')).not.toBeNull()
  })

  // ADR-111 §detach: блокирующие прогоны (идут внутри хода).
  it('две блокирующие секции: заголовки, счётчики и карточки', async () => {
    mocks.blocking = [
      { id: 'blk_p1', kind: 'process', sessionId: 's1', title: 'npm test' },
      { id: 'blk_s1', kind: 'subagent', sessionId: 's1', title: 'аудит', childSessionId: 'child-1' },
    ]

    const container = await renderProcesses()

    expect(
      container.querySelector('[data-testid="processes-section-blocking-subagent-title"]')?.textContent,
    ).toBe('Blocking subagents')
    expect(
      container.querySelector('[data-testid="processes-section-blocking-process-title"]')?.textContent,
    ).toBe('Blocking processes')
    expect(
      container.querySelector('[data-testid="processes-section-blocking-subagent-count"]')?.textContent,
    ).toBe('1')
    expect(
      container.querySelector('[data-testid="processes-section-blocking-process-count"]')?.textContent,
    ).toBe('1')
    expect(container.querySelector('[data-testid="processes-blocking-item-blk_p1"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-blocking-item-blk_s1"]')).not.toBeNull()
  })

  it('пустые состояния блокирующих секций', async () => {
    const container = await renderProcesses()

    expect(
      container.querySelector('[data-testid="processes-empty-blocking-subagent"]')?.textContent,
    ).toContain('No blocking subagents')
    expect(
      container.querySelector('[data-testid="processes-empty-blocking-process"]')?.textContent,
    ).toContain('No blocking processes')
  })

  it('блокирующие: «Остановить» вызывает stopBlockingRun', async () => {
    mocks.blocking = [{ id: 'blk_p1', kind: 'process', sessionId: 's1', title: 'npm test' }]

    const container = await renderProcesses()
    await click(container, 'processes-blocking-stop-blk_p1')

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.stopBlockingRun).toHaveBeenCalledWith('blk_p1')
  })

  it('блокирующие: «В фон» переводит прогон с его видом', async () => {
    mocks.blocking = [{ id: 'blk_s1', kind: 'subagent', sessionId: 's1', title: 'аудит' }]

    const container = await renderProcesses()
    await click(container, 'processes-blocking-detach-blk_s1')

    expect(mocks.moveSessionToBackground).toHaveBeenCalledWith('s1', { type: 'subagent' })
  })

  it('блокирующие: «Открыть» — live-лог процесса и дочерняя сессия саб-агента', async () => {
    mocks.blocking = [
      { id: 'blk_p1', kind: 'process', sessionId: 's1', title: 'npm test' },
      { id: 'blk_s1', kind: 'subagent', sessionId: 's1', title: 'аудит', childSessionId: 'child-1' },
    ]

    const container = await renderProcesses()
    await click(container, 'processes-blocking-open-blk_p1')
    await click(container, 'processes-blocking-open-blk_s1')

    expect(mocks.openBlockingLogTab).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'blk_p1', kind: 'process' }),
    )
    const tabs = useUIStore.getState().centerTabs
    expect(tabs.some((tab) => tab.data?.sessionId === 'child-1')).toBe(true)
  })

  it('фильтр вида показывает только соответствующую блокирующую секцию', async () => {
    mocks.blocking = [
      { id: 'blk_p1', kind: 'process', sessionId: 's1', title: 'npm test' },
      { id: 'blk_s1', kind: 'subagent', sessionId: 's1', title: 'аудит' },
    ]

    const container = await renderProcesses()
    await click(container, 'processes-filter-process')

    expect(container.querySelector('[data-testid="processes-section-blocking-process"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-section-blocking-subagent"]')).toBeNull()

    await click(container, 'processes-filter-terminal')
    expect(container.querySelector('[data-testid="processes-section-blocking-process"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-section-blocking-subagent"]')).toBeNull()
  })
})

describe('ProcessesTab — пагинация секций (кит правой панели)', () => {
  /** Свежие первыми: `kind_0` — самый свежий (порядок стора стабилен). */
  function makeRuns(count: number, kind: 'process' | 'subagent' = 'process') {
    return Array.from({ length: count }, (_, i) =>
      makeRun(`${kind}_${i}`, {
        kind,
        ...(kind === 'process' ? { command: `cmd ${i}` } : { childSessionId: `child-${i}` }),
        startedAt: new Date(Date.UTC(2026, 9, 1) + (1000 - i) * 60_000).toISOString(),
      }),
    )
  }

  /**
   * Серверная пагинация по `offset`/`limit`: страница `pageSize` (дефолт — 50,
   * как дефолт сервера), `total` выборки и `nextOffset` следующей страницы.
   */
  function installPagedMock(allRuns: Array<Record<string, unknown>>, pageSize = 50): void {
    mocks.listProcessesWithBlocking.mockImplementation(
      async (opts?: { kind?: string; offset?: number; limit?: number } | undefined) => {
        const inKind = opts?.kind
          ? allRuns.filter((run) => run.kind === opts.kind)
          : allRuns
        const offset = opts?.offset ?? 0
        const limit = opts?.limit ?? pageSize
        const page = inKind.slice(offset, offset + limit)
        const next = offset + page.length < inKind.length ? offset + page.length : null
        const blocking = opts?.kind
          ? mocks.blocking.filter((run) => run.kind === opts.kind)
          : mocks.blocking
        return { runs: page, blocking, total: inKind.length, nextOffset: next }
      },
    )
  }

  const items = (container: HTMLElement, kind: 'process' | 'subagent'): Element[] =>
    Array.from(
      container.querySelectorAll(`[data-testid="processes-list-${kind}"] > li`),
    )

  it('порция 20: «ещё N» показывает остаток, «Свернуть» возвращает порцию', async () => {
    installPagedMock(makeRuns(25, 'process'))
    const container = await renderProcesses()

    // Все 25 загружены одной страницей (дефолт 50), но показывается порция 20.
    expect(items(container, 'process')).toHaveLength(20)
    expect(
      container.querySelector('[data-testid="processes-section-process-count"]')?.textContent,
    ).toBe('25')
    expect(
      container.querySelector('[data-testid="processes-process-more"]')?.textContent,
    ).toBe('5 more')

    await click(container, 'processes-process-more')
    expect(items(container, 'process')).toHaveLength(25)
    expect(container.querySelector('[data-testid="processes-process-more"]')).toBeNull()
    expect(container.querySelector('[data-testid="processes-process-collapse"]')).not.toBeNull()

    await click(container, 'processes-process-collapse')
    expect(items(container, 'process')).toHaveLength(20)
  })

  it('«ещё» догружает следующую страницу с offset и не дублирует записи', async () => {
    installPagedMock(makeRuns(70, 'process'))
    const container = await renderProcesses()

    // Первая страница сервера — 50 записей; первая порция кита — 20.
    expect(
      container.querySelector('[data-testid="processes-section-process-count"]')?.textContent,
    ).toBe('70')
    expect(items(container, 'process')).toHaveLength(20)

    // Вторая порция (40) укладывается в загруженную страницу — сети нет.
    await click(container, 'processes-process-more')
    expect(items(container, 'process')).toHaveLength(40)
    expect(
      mocks.listProcessesWithBlocking.mock.calls.some(
        ([opts]) => opts?.kind === 'process' && opts?.offset !== undefined,
      ),
    ).toBe(false)

    // Третья порция (60) выходит за 50 загруженных — догружается страница.
    await click(container, 'processes-process-more')
    expect(
      mocks.listProcessesWithBlocking.mock.calls.some(
        ([opts]) => opts?.kind === 'process' && opts?.offset === 50,
      ),
    ).toBe(true)
    expect(items(container, 'process')).toHaveLength(60)
    const ids = items(container, 'process').map((el) => el.getAttribute('data-testid'))
    expect(new Set(ids).size).toBe(60)
    // Счётчик секции — серверный total, а не число загруженного.
    expect(
      container.querySelector('[data-testid="processes-section-process-count"]')?.textContent,
    ).toBe('70')
  })

  it('«все TOTAL» догружает все страницы и раскрывает список', async () => {
    installPagedMock(makeRuns(130, 'process'))
    const container = await renderProcesses()

    expect(
      container.querySelector('[data-testid="processes-section-process-count"]')?.textContent,
    ).toBe('130')
    expect(items(container, 'process')).toHaveLength(20)

    await click(container, 'processes-process-all')

    const offsets = mocks.listProcessesWithBlocking.mock.calls
      .filter(([opts]) => opts?.kind === 'process' && opts?.offset !== undefined)
      .map(([opts]) => opts.offset)
    expect(offsets).toEqual([50, 100])
    expect(items(container, 'process')).toHaveLength(130)
    expect(container.querySelector('[data-testid="processes-process-collapse"]')).not.toBeNull()
  })

  it('поллинг не сбрасывает догруженное (окно и показанная порция сохраняются)', async () => {
    installPagedMock(makeRuns(130, 'process'))
    const container = await renderProcesses()
    await click(container, 'processes-process-all')
    expect(items(container, 'process')).toHaveLength(130)

    // Поллинг панели — тот же `load({ sessionId, kind: 'process' })`.
    await act(async () => {
      await useProcessesStore.getState().load({ sessionId: 's1', kind: 'process' })
    })
    await flush()

    const lastProcessCall = [...mocks.listProcessesWithBlocking.mock.calls]
      .reverse()
      .find(([opts]) => opts?.kind === 'process')
    expect(lastProcessCall?.[0]).toMatchObject({ sessionId: 's1', kind: 'process', limit: 130 })
    expect(items(container, 'process')).toHaveLength(130)
    expect(container.querySelector('[data-testid="processes-process-collapse"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="processes-process-more"]')).toBeNull()
  })

  it('секции «Процессы» и «Саб-агенты» пагинируются независимо', async () => {
    installPagedMock([...makeRuns(25, 'process'), ...makeRuns(25, 'subagent')])
    const container = await renderProcesses()

    expect(items(container, 'process')).toHaveLength(20)
    expect(items(container, 'subagent')).toHaveLength(20)
    expect(container.querySelector('[data-testid="processes-process-more"]')?.textContent).toBe(
      '5 more',
    )
    expect(container.querySelector('[data-testid="processes-subagent-more"]')?.textContent).toBe(
      '5 more',
    )

    await click(container, 'processes-subagent-more')
    expect(items(container, 'subagent')).toHaveLength(25)
    expect(items(container, 'process')).toHaveLength(20)
  })

  it('блокирующие секции: порция 20 и футеры кита без серверных страниц', async () => {
    mocks.blocking = Array.from({ length: 25 }, (_, i) => ({
      id: `blk_p${i}`,
      kind: 'process',
      sessionId: 's1',
      title: `blk ${i}`,
    }))

    const container = await renderProcesses()

    expect(
      container.querySelector('[data-testid="processes-section-blocking-process-count"]')
        ?.textContent,
    ).toBe('25')
    const blockingItems = () =>
      container.querySelectorAll('[data-testid^="processes-blocking-item-"]')
    expect(blockingItems()).toHaveLength(20)
    expect(
      container.querySelector('[data-testid="processes-blocking-process-more"]')?.textContent,
    ).toBe('5 more')

    await click(container, 'processes-blocking-process-more')
    expect(blockingItems()).toHaveLength(25)
    expect(
      container.querySelector('[data-testid="processes-blocking-process-collapse"]'),
    ).not.toBeNull()
  })
})
