import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand, useUIStore/SettingsPanel) пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => void data.clear(),
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({
  listSecrets: vi.fn(),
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
import { useSecretsStore, SECRETS_INSTANCE_KEY } from '@/stores/secretsStore'
import { SecretsSettings } from './SecretsSettings'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const SECRET_VALUE = 'instance-secret-value-99'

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

const server = { instance: [] as VaultSecretMeta[], created: 0 }

function page(secrets: VaultSecretMeta[]) {
  return { secrets, total: secrets.length, offset: 0, limit: 100, next_offset: null }
}

function setUser(roles: string[]) {
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles },
    deployment: 'managed',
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

async function renderSettings(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <SecretsSettings />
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
  setUser(['ADMIN'])

  mocks.listSecrets.mockImplementation(async () => page(server.instance))
  mocks.getSecretRefs.mockResolvedValue([])
  mocks.getSecretsStatus.mockResolvedValue({
    counts: { instance: 1, projects: 2 },
    masterKeySource: 'file',
    doctor: { status: 'ok', detail: 'vault readable' },
    plaintextFindings: [],
  })
  mocks.createSecret.mockImplementation(async (input: SecretCreateInput) => {
    server.created += 1
    const created = meta({
      id: `sec_new_${server.created}`,
      name: input.name,
      kind: input.kind,
      mask: 'mask:created0000000000',
    })
    server.instance.push(created)
    return created
  })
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
 * PROP-145: раздел настроек «Секреты» — одна страница без вкладок и без
 * модальных окон: сверху секреты инстанса, под ними блок управления.
 *
 * Проверяется структура (два блока на одной странице), отсутствие диалогов,
 * права по ролям (`ADMIN` — rw, `LEAD`/`AUDITOR` — только чтение) и ротация
 * мастер-ключа из блока управления.
 */
describe('SecretsSettings — одна страница без вкладок (PROP-145)', () => {
  it('секреты инстанса и управление — два блока на одной странице', async () => {
    const container = await renderSettings()

    expect(
      container.querySelector('[data-settings-section="secrets-instance"]'),
      'блок секретов инстанса',
    ).toBeTruthy()
    expect(
      container.querySelector('[data-settings-section="secrets-manage"]'),
      'блок управления',
    ).toBeTruthy()

    // Вкладок нет: оба блока видны одновременно.
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0)
    expect(container.querySelector('[data-testid="secrets-settings-instance-gitverse"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-settings-manage-doctor"]')).toBeTruthy()

    // Сводка управления: счётчики, источник ключа, doctor и plaintext-находки.
    expect(container.querySelector('[data-testid="secrets-settings-manage-counts"]')!.textContent)
      .toContain('2')
    expect(
      container.querySelector('[data-testid="secrets-settings-manage-master-key"]')!.textContent,
    ).toContain(enDict['secrets.manage.masterKeySource.file'])
    expect(container.querySelector('[data-testid="secrets-settings-manage-plaintext"]')!.textContent)
      .toContain(enDict['secrets.manage.plaintextNone'])
  })

  it('модальных окон нет ни до, ни после открытия инлайн-формы', async () => {
    const container = await renderSettings()
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    await clickTestId('secrets-settings-instance-add')

    const form = container.querySelector('[data-testid="secrets-settings-instance-create-form"]')
    expect(form).toBeTruthy()
    expect(form!.closest('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
    expect(document.querySelector('[data-testid="secrets-modal"]')).toBeNull()
  })

  it('ADMIN создаёт instance-секрет: скоуп instance и без project_id', async () => {
    const container = await renderSettings()

    await clickTestId('secrets-settings-instance-add')
    await setInputValue('secrets-settings-instance-create-form-name', 'new-instance-secret')
    await setInputValue('secrets-settings-instance-create-form-value', SECRET_VALUE)
    await clickTestId('secrets-settings-instance-create-form-submit')
    await act(async () => {})

    const payload = mocks.createSecret.mock.calls[0]![0] as SecretCreateInput
    expect(payload).toMatchObject({ name: 'new-instance-secret', scope: 'instance' })
    expect(payload.project_id).toBeUndefined()
    expect(container.innerHTML).not.toContain(SECRET_VALUE)
  })

  it('ADMIN видит кнопки мутаций и ротацию мастер-ключа', async () => {
    const container = await renderSettings()

    expect(container.querySelector('[data-testid="secrets-settings-instance-add"]')).toBeTruthy()
    expect(
      container.querySelector('[data-testid="secrets-settings-manage-rotate-master-key"]'),
    ).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-settings-manage-readonly"]')).toBeNull()
  })

  it.each([
    ['LEAD', ['LEAD']],
    ['AUDITOR', ['AUDITOR']],
  ])('%s — только чтение: без кнопок создания и ротации', async (_label, roles) => {
    setUser(roles)
    const container = await renderSettings()

    // Список и сводка читаются (чтение разрешено роли).
    expect(container.querySelector('[data-testid="secrets-settings-instance-gitverse"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="secrets-settings-manage-doctor"]')).toBeTruthy()

    // Мутаций нет ни в списке, ни в блоке управления.
    expect(container.querySelector('[data-testid="secrets-settings-instance-add"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-settings-instance-gitverse-rotate"]')).toBeNull()
    expect(container.querySelector('[data-testid="secrets-settings-instance-gitverse-delete"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="secrets-settings-manage-rotate-master-key"]'),
    ).toBeNull()
    expect(container.querySelector('[data-testid="secrets-settings-manage-readonly"]')).toBeTruthy()
  })

  it('ротация мастер-ключа из блока управления: подтверждение и результат', async () => {
    const container = await renderSettings()

    await clickTestId('secrets-settings-manage-rotate-master-key')
    await clickTestId('secrets-settings-manage-rotate-master-key-confirm')
    await act(async () => {})

    expect(mocks.rotateMasterKey).toHaveBeenCalledTimes(1)
    expect(
      container.querySelector('[data-testid="secrets-settings-manage-rotate-result"]')!.textContent,
    ).toContain('3')

    // После ротации сводка перечитывается (источник/состояние ключа).
    expect(mocks.getSecretsStatus.mock.calls.length).toBeGreaterThan(1)
  })

  it('409 ROTATION_UNSUPPORTED показывается понятным текстом', async () => {
    mocks.rotateMasterKey.mockRejectedValueOnce(
      Object.assign(new Error('unsupported'), { status: 409, code: 'ROTATION_UNSUPPORTED' }),
    )
    const container = await renderSettings()

    await clickTestId('secrets-settings-manage-rotate-master-key')
    await clickTestId('secrets-settings-manage-rotate-master-key-confirm')
    await act(async () => {})

    expect(
      container.querySelector('[data-testid="secrets-settings-manage-rotate-error"]')!.textContent,
    ).toBe(enDict['secrets.error.rotationUnsupported'])
  })

  it('пустое состояние списка инстанса — не пустая страница', async () => {
    server.instance = []
    const container = await renderSettings()

    expect(container.querySelector('[data-testid="secrets-settings-instance-empty"]')!.textContent)
      .toContain(enDict['secrets.settings.instanceEmpty'])
    // Блок управления остаётся на месте.
    expect(container.querySelector('[data-settings-section="secrets-manage"]')).toBeTruthy()
    // Скоуп ключа стора — instance.
    expect(mocks.listSecrets).toHaveBeenCalledWith({ scope: 'instance', projectId: null })
    expect(SECRETS_INSTANCE_KEY).toBe('instance')
  })

  /**
   * PROP-145 (шаг 2c): «Используется в» живёт **в карточке своего секрета**, а
   * не отдельным блоком в «Управлении»: выбор секрета в общем блоке дублировал
   * список и отрывал ссылки от записи, к которой они относятся.
   */
  it('блока «Используется в» в «Управлении» нет — ссылки в карточке', async () => {
    server.instance = [meta({ description: 'Токен публикаций' })]
    mocks.getSecretRefs.mockResolvedValue([
      { kind: 'mcp', name: 'registry-main', scopeId: null, origin: 'local' },
    ])
    const container = await renderSettings()

    const manage = container.querySelector('[data-settings-section="secrets-manage"]')!
    // `queryByText(enDict['secrets.refs.title'])` в границах блока — null.
    expect(manage.textContent).not.toContain(enDict['secrets.refs.title'])
    // Прежние элементы блока (выбор секрета и его ссылки) удалены вместе с ним.
    expect(manage.querySelector('[data-testid$="-used-in-select"]')).toBeNull()
    expect(manage.querySelector('[data-testid$="-used-in-refs"]')).toBeNull()
    expect(manage.querySelector('select')).toBeNull()

    // Ссылки показаны ровно один раз — внутри карточки своего секрета.
    const card = container.querySelector('[data-testid="secrets-settings-instance-gitverse"]')!
    expect(card.textContent).toContain(enDict['secrets.refs.title'])
    expect(card.textContent).toContain('registry-main')
    const titles = [...container.querySelectorAll('span')].filter(
      (el) => el.textContent?.trim() === enDict['secrets.refs.title'],
    )
    expect(titles).toHaveLength(1)
    expect(card.contains(titles[0]!)).toBe(true)

    // Описание записи тоже показывается карточкой (метаданные, не материал).
    expect(card.textContent).toContain('Токен публикаций')
  })
})
