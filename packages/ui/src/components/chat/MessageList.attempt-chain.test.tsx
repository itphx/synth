/**
 * Репорт владельца: автоповтор разваливал ответ.
 *
 * Что закрепляет набор (A + B + D + E):
 * - **A**: граница визуального блока — реплика человека, а не `turn_id`;
 *   ретрай (новый ход движка) остаётся тем же блоком: одна шапка агента/модели
 *   и **один** ряд действий, а через `role: 'user'` любого вида (человек,
 *   уведомление фона) цепь не склеивается — разделители остаются;
 * - **B**: плашка «Повтор N/M» живёт в трёх состояниях (под репликой до
 *   контента, под шапкой пустого сегмента, внизу блока после контента) и ровно
 *   в одном месте;
 * - **D**: смена прогона внутри блока — тонкая строка-разделитель, которая
 *   дублирует **исторический факт** (а не живое состояние плашки);
 * - **E**: `restart_resumed` — строка внутри блока своего хода, а не отдельный
 *   блок в хвосте ленты.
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

/** Реплика человека — начало ответа. */
const USER_REPLY = msg({ id: 'u-1', index: 0, ord: 1, role: 'user', turn_id: 't1', content: 'сделай' })

/** Ответ первого прогона (упал на лимите — движок начал новый ход `t2`). */
const FIRST_RUN = msg({
  id: 'a-1',
  index: 1,
  ord: 2,
  role: 'assistant',
  turn_id: 't1',
  step_index: 0,
  status: 'completed',
  content: 'Первый прогон',
  agent_role: 'fixer',
  model: 'model-x',
})

/** Новый (пустой) ход после автоповтора. */
const RETRY_LIVE = msg({
  id: 'a-2',
  index: 2,
  ord: 3,
  role: 'assistant',
  turn_id: 't2',
  step_index: 0,
  status: 'streaming',
  content: '',
  parts: [],
})

const RETRY: StreamRetry = { streamId: 's-1', attempt: 2, maxRetries: 3, retryInMs: 5000 }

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

function retryPlates(container: HTMLElement): Element[] {
  return Array.from(container.querySelectorAll('[data-testid="retry-status"]'))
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

describe('A: цепь ответа склеивается через смену turn_id', () => {
  it('ретрай — один блок: одна шапка и один ряд действий', async () => {
    const container = await renderList([USER_REPLY, FIRST_RUN, RETRY_LIVE], {
      turnId: 't2',
      messageId: 'a-2',
      streamId: 's-1',
      status: 'streaming',
      contentStarted: true,
    })

    // Один блок-пузырь на всю цепь.
    expect(container.querySelectorAll('[data-testid="turn-block"]')).toHaveLength(1)
    // Одна шапка агента и модели (до правки каждый ретрай рисовал свою).
    expect(container.textContent?.match(/fixer/g) ?? []).toHaveLength(1)
    expect(container.textContent?.match(/model-x/g) ?? []).toHaveLength(1)
    // Один ряд действий — у последнего сегмента цепи.
    expect(container.querySelectorAll('.message-actions')).toHaveLength(1)
  })

  it('через реплику человека блоки не склеиваются', async () => {
    const secondReply = msg({
      id: 'u-2',
      index: 3,
      ord: 4,
      role: 'user',
      turn_id: 't3',
      content: 'ещё',
    })
    const secondAnswer = msg({
      id: 'a-3',
      index: 4,
      ord: 5,
      role: 'assistant',
      turn_id: 't3',
      step_index: 0,
      status: 'completed',
      content: 'Второй ответ',
      agent_role: 'fixer',
      model: 'model-x',
    })
    const container = await renderList([
      USER_REPLY,
      FIRST_RUN,
      secondReply,
      secondAnswer,
    ])

    // Два блока ответа (и две реплики) = свой ряд действий у каждого.
    expect(container.querySelectorAll('.message-actions')).toHaveLength(4)
    expect(container.textContent?.match(/model-x/g) ?? []).toHaveLength(2)
  })

  it('уведомление о фоне остаётся разделителем, а не частью цепи', async () => {
    const notice = msg({
      id: 'n-1',
      index: 2,
      ord: 3,
      role: 'user',
      turn_id: null,
      content: 'Фоновый процесс завершён',
      metadata: { type: 'background_run_result', state: 'completed' },
    })
    const after = msg({
      id: 'a-9',
      index: 3,
      ord: 4,
      role: 'assistant',
      turn_id: 't4',
      step_index: 0,
      status: 'completed',
      content: 'Продолжение',
      agent_role: 'fixer',
      model: 'model-x',
    })
    const container = await renderList([USER_REPLY, FIRST_RUN, notice, after])

    const answerSegment = container.querySelector('[data-message-id="a-1"]') as HTMLElement
    const afterSegment = container.querySelector('[data-message-id="a-9"]') as HTMLElement
    // Уведомление — свой блок: ни в одном из блоков ответа его нет.
    expect(answerSegment.contains(container.querySelector('[data-message-id="n-1"]'))).toBe(false)
    expect(afterSegment.contains(container.querySelector('[data-message-id="n-1"]'))).toBe(false)
    // Ответы — в разных блоках (turn-block не общий).
    expect(container.querySelectorAll('[data-testid="turn-block"]')).toHaveLength(0)
  })
})

describe('B: плашка автоповтора — три состояния и ровно одна', () => {
  it('до контента: плашка под репликой человека (даже если ход ретрая новый)', async () => {
    const container = await renderList(
      [USER_REPLY, RETRY_LIVE],
      { turnId: 't2', messageId: 'a-2', streamId: 's-1', status: 'streaming', contentStarted: false },
      RETRY,
    )

    expect(retryPlates(container)).toHaveLength(1)
    const reply = container.querySelector('[data-message-id="u-1"]') as HTMLElement
    expect(reply.contains(retryPlates(container)[0]!)).toBe(true)
    expect(reply.textContent).toContain('Retry 2/3 in')
    expect(reply.querySelector('button[title="Retry now"]')).not.toBeNull()
    expect(reply.querySelector('button[title="Cancel"]')).not.toBeNull()
  })

  it('пустая шапка: плашка под шапкой пустого сегмента, шапка с агентом и моделью', async () => {
    // Первый прогон упал до первого чанка — своего assistant-сегмента он не
    // оставил, поэтому блок состоит из одного (пустого) сегмента ретрая, и
    // именно он — шапка блока.
    const container = await renderList(
      [USER_REPLY, RETRY_LIVE],
      {
        turnId: 't2',
        messageId: 'a-2',
        streamId: 's-1',
        status: 'streaming',
        contentStarted: true,
        agentRole: 'fixer',
        model: 'model-x',
      },
      RETRY,
    )

    expect(retryPlates(container)).toHaveLength(1)
    const empty = container.querySelector('[data-message-id="a-2"]') as HTMLElement
    expect(empty).not.toBeNull()
    expect(empty.contains(retryPlates(container)[0]!)).toBe(true)
    // Тела нет — шапка с точками, а под ней — плашка.
    expect(empty.querySelector('.markdown-content')).toBeNull()
    const dots = empty.querySelector('[data-testid="processing-indicator"]')
    expect(dots).not.toBeNull()
    expect((dots!.compareDocumentPosition(retryPlates(container)[0]!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    expect(empty.textContent).toContain('fixer')
    expect(empty.textContent).toContain('model-x')
  })

  it('после контента: плашка внизу блока, над рядом действий и после текста', async () => {
    const liveWithText = msg({
      id: 'a-2',
      index: 2,
      ord: 3,
      role: 'assistant',
      turn_id: 't2',
      step_index: 0,
      status: 'streaming',
      content: 'Ответ второго прогона',
    })
    const container = await renderList(
      [USER_REPLY, FIRST_RUN, liveWithText],
      { turnId: 't2', messageId: 'a-2', streamId: 's-1', status: 'streaming', contentStarted: true },
      RETRY,
    )

    expect(retryPlates(container)).toHaveLength(1)
    const plate = retryPlates(container)[0]!
    const segment = container.querySelector('[data-message-id="a-2"]') as HTMLElement
    expect(segment.contains(plate)).toBe(true)

    const text = segment.querySelector('.markdown-content') as HTMLElement
    const actions = segment.querySelector('.message-actions') as HTMLElement
    expect(text).not.toBeNull()
    // Текст → плашка → ряд действий.
    expect((text.compareDocumentPosition(plate) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
    expect((plate.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true)
  })

  it('плашка чужого стрима не рисуется', async () => {
    const container = await renderList(
      [USER_REPLY, FIRST_RUN, RETRY_LIVE],
      { turnId: 't2', messageId: 'a-2', streamId: 's-2', status: 'streaming', contentStarted: true },
      RETRY,
    )

    expect(retryPlates(container)).toHaveLength(0)
  })
})

describe('C: шапка-заглушка наследует агента и модель', () => {
  it('пустой сегмент без своих полей — агент и модель из состояния хода', async () => {
    const container = await renderList([USER_REPLY, RETRY_LIVE], {
      turnId: 't2',
      messageId: 'a-2',
      status: 'streaming',
      contentStarted: true,
      agentRole: 'fixer',
      model: 'model-x',
    })

    const empty = container.querySelector('[data-message-id="a-2"]') as HTMLElement
    expect(empty).not.toBeNull()
    // Раньше здесь были только три точки: поля брали из пустого live-сообщения.
    expect(empty.textContent).toContain('fixer')
    expect(empty.textContent).toContain('model-x')
    expect(empty.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
  })

  /**
   * Без фоллбека шапка не выдумывает поля: точки (индикатор «идёт») остаются
   * ядром шапки, агент/модель появляются как только их отдаёт ход или
   * предыдущий сегмент.
   */
  it('без предыдущего сегмента и без полей хода — шапка всё равно с точками', async () => {
    const live = msg({
      id: 'a-live',
      index: 1,
      ord: 2,
      role: 'assistant',
      turn_id: 't1',
      step_index: 0,
      status: 'streaming',
      content: '',
      parts: [],
    })
    const container = await renderList([USER_REPLY, live], {
      turnId: 't1',
      messageId: 'a-live',
      status: 'streaming',
      contentStarted: true,
    })

    const empty = container.querySelector('[data-message-id="a-live"]') as HTMLElement
    expect(empty.querySelector('[data-testid="processing-indicator"]')).not.toBeNull()
  })
})

describe('D: разделитель попыток внутри цепи', () => {
  it('смена turn_id в блоке — всегда один текст «Новая попытка», без номеров', async () => {
    const container = await renderList(
      [USER_REPLY, FIRST_RUN, RETRY_LIVE],
      { turnId: 't2', messageId: 'a-2', streamId: 's-1', status: 'streaming', contentStarted: true },
      RETRY,
    )

    const dividers = container.querySelectorAll('[data-testid="attempt-divider"]')
    expect(dividers).toHaveLength(1)
    expect(dividers[0]!.textContent).toBe('New attempt')
    // Разделитель — исторический факт: ни счётчика попыток, ни секунд, ни
    // кнопок у него нет (это работа плашки автоповтора).
    expect(dividers[0]!.querySelector('button')).toBeNull()
    expect(dividers[0]!.textContent).not.toContain('2/3')
    expect(dividers[0]!.textContent).not.toContain('in')
  })

  it('после сбоя — тот же текст (варианта «Продолжение после сбоя» больше нет)', async () => {
    const failed = msg({
      id: 'a-1',
      index: 1,
      ord: 2,
      role: 'assistant',
      turn_id: 't1',
      step_index: 0,
      status: 'error',
      content: '',
      metadata: { interrupted: true },
    })
    const nextRun = msg({
      id: 'a-2',
      index: 2,
      ord: 3,
      role: 'assistant',
      turn_id: 't2',
      step_index: 0,
      status: 'completed',
      content: 'Продолжение',
      agent_role: 'fixer',
      model: 'model-x',
    })
    const container = await renderList([USER_REPLY, failed, nextRun])

    const dividers = container.querySelectorAll('[data-testid="attempt-divider"]')
    expect(dividers).toHaveLength(1)
    expect(dividers[0]!.textContent).toBe('New attempt')
  })

  it('разделитель один: у группы с одним turn_id его нет', async () => {
    const container = await renderList([USER_REPLY, FIRST_RUN])
    expect(container.querySelectorAll('[data-testid="attempt-divider"]')).toHaveLength(0)
  })
})

describe('E: restart_resumed — строка внутри блока своего хода', () => {
  it('запись в хвосте истории рисуется внутри предыдущего блока, а не отдельным блоком', async () => {
    const restart = msg({
      id: 'r-1',
      index: 2,
      ord: 3,
      role: 'info',
      turn_id: null,
      content: 'Ход прерван рестартом инстанса и продолжен автоматически',
      metadata: { type: 'restart_resumed', i18n: { key: 'chat.notice.restartResumedText' } },
    })
    const container = await renderList([USER_REPLY, FIRST_RUN, restart], {
      turnId: 't2',
      status: 'streaming',
      contentStarted: false,
    })

    const row = container.querySelector('[data-testid="restart-resumed-inline"]') as HTMLElement
    expect(row).not.toBeNull()
    expect(row.textContent).toContain('Work resumed after restart')
    expect(row.textContent).toContain('interrupted by an instance restart')
    // Строка — внутри блока своего хода (turn-block), а не последним блоком ленты.
    const block = container.querySelector('[data-testid="turn-block"]') as HTMLElement
    expect(block).not.toBeNull()
    expect(block.contains(row)).toBe(true)
  })

  it('без предыдущего блока — прежний отдельный Notice', async () => {
    const restart = msg({
      id: 'r-1',
      index: 0,
      ord: 1,
      role: 'info',
      turn_id: null,
      content: 'Ход прерван рестартом инстанса',
      metadata: { type: 'restart_resumed', i18n: { key: 'chat.notice.restartResumedText' } },
    })
    const container = await renderList([restart])

    expect(container.querySelector('[data-testid="restart-resumed-inline"]')).toBeNull()
    const notice = container.querySelector('[role="group"]')
    expect(notice).not.toBeNull()
    expect(notice?.getAttribute('aria-label')).toBe('Work resumed after restart')
  })
})
