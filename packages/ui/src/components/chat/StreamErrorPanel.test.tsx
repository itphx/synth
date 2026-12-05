import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import type { StopReason } from '@/lib/stopReason'
import { StreamErrorPanel } from './StreamErrorPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface PanelOptions {
  errorType?: string
  error?: string
  stopReason?: StopReason
  onRetry?: () => void
  onHybridLogin?: () => void
  onCompact?: () => void
  onOpenOutputSettings?: () => void
}

async function renderPanel(options: PanelOptions): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <StreamErrorPanel
          error={options.error}
          errorType={options.errorType}
          stopReason={options.stopReason}
          onRetry={options.onRetry}
          onHybridLogin={options.onHybridLogin}
          onCompact={options.onCompact}
          onOpenOutputSettings={options.onOpenOutputSettings}
        />
      </I18nProvider>,
    )
  })
  return container
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined
}

/**
 * Подписи **действий** плашки (без переключателя «Детали»).
 *
 * «Детали» — служебный тумблер технических подробностей, а не действие по
 * смыслу ошибки: тесты про «кнопок нет» проверяют именно действия.
 */
function buttonLabels(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('button'))
    .filter((b) => b.getAttribute('data-testid') !== 'stream-error-panel-details')
    .map((b) => b.textContent?.trim() ?? '')
}

async function click(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

/** Раскрыть свёрнутый блок «Детали» (технические подробности живут там). */
async function openDetails(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector('[data-testid="stream-error-panel-details"]') as HTMLButtonElement | null
  expect(toggle).not.toBeNull()
  await act(async () => {
    toggle!.click()
  })
}

describe('StreamErrorPanel (B6: плашка финальной ошибки над полем ввода)', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  it('recoverable-ошибка (server_error) → текст + кнопка «Повторить»', async () => {
    let retried = 0
    const container = await renderPanel({
      errorType: 'server_error',
      error: 'Provider exploded',
      onRetry: () => { retried += 1 },
    })
    expect(container.textContent).toContain('Обработка остановлена: ошибка провайдера')
    // Сырой ответ провайдера — техническая деталь: в строке его нет (иначе он
    // читался как дубль причины), он в свёрнутых «Деталях».
    expect(container.textContent).not.toContain('Provider exploded')
    await openDetails(container)
    expect(container.textContent).toContain('Provider exploded')
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(retried).toBe(1)
  })

  it('network_error (актуальный тип ядра) → «Повторить»', async () => {
    let retried = false
    const container = await renderPanel({
      errorType: 'network_error',
      error: 'conn refused',
      onRetry: () => { retried = true },
    })
    expect(container.textContent).toContain('Обработка остановлена: ошибка провайдера')
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(retried).toBe(true)
  })

  it('клик по «Повторить» вызывает onRetry (rate_limit)', async () => {
    let clicked = false
    const container = await renderPanel({
      errorType: 'rate_limit',
      error: '429',
      onRetry: () => { clicked = true },
    })
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(clicked).toBe(true)
  })

  it('без onRetry кнопка не показывается даже для recoverable', async () => {
    const container = await renderPanel({ errorType: 'network', error: 'conn refused' })
    expect(findButton(container, 'Повторить')).toBeUndefined()
  })

  /**
   * Репорт владельца (`mx6dpptf-4g-lcwlc39v`, 403): при живом `auth_error`
   * кнопки не было, а после перезагрузки страницы она появлялась (durable-форма
   * видит `reason: provider_error` и считает его resumable). Причина устраняется
   * человеком (ключ/пара), поэтому «Повторить» обязана быть сразу. С аддендумом
   * ADR-041 (2026-12-02) настоящий 403 идёт как `access_denied`, а `auth_error`
   * остаётся за 401 и неверным ключом — оба дают «Повторить».
   */
  it('auth_error → локализованный текст про API-ключ + кнопка «Повторить»', async () => {
    let retried = 0
    const container = await renderPanel({
      errorType: 'auth_error',
      error: 'invalid key',
      onRetry: () => { retried += 1 },
    })
    expect(container.textContent).toContain('Ошибка аутентификации провайдера')
    expect(container.textContent).not.toContain('invalid key')
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(retried).toBe(1)
  })

  it('legacy auth → тот же текст про API-ключ + «Повторить»', async () => {
    const container = await renderPanel({
      errorType: 'auth',
      error: 'invalid key',
      onRetry: () => {},
    })
    expect(container.textContent).toContain('Ошибка аутентификации провайдера')
    expect(findButton(container, 'Повторить')).toBeDefined()
  })

  /**
   * 403 ≠ плохой ключ (аддендум ADR-041): провайдер закрыл доступ к **модели**
   * (тариф/регион/временный бан) — повтор осмыслен, но человеку нужен свой
   * текст («проверьте доступ/тариф или смените модель»), а сырой ответ
   * провайдера остаётся технической деталью.
   */
  it('access_denied → свой текст про 403, сырой текст провайдера и «Повторить»', async () => {
    let retried = 0
    const container = await renderPanel({
      errorType: 'access_denied',
      error: 'OpenAI API error 403: 403 Forbidden',
      onRetry: () => { retried += 1 },
    })
    expect(container.textContent).toContain('Провайдер закрыл доступ к модели (403)')
    // Сырой текст провайдера — техническая деталь в «Деталях», не в строке:
    // под заголовком он читался как дубль той же причины (репорт владельца).
    expect(container.textContent).not.toContain('403 Forbidden')
    await openDetails(container)
    expect(container.textContent).toContain('403 Forbidden')
    // Это НЕ текст про ключ.
    expect(container.textContent).not.toContain('Ошибка аутентификации провайдера')
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(retried).toBe(1)
  })

  /**
   * Тупик «контекст не влез»: повтор того же запроса упрётся в то же окно,
   * поэтому вместо «Повторить» — осмысленное действие «Сжать контекст».
   */
  it('context_length → «Сжать контекст», БЕЗ «Повторить» и сырого текста', async () => {
    let compacted = 0
    const container = await renderPanel({
      errorType: 'context_length',
      error: 'ctx exceeded',
      onRetry: () => {},
      onCompact: () => { compacted += 1 },
    })
    expect(container.textContent).toContain('Контекстное окно модели превышено')
    expect(container.textContent).not.toContain('ctx exceeded')
    expect(findButton(container, 'Повторить')).toBeUndefined()
    const btn = findButton(container, 'Сжать контекст')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(compacted).toBe(1)
  })

  it('context_length без onCompact → ни одной кнопки (чужое действие не подставляем)', async () => {
    const container = await renderPanel({
      errorType: 'context_length',
      error: 'ctx exceeded',
      onRetry: () => {},
    })
    expect(buttonLabels(container)).toEqual([])
  })

  /** Тупик «бюджет вывода»: повтор не вырастит `max_tokens` — ведём в настройки. */
  it('output_limit → «Настроить лимит вывода», БЕЗ «Повторить»', async () => {
    let opened = 0
    const container = await renderPanel({
      errorType: 'output_limit',
      error: 'finish_reason: length',
      onRetry: () => {},
      onOpenOutputSettings: () => { opened += 1 },
    })
    expect(container.textContent).toContain('Ответ обрезан лимитом вывода')
    expect(findButton(container, 'Повторить')).toBeUndefined()
    const btn = findButton(container, 'Настроить лимит вывода')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(opened).toBe(1)
  })

  it('no_user_query → только подсказка «Напишите новое сообщение», кнопок нет', async () => {
    const container = await renderPanel({
      errorType: 'no_user_query',
      error: 'no user query found in messages',
      onRetry: () => {},
      onCompact: () => {},
      onOpenOutputSettings: () => {},
    })
    expect(container.textContent).toContain('Напишите новое сообщение')
    expect(buttonLabels(container)).toEqual([])
  })

  it('validation → только подсказка про запрос, кнопок нет', async () => {
    const container = await renderPanel({
      errorType: 'validation',
      error: 'Compression response does not match the required template',
      onRetry: () => {},
    })
    expect(container.textContent).toContain('Похоже на ошибку в запросе')
    expect(buttonLabels(container)).toEqual([])
  })

  it('remote_auth_expired → текст «сессия истекла» + кнопка входа, без «Повторить» и сырого текста', async () => {
    let relogin = 0
    const container = await renderPanel({
      errorType: 'remote_auth_expired',
      error: 'server session expired',
      onRetry: () => {},
      onHybridLogin: () => { relogin += 1 },
    })
    expect(container.textContent).toContain('Сессия на сервере истекла — войдите в гибрид заново')
    expect(container.textContent).not.toContain('server session expired')
    expect(findButton(container, 'Повторить')).toBeUndefined()
    const login = findButton(container, 'Войти в гибрид заново')
    expect(login).toBeDefined()
    await click(login!)
    expect(relogin).toBe(1)
  })

  /**
   * Durable-форма (`stopReason`): типа ошибки нет — «Повторить» решается по
   * `resumable` из таблицы причин, смысловые действия тупиков **не**
   * используются (выбрать действие не по чему).
   */
  it('durable-форма: resumable-причина → «Повторить», колбэки тупиков игнорируются', async () => {
    let retried = 0
    let compacted = 0
    const container = await renderPanel({
      stopReason: 'provider_error',
      error: 'boom',
      onRetry: () => { retried += 1 },
      onCompact: () => { compacted += 1 },
      onOpenOutputSettings: () => { retried += 100 },
    })
    expect(container.textContent).toContain('Обработка остановлена: ошибка провайдера')
    // Сырого текста в durable-форме нет.
    expect(container.textContent).not.toContain('boom')
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await click(btn!)
    expect(retried).toBe(1)
    expect(compacted).toBe(0)
  })

  it('durable-форма: неповторяемая причина (шаги) → без кнопок', async () => {
    const container = await renderPanel({
      stopReason: 'steps_limit',
      onRetry: () => {},
    })
    expect(buttonLabels(container)).toEqual([])
  })
})
