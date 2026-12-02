import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { StreamErrorPanel } from './StreamErrorPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderPanel(
  errorType: string,
  error: string,
  onRetry?: () => void,
  onHybridLogin?: () => void,
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <StreamErrorPanel
          error={error}
          errorType={errorType}
          onRetry={onRetry}
          onHybridLogin={onHybridLogin}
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

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

describe('StreamErrorPanel (B6: плашка финальной ошибки над полем ввода)', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  it('recoverable-ошибка (server_error) → текст + кнопка «Повторить»', async () => {
    const container = await renderPanel('server_error', 'Provider exploded', () => {})
    expect(container.textContent).toContain('Обработка остановлена: ошибка провайдера')
    expect(container.textContent).toContain('Provider exploded')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Повторить',
    )
    expect(btn).toBeDefined()
  })

  it('context_length → локализованный текст, БЕЗ кнопки «Повторить»', async () => {
    const container = await renderPanel('context_length', 'ctx exceeded', () => {})
    expect(container.textContent).toContain('Контекстное окно модели превышено')
    expect(container.textContent).not.toContain('ctx exceeded')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Повторить',
    )
    expect(btn).toBeUndefined()
  })

  /**
   * Репорт владельца (`mx6dpptf-4g-lcwlc39v`, 403): при живом `auth_error`
   * кнопки не было, а после перезагрузки страницы она появлялась (durable-форма
   * видит `reason: provider_error` и считает его resumable). Причина устраняется
   * человеком (ключ/пара), поэтому «Повторить» обязана быть сразу.
   */
  it('auth_error → локализованный текст про API-ключ + кнопка «Повторить»', async () => {
    let retried = 0
    const container = await renderPanel('auth_error', 'invalid key', () => { retried += 1 })
    expect(container.textContent).toContain('Ошибка аутентификации провайдера')
    expect(container.textContent).not.toContain('invalid key')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Повторить',
    )
    expect(btn).toBeDefined()
    btn!.click()
    expect(retried).toBe(1)
  })

  it('legacy auth → тот же текст про API-ключ + «Повторить»', async () => {
    const container = await renderPanel('auth', 'invalid key', () => {})
    expect(container.textContent).toContain('Ошибка аутентификации провайдера')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Повторить',
    )
    expect(btn).toBeDefined()
  })

  it('remote_auth_expired → текст «сессия истекла» + кнопка входа, без «Повторить» и сырого текста', async () => {
    let relogin = 0
    const container = await renderPanel(
      'remote_auth_expired',
      'server session expired',
      () => {},
      () => {
        relogin += 1
      },
    )
    expect(container.textContent).toContain('Сессия на сервере истекла — войдите в гибрид заново')
    expect(container.textContent).not.toContain('server session expired')
    expect(findButton(container, 'Повторить')).toBeUndefined()
    const login = findButton(container, 'Войти в гибрид заново')
    expect(login).toBeDefined()
    await act(async () => {
      login!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(relogin).toBe(1)
  })

  it('network_error (актуальный тип ядра) → «Повторить»', async () => {
    let retried = false
    const container = await renderPanel('network_error', 'conn refused', () => {
      retried = true
    })
    expect(container.textContent).toContain('Обработка остановлена: ошибка провайдера')
    const btn = findButton(container, 'Повторить')
    expect(btn).toBeDefined()
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(retried).toBe(true)
  })

  it('клик по «Повторить» вызывает onRetry', async () => {
    let clicked = false
    const container = await renderPanel('rate_limit', '429', () => { clicked = true })
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Повторить',
    )
    expect(btn).toBeDefined()
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(clicked).toBe(true)
  })

  it('без onRetry кнопка не показывается даже для recoverable', async () => {
    const container = await renderPanel('network', 'conn refused')
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Повторить',
    )
    expect(btn).toBeUndefined()
  })
})
