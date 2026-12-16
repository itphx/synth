import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  listSecrets: vi.fn(),
  getSecretRefs: vi.fn(),
  rotateSecret: vi.fn(),
  patchSecret: vi.fn(),
  revokeSecret: vi.fn(),
  restoreSecret: vi.fn(),
  deleteSecret: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useSecretsStore } from '@/stores/secretsStore'
import { SecretsList, matchesSecretQuery, type SecretsKindFilter } from './SecretsList'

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
    state: 'active',
    initialized: true,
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

/** Ввод в поле по `data-testid` (контролируемый input). */
async function setInputValue(testId: string, value: string) {
  const el = query(testId) as HTMLInputElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {})
}

async function clickTestId(testId: string) {
  const el = query(testId)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

async function renderList(props: {
  items?: VaultSecretMeta[] | null
  loading?: boolean
  error?: string | null
  canWrite?: boolean
  query?: string
  kind?: SecretsKindFilter
  creating?: boolean
  onCreatingChange?: (open: boolean) => void
  visibleLimit?: number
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
          {...(props.query !== undefined ? { query: props.query } : {})}
          {...(props.kind !== undefined ? { kind: props.kind } : {})}
          {...(props.creating !== undefined ? { creating: props.creating } : {})}
          {...(props.onCreatingChange ? { onCreatingChange: props.onCreatingChange } : {})}
          {...(props.visibleLimit !== undefined ? { visibleLimit: props.visibleLimit } : {})}
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  confirmMock.mockResolvedValue(true)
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
    expect(noMatches!.textContent).toContain(enDict['secrets.searchEmpty'])
    expect(noMatches!.textContent).toContain(enDict['secrets.searchEmptyHint'])
    // Пустое состояние «секретов нет» не показывается: записи есть.
    expect(query('secrets-list-empty')).toBeNull()
    expect(container.textContent).not.toContain(enDict['secrets.empty'])
    // Список карточек не рендерится вовсе.
    expect(query('secrets-list-items')).toBeNull()
  })

  it('секретов нет — поле поиска не загромождает пустой блок', async () => {
    await renderList({ items: [] })

    expect(query('secrets-search')).toBeNull()
    const empty = query('secrets-list-empty')
    expect(empty).toBeTruthy()
    expect(empty!.textContent).toContain(enDict['secrets.empty'])
    expect(empty!.textContent).toContain(enDict['secrets.emptyHint'])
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

/**
 * ADR-151: бейдж состояния в строке списка и действия, которые он влечёт.
 *
 * Список — простой перебор карточек-строк: у каждой в шапке видно состояние
 * (текстом, не только цветом), а кнопки подстраиваются под него. Действия идут
 * через стор → API, поэтому проверяются и вызовы, и тосты.
 */
describe('SecretsList — состояние записи в строке (ADR-151)', () => {
  const PENDING = meta({ id: 'sec_pending', name: 'waiting', state: 'pending', initialized: false, mask: '' })
  const REVOKED = meta({
    id: 'sec_revoked',
    name: 'old-token',
    state: 'revoked',
    revokedAt: '2026-12-01T00:00:00.000Z',
  })

  it('у каждой записи в шапке строки виден бейдж состояния', async () => {
    await renderList({ items: [meta(), PENDING, REVOKED] })

    expect(query('secrets-list-gitverse-state')!.textContent).toBe(enDict['secrets.state.active'])
    expect(query('secrets-list-waiting-state')!.textContent).toBe(enDict['secrets.state.pending'])
    expect(query('secrets-list-old-token-state')!.textContent).toBe(
      enDict['secrets.state.revoked'],
    )
    // Бейдж стоит в шапке своей строки, а не отдельным блоком.
    expect(query('secrets-list-waiting')!.contains(query('secrets-list-waiting-state')!)).toBe(true)
  })

  it('pending: «Вписать значение» шлёт ротацию и тост о заданном значении', async () => {
    mocks.rotateSecret.mockResolvedValue(meta({ id: 'sec_pending', name: 'waiting' }))
    await renderList({ items: [PENDING] })

    await clickTestId('secrets-list-waiting-fill')
    await setInputValue('secrets-list-waiting-fill-value', 'value-for-pending')
    await clickTestId('secrets-list-waiting-fill-submit')

    expect(mocks.rotateSecret).toHaveBeenCalledTimes(1)
    expect(mocks.rotateSecret.mock.calls[0]!.slice(0, 3)).toEqual([
      { scope: 'instance', projectId: null },
      'sec_pending',
      'value-for-pending',
    ])
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.toast.filled'], type: 'success' }),
    )
  })

  it('active: отзыв через подтверждение — вызов revoke и тост', async () => {
    mocks.revokeSecret.mockResolvedValue(
      meta({ id: 'sec_1', name: 'gitverse', state: 'revoked', revokedAt: '2026-12-01T00:00:00.000Z' }),
    )
    await renderList({ items: [meta()] })

    confirmMock.mockResolvedValueOnce(false)
    await clickTestId('secrets-list-gitverse-revoke')
    await act(async () => {})
    expect(mocks.revokeSecret).not.toHaveBeenCalled()
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: enDict['secrets.confirm.revokeTitle'], variant: 'warning' }),
    )

    await clickTestId('secrets-list-gitverse-revoke')
    await act(async () => {})

    expect(mocks.revokeSecret).toHaveBeenCalledWith({ scope: 'instance', projectId: null }, 'sec_1')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.toast.revoked'], type: 'success' }),
    )
  })

  it('revoked: «Восстановить» шлёт restore и тост', async () => {
    mocks.restoreSecret.mockResolvedValue(meta({ id: 'sec_revoked', name: 'old-token' }))
    await renderList({ items: [REVOKED] })

    // Отозванная строка не предлагает ни ротации, ни повторного отзыва.
    expect(query('secrets-list-old-token-rotate')).toBeNull()
    expect(query('secrets-list-old-token-revoke')).toBeNull()

    await clickTestId('secrets-list-old-token-restore')

    expect(mocks.restoreSecret).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      'sec_revoked',
    )
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.toast.restored'], type: 'success' }),
    )
  })

  it('expired: «Продлить срок» шлёт PATCH с новым сроком и тост', async () => {
    const expired = meta({ id: 'sec_old', name: 'stale', state: 'expired', expiresAt: '2020-01-01' })
    mocks.patchSecret.mockResolvedValue(meta({ id: 'sec_old', name: 'stale' }))
    await renderList({ items: [expired] })

    await clickTestId('secrets-list-stale-extend')
    await setInputValue('secrets-list-stale-extend-input', '2030-06-01')
    await clickTestId('secrets-list-stale-extend-submit')

    expect(mocks.patchSecret).toHaveBeenCalledWith(
      { scope: 'instance', projectId: null },
      'sec_old',
      { expires_at: '2030-06-01' },
    )
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['secrets.patched'], type: 'success' }),
    )
  })

  it('без права записи: бейдж есть, кнопок мутаций нет', async () => {
    await renderList({ items: [meta(), PENDING, REVOKED], canWrite: false })

    for (const name of ['gitverse', 'waiting', 'old-token']) {
      expect(query(`secrets-list-${name}-state`), `бейдж ${name}`).toBeTruthy()
      for (const action of ['fill', 'rotate', 'edit', 'revoke', 'restore', 'extend', 'delete']) {
        expect(
          query(`secrets-list-${name}-${action}`),
          `кнопки ${name}/${action} быть не должно`,
        ).toBeNull()
      }
    }
  })
})

/** Управляемый хост формы создания (как вкладка «Секреты» с кнопкой «+»). */
function ControlledList({
  onSetter,
}: {
  onSetter: (setOpen: (open: boolean) => void) => void
}) {
  const [creating, setCreating] = React.useState(false)
  onSetter(setCreating)
  return (
    <I18nProvider>
      <SecretsList
        scope={INSTANCE_SCOPE}
        items={ITEMS}
        loading={false}
        error={null}
        canWrite
        testIdPrefix="secrets-list"
        query=""
        kind="all"
        creating={creating}
        onCreatingChange={setCreating}
      />
    </I18nProvider>
  )
}

/**
 * Внешние фильтры и управляемое создание (режим вкладки «Секреты»):
 * список не рисует собственных полей и кнопки «Создать», а слушает пропсы.
 */
describe('SecretsList — внешние фильтры и управляемое создание', () => {
  it('внешний поиск фильтрует список и отключает локальные поля/сброс', async () => {
    await renderList({ query: 'db' })

    expect(query('secrets-list-db')).toBeTruthy()
    expect(query('secrets-list-gitverse')).toBeNull()
    expect(query('secrets-search')).toBeNull()
    expect(query('secrets-list-kind-filter')).toBeNull()
    expect(query('secrets-list-filters-reset')).toBeNull()
  })

  it('внешний фильтр вида применяется вместе с поиском', async () => {
    const items = [meta(), meta({ id: 'sec_pem', name: 'proj-pem', kind: 'pem' })]
    await renderList({ items, kind: 'pem' })

    expect(query('secrets-list-proj-pem')).toBeTruthy()
    expect(query('secrets-list-gitverse')).toBeNull()
    expect(query('secrets-list-kind-filter')).toBeNull()
  })

  it('управляемое создание: своя кнопка «Создать» скрыта, форма слушает проп `creating`', async () => {
    let setOpen: ((open: boolean) => void) | null = null
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(<ControlledList onSetter={(setter) => (setOpen = setter)} />)
    })
    await act(async () => {})

    expect(query('secrets-list-add')).toBeNull()
    expect(query('secrets-list-create-form')).toBeNull()

    await act(async () => setOpen!(true))
    await act(async () => {})
    expect(query('secrets-list-create-form')).toBeTruthy()

    // Отмена формы возвращает управляемое состояние в false.
    await clickTestId('secrets-list-create-form-cancel')
    expect(query('secrets-list-create-form')).toBeNull()
  })

  it('карточки — li внутри ul списка (китовый PanelCard)', async () => {
    await renderList({})

    const items = query('secrets-list-items')!
    expect(items.tagName).toBe('UL')
    const card = query('secrets-list-gitverse')!
    expect(card.tagName).toBe('LI')
    expect(card.parentElement).toBe(items)
  })

  it('пустые состояния — PanelSectionEmpty с иконкой, заголовком и подсказкой', async () => {
    await renderList({ items: [] })
    expect(query('secrets-list-empty')!.querySelector('svg')).toBeTruthy()

    await renderList({})
    await setSearch('zzz-no-such-secret')
    expect(query('secrets-list-no-matches')!.querySelector('svg')).toBeTruthy()
  })
})

/**
 * Порция пагинации кита (`visibleLimit`): режет вызывающий список, а фильтры
 * остаются прежними — порция применяется к **отфильтрованному** списку.
 */
describe('SecretsList — видимая порция (visibleLimit)', () => {
  it('с visibleLimit видна только порция (остальное листает футер вызывающего)', async () => {
    // Без visibleLimit весь список виден целиком — это проверяют тесты выше.
    await renderList({ visibleLimit: 2 })
    expect(query('secrets-list-items')!.children).toHaveLength(2)
    expect(query('secrets-list-gitverse')).toBeTruthy()
    expect(query('secrets-list-db')).toBeTruthy()
    // Третья карточка — за порцией (её откроет «ещё» в футере вызывающего).
    expect(query('secrets-list-keycloak')).toBeNull()
  })

  it('порция считается по отфильтрованному списку, а не по исходному', async () => {
    await renderList({ visibleLimit: 2 })

    // Фильтр оставляет одну запись — она входит в порцию, хотя в исходном
    // списке она третья.
    await setSearch('keycloak')
    expect(query('secrets-list-items')!.children).toHaveLength(1)
    expect(query('secrets-list-keycloak')).toBeTruthy()
  })
})
