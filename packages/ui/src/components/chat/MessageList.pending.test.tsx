/**
 * ADR-118 §5 + новая UX-модель индикатора: «идёт» живёт **ровно в одном
 * месте**. Пока в видимой ленте нет пузыря ответа хода (assistant-сообщение
 * с `turn_id` хода — пустой живой сегмент шага до первого токена тоже
 * пузырь), точки «обработка» у последней человеческой user-реплики; как
 * только пузырь появился — точки у реплики гаснут и остаются только в шапке
 * последнего блока хода (`processing-indicator`). Плашка автоповтора
 * (`RetryStatus`) живёт внизу последнего сегмента ответа, а пока контента
 * хода нет (ошибка провайдера до первого чанка — assistant-сегмента-якоря
 * ещё нет) — у реплики пользователя, рядом с точками «обработка».
 *
 * Регрессии, которые закрывает набор:
 * - `turn.started` не должен создавать живое сообщение: плашка «обработка»
 *   у реплики видна от отправки до первого чанка (а не исчезает);
 * - пузырь ответа хода уже в ленте, контента ещё нет: точек у реплики нет,
 *   шапка ответа несёт точки (окно «точек нет нигде» закрыто — пустой
 *   header-сегмент активного хода рендерит шапку с точками и без
 *   `showLivePlaceholder`);
 * - пустой живой сегмент (шаг без контента) до пузыря ответа скрыт, иначе
 *   точки дублировались бы (у реплики и в сегменте).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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

// MessageList создаёт ResizeObserver, ScrollableOverlay проверяет его наличие.
vi.hoisted(() => {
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
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MessageList } from './MessageList'
import type { ActiveTurn, MessageData, StreamRetry } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function msg(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    id: 'm1',
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-10-30T00:00:00Z',
    ...partial,
  }
}

const USER_REPLY = msg({ id: 'u-1', index: 0, ord: 1, role: 'user', content: 'сделай' })

/** Пустое живое сообщение шага (`step.started` без контента). */
const LIVE_STEP = msg({
  id: 'a-1',
  index: 1,
  ord: 2,
  role: 'assistant',
  turn_id: 't1',
  step_index: 0,
  status: 'streaming',
  content: '',
  parts: [],
})

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderList(
  messages: MessageData[],
  turn?: ActiveTurn | null,
  retry?: StreamRetry | null,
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
          retry={retry ?? null}
          onCopy={() => {}}
          onToggle={() => {}}
          onPin={() => {}}
          onDelete={() => {}}
          onRetry={() => {}}
          onDebug={() => {}}
          onFork={() => {}}
        />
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

describe('MessageList: индикатор «идёт» у реплики пользователя', () => {
  it('пузыря ответа хода в ленте нет: у реплики плашка «обработка», пустого пузыря-ответа нет', async () => {
    const container = await renderList([USER_REPLY], {
      turnId: 't1',
      status: 'streaming',
      contentStarted: false,
    })

    expect(container.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    // Пустого живого сегмента (шаг без контента) нет — точки живут у реплики.
    expect(container.querySelector('[data-testid="live-indicator"]')).toBeNull()
  })

  it('пузырь ответа хода в ленте, контента ещё нет: точек у реплики нет, в шапке ответа есть', async () => {
    const container = await renderList([USER_REPLY, LIVE_STEP], {
      turnId: 't1',
      messageId: 'a-1',
      status: 'streaming',
      contentStarted: false,
    })

    // Пузырь ответа (assistant-сообщение хода) уже в ленте — точки у реплики
    // погашены, единственное место индикатора — шапка пузыря.
    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    expect(reply).not.toBeNull()
    expect(reply.querySelector('[data-testid="processing-indicator"]')).toBeNull()

    const segment = container.querySelector('[data-message-id="a-1"]') as HTMLElement
    expect(segment).not.toBeNull()
    expect(segment.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    expect(segment.querySelector('.markdown-content')).toBeNull()
    // Строки активности хода больше нет.
    expect(container.querySelector('[data-testid="turn-activity"]')).toBeNull()
  })

  it('пустой живой сегмент при contentStarted=true рисуется только шапкой с точками', async () => {
    const container = await renderList([USER_REPLY, LIVE_STEP], {
      turnId: 't1',
      messageId: 'a-1',
      status: 'streaming',
      contentStarted: true,
    })

    const segment = container.querySelector('[data-message-id="a-1"]') as HTMLElement
    expect(segment).not.toBeNull()
    expect(segment.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    expect(segment.querySelector('.markdown-content')).toBeNull()
    // Строки активности хода больше нет.
    expect(container.querySelector('[data-testid="turn-activity"]')).toBeNull()
  })

  it('пустой живой сегмент до пузыря ответа: точек у реплики нет, шапка сегмента несёт точки', async () => {
    const container = await renderList([USER_REPLY, LIVE_STEP], {
      turnId: 't1',
      messageId: 'a-1',
      status: 'streaming',
      contentStarted: false,
    })

    // Окно «точек нет нигде» закрыто: header-сегмент активного хода (пустой,
    // без showLivePlaceholder) рендерит шапку с точками.
    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    expect(reply.querySelector('[data-testid="processing-indicator"]')).toBeNull()
    const segment = container.querySelector('[data-message-id="a-1"]') as HTMLElement
    expect(segment).not.toBeNull()
    expect(segment.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    expect(segment.querySelector('.markdown-content')).toBeNull()
  })

  it('автоповтор до первого чанка — плашка «Повтор N/M» у реплики с кнопками', async () => {
    const container = await renderList(
      [USER_REPLY],
      {
        turnId: 't1',
        streamId: 'stream-1',
        status: 'streaming',
        contentStarted: false,
      },
      { streamId: 'stream-1', attempt: 1, maxRetries: 3, retryInMs: 5000 },
    )

    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    // Точки «обработка» у реплики остаются (ход жив, контента нет).
    expect(reply.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    // Автоповтор до первого чанка якорится к реплике: индикация + кнопки.
    expect(reply.textContent).toContain('Retry 1/3 in')
    expect(reply.querySelector('button[title="Retry now"]')).not.toBeNull()
    expect(reply.querySelector('button[title="Cancel"]')).not.toBeNull()
  })

  it('автоповтор чужого стрима у реплики не рисуется (только точки)', async () => {
    const container = await renderList(
      [USER_REPLY],
      {
        turnId: 't1',
        streamId: 'stream-1',
        status: 'streaming',
        contentStarted: false,
      },
      { streamId: 'stream-2', attempt: 1, maxRetries: 3, retryInMs: 5000 },
    )

    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    expect(reply.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Retry 1/3 in')
  })

  it('плашка «обработка» — у человеческой реплики, а не у уведомления о фоне', async () => {
    // Уведомление о фоне — role:'user', но рисуется как `Notice` (плашки нет):
    // если бы оно стало кандидатом, индикатор работы хода пропадал бы.
    const container = await renderList(
      [
        USER_REPLY,
        msg({
          id: 'bg-1',
          index: 2,
          ord: 3,
          role: 'user',
          turn_id: null,
          content: '<process ...>',
          metadata: { type: 'background_run_result' },
        }),
      ],
      { turnId: 't1', status: 'streaming', contentStarted: false },
    )

    const badge = container.querySelector('[data-testid="processing-indicator"]')
    expect(badge).not.toBeNull()
    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    expect(reply).not.toBeNull()
    expect(reply.contains(badge!)).toBe(true)
  })

  it('сообщение шедулера и системная команда — не кандидаты на плашку', async () => {
    const container = await renderList(
      [
        USER_REPLY,
        msg({
          id: 'sch-1',
          index: 2,
          ord: 3,
          role: 'user',
          author: 'Scheduler',
          content: 'расписание',
          metadata: { scheduler: true },
        }),
        msg({
          id: 'cmd-1',
          index: 3,
          ord: 4,
          role: 'user',
          content: '/help',
          metadata: { commandPrompt: true },
        }),
      ],
      { turnId: 't1', status: 'streaming', contentStarted: false },
    )

    const badge = container.querySelector('[data-testid="processing-indicator"]')
    expect(badge).not.toBeNull()
    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    expect(reply.contains(badge!)).toBe(true)
  })
})
