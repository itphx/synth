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
import { formatDateTime } from '@/lib/formatDate'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { WorkModal } from './WorkModal'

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

beforeEach(() => {
  mocks.getProjectPlan.mockResolvedValue({ plan: PLAN })
  mocks.getSessionTodos.mockResolvedValue({ todos: [] })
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
    items: [
      {
        id: 'inv1',
        text: '**правило**',
        createdBy: 'u1',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedBy: 'u2',
        updatedAt: '2026-11-02T00:00:00.000Z',
      },
    ],
  })
  mocks.createSessionTodo.mockResolvedValue({ todos: [] })
  mocks.updateSessionTodo.mockResolvedValue({ todos: [] })
  mocks.deleteSessionTodo.mockResolvedValue({ todos: [] })
  mocks.clearSessionTodos.mockResolvedValue({ todos: [] })
  mocks.reorderSessionTodos.mockResolvedValue({ todos: [] })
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

describe('WorkModal: вкладки рабочего окна', () => {
  it('открывает вкладку по initialTab и грузит данные', async () => {
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" sessionId="s1" initialTab="journal" testId="wm" />,
    )
    expect(mocks.getProjectPlan).toHaveBeenCalledWith('p1')
    expect(mocks.getSessionTodos).toHaveBeenCalledWith('s1')
    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })
    expect(mocks.getProjectInvariants).toHaveBeenCalledWith('p1')
    expect(document.querySelector('[data-testid="work-modal-body-journal"]')).not.toBeNull()
  })

  it('вкладка «Доска» рисует колонки плана', async () => {
    await render(<WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="board" testId="wm" />)
    const body = document.querySelector('[data-testid="work-modal-body-board"]')!
    expect(body.querySelector('[data-testid="work-modal-board-column-c1"]')).not.toBeNull()
  })

  // ToDo — сессионная сущность: без сессии (выделенный проект) вкладки нет.
  it('без сессии вкладка ToDo скрыта', async () => {
    await render(<WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="board" testId="wm" />)

    const todosTab = [...document.querySelectorAll('button[role="tab"]')].find(
      (b) => b.textContent === 'ToDo',
    )
    expect(todosTab).toBeUndefined()
    expect(mocks.getSessionTodos).not.toHaveBeenCalled()
  })

  it('без сессии initialTab=todos открывает «Доску»', async () => {
    await render(<WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="todos" testId="wm" />)

    expect(document.querySelector('[data-testid="work-modal-body-board"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="work-modal-body-todos"]')).toBeNull()
  })

  it('переключение вкладки «Статистика» показывает счётчики', async () => {
    await render(<WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="board" testId="wm" />)
    const statsTab = [...document.querySelectorAll('button[role="tab"]')].find(
      (b) => b.textContent === 'Statistics',
    ) as HTMLButtonElement
    await act(async () => {
      statsTab.click()
    })
    expect(document.querySelector('[data-testid="work-modal-body-stats"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="work-modal-stats"]')).not.toBeNull()
  })

  it('вкладка «Инварианты» показывает список с Markdown-рендером и подробностями', async () => {
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="invariants" testId="wm" />,
    )
    expect(document.querySelector('[data-testid="work-modal-invariants"]')).not.toBeNull()
    const text = document.querySelector('[data-testid="work-modal-invariants-item-inv1-text"]')!
    expect(text).not.toBeNull()
    expect(text.getAttribute('data-markdown-mode')).toBe('render')
    expect(text.textContent).toContain('правило')
    const details = document.querySelector('[data-testid="work-modal-invariants-item-inv1-details"]')!
    expect(details.textContent).toContain(enDict['projectTab.invariants.field.createdBy'])
    expect(details.textContent).toContain('u1')
    expect(details.textContent).toContain(enDict['projectTab.invariants.field.createdAt'])
    expect(details.textContent).toContain(formatDateTime('2026-11-01T00:00:00.000Z', 'en'))
    expect(details.textContent).toContain(enDict['projectTab.invariants.field.id'])
    expect(details.textContent).toContain('inv1')
  })

  it('canEdit=false: доска только для чтения', async () => {
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" canEdit={false} initialTab="board" testId="wm" />,
    )
    const board = document.querySelector('[data-testid="work-modal-board"]')!
    expect(board.querySelector('[data-testid="work-modal-board-item-i1-move"]')).toBeNull()
  })

  it('canEdit=true: перемещение карточки зовёт moveProjectPlanItem с версией плана', async () => {
    mocks.moveProjectPlanItem.mockResolvedValue({ plan: PLAN })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" canEdit initialTab="board" testId="wm" />,
    )
    const moveButton = document.querySelector('[data-testid="work-modal-board-item-i1-move"]') as HTMLButtonElement
    await act(async () => {
      moveButton.click()
    })
    const target = document.querySelector('[data-testid="work-modal-board-item-i1-move-c1"]') as HTMLButtonElement
    await act(async () => {
      target.click()
    })
    expect(mocks.moveProjectPlanItem).toHaveBeenCalledWith('p1', 'i1', { columnId: 'c1', version: 2 })
  })

  it('ошибка загрузки показывает баннер', async () => {
    mocks.getProjectPlan.mockRejectedValue(new Error('boom'))
    await render(<WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="board" testId="wm" />)
    expect(document.querySelector('[data-testid="work-modal-error"]')!.textContent).toContain('Failed to load')
  })
})

describe('WorkModal: вкладка «Инварианты» (PROP-054)', () => {
  const setTextAreaValue = async (el: HTMLTextAreaElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('canEdit=true: добавление инварианта через MarkdownEditor', async () => {
    mocks.getProjectInvariants.mockResolvedValue({
      invariants: '**правило**\n\nновое',
      updated_at: '2026-11-03T00:00:00.000Z',
      items: [
        { id: 'inv1', text: '**правило**' },
        { id: 'inv2', text: 'новое' },
      ],
    })
    mocks.createProjectInvariant.mockResolvedValue({
      invariants: '**правило**\n\nновое',
      updated_at: '2026-11-03T00:00:00.000Z',
      items: [
        { id: 'inv1', text: '**правило**' },
        { id: 'inv2', text: 'новое' },
      ],
    })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="invariants" canEdit testId="wm" />,
    )
    const add = document.querySelector('[data-testid="work-modal-invariants-add"]') as HTMLButtonElement
    expect(add).toBeTruthy()
    await act(async () => {
      add.click()
    })
    const textarea = document.querySelector(
      '[data-testid="work-modal-invariants-add-editor-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(textarea.value).toBe('')
    await setTextAreaValue(textarea, 'новое')
    const save = document.querySelector(
      '[data-testid="work-modal-invariants-add-editor-save"]',
    ) as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})
    expect(mocks.createProjectInvariant).toHaveBeenCalledWith('p1', 'новое')
    expect(document.querySelector('[data-testid="work-modal-invariants-item-inv2"]')).not.toBeNull()
  })

  it('canEdit=true: правка элемента открывает MarkdownEditor с текущим текстом', async () => {
    mocks.updateProjectInvariant.mockResolvedValue({
      invariants: 'новое',
      updated_at: '2026-11-03T00:00:00.000Z',
      items: [{ id: 'inv1', text: 'новое' }],
    })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="invariants" canEdit testId="wm" />,
    )
    const edit = document.querySelector(
      '[data-testid="work-modal-invariants-item-inv1-edit"]',
    ) as HTMLButtonElement
    expect(edit).toBeTruthy()
    await act(async () => {
      edit.click()
    })
    const textarea = document.querySelector(
      '[data-testid="work-modal-invariants-item-inv1-editor-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(textarea.value).toBe('**правило**')
    await setTextAreaValue(textarea, 'новое')
    const save = document.querySelector(
      '[data-testid="work-modal-invariants-item-inv1-editor-save"]',
    ) as HTMLButtonElement
    await act(async () => {
      save.click()
    })
    await act(async () => {})
    expect(mocks.updateProjectInvariant).toHaveBeenCalledWith('p1', 'inv1', 'новое')
    expect(
      document.querySelector('[data-testid="work-modal-invariants-item-inv1-text"]')!.textContent,
    ).toContain('новое')
  })

  it('canEdit=true: удаление — только после подтверждения confirmAction', async () => {
    const confirmAction = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    mocks.deleteProjectInvariant.mockResolvedValue({
      invariants: '',
      updated_at: '2026-11-03T00:00:00.000Z',
      items: [],
    })
    await render(
      <WorkModal
        open
        onOpenChange={() => {}}
        projectId="p1"
        initialTab="invariants"
        canEdit
        confirmAction={confirmAction}
        testId="wm"
      />,
    )
    const del = document.querySelector(
      '[data-testid="work-modal-invariants-item-inv1-delete"]',
    ) as HTMLButtonElement
    expect(del).toBeTruthy()
    await act(async () => {
      del.click()
    })
    await act(async () => {})
    expect(confirmAction).toHaveBeenCalledWith({
      title: enDict['projectTab.invariants.deleteConfirmTitle'],
      message: enDict['projectTab.invariants.deleteConfirmMessage'],
    })
    expect(mocks.deleteProjectInvariant).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="work-modal-invariants-item-inv1"]')).not.toBeNull()

    await act(async () => {
      del.click()
    })
    await act(async () => {})
    await act(async () => {})
    expect(mocks.deleteProjectInvariant).toHaveBeenCalledWith('p1', 'inv1')
    expect(document.querySelector('[data-testid="work-modal-invariants-item-inv1"]')).toBeNull()
    expect(document.querySelector('[data-testid="work-modal-invariants-empty"]')).not.toBeNull()
  })

  it('canEdit=false: кнопок правки и добавления нет', async () => {
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="invariants" canEdit={false} testId="wm" />,
    )
    expect(document.querySelector('[data-testid="work-modal-invariants-add"]')).toBeNull()
    expect(document.querySelector('[data-testid="work-modal-invariants-item-inv1-edit"]')).toBeNull()
    expect(document.querySelector('[data-testid="work-modal-invariants-item-inv1-delete"]')).toBeNull()
    expect(document.querySelector('[data-testid="work-modal-invariants-item-inv1-text"]')).not.toBeNull()
  })

  it('legacy-fallback: старый сервер без items — один элемент legacy', async () => {
    mocks.getProjectInvariants.mockResolvedValue({
      invariants: 'старое правило',
      updated_at: '2026-11-01T00:00:00.000Z',
    })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="invariants" testId="wm" />,
    )
    const card = document.querySelector('[data-testid="work-modal-invariants-item-legacy"]')
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('старое правило')
  })

  it('пустой список — пустое состояние', async () => {
    mocks.getProjectInvariants.mockResolvedValue({
      invariants: '',
      updated_at: '2026-11-01T00:00:00.000Z',
      items: [],
    })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" initialTab="invariants" testId="wm" />,
    )
    expect(document.querySelector('[data-testid="work-modal-invariants-empty"]')).not.toBeNull()
  })
})

describe('WorkModal: вкладка ToDo (PROP-054)', () => {
  const TODOS = [
    { id: 't1', content: 'Первая задача', status: 'pending' as const, priority: 'medium' as const },
  ]

  it('вкладка ToDo показывает пункты сессии', async () => {
    mocks.getSessionTodos.mockResolvedValue({ todos: TODOS })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" sessionId="s1" initialTab="todos" testId="wm" />,
    )
    expect(document.querySelector('[data-testid="work-modal-body-todos"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="work-modal-todos-item-t1"]')).not.toBeNull()
  })

  it('«Подробности» ToDo в модалке показывают создателя и время создания', async () => {
    const createdAt = '2026-11-01T00:00:00.000Z'
    mocks.getSessionTodos.mockResolvedValue({
      todos: [{ ...TODOS[0], createdBy: 'u1', createdAt }],
    })
    await render(
      <WorkModal open onOpenChange={() => {}} projectId="p1" sessionId="s1" initialTab="todos" testId="wm" />,
    )
    const expand = document.querySelector(
      '[data-testid="work-modal-todos-item-t1-expand"]',
    ) as HTMLButtonElement
    expect(expand).toBeTruthy()
    await act(async () => {
      expand.click()
    })
    const details = document.querySelector('[data-testid="work-modal-todos-item-t1-details"]')!
    expect(details.textContent).toContain(enDict['work.todo.field.createdBy'])
    expect(details.textContent).toContain('u1')
    expect(details.textContent).toContain(enDict['work.todo.field.createdAt'])
    expect(details.textContent).toContain(formatDateTime(createdAt, 'en'))
  })

  it('canEditTodos=false: кнопок правки ToDo нет', async () => {
    mocks.getSessionTodos.mockResolvedValue({ todos: TODOS })
    await render(
      <WorkModal
        open
        onOpenChange={() => {}}
        projectId="p1"
        sessionId="s1"
        initialTab="todos"
        canEdit
        canEditTodos={false}
        testId="wm"
      />,
    )
    expect(document.querySelector('[data-testid="work-modal-todos-add"]')).toBeNull()
    expect(document.querySelector('[data-testid="work-modal-todos-item-t1-delete"]')).toBeNull()
  })

  it('canEditTodos=true: создание пункта вызывает createSessionTodo', async () => {
    mocks.getSessionTodos.mockResolvedValue({ todos: TODOS })
    await render(
      <WorkModal
        open
        onOpenChange={() => {}}
        projectId="p1"
        sessionId="s1"
        initialTab="todos"
        canEditTodos
        testId="wm"
      />,
    )
    const add = document.querySelector('[data-testid="work-modal-todos-add"]') as HTMLButtonElement
    expect(add).toBeTruthy()
    await act(async () => {
      add.click()
    })
    const textarea = document.querySelector('[data-testid="work-modal-todos-add-textarea"]') as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(textarea, 'Новая задача')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const submit = document.querySelector('[data-testid="work-modal-todos-add-submit"]') as HTMLButtonElement
    await act(async () => {
      submit.click()
    })
    expect(mocks.createSessionTodo).toHaveBeenCalledWith('s1', { content: 'Новая задача', status: 'pending' })
  })
})
