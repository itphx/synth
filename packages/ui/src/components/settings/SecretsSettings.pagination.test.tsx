/**
 * SecretsSettings — пагинация списков раздела «Секреты».
 *
 * Молчаливое обрезание: сервер отдаёт страницы `GET /secrets` (default 100), а
 * раздел настроек показывал только первую. Проверяется кит пагинации
 * (`usePanelPagination` + `PanelListFooter`) на обоих списках раздела —
 * «Секреты инстанса» (карточки `SecretsList`) и «Инвентарь» (строки записей), —
 * а также сброс порции после мутации (`revision`).
 */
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
  // Источники блока «Инвентарь» (он читает проектные записи и doctor).
  getProjects: vi.fn(),
  getDoctor: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn().mockResolvedValue(true) }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/synthApi'
import { I18nProvider, formatMessage, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAuthStore } from '@/stores/authStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { SecretsSettings } from './SecretsSettings'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const SECRET_VALUE = 'pagination-secret-value-77'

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

/** `count` записей инстанса с именами по возрастанию (порядок сервера — по имени). */
function instanceItems(count: number): VaultSecretMeta[] {
  return Array.from({ length: count }, (_, i) =>
    meta({
      id: `sec_i${String(i).padStart(2, '0')}`,
      name: `inst-${String(i).padStart(2, '0')}`,
      scope: 'instance',
      projectId: null,
    }),
  )
}

/** Размер серверной страницы в тестах: меньше default 100 — листать без сотни карточек. */
let pageLimit = 20

const server = {
  instance: [] as VaultSecretMeta[],
  projects: {} as Record<string, VaultSecretMeta[]>,
  created: 0,
}

/** Страница списка из серверного массива (как отдаёт `GET /secrets`). */
function paged(list: VaultSecretMeta[], offset: number, limit: number) {
  const slice = list.slice(offset, offset + limit)
  const next = offset + slice.length
  return {
    secrets: slice,
    total: list.length,
    offset,
    limit,
    next_offset: next < list.length ? next : null,
  }
}

function setUser(roles: string[]) {
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles },
    deployment: 'managed',
    isAuthenticated: true,
  } as never)
}

async function clickTestId(testId: string, scope: ParentNode = document.body): Promise<void> {
  const el = scope.querySelector(`[data-testid="${testId}"]`)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

async function setInputValue(testId: string, value: string): Promise<void> {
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
  // Несколько проходов: список инстанса (стор) и инвентарь (проектные записи).
  for (let i = 0; i < 3; i += 1) await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  pageLimit = 20
  server.instance = instanceItems(25)
  server.projects = {
    p1: [meta({ id: 'sec_p1', name: 'proj-pem', scope: 'project', projectId: 'p1', kind: 'pem' })],
  }
  server.created = 0

  useSecretsStore.setState({
    items: {},
    pageMeta: {},
    refs: {},
    loading: {},
    error: {},
    status: null,
    statusLoading: false,
    statusError: null,
    revision: 0,
  })
  setUser(['ADMIN'])

  // `listSecrets` — скоуп-зависимый, инстанс отдаётся страницами по `pageLimit`.
  mocks.listSecrets.mockImplementation(
    async (
      ref: { scope: string; projectId: string | null },
      params?: { offset?: number },
    ) => {
      if (ref.scope === 'instance') {
        return paged(server.instance, params?.offset ?? 0, pageLimit)
      }
      const items = server.projects[ref.projectId ?? ''] ?? []
      return { secrets: items, total: items.length, offset: 0, limit: 100, next_offset: null }
    },
  )
  mocks.getSecretRefs.mockResolvedValue([])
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
      kind: input.kind,
      mask: 'mask:created0000000000',
    })
    server.instance.push(created)
    return created
  })
  mocks.rotateMasterKey.mockResolvedValue({ rotated: 0, skipped: 0 })

  // Источники инвентаря: доктор чист, проекты — один (`p1`).
  mocks.getProjects.mockResolvedValue([{ id: 'p1', name: 'Alpha' }])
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

describe('SecretsSettings — пагинация списка «Секреты инстанса»', () => {
  const cards = (container: HTMLElement): NodeListOf<Element> =>
    container.querySelectorAll('[data-testid="secrets-settings-instance-items"] > li')

  it('первая страница — порция 20 и китовый футер, «ещё» догружает страницу по offset', async () => {
    const container = await renderSettings()

    // Загружено 25 записей одной страницей первой страницы — показана порция 20.
    expect(cards(container)).toHaveLength(20)
    expect(container.querySelector('[data-testid="secrets-settings-instance-footer"]')).toBeTruthy()
    // Итог отфильтрованного списка неизвестен (поиск локальный, страницы не
    // исчерпаны) — «все» без числа.
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-all"]')!.textContent,
    ).toBe(enDict['rightPanel.list.showAllNoCount'])

    await clickTestId('secrets-settings-instance-more')

    // Догрузка — второй страницей того же скоупа (`offset = next_offset`).
    expect(mocks.listSecrets).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      { offset: 20 },
    )
    expect(cards(container)).toHaveLength(25)
    expect(container.querySelector('[data-testid="secrets-settings-instance-inst-24"]')).toBeTruthy()
    // Страницы исчерпаны — «ещё» сменилось на «Свернуть».
    expect(container.querySelector('[data-testid="secrets-settings-instance-more"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-collapse"]'),
    ).toBeTruthy()

    // «Свернуть» возвращает порцию 20.
    await clickTestId('secrets-settings-instance-collapse')
    expect(cards(container)).toHaveLength(20)
  })

  it('страницы исчерпаны сразу — итог известен, «ещё 5» из фактической длины', async () => {
    // Сервер отдал весь скоуп одной страницей (`next_offset: null`).
    pageLimit = 100
    const container = await renderSettings()

    expect(cards(container)).toHaveLength(20)
    // Все записи уже на клиенте → итог — фактическая длина (25).
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-more"]')!.textContent,
    ).toBe(formatMessage(enDict, 'rightPanel.list.showMore', { count: '5' }, 'en'))

    await clickTestId('secrets-settings-instance-more')

    // Догружать с сервера нечего: второго запроса инстанс-скоупа нет
    // (проектный — его делает инвентарь).
    const instanceCalls = mocks.listSecrets.mock.calls.filter(
      (call) => (call[0] as { scope: string }).scope === 'instance',
    )
    expect(instanceCalls).toHaveLength(1)
    expect(cards(container)).toHaveLength(25)
    expect(
      container.querySelector('[data-testid="secrets-settings-instance-collapse"]'),
    ).toBeTruthy()
  })

  it('мутация (`revision`) сбрасывает порцию к началу', async () => {
    pageLimit = 20
    server.instance = instanceItems(60)
    const container = await renderSettings()

    // Две догрузки — показаны все 60.
    await clickTestId('secrets-settings-instance-more')
    await clickTestId('secrets-settings-instance-more')
    expect(cards(container)).toHaveLength(60)

    // Создание секрета: `revision` растёт, стор перечитывает первую страницу.
    await clickTestId('secrets-settings-instance-add')
    await setInputValue('secrets-settings-instance-create-form-name', 'zz-new')
    await setInputValue('secrets-settings-instance-create-form-value', SECRET_VALUE)
    await clickTestId('secrets-settings-instance-create-form-submit')
    await act(async () => {})

    // Порция снова 20 (а не «сколько было раскрыто»), футер предлагает «ещё».
    expect(cards(container)).toHaveLength(20)
    expect(container.querySelector('[data-testid="secrets-settings-instance-more"]')).toBeTruthy()
  })
})

describe('SecretsSettings — пагинация списка «Инвентарь»', () => {
  const rows = (container: HTMLElement): NodeListOf<Element> =>
    container.querySelectorAll('[data-testid="secrets-settings-inventory-items"] > li')

  it('список записей листается китовым футером и догружает страницу инстанса', async () => {
    const container = await renderSettings()

    // Первая страница инстанса (20) + одна проектная запись — показана порция 20.
    expect(rows(container)).toHaveLength(20)
    expect(
      container.querySelector('[data-testid="secrets-settings-inventory-footer"]'),
    ).toBeTruthy()
    expect(
      container.querySelector('[data-testid="secrets-settings-inventory-all"]')!.textContent,
    ).toBe(enDict['rightPanel.list.showAllNoCount'])

    await clickTestId('secrets-settings-inventory-more')

    // Все 25 инстанс-записей + проектная — видны целиком.
    expect(rows(container)).toHaveLength(26)
    expect(
      container.querySelector('[data-testid="secrets-settings-inventory-item-inst-24"]'),
    ).toBeTruthy()
    expect(
      container.querySelector('[data-testid="secrets-settings-inventory-item-proj-pem"]'),
    ).toBeTruthy()
    expect(mocks.listSecrets).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      { offset: 20 },
    )
  })
})
