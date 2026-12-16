import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand в дочерних сторах) пишет в localStorage — в Node/vitest его нет.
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

// Тост копирования проверяем моком уведомлений (react-toastify в тесте не нужен).
const mocks = vi.hoisted(() => ({ notify: vi.fn() }))
const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta, VaultSecretState } from '@itphx/synth-shared'
import type { VaultSecretRef } from '@/lib/api/synthApi'
import { I18nProvider, formatMessage, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SecretCard } from './SecretCard'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const DESCRIPTION = 'Токен публикаций в Gitea'

function meta(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
    name: 'gitverse',
    description: DESCRIPTION,
    scope: 'instance',
    projectId: null,
    kind: 'token',
    kindSpec: { header: 'Authorization', prefix: 'Bearer ' },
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

const REFS: VaultSecretRef[] = [
  { kind: 'mcp', name: 'registry-main', scopeId: null, origin: 'local' },
]

/** Все группы потребителей, которые отдаёт сервер (значений секрета здесь нет). */
const ALL_REFS: VaultSecretRef[] = [
  { kind: 'mcp', name: 'registry-main', scopeId: null, origin: 'local' },
  { kind: 'provider', name: 'openrouter' },
  { kind: 'sshKey', name: 'deploy' },
  { kind: 'webhook', label: 'CI' },
  { kind: 'metrics', name: 'metrics-token' },
  { kind: 'plugin', name: 'plugin-token' },
  { kind: 'proxy', profile: 'corp' },
  { kind: 'session', name: 'sess-1' },
  { kind: 'session', name: 'sess-2' },
]

const query = (testId: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${testId}"]`)

/**
 * Обработчики карточки: карточка ничего не знает про API — она сообщает о
 * намерении, а вызов делает список (`SecretsList`) через стор. Поэтому здесь
 * проверяется именно выбор действия и его аргументы.
 */
const handlers = {
  onPatch: vi.fn(),
  onRotate: vi.fn(),
  onRevoke: vi.fn(),
  onRestore: vi.fn(),
  onDelete: vi.fn(),
}

/** Ввод значения в поле (нативное событие `input` для контролируемого input). */
async function setInputValue(testId: string, value: string): Promise<void> {
  const el = query(testId) as HTMLInputElement | HTMLTextAreaElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const proto =
      el!.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {})
}

async function clickTestId(testId: string): Promise<void> {
  const el = query(testId)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

async function renderCard(props: {
  secret?: VaultSecretMeta
  refs?: VaultSecretRef[]
  canWrite?: boolean
}): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SecretCard
          secret={props.secret ?? meta()}
          refs={props.refs ?? []}
          canWrite={props.canWrite ?? true}
          onPatch={handlers.onPatch}
          onRotate={handlers.onRotate}
          onRevoke={handlers.onRevoke}
          onRestore={handlers.onRestore}
          onDelete={handlers.onDelete}
          testIdPrefix="secret"
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  vi.clearAllMocks()
  confirmMock.mockResolvedValue(true)
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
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
  document.body.innerHTML = ''
})

/**
 * PROP-145 (шаг 2c): карточка секрета — метаданные и ссылки потребителей.
 *
 * Описание показывается под именем (для чего запись), а «Используется в»
 * живёт **внутри карточки**: ссылки относятся к конкретной записи, поэтому
 * отдельный блок с выбором секрета их только отрывал от неё. Наличие ссылок
 * блокирует удаление — сервер ответил бы `409 SECRET_IN_USE`.
 */
describe('SecretCard — описание и ссылки (PROP-145, шаг 2c)', () => {
  it('описание показывается под именем', async () => {
    const container = await renderCard({})

    const description = query('secret-gitverse-description')
    expect(description).toBeTruthy()
    expect(description!.textContent).toBe(DESCRIPTION)

    // Описание идёт **после** имени (под ним), а не вместо него.
    const name = [...container.querySelectorAll('span')].find(
      (el) => el.textContent?.trim() === 'gitverse',
    )
    expect(name, 'имя в карточке').toBeTruthy()
    expect(
      name!.compareDocumentPosition(description!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(container.textContent).toContain('gitverse')
  })

  it('без описания блок описания не рендерится', async () => {
    await renderCard({ secret: meta({ description: undefined }) })

    expect(query('secret-gitverse-description')).toBeNull()
    expect(document.body.textContent).not.toContain(DESCRIPTION)
  })

  it('«Используется в» — внутри карточки, с именами потребителей', async () => {
    const container = await renderCard({ refs: REFS })

    const refs = query('secret-gitverse-refs')
    expect(refs).toBeTruthy()
    expect(refs!.textContent).toContain(enDict['secrets.refs.title'])
    // Потребитель назван: вид ссылки + имя (+ скоуп, если он есть).
    expect(refs!.textContent).toContain(enDict['secrets.refs.kind.mcp'])
    expect(refs!.textContent).toContain('registry-main')
    // Блок ссылок принадлежит именно этой карточке.
    expect(container.contains(refs!)).toBe(true)
  })

  it('нет ссылок — «использований нет», удаление доступно', async () => {
    await renderCard({ refs: [] })

    const refs = query('secret-gitverse-refs')
    expect(refs!.textContent).toContain(enDict['secrets.refs.title'])
    expect(refs!.textContent).toContain(enDict['secrets.refs.empty'])

    const remove = query('secret-gitverse-delete') as HTMLButtonElement
    expect(remove.disabled).toBe(false)
    expect(remove.getAttribute('title')).toBe(enDict['secrets.action.delete'])
    expect(query('secret-gitverse-delete-blocked')).toBeNull()
  })

  it('ссылки блокируют удаление и объясняют причину', async () => {
    await renderCard({ refs: REFS })

    const remove = query('secret-gitverse-delete') as HTMLButtonElement
    expect(remove.disabled).toBe(true)
    expect(remove.getAttribute('title')).toBe(enDict['secrets.refs.deleteBlocked'])
    expect(remove.getAttribute('aria-label')).toBe(enDict['secrets.refs.deleteBlocked'])
    // Отдельной видимой строки-предупреждения в карточке нет — только тултип кнопки.
    expect(query('secret-gitverse-delete-blocked')).toBeNull()
  })

  it('без права записи ссылки видны, но действий и подсказки об удалении нет', async () => {
    await renderCard({ refs: REFS, canWrite: false })

    expect(query('secret-gitverse-refs')!.textContent).toContain('registry-main')
    expect(query('secret-gitverse-delete')).toBeNull()
    expect(query('secret-gitverse-delete-blocked')).toBeNull()
  })
})

/**
 * PROP-145 «Ссылки из потребителей»: карточка показывает **все** группы
 * потребителей, а не только MCP-реестр.
 *
 * Подпись группы — своя (`MCP server`, `Provider`, `SSH key`, …), значение —
 * имя/метка/профиль ресурса без повторов; сессии не перечисляются (только
 * количество), потому что их может быть сотни. Старый ответ сервера (только
 * `mcp`) обязан читаться без падения.
 */
describe('SecretCard — потребители по группам (PROP-145)', () => {
  it('рендерит все группы сервера: mcp, provider, sshKey, webhook, metrics, plugin, proxy, session', async () => {
    await renderCard({ refs: ALL_REFS })

    const expected: Array<[string, keyof typeof enDict, string]> = [
      ['mcp', 'secrets.refs.kind.mcp', 'registry-main'],
      ['provider', 'secrets.refs.kind.provider', 'openrouter'],
      ['sshKey', 'secrets.refs.kind.sshKey', 'deploy'],
      ['webhook', 'secrets.refs.kind.webhook', 'CI'],
      ['metrics', 'secrets.refs.kind.metrics', 'metrics-token'],
      ['plugin', 'secrets.refs.kind.plugin', 'plugin-token'],
      ['proxy', 'secrets.refs.kind.proxy', 'corp'],
      // Сессии — только количество (две ссылки), без имён.
      ['session', 'secrets.refs.kind.session', '2'],
    ]

    for (const [kind, labelKey, value] of expected) {
      const line = query(`secret-gitverse-refs-${kind}`)
      expect(line, `группа ${kind}`).toBeTruthy()
      expect(line!.textContent).toBe(`${enDict[labelKey]}: ${value}`)
    }

    // Все группы внутри блока ссылок этой карточки.
    const block = query('secret-gitverse-refs')!
    for (const [kind] of expected) {
      expect(block.contains(query(`secret-gitverse-refs-${kind}`)!)).toBe(true)
    }
  })

  it('ответ только с `mcp` (старый сервер) не падает и не рисует пустые группы', async () => {
    await renderCard({ refs: REFS })

    expect(query('secret-gitverse-refs-mcp')!.textContent).toBe(
      `${enDict['secrets.refs.kind.mcp']}: registry-main`,
    )
    for (const kind of ['provider', 'sshKey', 'webhook', 'metrics', 'plugin', 'proxy', 'session']) {
      expect(query(`secret-gitverse-refs-${kind}`), `группы ${kind} быть не должно`).toBeNull()
    }
    // Удаление по-прежнему заблокировано: ссылок на сервере одна.
    expect((query('secret-gitverse-delete') as HTMLButtonElement).disabled).toBe(true)
  })

  it('несколько ссылок одной группы — имена через запятую, без повторов', async () => {
    await renderCard({
      refs: [
        { kind: 'mcp', name: 'registry-main' },
        { kind: 'mcp', name: 'registry-main' },
        { kind: 'mcp', name: 'registry-extra' },
      ],
    })

    expect(query('secret-gitverse-refs-mcp')!.textContent).toBe(
      `${enDict['secrets.refs.kind.mcp']}: registry-main, registry-extra`,
    )
  })

  it('неизвестная виду группы ссылка попадает в «Прочее», карточка жива', async () => {
    await renderCard({
      refs: [{ kind: 'futureGroup' as never, name: 'something' }],
    })

    expect(query('secret-gitverse-refs-other')!.textContent).toBe(
      `${enDict['secrets.refs.kind.other']}: something`,
    )
    // Ссылки без имени известного вида не появляются.
    expect(query('secret-gitverse-refs-mcp')).toBeNull()
  })

  it('значений секретов в строках потребителей нет — только подписи и имена', async () => {
    const container = await renderCard({ refs: ALL_REFS })

    // Маска записи живёт в блоке метаданных (это не значение) — в блоке ссылок
    // ни маски, ни материала быть не может.
    const refsBlock = query('secret-gitverse-refs')!
    expect(refsBlock.textContent).not.toContain('mask:0123456789abcdef')
    expect(refsBlock.textContent).toContain('corp')
    expect(container.contains(refsBlock)).toBe(true)
  })
})

/**
 * PROP-145 (фаза 4b): авто-секрет обфускации помечается бейджем «авто» и
 * подсказкой. Признак — `createdBy: 'system:obfuscation'`: запись создал не
 * человек, а слой обфускации при детекте значения в запросе к модели. Такие
 * записи чистятся по TTL, поэтому человек должен видеть их происхождение.
 */
describe('SecretCard — бейдж авто-секрета (PROP-145 фаза 4b)', () => {
  it('createdBy = system:obfuscation — бейдж и подсказка есть', async () => {
    await renderCard({ secret: meta({ createdBy: 'system:obfuscation' }) })

    const badge = query('secret-gitverse-auto')
    expect(badge).toBeTruthy()
    expect(badge!.textContent).toBe(enDict['secrets.autoBadge'])
    // Подсказка видима и объясняет происхождение записи.
    const hint = query('secret-gitverse-auto-hint')
    expect(hint).toBeTruthy()
    expect(hint!.textContent).toBe(enDict['secrets.autoHint'])
    // Бейдж стоит рядом с именем — в шапке карточки, а не в блоке ссылок.
    expect(query('secret-gitverse-refs')!.contains(badge!)).toBe(false)
  })

  it('обычный секрет человека — бейджа и подсказки нет', async () => {
    await renderCard({ secret: meta({ createdBy: 'u1' }) })

    expect(query('secret-gitverse-auto')).toBeNull()
    expect(query('secret-gitverse-auto-hint')).toBeNull()
  })

  it('секрет без автора (createdBy=null) — тоже без бейджа', async () => {
    await renderCard({ secret: meta({ createdBy: null }) })

    expect(query('secret-gitverse-auto')).toBeNull()
  })

  it('у авто-секрета действия доступны: удаление не блокируется признаком авто', async () => {
    await renderCard({ secret: meta({ createdBy: 'system:obfuscation' }), refs: [] })

    const remove = query('secret-gitverse-delete') as HTMLButtonElement
    expect(remove).toBeTruthy()
    expect(remove.disabled).toBe(false)
  })
})

/** Значение, которого в карточке быть не должно (в метаданных его и нет). */
const SECRET_VALUE = 'super-secret-material-do-not-render'

/**
 * ADR-151: `id` записи (`sec_…`) — **публичный** идентификатор, а не материал.
 *
 * По нему секрет связывают с потребителем (`secretId` в реестре MCP и в
 * аргументах тулов), поэтому он должен быть виден и копироваться с карточки —
 * без похода в API и без раскрытия значения (рядом остаётся только маска).
 */
describe('SecretCard — идентификатор записи (ADR-151)', () => {
  it('id показан моно-шрифтом, с подписью и своим data-testid', async () => {
    await renderCard({ secret: meta({ id: 'sec_7f3a91' }) })

    const id = query('secret-gitverse-id')
    expect(id).toBeTruthy()
    expect(id!.textContent).toBe('sec_7f3a91')
    // Моно-шрифт: идентификатор читается посимвольно (его переписывают в API).
    expect(id!.className).toContain('font-mono')
    // Подпись поля — в той же строке, из словаря (ru/en паритет).
    const row = id!.closest('div')!
    expect(row.textContent).toContain(enDict['secrets.meta.id'])
    expect(row.textContent).toContain('sec_7f3a91')
    // id и кнопка копирования прижаты вправо (как значения соседних полей).
    expect(row.className).toContain('justify-between')
    expect(id!.parentElement!.className).toContain('justify-end')
  })

  it('кнопка копирования кладёт id в буфер и показывает тост', async () => {
    await renderCard({ secret: meta({ id: 'sec_7f3a91' }) })

    const button = query('secret-gitverse-id-copy') as HTMLButtonElement | null
    expect(button).toBeTruthy()
    // Подпись кнопки — действие + подпись поля; значения секрета в ней нет.
    expect(button!.getAttribute('aria-label')).toBe(
      `${enDict['common.copy']}: ${enDict['secrets.meta.id']}`,
    )

    await act(async () => {
      button!.click()
    })
    await act(async () => {})

    expect(vi.mocked(navigator.clipboard.writeText)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(navigator.clipboard.writeText).mock.calls[0]![0]).toBe('sec_7f3a91')
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
      text: enDict['secrets.meta.idCopied'],
      type: 'success',
      category: 'system',
    })
  })

  it('значение секрета не попадает в DOM — только маска и id', async () => {
    // Даже если ответ сервера принесёт материал лишними полями, карточка его не рисует.
    const withMaterial = {
      ...meta({ id: 'sec_7f3a91' }),
      value: SECRET_VALUE,
      material: SECRET_VALUE,
    } as unknown as VaultSecretMeta
    const container = await renderCard({ secret: withMaterial })

    const html = container.innerHTML
    expect(html).not.toContain(SECRET_VALUE)
    // Единственная форма «значения» — маска; рядом с ней стоит id.
    expect(container.textContent).toContain('mask:0123456789abcdef')
    expect(container.textContent).toContain('sec_7f3a91')
    // Подписи управления тоже не раскрывают ни значения, ни маски.
    const copy = query('secret-gitverse-id-copy')!
    expect(copy.getAttribute('aria-label')).not.toContain(SECRET_VALUE)
    expect(copy.getAttribute('title')).not.toContain(SECRET_VALUE)
    expect(copy.getAttribute('aria-label')).not.toContain('mask:0123456789abcdef')
  })

  it('без права записи id виден и копируется — это чтение, а не мутация', async () => {
    await renderCard({ secret: meta({ id: 'sec_7f3a91' }), canWrite: false })

    expect(query('secret-gitverse-id')!.textContent).toBe('sec_7f3a91')
    expect(query('secret-gitverse-id-copy')).toBeTruthy()
    // Действия-мутации по-прежнему скрыты.
    expect(query('secret-gitverse-edit')).toBeNull()
  })

  it('запись без id (старый ответ сервера) — блока id нет, карточка жива', async () => {
    await renderCard({ secret: meta({ id: '' }) })

    expect(query('secret-gitverse-id')).toBeNull()
    expect(query('secret-gitverse-id-copy')).toBeNull()
    // Остальные метаданные на месте: пустой id не ломает карточку.
    expect(query('secret-gitverse-mask')!.textContent).toContain('mask:0123456789abcdef')
  })

  it('ошибка буфера обмена не ломает карточку и не даёт тоста об успехе', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('denied'))
    await renderCard({ secret: meta({ id: 'sec_7f3a91' }) })

    const button = query('secret-gitverse-id-copy')!
    await act(async () => {
      button.click()
    })
    await act(async () => {})

    expect(mocks.notify).not.toHaveBeenCalled()
    expect(query('secret-gitverse-id')!.textContent).toBe('sec_7f3a91')
  })
})

/** Метаданные записи в заданном состоянии (ADR-151). */
function stateMeta(
  state: VaultSecretState,
  overrides: Partial<VaultSecretMeta> = {},
): VaultSecretMeta {
  const initialized = state !== 'pending'
  return meta({
    state,
    initialized,
    // У `pending`-записи маски нет: скрывать нечего (материала ещё нет).
    mask: initialized ? 'mask:0123456789abcdef' : '',
    ...(state === 'expired' ? { expiresAt: '2020-01-01T00:00:00.000Z' } : {}),
    ...(state === 'revoked' ? { revokedAt: '2026-12-01T00:00:00.000Z' } : {}),
    ...overrides,
  })
}

/**
 * ADR-151: состояние записи и действия по нему.
 *
 * Состояние `pending`/`active`/`expired`/`revoked` приходит готовым в
 * метаданных; карточка предлагает **только** то, что сервер примет: у `pending`
 * нет значения (нужно «Вписать значение», а не ротация/отзыв), `revoked` лечится
 * `restore`, истёкшая запись — новым сроком. Смысл бейджа несёт текст, а не
 * только цвет: `title`/`aria-label` дублируют подпись.
 */
describe('SecretCard — состояние записи (ADR-151)', () => {
  const CASES: Array<[VaultSecretState, keyof typeof enDict, string]> = [
    ['pending', 'secrets.state.pending', 'bg-status-caution'],
    ['active', 'secrets.state.active', 'bg-status-success'],
    ['expired', 'secrets.state.expired', 'bg-status-warning'],
    ['revoked', 'secrets.state.revoked', 'bg-destructive'],
  ]

  it.each(CASES)('%s — бейдж: подпись, цвет и data-state', async (state, labelKey, color) => {
    await renderCard({ secret: stateMeta(state) })

    const badge = query('secret-gitverse-state')
    expect(badge, 'бейдж состояния').toBeTruthy()
    expect(badge!.textContent).toBe(enDict[labelKey])
    // Цвет — по смыслу состояния; смысл при этом читается из текста.
    expect(badge!.className).toContain(color)
    // Состояние продублировано data-атрибутом корня карточки.
    expect(query('secret-gitverse')!.getAttribute('data-state')).toBe(state)
  })

  it('pending: «Вписать значение» есть, ротации и отзыва нет', async () => {
    await renderCard({ secret: stateMeta('pending') })

    const fill = query('secret-gitverse-fill') as HTMLButtonElement
    expect(fill).toBeTruthy()
    // Действия карточки — иконочные кнопки: подпись в `title`/`aria-label`.
    expect(fill.getAttribute('title')).toBe(enDict['secrets.action.fillValue'])
    expect(fill.getAttribute('aria-label')).toBe(enDict['secrets.action.fillValue'])
    // Ротация и отзыв бессмысленны: значения нет, отзывать нечего.
    expect(query('secret-gitverse-rotate')).toBeNull()
    expect(query('secret-gitverse-revoke')).toBeNull()
    expect(query('secret-gitverse-restore')).toBeNull()
    expect(query('secret-gitverse-extend')).toBeNull()
    // Удаление доступно: запись без значения можно убрать.
    expect(query('secret-gitverse-delete')).toBeTruthy()
    // Подсказка объясняет, почему секрет не работает.
    expect(query('secret-gitverse-state-hint')!.textContent).toBe(
      enDict['secrets.hint.notInitialized'],
    )
  })

  it('pending: «Вписать значение» открывает форму и отправляет значение ротацией', async () => {
    await renderCard({ secret: stateMeta('pending') })

    await clickTestId('secret-gitverse-fill')
    expect(query('secret-gitverse-fill-form')).toBeTruthy()
    expect(document.body.textContent).toContain(enDict['secrets.form.fillTitle'])

    await setInputValue('secret-gitverse-fill-value', 'fresh-secret-value')
    await clickTestId('secret-gitverse-fill-submit')

    expect(handlers.onRotate).toHaveBeenCalledTimes(1)
    expect(handlers.onRotate.mock.calls[0]![0]).toEqual({ value: 'fresh-secret-value' })
    // Значение не остаётся в DOM после успешной отправки.
    expect(document.body.innerHTML).not.toContain('fresh-secret-value')
    expect(query('secret-gitverse-fill-form')).toBeNull()
  })

  it('active: ротация, метаданные, отзыв и удаление; заполнения/восстановления нет', async () => {
    await renderCard({ secret: stateMeta('active') })

    expect(query('secret-gitverse-rotate')).toBeTruthy()
    expect(query('secret-gitverse-edit')).toBeTruthy()
    expect(query('secret-gitverse-revoke')).toBeTruthy()
    expect(query('secret-gitverse-delete')).toBeTruthy()
    expect(query('secret-gitverse-fill')).toBeNull()
    expect(query('secret-gitverse-restore')).toBeNull()
    expect(query('secret-gitverse-extend')).toBeNull()
    // Активной записи объяснять нечего — подсказки состояния нет.
    expect(query('secret-gitverse-state-hint')).toBeNull()
  })

  it('active: отзыв — через подтверждение, с предупреждением о прекращении использования', async () => {
    await renderCard({ secret: stateMeta('active') })

    confirmMock.mockResolvedValueOnce(false)
    await clickTestId('secret-gitverse-revoke')
    await act(async () => {})

    // До подтверждения API не вызывается; диалог — глобальный confirm().
    expect(handlers.onRevoke).not.toHaveBeenCalled()
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['secrets.confirm.revokeTitle'],
        message: formatMessage(enDict, 'secrets.confirm.revokeMessage', { name: 'gitverse' }, 'en'),
        variant: 'warning',
      }),
    )

    await clickTestId('secret-gitverse-revoke')
    await act(async () => {})
    expect(handlers.onRevoke).toHaveBeenCalledTimes(1)
  })

  it('active: удаление — через подтверждение (без него onDelete не вызывается)', async () => {
    await renderCard({ secret: stateMeta('active') })

    confirmMock.mockResolvedValueOnce(false)
    await clickTestId('secret-gitverse-delete')
    await act(async () => {})
    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['secrets.delete.title'],
        message: formatMessage(enDict, 'secrets.delete.message', { name: 'gitverse' }, 'en'),
        variant: 'danger',
      }),
    )
    expect(handlers.onDelete).not.toHaveBeenCalled()

    await clickTestId('secret-gitverse-delete')
    await act(async () => {})
    expect(handlers.onDelete).toHaveBeenCalledTimes(1)
  })

  it('revoked: «Восстановить» и удаление, без ротации и повторного отзыва', async () => {
    await renderCard({ secret: stateMeta('revoked') })

    const restore = query('secret-gitverse-restore') as HTMLButtonElement
    expect(restore).toBeTruthy()
    expect(restore.getAttribute('aria-label')).toBe(enDict['secrets.action.restore'])
    expect(query('secret-gitverse-delete')).toBeTruthy()
    expect(query('secret-gitverse-rotate')).toBeNull()
    expect(query('secret-gitverse-revoke')).toBeNull()
    expect(query('secret-gitverse-fill')).toBeNull()
    expect(query('secret-gitverse-extend')).toBeNull()
    expect(query('secret-gitverse-state-hint')!.textContent).toBe(enDict['secrets.hint.revoked'])

    await clickTestId('secret-gitverse-restore')
    expect(handlers.onRestore).toHaveBeenCalledTimes(1)
  })

  it('expired: «Продлить срок» шлёт PATCH с новым сроком; ротация и удаление на месте', async () => {
    await renderCard({ secret: stateMeta('expired') })

    const extend = query('secret-gitverse-extend') as HTMLButtonElement
    expect(extend).toBeTruthy()
    expect(extend.getAttribute('aria-label')).toBe(enDict['secrets.action.extend'])
    expect(query('secret-gitverse-rotate')).toBeTruthy()
    expect(query('secret-gitverse-delete')).toBeTruthy()
    // Отзыв и восстановление истёкшей записи не предлагаются: сначала срок.
    expect(query('secret-gitverse-revoke')).toBeNull()
    expect(query('secret-gitverse-restore')).toBeNull()
    expect(query('secret-gitverse-fill')).toBeNull()

    await clickTestId('secret-gitverse-extend')
    const input = query('secret-gitverse-extend-input') as HTMLInputElement
    expect(input).toBeTruthy()
    // Поле предзаполнено текущим сроком (правка, а не ввод с нуля).
    expect(input.value).toBe('2020-01-01T00:00:00.000Z')

    await setInputValue('secret-gitverse-extend-input', '2030-01-01')
    await clickTestId('secret-gitverse-extend-submit')

    expect(handlers.onPatch).toHaveBeenCalledTimes(1)
    expect(handlers.onPatch.mock.calls[0]![0]).toEqual({ expires_at: '2030-01-01' })
    expect(query('secret-gitverse-extend-form')).toBeNull()
  })

  it('пустой срок не отправляется: кнопка «Продлить» заблокирована', async () => {
    await renderCard({ secret: stateMeta('expired') })

    await clickTestId('secret-gitverse-extend')
    await setInputValue('secret-gitverse-extend-input', '   ')

    const submit = query('secret-gitverse-extend-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    expect(handlers.onPatch).not.toHaveBeenCalled()
  })

  it.each<VaultSecretState>(['pending', 'active', 'expired', 'revoked'])(
    '%s без права записи: бейдж и подсказка есть, кнопок нет',
    async (state) => {
      await renderCard({ secret: stateMeta(state), canWrite: false })

      expect(query('secret-gitverse-state')!.textContent).toBe(
        enDict[`secrets.state.${state}` as keyof typeof enDict],
      )
      for (const action of ['fill', 'rotate', 'edit', 'revoke', 'restore', 'extend', 'delete']) {
        expect(query(`secret-gitverse-${action}`), `кнопки ${action} быть не должно`).toBeNull()
      }
    },
  )
})

/**
 * ADR-151: карточка `kv`-секрета показывает **число и имена** ключей из
 * `kindSpec.keys`. Значений в метаданных нет вообще (значение write-only), так
 * что в разметку карточки они попасть не могут — проверяем именно отсутствие
 * лишнего: длинный список обрезается, у других видов строки ключей нет.
 */
describe('SecretCard — вид kv (ADR-151)', () => {
  it('показывает число и имена ключей, но не значения', async () => {
    const container = await renderCard({
      secret: meta({ kind: 'kv', kindSpec: { keys: ['API_URL', 'TOKEN'] } }),
    })

    const line = query('secret-gitverse-kv-keys')
    expect(line, 'строка с ключами').toBeTruthy()
    expect(line!.textContent).toBe('2 keys: API_URL, TOKEN')
    // В разметке нет ни значения, ни его фрагментов: показываются только имена.
    expect(container.innerHTML).not.toContain('secret-value')
  })

  it('длинный список обрезается, а число ключей — полное', async () => {
    const keys = ['A_ONE', 'B_TWO', 'C_THREE', 'D_FOUR', 'E_FIVE', 'F_SIX', 'G_SEVEN']
    await renderCard({ secret: meta({ kind: 'kv', kindSpec: { keys } }) })

    const text = query('secret-gitverse-kv-keys')!.textContent ?? ''
    expect(text.startsWith('7 keys: A_ONE, B_TWO, C_THREE, D_FOUR, E_FIVE, F_SIX')).toBe(true)
    expect(text.endsWith('…')).toBe(true)
    // Седьмое имя в превью не попадает — карточка остаётся читаемой.
    expect(text).not.toContain('G_SEVEN')
  })

  it('у остальных видов (в том числе у text) строки ключей нет', async () => {
    await renderCard({ secret: meta({ kind: 'text', kindSpec: undefined }) })
    expect(query('secret-gitverse-kv-keys')).toBeNull()
  })

  it('kv без имён ключей (старый ответ сервера) не рисует строку', async () => {
    await renderCard({ secret: meta({ kind: 'kv', kindSpec: {} }) })
    expect(query('secret-gitverse-kv-keys')).toBeNull()
  })

  it('ротация kv: строки с именами ключей из метаданных, значения — под маской', async () => {
    await renderCard({ secret: meta({ kind: 'kv', kindSpec: { keys: ['API_URL', 'TOKEN'] } }) })
    await clickTestId('secret-gitverse-rotate')

    // Имена ключей известны из метаданных — список предзаполнен ими.
    const key0 = query('secret-gitverse-rotate-kv-row-0-key') as HTMLInputElement
    const key1 = query('secret-gitverse-rotate-kv-row-1-key') as HTMLInputElement
    expect(key0.value).toBe('API_URL')
    expect(key1.value).toBe('TOKEN')
    // Значения пусты (материала в метаданных нет) и показываются под маской.
    const value0 = query('secret-gitverse-rotate-kv-row-0-value') as HTMLTextAreaElement
    expect(value0.tagName).toBe('TEXTAREA')
    expect(value0.value).toBe('')
    expect(value0.style.textShadow).not.toBe('')
    // Второе поле существует и тоже под маской (значения обоих ключей пусты).
    expect(query('secret-gitverse-rotate-kv-row-1-value')!.getAttribute('data-testid')).toBeTruthy()

    await setInputValue('secret-gitverse-rotate-kv-row-0-value', 'https://api.local/v1')
    await setInputValue('secret-gitverse-rotate-kv-row-1-value', 'token-one')
    await clickTestId('secret-gitverse-rotate-submit')

    expect(handlers.onRotate).toHaveBeenCalledTimes(1)
    expect(handlers.onRotate.mock.calls[0]![0]).toEqual({
      value: '{"API_URL":"https://api.local/v1","TOKEN":"token-one"}',
    })
    // Значения не остаются в разметке карточки после отправки.
    expect(document.body.innerHTML).not.toContain('token-one')
  })
})

/**
 * Кит правой панели: карточка секрета — `PanelCard` (корень `li`, шапка с
 * иконкой/бейджами, сворачиваемые подробности). Детали свёрнуты по умолчанию,
 * но их содержимое остаётся в DOM; предупреждение о блокировке удаления и формы
 * живут вне `<details>`.
 */
describe('SecretCard — кит PanelCard', () => {
  it('корень — li, шапка с иконкой и бейджами, детали — свёрнутый details', async () => {
    await renderCard({ secret: meta({ hasRefresh: true }), refs: REFS })

    const root = query('secret-gitverse')!
    expect(root.tagName).toBe('LI')
    expect(root.querySelector('svg')).toBeTruthy()
    // Бейдж вида и refresh — в шапке карточки.
    expect(root.textContent).toContain(enDict['secrets.kind.token'])
    expect(root.textContent).toContain('refresh')

    const details = query('secret-gitverse-details') as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.tagName).toBe('DETAILS')
    expect(details.open).toBe(false)
    // Содержимое подробностей — в DOM (id, маска, метаданные, ссылки).
    expect(details.textContent).toContain('sec_1')
    expect(details.textContent).toContain('mask:0123456789abcdef')
    expect(details.textContent).toContain(enDict['secrets.meta.createdBy'])
    expect(query('secret-gitverse-id')!.closest('details')).toBe(details)
    expect(query('secret-gitverse-refs')!.closest('details')).toBe(details)
  })

  it('описание и подсказка состояния — в теле карточки (вне details)', async () => {
    await renderCard({ secret: stateMeta('revoked', { description: DESCRIPTION }) })

    const description = query('secret-gitverse-description')!
    expect(description.closest('details')).toBeNull()
    const hint = query('secret-gitverse-state-hint')!
    expect(hint.textContent).toBe(enDict['secrets.hint.revoked'])
    expect(hint.closest('details')).toBeNull()
    expect(hint.className).toContain('text-destructive')
  })

  it('блокировка удаления — только в подписи кнопки, отдельной строки нет', async () => {
    await renderCard({ refs: REFS })
    expect(query('secret-gitverse-delete-blocked')).toBeNull()
    expect(query('secret-gitverse-delete')!.getAttribute('title')).toBe(
      enDict['secrets.refs.deleteBlocked'],
    )
  })

  it('формы значения и продления — в теле карточки (вне details)', async () => {
    await renderCard({ secret: stateMeta('expired') })

    await clickTestId('secret-gitverse-extend')
    const form = query('secret-gitverse-extend-form')!
    expect(form).toBeTruthy()
    expect(form.closest('details')).toBeNull()
    // Действия — иконочные кнопки кита (иконка внутри, подпись в aria-label).
    const extend = query('secret-gitverse-extend') as HTMLButtonElement
    expect(extend.querySelector('svg')).toBeTruthy()
    expect(extend.getAttribute('title')).toBe(enDict['secrets.action.extend'])
  })
})
