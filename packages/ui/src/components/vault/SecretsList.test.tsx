import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  listSecrets: vi.fn(),
  getSecretRefs: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useSecretsStore } from '@/stores/secretsStore'
import { SecretsList, matchesSecretQuery } from './SecretsList'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const INSTANCE_SCOPE = { scope: 'instance', projectId: null } as const

function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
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

/** Список из трёх записей: две с описанием, одна без. */
const ITEMS: VaultSecretMeta[] = [
  meta({ id: 'sec_1', name: 'gitverse', description: 'Токен публикаций в Gitea' }),
  meta({ id: 'sec_2', name: 'db', description: 'База продакшена' }),
  meta({ id: 'sec_3', name: 'keycloak' }),
]

const query = (testId: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${testId}"]`)

async function setSearch(value: string) {
  const el = query('secrets-search') as HTMLInputElement | null
  expect(el, 'поле поиска').toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function renderList(props: {
  items?: VaultSecretMeta[] | null
  loading?: boolean
  error?: string | null
  canWrite?: boolean
}): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SecretsList
          scope={INSTANCE_SCOPE}
          items={props.items === undefined ? ITEMS : props.items}
          loading={props.loading ?? false}
          error={props.error ?? null}
          canWrite={props.canWrite ?? true}
          testIdPrefix="secrets-list"
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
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
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  mocks.getSecretRefs.mockResolvedValue([])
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
 * PROP-145 (шаг 2c): список секретов — поиск по **имени и описанию**.
 *
 * Список уже прочитан целиком (метаданных немного), поэтому фильтр клиентский:
 * поиск идёт по смыслу («для чего секрет»), а не только по точному имени.
 * Отдельно проверяется, что «ничего не нашлось» — это **не** «секретов нет»:
 * состояния различаются текстом и тест-идом.
 */
describe('SecretsList — поиск по имени и описанию (PROP-145, шаг 2c)', () => {
  it('поле поиска с фиксированным test-id и подсказкой из словаря', async () => {
    await renderList({})

    const search = query('secrets-search') as HTMLInputElement
    expect(search).toBeTruthy()
    expect(search.getAttribute('placeholder')).toBe(enDict['secrets.searchPlaceholder'])
    expect(search.getAttribute('aria-label')).toBe(enDict['secrets.search'])
    // Все записи видны до ввода запроса.
    expect(query('secrets-list-items')).toBeTruthy()
    expect(query('secrets-list-gitverse')).toBeTruthy()
    expect(query('secrets-list-db')).toBeTruthy()
    expect(query('secrets-list-keycloak')).toBeTruthy()
  })

  it('фильтрует по имени (регистр и края не важны)', async () => {
    await renderList({})

    await setSearch('  GITV ')
    expect(query('secrets-list-gitverse')).toBeTruthy()
    expect(query('secrets-list-db')).toBeNull()
    expect(query('secrets-list-keycloak')).toBeNull()
  })

  it('фильтрует по описанию — секрет находится по смыслу', async () => {
    await renderList({})

    await setSearch('продак')
    expect(query('secrets-list-db')).toBeTruthy()
    expect(query('secrets-list-gitverse')).toBeNull()

    await setSearch('gitea')
    expect(query('secrets-list-gitverse')).toBeTruthy()
    expect(query('secrets-list-db')).toBeNull()
  })

  it('запись без описания не ломает поиск', async () => {
    await renderList({})

    await setSearch('keycloak')
    expect(query('secrets-list-keycloak')).toBeTruthy()
    // У записи без описания искать нечего, кроме имени.
    expect(query('secrets-list-gitverse')).toBeNull()
  })

  it('пустой результат — «ничего не найдено», а не пустой список', async () => {
    const container = await renderList({})

    await setSearch('zzz-no-such-secret')

    const noMatches = query('secrets-list-no-matches')
    expect(noMatches).toBeTruthy()
    expect(noMatches!.textContent).toBe(enDict['secrets.searchEmpty'])
    // Пустое состояние «секретов нет» не показывается: записи есть.
    expect(query('secrets-list-empty')).toBeNull()
    expect(container.textContent).not.toContain(enDict['secrets.empty'])
    // Список карточек не рендерится вовсе.
    expect(query('secrets-list-items')).toBeNull()
  })

  it('секретов нет — поле поиска не загромождает пустой блок', async () => {
    await renderList({ items: [] })

    expect(query('secrets-search')).toBeNull()
    expect(query('secrets-list-empty')).toBeTruthy()
  })

  it('matchesSecretQuery: имя, описание, пустой запрос', () => {
    const described = meta({ name: 'db', description: 'База продакшена' })
    const plain = meta({ name: 'keycloak', description: undefined })

    expect(matchesSecretQuery(described, '')).toBe(true)
    expect(matchesSecretQuery(described, '   ')).toBe(true)
    expect(matchesSecretQuery(described, 'DB')).toBe(true)
    expect(matchesSecretQuery(described, 'ПРОДАК')).toBe(true)
    expect(matchesSecretQuery(described, 'keycloak')).toBe(false)
    // Отсутствующее описание не роняет фильтр.
    expect(matchesSecretQuery(plain, 'key')).toBe(true)
    expect(matchesSecretQuery(plain, 'продак')).toBe(false)
  })
})
