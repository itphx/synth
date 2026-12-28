/**
 * PROP-167, шаг 0: клавиатура дока вопросов.
 *
 * - `mod+enter` из чужого поля ввода (например композера чата) НЕ отвечает на
 *   вопрос; из поля дока — отвечает;
 * - `Esc` в поле ввода не отменяет вопрос;
 * - IME-композиция — мимо (ни ответа, ни отмены).
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import type { QuestionRecord } from '@itphx/synth-shared/types'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  answer: vi.fn(),
  cancel: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    list: mocks.list,
    answer: mocks.answer,
    cancel: mocks.cancel,
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { QuestionDock } from './QuestionDock'
import { useQuestionStore } from '@/stores/questionStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []
const SESSION_ID = 's1'

function makeRecord(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id: 'qst_1',
    sessionId: SESSION_ID,
    status: 'pending',
    questions: [
      {
        question: 'Какой вариант выбрать?',
        header: 'Выбор',
        options: [
          { value: 'a', label: 'Вариант A', description: 'первый' },
          { value: 'b', label: 'Вариант B' },
        ],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

async function renderDock(sessionId = SESSION_ID): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <QuestionDock sessionId={sessionId} />
      </I18nProvider>,
    )
  })
  return container
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === label,
  )
}

function setupQuestions(records: QuestionRecord[] = [makeRecord()]): void {
  useQuestionStore.getState().setAll(SESSION_ID, records)
  mocks.list.mockResolvedValue({ questions: records })
}

function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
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
  useQuestionStore.setState({ bySession: {}, drafts: {} })
  vi.clearAllMocks()
})

describe('QuestionDock — клавиатура (PROP-167, шаг 0)', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  beforeEach(() => {
    mocks.list.mockResolvedValue({ questions: [] })
    mocks.answer.mockResolvedValue({ question: makeRecord() })
    mocks.cancel.mockResolvedValue({ question: makeRecord() })
  })

  it('mod+enter из поля другого компонента НЕ отвечает на вопрос', async () => {
    setupQuestions()
    const container = await renderDock()
    await act(async () => {
      ;(container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).click()
    })

    const foreign = document.createElement('input')
    document.body.appendChild(foreign)
    foreign.focus()
    await act(async () => {
      foreign.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      )
    })

    expect(mocks.answer).not.toHaveBeenCalled()
    foreign.remove()
  })

  it('mod+enter из дока (фокус в его поле) — отвечает', async () => {
    setupQuestions()
    const container = await renderDock()
    const customToggle = findButton(container, 'Свой ответ')!
    await act(async () => {
      customToggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const area = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      setTextareaValue(area, 'мой ответ')
    })
    area.focus()
    await act(async () => {
      area.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
      )
    })

    expect(mocks.answer).toHaveBeenCalledWith(SESSION_ID, 'qst_1', [['мой ответ']])
  })

  it('Esc в чужом поле (фокус — input) не отменяет вопрос', async () => {
    setupQuestions()
    await renderDock()
    const foreign = document.createElement('input')
    document.body.appendChild(foreign)
    foreign.focus()
    await act(async () => {
      foreign.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(mocks.cancel).not.toHaveBeenCalled()
    foreign.remove()
  })

  it('IME-композиция (mod+enter и Esc) — мимо', async () => {
    setupQuestions()
    const container = await renderDock()
    await act(async () => {
      ;(container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).click()
    })
    const dock = container.querySelector('[data-question-dock]') as HTMLElement

    await act(async () => {
      dock.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          isComposing: true,
          bubbles: true,
        }),
      )
      dock.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
        }),
      )
    })

    expect(mocks.answer).not.toHaveBeenCalled()
    expect(mocks.cancel).not.toHaveBeenCalled()
  })
})
