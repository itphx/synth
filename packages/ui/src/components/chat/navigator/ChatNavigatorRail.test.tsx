/**
 * Рейл-минимап и панель навигатора: полоски по якорям, клик → выбор якоря,
 * цвета по автору (свои ярче, чужие приглушённо), клавиатура панели
 * (↑↓/Home/End/Enter/Esc), фильтр при >20 якорях.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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
import { userColor } from '@/lib/utils'
import { useAuthStore } from '@/stores/authStore'
import { ChatNavigatorRail } from './ChatNavigatorRail'
import { ChatNavigatorPanel } from './ChatNavigatorPanel'
import type { ChatAnchor } from './useChatAnchors'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function anchor(partial: Partial<ChatAnchor> & { id: string }): ChatAnchor {
  return {
    groupKey: partial.id,
    messageId: `m-${partial.id}`,
    weight: 10,
    preview: `preview ${partial.id}`,
    ...partial,
  }
}

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  return host
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useAuthStore.setState({ user: { username: 'alice' } as never })
})

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('ChatNavigatorRail', () => {
  it('рендерит полоску на каждый якорь с весом и data-testid рейла', async () => {
    const anchors = [
      anchor({ id: 'a1', weight: 5 }),
      anchor({ id: 'a2', weight: 20 }),
      anchor({ id: 'a3', weight: 1 }),
    ]
    const host = await render(
      <ChatNavigatorRail
        side="end"
        anchors={anchors}
        activeId="a2"
        onSelect={() => {}}
        onOpenPanel={() => {}}
      />,
    )

    const rail = host.querySelector('[data-testid="chat-navigator-rail-prompt"]')
    expect(rail).not.toBeNull()
    const bars = rail!.querySelectorAll<HTMLButtonElement>('button[data-anchor-id]')
    expect(bars).toHaveLength(3)
    expect(bars[0]!.style.flexGrow).toBe('5')
    expect(bars[1]!.style.flexGrow).toBe('20')
    expect(bars[1]!.dataset.active).toBe('true')
    expect(bars[1]!.className).toContain('w-4')
    expect(bars[0]!.className).toContain('w-3')
  })

  it('клик по полоске → onSelect(anchor), клик по колонке → onOpenPanel', async () => {
    const anchors = [anchor({ id: 'a1' }), anchor({ id: 'a2' }), anchor({ id: 'a3' })]
    const onSelect = vi.fn()
    const onOpenPanel = vi.fn()
    const host = await render(
      <ChatNavigatorRail
        side="end"
        anchors={anchors}
        activeId={null}
        onSelect={onSelect}
        onOpenPanel={onOpenPanel}
      />,
    )

    const bar = host.querySelector<HTMLButtonElement>('button[data-anchor-id="a2"]')!
    await act(async () => {
      bar.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ id: 'a2' })
    // Клик по полоске не всплывает до колонки (панель не открывается).
    expect(onOpenPanel).not.toHaveBeenCalled()

    const rail = host.querySelector<HTMLElement>('[data-testid="chat-navigator-rail-prompt"]')!
    await act(async () => {
      rail.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onOpenPanel).toHaveBeenCalledTimes(1)
  })

  it('цвет полоски промпта — по автору; свои ярче, чужие приглушённо', async () => {
    const anchors = [
      anchor({ id: 'own', author: 'alice', color: userColor('alice') }),
      anchor({ id: 'other', author: 'bob', color: userColor('bob') }),
    ]
    const host = await render(
      <ChatNavigatorRail
        side="end"
        anchors={anchors}
        activeId={null}
        onSelect={() => {}}
        onOpenPanel={() => {}}
      />,
    )

    const own = host.querySelector<HTMLButtonElement>('button[data-anchor-id="own"]')!
    const other = host.querySelector<HTMLButtonElement>('button[data-anchor-id="other"]')!
    expect(own.style.backgroundColor).toBe(userColor('alice'))
    expect(other.style.backgroundColor).toBe(userColor('bob'))
    expect(own.className).toContain('opacity-100')
    expect(other.className).toContain('opacity-45')
  })

  it('цвет полоски ответа — по статусу (ошибка/лимит/стоп/обычный)', async () => {
    const anchors = [
      anchor({ id: 'e', status: 'error' }),
      anchor({ id: 'l', status: 'limit' }),
      anchor({ id: 's', status: 'stopped' }),
      anchor({ id: 'n', status: null }),
    ]
    const host = await render(
      <ChatNavigatorRail
        side="start"
        anchors={anchors}
        activeId="n"
        onSelect={() => {}}
        onOpenPanel={() => {}}
      />,
    )

    expect(host.querySelector('[data-testid="chat-navigator-rail-answer"]')).not.toBeNull()
    const cls = (id: string) =>
      host.querySelector<HTMLButtonElement>(`button[data-anchor-id="${id}"]`)!.className
    expect(cls('e')).toContain('bg-destructive')
    expect(cls('l')).toContain('bg-status-warning')
    expect(cls('s')).toContain('bg-muted-foreground/30')
    expect(cls('n')).toContain('bg-muted-foreground')
  })
})

describe('ChatNavigatorPanel', () => {
  it('клавиатура: ↑↓/Home/End двигают подсветку, Enter выбирает, Esc закрывает', async () => {
    const anchors = [anchor({ id: 'a1' }), anchor({ id: 'a2' }), anchor({ id: 'a3' })]
    const onSelect = vi.fn()
    const onClose = vi.fn()
    await render(
      <ChatNavigatorPanel
        side="end"
        anchors={anchors}
        activeId="a1"
        onSelect={onSelect}
        onClose={onClose}
      />,
    )

    const press = async (key: string) => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      })
    }

    await press('ArrowDown')
    await press('Enter')
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ id: 'a2' })

    await press('End')
    await press('Enter')
    expect(onSelect.mock.calls[1]![0]).toMatchObject({ id: 'a3' })

    await press('Home')
    await press('Enter')
    expect(onSelect.mock.calls[2]![0]).toMatchObject({ id: 'a1' })

    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('фильтр-инпут появляется только при >20 якорях и фильтрует список', async () => {
    const few = [anchor({ id: 'a1' }), anchor({ id: 'a2' })]
    const hostFew = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={few}
        activeId={null}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    expect(hostFew.querySelector('[data-testid="chat-navigator-filter"]')).toBeNull()

    const many = Array.from({ length: 25 }, (_, i) =>
      anchor({ id: `a${i}`, preview: i === 7 ? 'нужный якорь' : `preview ${i}` }),
    )
    const hostMany = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={many}
        activeId={null}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    const input = hostMany.querySelector<HTMLInputElement>('[data-testid="chat-navigator-filter"]')
    expect(input).not.toBeNull()

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input!, 'нужный')
      input!.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const options = hostMany.querySelectorAll('[role="option"]')
    expect(options).toHaveLength(1)
    expect(options[0]!.textContent).toContain('нужный якорь')
  })

  it('«Загрузить старые» при hasOlder и пустой результат фильтра', async () => {
    const onLoadOlder = vi.fn()
    const host = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={[anchor({ id: 'a1' })]}
        activeId={null}
        hasOlder
        onLoadOlder={onLoadOlder}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )

    const button = host.querySelector<HTMLButtonElement>('[data-testid="chat-navigator-load-older"]')!
    expect(button).not.toBeNull()
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    const emptyHost = await render(
      <ChatNavigatorPanel
        side="start"
        anchors={[]}
        activeId={null}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    expect(emptyHost.textContent).toContain('Nothing found')
  })
})
