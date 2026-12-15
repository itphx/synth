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
        data-can-edit={String(props.canEdit)}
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
    entries: [],
    total: 0,
    offset: 0,
    limit: 50,
    next_offset: null,
  })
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

const setTextAreaValue = async (el: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('ProjectTab — инварианты (PROP-054)', () => {
  it('инварианты отрисованы стандартной карточкой PanelCard', async () => {
    const project = { ...PROJECT, invariants: '# Правило\n\n- не ломать API' }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()

    const card = container.querySelector('[data-testid="project-invariants"]')!
    expect(card).toBeTruthy()
    expect(card.tagName).toBe('LI')
    const preview = container.querySelector('[data-testid="project-invariants-preview"]')!
    expect(preview).toBeTruthy()
    expect(preview.textContent).toContain('Правило')
    expect(preview.textContent).toContain('не ломать API')
  })

  it('секция инвариантов идёт сразу под планом', async () => {
    const container = await renderTab()
    const html = container.innerHTML
    const planIndex = html.indexOf(enDict['sessionTab.plan.title'])
    const invariantsIndex = html.indexOf(enDict['projectTab.invariants.title'])
    expect(planIndex).toBeGreaterThanOrEqual(0)
    expect(invariantsIndex).toBeGreaterThan(planIndex)
  })

  it('кнопка окна в заголовке открывает модальное окно на вкладке инвариантов', async () => {
    const project = { ...PROJECT, invariants: 'правило' }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-board"]'))

    const last = mocks.workModalProps[mocks.workModalProps.length - 1]
    expect(last.open).toBe(true)
    expect(last.initialTab).toBe('invariants')
    expect(last.canEdit).toBe(true)
  })

  it('«+» в заголовке открывает inline-редактор; сохранение шлёт PATCH инвариантов', async () => {
    const project = { ...PROJECT, invariants: 'правило' }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })
    mocks.updateProject.mockImplementationOnce(async (_id: string, body: Record<string, unknown>) => ({
      ...PROJECT,
      invariants: (body.invariants as string) ?? '',
    }))

    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-add"]'))

    const textarea = container.querySelector(
      '[data-testid="project-invariants-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(textarea.value).toBe('правило')
    await setTextAreaValue(textarea, 'новое правило')
    await clickEl(container.querySelector('[data-testid="project-invariants-save"]'))
    await act(async () => {})

    expect(mocks.updateProject).toHaveBeenCalledWith('p1', { invariants: 'новое правило' })
  })

  it('кнопка редактирования на карточке тоже открывает inline-редактор', async () => {
    const project = { ...PROJECT, invariants: 'правило' }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-invariants-editor"]')).toBeNull()
    await clickEl(container.querySelector('[data-testid="project-invariants-edit"]'))
    expect(container.querySelector('[data-testid="project-invariants-editor"]')).not.toBeNull()
  })

  it('пустые инварианты: «не заданы» и стандартная «+» в заголовке', async () => {
    const container = await renderTab()

    expect(container.textContent).toContain(enDict['work.invariants.empty'])
    const add = container.querySelector('[data-testid="project-invariants-add"]')!
    expect(add).toBeTruthy()
    expect(add.getAttribute('aria-label')).toBe(enDict['work.invariants.edit'])
  })

  it('«Подробности» показывают создателя, время создания, автора и время изменения', async () => {
    const createdAt = '2026-11-01T00:00:00.000Z'
    const updatedAt = '2026-11-02T00:00:00.000Z'
    const project = {
      ...PROJECT,
      invariants: 'правило',
      invariants_meta: {
        createdBy: 'u1',
        createdAt,
        updatedBy: 'u2',
        updatedAt,
      },
    }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()

    const details = container.querySelector(
      '[data-testid="project-invariants-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['projectTab.invariants.field.createdBy'])
    expect(text).toContain('u1')
    expect(text).toContain(enDict['projectTab.invariants.field.createdAt'])
    expect(text).toContain(formatDateTime(createdAt, 'en'))
    expect(text).toContain(enDict['projectTab.invariants.field.updatedBy'])
    expect(text).toContain('u2')
    expect(text).toContain(enDict['projectTab.invariants.field.updatedAt'])
    expect(text).toContain(formatDateTime(updatedAt, 'en'))
  })

  it('в «Подробностях» только присутствующие поля меты', async () => {
    const project = {
      ...PROJECT,
      invariants: 'правило',
      invariants_meta: { updatedAt: '2026-11-02T00:00:00.000Z' },
    }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()
    const details = container.querySelector(
      '[data-testid="project-invariants-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.textContent).toContain(enDict['projectTab.invariants.field.updatedAt'])
    expect(details.textContent).not.toContain(enDict['projectTab.invariants.field.createdBy'])
    expect(details.textContent).not.toContain(enDict['projectTab.invariants.field.updatedBy'])
  })

  it('без invariants_meta блок «Подробности» не рисуется', async () => {
    const project = { ...PROJECT, invariants: 'правило', invariants_meta: null }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-invariants"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="project-invariants-details"]')).toBeNull()
  })

  it('после сохранения мета из ответа PATCH попадает в «Подробности»', async () => {
    const project = { ...PROJECT, invariants: 'правило' }
    const updatedAt = '2026-11-03T12:00:00.000Z'
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })
    mocks.updateProject.mockImplementationOnce(async (_id: string, body: Record<string, unknown>) => ({
      ...PROJECT,
      invariants: (body.invariants as string) ?? '',
      invariants_meta: { createdBy: 'u1', createdAt: updatedAt, updatedBy: 'u1', updatedAt },
    }))

    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-add"]'))
    const textarea = container.querySelector(
      '[data-testid="project-invariants-textarea"]',
    ) as HTMLTextAreaElement
    await setTextAreaValue(textarea, 'новое правило')
    await clickEl(container.querySelector('[data-testid="project-invariants-save"]'))
    await act(async () => {})

    const details = container.querySelector(
      '[data-testid="project-invariants-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.textContent).toContain(enDict['projectTab.invariants.field.updatedBy'])
    expect(details.textContent).toContain('u1')
  })

  it('VIEWER не видит кнопки правки инвариантов', async () => {
    useAuthStore.setState({
      user: { id: 'u2', username: 'viewer', roles: [] },
      deployment: null,
    } as never)
    const project = { ...PROJECT, invariants: 'правило', members: { u1: 'owner', u2: 'viewer' } }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-invariants-add"]')).toBeNull()
    // Превью инвариантов VIEWER видит (это чтение).
    expect(container.querySelector('[data-testid="project-invariants-preview"]')).not.toBeNull()
  })
})
