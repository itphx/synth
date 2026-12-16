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
  createProjectInvariant: vi.fn(),
  updateProjectInvariant: vi.fn(),
  deleteProjectInvariant: vi.fn(),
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
  invariants_meta: null,
  invariants_list: null,
  icon: null,
  color: null,
  workspace: null,
  repos: null,
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

const CREATED_AT = '2026-11-01T00:00:00.000Z'
const UPDATED_AT = '2026-11-02T00:00:00.000Z'

const INVARIANT_FULL = {
  id: 'i1',
  text: 'правило',
  createdBy: 'u1',
  createdAt: CREATED_AT,
  updatedBy: 'u2',
  updatedAt: UPDATED_AT,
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
  mocks.createProjectInvariant.mockResolvedValue({ invariants: '', updated_at: '', items: [] })
  mocks.updateProjectInvariant.mockResolvedValue({ invariants: '', updated_at: '', items: [] })
  mocks.deleteProjectInvariant.mockResolvedValue({ invariants: '', updated_at: '', items: [] })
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
  it('список инвариантов: карточка на элемент, счётчик и текст', async () => {
    const project = {
      ...PROJECT,
      invariants: 'правило\n\n**второе** правило',
      invariants_list: [INVARIANT_FULL, { id: 'i2', text: '**второе** правило' }],
    }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()

    const section = container.querySelector('[data-testid="project-invariants-section"]')!
    expect(section).toBeTruthy()
    expect(section.querySelectorAll('ul > li').length).toBe(2)

    const card = container.querySelector('[data-testid="project-invariants-item-i1"]')!
    expect(card).toBeTruthy()
    expect(card.tagName).toBe('LI')
    const text = container.querySelector('[data-testid="project-invariants-item-i1-text"]')!
    expect(text.textContent).toContain('правило')
    expect(
      container.querySelector('[data-testid="project-invariants-item-i2-text"]')!.textContent,
    ).toContain('второе правило')
    expect(
      container.querySelector('[data-testid="project-invariants-section-count"]')!.textContent,
    ).toBe('2')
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
    const project = { ...PROJECT, invariants: 'правило', invariants_list: [INVARIANT_FULL] }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-board"]'))

    const last = mocks.workModalProps[mocks.workModalProps.length - 1]
    expect(last.open).toBe(true)
    expect(last.initialTab).toBe('invariants')
    expect(last.canEdit).toBe(true)
  })

  it('«+» открывает пустую форму и создаёт элемент: существующие карточки видны рядом', async () => {
    const project = { ...PROJECT, invariants: 'старое', invariants_list: [{ id: 'i1', text: 'старое' }] }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })
    mocks.createProjectInvariant.mockResolvedValueOnce({
      invariants: 'старое\n\nновое правило',
      updated_at: '2026-11-03T00:00:00.000Z',
      invariants_meta: null,
      items: [
        { id: 'i1', text: 'старое' },
        { id: 'i2', text: 'новое правило', createdBy: 'u1', createdAt: '2026-11-03T00:00:00.000Z' },
      ],
    })

    const container = await renderTab()
    const add = container.querySelector('[data-testid="project-invariants-add"]')
    expect(add).not.toBeNull()
    await clickEl(add)
    // существующая карточка остаётся видимой под формой добавления
    expect(container.querySelector('[data-testid="project-invariants-item-i1"]')).not.toBeNull()

    const textarea = container.querySelector(
      '[data-testid="project-invariants-add-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(textarea.value).toBe('')
    await setTextAreaValue(textarea, 'новое правило')
    await clickResponse(container.querySelector('[data-testid="project-invariants-add-submit"]'))

    expect(mocks.createProjectInvariant).toHaveBeenCalledWith('p1', 'новое правило')
    expect(container.querySelector('[data-testid="project-invariants-item-i2"]')).not.toBeNull()
  })

  it('пустой список: «+» открывает редактор с пустым полем; сохранение создаёт элемент', async () => {
    mocks.createProjectInvariant.mockResolvedValueOnce({
      invariants: 'первое правило',
      updated_at: '2026-11-03T00:00:00.000Z',
      invariants_meta: null,
      items: [{ id: 'i1', text: 'первое правило' }],
    })

    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-invariants-empty"]')).not.toBeNull()
    await clickEl(container.querySelector('[data-testid="project-invariants-add"]'))

    const textarea = container.querySelector(
      '[data-testid="project-invariants-add-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(textarea.value).toBe('')
    await setTextAreaValue(textarea, 'первое правило')
    await clickResponse(container.querySelector('[data-testid="project-invariants-add-submit"]'))

    expect(mocks.createProjectInvariant).toHaveBeenCalledWith('p1', 'первое правило')
    expect(container.querySelector('[data-testid="project-invariants-item-i1"]')).not.toBeNull()
  })

  it('пустой ввод не отправляет запрос', async () => {
    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-add"]'))
    const textarea = container.querySelector(
      '[data-testid="project-invariants-add-textarea"]',
    ) as HTMLTextAreaElement
    await setTextAreaValue(textarea, '   ')
    await clickResponse(container.querySelector('[data-testid="project-invariants-add-submit"]'))
    expect(mocks.createProjectInvariant).not.toHaveBeenCalled()
  })

  it('повторный клик «+» закрывает форму добавления', async () => {
    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-add"]'))
    expect(container.querySelector('[data-testid="project-invariants-add-editor"]')).not.toBeNull()
    await clickEl(container.querySelector('[data-testid="project-invariants-add"]'))
    expect(container.querySelector('[data-testid="project-invariants-add-editor"]')).toBeNull()
  })

  it('карандаш открывает редактор с текущим текстом и обновляет элемент', async () => {
    const project = { ...PROJECT, invariants: 'правило', invariants_list: [INVARIANT_FULL] }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })
    mocks.updateProjectInvariant.mockResolvedValueOnce({
      invariants: 'новое правило',
      updated_at: '2026-11-03T00:00:00.000Z',
      invariants_meta: null,
      items: [{ ...INVARIANT_FULL, text: 'новое правило', updatedBy: 'u1' }],
    })

    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-invariants-item-i1-editor"]')).toBeNull()
    await clickEl(container.querySelector('[data-testid="project-invariants-item-i1-edit"]'))
    const textarea = container.querySelector(
      '[data-testid="project-invariants-item-i1-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea.value).toBe('правило')
    await setTextAreaValue(textarea, 'новое правило')
    await clickResponse(container.querySelector('[data-testid="project-invariants-item-i1-submit"]'))

    expect(mocks.updateProjectInvariant).toHaveBeenCalledWith('p1', 'i1', 'новое правило')
    expect(
      container.querySelector('[data-testid="project-invariants-item-i1-text"]')!.textContent,
    ).toContain('новое правило')
  })

  it('ошибка 404 при правке показывается в форме, редактор остаётся открытым', async () => {
    const project = { ...PROJECT, invariants: 'правило', invariants_list: [INVARIANT_FULL] }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })
    mocks.updateProjectInvariant.mockRejectedValueOnce(
      Object.assign(new Error('Invariant not found'), { status: 404, code: 'NOT_FOUND' }),
    )

    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-invariants-item-i1-edit"]'))
    const textarea = container.querySelector(
      '[data-testid="project-invariants-item-i1-textarea"]',
    ) as HTMLTextAreaElement
    await setTextAreaValue(textarea, 'новое правило')
    await clickResponse(container.querySelector('[data-testid="project-invariants-item-i1-submit"]'))

    const error = container.querySelector('[data-testid="project-invariants-item-i1-error"]')
    expect(error).not.toBeNull()
    expect(error!.textContent).toContain('Invariant not found')
    expect(container.querySelector('[data-testid="project-invariants-item-i1-editor"]')).not.toBeNull()
  })

  it('корзина: без подтверждения DELETE не зовётся; после подтверждения — deleteProjectInvariant', async () => {
    const project = { ...PROJECT, invariants: 'правило', invariants_list: [INVARIANT_FULL] }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })
    mocks.deleteProjectInvariant.mockResolvedValueOnce({
      invariants: '',
      updated_at: '2026-11-03T00:00:00.000Z',
      invariants_meta: null,
      items: [],
    })

    const container = await renderTab()
    mocks.confirm.mockResolvedValueOnce(false)
    await clickResponse(container.querySelector('[data-testid="project-invariants-item-i1-delete"]'))
    expect(mocks.confirm).toHaveBeenCalled()
    expect(mocks.deleteProjectInvariant).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="project-invariants-item-i1"]')).not.toBeNull()

    mocks.confirm.mockResolvedValueOnce(true)
    await clickResponse(container.querySelector('[data-testid="project-invariants-item-i1-delete"]'))
    expect(mocks.deleteProjectInvariant).toHaveBeenCalledWith('p1', 'i1')
    expect(container.querySelector('[data-testid="project-invariants-item-i1"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-invariants-empty"]')).not.toBeNull()
  })

  it('«Подробности» элемента: создатель, создано, изменил, изменено, ID', async () => {
    const project = { ...PROJECT, invariants: 'правило', invariants_list: [INVARIANT_FULL] }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()

    const details = container.querySelector(
      '[data-testid="project-invariants-item-i1-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['projectTab.invariants.field.createdBy'])
    expect(text).toContain('u1')
    expect(text).toContain(enDict['projectTab.invariants.field.createdAt'])
    expect(text).toContain(formatDateTime(CREATED_AT, 'en'))
    expect(text).toContain(enDict['projectTab.invariants.field.updatedBy'])
    expect(text).toContain('u2')
    expect(text).toContain(enDict['projectTab.invariants.field.updatedAt'])
    expect(text).toContain(formatDateTime(UPDATED_AT, 'en'))
    expect(text).toContain(enDict['projectTab.invariants.field.id'])
    expect(text).toContain('i1')
  })

  it('legacy-элемент: одна карточка, отсутствующие поля — «—»', async () => {
    const project = {
      ...PROJECT,
      invariants: 'старое правило',
      invariants_list: [{ id: 'legacy', text: 'старое правило' }],
    }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()
    const cards = container.querySelectorAll('[data-testid="project-invariants-section"] ul > li')
    expect(cards.length).toBe(1)
    const card = container.querySelector('[data-testid="project-invariants-item-legacy"]')!
    expect(card.textContent).toContain('старое правило')

    const details = container.querySelector(
      '[data-testid="project-invariants-item-legacy-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['projectTab.invariants.field.createdBy'])
    expect(text).toContain(enDict['projectTab.invariants.field.createdAt'])
    expect(text).toContain(enDict['projectTab.invariants.field.updatedBy'])
    expect(text).toContain(enDict['projectTab.invariants.field.updatedAt'])
    expect(text).toContain(enDict['projectTab.invariants.field.id'])
    expect(text).toContain('legacy')
    expect(text.match(/—/g)?.length ?? 0).toBe(4)
  })

  it('пустой список: пустое состояние и «+» в заголовке', async () => {
    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-invariants-empty"]')).not.toBeNull()
    expect(container.textContent).toContain(enDict['work.invariants.empty'])
    expect(
      container.querySelector('[data-testid="project-invariants-section-count"]')!.textContent,
    ).toBe('0')
    const add = container.querySelector('[data-testid="project-invariants-add"]')!
    expect(add).toBeTruthy()
    expect(add.getAttribute('aria-label')).toBe(enDict['work.invariants.add'])
  })

  it('VIEWER не видит кнопки правки инвариантов', async () => {
    useAuthStore.setState({
      user: { id: 'u2', username: 'viewer', roles: [] },
      deployment: null,
    } as never)
    const project = {
      ...PROJECT,
      invariants: 'правило',
      invariants_list: [INVARIANT_FULL],
      members: { u1: 'owner', u2: 'viewer' },
    }
    mocks.getProject.mockResolvedValue(project)
    useProjectsStore.setState({ projects: [project] as never })

    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-invariants-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-invariants-item-i1-edit"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-invariants-item-i1-delete"]')).toBeNull()
    // Превью инвариантов VIEWER видит (это чтение).
    expect(
      container.querySelector('[data-testid="project-invariants-item-i1-text"]')!.textContent,
    ).toContain('правило')
  })
})
