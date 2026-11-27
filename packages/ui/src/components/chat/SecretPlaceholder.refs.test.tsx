import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { VaultSecretMeta } from '@itphx/synth-shared/types'

/**
 * ADR-153 §2: v2-ссылка на секрет `⟦SYNTH_SECRET:<адрес>⟧` в истории.
 *
 * Токен рисуется **чипом** `&имя` (`&имя:ключ` для `kv`): адрес длинный, а
 * человеку нужно имя. Значения в чипе нет и быть не может — его нет ни в
 * токене, ни в метаданных стора секретов (наружу отдаётся только маска).
 */
const mocks = vi.hoisted(() => ({
  auditRevealed: vi.fn(),
  listSecrets: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MARKDOWN_ALLOWED_ATTR, MARKDOWN_ALLOWED_TAGS } from './MarkdownContent'
import {
  SecretMarkdown,
  SecretPlainText,
  buildSecretRefChipModel,
  replaceSecretsInHtml,
  resolveSecretRefMeta,
  splitBySecretPlaceholders,
  type SecretRefChipTexts,
} from './SecretPlaceholder'
import { useSecretsStore } from '@/stores/secretsStore'
import { parseVaultSecretToken } from '@itphx/synth-shared/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HIDDEN_TEXT = 'Hidden'

const TEXTS: SecretRefChipTexts = {
  scopeInstance: 'instance secret',
  scopeProject: 'project secret',
  unavailable: 'unavailable',
  stateLabel: (state) => `state:${state}`,
}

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

/** Фабрика чипов как в компонентах: адрес → метаданные стора → модель. */
function chipFactory(items: Record<string, VaultSecretMeta[] | undefined>) {
  return (token: string) => {
    const ref = parseVaultSecretToken(token)
    if (!ref) return null
    return buildSecretRefChipModel(ref, resolveSecretRefMeta(ref, items), TEXTS)
  }
}

/** Полный pipeline как в MarkdownContent: lexer → parser → замена → sanitize. */
function renderMarkdown(
  content: string,
  items: Record<string, VaultSecretMeta[] | undefined>,
  secrets?: Record<string, string>,
) {
  const raw = marked.parser(marked.lexer(content))
  const withChips = replaceSecretsInHtml(raw, secrets, HIDDEN_TEXT, chipFactory(items))
  const html = DOMPurify.sanitize(withChips, {
    ALLOWED_TAGS: MARKDOWN_ALLOWED_TAGS,
    ALLOWED_ATTR: MARKDOWN_ALLOWED_ATTR,
  })
  return { withChips, html }
}

/**
 * Чип по подписи. Селектор `[data-secret-ref="&имя"]` в jsdom не работает:
 * `&` разбирается как CSS-nesting, а не как часть значения атрибута.
 */
function findChip(container: HTMLElement, label: string): HTMLElement | null {
  return (
    Array.from(container.querySelectorAll<HTMLElement>('.synth-secret-ref')).find(
      (el) => el.getAttribute('data-secret-ref') === label,
    ) ?? null
  )
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderNode(node: React.ReactNode): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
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

describe('v2-ссылка: чип в markdown-разметке', () => {
  it('токен превращается в чип `&имя` и переживает санитайзер', () => {
    const { html } = renderMarkdown('ключ ⟦SYNTH_SECRET:instance/gitverse-pat⟧ готов', {
      instance: [secret()],
    })
    const container = document.createElement('div')
    container.innerHTML = html
    const chip = findChip(container, '&gitverse-pat')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('&gitverse-pat')
    expect(chip!.getAttribute('title')).toBe(
      'instance secret · state:active · PAT для GitVerse',
    )
    // Сам адрес токена в разметке больше не встречается.
    expect(html).not.toContain('SYNTH_SECRET')
  })

  it('ключ `kv` показывается как `&имя:ключ`', () => {
    const { html } = renderMarkdown('⟦SYNTH_SECRET:corp-env:API_URL⟧', {
      instance: [secret({ id: 'sec_kv', name: 'corp-env', kind: 'kv', kindSpec: { keys: ['API_URL'] } })],
    })
    const container = document.createElement('div')
    container.innerHTML = html
    const chip = findChip(container, '&corp-env:API_URL')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('&corp-env:API_URL')
  })

  it('проектная ссылка: скоуп projects в подсказке', () => {
    const { html } = renderMarkdown('⟦SYNTH_SECRET:p1/deploy-key⟧', {
      p1: [secret({ id: 'sec_2', name: 'deploy-key', scope: 'project', projectId: 'p1', description: '' })],
    })
    const container = document.createElement('div')
    container.innerHTML = html
    const chip = findChip(container, '&deploy-key')
    expect(chip!.getAttribute('title')).toBe('project secret · state:active')
  })

  it('значение секрета не появляется ни в разметке, ни в атрибутах', () => {
    // Даже если карта legacy-значений содержит значение, v2-чип его не берёт:
    // у v2-токена значения на клиенте нет вообще.
    const secrets = { '⟦SYNTH_SECRET:instance/gitverse-pat⟧': 'sk-live-123456' }
    const { withChips, html } = renderMarkdown(
      'ключ ⟦SYNTH_SECRET:instance/gitverse-pat⟧',
      { instance: [secret()] },
      secrets,
    )
    for (const text of [withChips, html]) {
      expect(text).not.toContain('sk-live-123456')
      expect(text).not.toContain('mask:abcd')
    }
  })

  it('legacy-плейсхолдер сохраняет прежнее поведение (span synth-secret-ph)', () => {
    const { html } = renderMarkdown('ключ ⟦SYNTH_SECRET_1⟧', {}, {
      '⟦SYNTH_SECRET_1⟧': 'sk-legacy',
    })
    const container = document.createElement('div')
    container.innerHTML = html
    const span = container.querySelector('.synth-secret-ph')
    expect(span).not.toBeNull()
    expect(span!.getAttribute('data-ph')).toBe('⟦SYNTH_SECRET_1⟧')
    expect(span!.textContent).toBe(HIDDEN_TEXT)
  })

  it('невалидный адрес остаётся текстом (сообщение не ломается)', () => {
    const { html } = renderMarkdown('⟦SYNTH_SECRET:⟧', {})
    expect(html).not.toContain('data-secret-ref')
    expect(html).toContain('SYNTH_SECRET')
  })
})

describe('v2-ссылка: чипы в компонентах истории', () => {
  it('SecretMarkdown рисует чип из стора секретов (без значений)', async () => {
    useSecretsStore.setState({ items: { instance: [secret()] } })
    const container = await renderNode(
      <SecretMarkdown content="ключ ⟦SYNTH_SECRET:instance/gitverse-pat⟧ тут" />,
    )
    const chip = findChip(container, '&gitverse-pat')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('&gitverse-pat')
    expect(container.innerHTML).not.toContain('SYNTH_SECRET')
    expect(container.innerHTML).not.toContain('mask:abcd')
  })

  it('SecretPlainText рисует чип в plain-режиме сообщения пользователя', async () => {
    useSecretsStore.setState({ items: { instance: [secret()] } })
    const container = await renderNode(
      <SecretPlainText content="токен ⟦SYNTH_SECRET:instance/gitverse-pat⟧ и всё" />,
    )
    const chip = findChip(container, '&gitverse-pat')
    expect(chip).not.toBeNull()
    expect(container.querySelector('p')!.textContent).toBe('токен &gitverse-pat и всё')
  })

  it('секрет удалён (записи в сторе нет) — чип с пометкой «недоступен»', async () => {
    // Список прочитан (пустой) — значит записи действительно нет.
    useSecretsStore.setState({ items: { instance: [secret({ name: 'other' })] } })
    const container = await renderNode(
      <SecretPlainText content="⟦SYNTH_SECRET:instance/removed-pat⟧" />,
    )
    const chip = findChip(container, '&removed-pat')
    expect(chip).not.toBeNull()
    expect(chip!.getAttribute('data-secret-state')).toBe('unavailable')
    expect(chip!.textContent).toContain('unavailable')
  })

  it('отозванная запись — тоже пометка «недоступен»', async () => {
    useSecretsStore.setState({
      items: { instance: [secret({ state: 'revoked', revokedAt: '2026-02-01T00:00:00Z' })] },
    })
    const container = await renderNode(
      <SecretPlainText content="⟦SYNTH_SECRET:instance/gitverse-pat⟧" />,
    )
    const chip = findChip(container, '&gitverse-pat')
    expect(chip!.getAttribute('data-secret-state')).toBe('unavailable')
  })
})

describe('splitBySecretPlaceholders — сегменты ссылок', () => {
  it('разбивает текст, legacy-плейсхолдер и v2-ссылку', () => {
    expect(
      splitBySecretPlaceholders('a ⟦SYNTH_SECRET_1⟧ b ⟦SYNTH_SECRET:instance/x⟧ c'),
    ).toEqual([
      { type: 'text', value: 'a ' },
      { type: 'secret', value: '⟦SYNTH_SECRET_1⟧' },
      { type: 'text', value: ' b ' },
      { type: 'secret-ref', value: '⟦SYNTH_SECRET:instance/x⟧' },
      { type: 'text', value: ' c' },
    ])
  })

  it('текст без секретов — один текстовый сегмент', () => {
    expect(splitBySecretPlaceholders('просто текст')).toEqual([
      { type: 'text', value: 'просто текст' },
    ])
  })
})
