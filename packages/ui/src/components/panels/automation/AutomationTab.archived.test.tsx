/**
 * PROP-154 (U2b): вкладка «Автоматизация» — read-only для архивной
 * сессии/архивного проекта.
 *
 * Что закреплено:
 * - баннер `archive-readonly-banner` с текстом про сессию/проект;
 * - добавление/изменение/запуск/удаление/пауза-stop — disabled, редакторы не
 *   открываются;
 * - попытка действия не вызывает мутирующий API;
 * - активный контекст — поведение как раньше (без баннера, запуск работает).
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
  getSchedules: vi.fn(),
  createSchedule: vi.fn(),
  updateSchedule: vi.fn(),
  deleteSchedule: vi.fn(),
  runSchedule: vi.fn(),
  getScheduleJobs: vi.fn(),
  listTimers: vi.fn(),
  createTimer: vi.fn(),
  patchTimer: vi.fn(),
  stopTimer: vi.fn(),
  pauseTimer: vi.fn(),
  resumeTimer: vi.fn(),
  removeTimer: vi.fn(),
  getTimerFirings: vi.fn(),
  getSessions: vi.fn(),
  getProjects: vi.fn(),
  getProjectsPage: vi.fn(),
  getAgents: vi.fn(),
  listProjectPipelinesPage: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AutomationTab } from './AutomationTab'
import { PanelTabActiveProvider } from '../panelTabActive'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useTimersStore } from '@/stores/timersStore'
import { useUIStore } from '@/stores/useUIStore'
import type { Schedule, Timer } from '@itphx/synth-shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

vi.setConfig({ testTimeout: 15_000 })

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

const SESSION = { id: 's1', name: 'Session One', settings: {}, project_id: 'p1' }
const PROJECT = { id: 'p1', name: 'Project One' }
const AGENT = { id: 'assistant', display_name: 'Assistant', enabled: true }

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sch_1',
    name: 'Nightly build',
    enabled: true,
    projectId: 'p1',
    cron: '0 3 * * *',
    target: { mode: 'bound', sessionId: 's1' },
    prompt: 'run build',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    nextRunAt: '2026-10-09T03:00:00.000Z',
    lastRunAt: '2026-10-08T03:00:00.000Z',
    lastStatus: 'ok',
    ...overrides,
  }
}

function timer(overrides: Partial<Timer> = {}): Timer {
  return {
    id: 'tmr_1',
    kind: 'timer',
    name: 'Coffee',
    comment: 'выпить кофе',
    projectId: 'p1',
    sessionId: 's1',
    ownerId: 'local',
    repeat: { mode: 'once' },
    status: 'active',
    firesAt: '2026-10-09T03:15:00.000Z',
    createdAt: '2026-10-09T03:00:00.000Z',
    updatedAt: '2026-10-09T03:00:00.000Z',
    ...overrides,
  }
}

function timersPage(timers: Timer[]) {
  return { timers, total: timers.length, offset: 0, limit: 50, next_offset: null }
}

function firingsPage(firings: unknown[] = []) {
  return { firings, total: firings.length, offset: 0, limit: 20, next_offset: null }
}

async function renderTab(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <PanelTabActiveProvider active>
            <AutomationTab />
          </PanelTabActiveProvider>
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

const query = (root: ParentNode, testId: string): HTMLElement | null =>
  root.querySelector(`[data-testid="${testId}"]`)

const click = async (el: Element | null | undefined): Promise<void> => {
  expect(el, 'элемент для клика не найден').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSchedules.mockResolvedValue({ schedules: [schedule()] })
  mocks.createSchedule.mockResolvedValue(schedule())
  mocks.updateSchedule.mockResolvedValue(schedule())
  mocks.deleteSchedule.mockResolvedValue(undefined)
  mocks.runSchedule.mockResolvedValue(schedule())
  mocks.getScheduleJobs.mockResolvedValue({ jobs: [] })
  mocks.listTimers.mockImplementation(async (options?: { kind?: string }) =>
    timersPage(options?.kind === 'alarm' ? [] : [timer()]),
  )
  mocks.createTimer.mockResolvedValue(timer())
  mocks.patchTimer.mockResolvedValue(timer())
  mocks.pauseTimer.mockResolvedValue(timer({ status: 'paused' }))
  mocks.stopTimer.mockResolvedValue(timer({ status: 'cancelled' }))
  mocks.resumeTimer.mockResolvedValue(timer({ status: 'active' }))
  mocks.removeTimer.mockResolvedValue(undefined)
  mocks.getTimerFirings.mockResolvedValue(firingsPage())
  mocks.getSessions.mockResolvedValue([SESSION])
  mocks.getProjects.mockResolvedValue([PROJECT])
  mocks.getProjectsPage.mockResolvedValue({
    projects: [PROJECT],
    total: 1,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.getAgents.mockResolvedValue({ agents: [AGENT], default_agent: 'assistant' })
  mocks.listProjectPipelinesPage.mockResolvedValue({
    pipelines: [],
    total: 0,
    offset: 0,
    limit: 100,
    next_offset: null,
  })
  mocks.confirm.mockResolvedValue(true)

  useSessionsStore.setState({ sessions: [SESSION] as never })
  useProjectsStore.setState({ projects: [PROJECT] as never })
  useAgentsStore.setState({ agents: [AGENT] as never })
  useUIStore.setState({
    scheduleDraft: null,
    selectedProjectId: null,
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useTimersStore.setState({ byId: {}, order: [], pendingIds: [], loading: false, error: null })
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

describe('AutomationTab — архивный контекст (PROP-154)', () => {
  it('архивная сессия: баннер, мутирующие контролы disabled, API не вызываются', async () => {
    useSessionsStore.setState({
      sessions: [{ ...SESSION, archived_at: '2026-01-01T00:00:00Z' }] as never,
    })
    const container = await renderTab()

    const banner = query(container, 'archive-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.session'])

    // Добавление — disabled.
    for (const id of ['automation-add-schedule', 'automation-add-timer', 'automation-add-alarm']) {
      const add = query(container, id) as HTMLButtonElement | null
      expect(add, id).not.toBeNull()
      expect(add!.disabled, id).toBe(true)
    }

    // Действия карточки расписания: мутации disabled, история доступна.
    for (const key of ['toggle', 'run', 'edit', 'delete']) {
      const btn = query(container, `automation-item-sch_1-${key}`) as HTMLButtonElement | null
      expect(btn, key).not.toBeNull()
      expect(btn!.disabled, key).toBe(true)
    }
    expect(
      (query(container, 'automation-item-sch_1-history') as HTMLButtonElement).disabled,
    ).toBe(false)

    // Действия карточки таймера.
    for (const key of ['stop', 'edit', 'delete']) {
      const btn = query(container, `automation-item-tmr_1-${key}`) as HTMLButtonElement | null
      expect(btn, key).not.toBeNull()
      expect(btn!.disabled, key).toBe(true)
    }
    expect(
      (query(container, 'automation-item-tmr_1-history') as HTMLButtonElement).disabled,
    ).toBe(false)

    // Клики по disabled-контролам не запускают мутаций и не открывают редакторы.
    await click(query(container, 'automation-add-schedule'))
    await click(query(container, 'automation-item-sch_1-run'))
    await click(query(container, 'automation-item-sch_1-delete'))
    await click(query(container, 'automation-item-tmr_1-stop'))
    await click(query(container, 'automation-item-tmr_1-edit'))

    expect(mocks.updateSchedule).not.toHaveBeenCalled()
    expect(mocks.runSchedule).not.toHaveBeenCalled()
    expect(mocks.deleteSchedule).not.toHaveBeenCalled()
    expect(mocks.stopTimer).not.toHaveBeenCalled()
    expect(mocks.removeTimer).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-testid="schedule-editor-dialog"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="timer-editor-dialog"]')).toBeNull()
  })

  it('архивный проект (выделенный проект): баннер проекта, контролы disabled', async () => {
    const archivedProject = { ...PROJECT, archived_at: '2026-01-01T00:00:00Z' }
    mocks.getProjects.mockResolvedValue([archivedProject])
    mocks.getProjectsPage.mockResolvedValue({
      projects: [archivedProject],
      total: 1,
      offset: 0,
      limit: 100,
      next_offset: null,
    })
    mocks.getSchedules.mockResolvedValue({
      schedules: [schedule({ target: { mode: 'bound', sessionId: 's1' } })],
    })
    useProjectsStore.setState({ projects: [archivedProject] as never })
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })
    mocks.listTimers.mockImplementation(async (options?: { kind?: string }) =>
      timersPage(options?.kind === 'alarm' ? [] : [timer()]),
    )

    const container = await renderTab()

    const banner = query(container, 'archive-readonly-banner')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.project'])

    expect((query(container, 'automation-add-schedule') as HTMLButtonElement).disabled).toBe(true)
    expect((query(container, 'automation-item-sch_1-run') as HTMLButtonElement).disabled).toBe(true)

    await click(query(container, 'automation-item-sch_1-run'))
    expect(mocks.runSchedule).not.toHaveBeenCalled()
  })

  it('активный контекст: без баннера, действия доступны и запускают API', async () => {
    const container = await renderTab()

    expect(query(container, 'archive-readonly-banner')).toBeNull()
    const add = query(container, 'automation-add-schedule') as HTMLButtonElement
    expect(add.disabled).toBe(false)
    const run = query(container, 'automation-item-sch_1-run') as HTMLButtonElement
    expect(run.disabled).toBe(false)

    await click(run)
    expect(mocks.runSchedule).toHaveBeenCalledWith('sch_1')

    await click(query(container, 'automation-item-sch_1-edit'))
    expect(document.body.querySelector('[data-testid="schedule-editor-dialog"]')).not.toBeNull()
  })
})
