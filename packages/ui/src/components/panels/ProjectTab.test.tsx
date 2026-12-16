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
  getProject: vi.fn(),
  getProjectMcp: vi.fn(),
  updateProjectMcp: vi.fn(),
  getMcpRegistry: vi.fn(),
  addMcpRegistryEntry: vi.fn(),
  updateMcpRegistryEntry: vi.fn(),
  deleteMcpRegistryEntry: vi.fn(),
  getProjectSkills: vi.fn(),
  updateProjectSkills: vi.fn(),
  updateProject: vi.fn(),
  getExecutionProfiles: vi.fn(),
  getWorkspaceRoot: vi.fn(),
  // PROP-145: подписи ссылок на секреты читаются стором из `GET /secrets`.
  listSecrets: vi.fn(),
  notify: vi.fn(),
  // ProjectLlmBlock («Модели и агенты») грузит при монтировании каталог агентов
  // (`GET /agents/all`), провайдеров и полный каталог моделей
  // (`useCatalogModels` → `getModelGroups`): без этих моков эффект падает
  // (TypeError) и/или повторяет загрузку на каждом ререндере.
  getAllAgents: vi.fn(),
  getProviders: vi.fn(),
  getModelGroups: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
// Стабильный notify: попадает в deps эффекта ProjectTab, иначе бесконечный ререндер.
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
// Пикер живёт в Popover: для теста логики сохранения раскрываем содержимое.
vi.mock('@/components/ui/popover', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return { Popover: Passthrough, PopoverTrigger: Passthrough, PopoverContent: Passthrough }
})

import type { VaultSecretMeta } from '@itphx/synth-shared'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ProjectTab } from './ProjectTab'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'
import { useMcpStore } from '@/stores/mcpStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useEntityEditStore } from '@/stores/entityEditStore'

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
  executor: { allowedProfiles: [], allowedBrowserProfiles: [] },
  created_at: '',
  updated_at: '',
}

// PROP-146: `sys` и `srvB` — instance-записи, `prj` — проектная запись этого проекта.
const REGISTRY = [
  { id: 'e-sys', name: 'sys', origin: 'instance', scopeId: null, trust: 'builtin', config: { type: 'http', url: 'http://x' } },
  { id: 'e-srvB', name: 'srvB', origin: 'instance', scopeId: null, trust: 'community', config: { type: 'http', url: 'http://y' } },
  { id: 'e-prj', name: 'prj', origin: 'project', scopeId: 'p1', trust: 'community', config: { type: 'http', url: 'http://z' } },
]

/**
 * PROP-145: метаданные секрета vault — то, на что ссылается запись реестра.
 * Значения секрета в метаданных нет и быть не может — только имя и вид.
 */
const SECRET_PROJECT: VaultSecretMeta = {
  id: 'sec_prj',
  name: 'project-token',
  scope: 'project',
  projectId: 'p1',
  kind: 'basic',
  mask: 'mask:bbbbbbbbbbbb',
  hasRefresh: false,
  state: 'active',
  initialized: true,
  revealable: true,
  createdBy: 'u1',
  createdAt: '',
  updatedAt: '',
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
        {/* PROP-146: форма сервера проекта использует SettingsSection с подсказками (Radix Tooltip). */}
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

// Каталоги секции «Модели и агенты» — пустые ответы правильной формы
// («каталога нет», следующей страницы нет): иначе `useCatalogModels` крутит
// загрузку на каждом ререндере и тест не доходит до ассертов.
beforeEach(() => {
  confirmMock.mockResolvedValue(true)
  mocks.getAllAgents.mockResolvedValue({ agents: [], default_agent: null })
  mocks.getProviders.mockResolvedValue({ providers: [], default_provider: '' })
  mocks.getModelGroups.mockResolvedValue({
    groups: [],
    page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
  })
})

beforeEach(() => {
  mocks.getProject.mockResolvedValue(PROJECT)
  mocks.getProjectMcp.mockResolvedValue({
    enabled: ['srvB'],
    defaultOn: [],
    knownServers: ['sys', 'srvB', 'prj'],
  })
  mocks.updateProjectMcp.mockResolvedValue({
    enabled: ['srvB'],
    defaultOn: ['srvB'],
    knownServers: ['sys', 'srvB', 'prj'],
  })
  mocks.getMcpRegistry.mockResolvedValue({ entries: REGISTRY })
  mocks.addMcpRegistryEntry.mockImplementation(async (input: { name: string }) => ({
    ...REGISTRY[2],
    id: 'e-new',
    name: input.name,
  }))
  mocks.updateMcpRegistryEntry.mockImplementation(async (_id: string, patch: object) => ({
    ...REGISTRY[2],
    ...patch,
  }))
  mocks.deleteMcpRegistryEntry.mockResolvedValue({ success: true })
  mocks.getProjectSkills.mockResolvedValue({ project_id: 'p1', skills: [], enabled: [], defaultOn: [] })
  mocks.updateProjectSkills.mockResolvedValue({ project_id: 'p1', skills: [], enabled: [], defaultOn: [] })
  mocks.updateProject.mockResolvedValue(PROJECT)
  mocks.getExecutionProfiles.mockResolvedValue({
    provider: 'http',
    pooling: 'project',
    defaultProfile: 'default',
    profiles: ['default', 'devops'],
    // PROP-135 (браузерный контур): отдельный каталог браузерных профилей.
    browserProfiles: ['browser', 'browser-full'],
    browserDefaultProfile: 'browser',
  })
  mocks.getWorkspaceRoot.mockResolvedValue({ root: '/ws', entries: [] })
  // PROP-145: метаданные секретов проекта (значений тут нет по определению).
  mocks.listSecrets.mockImplementation(
    async (ref: { scope: string; projectId: string | null }) => ({
      secrets: ref.scope === 'project' ? [SECRET_PROJECT] : [],
      total: ref.scope === 'project' ? 1 : 0,
      offset: 0,
      limit: 50,
      next_offset: null,
    }),
  )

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
  // PROP-146: проектные записи правятся через стор реестра — состояние сбрасывается,
  // иначе снимок предыдущего теста перетекал бы в следующий.
  useMcpStore.setState({ registry: null, loading: false, error: null })
  // PROP-145: подписи секретов читаются из общего стора — снимок сбрасывается,
  // иначе запроса к `listSecrets` в следующем тесте не было бы.
  useSecretsStore.setState({ items: {}, refs: {}, loading: {}, error: {}, revision: 0 })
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
})

describe('ProjectTab — проектный MCP-скоуп (ADR-071 §2.4, PROP-146)', () => {
  it('owner видит управление; системный сервер тоже управляется проектом', async () => {
    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-mcp-list"]')).not.toBeNull()

    const sysRow = container.querySelector('[data-testid="project-mcp-sys"]')!
    expect(sysRow.textContent).toContain(enDict['projectTab.mcp.originInstance'])
    // Системный сервер теперь тоже можно гасить на уровне проекта: два тумблера.
    expect(sysRow.querySelectorAll('button[role="switch"]')).toHaveLength(2)

    // Подсказка для системного сервера скрыта под катом (блок подробностей свёрнут).
    const sysDetails = sysRow.querySelector('[data-testid="project-mcp-sys-details"]') as HTMLDetailsElement
    expect(sysDetails).toBeTruthy()
    expect(sysDetails.open).toBe(false)
    await act(async () => {
      sysDetails.querySelector('summary')!.click()
    })
    expect(sysDetails.open).toBe(true)
    expect(sysDetails.textContent).toContain('the project can also disable access')

    const srvRow = container.querySelector('[data-testid="project-mcp-srvB"]')!
    expect(srvRow.textContent).toContain(enDict['projectTab.mcp.originInstance'])
    expect(srvRow.querySelectorAll('button[role="switch"]')).toHaveLength(2)
    // У instance-сервера есть подсказка под катом (как у любого сервера инстанса).
    expect(srvRow.querySelector('[data-testid="project-mcp-srvB-details"]')).not.toBeNull()

    // PROP-146: проектная запись помечена как сервер проекта и правится здесь.
    const prjRow = container.querySelector('[data-testid="project-mcp-prj"]')!
    expect(prjRow.textContent).toContain(enDict['projectTab.mcp.originProject'])
    expect(prjRow.querySelector('[data-testid="project-mcp-prj-edit"]')).not.toBeNull()
    expect(prjRow.querySelector('[data-testid="project-mcp-prj-delete"]')).not.toBeNull()
    // Проектная запись доступна сессиям проекта по умолчанию — тумблеров нет.
    expect(prjRow.querySelectorAll('button[role="switch"]')).toHaveLength(0)
  })

  it('«Подробности» MCP-сервера показывают создателя и время добавления записи', async () => {
    const createdAt = '2026-11-01T09:15:00.000Z'
    mocks.getProjectMcp.mockResolvedValue({
      enabled: [],
      defaultOn: [],
      knownServers: ['prj'],
    })
    mocks.getMcpRegistry.mockResolvedValue({
      entries: [
        {
          ...REGISTRY[2],
          author: { userId: 'u1', username: 'owner' },
          createdAt,
        },
      ],
    })

    const container = await renderTab()
    const details = container.querySelector(
      '[data-testid="project-mcp-prj-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    const text = details.textContent ?? ''
    expect(text).toContain(enDict['mcp.field.author'])
    expect(text).toContain('owner')
    expect(text).toContain(enDict['mcp.field.createdAt'])
    expect(text).toContain(formatDateTime(createdAt, 'en'))
    // Прежняя подсказка остаётся в «Подробностях».
    expect(text).toContain(enDict['projectTab.mcp.projectHint'])
  })

  it('запись без автора/времени и сервер из config — «Подробности» как раньше', async () => {
    mocks.getProjectMcp.mockResolvedValue({
      enabled: [],
      defaultOn: [],
      knownServers: ['sys', 'cfg'],
    })
    mocks.getMcpRegistry.mockResolvedValue({ entries: [REGISTRY[0]] })

    const container = await renderTab()
    const sysDetails = container.querySelector(
      '[data-testid="project-mcp-sys-details"]',
    ) as HTMLDetailsElement
    expect(sysDetails).toBeTruthy()
    expect(sysDetails.textContent).toContain(enDict['projectTab.mcp.systemHint'])
    expect(sysDetails.textContent).not.toContain(enDict['mcp.field.author'])
    expect(sysDetails.textContent).not.toContain(enDict['mcp.field.createdAt'])
    // Сервер из config (нет записи реестра) — блока «Подробности» нет.
    expect(container.querySelector('[data-testid="project-mcp-cfg-details"]')).toBeNull()
  })

  it('owner задаёт defaultOn → PUT /projects/:id/mcp', async () => {
    const container = await renderTab()
    const srvRow = container.querySelector('[data-testid="project-mcp-srvB"]')!
    const toggles = srvRow.querySelectorAll('button[role="switch"]')
    // Второй тумблер — «По умолчанию».
    const defaultToggle = toggles[1] as HTMLButtonElement
    expect(defaultToggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      defaultToggle.click()
    })

    expect(mocks.updateProjectMcp).toHaveBeenCalledWith('p1', {
      enabled: ['srvB'],
      defaultOn: ['srvB'],
    })
    const updated = container.querySelector('[data-testid="project-mcp-srvB"]')!
    expect((updated.querySelectorAll('button[role="switch"]')[1] as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
  })

  it('переключение скоупа даёт единый success-тост', async () => {
    const container = await renderTab()
    const srvRow = container.querySelector('[data-testid="project-mcp-srvB"]')!
    const defaultToggle = srvRow.querySelectorAll('button[role="switch"]')[1] as HTMLButtonElement

    await act(async () => {
      defaultToggle.click()
    })
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['panel.saved'], type: 'success' }),
    )
  })

  it('editor/viewer не видит секцию управления', async () => {
    useAuthStore.setState({ user: { id: 'u2', username: 'viewer', roles: [] } as never })
    mocks.getProject.mockResolvedValue({ ...PROJECT, members: { u1: 'owner', u2: 'viewer' } })
    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-mcp-list"]')).toBeNull()
    expect(mocks.getProjectMcp).not.toHaveBeenCalled()
  })

  it('LEAD видит управление независимо от владения проектом', async () => {
    useAuthStore.setState({ user: { id: 'u3', username: 'lead', roles: ['LEAD'] } as never })
    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-mcp-list"]')).not.toBeNull()
  })
})

// PROP-146: проектные MCP-серверы создаются и правятся здесь, в панели проекта.
describe('ProjectTab — проектные MCP-серверы (PROP-146)', () => {
  /** Открыть форму добавления сервера проекта. */
  const openAddForm = async (container: HTMLElement): Promise<HTMLElement> => {
    await clickEl(container.querySelector('[data-testid="project-mcp-add"]'))
    await act(async () => {})
    const nameInput = container.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    expect(nameInput, 'форма сервера проекта').toBeTruthy()
    return nameInput.closest('section')!
  }

  it('создание уходит POST с origin=project и projectId', async () => {
    const container = await renderTab()
    const form = await openAddForm(container)

    // stdio в проекте запрещён — форма предлагает только http/sse и объясняет запрет.
    expect(form.textContent).toContain(enDict['projectTab.mcp.httpOnly'])
    expect(form.textContent).not.toContain(enDict['mcp.type.stdio'])

    const nameInput = form.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    await setInputValue(nameInput, 'mine')
    const saveButton = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    )
    await clickEl(saveButton)
    await act(async () => {})

    expect(mocks.addMcpRegistryEntry).toHaveBeenCalledWith({
      name: 'mine',
      config: { type: 'http' },
      origin: 'project',
      projectId: 'p1',
      remoteMode: 'auto',
    })
    // После создания панель перечитывает скоуп и реестр (без ожидания события).
    expect(mocks.getProjectMcp.mock.calls.length).toBeGreaterThan(1)
  })

  it('правка проектной записи уходит PUT без смены скоупа', async () => {
    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-mcp-prj-edit"]'))
    await act(async () => {})

    const nameInput = container.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    const form = nameInput.closest('section')!
    const urlInput = form.querySelector('input[placeholder="http://localhost:8765/mcp"]') as HTMLInputElement
    await setInputValue(urlInput, 'http://z2/mcp')
    const saveButton = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    )
    await clickEl(saveButton)
    await act(async () => {})

    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledWith('e-prj', {
      name: 'prj',
      config: { type: 'http', url: 'http://z2/mcp' },
      remoteMode: 'auto',
    })
  })

  it('удаление проектной записи идёт через подтверждение', async () => {
    const container = await renderTab()
    confirmMock.mockResolvedValueOnce(false)
    await clickEl(container.querySelector('[data-testid="project-mcp-prj-delete"]'))
    await act(async () => {})

    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: enDict['mcp.deleteConfirm'], variant: 'danger' }),
    )
    expect(mocks.deleteMcpRegistryEntry).not.toHaveBeenCalled()

    await clickEl(container.querySelector('[data-testid="project-mcp-prj-delete"]'))
    await act(async () => {})

    expect(mocks.deleteMcpRegistryEntry).toHaveBeenCalledWith('e-prj')
  })

  it('скрытие stdio: MCP_PROJECT_STDIO_FORBIDDEN показывается понятным текстом', async () => {
    // Такой ответ возможен только при обходе формы (запрос мимо UI): код сервера
    // не должен доходить до пользователя машиночитаемой строкой.
    mocks.addMcpRegistryEntry.mockRejectedValueOnce(
      apiError(403, 'MCP_PROJECT_STDIO_FORBIDDEN', 'stdio in project forbidden'),
    )
    const container = await renderTab()
    const form = await openAddForm(container)
    const nameInput = form.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    await setInputValue(nameInput, 'bad')
    const saveButton = [...form.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    )
    await clickEl(saveButton)
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['projectTab.mcp.saveError'].replace(
          '{error}',
          enDict['mcp.error.projectStdioForbidden'],
        ),
        type: 'error',
      }),
    )
  })

  it('без права управления секции и формы нет', async () => {
    useAuthStore.setState({ user: { id: 'u2', username: 'viewer', roles: [] } as never })
    mocks.getProject.mockResolvedValue({ ...PROJECT, members: { u1: 'owner', u2: 'viewer' } })
    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-mcp-add"]')).toBeNull()
  })
})

// PROP-125: серверные MCP-серверы помечаются бейджем «серверный».
describe('ProjectTab — источник MCP-сервера (PROP-125)', () => {
  it('серверный источник из карты sources рисует бейдж, локальный — нет', async () => {
    mocks.getProjectMcp.mockResolvedValue({
      enabled: ['srvB'],
      defaultOn: [],
      knownServers: ['sys', 'srvB'],
      sources: { srvB: 'server', sys: 'local' },
    })

    const container = await renderTab()

    const srvRow = container.querySelector('[data-testid="project-mcp-srvB"]')!
    expect(badgeTexts(srvRow)).toContain(enDict['projectTab.mcp.source.server'])

    const sysRow = container.querySelector('[data-testid="project-mcp-sys"]')!
    expect(badgeTexts(sysRow)).not.toContain(enDict['projectTab.mcp.source.server'])
    // Бейдж скоупа на месте — источник не сломал существующую метку.
    expect(sysRow.textContent).toContain(enDict['projectTab.mcp.originInstance'])
  })

  it('у проекта удалённого мира все серверы серверные', async () => {
    const remoteProject = { ...PROJECT, id: 'remote:p1', origin: 'remote' }
    mocks.getProject.mockResolvedValue(remoteProject)
    mocks.getProjectMcp.mockResolvedValue({
      enabled: [],
      defaultOn: [],
      knownServers: ['sys'],
      sources: {},
    })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'remote:p1', settings: { model: 'm' } }],
    } as never)
    useProjectsStore.setState({ projects: [remoteProject] as never })

    const container = await renderTab()

    const sysRow = container.querySelector('[data-testid="project-mcp-sys"]')!
    expect(sysRow.textContent).toContain(enDict['projectTab.mcp.source.server'])
  })

  it('без карты источников бейдж «серверный» не рисуется', async () => {
    mocks.getProjectMcp.mockResolvedValue({
      enabled: [],
      defaultOn: [],
      knownServers: ['sys', 'srvB'],
    })

    const container = await renderTab()

    expect(badgeTexts(container.querySelector('[data-testid="project-mcp-srvB"]')!))
      .not.toContain(enDict['projectTab.mcp.source.server'])
  })
})

// PROP-145: проектная запись реестра может ссылаться на секрет vault — в списке
// видно только имя секрета (значения в UI нет), а форма отправляет ссылку
// вместе со скоупом проекта.
describe('ProjectTab — ссылки на секрет vault (PROP-145)', () => {
  /** Реестр, где у проектной записи `prj` есть ссылка на секрет проекта. */
  const registryWithSecret = () =>
    REGISTRY.map((entry) =>
      entry.name === 'prj'
        ? {
            ...entry,
            config: {
              ...entry.config,
              auth: { kind: 'secret', secretId: SECRET_PROJECT.id, scope: 'project', projectId: 'p1' },
            },
          }
        : entry,
    )

  /** Открыть форму правки проектной записи и вернуть её секцию. */
  const openEditForm = async (container: HTMLElement): Promise<HTMLElement> => {
    await clickEl(container.querySelector('[data-testid="project-mcp-prj-edit"]'))
    await act(async () => {})
    const nameInput = container.querySelector('input[placeholder="my-server"]') as HTMLInputElement
    expect(nameInput, 'форма проектного сервера').toBeTruthy()
    return nameInput.closest('section')!
  }

  const saveButton = (form: HTMLElement): HTMLButtonElement =>
    [...form.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save') as HTMLButtonElement

  it('секрет показывается полем «Секрет» в «Подробностях» карточки, а не бейджем шапки', async () => {
    mocks.getMcpRegistry.mockResolvedValue({ entries: registryWithSecret() })
    const container = await renderTab()
    await act(async () => {})

    // Метаданные читаются для скоупа самой ссылки — проекта.
    expect(mocks.listSecrets).toHaveBeenCalledWith({ scope: 'project', projectId: 'p1' })
    const row = container.querySelector('[data-testid="project-mcp-prj"]')!
    // В шапке карточки (строка бейджей) секрета больше нет.
    const badgesRow = row.querySelector('[data-testid="project-mcp-prj-badges"]')
    expect(badgesRow?.textContent).not.toContain(SECRET_PROJECT.name)

    const details = row.querySelector(
      '[data-testid="project-mcp-prj-details"]',
    ) as HTMLDetailsElement
    expect(details).toBeTruthy()
    await act(async () => {
      details.querySelector('summary')!.click()
    })
    expect(details.open).toBe(true)

    // Поле «Секрет» с именем секрета (без значения).
    const field = row.querySelector('[data-testid="project-mcp-prj-secret"]')
    expect(field, 'поле секрета в подробностях карточки').not.toBeNull()
    expect(field!.closest('details')).toBe(details)
    const spans = [...field!.querySelectorAll('span')].map((span) => span.textContent)
    expect(spans).toEqual([enDict['projectTab.mcp.secret'], SECRET_PROJECT.name])

    // Значение секрета в подписи появиться не может — только имя.
    expect(container.innerHTML).not.toContain(SECRET_PROJECT.mask)
    // У записи без ссылки поля секрета нет.
    expect(container.querySelector('[data-testid="project-mcp-sys-secret"]')).toBeNull()
  })

  it('сохранение проектной формы уходит с проектной ссылкой на секрет', async () => {
    const container = await renderTab()
    const form = await openEditForm(container)

    await selectOption(
      form.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )
    // Список секретов проекта читается уже после выбора вида авторизации.
    await act(async () => {})
    const secretSelect = form.querySelector('[data-testid="mcp-auth-secret-select"]') as HTMLElement
    expect(secretSelect, 'селектор секретов проекта').not.toBeNull()
    await selectOption(secretSelect, SECRET_PROJECT.name)

    await clickEl(saveButton(form))
    await act(async () => {})

    expect(mocks.updateMcpRegistryEntry).toHaveBeenCalledTimes(1)
    const [id, patch] = mocks.updateMcpRegistryEntry.mock.calls[0]
    expect(id).toBe('e-prj')
    // Проектная запись: ссылка со скоупом проекта — без него сервер отклонил бы
    // её как чужой скоуп (`MCP_SECRET_SCOPE_MISMATCH`).
    expect(patch.config.auth).toEqual({
      kind: 'secret',
      secretId: SECRET_PROJECT.id,
      scope: 'project',
      projectId: 'p1',
    })
  })

  it('MCP_SECRET_SCOPE_MISMATCH показывается понятным текстом', async () => {
    // Ответ возможен при обходе формы (запрос мимо UI): машинный код переводится
    // правилом стора, серверная строка до пользователя не доходит.
    mocks.updateMcpRegistryEntry.mockRejectedValueOnce(
      apiError(403, 'MCP_SECRET_SCOPE_MISMATCH', 'secret scope mismatch'),
    )
    const container = await renderTab()
    const form = await openEditForm(container)
    await clickEl(saveButton(form))
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['projectTab.mcp.saveError'].replace(
          '{error}',
          enDict['mcp.auth.error.scopeMismatch'],
        ),
        type: 'error',
      }),
    )
  })
})

// PROP-145: собственной модалки у секретов больше нет, а отдельного блока
// «Секреты» в панели проекта тоже нет — секреты живут во вкладке «Секреты».
describe('ProjectTab — секреты проекта в правой панели (PROP-145)', () => {
  it('блока секретов в панели проекта нет', async () => {
    useUIStore.setState({ rightPanelTab: 'project' })
    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-secrets-block"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-secrets-open"]')).toBeNull()
    expect(container.textContent).not.toContain(enDict['projectTab.secrets.title'])
  })
})

/** Установить значение в React-инпут (native setter + input event). */
const setInputValue = async (el: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const clickEl = async (el: Element | null | undefined) => {
  expect(el, 'элемент для клика не найден').toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}

/** Открыть Base UI select и кликнуть опцию по подписи (опции рендерятся в portal). */
const selectOption = async (trigger: HTMLElement, label: string): Promise<void> => {
  expect(trigger, `триггер селекта для «${label}»`).toBeTruthy()
  await act(async () => {
    trigger.click()
  })
  const allOptions = [...document.body.querySelectorAll('[role="option"]')]
  const option = allOptions.find((o) => o.textContent?.trim().startsWith(label)) as
    | HTMLElement
    | undefined
  expect(option, `опция «${label}»`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
}

const apiError = (status: number, code: string, message = 'error'): Error =>
  Object.assign(new Error(message), { status, code })

/** Уход фокуса с поля — триггер автосохранения рабочего каталога. */
const blurEl = async (el: HTMLInputElement) => {
  await act(async () => {
    el.focus()
    el.blur()
  })
  await act(async () => {})
}

/**
 * Тексты бейджей строки — точное сравнение, а не подстрока: бейдж источника
 * «server» — подстрока более длинных подписей, поэтому проверка вхождения в
 * `textContent` дала бы ложное срабатывание.
 */
const badgeTexts = (row: Element): string[] =>
  [...row.querySelectorAll('span')].map((span) => span.textContent?.trim() ?? '')

describe('ProjectTab — рабочий каталог (ADR-075)', () => {
  it('сохраняет введённый путь через PUT /projects/:id', async () => {
    const container = await renderTab()
    const input = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    expect(input).not.toBeNull()

    await setInputValue(input, '/home/user/ws')
    await blurEl(input)

    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      workspace: '/home/user/ws',
      confirmOutsideRoot: false,
    })
  })

  it('кнопка «Выбрать» открывает DirectoryPickerDialog по synthApi', async () => {
    const container = await renderTab()
    await clickEl(container.querySelector('[data-testid="project-workspace-browse"]'))
    await act(async () => {})

    expect(mocks.getWorkspaceRoot).toHaveBeenCalled()
    expect(document.body.querySelector('[data-testid="workspace-select-current"]')).not.toBeNull()
  })

  it('409 вне корня → ConfirmDialog → повтор с confirmOutsideRoot', async () => {
    mocks.updateProject
      .mockRejectedValueOnce(apiError(409, 'WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED', 'confirm'))
      .mockResolvedValueOnce({ ...PROJECT, workspace: '/outside/ws' })

    const container = await renderTab()
    const input = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    await setInputValue(input, '/outside/ws')
    await blurEl(input)

    expect(mocks.updateProject).toHaveBeenNthCalledWith(1, 'p1', {
      workspace: '/outside/ws',
      confirmOutsideRoot: false,
    })

    const dialog = [...document.body.querySelectorAll('[data-slot="dialog-content"]')].find(
      (d) => d.textContent?.includes('Create outside workspace root?'),
    )
    expect(dialog, 'нет ConfirmDialog вне корня').toBeTruthy()
    const confirmButton = [...dialog!.querySelectorAll('button')].find((b) => b.textContent === 'Confirm')
    await clickEl(confirmButton)
    await act(async () => {})

    expect(mocks.updateProject).toHaveBeenNthCalledWith(2, 'p1', {
      workspace: '/outside/ws',
      confirmOutsideRoot: true,
    })
  })

  it('403 (deny-политика) показывается ошибкой без повтора', async () => {
    mocks.updateProject.mockRejectedValueOnce(apiError(403, 'WORKSPACE_OUTSIDE_ROOT_DENIED', 'denied'))

    const container = await renderTab()
    const input = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    await setInputValue(input, '/outside/ws')
    await blurEl(input)

    expect(mocks.updateProject).toHaveBeenCalledTimes(1)
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('denied by policy'), type: 'error' }),
    )
  })

  it('managed-развёртывание — поле read-only, кнопки скрыты', async () => {
    useAuthStore.setState({ deployment: 'managed' } as never)
    const container = await renderTab()
    const input = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    expect(input.readOnly).toBe(true)
    expect(container.querySelector('[data-testid="project-workspace-browse"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-workspace-save"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-workspace-readonly"]')).not.toBeNull()
  })

  it('remote-проект — поле read-only, кнопки скрыты', async () => {
    mocks.getProject.mockResolvedValue({ ...PROJECT, origin: 'remote', id: 'remote:p1' })
    const container = await renderTab()
    const input = container.querySelector('[data-testid="project-workspace-input"]') as HTMLInputElement
    expect(input.readOnly).toBe(true)
    expect(container.querySelector('[data-testid="project-workspace-browse"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-workspace-save"]')).toBeNull()
  })
})

// Режим выделенного проекта: сессии нет — панель показывает проект,
// сессионные блоки (worktree) скрыты.
describe('ProjectTab — выделенный проект (без сессии)', () => {
  beforeEach(() => {
    useUIStore.setState({
      selectedProjectId: 'p1',
      activeCenterTabId: null,
      centerTabs: [],
    })
  })

  it('проект грузится и показывается', async () => {
    const container = await renderTab()

    expect(mocks.getProject).toHaveBeenCalledWith('p1')
    expect(container.querySelector('[data-testid="project-edit-trigger"]')!.textContent).toContain('P')
    // План, инварианты, рабочий каталог, доступ, MCP и скиллы — на месте.
    expect(container.querySelector('[data-testid="project-workspace-input"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-list"]')).not.toBeNull()
  })

  it('сессионных блоков нет: worktree скрыт, ToDo недоступен', async () => {
    const container = await renderTab()

    // Worktree — сессионная сущность (привязка к сессии) — блока нет.
    expect(container.querySelector('[data-testid="project-worktrees"]')).toBeNull()
    // Право правки ToDo — отдельная ось (write-доступ к сессии): сессии нет.
    expect(container.textContent).not.toContain('Todos')
  })

  it('сессии нет и проекта нет — честное пустое состояние', async () => {
    useUIStore.setState({ selectedProjectId: null, activeCenterTabId: null, centerTabs: [] })
    const container = await renderTab()

    expect(container.textContent).toContain(enDict['rightPanel.params.noSessions'])
    expect(mocks.getProject).not.toHaveBeenCalled()
  })
})

describe('ProjectTab — порядок секций', () => {  it('«План проекта» расположен выше «Рабочий каталог»', async () => {
    const container = await renderTab()
    const sectionByTitle = (title: string): HTMLElement | undefined =>
      [...container.querySelectorAll('div')].find(
        (d) => d.firstElementChild?.textContent?.trim() === title,
      ) as HTMLElement | undefined

    const plan = sectionByTitle('Project plan')
    const workspace = sectionByTitle('Working directory')
    expect(plan, 'секция «План проекта»').toBeTruthy()
    expect(workspace, 'секция «Рабочий каталог»').toBeTruthy()
    expect(
      plan!.compareDocumentPosition(workspace!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })
})

describe('ProjectTab — клик по имени/иконке открывает центральный диалог', () => {
  const findFieldRow = (container: HTMLElement, label: string): HTMLElement | undefined => {
    const labelSpan = [...container.querySelectorAll('span')].find((s) => s.textContent === label)
    return labelSpan?.parentElement as HTMLElement | undefined
  }

  it('триггер встроен в строку «Имя» верхней секции, отдельной секции пикера нет', async () => {
    const container = await renderTab()
    const nameRow = findFieldRow(container, 'Name')
    expect(nameRow, 'строка «Имя»').toBeTruthy()
    expect(
      nameRow!.querySelector('[data-testid="project-edit-trigger"]'),
      'триггер редактирования в строке «Имя»',
    ).not.toBeNull()

    const iconColorSection = [...container.querySelectorAll('div')].find(
      (d) => d.firstElementChild?.textContent?.trim() === 'Icon & color',
    )
    expect(iconColorSection, 'отдельная секция «Иконка и цвет»').toBeUndefined()
  })

  it('клик открывает EntityEditDialog с данными проекта и не дёргает API напрямую', async () => {
    const container = await renderTab()
    const trigger = container.querySelector('[data-testid="project-edit-trigger"]') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    await act(async () => { trigger.click() })

    expect(useEntityEditStore.getState().target).toMatchObject({
      kind: 'project',
      id: 'p1',
      name: 'P',
    })
    expect(mocks.updateProject).not.toHaveBeenCalled()
  })

  // Регресс: сохранение в EntityEditDialog обновляет стор (`updateProjectInList`),
  // но локальная копия ProjectTab раньше оставалась старой — вкладка показывала
  // прежнее имя.
  it('обновление проекта в сторе обновляет имя на вкладке', async () => {
    const container = await renderTab()
    expect(container.querySelector('[data-testid="project-edit-trigger"]')!.textContent).toContain('P')

    await act(async () => {
      useProjectsStore.getState().updateProjectInList({
        ...PROJECT,
        name: 'Renamed project',
        updated_at: '2026-01-02T00:00:00.000Z',
      })
    })
    await act(async () => {})

    expect(container.querySelector('[data-testid="project-edit-trigger"]')!.textContent).toContain('Renamed project')
  })
})

describe('ProjectTab — гибрид и отказы загрузки (MCP)', () => {
  it('реестр MCP недоступен, скоуп проекта успешен → блок из knownServers, без вечной загрузки', async () => {
    mocks.getMcpRegistry.mockRejectedValue(apiError(404, 'NOT_FOUND', 'no registry'))
    const container = await renderTab()

    expect(mocks.getProjectMcp).toHaveBeenCalledWith('p1')
    expect(container.querySelector('[data-testid="project-mcp-list"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-srvB"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-error"]')).toBeNull()
    // Бейдж скоупа без записи реестра не рисуется (строка есть, метки нет).
    const sysRow = container.querySelector('[data-testid="project-mcp-sys"]')
    expect(sysRow).not.toBeNull()
    expect(sysRow!.textContent).not.toContain(enDict['projectTab.mcp.originInstance'])
  })

  it('скоуп MCP недоступен → честное пустое состояние, не «loading»', async () => {
    mocks.getProjectMcp.mockRejectedValue(apiError(502, 'REMOTE_UNAVAILABLE'))
    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-mcp-error"]')?.textContent)
      .toContain(enDict['projectTab.mcp.loadError'])
    expect(container.textContent).not.toContain(enDict['common.loading'])
  })

  // Регресс: локальные проекты создаёт core с `owner_id: 'local'`, а UI в
  // гибриде авторизуется серверной личностью (`u1`). Сравнение id скрывало
  // доступное действие — блоки MCP/скиллов не рендерились вовсе.
  it('standalone/гибрид: локальный проект управляем единственной личностью инстанса', async () => {
    const localProject = { ...PROJECT, id: 'p1', origin: 'local', owner_id: 'local', members: {} }
    mocks.getProject.mockResolvedValue(localProject)
    useAuthStore.setState({
      user: { id: 'u1', username: 'someone', roles: [] },
      deployment: 'standalone',
    } as never)
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: { model: 'm' } }],
    } as never)
    useProjectsStore.setState({ projects: [localProject] as never })

    const container = await renderTab()

    expect(mocks.getProjectMcp).toHaveBeenCalledWith('p1')
    expect(container.querySelector('[data-testid="project-mcp-list"]')).not.toBeNull()
  })

  // Managed не меняется: id реальные, RBAC строгий — чужой проект не управляем.
  it('managed: локальный по origin проект с чужим owner не раскрывает скоупы', async () => {
    const localProject = { ...PROJECT, id: 'p1', origin: 'local', owner_id: 'local', members: {} }
    mocks.getProject.mockResolvedValue(localProject)
    useAuthStore.setState({
      user: { id: 'u1', username: 'someone', roles: [] },
      deployment: 'managed',
    } as never)
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'p1', settings: { model: 'm' } }],
    } as never)
    useProjectsStore.setState({ projects: [localProject] as never })

    const container = await renderTab()

    expect(mocks.getProjectMcp).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="project-mcp-list"]')).toBeNull()
  })

  it('remote-проект: MCP/скиллы загружаются без projectTab.loadError', async () => {
    const remoteProject = {
      ...PROJECT,
      id: 'remote:p1',
      origin: 'remote',
    }
    mocks.getProject.mockResolvedValue(remoteProject)
    mocks.getProjectSkills.mockResolvedValue({
      project_id: 'remote:p1',
      skills: [],
      enabled: [],
      defaultOn: [],
    })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'remote:p1', settings: { model: 'm' } }],
    } as never)
    useProjectsStore.setState({ projects: [remoteProject] as never })

    const container = await renderTab()

    expect(mocks.getProjectMcp).toHaveBeenCalledWith('remote:p1')
    expect(container.querySelector('[data-testid="project-mcp-list"]')).not.toBeNull()
    expect(mocks.notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['projectTab.loadError'] }),
    )
  })
})

// PROP-135 Ф6a/6b-2a: профиль исполнения проекта и потолок профилей.
describe('ProjectTab — профиль исполнения проекта (PROP-135 Ф6a)', () => {
  function profileSelect(container: HTMLElement): HTMLSelectElement {
    return container.querySelector('[data-testid="project-executor-profile"]') as HTMLSelectElement
  }

  function allowedCheckbox(container: HTMLElement, name: string): HTMLInputElement {
    return container.querySelector(
      `[data-testid="project-executor-allowed-${name}"]`,
    ) as HTMLInputElement
  }

  async function setSelectValue(select: HTMLSelectElement, value: string): Promise<void> {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(select, value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('опции из каталога профилей + пункт «По умолчанию»', async () => {
    const container = await renderTab()

    expect(mocks.getExecutionProfiles).toHaveBeenCalled()
    const select = profileSelect(container)
    const values = [...select.options].map((option) => option.value)
    expect(values).toEqual(['', 'default', 'devops'])
    expect(select.options[0]?.textContent).toContain('Default (default)')
  })

  it('потолок не задан — отмечен весь каталог, селект доступен', async () => {
    const noCeilings = { ...PROJECT, executor: undefined }
    mocks.getProject.mockResolvedValue(noCeilings)
    useProjectsStore.setState({ projects: [noCeilings] as never })
    const container = await renderTab()

    expect(allowedCheckbox(container, 'devops').checked).toBe(true)
    expect(profileSelect(container).disabled).toBe(false)
  })

  it('автосохранение: выбор профиля и списка → PUT /projects/:id (без кнопки «Сохранить»)', async () => {
    const saved = {
      ...PROJECT,
      executor: { profile: 'devops', allowedProfiles: ['devops'] },
    }
    mocks.updateProject.mockResolvedValue(saved)

    const container = await renderTab()
    // Кнопки «Сохранить» больше нет — настройки сохраняются сами.
    expect(container.querySelector('[data-testid="project-executor-save"]')).toBeNull()

    // Пустой список = профилей нет → селект профиля заблокирован.
    expect(profileSelect(container).disabled).toBe(true)

    // Сначала профиль в списке разрешённых — селект разблокирован.
    await act(async () => {
      allowedCheckbox(container, 'devops').click()
    })
    expect(profileSelect(container).disabled).toBe(false)
    await setSelectValue(profileSelect(container), 'devops')
    await act(async () => {})

    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      executor: {
        profile: 'devops',
        allowedProfiles: ['devops'],
        browserProfile: null,
        allowedBrowserProfiles: [],
      },
    })
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['panel.saved'], type: 'success' }),
    )
    // Сохранённые значения приходят в проект (селект и чекбокс отражают ответ).
    expect(profileSelect(container).value).toBe('devops')
    expect(allowedCheckbox(container, 'devops').checked).toBe(true)
  })

  it('список разрешённых сохраняется с задержкой (debounce ~500 мс)', async () => {
    const saved = {
      ...PROJECT,
      executor: { allowedProfiles: ['devops'] },
    }
    mocks.updateProject.mockResolvedValue(saved)

    const container = await renderTab()
    await act(async () => {
      allowedCheckbox(container, 'devops').click()
    })
    // Сразу после правки запрос ещё не ушёл (debounce).
    expect(mocks.updateProject).not.toHaveBeenCalled()

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700))
    })

    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      executor: {
        profile: null,
        allowedProfiles: ['devops'],
        browserProfile: null,
        allowedBrowserProfiles: [],
      },
    })
  })

  it('«Сбросить» возвращает значения к сохранённым (данные не чистит)', async () => {
    const withExecutor = {
      ...PROJECT,
      executor: { profile: 'devops', allowedProfiles: ['devops'] },
    }
    mocks.getProject.mockResolvedValue(withExecutor)
    useProjectsStore.setState({ projects: [withExecutor] as never })
    mocks.updateProject.mockResolvedValue(withExecutor)

    const container = await renderTab()
    expect(profileSelect(container).value).toBe('devops')

    // Правка списка (отложенное сохранение) → «Сбросить» возвращает старое.
    await act(async () => {
      allowedCheckbox(container, 'devops').click()
    })
    expect(allowedCheckbox(container, 'devops').checked).toBe(false)

    await act(async () => {
      ;(container.querySelector('[data-testid="project-executor-reset"]') as HTMLButtonElement).click()
    })
    expect(allowedCheckbox(container, 'devops').checked).toBe(true)
    expect(profileSelect(container).value).toBe('devops')
  })

  it('EDITOR видит только чтение: контролы недоступны, сохранения нет', async () => {
    useAuthStore.setState({ user: { id: 'u2', username: 'editor', roles: [] } as never })
    const editorProject = {
      ...PROJECT,
      members: { u1: 'owner', u2: 'editor' },
      executor: { profile: 'devops', allowedProfiles: ['devops'] },
    }
    mocks.getProject.mockResolvedValue(editorProject)
    useProjectsStore.setState({ projects: [editorProject] as never })

    const container = await renderTab()

    expect(profileSelect(container).disabled).toBe(true)
    expect(allowedCheckbox(container, 'devops').disabled).toBe(true)
    expect(container.querySelector('[data-testid="project-executor-save"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-executor-reset"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-executor-readonly"]')).not.toBeNull()
    // Каталог профилей не запрашивается: чтение `/execution/profiles` — ADMIN/LEAD.
    expect(mocks.getExecutionProfiles).not.toHaveBeenCalled()
  })

  it('браузерный блок: селект и потолок сохраняются отдельными полями', async () => {
    const saved = {
      ...PROJECT,
      executor: { browserProfile: 'browser-full', allowedBrowserProfiles: ['browser-full'] },
    }
    mocks.updateProject.mockResolvedValue(saved)

    const container = await renderTab()
    const browserSelect = container.querySelector(
      '[data-testid="project-browser-profile-select"]',
    ) as HTMLSelectElement
    expect([...browserSelect.options].map((o) => o.value)).toEqual(['', 'browser', 'browser-full'])

    // Сначала профиль в списке разрешённых (селект заблокирован при пустом).
    await act(async () => {
      ;(container.querySelector(
        '[data-testid="project-browser-allowed-browser-full"]',
      ) as HTMLInputElement).click()
    })
    await setSelectValue(browserSelect, 'browser-full')
    await act(async () => {})

    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      executor: {
        profile: null,
        allowedProfiles: [],
        browserProfile: 'browser-full',
        allowedBrowserProfiles: ['browser-full'],
      },
    })
    expect(browserSelect.value).toBe('browser-full')
  })

  it('браузерный блок показывает сохранённые значения; «Сбросить» их возвращает', async () => {
    const withBrowser = {
      ...PROJECT,
      executor: { browserProfile: 'browser-full', allowedBrowserProfiles: ['browser-full'] },
    }
    mocks.getProject.mockResolvedValue(withBrowser)
    useProjectsStore.setState({ projects: [withBrowser] as never })
    mocks.updateProject.mockResolvedValue(PROJECT)

    const container = await renderTab()
    expect(
      (container.querySelector('[data-testid="project-browser-profile-select"]') as HTMLSelectElement).value,
    ).toBe('browser-full')

    // Правка списка → «Сбросить» возвращает сохранённые значения.
    await act(async () => {
      ;(container.querySelector(
        '[data-testid="project-browser-allowed-browser-full"]',
      ) as HTMLInputElement).click()
    })
    await act(async () => {
      ;(container.querySelector('[data-testid="project-executor-reset"]') as HTMLButtonElement).click()
    })
    expect(
      (container.querySelector('[data-testid="project-browser-profile-select"]') as HTMLSelectElement).value,
    ).toBe('browser-full')
  })

  it('inline: профили не применимы — пояснение вместо селекторов, сохранения нет', async () => {
    mocks.getExecutionProfiles.mockResolvedValue({
      provider: 'inline',
      pooling: 'instance',
      defaultProfile: 'default',
      profiles: [],
      details: [],
    })

    const container = await renderTab()

    expect(
      container.querySelector('[data-testid="project-executor-not-applicable"]')!.textContent,
    ).toContain(enDict['projectTab.executor.notApplicable'])
    expect(container.querySelector('[data-testid="project-executor-profile"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-executor-allowed"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-browser-profile-select"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-executor-save"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-executor-reset"]')).toBeNull()
    expect(mocks.updateProject).not.toHaveBeenCalled()
  })

  it('ошибка загрузки профилей не блокирует вкладку: показан текущий выбор', async () => {
    mocks.getExecutionProfiles.mockRejectedValue(new Error('boom'))
    const withExecutor = { ...PROJECT, executor: { profile: 'devops' } }
    mocks.getProject.mockResolvedValue(withExecutor)
    useProjectsStore.setState({ projects: [withExecutor] as never })

    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-executor"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-executor-profiles-error"]')).not.toBeNull()
    expect(profileSelect(container).value).toBe('devops')
    expect([...profileSelect(container).options].map((o) => o.value)).toEqual(['', 'devops'])
  })
})

describe('ProjectTab — пагинация MCP-скоупа проекта', () => {
  it('список серверов проекта листается китовым футером (порция 20)', async () => {
    const knownServers = Array.from({ length: 25 }, (_, i) => `srv-${i + 1}`)
    mocks.getProjectMcp.mockResolvedValue({
      enabled: [],
      defaultOn: [],
      knownServers,
    })
    mocks.updateProjectMcp.mockResolvedValue({ enabled: [], defaultOn: [], knownServers })
    const container = await renderTab()

    expect(container.querySelector('[data-testid="project-mcp-srv-20"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-srv-21"]')).toBeNull()
    expect(container.querySelector('[data-testid="project-mcp-footer"]')).not.toBeNull()
    const more = container.querySelector('[data-testid="project-mcp-more"]') as HTMLButtonElement
    const all = container.querySelector('[data-testid="project-mcp-all"]') as HTMLButtonElement
    expect(more.textContent).toContain('5')
    expect(all.textContent).toContain('25')

    await act(async () => {
      more.click()
    })
    expect(container.querySelector('[data-testid="project-mcp-srv-25"]')).not.toBeNull()
  })
})
