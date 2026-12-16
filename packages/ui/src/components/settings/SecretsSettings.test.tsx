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
  revokeSecret: vi.fn(),
  restoreSecret: vi.fn(),
  getSecretRefs: vi.fn(),
  getSecretsStatus: vi.fn(),
  rotateMasterKey: vi.fn(),
  notify: vi.fn(),
  // PROP-145 (фаза 5e): источники блока «Инвентарь» — только чтение метаданных.
  // Реестры потребителей (MCP/SSH/провайдеры/вебхуки/метрики) инвентарь больше
  // не читает — они остаются в моках, чтобы тесты доказывали отсутствие вызовов.
  getProjects: vi.fn(),
  listSshKeys: vi.fn(),
  getProviders: vi.fn(),
  getMcpRegistry: vi.fn(),
  getWebhookSubscriptions: vi.fn(),
  get: vi.fn(),
  getDoctor: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/synthApi'
import { I18nProvider, formatMessage, useI18nStore } from '@/lib/i18n'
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
    state: 'active',
    initialized: true,
    revealable: true,
    ...overrides,
  }
}

/** Серверное состояние теста: записи инстанса и проектов читаются раздельно. */
const server = {
  instance: [] as VaultSecretMeta[],
  projects: {} as Record<string, VaultSecretMeta[]>,
  created: 0,
}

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

/** Выбор значения в выпадающем списке (фильтры инвентаря) — событие `change`. */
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
  confirmMock.mockResolvedValue(true)
  // Инстанс: токен и записи потребителей (их имена — конвенции ядра, по ним
  // инвентарь отвечает «материал уже в vault»).
  server.instance = [
    meta(),
    meta({ id: 'sec_key', name: 'openrouter-api-key' }),
    meta({ id: 'sec_ssh', name: 'ssh-k1' }),
    meta({ id: 'sec_wh', name: 'webhook-wh1' }),
  ]
  server.projects = {
    p1: [
      meta({
        id: 'sec_p1',
        name: 'proj-pem',
        scope: 'project',
        projectId: 'p1',
        kind: 'pem',
      }),
    ],
  }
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

  // `listSecrets` — скоуп-зависимый: инстанс и проекты адресуются раздельно.
  mocks.listSecrets.mockImplementation(
    async (ref: { scope: string; projectId: string | null }) =>
      page(ref.scope === 'instance' ? server.instance : (server.projects[ref.projectId ?? ''] ?? [])),
  )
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

  // --- источники инвентаря (PROP-145 фаза 5e) ---
  mocks.getProjects.mockResolvedValue([{ id: 'p1', name: 'Alpha' }])
  mocks.listSshKeys.mockResolvedValue([{ id: 'k1', name: 'deploy', usages: ['git'] }])
  mocks.getProviders.mockResolvedValue({
    providers: [{ name: 'openrouter' }],
    default_provider: 'openrouter',
  })
  mocks.getMcpRegistry.mockResolvedValue({
    entries: [{ name: 'registry-main', config: { auth: { kind: 'secret', secretId: 'sec_mcp' } } }],
  })
  mocks.getWebhookSubscriptions.mockResolvedValue({
    subscriptions: [{ id: 'wh1', label: 'CI' }],
  })
  mocks.get.mockResolvedValue({ token: { configured: false, source: 'none' } })
  // По умолчанию проверка doctor чиста: баннер не показывается.
  mocks.getDoctor.mockResolvedValue({
    ok: true,
    checks: [{ id: 'secrets-inventory', status: 'ok', detail: '', hint: '' }],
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

/**
 * PROP-145 (фаза 5e): блок «Инвентарь» раздела «Секреты».
 *
 * Контракт блока: он показывает **оба** скоупа (инстанс и доступные проекты),
 * фильтрует их клиентски (вид/скоуп/«только авто»), считает сводку и
 * показывает предупреждение doctor `secrets-inventory`. Ссылок потребителей
 * здесь нет — их показывает карточка секрета. Значений секретов в блоке нет, а
 * недоступный источник (роль/ошибка) деградирует блок, а не роняет его.
 */
describe('SecretsSettings — инвентарь секретов (PROP-145 фаза 5e)', () => {
  const PREFIX = 'secrets-settings-inventory'
  const q = (container: HTMLElement, testId: string) =>
    container.querySelector(`[data-testid="${PREFIX}-${testId}"]`)
  const text = (container: HTMLElement, testId: string) => q(container, testId)?.textContent ?? ''

  it('блок рендерится: сводка и записи обоих скоупов, без «Где используется»', async () => {
    const container = await renderSettings()

    // Секция на странице — рядом с секретами инстанса и «Управлением».
    expect(container.querySelector('[data-settings-section="secrets-inventory"]')).toBeTruthy()

    // Сводка: всего/инстанс/проекты/авто — из уже прочитанных метаданных.
    expect(text(container, 'summary')).toContain(
      formatMessage(
        enDict,
        'secrets.inventory.summary',
        { total: 5, instance: 4, project: 1, auto: 0 },
        'en',
      ),
    )
    // Разбивка по видам: четыре токена инстанса и один проектный pem.
    expect(text(container, 'kind-token')).toContain('4')
    expect(text(container, 'kind-pem')).toContain('1')

    // Записи обоих скоупов: инстанс и проектная (подписана именем проекта).
    expect(q(container, 'item-gitverse')).toBeTruthy()
    const projectItem = q(container, 'item-proj-pem')!
    expect(projectItem.textContent).toContain(
      formatMessage(enDict, 'secrets.inventory.projectScope', { name: 'Alpha' }, 'en'),
    )

    // Секции «Где используется» в инвентаре больше нет: потребителей показывает
    // карточка секрета, а не общий блок.
    const section = container.querySelector('[data-settings-section="secrets-inventory"]')!
    expect(section.textContent).not.toContain(enDict['secrets.refs.title'])
    expect(section.querySelector('[data-testid$="-consumers"]')).toBeNull()
    expect(section.querySelector('[data-testid*="consumer-"]')).toBeNull()

    // Источники потребителей инвентарь больше не читает — лишних запросов нет.
    expect(mocks.listSshKeys).not.toHaveBeenCalled()
    expect(mocks.getProviders).not.toHaveBeenCalled()
    expect(mocks.getMcpRegistry).not.toHaveBeenCalled()
    expect(mocks.getWebhookSubscriptions).not.toHaveBeenCalled()
    expect(mocks.get).not.toHaveBeenCalled()

    // Все источники доступны — warn нет.
    expect(q(container, 'doctor-warn')).toBeNull()
  })

  it('у каждой записи виден id (`sec_…`) — по нему секрет привязывают в API/тулах', async () => {
    const container = await renderSettings()

    // Идентификатор записи — компактно в строке записи, моно-шрифтом.
    const id = container.querySelector('[data-testid="secrets-inventory-id-sec_i1"]')
    expect(id).toBeTruthy()
    expect(id!.textContent).toBe('sec_i1')
    expect(id!.className).toContain('font-mono')

    // Проектная запись — тоже со своим id.
    expect(
      container.querySelector('[data-testid="secrets-inventory-id-sec_p1"]')!.textContent,
    ).toBe('sec_p1')

    // id стоит в строке своей записи, а не отдельным блоком.
    expect(q(container, 'item-gitverse')!.contains(id!)).toBe(true)

    // Значение секрета рядом не появляется — только идентификатор.
    expect(container.innerHTML).not.toContain(SECRET_VALUE)
  })

  it('фильтр по виду оставляет только записи выбранного вида', async () => {
    const container = await renderSettings()

    await setSelectValue(`${PREFIX}-filter-kind`, 'pem')

    expect(q(container, 'item-proj-pem')).toBeTruthy()
    expect(q(container, 'item-gitverse')).toBeNull()
    expect(q(container, 'item-openrouter-api-key')).toBeNull()

    // Сброс фильтров возвращает полный список.
    await clickTestId(`${PREFIX}-filter-reset`)
    expect(q(container, 'item-gitverse')).toBeTruthy()
    expect(q(container, 'item-proj-pem')).toBeTruthy()
  })

  it('фильтр по скоупу разделяет инстанс и проектные записи', async () => {
    const container = await renderSettings()

    await setSelectValue(`${PREFIX}-filter-scope`, 'project')
    expect(q(container, 'item-proj-pem')).toBeTruthy()
    expect(q(container, 'item-gitverse')).toBeNull()

    await setSelectValue(`${PREFIX}-filter-scope`, 'instance')
    expect(q(container, 'item-gitverse')).toBeTruthy()
    expect(q(container, 'item-proj-pem')).toBeNull()
  })

  it('«только авто» оставляет авто-захват; пустой результат — отдельный текст', async () => {
    server.instance = [
      meta(),
      meta({ id: 'sec_auto', name: 'auto-1a2b3c4d', createdBy: 'system:obfuscation' }),
    ]
    const container = await renderSettings()

    // Бейдж авто-записи виден сразу (это метаданные, не значение).
    expect(q(container, 'item-auto-1a2b3c4d-auto')).toBeTruthy()

    await clickTestId(`${PREFIX}-filter-auto`)
    expect(q(container, 'item-auto-1a2b3c4d')).toBeTruthy()
    expect(q(container, 'item-gitverse')).toBeNull()
    expect(q(container, 'filter-empty')).toBeNull()

    // Авто + вид, которого у авто-записи нет → пусто под фильтрами.
    await setSelectValue(`${PREFIX}-filter-kind`, 'pem')
    expect(q(container, 'filter-empty')!.textContent).toBe(enDict['secrets.inventory.filterEmpty'])
    expect(q(container, 'items')).toBeNull()
  })

  it('предупреждение doctor `secrets-inventory` показывается с перечнем и подсказкой', async () => {
    mocks.getDoctor.mockResolvedValue({
      ok: true,
      checks: [
        {
          id: 'secrets-inventory',
          status: 'warn',
          detail: 'secrets/metrics-token: plaintext',
          hint: 'synth doctor --fix',
        },
      ],
    })
    const container = await renderSettings()

    const banner = q(container, 'doctor-warn')!
    expect(banner).toBeTruthy()
    expect(banner.textContent).toContain(enDict['secrets.inventory.doctorWarnTitle'])
    expect(text(container, 'doctor-warn-detail')).toBe('secrets/metrics-token: plaintext')
    // Подсказка ядра в UI не показывается дословно — своя формулировка с `--fix`.
    expect(banner.textContent).toContain(enDict['secrets.inventory.doctorWarnFix'])
  })

  it('LEAD не читает doctor: запроса нет и баннера нет', async () => {
    // Роль без ADMIN: `/maintenance/doctor` ей недоступен, лишний запрос не шлём.
    mocks.getDoctor.mockResolvedValue({
      ok: true,
      checks: [{ id: 'secrets-inventory', status: 'warn', detail: 'x', hint: 'y' }],
    })
    setUser(['LEAD'])
    const container = await renderSettings()

    expect(mocks.getDoctor).not.toHaveBeenCalled()
    expect(q(container, 'doctor-warn')).toBeNull()
    // Инвентарь при этом работает: сводка и записи на месте.
    expect(q(container, 'summary')).toBeTruthy()
    expect(q(container, 'item-gitverse')).toBeTruthy()
  })

  it('значений секретов в блоке нет — даже если сервер прислал их в ответе', async () => {
    // Защита от «лишних полей»: инвентарь рисует только метаданные.
    const leaked = { ...meta(), value: SECRET_VALUE } as unknown as VaultSecretMeta
    mocks.listSecrets.mockImplementation(
      async (ref: { scope: string; projectId: string | null }) =>
        page(ref.scope === 'instance' ? [leaked] : (server.projects[ref.projectId ?? ''] ?? [])),
    )
    const container = await renderSettings()

    const section = container.querySelector('[data-settings-section="secrets-inventory"]')!
    expect(section.querySelector(`[data-testid="${PREFIX}-item-gitverse"]`)).toBeTruthy()
    expect(section.innerHTML).not.toContain(SECRET_VALUE)
    // Маски в инвентаре тоже нет: там только имена, виды и скоупы.
    expect(section.innerHTML).not.toContain('mask:0123456789abcdef')
    expect(container.innerHTML).not.toContain(SECRET_VALUE)
    // Номеров решений в интерфейсе нет (они живут в коде и документации).
    expect(container.innerHTML).not.toMatch(/ADR-\d/)
  })

  it('отказы реестров-потребителей инвентарь не ломают: он их не читает', async () => {
    mocks.getMcpRegistry.mockRejectedValue(new Error('403 forbidden'))
    mocks.listSshKeys.mockRejectedValue(new Error('403 forbidden'))
    const container = await renderSettings()

    // Блок жив: сводка и записи на месте.
    expect(q(container, 'summary')).toBeTruthy()
    expect(q(container, 'item-gitverse')).toBeTruthy()
    // Строки «не удалось прочитать» больше нет: потребители — дело карточки.
    expect(q(container, 'consumers-unavailable')).toBeNull()
    expect(q(container, 'consumer-sshKey-sshKey:k1')).toBeNull()
  })

  it('недоступные секреты инстанса: блок предупреждает и показывает проектные', async () => {
    // Инстанс-список читает стор — ошибка оставляет `items` пустыми (null).
    mocks.listSecrets.mockImplementation(async (ref: { scope: string; projectId: string | null }) => {
      if (ref.scope === 'instance') throw new Error('403 forbidden')
      return page(server.projects[ref.projectId ?? ''] ?? [])
    })
    const container = await renderSettings()

    expect(text(container, 'instance-unavailable')).toBe(enDict['secrets.inventory.instanceUnavailable'])
    expect(q(container, 'item-proj-pem')).toBeTruthy()
    expect(q(container, 'item-gitverse')).toBeNull()
  })
})

/**
/**
 * ADR-151: состояния секретов в разделе «Секреты».
 *
 * Раздел обязан показать, что запись «есть, но не работает» (`pending` ждёт
 * значения, `revoked` отозвана), и дать ровно те действия, которые сервер
 * примет: `revoke` для активной, `restore` для отозванной, `rotate` для
 * заполнения `pending`, `PATCH expires_at` для продления срока.
 */
describe('SecretsSettings — состояния секретов (ADR-151)', () => {
  /** Блок «Инвентарь» адресуется своим префиксом, карточки — префиксом списка. */
  const INVENTORY = 'secrets-settings-inventory'
  const inv = (container: HTMLElement, testId: string) =>
    container.querySelector(`[data-testid="${INVENTORY}-${testId}"]`)
  const invText = (container: HTMLElement, testId: string) =>
    inv(container, testId)?.textContent ?? ''

  const PENDING = meta({
    id: 'sec_pending',
    name: 'waiting',
    state: 'pending',
    initialized: false,
    mask: '',
  })
  const REVOKED = meta({
    id: 'sec_revoked',
    name: 'old-token',
    state: 'revoked',
    revokedAt: '2026-12-01T00:00:00.000Z',
  })
  const EXPIRED = meta({
    id: 'sec_expired',
    name: 'stale',
    state: 'expired',
    expiresAt: '2020-01-01',
  })

  it('фильтр по состоянию оставляет только записи выбранного состояния', async () => {
    server.instance = [meta(), PENDING, REVOKED, EXPIRED]
    const container = await renderSettings()

    await setSelectValue(`${INVENTORY}-filter-state`, 'pending')
    expect(inv(container, 'item-waiting')).toBeTruthy()
    expect(inv(container, 'item-gitverse')).toBeNull()
    expect(inv(container, 'item-old-token')).toBeNull()

    await setSelectValue(`${INVENTORY}-filter-state`, 'revoked')
    expect(inv(container, 'item-old-token')).toBeTruthy()
    expect(inv(container, 'item-waiting')).toBeNull()

    await setSelectValue(`${INVENTORY}-filter-state`, 'all')
    for (const name of ['gitverse', 'waiting', 'old-token', 'stale']) {
      expect(inv(container, `item-${name}`), `запись ${name}`).toBeTruthy()
    }
  })

  it('состояние видно в строке записи инвентаря', async () => {
    server.instance = [meta(), PENDING, REVOKED]
    const container = await renderSettings()

    expect(invText(container, 'item-gitverse-state')).toBe(enDict['secrets.state.active'])
    expect(invText(container, 'item-waiting-state')).toBe(enDict['secrets.state.pending'])
    expect(invText(container, 'item-old-token-state')).toBe(enDict['secrets.state.revoked'])
  })

  it('сводка считает записи, ждущие значения', async () => {
    server.instance = [meta(), PENDING]
    const container = await renderSettings()

    expect(invText(container, 'pending-summary')).toBe(
      formatMessage(enDict, 'secrets.inventory.pendingSummary', { count: 1 }, 'en'),
    )

    // Нет ожидающих — нет и строки счётчика (она не шумит нулём).
    server.instance = [meta()]
    const clean = await renderSettings()
    expect(inv(clean, 'pending-summary')).toBeNull()
  })

  it('pending: «Вписать значение» шлёт rotate и тост о заданном значении', async () => {
    server.instance = [PENDING]
    mocks.rotateSecret.mockResolvedValue(meta({ id: 'sec_pending', name: 'waiting' }))
    const container = await renderSettings()

    // Ротации и отзыва у записи без значения нет — сервер бы отказал.
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-waiting-rotate"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-waiting-revoke"]'),
    ).toBeNull()

    await clickTestId('secrets-settings-instance-waiting-fill')
    await setInputValue('secrets-settings-instance-waiting-fill-value', SECRET_VALUE)
    await clickTestId('secrets-settings-instance-waiting-fill-submit')

    expect(mocks.rotateSecret).toHaveBeenCalledTimes(1)
    expect(mocks.rotateSecret.mock.calls[0]!.slice(0, 3)).toEqual([
      { scope: 'instance', projectId: null },
      'sec_pending',
      SECRET_VALUE,
    ])
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.toast.filled'], type: 'success' }),
    )
    // Значение не попало ни в разметку, ни в подписи.
    expect(container.innerHTML).not.toContain(SECRET_VALUE)
  })

  it('active: отзыв через подтверждение — revoke и тост', async () => {
    mocks.revokeSecret.mockResolvedValue(REVOKED)
    await renderSettings()

    confirmMock.mockResolvedValueOnce(false)
    await clickTestId('secrets-settings-instance-gitverse-revoke')
    await act(async () => {})
    expect(mocks.revokeSecret).not.toHaveBeenCalled()
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: enDict['secrets.confirm.revokeTitle'], variant: 'warning' }),
    )

    await clickTestId('secrets-settings-instance-gitverse-revoke')
    await act(async () => {})

    expect(mocks.revokeSecret).toHaveBeenCalledWith({ scope: 'instance', projectId: null }, 'sec_i1')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.toast.revoked'], type: 'success' }),
    )
  })

  it('revoked: «Восстановить» шлёт restore и тост', async () => {
    server.instance = [REVOKED]
    mocks.restoreSecret.mockResolvedValue(meta({ id: 'sec_revoked', name: 'old-token' }))
    const container = await renderSettings()

    // У отозванной записи нет ни ротации, ни повторного отзыва.
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-old-token-rotate"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-old-token-revoke"]'),
    ).toBeNull()
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-old-token-state-hint"]')!
        .textContent,
    ).toBe(enDict['secrets.hint.revoked'])

    await clickTestId('secrets-settings-instance-old-token-restore')

    expect(mocks.restoreSecret).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      'sec_revoked',
    )
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.toast.restored'], type: 'success' }),
    )
  })

  it('expired: «Продлить срок» шлёт PATCH только с expires_at', async () => {
    server.instance = [EXPIRED]
    mocks.patchSecret.mockResolvedValue(meta({ id: 'sec_expired', name: 'stale' }))
    await renderSettings()

    await clickTestId('secrets-settings-instance-stale-extend')
    await setInputValue('secrets-settings-instance-stale-extend-input', '2031-01-01')
    await clickTestId('secrets-settings-instance-stale-extend-submit')

    expect(mocks.patchSecret).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      'sec_expired',
      { expires_at: '2031-01-01' },
    )
  })

  it('LEAD (только чтение): бейдж виден, кнопок состояния нет', async () => {
    server.instance = [PENDING, REVOKED]
    setUser(['LEAD'])
    const container = await renderSettings()

    expect(invText(container, 'item-waiting-state')).toBe(enDict['secrets.state.pending'])
    expect(invText(container, 'item-old-token-state')).toBe(enDict['secrets.state.revoked'])
    for (const action of ['fill', 'restore', 'revoke', 'rotate', 'delete']) {
      for (const name of ['waiting', 'old-token']) {
        expect(
          container.querySelector(`[data-testid="secrets-settings-instance-${name}-${action}"]`),
          `кнопки ${name}/${action} быть не должно`,
        ).toBeNull()
      }
    }
  })
})
