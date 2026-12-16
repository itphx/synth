import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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
  getProject: vi.fn(),
  getProjectMcp: vi.fn(),
  updateProjectMcp: vi.fn(),
  getMcpRegistry: vi.fn(),
  getProjectSkills: vi.fn(),
  updateProjectSkills: vi.fn(),
  updateProject: vi.fn(),
  getWorkspaceRoot: vi.fn(),
  getProjectLogPage: vi.fn(),
  createProjectLogEntry: vi.fn(),
  notify: vi.fn(),
  // ProjectLlmBlock («Модели и агенты») грузит при монтировании каталог агентов
  // (`GET /agents/all`), провайдеров и полный каталог моделей
  // (`useCatalogModels` → `getModelGroups`): без этих моков эффект падает
  // (TypeError) и/или повторяет загрузку на каждом ререндере.
  getAllAgents: vi.fn(),
  getProviders: vi.fn(),
  getModelGroups: vi.fn(),

  confirm: vi.fn(),
  workModalProps: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/components/ui/popover', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return { Popover: Passthrough, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})
vi.mock('./work/WorkModal', () => ({
  WorkModal: (props: Record<string, unknown>) => {
    mocks.workModalProps.push(props)
    return (
      <div
        data-testid="work-modal-mock"
        data-open={String(props.open)}
        data-tab={String(props.initialTab)}
      />
    )
  },
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ProjectTab } from './ProjectTab'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { useProjectLogStore } from '@/stores/projectLogStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PROJECT = {
  id: 'p1',
  name: 'P',
  owner_id: 'u1',
  members: { u1: 'owner' },
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: null,
  repos: null,
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

function entry(id: string, text: string) {
  return {
    id,
    text,
    created_at: '2026-11-01T00:00:00.000Z',
    session_id: 's1',
    author: 'leader',
  }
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
        {/* Секция «Модели и агенты» рендерит подсказки поля (Radix Tooltip):
            в приложении провайдер стоит на корне, в тестовой обвязке — здесь. */}
        <TooltipProvider>
          <ProjectTab />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

const clickEl = async (el: Element | null | undefined) => {
  expect(el, 'элемент для клика не найден').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}

const clickResponse = async (el: Element | null | undefined) => {
  await clickEl(el)
  await act(async () => {})
  await act(async () => {})
}

const setTextAreaValue = async (el: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

// Каталоги секции «Модели и агенты» — пустые ответы правильной формы
// («каталога нет», следующей страницы нет): иначе `useCatalogModels` крутит
// загрузку на каждом ререндере и тест не доходит до ассертов.
beforeEach(() => {
  mocks.getAllAgents.mockResolvedValue({ agents: [], default_agent: null })
  mocks.getProviders.mockResolvedValue({ providers: [], default_provider: '' })
  mocks.getModelGroups.mockResolvedValue({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
})

beforeEach(() => {
  mocks.getProject.mockResolvedValue(PROJECT)
  mocks.getProjectMcp.mockResolvedValue({ enabled: [], defaultOn: [], knownServers: [] })
  mocks.updateProjectMcp.mockResolvedValue({ enabled: [], defaultOn: [], knownServers: [] })
  mocks.getMcpRegistry.mockResolvedValue({ entries: [] })
  mocks.getProjectSkills.mockResolvedValue({ project_id: 'p1', skills: [], enabled: [], defaultOn: [] })
  mocks.updateProjectSkills.mockResolvedValue({ project_id: 'p1', skills: [], enabled: [], defaultOn: [] })
  mocks.updateProject.mockResolvedValue(PROJECT)
  mocks.getWorkspaceRoot.mockResolvedValue({ root: '/ws', entries: [] })
  mocks.getProjectLogPage.mockResolvedValue({
    entries: [entry('e1', 'Первая запись'), entry('e2', 'Вторая запись')],
    total: 2,
    offset: 0,
    limit: 50,
    next_offset: null,
  })
  mocks.createProjectLogEntry.mockResolvedValue({ entry: entry('new', '') })
  mocks.confirm.mockResolvedValue(true)

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: { model: 'm' } }],
  } as never)
  useProjectsStore.setState({ projects: [PROJECT] as never })
  useAuthStore.setState({ user: { id: 'u1', username: 'owner', roles: [] }, deployment: null } as never)
  useEntityEditStore.setState({ target: null })
  useProjectLogStore.setState({ byProject: {} })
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
  mocks.workModalProps.length = 0
})

describe('ProjectTab — журнал проекта страницей (PROP-054)', () => {
  it('журнал читается страницей GET /projects/:id/log, а не из детали проекта', async () => {
    const container = await renderTab()

    expect(mocks.getProjectLogPage).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })
    expect(container.querySelector('[data-testid="project-journal"]')).not.toBeNull()
  })

  it('показываются записи страницы (автор + текст)', async () => {
    const container = await renderTab()

    const row = container.querySelector('[data-testid="project-journal-entry-e1"]')!
    expect(row).toBeTruthy()
    expect(row.textContent).toContain('leader')
    expect(row.textContent).toContain('Первая запись')
  })

  it('порция по умолчанию — 20 записей: «ещё N» добирает остаток, «Свернуть» возвращает порцию', async () => {
    mocks.getProjectLogPage.mockResolvedValue({
      entries: Array.from({ length: 30 }, (_, i) => entry(`e${i + 1}`, `Запись ${i + 1}`)),
      total: 30,
      offset: 0,
      limit: 50,
      next_offset: null,
    })

    const container = await renderTab()

    // Показывается первая порция кита (20), а не весь массив страницы.
    expect(container.querySelector('[data-testid="project-journal-entry-e20"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-journal-entry-e21"]')).toBeNull()

    // Футер пагинации — китовый (testId `project-journal-list`, не `project-journal`).
    expect(container.querySelector('[data-testid="project-journal-list-footer"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="project-journal-list-more"]')!.textContent,
    ).toContain('10 more')
    expect(
      container.querySelector('[data-testid="project-journal-list-all"]')!.textContent,
    ).toContain('all 30')

    await clickResponse(container.querySelector('[data-testid="project-journal-list-more"]'))
    await act(async () => {})
    expect(container.querySelector('[data-testid="project-journal-entry-e30"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-journal-list-more"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-journal-list-collapse"]')).not.toBeNull()

    await clickResponse(container.querySelector('[data-testid="project-journal-list-collapse"]'))
    expect(container.querySelector('[data-testid="project-journal-entry-e21"]')).toBeNull()
  })

  it('≤20 записей: видны все, футера пагинации нет', async () => {
    mocks.getProjectLogPage.mockResolvedValue({
      entries: Array.from({ length: 9 }, (_, i) => entry(`e${i + 1}`, `Запись ${i + 1}`)),
      total: 9,
      offset: 0,
      limit: 50,
      next_offset: null,
    })

    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-journal-entry-e9"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-journal-list-footer"]')).toBeNull()
  })

  it('«ещё» догружает следующую страницу журнала (offset) и не дублирует записи', async () => {
    const all = Array.from({ length: 60 }, (_, i) => entry(`e${i + 1}`, `Запись ${i + 1}`))
    mocks.getProjectLogPage.mockImplementation(
      async (_projectId: string, opts?: { limit?: number; offset?: number }) => {
        const offset = opts?.offset ?? 0
        const limit = opts?.limit ?? 50
        const slice = all.slice(offset, offset + limit)
        return {
          entries: slice,
          total: all.length,
          offset,
          limit,
          next_offset: offset + slice.length < all.length ? offset + slice.length : null,
        }
      },
    )

    const container = await renderTab()

    // Первая страница сервера — 50 записей, порция кита — 20.
    expect(container.querySelector('[data-testid="project-journal-entry-e20"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-journal-entry-e21"]')).toBeNull()

    // Вторая порция (40) укладывается в загруженную страницу — сети нет.
    await clickResponse(container.querySelector('[data-testid="project-journal-list-more"]'))
    await act(async () => {})
    expect(container.querySelector('[data-testid="project-journal-entry-e40"]')).not.toBeNull()
    expect(
      mocks.getProjectLogPage.mock.calls.some(([, opts]) => (opts as { offset?: number })?.offset === 50),
    ).toBe(false)

    // Третья порция (60) выходит за 50 загруженных — догружается страница.
    await clickResponse(container.querySelector('[data-testid="project-journal-list-more"]'))
    await act(async () => {})
    expect(
      mocks.getProjectLogPage.mock.calls.some(([, opts]) => (opts as { offset?: number })?.offset === 50),
    ).toBe(true)
    expect(container.querySelector('[data-testid="project-journal-entry-e60"]')).not.toBeNull()
    // Счётчик секции — серверный total, а не число загруженного.
    expect(container.querySelector('[data-testid="project-journal-section"]')!.textContent).toContain('60')
  })

  it('«все TOTAL» догружает все страницы журнала и раскрывает список', async () => {
    const all = Array.from({ length: 130 }, (_, i) => entry(`e${i + 1}`, `Запись ${i + 1}`))
    mocks.getProjectLogPage.mockImplementation(
      async (_projectId: string, opts?: { limit?: number; offset?: number }) => {
        const offset = opts?.offset ?? 0
        const limit = opts?.limit ?? 50
        const slice = all.slice(offset, offset + limit)
        return {
          entries: slice,
          total: all.length,
          offset,
          limit,
          next_offset: offset + slice.length < all.length ? offset + slice.length : null,
        }
      },
    )

    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-journal-entry-e20"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="project-journal-list-all"]')!.textContent,
    ).toContain('all 130')

    await clickResponse(container.querySelector('[data-testid="project-journal-list-all"]'))
    await act(async () => {})

    const offsets = mocks.getProjectLogPage.mock.calls
      .map(([, opts]) => (opts as { offset?: number } | undefined)?.offset)
      .filter((offset): offset is number => offset !== undefined)
    expect(offsets).toEqual([0, 50, 100])
    expect(container.querySelector('[data-testid="project-journal-entry-e130"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-journal-list-collapse"]')).not.toBeNull()
  })

  it('кнопка «все записи» открывает модальное окно на вкладке журнала', async () => {
    const container = await renderTab()

    await clickEl(container.querySelector('[data-testid="project-journal-all"]'))

    const last = mocks.workModalProps[mocks.workModalProps.length - 1]
    expect(last.open).toBe(true)
    expect(last.initialTab).toBe('journal')
    expect(last.projectId).toBe('p1')
  })

  it('событие project.updated (kind=log) перечитывает страницу журнала', async () => {
    await renderTab()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(1)

    useProjectLogStore.getState().applyEvent('project.updated', { project_id: 'p1', kind: 'log' })
    await act(async () => {})
    await act(async () => {})

    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(2)
  })

  it('пустой журнал показывает пустое состояние', async () => {
    mocks.getProjectLogPage.mockResolvedValue({
      entries: [],
      total: 0,
      offset: 0,
      limit: 50,
      next_offset: null,
    })

    const container = await renderTab()
    expect(container.textContent).toContain(enDict['work.journal.empty'])
  })

  it('«+» видит редактор, открывает форму, создаёт запись, обновляет список и закрывает форму', async () => {
    const container = await renderTab()

    const add = container.querySelector('[data-testid="project-journal-add"]')
    expect(add).not.toBeNull()
    expect(add!.getAttribute('aria-label')).toBe(enDict['work.journal.add'])

    await clickEl(add)
    const editor = container.querySelector('[data-testid="project-journal-add-editor"]')
    expect(editor).not.toBeNull()
    expect(container.querySelector('[data-testid="project-journal-add-error"]')).toBeNull()

    const textarea = container.querySelector(
      '[data-testid="project-journal-add-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(textarea.value).toBe('')

    mocks.createProjectLogEntry.mockResolvedValueOnce({
      entry: entry('e3', 'Третья запись'),
    })
    // Локальное обновление после создания: стор перечитывает первую страницу.
    mocks.getProjectLogPage.mockResolvedValueOnce({
      entries: [entry('e3', 'Третья запись'), entry('e1', 'Первая запись'), entry('e2', 'Вторая запись')],
      total: 3,
      offset: 0,
      limit: 50,
      next_offset: null,
    })

    await setTextAreaValue(textarea, '  Третья запись  ')
    await clickResponse(container.querySelector('[data-testid="project-journal-add-submit"]'))
    await act(async () => {})

    expect(mocks.createProjectLogEntry).toHaveBeenCalledWith('p1', { text: 'Третья запись' })
    expect(container.querySelector('[data-testid="project-journal-add-editor"]')).toBeNull()
    expect(mocks.getProjectLogPage).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-testid="project-journal-entry-e3"]')).not.toBeNull()
    expect(
      container.querySelector('[data-testid="project-journal-entry-e3-text"]')!.textContent,
    ).toContain('Третья запись')
  })

  it('пустой ввод не отправляет запрос и закрывает форму', async () => {
    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-journal-add"]'))
    const textarea = container.querySelector(
      '[data-testid="project-journal-add-textarea"]',
    ) as HTMLTextAreaElement
    await setTextAreaValue(textarea, '   ')
    await clickResponse(container.querySelector('[data-testid="project-journal-add-submit"]'))

    expect(mocks.createProjectLogEntry).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="project-journal-add-editor"]')).toBeNull()
  })

  it('ошибка создания показывается в форме, редактор остаётся открытым', async () => {
    mocks.createProjectLogEntry.mockRejectedValueOnce(new Error('entry too long'))
    const container = await renderTab()

    await clickEl(container.querySelector('[data-testid="project-journal-add"]'))
    const textarea = container.querySelector(
      '[data-testid="project-journal-add-textarea"]',
    ) as HTMLTextAreaElement
    await setTextAreaValue(textarea, 'Запись')
    await clickResponse(container.querySelector('[data-testid="project-journal-add-submit"]'))

    const error = container.querySelector('[data-testid="project-journal-add-error"]')
    expect(error).not.toBeNull()
    expect(error!.textContent).toContain('entry too long')
    expect(container.querySelector('[data-testid="project-journal-add-editor"]')).not.toBeNull()
  })

  it('VIEWER не видит «+» добавления записи, но журнал читает', async () => {
    useAuthStore.setState({
      user: { id: 'u2', username: 'viewer', roles: [] },
      deployment: null,
    } as never)
    const viewerProject = { ...PROJECT, members: { u1: 'owner', u2: 'viewer' } }
    mocks.getProject.mockResolvedValue(viewerProject)
    useProjectsStore.setState({ projects: [viewerProject] as never })

    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-journal-add"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="project-journal-entry-e1-text"]')!.textContent,
    ).toContain('Первая запись')
  })

  it('«Подробнее» записи: создатель, создано, изменил, изменено, сессия, ID', async () => {
    const CREATED_AT = '2026-11-01T00:00:00.000Z'
    const UPDATED_AT = '2026-11-02T00:00:00.000Z'
    mocks.getProjectLogPage.mockResolvedValue({
      entries: [
        {
          id: 'e1',
          text: 'Полная запись',
          created_at: CREATED_AT,
          session_id: 's1',
          author: 'leader',
          updated_by: 'editor',
          updated_at: UPDATED_AT,
        },
      ],
      total: 1,
      offset: 0,
      limit: 50,
      next_offset: null,
    })

    const container = await renderTab()

    // Бейджи автора и даты остаются в карточке.
    expect(
      container.querySelector('[data-testid="project-journal-entry-e1-author"]')!.textContent,
    ).toContain('leader')
    expect(
      container.querySelector('[data-testid="project-journal-entry-e1-date"]')!.textContent,
    ).toContain(formatDateTime(CREATED_AT, 'en'))

    const details = container.querySelector(
      '[data-testid="project-journal-entry-e1-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['projectTab.log.field.createdBy'])
    expect(text).toContain('leader')
    expect(text).toContain(enDict['projectTab.log.field.createdAt'])
    expect(text).toContain(formatDateTime(CREATED_AT, 'en'))
    expect(text).toContain(enDict['projectTab.log.field.updatedBy'])
    expect(text).toContain('editor')
    expect(text).toContain(enDict['projectTab.log.field.updatedAt'])
    expect(text).toContain(formatDateTime(UPDATED_AT, 'en'))
    expect(text).toContain(enDict['projectTab.log.field.session'])
    expect(text).toContain('s1')
    expect(text).toContain(enDict['projectTab.log.field.id'])
    expect(text).toContain('e1')
  })

  it('legacy-запись без updated_* и session_id: «—» для отсутствующих, поля сессии нет', async () => {
    mocks.getProjectLogPage.mockResolvedValue({
      entries: [
        {
          id: 'legacy',
          text: 'Старая запись',
          created_at: '',
          author: null,
        },
      ],
      total: 1,
      offset: 0,
      limit: 50,
      next_offset: null,
    })

    const container = await renderTab()

    const details = container.querySelector(
      '[data-testid="project-journal-entry-legacy-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['projectTab.log.field.createdBy'])
    expect(text).toContain(enDict['projectTab.log.field.createdAt'])
    expect(text).toContain(enDict['projectTab.log.field.updatedBy'])
    expect(text).toContain(enDict['projectTab.log.field.updatedAt'])
    expect(text).toContain(enDict['projectTab.log.field.id'])
    expect(text).toContain('legacy')
    expect(text).not.toContain(enDict['projectTab.log.field.session'])
    // Создатель, создано, изменил, изменено — пусто → «—».
    expect(text.match(/—/g)?.length ?? 0).toBe(4)
  })
})
