/**
 * Пояснительные маркеры сообщения в **шапке** ответа (решение владельца).
 *
 * Маркеры «Шаг прерван» (`isInterrupted`) и «Шаг не отправлен модели»
 * (`isRepaired`) раньше рисовались отдельной строкой над пузырём. Теперь они —
 * компактные бейджи в шапке ответа, справа от имени агента и модели: порядок
 * `автор/агент → модель → маркеры → качество → (правое) время`.
 *
 * Проверяем:
 *   • «Шаг прерван» — бейдж в шапке, сразу после бейджа модели, до времени;
 *   • отдельной строки над пузырём больше нет (бейдж ровно один, текст — один);
 *   • шапки нет (`showHeader === false`) → маркер остаётся над пузырём (фоллбек);
 *   • `metaOnly`-шапка (Notice: сводка/отладка/служебные блоки) маркеры **не**
 *     рендерит, а основная — рендерит;
 *   • маркер вмешательства в ход (`metadata.interrupt` у **user**-реплики)
 *     остался на прежнем месте — над содержимым пузыря (шапки у него нет).
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { ChatMessage } from './ChatMessage'
import { MessageHeader } from './MessageHeader'
import type { MessageData } from '@/stores/chatStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const INTERRUPTED = 'Шаг прерван'
const INTERRUPT_MARKER = 'Прерывание хода'
// Тултип бейджа шага — свой ключ (`chat.messageStats.interruptedHint`): он про
// прерванную генерацию шага, а не про вмешательство в ход у реплики.
const INTERRUPTED_HINT = 'Шаг прерван: генерация оборвалась до завершения'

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

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderEl(el: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<I18nProvider>{el}</I18nProvider>)
  })
  return container
}

async function renderChat(
  message: MessageData,
  opts?: { showHeader?: boolean },
): Promise<HTMLElement> {
  return renderEl(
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
    />,
  )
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

/** Ответ агента с маркером «Шаг прерван». */
function interruptedMessage(): MessageData {
  return makeMessage({
    content: 'частичный ответ',
    agent_role: 'fixer',
    model: 'model-x',
    metadata: { status: 'interrupted' },
  })
}

describe('ChatMessage: маркеры сообщения в шапке ответа', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  it('«Шаг прерван» — бейдж в шапке сразу после бейджа модели', async () => {
    const container = await renderChat(interruptedMessage())

    const header = container.querySelector('[data-testid="message-header"]') as HTMLElement
    expect(header).not.toBeNull()
    const badge = header.querySelector('[data-testid="message-interrupted-badge"]') as HTMLElement
    expect(badge).not.toBeNull()
    expect(badge.textContent).toContain(INTERRUPTED)
    expect(badge.getAttribute('title')).toBe(INTERRUPTED_HINT)
    // Бейдж — прямой потомок шапки (стоит в одном ряду с бейджами агента/модели).
    expect(badge.parentElement).toBe(header)
    // Оформление — компактный бейдж того же размера, что и остальные маркеры.
    expect(badge.className).toContain('text-[11px]')
    expect(badge.className).toContain('bg-status-warning/15')

    // Порядок в шапке: автор/агент → модель → маркеры → качество → (правое) время.
    const children = Array.from(header.children) as HTMLElement[]
    const modelIdx = children.findIndex((el) => el.textContent?.includes('model-x'))
    const timeIdx = children.findIndex((el) => el.className.includes('ml-auto'))
    const badgeIdx = children.indexOf(badge)
    expect(modelIdx).toBeGreaterThanOrEqual(0)
    expect(badgeIdx).toBe(modelIdx + 1)
    expect(timeIdx).toBeGreaterThan(badgeIdx)
  })

  it('отдельной строки над пузырём больше нет: бейдж внутри шапки, текст один', async () => {
    const container = await renderChat(interruptedMessage())

    const badges = container.querySelectorAll('[data-testid="message-interrupted-badge"]')
    expect(badges).toHaveLength(1)
    // Маркер — внутри пузыря (в шапке), а не отдельной строкой перед ним.
    expect(badges[0].closest('[data-bubble]')).not.toBeNull()
    expect((container.textContent?.match(/Шаг прерван/g) ?? []).length).toBe(1)
  })

  it('шапки нет (showHeader === false) → «Шаг прерван» остаётся над пузырём', async () => {
    const container = await renderChat(interruptedMessage(), { showHeader: false })

    const badge = container.querySelector('[data-testid="message-interrupted-badge"]')
    expect(badge).not.toBeNull()
    expect(container.querySelector('[data-testid="message-header"]')).toBeNull()
    // Фоллбек — над пузырём и вне его (там же, где был маркер починки шага).
    expect(badge?.closest('[data-bubble]')).toBeNull()
    expect(container.textContent).toContain(INTERRUPTED)
  })

  it('metaOnly-шапка (Notice) маркеры не рендерит, а основная — рендерит', async () => {
    const probe = <span data-testid="marker-probe">M</span>

    const meta = await renderEl(
      <MessageHeader message={interruptedMessage()} metaOnly badges={probe} />,
    )
    expect(meta.querySelector('[data-testid="marker-probe"]')).toBeNull()
    // Мета-часть служебной шапки на месте (модель).
    expect(meta.textContent).toContain('model-x')

    const main = await renderEl(<MessageHeader message={interruptedMessage()} badges={probe} />)
    const probeEl = main.querySelector('[data-testid="marker-probe"]') as HTMLElement
    expect(probeEl).not.toBeNull()
    // Маркеры — после бейджа модели и до правого блока (время).
    const header = main.querySelector('[data-testid="message-header"]') as HTMLElement
    const children = Array.from(header.children) as HTMLElement[]
    const modelIdx = children.findIndex((el) => el.textContent?.includes('model-x'))
    expect(children.indexOf(probeEl)).toBe(modelIdx + 1)
  })

  it('маркер вмешательства в ход (user) остался над содержимым пузыря', async () => {
    const container = await renderChat(
      makeMessage({
        role: 'user',
        content: 'стоп и делай',
        metadata: { steer: true, interrupt: true },
      }),
    )

    const marker = container.querySelector('[data-testid="message-interrupt-marker"]')
    expect(marker).not.toBeNull()
    expect(marker?.textContent).toContain(INTERRUPT_MARKER)
    // Шапки у user-реплики нет — маркер живёт в пузыре, место не менялось.
    expect(marker?.closest('[data-bubble]')).not.toBeNull()
  })
})
