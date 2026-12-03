/**
 * «Зачёркнуто = исключено из контекста» (решение владельца).
 *
 * Правило: зачёркиваем ровно то, что **не уходит в LLM-контекст** —
 * `message.disabled` **или** (`assistant` ∧ `metadata.status === 'error'`).
 * Зачёркивание и приглушение применяются к содержимому шага целиком, включая
 * карточки инструментов: они тоже не идут модели.
 *
 * Прерывание генерации (`metadata.interrupted` без `metadata.status ===
 * 'error'`) — **не** исключение: ход продолжился, часть ответа остаётся в
 * контексте, поэтому у шага только бейдж «Шаг прерван», без зачёркивания.
 *
 * Проверяем:
 *   • шаг `status: 'error'` + `interrupted` → зачёркнут + бейдж «Шаг прерван»;
 *   • шаг `interrupted` без `error` → бейдж есть, зачёркивания нет;
 *   • `disabled` + `metadata.repaired` → зачёркнут;
 *   • карточка инструмента внутри исключённого шага тоже зачёркнута (попадает
 *     под `data-excluded-from-context` — по нему CSS бьёт по потомкам, так как
 *     `text-decoration` не проходит в flex-контейнер карточки).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { ChatMessage } from './ChatMessage'
import type { MessageData } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const INTERRUPTED = 'Шаг прерван'

/** Минимальный MessageData-каркас. */
function makeMessage(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-11-17T00:00:00Z',
    ...partial,
  }
}

/** Карточка инструмента внутри шага (источник — `message.tool_calls`). */
const TOOL_CALLS: MessageData['tool_calls'] = [
  {
    name: 'execute_shell',
    args: { command: 'ls' },
    iteration: 0,
    result: { content: 'file.ts' },
  },
]

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderChat(message: MessageData): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatMessage
          message={message}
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

describe('ChatMessage: шаг исключён из LLM-контекста → зачёркнут', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  it('ошибка + прерывание: зачёркнуто и бейдж «Шаг прерван»', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'частичный ответ',
        status: 'error',
        metadata: { status: 'error', interrupted: true },
      }),
    )

    const bubble = container.querySelector('[data-bubble]') as HTMLElement
    expect(bubble.className).toContain('line-through')
    expect(bubble.className).toContain('opacity-50')
    expect(bubble.getAttribute('data-excluded-from-context')).toBe('true')
    // Причина видна человеку: бейдж «Шаг прерван».
    expect(container.textContent).toContain(INTERRUPTED)
  })

  it('прерывание без ошибки: бейдж есть, зачёркивания нет (часть ответа осталась в контексте)', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'частичный ответ',
        status: 'completed',
        metadata: { status: 'interrupted', interrupted: true },
      }),
    )

    const bubble = container.querySelector('[data-bubble]') as HTMLElement
    expect(container.textContent).toContain(INTERRUPTED)
    expect(bubble.className).not.toContain('line-through')
    expect(bubble.className).not.toContain('opacity-50')
    expect(bubble.getAttribute('data-excluded-from-context')).toBeNull()
  })

  it('disabled + repaired: зачёркнуто (шаг не отправлен модели)', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'шаг с вызовами инструментов',
        disabled: true,
        metadata: { repaired: 'orphan_tool_calls' },
      }),
    )

    const bubble = container.querySelector('[data-bubble]') as HTMLElement
    expect(bubble.className).toContain('line-through')
    expect(bubble.className).toContain('opacity-50')
    expect(bubble.getAttribute('data-excluded-from-context')).toBe('true')
  })

  it('карточка инструмента внутри исключённого шага тоже зачёркнута', async () => {
    const container = await renderChat(
      makeMessage({
        content: '',
        status: 'error',
        metadata: { status: 'error', interrupted: true },
        tool_calls: TOOL_CALLS,
      }),
    )

    const card = container.querySelector('[data-card="service"]') as HTMLElement | null
    expect(card).not.toBeNull()
    // Карточка — flex-контейнер: `text-decoration` с пузыря в него не проходит,
    // поэтому зачёркивание задаёт правило `[data-excluded-from-context] *`,
    // а тест держит структурную связь (карточка внутри помеченного пузыря).
    expect(card!.closest('[data-excluded-from-context]')).not.toBeNull()
  })

  it('обычный шаг с карточкой инструмента НЕ зачёркнут', async () => {
    const container = await renderChat(
      makeMessage({
        content: '',
        status: 'completed',
        metadata: { status: 'completed' },
        tool_calls: TOOL_CALLS,
      }),
    )

    expect(container.querySelector('[data-card="service"]')).not.toBeNull()
    expect(container.querySelector('[data-bubble]')?.className).not.toContain('line-through')
    expect(container.querySelector('[data-excluded-from-context]')).toBeNull()
  })
})
