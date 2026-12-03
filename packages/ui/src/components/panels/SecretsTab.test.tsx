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
  listSecrets: vi.fn(),
  // Блок «Секреты сессии» ходит в свой маршрут — без него вкладка падает.
  getSessionSecrets: vi.fn(),
  getSecret: vi.fn(),
  createSecret: vi.fn(),
  patchSecret: vi.fn(),
  rotateSecret: vi.fn(),
  deleteSecret: vi.fn(),
  getSecretRefs: vi.fn(),
  getSecretsStatus: vi.fn(),
  rotateMasterKey: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/synthApi'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { useUIStore } from '@/stores/useUIStore'
import { SecretsTab } from './SecretsTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Значение, которое вводится в поле и **не должно** попасть в DOM. */
const SECRET_VALUE = 'project-secret-value-42'

const PROJECT_OWNER = {
  id: 'p1',
  name: 'Alpha project',
  owner_id: 'u1',
  members: { u1: 'owner' },
  origin: 'local',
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

/** Проект, где пользователь `u1` только читает (VIEWER → без мутаций). */
const PROJECT_VIEWER = {
  ...PROJECT_OWNER,
  id: 'p2',
  name: 'Beta project',
  owner_id: 'u9',
  members: { u9: 'owner', u1: 'viewer' },
}

function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_p1',
    name: 'proj-token',
    scope: 'project',
    projectId: 'p1',
    kind: 'token',
    createdBy: 'u1',
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    mask: 'mask:0123456789abcdef',
    hasRefresh: false,
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  }
}

/** Серверное состояние теста: списки скоупов меняются мутациями. */
const server = {
  projects: {} as Record<string, VaultSecretMeta[]>,
  created: 0,
}

function page(secrets: VaultSecretMeta[]) {
  return { secrets, total: secrets.length, offset: 0, limit: 100, next_offset: null }
}

function setUser(roles: string[], deployment: 'managed' | 'standalone' = 'managed') {
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles },
    deployment,
    isAuthenticated: true,
  } as never)
}

const clickTestId = async (testId: string, scope: ParentNode = document.body) => {
  const el = scope.querySelector(`[data-testid="${testId}"]`)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

async function setInputValue(testId: string, value: string) {
  const el = document.body.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Выбор значения в выпадающем списке (фильтр по виду) — событие `change`. */
async function setSelectValue(testId: string, value: string) {
  const el = document.body.querySelector(`[data-testid="${testId}"]`) as HTMLSelectElement | null
  expect(el, `список ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await act(async () => {})
}

/** Контекст: активная сессия `s1` (её проект — `projectId`, `null` — без проекта). */
function renderTab(projectId: string | null = 'p1'): Promise<HTMLElement> {
  useUIStore.setState({
    rightPanelTab: 'secrets',
    selectedProjectId: null,
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: projectId, settings: { model: 'm' } }],
  } as never)

  return (async () => {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(
        <I18nProvider>
          <TooltipProvider>
            <SecretsTab />
          </TooltipProvider>
        </I18nProvider>,
      )
    })
    await act(async () => {})
    await act(async () => {})
    return container
  })()
}

beforeEach(() => {
  vi.clearAllMocks()
  server.projects = { p1: [meta()], p2: [] }
  server.created = 0

  useSecretsStore.setState({
    items: {},
    refs: {},
    loading: {},
    error: {},
    status: null,
    statusLoading: false,
    statusError: null,
    revision: 0,
  })
  useProjectsStore.setState({
    projects: [PROJECT_OWNER, PROJECT_VIEWER] as never,
    loading: false,
    error: null,
  })
  setUser(['USER'])

  mocks.listSecrets.mockImplementation(async (ref: { projectId: string | null }) =>
    page(server.projects[ref.projectId ?? ''] ?? []),
  )
  mocks.getSessionSecrets.mockResolvedValue({ sessionId: 's1', placeholders: [], secrets: {} })
  mocks.getSecretRefs.mockResolvedValue([])
  mocks.createSecret.mockImplementation(async (input: SecretCreateInput) => {
    server.created += 1
    const created = meta({
      id: `sec_new_${server.created}`,
      name: input.name,
      kind: input.kind,
      mask: 'mask:created0000000000',
      revealable: input.kind !== 'hash',
    })
    ;(server.projects[input.project_id ?? ''] ??= []).push(created)
    return created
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

/**
 * PROP-145: вкладка «Секреты» правой панели — три блока «Сессия → Проект →
 * Инстанс».
 *
 * Проверяется контракт вкладки: скоуп проекта — проект сессии (без выбора
 * проекта), создание уходит `scope: 'project'` с `project_id`, форма инлайн
 * (модальных окон нет), мутации — только при праве редактирования проекта,
 * значение write-only (в DOM попадает только маска). Блок инстанса рисуется и
 * читается только у ролей с правом чтения инстанс-скоупа.
 */
describe('SecretsTab — секреты проекта (PROP-145)', () => {
  it('показывает секреты проекта сессии с подписью проекта', async () => {
    const container = await renderTab('p1')

    expect(mocks.listSecrets).toHaveBeenCalledWith({ scope: 'project', projectId: 'p1' })
    expect(container.querySelector('[data-testid="secrets-panel-title"]')!.textContent).toBe(
      enDict['secrets.panel.projectTitle'].replace('{name}', PROJECT_OWNER.name),
    )
    // Карточка: имя, вид и маска — значения в метаданных нет по определению.
    const card = container.querySelector('[data-testid="secrets-panel-proj-token"]')
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('mask:0123456789abcdef')
  })

  it('сессия без проекта — пустое состояние и подсказка про секреты инстанса', async () => {
    const container = await renderTab(null)

    const empty = container.querySelector('[data-testid="secrets-panel-no-project"]')
    expect(empty).toBeTruthy()
    expect(empty!.textContent).toContain(enDict['secrets.panel.noProject'])
    expect(empty!.textContent).toContain(enDict['secrets.panel.instanceHint'])
    // Скоуп не читается: проекта нет.
    expect(mocks.listSecrets).not.toHaveBeenCalled()
  })

  it('у проекта нет секретов — своё пустое состояние', async () => {
    const container = await renderTab('p2')

    const empty = container.querySelector('[data-testid="secrets-panel-empty"]')
    expect(empty!.textContent).toContain(enDict['secrets.panel.projectEmpty'])
  })

  it('владелец проекта создаёт секрет: POST со scope:project и project_id', async () => {
    const container = await renderTab('p1')

    await clickTestId('secrets-panel-add', container)
    await setInputValue('secrets-panel-create-form-name', 'new-project-secret')
    await setInputValue('secrets-panel-create-form-value', SECRET_VALUE)
    await clickTestId('secrets-panel-create-form-submit')
    await act(async () => {})

    expect(mocks.createSecret).toHaveBeenCalledTimes(1)
    const payload = mocks.createSecret.mock.calls[0]![0] as SecretCreateInput
    expect(payload).toMatchObject({
      name: 'new-project-secret',
      scope: 'project',
      project_id: 'p1',
      value: SECRET_VALUE,
    })

    // В DOM попадает только маска, значения нет.
    const card = container.querySelector('[data-testid="secrets-panel-new-project-secret"]')
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('mask:created0000000000')
    expect(container.innerHTML).not.toContain(SECRET_VALUE)
  })

  it('форма инлайн: диалог и портал не создаются', async () => {
    const container = await renderTab('p1')

    // До открытия формы диалогов нет и модального тест-id тоже.
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await clickTestId('secrets-panel-add', container)

    // Форма развернулась в самой панели, а не в портале.
    const form = container.querySelector('[data-testid="secrets-panel-create-form"]')
    expect(form).toBeTruthy()
    expect(form!.closest('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    expect(document.querySelector('[data-testid="secrets-modal"]')).toBeNull()
  })

  it('VIEWER проекта видит секреты, но без кнопок мутаций', async () => {
    setUser(['USER'])
    // Сессия в проекте p2, где пользователь u1 — viewer.
    const container = await renderTab('p2')
    expect(container.querySelector('[data-testid="secrets-panel"]')).toBeTruthy()

    expect(container.querySelector('[data-testid="secrets-panel-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-panel-readonly"]')!.textContent).toBe(
      enDict['secrets.readonlyNotice'],
    )
  })

  it('VIEWER чужого проекта не получает и действий у карточки', async () => {
    setUser(['USER'])
    server.projects.p2 = [meta({ id: 'sec_p2', name: 'p2-token', projectId: 'p2' })]
    const container = await renderTab('p2')

    expect(container.querySelector('[data-testid="secrets-panel-p2-token"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-p2-token-rotate"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-panel-p2-token-edit"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-panel-p2-token-delete"]')).toBeNull()
  })

  it('AUDITOR — только чтение даже в своём проекте', async () => {
    // AUDITOR — сквозная роль аудита: чтение есть, мутаций нет (server-side тоже).
    setUser(['AUDITOR', 'USER'])
    const container = await renderTab('p2')

    expect(container.querySelector('[data-testid="secrets-panel-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-panel-readonly"]')).toBeTruthy()
  })

  it('ADMIN редактирует секреты любого проекта', async () => {
    setUser(['ADMIN'])
    const container = await renderTab('p2')

    expect(container.querySelector('[data-testid="secrets-panel-add"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-readonly"]')).toBeNull()
  })

  /**
   * PROP-145 (фаза 5e): вид записи — неизменяемый признак, поэтому фильтр
   * чисто клиентский и сочетается с поиском (оба условия применяются вместе).
   */
  it('фильтр по виду отсеивает записи другого вида и сбрасывается', async () => {
    server.projects.p1 = [meta(), meta({ id: 'sec_pem', name: 'proj-pem', kind: 'pem' })]
    const container = await renderTab('p1')

    expect(container.querySelector('[data-testid="secrets-panel-proj-token"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-proj-pem"]')).toBeTruthy()

    await setSelectValue('secrets-panel-kind-filter', 'pem')
    expect(container.querySelector('[data-testid="secrets-panel-proj-pem"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-proj-token"]')).toBeNull()

    // Сброс возвращает весь список проекта.
    await clickTestId('secrets-panel-filters-reset', container)
    expect(container.querySelector('[data-testid="secrets-panel-proj-token"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-proj-pem"]')).toBeTruthy()
  })

  it('ADMIN видит три блока: сессия, проект, инстанс', async () => {
    setUser(['ADMIN'])
    const container = await renderTab('p1')

    expect(container.querySelector('[data-testid="secrets-panel-session"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-project"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-instance"]')).toBeTruthy()
    // Инстанс-скоуп действительно читается (ADMIN — сквозная роль vault).
    expect(mocks.listSecrets).toHaveBeenCalledWith({ scope: 'instance', projectId: null })
  })

  it('USER не видит блок инстанса, и инстанс-скоуп не читается', async () => {
    setUser(['USER'])
    const container = await renderTab('p1')

    expect(container.querySelector('[data-testid="secrets-panel-session"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-panel-instance"]')).toBeNull()
    const scopes = mocks.listSecrets.mock.calls.map(
      (call) => (call[0] as { scope: string }).scope,
    )
    expect(scopes).not.toContain('instance')
  })

  it('блок сессии показывает плейсхолдеры из ответа', async () => {
    mocks.getSessionSecrets.mockResolvedValue({
      sessionId: 's1',
      placeholders: [{ placeholder: '⟦SYNTH_SECRET_1⟧', source: 'legacy' }],
      secrets: { '⟦SYNTH_SECRET_1⟧': '•••' },
    })
    const container = await renderTab('p1')

    const row = container.querySelector('[data-testid="secrets-session-row"]')
    expect(row).toBeTruthy()
    expect(row!.getAttribute('data-placeholder')).toBe('⟦SYNTH_SECRET_1⟧')
    expect(row!.textContent).toContain('•••')
  })

  it('сессия без проекта: блок проекта — подсказка, блок сессии работает', async () => {
    mocks.getSessionSecrets.mockResolvedValue({
      sessionId: 's1',
      placeholders: [{ placeholder: '⟦SYNTH_SECRET_7⟧', source: 'legacy' }],
      secrets: {},
    })
    const container = await renderTab(null)

    expect(container.querySelector('[data-testid="secrets-panel-no-project"]')).toBeTruthy()
    // У блока сессии своя сессия — отсутствие проекта ему не мешает.
    expect(container.querySelector('[data-testid="secrets-session-row"]')).toBeTruthy()
  })

  it('фильтр по виду без совпадений — отдельный текст, а не «секретов нет»', async () => {
    server.projects.p1 = [meta()]
    const container = await renderTab('p1')

    await setSelectValue('secrets-panel-kind-filter', 'hash')

    expect(container.querySelector('[data-testid="secrets-panel-no-matches"]')!.textContent).toBe(
      enDict['secrets.searchEmpty'],
    )
    // «Секретов нет» — другое состояние: список проекта не пуст.
    expect(container.querySelector('[data-testid="secrets-panel-empty"]')).toBeNull()
  })
})
