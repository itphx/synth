import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import type { VaultSecretMeta } from '@itphx/synth-shared/types'

/**
 * ADR-126 §6 / ADR-153 §2: `&`-пикер секретов.
 *
 * Пикер работает **только по метаданным** реестра секретов: имя, описание,
 * вид, скоуп и состояние. Значения не читаются и не показываются — у `kv`
 * видны лишь имена ключей (`kindSpec.keys`), которых достаточно для ссылки.
 */
const mocks = vi.hoisted(() => ({
  listSecrets: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SecretAutocomplete } from './SecretAutocomplete'
import { useSecretsStore } from '@/stores/secretsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

function secret(overrides: Partial<VaultSecretMeta> = {}): VaultSecretMeta {
  return {
    id: 'sec_1',
    name: 'gitverse-pat',
    description: 'PAT для GitVerse',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    createdBy: 'local',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    state: 'active',
    initialized: true,
    mask: 'mask:abcd',
    hasRefresh: false,
    revealable: true,
    ...overrides,
  }
}

function page(secrets: VaultSecretMeta[]) {
  return { secrets, total: secrets.length, offset: 0, limit: 100, next_offset: null }
}

interface PickerProps {
  query?: string
  projectId?: string | null
  onSelect?: (name: string, key: string | null) => void
  onClose?: () => void
  onMatchesChange?: (count: number) => void
}

async function renderPicker(props: PickerProps = {}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SecretAutocomplete
          query={props.query ?? ''}
          position={{ left: 0 }}
          projectId={props.projectId}
          onSelect={props.onSelect ?? (() => {})}
          onClose={props.onClose ?? (() => {})}
          onMatchesChange={props.onMatchesChange}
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
    statusError: null,
    revision: 0,
  })
  mocks.listSecrets.mockResolvedValue(page([secret()]))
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

describe('SecretAutocomplete — строки и состояния', () => {
  it('строка секрета: имя моно + описание второй строкой', async () => {
    const container = await renderPicker()
    const row = container.querySelector('[data-testid="secret-row-gitverse-pat"]')
    expect(row).not.toBeNull()
    const text = row!.textContent ?? ''
    expect(text).toContain('&gitverse-pat')
    expect(text).toContain('PAT для GitVerse')
  })

  it('инстансные и проектные секреты видны вместе', async () => {
    mocks.listSecrets.mockImplementation(async (ref: { scope: string }) =>
      ref.scope === 'instance'
        ? page([secret()])
        : page([
            secret({ id: 'sec_2', name: 'deploy-key', scope: 'project', projectId: 'p1' }),
          ]),
    )
    const container = await renderPicker({ projectId: 'p1' })
    expect(container.querySelector('[data-testid="secret-row-gitverse-pat"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="secret-row-deploy-key"]')).not.toBeNull()
    expect(mocks.listSecrets).toHaveBeenCalledWith({ scope: 'project', projectId: 'p1' })
  })

  it('фильтр по описанию оставляет совпадение, пустой результат — «ничего не найдено»', async () => {
    mocks.listSecrets.mockResolvedValue(
      page([
        secret(),
        secret({ id: 'sec_3', name: 'db-dsn', description: 'prod postgres' }),
      ]),
    )
    const container = await renderPicker({ query: 'postgres' })
    expect(container.querySelector('[data-testid="secret-row-db-dsn"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="secret-row-gitverse-pat"]')).toBeNull()

    const empty = await renderPicker({ query: 'нет-такого' })
    expect(empty.querySelector('[data-testid="secret-autocomplete-empty"]')).not.toBeNull()
    expect(empty.querySelector('[data-testid="secret-row-gitverse-pat"]')).toBeNull()
  })

  it('pending/revoked — неактивны: клик не выбирает, есть бейдж состояния', async () => {
    const onSelect = vi.fn()
    mocks.listSecrets.mockResolvedValue(
      page([
        secret({ name: 'not-filled', state: 'pending', initialized: false, mask: '' }),
        secret({ id: 'sec_4', name: 'gone', state: 'revoked', revokedAt: '2026-02-01T00:00:00Z' }),
      ]),
    )
    const container = await renderPicker({ onSelect })

    for (const name of ['not-filled', 'gone']) {
      const row = container.querySelector(`[data-testid="secret-row-${name}"]`) as HTMLButtonElement
      expect(row).not.toBeNull()
      expect(row.getAttribute('aria-disabled')).toBe('true')
      await act(async () => {
        row.click()
      })
    }
    expect(onSelect).not.toHaveBeenCalled()
    // Смысл состояния передан текстом, а не только цветом.
    expect(container.textContent).toContain('Awaiting value')
    expect(container.textContent).toContain('Revoked')
  })

  it('строки активных секретов считаются для Enter (onMatchesChange)', async () => {
    const onMatchesChange = vi.fn()
    await renderPicker({ onMatchesChange })
    expect(onMatchesChange).toHaveBeenCalledWith(1)
  })

  it('перечитывает реестр после мутации (revision стора)', async () => {
    const container = await renderPicker()
    expect(container.querySelector('[data-testid="secret-row-gitverse-pat"]')).not.toBeNull()
    const before = mocks.listSecrets.mock.calls.length

    mocks.listSecrets.mockResolvedValue(
      page([secret(), secret({ id: 'sec_5', name: 'new-token' })]),
    )
    await act(async () => {
      useSecretsStore.setState({ revision: useSecretsStore.getState().revision + 1 })
    })
    await act(async () => {})

    expect(mocks.listSecrets.mock.calls.length).toBeGreaterThan(before)
    expect(container.querySelector('[data-testid="secret-row-new-token"]')).not.toBeNull()
  })
})

describe('SecretAutocomplete — подменю `kv`', () => {
  const KV = secret({
    id: 'sec_kv',
    name: 'corp-env',
    kind: 'kv',
    description: 'переменные окружения',
    kindSpec: { keys: ['API_URL', 'DB_PASS'] },
  })

  it('`kv` раскрывается: «весь секрет» + имена ключей', async () => {
    mocks.listSecrets.mockResolvedValue(page([KV]))
    const container = await renderPicker()

    // До раскрытия ключей в списке нет.
    expect(container.querySelector('[data-testid="secret-row-corp-env-key-API_URL"]')).toBeNull()

    const row = container.querySelector('[data-testid="secret-row-corp-env"]') as HTMLButtonElement
    await act(async () => {
      row.click()
    })

    expect(container.querySelector('[data-testid="secret-row-corp-env-whole"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="secret-row-corp-env-key-API_URL"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="secret-row-corp-env-key-DB_PASS"]')).not.toBeNull()
  })

  it('выбор ключа отдаёт имя и ключ, выбор «весь секрет» — только имя', async () => {
    mocks.listSecrets.mockResolvedValue(page([KV]))
    const onSelect = vi.fn()
    const container = await renderPicker({ onSelect })

    await act(async () => {
      ;(container.querySelector('[data-testid="secret-row-corp-env"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      ;(
        container.querySelector('[data-testid="secret-row-corp-env-key-API_URL"]') as HTMLButtonElement
      ).click()
    })
    expect(onSelect).toHaveBeenCalledWith('corp-env', 'API_URL')

    await act(async () => {
      ;(
        container.querySelector('[data-testid="secret-row-corp-env-whole"]') as HTMLButtonElement
      ).click()
    })
    expect(onSelect).toHaveBeenCalledWith('corp-env', null)
  })

  it('в подменю нет значений — только имена ключей', async () => {
    mocks.listSecrets.mockResolvedValue(page([KV]))
    const container = await renderPicker()
    await act(async () => {
      ;(container.querySelector('[data-testid="secret-row-corp-env"]') as HTMLButtonElement).click()
    })
    // Значения `kv` живут в материале записи: в метаданных их нет вовсе.
    expect(container.innerHTML).not.toContain('secret-value')
    expect(container.textContent).toContain('API_URL')
  })

  it('запрос `имя:` сразу раскрывает подменю и фильтрует ключи по префиксу', async () => {
    mocks.listSecrets.mockResolvedValue(page([KV]))

    const expanded = await renderPicker({ query: 'corp-env:' })
    expect(
      expanded.querySelector('[data-testid="secret-row-corp-env-key-API_URL"]'),
    ).not.toBeNull()

    const filtered = await renderPicker({ query: 'corp-env:DB' })
    expect(
      filtered.querySelector('[data-testid="secret-row-corp-env-key-API_URL"]'),
    ).toBeNull()
    expect(
      filtered.querySelector('[data-testid="secret-row-corp-env-key-DB_PASS"]'),
    ).not.toBeNull()
  })

  it('Enter на запросе `имя:ключ` берёт строку, а не заголовок группы', async () => {
    mocks.listSecrets.mockResolvedValue(page([KV]))
    const onSelect = vi.fn()
    await renderPicker({ query: 'corp-env:API', onSelect })

    // Подсветка стоит на первой доступной строке — «весь секрет» (заголовок
    // раскрытой группы невыбираемый); ArrowDown ведёт к ключу.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })

    expect(onSelect).toHaveBeenCalledWith('corp-env', 'API_URL')
  })
})
