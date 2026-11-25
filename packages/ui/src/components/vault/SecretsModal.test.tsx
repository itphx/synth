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
  getSecret: vi.fn(),
  createSecret: vi.fn(),
  patchSecret: vi.fn(),
  rotateSecret: vi.fn(),
  deleteSecret: vi.fn(),
  getSecretRefs: vi.fn(),
  getSecretsStatus: vi.fn(),
  rotateMasterKey: vi.fn(),
  getProjectsPage: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { SecretsModal } from './SecretsModal'
import type { VaultSecretMeta } from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Значение, которое вводится в поле и **не должно** попасть в DOM/консоль. */
const SECRET_VALUE = 'super-secret-value-42'
const ROTATED_VALUE = 'rotated-secret-value-77'

const PROJECT_A = {
  id: 'p1',
  name: 'Alpha project',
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

/** Проект, где пользователь `u1` только читает (VIEWER → без мутаций). */
const PROJECT_B = {
  ...PROJECT_A,
  id: 'p2',
  name: 'Beta project',
  owner_id: 'u9',
  members: { u9: 'owner', u1: 'viewer' },
}

function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_i1',
    name: 'gitverse',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: 'u1',
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    mask: 'mask:0123456789abcdef',
    hasRefresh: false,
    revealable: true,
    ...overrides,
  }
}

/** Серверное состояние теста: списки скоупов меняются мутациями. */
const server = {
  instance: [] as VaultSecretMeta[],
  projects: {} as Record<string, VaultSecretMeta[]>,
  refs: {} as Record<string, Array<{ kind: 'mcp'; name: string; scopeId: string | null; origin: string }>>,
  created: 0,
}

function page(secrets: VaultSecretMeta[]) {
  return { secrets, total: secrets.length, offset: 0, limit: 100, next_offset: null }
}

function findSecret(scope: 'instance' | 'project', projectId: string | null, id: string) {
  const list = scope === 'instance' ? server.instance : (server.projects[projectId ?? ''] ?? [])
  return list.find((item) => item.id === id) ?? null
}

function setUser(roles: string[], deployment: 'managed' | 'standalone' = 'managed') {
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles },
    deployment,
    isAuthenticated: true,
  } as never)
}

const clickTestId = async (testId: string) => {
  const el = document.body.querySelector(`[data-testid="${testId}"]`)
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

async function renderModal(props: {
  initialTab?: 'instance' | 'projects' | 'manage'
  initialProjectId?: string | null
} = {}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <SecretsModal open onOpenChange={() => {}} {...props} />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  server.instance = [meta()]
  server.projects = {
    p1: [meta({ id: 'sec_p1', name: 'proj-token', scope: 'project', projectId: 'p1' })],
    p2: [],
  }
  server.refs = {}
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
    projects: [PROJECT_A, PROJECT_B] as never,
    loading: false,
    error: null,
  })
  setUser(['ADMIN'])

  mocks.listSecrets.mockImplementation(async (ref: { scope: string; projectId: string | null }) =>
    page(ref.scope === 'instance' ? server.instance : (server.projects[ref.projectId ?? ''] ?? [])),
  )
  mocks.getSecretRefs.mockImplementation(async (_ref: unknown, id: string) => server.refs[id] ?? [])
  mocks.getSecretsStatus.mockResolvedValue({
    counts: { instance: 1, projects: 1 },
    masterKeySource: 'file',
    doctor: { status: 'ok', detail: 'vault readable' },
    plaintextFindings: [],
  })
  mocks.createSecret.mockImplementation(async (input: SecretCreateInput) => {
    server.created += 1
    const created = meta({
      id: `sec_new_${server.created}`,
      name: input.name,
      scope: input.scope,
      projectId: input.project_id ?? null,
      kind: input.kind,
      kindSpec: input.kind_spec,
      expiresAt: input.expires_at,
      mask: 'mask:created0000000000',
      revealable: input.kind !== 'hash',
    })
    if (input.scope === 'instance') server.instance.push(created)
    else (server.projects[input.project_id ?? ''] ??= []).push(created)
    return created
  })
  mocks.rotateSecret.mockImplementation(
    async (ref: { scope: 'instance' | 'project'; projectId: string | null }, id: string) => {
      const current = findSecret(ref.scope, ref.projectId, id)
      const rotated = meta({
        ...(current ?? {}),
        id,
        rotatedAt: '2026-11-26T10:00:00.000Z',
        mask: 'mask:fedcba9876543210',
      })
      const list = ref.scope === 'instance' ? server.instance : (server.projects[ref.projectId ?? ''] ?? [])
      const index = list.findIndex((item) => item.id === id)
      if (index >= 0) list[index] = rotated
      return rotated
    },
  )
  mocks.patchSecret.mockImplementation(
    async (
      ref: { scope: 'instance' | 'project'; projectId: string | null },
      id: string,
      patch: { name?: string },
    ) => {
      const current = findSecret(ref.scope, ref.projectId, id)!
      const patched = { ...current, ...patch }
      const list = ref.scope === 'instance' ? server.instance : (server.projects[ref.projectId ?? ''] ?? [])
      const index = list.findIndex((item) => item.id === id)
      if (index >= 0) list[index] = patched
      return patched
    },
  )
  mocks.deleteSecret.mockImplementation(
    async (ref: { scope: 'instance' | 'project'; projectId: string | null }, id: string) => {
      const list = ref.scope === 'instance' ? server.instance : (server.projects[ref.projectId ?? ''] ?? [])
      const index = list.findIndex((item) => item.id === id)
      if (index >= 0) list.splice(index, 1)
    },
  )
  mocks.rotateMasterKey.mockResolvedValue({ rotated: 3, skipped: 1 })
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
 * PROP-145: модалка «Секреты».
 *
 * Проверяется главное свойство контракта: значение секрета — write-only
 * (уходит только на входе, в DOM/консоль не попадает), а права по ролям
 * разводят вкладки и мутации (`ADMIN` — instance rw, `AUDITOR` — ro,
 * `LEAD`/пользователь — плоский список проектов).
 */
describe('SecretsModal — вкладки и роли', () => {
  it('ADMIN видит три вкладки', async () => {
    setUser(['ADMIN'])
    await renderModal()

    const tabs = [...document.body.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
    expect(tabs).toEqual([
      enDict['secrets.tab.instance'],
      enDict['secrets.tab.projects'],
      enDict['secrets.tab.manage'],
    ])
  })

  it('AUDITOR видит вкладки, но кнопки мутаций недоступны', async () => {
    setUser(['AUDITOR'])
    await renderModal()

    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(3)
    // Карточка instance-секрета отрисована (чтение разрешено) — действий нет.
    expect(document.body.querySelector('[data-testid="secrets-instance-gitverse"]')).toBeTruthy()
    expect(document.body.querySelector('[data-testid="secrets-instance-add"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="secrets-instance-gitverse-delete"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="secrets-instance-gitverse-rotate"]')).toBeNull()
  })

  it.each([
    ['LEAD', ['LEAD']],
    ['пользователь', ['USER']],
  ])('%s без вкладок видит плоский список проектов', async (_label, roles) => {
    setUser(roles)
    await renderModal()

    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(0)
    const flat = document.body.querySelector('[data-testid="secrets-projects-flat"]')
    expect(flat).toBeTruthy()
    // Имена доступных проектов и их секреты — в одном плоском списке.
    expect(flat!.textContent).toContain('Alpha project')
    expect(flat!.textContent).toContain('Beta project')
    expect(flat!.textContent).toContain('proj-token')
  })
})

describe('SecretsModal — создание (значение write-only)', () => {
  it('ADMIN создаёт instance-секрет: POST со scope:instance и без project_id', async () => {
    setUser(['ADMIN'])
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method),
    )
    try {
      await renderModal()
      await clickTestId('secrets-instance-add')
      await setInputValue('secrets-instance-create-form-name', 'new-secret')
      await setInputValue('secrets-instance-create-form-value', SECRET_VALUE)
      await clickTestId('secrets-instance-create-form-submit')
      await act(async () => {})

      expect(mocks.createSecret).toHaveBeenCalledTimes(1)
      const payload = mocks.createSecret.mock.calls[0]![0] as SecretCreateInput
      expect(payload).toMatchObject({ name: 'new-secret', scope: 'instance', value: SECRET_VALUE })
      expect(payload.project_id).toBeUndefined()
      // Для `token` параметры использования — заголовок и префикс по умолчанию.
      expect(payload.kind_spec).toEqual({ header: 'Authorization', prefix: 'Bearer ' })

      // В DOM попадает только маска, значения нет ни в разметке, ни в консоли.
      const card = document.body.querySelector('[data-testid="secrets-instance-new-secret"]')
      expect(card).toBeTruthy()
      expect(card!.textContent).toContain('mask:created0000000000')
      expect(document.body.innerHTML).not.toContain(SECRET_VALUE)
      for (const spy of consoleSpies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(SECRET_VALUE)
        }
      }
    } finally {
      for (const spy of consoleSpies) spy.mockRestore()
    }
  })

  it('проектный секрет отправляется с project_id проекта', async () => {
    setUser(['ADMIN'])
    await renderModal({ initialTab: 'projects', initialProjectId: 'p1' })

    await clickTestId('secrets-projects-p1-add')
    await setInputValue('secrets-projects-p1-create-form-name', 'project-secret')
    await setInputValue('secrets-projects-p1-create-form-value', SECRET_VALUE)
    await clickTestId('secrets-projects-p1-create-form-submit')
    await act(async () => {})

    const payload = mocks.createSecret.mock.calls[0]![0] as SecretCreateInput
    expect(payload).toMatchObject({
      name: 'project-secret',
      scope: 'project',
      project_id: 'p1',
    })
    expect(document.body.innerHTML).not.toContain(SECRET_VALUE)
  })

  it('VIEWER проекта не видит кнопок мутаций, хотя видит секреты', async () => {
    setUser(['USER'])
    await renderModal({ initialTab: 'projects', initialProjectId: 'p2' })

    // Плоский список: проект p2 доступен только на чтение.
    expect(document.body.textContent).toContain('Beta project')
    expect(document.body.querySelector('[data-testid="secrets-projects-p2-add"]')).toBeNull()
  })
})

describe('SecretsModal — ротация и удаление', () => {
  it('ротация отправляет { value } и показывает rotated_at', async () => {
    setUser(['ADMIN'])
    await renderModal()

    await clickTestId('secrets-instance-gitverse-rotate')
    await setInputValue('secrets-instance-gitverse-rotate-value', ROTATED_VALUE)
    await clickTestId('secrets-instance-gitverse-rotate-submit')
    await act(async () => {})

    expect(mocks.rotateSecret).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      'sec_i1',
      ROTATED_VALUE,
    )
    // Новое значение в DOM не попадает — только новая маска и момент замены.
    expect(document.body.innerHTML).not.toContain(ROTATED_VALUE)
    const rotated = document.body.querySelector('[data-testid="secrets-instance-gitverse-rotated"]')
    expect(rotated, 'строка rotated_at').toBeTruthy()
    expect(rotated!.textContent).toContain(enDict['secrets.meta.rotatedAt'])
    expect(document.body.querySelector('[data-testid="secrets-instance-gitverse-mask"]')!.textContent)
      .toContain('mask:fedcba9876543210')
  })

  it('используемый секрет: удаление заблокировано подсказкой', async () => {
    setUser(['ADMIN'])
    server.refs.sec_i1 = [{ kind: 'mcp', name: 'gitverse-mcp', scopeId: null, origin: 'instance' }]
    await renderModal()

    // «Используется в» показывает потребителя.
    const refs = document.body.querySelector('[data-testid="secrets-instance-gitverse-refs"]')
    expect(refs!.textContent).toContain('gitverse-mcp')

    const deleteButton = document.body.querySelector(
      '[data-testid="secrets-instance-gitverse-delete"]',
    ) as HTMLButtonElement
    expect(deleteButton.disabled).toBe(true)
    expect(deleteButton.getAttribute('title')).toBe(enDict['secrets.refs.deleteBlocked'])
    expect(
      document.body.querySelector('[data-testid="secrets-instance-gitverse-delete-blocked"]'),
    ).toBeTruthy()

    deleteButton.click()
    await act(async () => {})
    expect(mocks.deleteSecret).not.toHaveBeenCalled()
  })

  it('SECRET_IN_USE от сервера показывается понятным текстом', async () => {
    setUser(['ADMIN'])
    // Ссылки не подгрузились (кнопка активна), но сервер знает о потребителе.
    mocks.deleteSecret.mockRejectedValueOnce(
      Object.assign(new Error('in use'), { status: 409, code: 'SECRET_IN_USE' }),
    )
    await renderModal()

    await clickTestId('secrets-instance-gitverse-delete')
    await clickTestId('secrets-instance-gitverse-delete-confirm')
    await act(async () => {})

    const alert = document.body.querySelector('[data-testid="secrets-instance-gitverse-error"]')
    expect(alert, 'сообщение об отказе').toBeTruthy()
    expect(alert!.textContent).toBe(enDict['secrets.error.inUse'])
    // Секрет остался в списке.
    expect(document.body.querySelector('[data-testid="secrets-instance-gitverse"]')).toBeTruthy()
  })
})

describe('SecretsModal — вкладка «Управление»', () => {
  it('ADMIN видит doctor и кнопку ротации мастер-ключа', async () => {
    setUser(['ADMIN'])
    await renderModal()
    await clickTestId('secrets-tab-manage').catch(() => undefined)
    // Вкладка переключается кнопкой с текстом «Management».
    const manageTab = [...document.body.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent === enDict['secrets.tab.manage'],
    )!
    await act(async () => {
      ;(manageTab as HTMLElement).click()
    })
    await act(async () => {})

    expect(mocks.getSecretsStatus).toHaveBeenCalled()
    const doctor = document.body.querySelector('[data-testid="secrets-manage-doctor"]')
    expect(doctor!.textContent).toContain(enDict['secrets.manage.doctor'])
    expect(doctor!.textContent).toContain(enDict['secrets.manage.doctor.ok'])
    expect(doctor!.textContent).toContain('vault readable')
    expect(document.body.querySelector('[data-testid="secrets-manage-rotate-master-key"]')).toBeTruthy()

    // Ротация — через подтверждение, запрос несёт `{confirm:true}` (в клиенте).
    await clickTestId('secrets-manage-rotate-master-key')
    await clickTestId('secrets-manage-rotate-master-key-confirm')
    await act(async () => {})
    expect(mocks.rotateMasterKey).toHaveBeenCalledTimes(1)
    expect(
      document.body.querySelector('[data-testid="secrets-manage-rotate-result"]')!.textContent,
    ).toContain('3')
  })

  it('AUDITOR видит doctor, но не кнопку ротации', async () => {
    setUser(['AUDITOR'])
    await renderModal()
    const manageTab = [...document.body.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent === enDict['secrets.tab.manage'],
    )!
    await act(async () => {
      ;(manageTab as HTMLElement).click()
    })
    await act(async () => {})

    expect(document.body.querySelector('[data-testid="secrets-manage-doctor"]')).toBeTruthy()
    expect(document.body.querySelector('[data-testid="secrets-manage-rotate-master-key"]')).toBeNull()
    expect(document.body.querySelector('[data-testid="secrets-manage-readonly"]')).toBeTruthy()
  })

  it('409 ROTATION_UNSUPPORTED показывается как есть (понятным текстом)', async () => {
    setUser(['ADMIN'])
    mocks.rotateMasterKey.mockRejectedValueOnce(
      Object.assign(new Error('unsupported'), { status: 409, code: 'ROTATION_UNSUPPORTED' }),
    )
    await renderModal()
    const manageTab = [...document.body.querySelectorAll('[role="tab"]')].find(
      (tab) => tab.textContent === enDict['secrets.tab.manage'],
    )!
    await act(async () => {
      ;(manageTab as HTMLElement).click()
    })
    await act(async () => {})

    await clickTestId('secrets-manage-rotate-master-key')
    await clickTestId('secrets-manage-rotate-master-key-confirm')
    await act(async () => {})

    const alert = document.body.querySelector('[data-testid="secrets-manage-rotate-error"]')
    expect(alert!.textContent).toBe(enDict['secrets.error.rotationUnsupported'])
  })
})
