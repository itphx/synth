/**
 * PROP-154 (U2b): вкладка «Процессы» — read-only для архивной сессии/архивного
 * проекта.
 *
 * Что закреплено:
 * - баннер `archive-readonly-banner`;
 * - stop/удаление/продолжить/запустить скрипт/стоп блокирующего/детейч и
 *   создание-остановка терминалов disabled; просмотр выводов/логов открыт;
 * - попытка действия не вызывает мутирующий API;
 * - активный контекст — поведение как раньше.
 */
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
vi.mock('@/lib/api/terminals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/terminals')>()
  return {
    ...actual,
    terminalsApi: { ...actual.terminalsApi, list: mocks.listTerminals },
  }
})
vi.mock('@/lib/processTabs', () => ({
  openProcessLogTab: mocks.openProcessLogTab,
  openBlockingLogTab: mocks.openBlockingLogTab,
}))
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
import { ProcessesTab } from './ProcessesTab'
import { useUIStore } from '@/stores/useUIStore'
import { useProcessesStore } from '@/stores/processesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useTerminalsStore } from '@/stores/terminalsStore'
import type { TerminalDto } from '@/lib/api/terminals'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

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

const query = (container: ParentNode, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function click(container: HTMLElement, testId: string): Promise<void> {
  const button = query(container, testId) as HTMLElement | null
  expect(button, `элемент ${testId} не найден`).toBeTruthy()
  await act(async () => {
    button!.click()
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.blocking = []
  mocks.listProcesses.mockResolvedValue([])
  mocks.listProcessesWithBlocking.mockImplementation(
    async (opts?: { kind?: string } | undefined) => {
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
  useSessionsStore.setState({
    sessions: [
      { id: 's1', name: 'Session one', project_id: 'p1' },
      { id: 's2', name: 'Session two', project_id: 'p1' },
    ] as never,
  })
  useProjectsStore.setState({
    projects: [{ id: 'p1', name: 'Project one' }] as never,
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
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

/** Сценарий с прогонами, блокирующими прогонами и терминалом. */
function setupRunsAndTerminal(): void {
  mocks.listProcesses.mockResolvedValue([
    makeRun('bgr_p1', {
      kind: 'process',
      status: 'running',
      command: 'npm test',
      metadata: { script: 'dev' },
    }),
    makeRun('bgr_s1', {
      kind: 'subagent',
      status: 'orphaned',
      childSessionId: 'child-1',
      description: 'subagent work',
    }),
    makeRun('bgr_done', {
      kind: 'process',
      status: 'completed',
      command: 'echo done',
      exitCode: 0,
      finishedAt: '2026-10-01T00:05:00.000Z',
    }),
  ])
  mocks.blocking = [
    { id: 'blk_p', kind: 'process', sessionId: 's1', title: 'npm run dev' },
    { id: 'blk_s', kind: 'subagent', sessionId: 's1', title: 'agent', childSessionId: 'child-2' },
  ]
  mocks.listTerminals.mockResolvedValue({
    terminals: [makeTerminal('t1')],
    total: 1,
    offset: 0,
    limit: 50,
    nextOffset: null,
  })
}

describe('ProcessesTab — архивный контекст (PROP-154)', () => {
  it('архивная сессия: баннер, мутирующие контролы disabled, просмотр доступен', async () => {
    setupRunsAndTerminal()
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'Session one', project_id: 'p1', archived_at: '2026-01-01T00:00:00Z' },
        { id: 's2', name: 'Session two', project_id: 'p1' },
      ] as never,
    })
    const container = await renderProcesses()

    const banner = query(container, 'archive-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.session'])

    // Терминалы: создание и остановка disabled, открытие доступно.
    expect((query(container, 'terminals-create-header') as HTMLButtonElement).disabled).toBe(true)
    expect((query(container, 'terminals-stop-t1') as HTMLButtonElement).disabled).toBe(true)
    expect((query(container, 'terminals-open-t1') as HTMLButtonElement).disabled).toBe(false)

    // Прогоны: stop/rerun/remove/resume disabled; output/open доступны.
    for (const id of [
      'processes-stop-bgr_p1',
      'processes-rerun-bgr_p1',
      'processes-remove-bgr_done',
      'processes-resume-bgr_s1',
      'processes-blocking-stop-blk_p',
      'processes-blocking-detach-blk_p',
      'processes-blocking-stop-blk_s',
      'processes-blocking-detach-blk_s',
    ]) {
      const el = query(container, id) as HTMLButtonElement | null
      expect(el, id).not.toBeNull()
      expect(el!.disabled, id).toBe(true)
    }
    expect((query(container, 'processes-output-bgr_p1') as HTMLButtonElement).disabled).toBe(false)
    expect((query(container, 'processes-open-bgr_s1') as HTMLButtonElement).disabled).toBe(false)
    expect((query(container, 'processes-blocking-open-blk_p') as HTMLButtonElement).disabled).toBe(false)

    // Клики по мутирующим контролам — никаких вызовов API.
    await click(container, 'processes-stop-bgr_p1')
    await click(container, 'processes-rerun-bgr_p1')
    await click(container, 'processes-remove-bgr_done')
    await click(container, 'processes-resume-bgr_s1')
    await click(container, 'processes-blocking-stop-blk_p')
    await click(container, 'processes-blocking-detach-blk_s')
    await click(container, 'terminals-create-header')
    await click(container, 'terminals-stop-t1')

    expect(mocks.stopProcess).not.toHaveBeenCalled()
    expect(mocks.stopBlockingRun).not.toHaveBeenCalled()
    expect(mocks.removeProcess).not.toHaveBeenCalled()
    expect(mocks.runSessionScript).not.toHaveBeenCalled()
    expect(mocks.resumeSubagent).not.toHaveBeenCalled()
    expect(mocks.moveSessionToBackground).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Просмотр выводов/логов по-прежнему работает.
    await click(container, 'processes-output-bgr_p1')
    expect(mocks.openProcessLogTab).toHaveBeenCalled()
    await click(container, 'processes-blocking-open-blk_p')
    expect(mocks.openBlockingLogTab).toHaveBeenCalled()
  })

  it('архивный проект (выделенный проект): баннер проекта, контролы disabled', async () => {
    setupRunsAndTerminal()
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_p1', { projectId: 'p1', kind: 'process', status: 'running', command: 'npm test' }),
    ])
    useProjectsStore.setState({
      projects: [
        { id: 'p1', name: 'Project one', archived_at: '2026-01-01T00:00:00Z' },
      ] as never,
    })
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })
    const container = await renderProcesses()

    const banner = query(container, 'archive-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.project'])

    expect((query(container, 'processes-stop-bgr_p1') as HTMLButtonElement).disabled).toBe(true)
    expect((query(container, 'terminals-create-header') as HTMLButtonElement).disabled).toBe(true)

    await click(container, 'processes-stop-bgr_p1')
    await click(container, 'terminals-create-header')
    expect(mocks.stopProcess).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('активный контекст: без баннера, остановка вызывает API', async () => {
    mocks.listProcesses.mockResolvedValue([
      makeRun('bgr_p1', { kind: 'process', status: 'running', command: 'npm test' }),
    ])
    const container = await renderProcesses()

    expect(query(container, 'archive-readonly-banner')).toBeNull()
    const stop = query(container, 'processes-stop-bgr_p1') as HTMLButtonElement
    expect(stop.disabled).toBe(false)

    await click(container, 'processes-stop-bgr_p1')
    expect(mocks.confirm).toHaveBeenCalled()
    expect(mocks.stopProcess).toHaveBeenCalledWith('bgr_p1')
  })
})
