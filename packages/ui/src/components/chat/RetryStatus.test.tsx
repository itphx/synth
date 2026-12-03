/**
 * Плашка автоповтора (`RetryStatus`): причина в строке + свёрнутые детали.
 *
 * Матрица показа (docs/MESSAGE_FLOW.md §6.2) от места не зависит — выбор якоря
 * делает `MessageList`, поэтому компонент тестируется отдельно от ленты.
 *
 * Проверяем:
 *   • причина локализуется по `errorType` (общий маппинг `retryReasonKey`), в
 *     строке — счётчик и причина;
 *   • детали — нативный `<details data-testid="retry-details">` (по умолчанию
 *     свёрнут), внутри: тип ошибки, **сырой** ответ провайдера и интервал;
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

describe('RetryStatus: причина и детали', () => {
  it('в строке — счётчик и локализованная причина по errorType (ru)', async () => {
    // Причина берётся из ключа `retryReasonKey`; движковые `router.*` живут в
    // ru-словаре UI (в en их намеренно нет — см. следующий кейс).
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({ ...BASE, errorType: 'rate_limit' })

      const row = container.querySelector('[data-testid="retry-status"]') as HTMLElement
      expect(row.textContent).toContain('Повторная попытка 2/3')
      const reason = container.querySelector('[data-testid="retry-reason"]') as HTMLElement
      expect(reason).not.toBeNull()
      expect(reason.textContent).toContain('Превышен лимит частоты запросов')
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
  })

  it('en без перевода и без текста ошибки — идентификатор типа, не ключ', async () => {
    const container = await renderRetry({ ...BASE, errorType: 'network_error' })
    const reason = container.querySelector('[data-testid="retry-reason"]') as HTMLElement
    expect(reason.textContent).toBe('network_error')
  })

  it('детали — свёрнутый <details> с типом, сырым ответом провайдера и интервалом', async () => {
    const container = await renderRetry({
      ...BASE,
      errorType: 'rate_limit',
      error: 'Request rate limit exceeded',
    })

    const details = container.querySelector('[data-testid="retry-details"]') as HTMLDetailsElement
    expect(details).not.toBeNull()
    expect(details).toBeInstanceOf(HTMLDetailsElement)
    // По умолчанию свёрнуто: причина в строке, техника — за раскрытием.
    expect(details.open).toBe(false)
    // Стрелка поворота — тот же приём, что в `ProcessesTab`/`DebugModal`.
    expect(details.querySelector('summary .group-open\\:rotate-90')).not.toBeNull()
    expect(container.querySelector('[data-testid="retry-details-type"]')?.textContent)
      .toContain('Request rate limit exceeded')
    expect(container.querySelector('[data-testid="retry-details-error"]')?.textContent)
      .toContain('Request rate limit exceeded')
    expect(container.querySelector('[data-testid="retry-details-interval"]')?.textContent)
      .toContain('5 s')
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
