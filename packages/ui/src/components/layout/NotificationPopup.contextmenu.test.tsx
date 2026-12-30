/**
 * Список уведомлений: браузерное контекстное меню отключено всегда.
 *
 * `NotificationPopup` вешает `data-native-context-menu="off"` на контейнер
 * `.notifications-popup` — глобальный guard гасит `contextmenu` даже при
 * непустом выделении текста (обычное «native on selection» исключение тут не
 * действует), а CSS-правило `.notifications-popup` (`user-select`/
 * `-webkit-touch-callout: none`) не даёт нативному выделению/каллюту появиться
 * на долгом тапе (iOS Safari `contextmenu` не присылает вовсе).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// persist (zustand) пишет в localStorage — в Node/vitest его нет.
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
import { initNativeContextMenuGuard, isNativeContextMenuAllowed } from '@/lib/nativeContextMenu'
import { NotificationPopup } from './NotificationPopup'
import { useNotificationStore } from '@/stores/notificationStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderPopup(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <NotificationPopup />
      </I18nProvider>,
    )
  })
  return container
}

function bellButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('button')
  expect(button).not.toBeNull()
  return button as HTMLButtonElement
}

async function openPopup(container: HTMLElement): Promise<HTMLElement> {
  await act(async () => {
    bellButton(container).click()
  })
  const popup = container.querySelector<HTMLElement>('.notifications-popup')
  expect(popup, 'попап уведомлений открыт').not.toBeNull()
  return popup!
}

function selectText(el: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(el)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

let disposeGuard: (() => void) | null = null

beforeEach(() => {
  useNotificationStore.setState({
    history: [
      {
        id: 'n1',
        text: 'Соединение потеряно',
        type: 'error',
        category: 'connection',
        timestamp: Date.now(),
        dismissed: false,
        readAt: 0,
      },
    ],
  })
  useUIStore.setState({ settingsPage: '' } as never)
})

afterEach(async () => {
  disposeGuard?.()
  disposeGuard = null
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  window.getSelection()?.removeAllRanges()
  document.body.innerHTML = ''
})

describe('NotificationPopup — браузерное контекстное меню отключено', () => {
  it('попап открывается по колокольчику; контейнер помечен data-native-context-menu="off"', async () => {
    const container = await renderPopup()
    expect(container.querySelector('.notifications-popup')).toBeNull()

    const popup = await openPopup(container)

    expect(popup.getAttribute('data-native-context-menu')).toBe('off')
    // Все строки уведомлений — внутри зоны-запрета (включая текст строки).
    expect(popup.textContent).toContain('Соединение потеряно')
    const row = popup.querySelector<HTMLElement>('.notifications-popup span')
    expect(row).not.toBeNull()
    expect(isNativeContextMenuAllowed(row)).toBe(false)
  })

  it('ПКМ по строке уведомления отменяется guard-ом', async () => {
    disposeGuard = initNativeContextMenuGuard()
    const container = await renderPopup()
    const popup = await openPopup(container)
    // Строка уведомления — div с cursor-pointer (первый потомок списка).
    const row = [...popup.querySelectorAll<HTMLElement>('div.cursor-pointer')][0]
    expect(row, 'строка уведомления').toBeTruthy()

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    await act(async () => {
      row!.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    expect(isNativeContextMenuAllowed(row!)).toBe(false)
  })

  it('выделенный текст уведомления не включает нативное меню', async () => {
    disposeGuard = initNativeContextMenuGuard()
    const container = await renderPopup()
    const popup = await openPopup(container)
    const textNode = [...popup.querySelectorAll<HTMLElement>('span')].find(
      (el) => el.textContent === 'Соединение потеряно',
    )
    expect(textNode, 'текст уведомления').not.toBeNull()

    selectText(popup)
    expect(window.getSelection()?.toString().trim()).not.toBe('')

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    await act(async () => {
      textNode!.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    expect(isNativeContextMenuAllowed(textNode!)).toBe(false)
  })
})

describe('NotificationPopup — CSS: нативное выделение/каллют погашены', () => {
  const css = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../styles/index.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '')

  function bodyOf(selector: string): string {
    for (const chunk of css.split('}')) {
      const open = chunk.lastIndexOf('{')
      if (open < 0) continue
      const selectors = chunk.slice(0, open).split(',').map((s) => s.trim())
      if (selectors.includes(selector)) return chunk.slice(open + 1)
    }
    return ''
  }

  it('.notifications-popup: -webkit-touch-callout: none, user-select: none', () => {
    const body = bodyOf('.notifications-popup')
    expect(body, 'правило .notifications-popup').not.toBe('')
    expect(body).toContain('-webkit-touch-callout: none')
    expect(body).toContain('-webkit-user-select: none')
    expect(body).toContain('user-select: none')
  })
})
