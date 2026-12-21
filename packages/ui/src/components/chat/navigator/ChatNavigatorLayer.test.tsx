/**
 * Слой навигации: шкалы видны только у левой/правой границы области чата,
 * высота шкалы — треть высоты области чата; окно открывается наведением на
 * шкалу и показывает окрестность наведённого сообщения.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import React, { act, useCallback, useMemo, useRef, useState } from 'react'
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
import type { MessageData } from '@/stores/chatStore'
import { groupMessagesByTurn } from '../messageGroups'
import { ChatNavigatorLayer, NAV_AUTOLOAD_MAX_PAGES, RAIL_HEIGHT_FRACTION } from './ChatNavigatorLayer'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: 'ответ',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-01T00:00:00Z',
    ...partial,
  }
}

/** 6 промптов + 6 ответов → по 6 якорей на шкалу. */
function manyTurns(): MessageData[] {
  const out: MessageData[] = []
  for (let i = 0; i < 6; i++) {
    out.push(
      msg({ id: `u${i}`, index: i * 2, ord: i * 2 + 1, role: 'user', content: `вопрос ${i}`, author: 'alice' }),
      msg({
        id: `a${i}`,
        index: i * 2 + 1,
        ord: i * 2 + 2,
        role: 'assistant',
        turn_id: `t${i}`,
        content: `ответ ${i}`,
      }),
    )
  }
  return out
}

function LayerHarness({ messages }: { messages: MessageData[] }) {
  const groups = useMemo(() => groupMessagesByTurn(messages), [messages])
  const containerRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  return (
    <div ref={containerRef} data-testid="chat-area">
      <div ref={scrollRef} />
      <ChatNavigatorLayer
        groups={groups}
        scrollRef={scrollRef}
        containerRef={containerRef}
        onSelectAnchor={() => {}}
      />
    </div>
  )
}

/** Харнесс с автодогрузкой: `onLoadOlder` добавляет ещё один ход (промпт + ответ). */
function AutoLoadHarness({ initial, nextTurn }: { initial: MessageData[]; nextTurn: (n: number) => MessageData[] }) {
  const [messages, setMessages] = useState(initial)
  const callsRef = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const groups = useMemo(() => groupMessagesByTurn(messages), [messages])
  const loadOlder = useCallback(() => {
    callsRef.current += 1
    const older = nextTurn(callsRef.current)
    setMessages((prev) => [...older, ...prev])
  }, [nextTurn])
  ;(globalThis as unknown as { __navCalls?: { current: number } }).__navCalls = callsRef
  return (
    <div ref={containerRef} data-testid="chat-area">
      <div ref={scrollRef} />
      <ChatNavigatorLayer
        groups={groups}
        scrollRef={scrollRef}
        containerRef={containerRef}
        onSelectAnchor={() => {}}
        hasOlder
        onLoadOlder={loadOlder}
      />
    </div>
  )
}

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function renderLayer(): Promise<{ host: HTMLElement; area: HTMLElement }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(
      <I18nProvider>
        <LayerHarness messages={manyTurns()} />
      </I18nProvider>,
    )
  })
  const area = host.querySelector<HTMLElement>('[data-testid="chat-area"]')!
  vi.spyOn(area, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 600,
    bottom: 500,
    width: 600,
    height: 500,
    toJSON: () => ({}),
  } as DOMRect)
  return { host, area }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function moveMouse(area: HTMLElement, clientX: number, clientY: number): Promise<void> {
  await act(async () => {
    area.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY }))
    await sleep(40)
  })
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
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
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('ChatNavigatorLayer', () => {
  it('шкалы скрыты, пока курсор не у границы чата; у правой границы — правая, у левой — левая', async () => {
    const { host, area } = await renderLayer()
    expect(host.querySelector('[data-testid="chat-navigator-rail-prompt"]')).toBeNull()
    expect(host.querySelector('[data-testid="chat-navigator-rail-answer"]')).toBeNull()

    await moveMouse(area, 300, 250)
    expect(host.querySelector('[data-testid="chat-navigator-rail-prompt"]')).toBeNull()
    expect(host.querySelector('[data-testid="chat-navigator-rail-answer"]')).toBeNull()

    await moveMouse(area, 590, 250)
    expect(host.querySelector('[data-testid="chat-navigator-rail-prompt"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="chat-navigator-rail-answer"]')).toBeNull()

    await moveMouse(area, 10, 250)
    expect(host.querySelector('[data-testid="chat-navigator-rail-answer"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="chat-navigator-rail-prompt"]')).toBeNull()

    await moveMouse(area, 300, 250)
    expect(host.querySelector('[data-testid="chat-navigator-rail-answer"]')).toBeNull()
  })

  it('высота шкалы — треть высоты области чата, по центру', async () => {
    const { host, area } = await renderLayer()
    await moveMouse(area, 590, 250)
    const slot = host.querySelector<HTMLElement>('[data-testid="chat-navigator-slot-prompt"]')!
    expect(slot).not.toBeNull()
    expect(parseFloat(slot.style.height)).toBeCloseTo(RAIL_HEIGHT_FRACTION * 100, 2)
    expect(parseFloat(slot.style.top)).toBeCloseTo(((1 - RAIL_HEIGHT_FRACTION) / 2) * 100, 2)
  })

  it('наведение на шкалу открывает окно с центром на наведённом сообщении', async () => {
    const { host, area } = await renderLayer()
    await moveMouse(area, 590, 250)
    const rail = host.querySelector<HTMLElement>('[data-testid="chat-navigator-rail-prompt"]')!
    await act(async () => {
      rail.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 590, clientY: 250 }))
      await sleep(220)
    })

    const panel = host.querySelector<HTMLElement>('[data-testid="chat-navigator-panel-prompt"]')!
    expect(panel).not.toBeNull()
    // Центр окна — наведённое сообщение (первая полоска шкалы), строки — окрестность.
    expect(panel.querySelector('[data-center="true"]')).not.toBeNull()
    expect(panel.querySelectorAll('[role="option"]').length).toBeLessThanOrEqual(7)
  })

  it('догружает старые страницы, пока не наберётся по 1 якорю на сторону (хвост — автопрогон без реплик)', async () => {
    const renderAuto = async (
      initial: MessageData[],
      nextTurn: (n: number) => MessageData[],
    ): Promise<number> => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      mounted.push({ root, host })
      await act(async () => {
        root.render(
          <I18nProvider>
            <AutoLoadHarness initial={initial} nextTurn={nextTurn} />
          </I18nProvider>,
        )
      })
      await act(async () => {
        await sleep(30)
      })
      return (globalThis as unknown as { __navCalls?: { current: number } }).__navCalls?.current ?? 0
    }

    // Старые ходы — с ord меньше (лента сортирует по ord): перед текущими.
    const nextTurn = (n: number): MessageData[] => [
      msg({ id: `ou${n}`, index: 0, ord: -2 * n, role: 'user', content: `промпт ${n}`, author: 'alice' }),
      msg({
        id: `oa${n}`,
        index: 1,
        ord: -2 * n + 1,
        role: 'assistant',
        turn_id: `ot${n}`,
        content: `ответ ${n}`,
      }),
    ]

    // 1 ход → есть по 1 якорю на сторону → догрузок нет.
    const oneTurn = [
      msg({ id: 'u0', index: 0, ord: 1, role: 'user', content: 'промпт 0', author: 'alice' }),
      msg({ id: 'a0', index: 1, ord: 2, role: 'assistant', turn_id: 't0', content: 'ответ 0' }),
    ]
    expect(await renderAuto(oneTurn, nextTurn)).toBe(0)

    // Хвост без реплик человека: 2 ответа (легаси-без хода — отдельные группы), промптов нет
    // → одна догрузка → промпт появился → дальше не грузит.
    const answersOnly = [
      msg({ id: 'ans0', index: 0, ord: 1, role: 'assistant', content: 'ответ 0' }),
      msg({ id: 'ans1', index: 1, ord: 2, role: 'assistant', content: 'ответ 1' }),
    ]
    expect(await renderAuto(answersOnly, nextTurn)).toBe(1)
    expect(NAV_AUTOLOAD_MAX_PAGES).toBeGreaterThanOrEqual(1)
  })
})
