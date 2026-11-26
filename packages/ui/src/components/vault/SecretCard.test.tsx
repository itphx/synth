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

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import type { VaultSecretMeta } from '@itphx/synth-shared'
import type { VaultSecretRef } from '@/lib/api/synthApi'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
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
          onPatch={vi.fn()}
          onRotate={vi.fn()}
          onDelete={vi.fn()}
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
    expect(query('secret-gitverse-delete-blocked')!.textContent).toBe(
      enDict['secrets.refs.deleteBlocked'],
    )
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
    const row = id!.parentElement!
    expect(row.textContent).toContain(enDict['secrets.meta.id'])
    expect(row.textContent).toContain('sec_7f3a91')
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
