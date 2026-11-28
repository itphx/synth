/**
 * «Сегмент шага что-то рисует» — предикат для разделителей шагов (ADR-118 §1).
 *
 * Линия между шагами нужна только если видимое содержимое есть **с обеих**
 * сторон границы: пустой сегмент рендерится как `null`, и разделитель висел бы
 * в пустоте. Определение консервативное: пустым считается только заведомо
 * невидимый сегмент — лишняя линия безобиднее пропавшей.
 */
import { describe, it, expect } from 'vitest'
import type { Part } from '@itphx/synth-shared/types'
import { hasVisibleBoundary, hasVisibleSegmentContent } from './segmentContent'
import type { MessageData } from '@/stores/chatStore'

function msg(overrides: Partial<MessageData> = {}): MessageData {
  return {
    index: 0,
    role: 'assistant',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-09-19T00:00:00Z',
    ...overrides,
  }
}

function textPart(text: string): Part {
  return { id: `msg:text:${text.length}`, type: 'text', data: text }
}

describe('hasVisibleSegmentContent: пустые сегменты', () => {
  it('assistant без текста, вызовов, размышлений и частей — пустой', () => {
    expect(hasVisibleSegmentContent(msg())).toBe(false)
  })

  it('пробельный текст — тоже пустой (markdown ничего не рисует)', () => {
    expect(hasVisibleSegmentContent(msg({ content: '   \n\n  ' }))).toBe(false)
  })

  it('части только с пустым текстом — пустой', () => {
    expect(hasVisibleSegmentContent(msg({ parts: [textPart(''), textPart('  ')] }))).toBe(false)
  })

  it('часть reasoning без текста — пустой (ReasoningBlock рисуется только с текстом)', () => {
    expect(
      hasVisibleSegmentContent(
        msg({ parts: [{ id: 'msg:reasoning:0', type: 'reasoning', data: '' }] }),
      ),
    ).toBe(false)
  })

  it('сирота tool_result без своего вызова — пустой (результат клеится к карточке)', () => {
    expect(
      hasVisibleSegmentContent(
        msg({
          parts: [{ id: 'call-1', type: 'tool_result', data: { tool_use_id: 'call-1', content: 'ok' } }],
        }),
      ),
    ).toBe(false)
  })

  it('пустой список tool_calls — пустой', () => {
    expect(hasVisibleSegmentContent(msg({ tool_calls: [] }))).toBe(false)
  })
})

describe('hasVisibleSegmentContent: содержательные сегменты', () => {
  it('текст ответа', () => {
    expect(hasVisibleSegmentContent(msg({ content: 'Шаг второй' }))).toBe(true)
  })

  it('только вызов инструмента (tool_calls) — видим: карточка инструмента', () => {
    expect(
      hasVisibleSegmentContent(
        msg({ tool_calls: [{ name: 'read_file', id: 'call-1', args: {} }] }),
      ),
    ).toBe(true)
  })

  it('только вызов инструмента частью `tool_use` — видим', () => {
    expect(
      hasVisibleSegmentContent(
        msg({
          parts: [
            {
              id: 'call-1',
              type: 'tool_use',
              data: { name: 'read_file', args: {}, status: 'done' },
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  it('только размышления (`reasoning` строкой)', () => {
    expect(hasVisibleSegmentContent(msg({ reasoning: 'думаю' }))).toBe(true)
  })

  it('только размышления (`reasoning_blocks` с текстом)', () => {
    expect(
      hasVisibleSegmentContent(msg({ reasoning_blocks: [{ text: 'думаю', iteration: 0 }] })),
    ).toBe(true)
  })

  it('промежуточный текст шага (`intermediate_text_blocks`)', () => {
    expect(
      hasVisibleSegmentContent(msg({ intermediate_text_blocks: [{ text: 'промежуточно', iteration: 0 }] })),
    ).toBe(true)
  })

  it('только вложение (медиа-часть)', () => {
    expect(
      hasVisibleSegmentContent(
        msg({
          parts: [
            {
              id: 'img-1',
              type: 'image',
              data: { blobPath: 'attachments/x', sha256: 'x', mime: 'image/png', size: 1 },
            },
          ],
        }),
      ),
    ).toBe(true)
  })

  it('ошибка рисует плашку даже без содержимого', () => {
    expect(hasVisibleSegmentContent(msg({ status: 'error' }))).toBe(true)
  })

  it('живой (streaming) шаг до первого токена — видим: шапка с точками', () => {
    expect(hasVisibleSegmentContent(msg({ status: 'streaming' }))).toBe(true)
  })

  it('не-assistant сообщения видимы своим компонентом (реплика человека)', () => {
    expect(hasVisibleSegmentContent(msg({ role: 'user', content: 'вопрос' }))).toBe(true)
  })
})

describe('hasVisibleBoundary: линия только между двумя видимыми сегментами', () => {
  const visible = msg({ content: 'Шаг' })
  const empty = msg()

  it('оба видимы — линия нужна', () => {
    expect(hasVisibleBoundary(visible, visible)).toBe(true)
  })

  it('следующий сегмент пуст — линии нет (под карточкой инструмента ничего нет)', () => {
    expect(hasVisibleBoundary(visible, empty)).toBe(false)
  })

  it('предыдущий сегмент пуст — линии нет', () => {
    expect(hasVisibleBoundary(empty, visible)).toBe(false)
  })

  it('соседа нет (край хода) — линии нет', () => {
    expect(hasVisibleBoundary(undefined, visible)).toBe(false)
    expect(hasVisibleBoundary(visible, undefined)).toBe(false)
  })
})
