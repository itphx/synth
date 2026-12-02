/**
 * Плашка автоповтора (`RetryStatus`) — **ровно одна** на сообщение и во всех
 * трёх состояниях (репорт владельца).
 *
 * Причина отдельного набора: плашка рисовалась только в **теле** сообщения, а
 * ветка «пустого сегмента» (`!segmentHasBody`) уходила в ранний выход с одной
 * шапкой — после ретрая нижним сегментом становится новый пустой ход, и плашка
 * «Повтор N/M» с кнопками «Повторить сейчас»/«Отменить» исчезала совсем.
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
import { ChatMessage } from './ChatMessage'
import type { MessageData, StreamRetry } from '@/stores/chatStore'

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

const RETRY: StreamRetry = { streamId: 's-1', attempt: 2, maxRetries: 3, retryInMs: 5000 }

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface RenderOpts {
  headerProcessing?: boolean
  showLivePlaceholder?: boolean
  showRetry?: boolean
  headerFallback?: { agentRole?: string; model?: string }
  noticeInline?: boolean
}

async function renderChat(message: MessageData, opts: RenderOpts = {}): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatMessage
          message={message}
          headerProcessing={opts.headerProcessing}
          showLivePlaceholder={opts.showLivePlaceholder}
          retry={opts.showRetry ? RETRY : null}
          showRetry={opts.showRetry === true}
          headerFallback={opts.headerFallback}
          noticeInline={opts.noticeInline}
          onRetryNow={() => {}}
          onCancelRetry={() => {}}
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

describe('ChatMessage: плашка автоповтора в пустом сегменте', () => {
  it('пустой живой сегмент рисует шапку и плашку «Повтор N/M» с кнопками', async () => {
    const container = await renderChat(
      msg({ id: 'a-empty', turn_id: 't2', status: 'streaming', content: '', parts: [] }),
      { headerProcessing: true, showRetry: true, headerFallback: { agentRole: 'fixer', model: 'model-x' } },
    )

    const segment = container.querySelector('[data-message-id="a-empty"]') as HTMLElement
    expect(segment).not.toBeNull()
    // Тела нет — только шапка с точками и плашка.
    expect(segment.querySelector('.markdown-content')).toBeNull()
    expect(segment.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
    expect(segment.querySelector('[data-testid="retry-status"]')).not.toBeNull()
    expect(segment.textContent).toContain('Retry 2/3 in')
    // Поведение кнопок не меняется.
    expect(segment.querySelector('button[title="Retry now"]')).not.toBeNull()
    expect(segment.querySelector('button[title="Cancel"]')).not.toBeNull()
  })

  it('плашка одна: в теле и в ветке пустого сегмента одновременно не рисуется', async () => {
    const container = await renderChat(
      msg({ id: 'a-body', turn_id: 't1', status: 'streaming', content: 'Готово', agent_role: 'fixer' }),
      { showRetry: true },
    )

    expect(container.querySelectorAll('[data-testid="retry-status"]')).toHaveLength(1)
    expect(container.textContent?.match(/Retry 2\/3 in/g) ?? []).toHaveLength(1)
  })

  it('без плашки пустой сегмент не рендерится вовсе', async () => {
    const container = await renderChat(
      msg({ id: 'a-empty', turn_id: 't2', status: 'streaming', content: '', parts: [] }),
    )
    // Ни шапки-точек, ни плашки — пустому сегменту нечего рисовать.
    expect(container.querySelector('[data-message-id="a-empty"]')).toBeNull()
  })
})

describe('ChatMessage: шапка пустого сегмента наследует агента и модель', () => {
  it('фоллбек из предыдущего сегмента/хода — в шапке есть агент и модель', async () => {
    const container = await renderChat(
      msg({ id: 'a-empty', turn_id: 't2', status: 'streaming', content: '', parts: [] }),
      { headerProcessing: true, headerFallback: { agentRole: 'fixer', model: 'model-x' } },
    )

    const segment = container.querySelector('[data-message-id="a-empty"]') as HTMLElement
    expect(segment.textContent).toContain('fixer')
    expect(segment.textContent).toContain('model-x')
    expect(segment.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
  })

  it('собственные агент/модель сообщения приоритетнее фоллбека', async () => {
    const container = await renderChat(
      msg({
        id: 'a-empty',
        turn_id: 't2',
        status: 'streaming',
        content: '',
        parts: [],
        agent_role: 'lead',
        model: 'own-model',
      }),
      { headerProcessing: true, headerFallback: { agentRole: 'fixer', model: 'model-x' } },
    )

    const segment = container.querySelector('[data-message-id="a-empty"]') as HTMLElement
    expect(segment.textContent).toContain('lead')
    expect(segment.textContent).toContain('own-model')
    expect(segment.textContent).not.toContain('model-x')
  })
})

describe('ChatMessage: restart_resumed компактной строкой внутри блока', () => {
  const NOTICE = msg({
    id: 'r1',
    role: 'info',
    content: 'Ход прерван рестартом и продолжен автоматически',
    metadata: {
      type: 'restart_resumed',
      i18n: { key: 'chat.notice.restartResumedText' },
    },
  })

  it('noticeInline — строка «Работа восстановлена после рестарта · …», без карточки Notice', async () => {
    const container = await renderChat(NOTICE, { noticeInline: true })

    const row = container.querySelector('[data-testid="restart-resumed-inline"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.textContent).toContain('Work resumed after restart')
    expect(row.textContent).toContain('interrupted by an instance restart')
    // Отдельного блока-Notice (group с aria-label) нет.
    expect(container.querySelector('[role="group"]')).toBeNull()
  })

  it('без noticeInline — прежний отдельный Notice', async () => {
    const container = await renderChat(NOTICE)

    expect(container.querySelector('[data-testid="restart-resumed-inline"]')).toBeNull()
    const notice = container.querySelector('[role="group"]')
    expect(notice).not.toBeNull()
    expect(notice?.getAttribute('aria-label')).toBe('Work resumed after restart')
  })
})
