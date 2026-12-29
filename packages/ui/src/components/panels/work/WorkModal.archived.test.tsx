/**
 * PROP-154: архивный проект/сессия — рабочее окно (Канбан/ToDo/журнал/
 * инварианты) не предлагает редактирование, даже если право записи есть.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// Base UI (floating-ui) создаёт ResizeObserver — в jsdom его нет.
vi.hoisted(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
  })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'ResizeObserver', {
      value: ResizeObserverStub,
      configurable: true,
    })
  }
})

const mocks = vi.hoisted(() => ({
  getProjectPlan: vi.fn(),
  getSessionTodos: vi.fn(),
  getProjectLogPage: vi.fn(),
  getProjectInvariants: vi.fn(),
  moveProjectPlanItem: vi.fn(),
  deleteProjectPlanItem: vi.fn(),
  createProjectPlanItem: vi.fn(),
  updateProjectPlanItem: vi.fn(),
  updateProjectPlanColumn: vi.fn(),
  createProjectPlanColumn: vi.fn(),
  createProjectLogEntry: vi.fn(),
  updateProjectLogEntry: vi.fn(),
  deleteProjectLogEntry: vi.fn(),
  putProjectInvariants: vi.fn(),
  createProjectInvariant: vi.fn(),
  updateProjectInvariant: vi.fn(),
  deleteProjectInvariant: vi.fn(),
  createSessionTodo: vi.fn(),
  updateSessionTodo: vi.fn(),
  deleteSessionTodo: vi.fn(),
  clearSessionTodos: vi.fn(),
  reorderSessionTodos: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { WorkModal } from './WorkModal'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  await act(async () => {})
  return container
}

const PLAN = {
  version: 2,
  updatedAt: '2026-11-01T00:00:00.000Z',
  columns: [{ id: 'c1', name: 'Backlog', order: 0 }],
  items: [
    {
      id: 'i1',
      title: 'Пункт',
      columnId: 'c1',
      priority: 'high' as const,
      order: 0,
      dependsOn: [],
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
  ],
}

const ARCHIVED_AT = '2026-02-01T00:00:00.000Z'

beforeEach(() => {
  mocks.getProjectPlan.mockResolvedValue({ plan: PLAN })
  mocks.getSessionTodos.mockResolvedValue({
    todos: [
      {
        id: 't1',
        content: 'Задача',
        status: 'pending',
        priority: 'medium',
        order: 0,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    ],
  })
  mocks.getProjectLogPage.mockResolvedValue({
    entries: [{ id: 'e1', text: 'запись', created_at: '2026-11-01T00:00:00.000Z', author: 'leader' }],
    total: 1,
    offset: 0,
    limit: 50,
    next_offset: null,
  })
  mocks.getProjectInvariants.mockResolvedValue({
    invariants: '**правило**',
    updated_at: '2026-11-01T00:00:00.000Z',
    items: [{ id: 'inv1', text: '**правило**' }],
  })
  useProjectsStore.setState({ projects: [] as never })
  useSessionsStore.setState({ sessions: [] as never })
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
  vi.clearAllMocks()
})

describe('WorkModal — архивный проект/сессия (PROP-154)', () => {
  it('архивный проект: доска read-only, создания записи журнала нет', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'P', archived_at: ARCHIVED_AT }] as never,
    })

    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" canEdit initialTab="board" testId="wm" />,
    )
    expect(document.querySelector('[data-testid="work-modal-board-item-i1-move"]')).toBeNull()

    // Вкладка журнала: кнопки добавления нет, пункт не редактируется.
    await act(async () => {
      const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      tabs.find((tab) => tab.textContent === enDict['work.modal.tab.journal'])!.click()
    })
    await act(async () => {})
    expect(document.querySelector('[data-testid="journal-add"]')).toBeNull()

    // Вкладка инвариантов: кнопки добавления нет.
    await act(async () => {
      const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      tabs.find((tab) => tab.textContent === enDict['work.modal.tab.invariants'])!.click()
    })
    await act(async () => {})
    expect(document.querySelector('[data-testid="work-modal-invariants-add"]')).toBeNull()
  })

  it('архивная сессия: вкладка ToDo без редакторов', async () => {
    useProjectsStore.setState({ projects: [{ id: 'p1', name: 'P' }] as never })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'p1', archived_at: ARCHIVED_AT }] as never,
    })

    await render(
      <WorkModal
        open
        onOpenChange={() => {}}
        projectId="p1"
        sessionId="s1"
        canEdit
        canEditTodos
        initialTab="todos"
        testId="wm"
      />,
    )
    expect(document.querySelector('[data-testid="work-modal-todos-add"]')).toBeNull()
    expect(document.querySelector('[data-testid="work-modal-todos-item-t1-up"]')).toBeNull()
  })

  it('активный проект и активная сессия — редакторы на месте', async () => {
    useProjectsStore.setState({ projects: [{ id: 'p1', name: 'P' }] as never })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'p1' }] as never,
    })

    await render(
      <WorkModal
        open
        onOpenChange={() => {}}
        projectId="p1"
        sessionId="s1"
        canEdit
        canEditTodos
        initialTab="board"
        testId="wm"
      />,
    )
    expect(document.querySelector('[data-testid="work-modal-board-item-i1-move"]')).not.toBeNull()
  })
})
