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

const SESSION_A = 's1'
const SESSION_B = 's2'

function makeRecord(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id: 'qst_1',
    sessionId: SESSION_A,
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

function makeMultiRecord(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id: 'qst_1',
    sessionId: SESSION_A,
    status: 'pending',
    questions: [
      {
        question: 'Что отметить?',
        header: 'Отметки',
        multiple: true,
        options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
      },
      {
        question: 'Второй вопрос?',
        header: 'Второй',
        options: [{ value: 'b', label: 'Вариант B' }],
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderDock(sessionId = SESSION_A): Promise<{ root: Root; container: HTMLElement }> {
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
  return { root, container }
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
}

/** Значение controlled-textarea в React (обход кэша значения на элементе). */
function setTextareaValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function draftKey(sessionId: string, recordId: string): string {
  return `${sessionId}:${recordId}`
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  useQuestionStore.setState({ bySession: {}, drafts: {} })
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('QuestionDock — черновики ответов в сторе', () => {
  beforeAll(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
  })

  beforeEach(() => {
    mocks.list.mockResolvedValue({ questions: [] })
    mocks.answer.mockResolvedValue({ question: makeRecord() })
    mocks.cancel.mockResolvedValue({ question: makeRecord() })
  })

  it('переключение recordId туда-обратно сохраняет набранные ответы и шаг', async () => {
    useQuestionStore.getState().setAll(SESSION_A, [makeMultiRecord()])
    const { container } = await renderDock()

    // Ответ на первый (множественный) вопрос и переход ко второму.
    await act(async () => {
      ;(container.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).click()
    })
    await act(async () => {
      findButton(container, 'Далее')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container.textContent).toContain('Второй вопрос?')
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toEqual(
      expect.objectContaining({ step: 1, selected: { 0: ['a'] } }),
    )

    // Новая запись той же сессии — док на дефолтах, чужой черновик не берётся.
    await act(async () => {
      useQuestionStore.getState().setAll(SESSION_A, [
        makeRecord({ id: 'qst_2', questions: [{ question: 'Третий?', header: 'Третий', options: [{ value: 'c', label: 'C' }] }] }),
      ])
    })
    expect(container.textContent).toContain('Третий?')
    expect((container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).checked).toBe(false)
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_2')]).toBeUndefined()

    // Возврат к прежней записи — шаг и ответы восстановлены из черновика.
    await act(async () => {
      useQuestionStore.getState().setAll(SESSION_A, [makeMultiRecord()])
    })
    expect(container.textContent).toContain('Второй вопрос?')
    await act(async () => {
      ;(container.querySelectorAll('[data-question-dot]')[0] as HTMLButtonElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      )
    })
    expect((container.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(true)
  })

  it('переключение sessionId: ответы сессии A не видны в доке сессии B', async () => {
    useQuestionStore.getState().setAll(SESSION_A, [makeMultiRecord()])
    const { container: containerA } = await renderDock(SESSION_A)

    await act(async () => {
      ;(containerA.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).click()
    })
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toBeDefined()

    // Док сессии B с записью того же id — черновик сессии A не подтягивается.
    useQuestionStore.getState().setAll(SESSION_B, [makeMultiRecord({ id: 'qst_1', sessionId: SESSION_B })])
    const { container: containerB } = await renderDock(SESSION_B)
    expect((containerB.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(false)
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_B, 'qst_1')]).toBeUndefined()

    // Возврат к доку сессии A — ответы на месте.
    const { container: containerARestored } = await renderDock(SESSION_A)
    expect((containerARestored.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(true)
  })

  it('размонтирование и перемонтирование дока восстанавливает черновик', async () => {
    useQuestionStore.getState().setAll(SESSION_A, [makeMultiRecord()])
    const { root, container } = await renderDock()

    // Множественный выбор на первом вопросе (не конфликтует со «своим ответом»).
    await act(async () => {
      ;(container.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).click()
    })

    // «Свой ответ» на втором вопросе: переходим, раскрываем, печатаем.
    await act(async () => {
      findButton(container, 'Далее')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const customToggle = findButton(container, 'Свой ответ')
    await act(async () => {
      customToggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      setTextareaValue(container.querySelector('textarea') as HTMLTextAreaElement, 'набранный ответ')
    })

    const saved = useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]
    expect(saved).toBeDefined()
    expect(saved!.step).toBe(1)
    expect(saved!.selected?.[0]).toEqual(['a'])
    expect(saved!.custom?.[1]).toBe('набранный ответ')
    expect(saved!.customOpen?.[1]).toBe(true)

    // Полное размонтирование (закрытие вкладки / развёрнутый композер).
    await act(async () => {
      root.unmount()
    })
    container.remove()

    // Перемонтирование — черновик из стора, а не дефолты.
    const { container: restored } = await renderDock(SESSION_A)
    expect(restored.textContent).toContain('Второй вопрос?')
    expect((restored.querySelector('textarea') as HTMLTextAreaElement).value).toBe('набранный ответ')
    // Возврат к первому вопросу — выбор сохранён.
    await act(async () => {
      ;(restored.querySelectorAll('[data-question-dot]')[0] as HTMLButtonElement).dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      )
    })
    expect((restored.querySelectorAll('input[type="checkbox"]')[0] as HTMLInputElement).checked).toBe(true)
  })

  it('успешная отправка очищает черновик', async () => {
    useQuestionStore.getState().setAll(SESSION_A, [makeRecord()])
    const { container } = await renderDock()

    await act(async () => {
      ;(container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).click()
    })
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toBeDefined()

    const submit = findButton(container, 'Ответить')
    await act(async () => {
      submit!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(mocks.answer).toHaveBeenCalledWith(SESSION_A, 'qst_1', [['a']])
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toBeUndefined()
  })

  it('отмена очищает черновик', async () => {
    useQuestionStore.getState().setAll(SESSION_A, [makeRecord()])
    const { container } = await renderDock()

    const customToggle = findButton(container, 'Свой ответ')
    await act(async () => {
      customToggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await act(async () => {
      setTextareaValue(container.querySelector('textarea') as HTMLTextAreaElement, 'набранный ответ')
    })
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toBeDefined()

    const cancelBtn = findButton(container, 'Отменить')
    await act(async () => {
      cancelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(mocks.cancel).toHaveBeenCalledWith(SESSION_A, 'qst_1', 'user')
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toBeUndefined()
  })

  it('ошибка отправки черновик не очищает (ответы не теряются)', async () => {
    mocks.answer.mockRejectedValue(new Error('boom'))
    useQuestionStore.getState().setAll(SESSION_A, [makeRecord()])
    const { container } = await renderDock()

    await act(async () => {
      ;(container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).click()
    })
    await act(async () => {
      findButton(container, 'Ответить')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
    expect(useQuestionStore.getState().drafts[draftKey(SESSION_A, 'qst_1')]).toBeDefined()
    expect((container.querySelectorAll('input[type="radio"]')[0] as HTMLInputElement).checked).toBe(true)
  })

  it('сворачивание переживает размонтирование и сбрасывается на новой записи', async () => {
    useQuestionStore.getState().setAll(SESSION_A, [makeRecord()])
    const { root, container } = await renderDock()

    const toggle = container.querySelector('[data-question-collapse]') as HTMLButtonElement
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect((container.querySelector('[data-question-body]') as HTMLElement).hidden).toBe(true)

    await act(async () => {
      root.unmount()
    })
    container.remove()

    const { container: restored } = await renderDock(SESSION_A)
    expect((restored.querySelector('[data-question-body]') as HTMLElement).hidden).toBe(true)

    // Новая запись — дефолты: док развёрнут.
    await act(async () => {
      useQuestionStore.getState().setAll(SESSION_A, [
        makeRecord({ id: 'qst_2', questions: [{ question: 'Третий?', header: 'Третий', options: [{ value: 'c', label: 'C' }] }] }),
      ])
    })
    expect((restored.querySelector('[data-question-body]') as HTMLElement).hidden).toBe(false)
  })
})
