/**
 * Ритм карточек шага (`[data-parts]`) — регресс на асимметричный зазор.
 *
 * Симптом (вид `feed`): «размышление → тул» = 4px, «тул → тул» = 12px; в
 * подробном виде — 8px и 8px, но за счёт схлопывания `mb-2` соседей, а не
 * одного правила. Причина: вертикальный отступ нёс каждый блок сам, а правило
 * ленты `.chat-column[data-view-mode='feed'] [data-card='service']`
 * перебивало `mb-2` там, где `data-card` стоит на самом блоке
 * (`ReasoningBlock`, `SubagentPart`), и **добавлялось** к `mb-2` внешнего
 * блока у `ToolCallPart` (`data-card` — на внутреннем).
 *
 * Теперь ритм задаёт контейнер частей шага: `gap` (8px в подробном виде, 4px
 * в ленте) плюс `margin-bottom` до текста шага, а собственные вертикальные
 * отступы детей обнулены. jsdom геометрию не считает, поэтому проверяем
 * структурные инварианты: карточки — прямые дети **одного** `[data-parts]`,
 * своих `m*`-классов у них нет, а CSS объявляет ровно один источник ритма
 * (и не возвращает `margin` карточке в ленте).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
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

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// MessageList создаёт ResizeObserver, ScrollableOverlay проверяет его наличие.
if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
}
if (typeof Element !== 'undefined' && typeof Element.prototype.scrollTo !== 'function') {
  Element.prototype.scrollTo = () => {}
}

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MessageList } from './MessageList'
import { useUIStore } from '@/stores/useUIStore'
import type { ActiveTurn, MessageData } from '@/stores/chatStore'
import type { Part } from '@itphx/synth-shared/types'

const noopMsg = (_msg: MessageData) => {}
const stableToggleSelect = (_messageId: string, _shiftKey: boolean) => {}

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T00:00:00Z',
    ...partial,
  }
}

const reasoningPart = (id: string, text: string): Part => ({
  id,
  type: 'reasoning',
  data: { text },
})
const textPart = (id: string, text: string): Part => ({ id, type: 'text', data: { text } })
const toolPart = (id: string, name: string, args: Record<string, unknown> = {}): Part => ({
  id,
  type: 'tool_use',
  data: { name, args, status: 'done' },
})
/** Вызов `task` — карточка саб-агента в частях шага. */
const subagentPart = (id: string): Part => ({
  id,
  type: 'tool_use',
  data: {
    name: 'task',
    args: { prompt: 'Проверь', description: 'Проверка' },
    status: 'done',
    result: { content: 'готово', metadata: { final_content: 'готово', description: 'Проверка' } },
  },
})

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderList(
  messages: MessageData[],
  turn?: ActiveTurn | null,
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <MessageList
          messages={messages}
          turn={turn ?? null}
          onCopy={noopMsg}
          onToggle={noopMsg}
          onPin={noopMsg}
          onDelete={noopMsg}
          onRetry={noopMsg}
          onDebug={noopMsg}
          onFork={noopMsg}
          onToggleSelect={stableToggleSelect}
        />
      </I18nProvider>,
    )
  })
  return container
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({
    chatViewMode: 'detailed',
    chatDensity: 'normal',
    expandedChatGroup: null,
    revealedServiceGroups: [],
  })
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
  useUIStore.setState({
    chatViewMode: 'detailed',
    chatDensity: 'normal',
    expandedChatGroup: null,
    revealedServiceGroups: [],
  })
})

/**
 * Шаг со всеми видами карточек: размышление, промежуточный текст, карточка
 * инструмента и карточка саб-агента + текст шага.
 */
function stepWithAllCards(id = 'a1', ord = 10): MessageData {
  return msg({
    id,
    index: ord,
    ord,
    turn_id: 't1',
    step_index: 0,
    role: 'assistant',
    agent_role: 'fixer',
    content: 'Итоговый ответ',
    parts: [
      reasoningPart(`r-${id}`, 'Размышление'),
      textPart(`msg:text:0-${id}`, 'Итоговый ответ'),
      toolPart(`c-${id}`, 'read_file', { path: 'secret.txt' }),
      subagentPart(`sa-${id}`),
    ],
    // Промежуточный текст шага — такая же «часть», как карточки.
    intermediate_text_blocks: [{ text: 'Промежуточный текст шага', iteration: 0 }],
  })
}

/** Прямые дети контейнера частей шага. */
function directChildren(container: HTMLElement): HTMLElement[] {
  const parts = container.querySelector('[data-parts]')
  expect(parts).not.toBeNull()
  return Array.from(parts!.children) as HTMLElement[]
}

/** Классы, задающие вертикальный ритм (`m`/`my`/`mt`/`mb`, включая отрицательные). */
const RHYTHM_MARGIN_CLASS = /^-?(?:m|my|mt|mb)-/

describe('Ритм карточек шага: один контейнер [data-parts]', () => {
  it('карточки шага живут в одном [data-parts]', async () => {
    const container = await renderList([stepWithAllCards()])

    // Контейнер ровно один: вложенного (в карточку саб-агента) нет, пока она
    // свёрнута — шаги ребёнка не рендерятся.
    expect(container.querySelectorAll('[data-parts]')).toHaveLength(1)

    const children = directChildren(container)
    // Размышление, промежуточный текст, карточка инструмента, карточка
    // саб-агента — все в одном ритмическом контейнере.
    expect(children.length).toBeGreaterThanOrEqual(4)

    const cards = container.querySelectorAll("[data-card='service']")
    expect(cards.length).toBeGreaterThanOrEqual(3)
    for (const card of Array.from(cards)) {
      expect(card.closest('[data-parts]')).toBe(container.querySelector('[data-parts]'))
    }

    // Размышление и саб-агент лежат в контейнере напрямую, у `ToolCallPart`
    // `data-card` — на внутреннем блоке, снаружи тонкая обёртка позиционирования
    // (своего отступа у неё больше нет). Ритм задаёт контейнер, а не эти блоки.
    const partsEl = container.querySelector('[data-parts]')
    const reasoningToggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reasoning'),
    )!
    expect(reasoningToggle.closest("[data-card='service']")!.parentElement).toBe(partsEl)

    const toolCard = container.querySelector('[data-tool-call-toggle]')!
    const toolWrapper = toolCard.closest("[data-card='service']")!.parentElement!
    expect(toolWrapper.parentElement).toBe(partsEl)
    // У обёртки нет собственного вертикального отступа (классов ритма).
    const wrapperClasses = (toolWrapper.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
    expect(wrapperClasses.filter((c) => RHYTHM_MARGIN_CLASS.test(c))).toEqual([])
  })

  it('у прямых детей нет собственных классов с вертикальными отступами', async () => {
    const container = await renderList([stepWithAllCards()])
    const children = directChildren(container)

    for (const child of children) {
      const classes = child.className.split(/\s+/).filter(Boolean)
      const rhythm = classes.filter((c) => RHYTHM_MARGIN_CLASS.test(c))
      // Ритм задаёт контейнер (`gap` + `margin-bottom`), а не блок: иначе зазор
      // зависел бы от типа пары карточек.
      expect(rhythm, `класс ${rhythm.join(', ')} у ребёнка «${classes.join(' ')}»`).toEqual([])
    }
  })

  it('шаг без частей не получает пустой контейнер', async () => {
    const container = await renderList([
      msg({ id: 'plain', index: 1, ord: 1, content: 'Только текст шага', role: 'assistant' }),
    ])

    // Пустой `[data-parts]` добавил бы `margin-bottom` и сдвинул текст шага.
    expect(container.querySelector('[data-parts]')).toBeNull()
    expect(container.textContent).toContain('Только текст шага')
  })

  it('сводка компакта: контейнер частей вложен в обёртку aria-controls', async () => {
    useUIStore.setState({ chatDensity: 'compact', revealedServiceGroups: ['turn:t1:a1'] })
    const container = await renderList([stepWithAllCards()])

    const summary = container.querySelector('[data-testid="service-summary"]') as HTMLElement
    expect(summary).not.toBeNull()
    const wrapper = container.querySelector('[data-service-content]') as HTMLElement
    expect(wrapper).not.toBeNull()
    // `aria-controls` не сломан: id обёртки совпадает с атрибутом кнопки.
    expect(summary.getAttribute('aria-controls')).toBe(wrapper.id)
    // Контейнер частей — **внутри** обёртки (`display: contents`), а не вместо неё.
    expect(wrapper.querySelector('[data-parts]')).not.toBeNull()
  })

  it('свёрнутая сводка компакта: обёртка остаётся целью aria-controls', async () => {
    useUIStore.setState({ chatDensity: 'compact' })
    // Без карточки саб-агента сводка скрывает **все** блоки шага.
    const container = await renderList([
      msg({
        id: 'a1',
        index: 1,
        ord: 10,
        turn_id: 't1',
        step_index: 0,
        role: 'assistant',
        agent_role: 'fixer',
        content: 'Итоговый ответ',
        parts: [
          reasoningPart('r-a1', 'Размышление'),
          textPart('msg:text:0-a1', 'Итоговый ответ'),
          toolPart('c-a1', 'read_file', { path: 'secret.txt' }),
        ],
      }),
    ])

    const summary = container.querySelector('[data-testid="service-summary"]') as HTMLElement
    expect(summary).not.toBeNull()
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    // Скрытые блоки шага не рендерятся — контейнера частей нет (и пустого,
    // с лишним `margin-bottom`, тоже), но обёртка с id на месте.
    expect(container.querySelector('[data-parts]')).toBeNull()
    const wrapper = container.querySelector('[data-service-content]') as HTMLElement
    expect(wrapper).not.toBeNull()
    expect(summary.getAttribute('aria-controls')).toBe(wrapper.id)
  })
})

describe('Ритм карточек шага: правила CSS (styles/index.css)', () => {
  const css = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../styles/index.css'),
    'utf8',
  )
  /** CSS без комментариев: они могут стоять между правилами и мешать разбору. */
  const cssRules = css.replace(/\/\*[\s\S]*?\*\//g, '')

  /** Тела правил, в списке селекторов которых есть ровно `selector`. */
  function ruleBodies(selector: string): string[] {
    const bodies: string[] = []
    for (const chunk of cssRules.split('}')) {
      const open = chunk.lastIndexOf('{')
      if (open < 0) continue
      const selectors = chunk.slice(0, open).split(',').map((s) => s.trim())
      if (selectors.includes(selector)) bodies.push(chunk.slice(open + 1))
    }
    return bodies
  }

  it('ритм задаёт контейнер: 8px в подробном виде', () => {
    const body = ruleBodies('[data-parts]').join('\n')
    expect(body).toContain('display: flex')
    expect(body).toContain('flex-direction: column')
    expect(body).toContain('gap: 0.5rem')
    expect(body).toContain('margin-bottom: 0.5rem')
  })

  it('в ленте (feed) тот же ритм равен 4px', () => {
    const body = ruleBodies(".chat-column[data-view-mode='feed'] [data-parts]").join('\n')
    expect(body).toContain('gap: 0.25rem')
    expect(body).toContain('margin-bottom: 0.25rem')
  })

  it('собственные вертикальные отступы детей обнулены', () => {
    expect(ruleBodies('[data-parts] > *').join('\n')).toContain('margin-block: 0')
  })

  it('правило ленты у карточки больше не задаёт margin', () => {
    // Возврат `margin-bottom` сюда снова сложил бы его с отступом внешнего
    // блока у `ToolCallPart` — зазор «тул → тул» опять стал бы 12px.
    const body = ruleBodies(".chat-column[data-view-mode='feed'] [data-card='service']").join('\n')
    expect(body).not.toBe('')
    expect(body).not.toContain('margin')
  })

  it('контейнер частей перед разделителем не добавляет отступ к зазору', () => {
    const selector =
      "[data-testid='turn-block'] > div:not([data-step-divider]):not(:last-child) > div:last-child > :last-child > [data-parts]:last-child"
    expect(ruleBodies(selector).join('\n')).toContain('margin-bottom: 0')
  })

  it('в ленте у колонки есть зазор под шкалы навигации (кроме телефона)', () => {
    // Шкала навигации занимает 12..28px от края области чата: 2rem (32px)
    // оставляет 4px, чтобы текст не накладывался на шкалу.
    const body = ruleBodies("html:not(.device-phone) .chat-column[data-view-mode='feed']").join('\n')
    expect(body).toContain('padding-left: max(var(--chat-pad-left, 0px), 2rem)')
    expect(body).toContain('padding-right: max(var(--chat-pad-right, 0px), 2rem)')
  })
})
