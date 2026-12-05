/**
 * Баннер автоповтора (`RetryBanner`) над композером: **одна** строка + причина
 * в «Деталях».
 *
 * Решение владельца 2026-12-05: плашка в ленте жила «своей жизнью» — её якорь
 * зависел от того, успел ли прийти контент (до первого чанка — у реплики, после
 * — внизу последнего сегмента), а при повторах якорь терялся вовсе (каждая
 * попытка открывает новый ход). Индикатор переехал в жёлтый баннер над полем
 * ввода: он не привязан к ленте и виден всегда.
 *
 * Проверяем:
 *   • баннер есть, пока в сторе есть состояние ретрая, и его нет без него;
 *   • строка — счётчик и кнопки, **без** причины (длинный текст распирал
 *     плашку и уводил кнопки);
 *   • причина/тип/сырой ответ/интервал — в свёрнутом блоке «Детали»;
 *   • дедлайн прошёл — «Повтор выполняется…» без числа;
 *   • без `retryAt` (старое ядро) — прежний отсчёт от `retryInMs`;
 *   • en без перевода — фоллбек на сырой текст провайдера, не ключ.
 */
import { describe, it, expect, afterEach, beforeAll } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { RetryBanner } from './RetryBanner'
import { useChatStore, type StreamRetry } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderRetry(retry: StreamRetry | null): Promise<HTMLElement> {
  // Баннер читает состояние из стора (как в приложении) — кладём его туда.
  useChatStore.setState({ retryBySession: retry ? { s1: retry } : {} })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <RetryBanner sessionId="s1" />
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
  useChatStore.setState({ retryBySession: {} })
})

/**
 * Базовое состояние повтора: **с дедлайном** — только из него считается
 * остаток (длительность `retry_in` удалена из контракта).
 */
const BASE: StreamRetry = { attempt: 2, maxRetries: 3, retryAt: Date.now() + 5000 }

/** Строка баннера — та, что несёт счётчик и кнопки (причины в ней быть не должно). */
function rowOf(container: HTMLElement): HTMLElement {
  const banner = container.querySelector('[data-testid="retry-banner"]') as HTMLElement
  expect(banner).not.toBeNull()
  const row = banner.firstElementChild as HTMLElement
  expect(row).not.toBeNull()
  return row
}

/** Кнопка-переключатель «Детали» (содержимое рендерится только после клика). */
function detailsToggle(container: HTMLElement): HTMLButtonElement {
  const toggle = container.querySelector('[data-testid="retry-banner-details"]') as HTMLButtonElement
  expect(toggle).not.toBeNull()
  return toggle
}

async function openDetails(container: HTMLElement): Promise<HTMLElement> {
  const toggle = detailsToggle(container)
  await act(async () => {
    toggle.click()
  })
  return container
}

describe('RetryBanner: одна строка, причина в деталях', () => {
  it('нет состояния ретрая — баннера нет', async () => {
    const container = await renderRetry(null)
    expect(container.querySelector('[data-testid="retry-banner"]')).toBeNull()
  })

  it('строка — счётчик и кнопки, причины в ней нет (ru)', async () => {
    // Причина берётся из ключа `retryReasonKey`; движковые `router.*` живут в
    // ru-словаре UI (в en их намеренно нет — см. кейс с фоллбеком).
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({ ...BASE, errorType: 'rate_limit' })

      const row = rowOf(container)
      expect(row.textContent).toContain('Повторная попытка 2/3')
      // Причина живёт в деталях — в строке её нет.
      expect(row.textContent).not.toContain('Превышен лимит частоты запросов')
      expect(row.querySelector('[data-testid="retry-reason"]')).toBeNull()
      // Кнопки — в той же строке, что и счётчик.
      expect(row.querySelector('button[title="Повторить сейчас"]')).not.toBeNull()
      expect(row.querySelector('button[title="Отменить"]')).not.toBeNull()
    } finally {
      useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    }
  })

  it('причина — в «Деталях», доступна после раскрытия (ru)', async () => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({ ...BASE, errorType: 'rate_limit' })
      // По умолчанию свёрнуто — причины в DOM нет.
      expect(container.querySelector('[data-testid="retry-reason"]')).toBeNull()

      await openDetails(container)
      const reason = container.querySelector('[data-testid="retry-reason"]') as HTMLElement
      expect(reason).not.toBeNull()
      expect(reason.textContent).toContain('Превышен лимит частоты запросов')
      // Причина — первой строкой содержимого деталей.
      const content = reason.parentElement as HTMLElement
      expect(content.firstElementChild).toBe(reason)
    } finally {
      useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    }
  })

  it('детали: тип ошибки и сырой ответ (интервала нет — он выводился из retry_in)', async () => {
    const container = await renderRetry({
      ...BASE,
      errorType: 'rate_limit',
      error: 'Request rate limit exceeded',
    })
    await openDetails(container)
    // en без перевода — причина = сырой текст провайдера (не ключ).
    expect(container.querySelector('[data-testid="retry-reason"]')?.textContent)
      .toContain('Request rate limit exceeded')
    expect(container.querySelector('[data-testid="retry-details-type"]')?.textContent)
      .toContain('rate_limit')
    // Сырой ответ не дублируется: он уже показан причиной.
    expect(container.querySelector('[data-testid="retry-details-error"]')).toBeNull()
    // Интервала в деталях нет: длительность `retry_in` удалена из контракта,
    // единственный источник времени — дедлайн (`retryAt`).
    expect(container.querySelector('[data-testid="retry-details-interval"]')).toBeNull()
  })

  it('ru: сырой ответ провайдера — отдельной строкой деталей (причина — перевод)', async () => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    try {
      const container = await renderRetry({
        ...BASE,
        errorType: 'rate_limit',
        error: 'Request rate limit exceeded',
      })
      await openDetails(container)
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

  it('дедлайн прошёл → «Повтор выполняется…» без числа', async () => {
    const container = await renderRetry({ ...BASE, retryAt: Date.now() - 1000 })
    const row = rowOf(container)
    expect(row.textContent).toContain('Retry in progress')
    expect(row.textContent).not.toContain('in 0 s')
  })

  it('дедлайн в будущем → счётчик от дедлайна', async () => {
    const container = await renderRetry({ ...BASE, retryAt: Date.now() + 4000 })
    const row = rowOf(container)
    expect(row.textContent).toContain('Retry 2/3')
    expect(row.textContent).not.toContain('Retry in progress')
  })

  it('без retryAt (старое ядро) → «Retry in progress», без выдуманного числа', async () => {
    // Длительность `retry_in` удалена из контракта: неизвестный дедлайн — это
    // «повтор идёт», а не «через N с» из воздуха.
    const container = await renderRetry({ attempt: 2, maxRetries: 3 })
    const row = rowOf(container)
    expect(row.textContent).toContain('Retry in progress')
    expect(row.textContent).not.toContain('in 0 s')
  })

  it('без errorType причины и типа нет — «Деталей» нет вовсе', async () => {
    // Показывать в деталях нечего (причина/тип/интервал отсутствуют) — блок не
    // рендерится, строка остаётся одной.
    const container = await renderRetry({ ...BASE })
    expect(container.querySelector('[data-testid="retry-banner-details"]')).toBeNull()
    expect(container.querySelector('[data-testid="retry-reason"]')).toBeNull()
    expect(rowOf(container).textContent).toContain('Retry 2/3')
  })
})
