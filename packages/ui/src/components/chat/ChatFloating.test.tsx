import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в сторах пишет в localStorage — в Node/vitest его нет.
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

// Кнопка терминала ходит в реестр терминалов сессии — подменяем хук целиком.
vi.mock('@/hooks/useTerminalLauncher', () => ({
  useTerminalLauncher: () => ({
    liveTerminal: undefined,
    sessionTerminals: [],
    hasTerminal: true,
    open: async () => {},
    createAnother: async () => {},
    busy: false,
  }),
}))

import { ScrollToBottomButton } from './ScrollToBottomButton'
import { TerminalFloatingButton } from './TerminalFloatingButton'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderFloating(left?: number | null): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <div className="relative">
          <ScrollToBottomButton visible onClick={() => {}} left={left ?? undefined} />
          <TerminalFloatingButton sessionId="s1" projectId="p1" left={left ?? undefined} />
        </div>
      </I18nProvider>,
    )
  })
  return container
}

const byTestId = (container: HTMLElement, id: string): HTMLElement =>
  container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!

/** Классы без позиционирования: позиция у кнопок разная по замыслу. */
const POSITION_CLASS_RE = /^(absolute|z-\d+|bottom-.+|right-.+|left-.+)$/
const shellClasses = (el: HTMLElement): string[] =>
  el.className.split(/\s+/).filter((c) => c && !POSITION_CLASS_RE.test(c)).sort()

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

/**
 * Гейт визуального бага: кнопки «вниз» и «Терминал» в ленте — один размер.
 *
 * Классы раньше жили в двух компонентах, и `pointer-coarse:p-2.5` был только у
 * терминала: на телефоне кнопки расходились на 4px. Позиция при этом прежняя —
 * у каждой кнопки своя.
 */
describe('ChatFloating — плавающие кнопки ленты', () => {
  it('визуальный класс у «вниз» и «Терминал» одинаковый (размер, цвет, тень…)', async () => {
    const container = await renderFloating()

    const scroll = byTestId(container, 'scroll-to-bottom')
    const terminal = byTestId(container, 'terminal-fab')

    expect(shellClasses(scroll)).toEqual(shellClasses(terminal))
  })

  it('размер задан общим классом с тач-таргетом на coarse-указателе', async () => {
    const container = await renderFloating()

    for (const id of ['scroll-to-bottom', 'terminal-fab']) {
      const el = byTestId(container, id)
      expect(el.className).toContain('p-2')
      expect(el.className).toContain('pointer-coarse:p-2.5')
    }
  })

  it('позиция прежняя: «Вниз» — bottom-4, «Терминал» — над ней (bottom-[3.625rem])', async () => {
    const container = await renderFloating()

    const scroll = byTestId(container, 'scroll-to-bottom')
    const terminal = byTestId(container, 'terminal-fab')

    expect(scroll.className).toContain('absolute')
    expect(scroll.className).toContain('bottom-4')
    expect(terminal.className).toContain('absolute')
    expect(terminal.className).toContain('bottom-[3.625rem]')
    expect(scroll.className).toContain('right-6')
    expect(terminal.className).toContain('right-6')
  })

  it('left привязывает обе кнопки по горизонтали одинаково', async () => {
    const container = await renderFloating(120)

    for (const id of ['scroll-to-bottom', 'terminal-fab']) {
      const el = byTestId(container, id)
      expect(el.style.left).toBe('120px')
      expect(el.className).not.toContain('right-6')
    }
  })
})
