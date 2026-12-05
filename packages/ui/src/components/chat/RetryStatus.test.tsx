/**
 * Плашка автоповтора (`RetryStatus`): **одна** строка + причина в деталях.
 *
 * Матрица показа (docs/MESSAGE_FLOW.md §6.2) от места не зависит — выбор якоря
 * делает `MessageList`, поэтому компонент тестируется отдельно от ленты.
 *
 * Проверяем:
 *   • строка (`retry-row`) — счётчик и кнопки, **без** причины: длинный текст
 *     причины распирал плашку на две-три строки и уводил кнопки (репорт
 *     владельца);
 *   • причина (`retry-reason`) — первой строкой внутри `<details>`, доступна
 *     после раскрытия; локализуется по `errorType` (общий маппинг
 *     `retryReasonKey`);
 *   • детали — нативный `<details data-testid="retry-details">` (по умолчанию
 *     свёрнут), внутри: причина, тип ошибки, **сырой** ответ провайдера и
 *     интервал;
 *   • `errorType` нет (старое ядро / восстановление из `activity.retry`) —
 *     причины и строки типа нет, детали остаются с интервалом;
 *   • кнопки «Повторить сейчас»/«Отменить» не менялись.
 */
import { describe, it, expect, afterEach, beforeAll } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { RetryStatus } from './RetryStatus'
import type { StreamRetry } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderRetry(retry: StreamRetry): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <RetryStatus retry={retry} onRetryNow={() => {}} onCancelRetry={() => {}} />
      </I18nProvider>,
    )
  })
  return container
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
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

const BASE: StreamRetry = { streamId: 's-1', attempt: 2, maxRetries: 3, retryInMs: 5000 }

/** Строка плашки — та, что несёт счётчик и кнопки (причины в ней быть не должно). */
function rowOf(container: HTMLElement): HTMLElement {
  const row = container.querySelector('[data-testid="retry-row"]') as HTMLElement
  expect(row).not.toBeNull()
  return row
}

function detailsOf(container: HTMLElement): HTMLDetailsElement {
  const details = container.querySelector('[data-testid="retry-details"]') as HTMLDetailsElement
  expect(details).not.toBeNull()
  return details
}

describe('RetryStatus: одна строка, причина в деталях', () => {
  it('строка — счётчик и кнопки, причины в ней нет (ru)', async () => {
    // Причина берётся из ключа `retryReasonKey`; движковые `router.*` живут в
    // ru-словаре UI (в en их намеренно нет — см. следующий кейс).
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({ ...BASE, errorType: 'rate_limit' })

      const row = rowOf(container)
      expect(row.textContent).toContain('Повторная попытка 2/3')
      // Причина переехала в детали — в строке её нет.
      expect(row.textContent).not.toContain('Превышен лимит частоты запросов')
      expect(row.querySelector('[data-testid="retry-reason"]')).toBeNull()
      // Кнопки — в той же строке, что и счётчик (не уехали под текст причины).
      expect(row.querySelectorAll('button')).toHaveLength(2)
      expect(row.querySelector('button[title="Повторить сейчас"]')).not.toBeNull()
      expect(row.querySelector('button[title="Отменить"]')).not.toBeNull()
    } finally {
      useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    }
  })

  it('причина — первой строкой внутри «Деталей», доступна после раскрытия', async () => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({ ...BASE, errorType: 'rate_limit' })

      const details = detailsOf(container)
      // По умолчанию свёрнуто — причина не «висит» в ленте.
      expect(details.open).toBe(false)
      // Причина — внутри деталей (а не в строке плашки).
      const reason = details.querySelector('[data-testid="retry-reason"]') as HTMLElement
      expect(reason).not.toBeNull()
      expect(reason.textContent).toContain('Превышен лимит частоты запросов')
      // Первая строка содержимого деталей: причина идёт до типа/сырого
      // ответа/интервала.
      const content = details.querySelector('div') as HTMLElement
      expect(content.firstElementChild).toBe(reason)

      // Раскрытие ничего не теряет: причина на месте.
      details.open = true
      await act(async () => {})
      expect(details.open).toBe(true)
      expect(details.querySelector('[data-testid="retry-reason"]')?.textContent)
        .toContain('Превышен лимит частоты запросов')
    } finally {
      useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    }
  })

  /**
   * en-словарь не дублирует движковые ключи (конвенция `engine-keys.test.ts`):
   * `t()` вернёт сам ключ, и показывать его пользователю нельзя. Фоллбек —
   * сырой текст ошибки провайдера (ядро уже обфусцировало), а если текста нет —
   * идентификатор типа.
   */
  it('en без перевода — фоллбек на сырой текст провайдера, не ключ', async () => {
    const container = await renderRetry({
      ...BASE,
      errorType: 'rate_limit',
      error: 'rate limit exceeded (provider)',
    })
    const reason = container.querySelector('[data-testid="retry-reason"]') as HTMLElement
    expect(reason.textContent).toContain('rate limit exceeded (provider)')
    expect(reason.textContent).not.toContain('router.')
    // Причина уже показана сырым текстом — второй строкой его не дублируем.
    expect(container.querySelector('[data-testid="retry-details-error"]')).toBeNull()
  })

  it('en без перевода и без текста ошибки — идентификатор типа, не ключ', async () => {
    const container = await renderRetry({ ...BASE, errorType: 'network_error' })
    const reason = container.querySelector('[data-testid="retry-reason"]') as HTMLElement
    expect(reason.textContent).toBe('network_error')
  })

  it('детали — свёрнутый <details> с причиной, типом ошибки и интервалом', async () => {
    const container = await renderRetry({
      ...BASE,
      errorType: 'rate_limit',
      error: 'Request rate limit exceeded',
    })

    const details = detailsOf(container)
    expect(details).toBeInstanceOf(HTMLDetailsElement)
    expect(details.open).toBe(false)
    // Стрелка поворота — тот же приём, что в `ProcessesTab`/`DebugModal`.
    expect(details.querySelector('summary .group-open\\:rotate-90')).not.toBeNull()
    // Причина (en без перевода — сырой текст) + тип ошибки идентификатором.
    expect(container.querySelector('[data-testid="retry-reason"]')?.textContent)
      .toContain('Request rate limit exceeded')
    expect(container.querySelector('[data-testid="retry-details-type"]')?.textContent)
      .toContain('rate_limit')
    // Сырой ответ не дублируется: он уже показан причиной (перевода нет).
    expect(container.querySelector('[data-testid="retry-details-error"]')).toBeNull()
    expect(container.querySelector('[data-testid="retry-details-interval"]')?.textContent)
      .toContain('5 s')
  })

  it('ru: сырой ответ провайдера — отдельной строкой деталей (причина — перевод)', async () => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({
        ...BASE,
        errorType: 'rate_limit',
        error: 'Request rate limit exceeded',
      })
      expect(container.querySelector('[data-testid="retry-reason"]')?.textContent)
        .toContain('Превышен лимит частоты запросов')
      expect(container.querySelector('[data-testid="retry-details-type"]')?.textContent)
        .toContain('rate_limit')
      expect(container.querySelector('[data-testid="retry-details-error"]')?.textContent)
        .toContain('Request rate limit exceeded')
    } finally {
      useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    }
  })

  it('без errorType причины и типа нет — детали остаются с интервалом', async () => {
    const container = await renderRetry({ ...BASE })

    expect(container.querySelector('[data-testid="retry-reason"]')).toBeNull()
    expect(container.querySelector('[data-testid="retry-details-type"]')).toBeNull()
    expect(container.querySelector('[data-testid="retry-details-error"]')).toBeNull()
    expect(container.querySelector('[data-testid="retry-details-interval"]')?.textContent)
      .toContain('5 s')
  })

  it('кнопки «Повторить сейчас»/«Отменить» на месте', async () => {
    const container = await renderRetry({ ...BASE, errorType: 'timeout' })

    expect(container.querySelector('button[title="Retry now"]')).not.toBeNull()
    expect(container.querySelector('button[title="Cancel"]')).not.toBeNull()
  })

  it('неизвестный тип ошибки — общая причина, без выдуманного текста', async () => {
    const container = await renderRetry({ ...BASE, errorType: 'server_error' })

    // `server_error` своего текста не имеет → `chat.streamError.generic`.
    expect(container.querySelector('[data-testid="retry-reason"]')?.textContent)
      .toContain('Processing stopped: provider error')
  })
})
