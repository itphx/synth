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
import { useAgentsStore } from '@/stores/agentsStore'
import { ChatNavigatorRail } from './ChatNavigatorRail'
import { ChatNavigatorPanel, CHAT_NAV_ROW_HEIGHT_PX, CHAT_NAV_ROW_HEIGHT_REM, CHAT_NAV_VISIBLE_ROWS, computePanelListScrollTop } from './ChatNavigatorPanel'
import type { ChatAnchor } from './useChatAnchors'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function anchor(partial: Partial<ChatAnchor> & { id: string }): ChatAnchor {
  return {
    groupKey: partial.id,
    kind: 'prompt',
    messageId: `m-${partial.id}`,
    weight: 10,
    preview: `preview ${partial.id}`,
    text: `text ${partial.id}`,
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
  useAgentsStore.setState({ agents: [] })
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

  it('цвет полоски ответа — цвет отвечавшего агента (как у бейджа агента); статус важнее', async () => {
    useAgentsStore.setState({
      agents: [
        {
          id: 'assistant',
          display_name: 'Ассистент',
          color: '--status-success',
          capabilities: [],
          enabled: true,
          icon: null,
          description: null,
          available: true,
          mode: 'simple',
          agent_mode: null,
          max_steps: null,
          provider: null,
          model: null,
          context_file: null,
          is_builtin: true,
          is_overridden: false,
        },
      ],
    })
    const anchors = [
      anchor({ id: 'ok', kind: 'answer', agentRole: 'assistant', status: null }),
      anchor({ id: 'err', kind: 'answer', agentRole: 'assistant', status: 'error' }),
    ]
    const host = await render(
      <ChatNavigatorRail
        side="start"
        anchors={anchors}
        activeId="ok"
        onSelect={() => {}}
        onOpenPanel={() => {}}
      />,
    )
    const ok = host.querySelector<HTMLButtonElement>('button[data-anchor-id="ok"]')!
    expect(ok.style.backgroundColor).toBe('var(--status-success)')
    const err = host.querySelector<HTMLButtonElement>('button[data-anchor-id="err"]')!
    expect(err.className).toContain('bg-destructive')
    expect(err.style.backgroundColor).toBe('')
  })

  it('у полосок нет title — тултип показывается только у сообщений в окне', async () => {
    const host = await render(
      <ChatNavigatorRail
        side="end"
        anchors={[anchor({ id: 'a1' }), anchor({ id: 'a2' })]}
        activeId={null}
        onSelect={() => {}}
        onOpenPanel={() => {}}
      />,
    )
    for (const button of host.querySelectorAll('button[data-anchor-id]')) {
      expect(button.getAttribute('title')).toBeNull()
    }
  })
})

describe('ChatNavigatorPanel', () => {
  it('окно: список из всех сообщений, видно 7 строк; центр — сообщение под курсором', async () => {
    const anchors = Array.from({ length: 10 }, (_, i) => anchor({ id: `a${i}` }))
    const host = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={anchors}
        centerId="a5"
        anchorY={200}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    const list = host.querySelector<HTMLElement>('[data-testid="chat-navigator-list"]')!
    expect(list).not.toBeNull()
    // Все сообщения шкалы в списке (скролл колесом), видимая часть — 7 строк.
    expect(list.querySelectorAll('[role="option"]')).toHaveLength(10)
    // Высота в rem — окно масштабируется с UI (при 85% строк всё равно 7).
    expect(list.style.height).toBe(`${CHAT_NAV_VISIBLE_ROWS * CHAT_NAV_ROW_HEIGHT_REM}rem`)
    expect(list.style.overflowY).not.toBe('hidden')
    expect(host.querySelector('[data-center="true"]')?.getAttribute('data-anchor-id')).toBe('a5')
  })

  it('прокрутка списка: центр-якорь — в середине видимой части, у краёв прижимается', () => {
    // 10 сообщений по 48px, видно 7 строк: центр на 5-м → (5 − 3) × 48.
    expect(computePanelListScrollTop(5, 10)).toBe(2 * CHAT_NAV_ROW_HEIGHT_PX)
    expect(computePanelListScrollTop(0, 10)).toBe(0)
    expect(computePanelListScrollTop(9, 10)).toBe(3 * CHAT_NAV_ROW_HEIGHT_PX)
    // ≤7 сообщений — прокрутки нет.
    expect(computePanelListScrollTop(2, 4)).toBe(0)
    expect(computePanelListScrollTop(3, 4)).toBe(0)
  })

  it('≤7 сообщений: высота списка по числу строк (скролл не нужен)', async () => {
    const anchors = [anchor({ id: 'a1' }), anchor({ id: 'a2' }), anchor({ id: 'a3' })]
    const host = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={anchors}
        centerId="a2"
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    const list = host.querySelector<HTMLElement>('[data-testid="chat-navigator-list"]')!
    expect(list.style.height).toBe(`${3 * CHAT_NAV_ROW_HEIGHT_REM}rem`)
  })

  it('клавиатура: ↑↓/Home/End двигают центр, Enter выбирает центр, Esc закрывает', async () => {
    const anchors = [anchor({ id: 'a1' }), anchor({ id: 'a2' }), anchor({ id: 'a3' })]
    const onSelect = vi.fn()
    const onCenterChange = vi.fn()
    const onClose = vi.fn()
    await render(
      <ChatNavigatorPanel
        side="end"
        anchors={anchors}
        centerId="a1"
        anchorY={100}
        onSelect={onSelect}
        onCenterChange={onCenterChange}
        onClose={onClose}
      />,
    )

    const press = async (key: string) => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      })
    }

    await press('ArrowDown')
    expect(onCenterChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a2' }))

    await press('End')
    expect(onCenterChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a3' }))

    await press('ArrowUp')
    expect(onCenterChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a3' }))
    expect(onCenterChange).toHaveBeenCalledTimes(2)

    await press('Home')
    expect(onCenterChange).toHaveBeenCalledTimes(2)

    await press('Enter')
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ id: 'a1' })

    await press('Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('имена: промпт — отображаемое имя пользователя, ответ — отображаемое имя агента', async () => {
    useAgentsStore.setState({
      agents: [
        {
          id: 'fixer',
          display_name: 'Починщик',
          capabilities: [],
          enabled: true,
          icon: null,
          color: null,
          description: null,
          available: true,
          mode: 'simple',
          agent_mode: null,
          max_steps: null,
          provider: null,
          model: null,
          context_file: null,
          is_builtin: true,
          is_overridden: false,
        },
      ],
    })

    const promptsHost = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={[anchor({ id: 'a1', author: 'admin', text: 'Текст промпта' })]}
        centerId="a1"
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
        resolveAuthorLabel={(author) => (author === 'admin' ? 'Дмитрий' : author)}
      />,
    )
    expect(promptsHost.textContent).toContain('Дмитрий')
    expect(promptsHost.textContent).not.toContain('admin')

    const row = promptsHost.querySelector<HTMLElement>('[role="option"]')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(promptsHost.querySelector('[data-testid="chat-navigator-tooltip"]')!.textContent).toBe(
      'Дмитрий: Текст промпта',
    )

    const answersHost = await render(
      <ChatNavigatorPanel
        side="start"
        anchors={[anchor({ id: 'a2', agentRole: 'fixer', model: 'm1', text: 'Ответ' })]}
        centerId="a2"
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    expect(answersHost.textContent).toContain('Починщик')
    expect(answersHost.textContent).not.toContain('fixer')
  })

  it('отключённые сообщения в окне — зачёркнуты (line-through)', async () => {
    const anchors = [
      anchor({ id: 'on', preview: 'живой' }),
      anchor({ id: 'off', preview: 'выключенный', disabled: true }),
    ]
    const host = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={anchors}
        centerId="on"
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    const off = host.querySelector<HTMLElement>('[role="option"][data-anchor-id="off"]')!
    const on = host.querySelector<HTMLElement>('[role="option"][data-anchor-id="on"]')!
    expect(off.className).toContain('line-through')
    expect(on.className).not.toContain('line-through')
  })

  it('тултип с полным текстом — при наведении на строку окна (для промпта — «автор: текст»)', async () => {
    const anchors = [
      anchor({ id: 'a1', preview: 'первая', text: 'Первое сообщение целиком', author: 'admin' }),
      anchor({ id: 'a2', preview: 'вторая', text: 'Второе сообщение целиком', author: 'admin' }),
    ]
    const host = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={anchors}
        centerId="a1"
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    expect(host.querySelector('[data-testid="chat-navigator-tooltip"]')).toBeNull()

    const row = host.querySelector<HTMLElement>('[role="option"][data-anchor-id="a2"]')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    const tooltip = host.querySelector('[data-testid="chat-navigator-tooltip"]')
    expect(tooltip).not.toBeNull()
    expect(tooltip!.textContent).toBe('admin: Второе сообщение целиком')
  })

  it('тултип ответа — без префикса автора', async () => {
    const anchors = [anchor({ id: 'a1', text: 'Ответ агента целиком' })]
    const host = await render(
      <ChatNavigatorPanel
        side="start"
        anchors={anchors}
        centerId="a1"
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    const row = host.querySelector<HTMLElement>('[role="option"][data-anchor-id="a1"]')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(host.querySelector('[data-testid="chat-navigator-tooltip"]')!.textContent).toBe(
      'Ответ агента целиком',
    )
  })

  it('«Загрузить старые» при hasOlder и пустой список', async () => {
    const onLoadOlder = vi.fn()
    const host = await render(
      <ChatNavigatorPanel
        side="end"
        anchors={[anchor({ id: 'a1' })]}
        centerId="a1"
        anchorY={100}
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
        centerId={null}
        anchorY={100}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    expect(emptyHost.textContent).toContain('Nothing found')
  })
})
