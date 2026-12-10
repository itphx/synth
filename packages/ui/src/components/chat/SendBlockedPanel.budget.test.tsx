/**
 * SendBlockedPanel: исчерпанный бюджет (`429 BUDGET_EXHAUSTED`).
 *
 * Ядро отдаёт `details {scope, period, limit, used, currency}`. Плашка обязана
 * назвать период и сумму («израсходовано X из Y»), а подсказка — объяснить
 * разницу режимов: мягкий лимит доигрывает текущий ход, жёсткий отклоняет
 * запросы сразу. Общий тост «ошибка отправки» для этого кода не дублируется
 * (это решение `useSessionComposer`), поэтому плашка — единственный носитель
 * объяснения.
 *
 * Тексты берутся из реального словаря (`en`), чтобы тест падал и при
 * рассинхроне ключей i18n, а не только разметки.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SendBlockedPanel, sendBlockedFromError } from './SendBlockedPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function render(state: Parameters<typeof SendBlockedPanel>[0]['state']): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SendBlockedPanel state={state} />
      </I18nProvider>,
    )
  })
  await flush()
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

/** Ошибка отправки от ядра: `429 BUDGET_EXHAUSTED` + детали лимита. */
function budgetError(details: unknown) {
  return Object.assign(new Error('BUDGET_EXHAUSTED'), {
    status: 429,
    code: 'BUDGET_EXHAUSTED',
    details,
  })
}

describe('SendBlockedPanel: BUDGET_EXHAUSTED', () => {
  it('разбирает детали лимита из details', () => {
    const parsed = sendBlockedFromError(budgetError({
      scope: 'user',
      period: 'month',
      limit: 20,
      used: 25.5,
      currency: 'USD',
    }))

    expect(parsed).toEqual({
      code: 'BUDGET_EXHAUSTED',
      budget: { scope: 'user', period: 'month', limit: 20, used: 25.5, currency: 'USD' },
    })
  })

  it('мусор в details не ломает разбор', () => {
    const parsed = sendBlockedFromError(budgetError({ limit: 'много', period: 42, currency: null }))
    expect(parsed).toEqual({ code: 'BUDGET_EXHAUSTED' })
    // Пустой объект деталей — тоже без `budget` (нечего показывать).
    expect(sendBlockedFromError(budgetError({}))).toEqual({ code: 'BUDGET_EXHAUSTED' })
    expect(sendBlockedFromError(budgetError(undefined))).toEqual({ code: 'BUDGET_EXHAUSTED' })
  })

  it('плашка называет период, расход и предел, плюс подсказку про режимы', async () => {
    const container = await render({
      code: 'BUDGET_EXHAUSTED',
      budget: { scope: 'user', period: 'month', limit: 20, used: 25.5, currency: 'USD' },
    })

    const panel = container.querySelector('[data-testid="send-blocked-panel"]')
    expect(panel).not.toBeNull()
    // Лимит расхода — предупреждение, а не красная ошибка провайдера.
    expect(panel?.getAttribute('data-variant')).toBe('warning')

    const text = panel?.textContent ?? ''
    expect(text).toContain('Budget limit reached for the month')
    expect(text).toContain('$25.50')
    expect(text).toContain('$20.00')

    const hint = container.querySelector('[data-testid="send-blocked-budget-hint"]')
    expect(hint?.textContent).toContain('Soft limit')
    expect(hint?.textContent).toContain('administrator')
  })

  it('день как период и RUB в валюте лимита', async () => {
    const container = await render({
      code: 'BUDGET_EXHAUSTED',
      budget: { period: 'day', limit: 100, used: 150, currency: 'RUB' },
    })

    const text = container.textContent ?? ''
    expect(text).toContain('for the day')
    expect(text).toContain('RUB')
  })

  it('неполные детали — общий текст вместо выдуманных чисел', async () => {
    const container = await render({ code: 'BUDGET_EXHAUSTED' })

    const panel = container.querySelector('[data-testid="send-blocked-panel"]')
    expect(panel?.textContent).toContain('Budget limit reached')
    expect(panel?.textContent).not.toContain('undefined')
    expect(panel?.textContent).not.toContain('NaN')
  })

  it('прочие коды по-прежнему не превращаются в плашку бюджета', () => {
    expect(sendBlockedFromError(Object.assign(new Error('x'), { code: 'SOMETHING_ELSE' }))).toBeNull()
    expect(sendBlockedFromError(null)).toBeNull()
  })
})
