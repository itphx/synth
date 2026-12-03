/**
 * Починка разорванной цепочки вызовов инструментов (`metadata.repaired`).
 *
 * Ядро ставит `metadata.repaired === 'orphan_tool_calls'` и `disabled: true`
 * на assistant-шаг, у которого вызовы инструментов остались без результатов:
 * шаг **исключён из контекста**, но пользователь видел его целиком — это не
 * «Шаг прерван» и не ошибка. UI показывает нейтральную подпись «Шаг не отправлен
 * модели» с подсказкой-причиной.
 *
 * Проверяем:
 *   • `repaired` + `disabled` → подпись есть, «Шаг прерван» — нет;
 *   • подпись стоит **в шапке** ответа (решение владельца: справа от агента и
 *     модели, а не отдельной строкой над пузырём), текст и `title` — прежние;
 *   • у `disabled`-шага шапка вынесена над пузырём (`opacity-50 line-through`
 *     не гасит подпись, которая объясняет именно этот шаг);
 *   • шапки нет (`showHeader === false`, второй+ сегмент блока хода) → подпись
 *     остаётся над пузырём (фоллбек без потери информации);
 *   • реальное прерывание (`interrupted`) → «Шаг прерван» остаётся, подписи нет;
 *   • оба маркера → приоритет у реального прерывания («Шаг прерван»);
 *   • `disabled` без маркеров → подписи нет (и текста «Шаг не отправлен модели»).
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

const REPAIRED = 'Шаг не отправлен модели'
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

function ChatMessageEl(
  message: MessageData,
  opts?: { showHeader?: boolean },
): React.ReactElement {
  return (
    <I18nProvider>
      <ChatMessage
        message={message}
        // Фоллбек-ветка: шапки нет (как у второго+ сегмента блока хода).
        showHeader={opts?.showHeader ?? true}
        onCopy={() => {}}
        onToggle={() => {}}
        onPin={() => {}}
        onDelete={() => {}}
        onRetry={() => {}}
        onDebug={() => {}}
        onFork={() => {}}
      />
    </I18nProvider>
  )
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderChat(
  message: MessageData,
  opts?: { showHeader?: boolean },
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(ChatMessageEl(message, opts))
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
})

describe('ChatMessage: шаг, исключённый починкой цепочки инструментов', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  it('repaired + disabled → подпись в шапке, «Шаг прерван» нет', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'шаг с вызовами инструментов',
        disabled: true,
        model: 'model-x',
        metadata: { status: 'completed', repaired: 'orphan_tool_calls' },
      }),
    )

    expect(container.textContent).toContain('шаг с вызовами инструментов')
    expect(container.textContent).toContain(REPAIRED)
    expect(container.textContent).not.toContain(INTERRUPTED)
    // Подсказка-причина (title) есть — текст подписи смысл не заменяет.
    const badge = container.querySelector('[data-testid="message-repaired-badge"]')
    expect(badge).not.toBeNull()
    expect(badge?.getAttribute('title')).toContain('остались без результатов')
    // Подпись живёт в шапке ответа, а не отдельной строкой над пузырём.
    const header = container.querySelector('[data-testid="message-header"]')
    expect(header).not.toBeNull()
    expect(badge?.closest('[data-testid="message-header"]')).toBe(header)
    expect(badge?.parentElement).toBe(header)
    // Ровно один экземпляр: второй копии над пузырём нет.
    expect(container.querySelectorAll('[data-testid="message-repaired-badge"]')).toHaveLength(1)
  })

  it('disabled-шаг: шапка вынесена над пузырём — подпись не гасится opacity/line-through', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'шаг с вызовами инструментов',
        disabled: true,
        metadata: { repaired: 'orphan_tool_calls' },
      }),
    )

    const badge = container.querySelector('[data-testid="message-repaired-badge"]')
    expect(badge).not.toBeNull()
    // У `disabled`-пузыря — `opacity-50 line-through`; в такой пузырь подпись
    // ставить нельзя (она объясняет именно этот шаг и должна читаться). Поэтому
    // шапка вынесена над пузырём и в пузырь не попадает — ни по `opacity`, ни
    // по зачёркиванию.
    expect(badge?.closest('[data-bubble]')).toBeNull()
    expect(container.querySelector('[data-testid="message-header"]')?.closest('[data-bubble]'))
      .toBeNull()
    // Сам текст шага при этом остаётся «выключенным» (исключён из контекста).
    expect(container.querySelector('[data-bubble]')?.className).toContain('line-through')
    expect(container.querySelector('[data-bubble]')?.className).toContain('opacity-50')
  })

  it('шапки нет (showHeader === false) → подпись остаётся над пузырём', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'шаг с вызовами инструментов',
        disabled: true,
        metadata: { repaired: 'orphan_tool_calls' },
      }),
      { showHeader: false },
    )

    const badge = container.querySelector('[data-testid="message-repaired-badge"]')
    expect(badge).not.toBeNull()
    // Шапки нет — маркер не потерян: он над пузырём и вне его (не зачёркнут).
    expect(container.querySelector('[data-testid="message-header"]')).toBeNull()
    expect(badge?.closest('[data-bubble]')).toBeNull()
    expect(container.textContent).toContain(REPAIRED)
    expect(badge?.getAttribute('title')).toContain('остались без результатов')
  })

  it('реальное прерывание → «Шаг прерван» остаётся, подписи о починке нет', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'частичный ответ',
        disabled: true,
        metadata: { status: 'interrupted', interrupted: true },
      }),
    )

    expect(container.textContent).toContain(INTERRUPTED)
    expect(container.textContent).not.toContain(REPAIRED)
    expect(container.querySelector('[data-testid="message-repaired-badge"]')).toBeNull()
  })

  it('оба маркера → приоритет у реального прерывания', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'частичный ответ',
        disabled: true,
        metadata: { status: 'interrupted', repaired: 'orphan_tool_calls' },
      }),
    )

    expect(container.textContent).toContain(INTERRUPTED)
    expect(container.textContent).not.toContain(REPAIRED)
  })

  it('disabled без маркеров → подписи нет', async () => {
    const container = await renderChat(
      makeMessage({ content: 'выключенный ответ', disabled: true }),
    )

    expect(container.textContent).toContain('выключенный ответ')
    expect(container.textContent).not.toContain(REPAIRED)
    expect(container.textContent).not.toContain(INTERRUPTED)
  })

  it('repaired без disabled → подписи нет (шаг в контексте)', async () => {
    const container = await renderChat(
      makeMessage({
        content: 'обычный шаг',
        metadata: { repaired: 'orphan_tool_calls' },
      }),
    )

    expect(container.textContent).not.toContain(REPAIRED)
  })
})
