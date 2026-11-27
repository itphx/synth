/**
 * Мягкая пометка хода (событие `turn.warning`, `kind: 'no-action-after-error'`).
 *
 * Тон — **нейтральный** (`Notice` вариант `info`): это не ошибка исполнения, а
 * подсказка проверить результат. Красный (`destructive`) здесь был бы ложным
 * сигналом сбоя — ход завершился штатно.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { TurnWarningNotice } from './TurnWarningNotice'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderNotice(kinds: string[]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TurnWarningNotice kinds={kinds} />
      </I18nProvider>,
    )
  })
  return container
}

beforeEach(() => {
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

describe('TurnWarningNotice', () => {
  it('рисует нейтральную пометку по kind no-action-after-error', async () => {
    const container = await renderNotice(['no-action-after-error'])
    const wrap = container.querySelector('[data-testid="turn-warning"]') as HTMLElement | null
    expect(wrap).not.toBeNull()
    expect(wrap!.dataset.kinds).toBe('no-action-after-error')

    const notice = container.querySelector('[data-testid="turn-warning-notice"]') as HTMLElement | null
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('Check the result')
    expect(notice!.textContent).toContain('returned an error')
    // Нейтральный тон: красного (destructive/error) в оформлении нет.
    expect(notice!.className).not.toContain('destructive')
  })

  it('неизвестный kind ничего не рисует', async () => {
    const container = await renderNotice(['something-else'])
    expect(container.querySelector('[data-testid="turn-warning"]')).toBeNull()
  })

  it('пустой набор kinds ничего не рисует', async () => {
    const container = await renderNotice([])
    expect(container.querySelector('[data-testid="turn-warning"]')).toBeNull()
  })

  it('ru-локаль: текст пометки локализован', async () => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    const container = await renderNotice(['no-action-after-error'])
    const notice = container.querySelector('[data-testid="turn-warning-notice"]') as HTMLElement | null
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('Проверьте результат')
  })
})
