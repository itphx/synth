/**
 * «Сегмент шага что-то рисует» — предикат для разделителей шагов (ADR-118 §1).
 *
 * Линия между шагами нужна только если видимое содержимое есть **с обеих**
 * сторон границы: пустой сегмент рендерится как `null`, и разделитель висел бы
 * в пустоте.
 *
 * Предикат отвечает на **тот же** вопрос, что ранний выход `ChatMessage`
 * («пустой сегмент»), и считает контент по **эффективным** данным рендера:
 * части DTO + живые части шага (`partsBySession`). Это и есть регрессионный
 * корень: пока шаг живой, контент лежит только в живых частях, а поля
 * сообщения из стора (`content`/`parts`) ещё пусты — предикат по ним говорил
 * «пусто» (линии нет), после перечитывания истории части приходили в DTO и
 * линии «разом» появлялись.
 */
import { describe, it, expect } from 'vitest'
import type { Part } from '@itphx/synth-shared/types'
import {
  hasVisibleBoundary,
  segmentHasContent,
  segmentHasStats,
  segmentIsVisible,
  type SegmentVisibilityInput,
} from './segmentContent'
import type { LivePart, MessageData } from '@/stores/chatStore'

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

/** Живая часть шага (`partsBySession[sid][msgId]` — карта по id части). */
function liveText(text: string): LivePart {
  return { id: `msg:text:${text.length}`, type: 'text', text }
}

function liveToolUse(name: string): LivePart {
  return {
    id: `call-${name}`,
    type: 'tool_use',
    text: '',
    data: { name, args: {}, status: 'done' },
  }
}

/** Входы предиката для одного сообщения. */
function input(overrides: Partial<SegmentVisibilityInput> = {}): SegmentVisibilityInput {
  return { message: msg(), ...overrides }
}

describe('segmentHasBody / segmentIsVisible: пустые сегменты', () => {
  it('assistant без текста, вызовов, размышлений и частей — пустой', () => {
    expect(segmentIsVisible(input())).toBe(false)
  })

  it('пробельный текст — тело есть: рендер проверяет строгую пустоту (`!displayContent`)', () => {
    // Замечание: раньше здесь ожидалось `false` (предикат триммил текст). Рендер
    // в ранний выход не уходит и рисует пузырь с пробельным markdown — предикат
    // обязан отвечать так же, иначе линия снова расходится с рендером.
    expect(segmentIsVisible(input({ message: msg({ content: '   \n\n  ' }) }))).toBe(true)
  })

  it('части только с пустым текстом — тоже тело (склейка частей даёт непустую строку)', () => {
    expect(
      segmentIsVisible(input({ message: msg({ parts: [textPart(''), textPart('  ')] }) })),
    ).toBe(true)
  })

  it('часть reasoning без текста — блок в рендере есть (сам `ReasoningBlock` пуст)', () => {
    // `buildPartsView` кладёт блок рассуждений и с пустым текстом, поэтому
    // ранний выход рендера не срабатывает (пузырь без текста) — линия тоже.
    expect(
      segmentIsVisible(
        input({ message: msg({ parts: [{ id: 'msg:reasoning:0', type: 'reasoning', data: '' }] }) }),
      ),
    ).toBe(true)
  })

  it('сирота tool_result без своего вызова — пустой (результат клеится к карточке)', () => {
    expect(
      segmentIsVisible(
        input({
          message: msg({
            parts: [
              { id: 'call-1', type: 'tool_result', data: { tool_use_id: 'call-1', content: 'ok' } },
            ],
          }),
        }),
      ),
    ).toBe(false)
  })

  it('пустой список tool_calls — пустой', () => {
    expect(segmentIsVisible(input({ message: msg({ tool_calls: [] }) }))).toBe(false)
  })
})

describe('segmentIsVisible: содержательные сегменты', () => {
  it('текст ответа', () => {
    expect(segmentIsVisible(input({ message: msg({ content: 'Шаг второй' }) }))).toBe(true)
  })

  it('только вызов инструмента (tool_calls) — видим: карточка инструмента', () => {
    expect(
      segmentIsVisible(input({ message: msg({ tool_calls: [{ name: 'read_file', id: 'call-1', args: {} }] }) })),
    ).toBe(true)
  })

  it('только вызов инструмента частью `tool_use` — видим', () => {
    expect(
      segmentIsVisible(
        input({
          message: msg({
            parts: [
              {
                id: 'call-1',
                type: 'tool_use',
                data: { name: 'read_file', args: {}, status: 'done' },
              },
            ],
          }),
        }),
      ),
    ).toBe(true)
  })

  it('только размышления (`reasoning` строкой)', () => {
    expect(segmentIsVisible(input({ message: msg({ reasoning: 'думаю' }) }))).toBe(true)
  })

  it('только размышления (`reasoning_blocks` с текстом)', () => {
    expect(
      segmentIsVisible(input({ message: msg({ reasoning_blocks: [{ text: 'думаю', iteration: 0 }] }) })),
    ).toBe(true)
  })

  it('промежуточный текст шага (`intermediate_text_blocks`)', () => {
    expect(
      segmentIsVisible(
        input({ message: msg({ intermediate_text_blocks: [{ text: 'промежуточно', iteration: 0 }] }) }),
      ),
    ).toBe(true)
  })

  it('только вложение (медиа-часть)', () => {
    expect(
      segmentIsVisible(
        input({
          message: msg({
            parts: [
              {
                id: 'img-1',
                type: 'image',
                data: { blobPath: 'attachments/x', sha256: 'x', mime: 'image/png', size: 1 },
              },
            ],
          }),
        }),
      ),
    ).toBe(true)
  })

  it('вложение видно по флагу рендера (медиа-часть без валидных данных)', () => {
    // Рендер считает вложения через `hasMediaParts(message.parts)` — предикат
    // принимает тот же флаг, а не повторяет правило своими глазами.
    expect(segmentIsVisible(input({ hasAttachments: true }))).toBe(true)
  })

  it('ряд статистики у сегмента — видим (ранний выход рендера не срабатывает)', () => {
    expect(segmentIsVisible(input({ showStats: true }))).toBe(true)
  })

  it('сводка скрытых шагов компакта — видим (иначе пропала бы строка с тумблером)', () => {
    expect(
      segmentIsVisible(
        input({ hasServiceToggle: true, serviceKey: 'turn-1', serviceToolCount: 2 }),
      ),
    ).toBe(true)
    // Без тумблера/ключа/счётчиков сводки нет.
    expect(segmentIsVisible(input({ serviceKey: 'turn-1', serviceToolCount: 2 }))).toBe(false)
  })

  it('ошибка (`role: error`) рисует плашку даже без содержимого', () => {
    // Замечание: раньше здесь было `status: 'error'` — но ассистентский
    // сегмент с таким статусом рендер не рисует (красный `Notice` — это
    // `role: error`), предикат теперь повторяет рендер, а не перестраховывается.
    expect(segmentIsVisible(input({ message: msg({ role: 'error' }) }))).toBe(true)
  })

  it('живой (streaming) шаг до первого токена виден шапкой с точками', () => {
    expect(segmentIsVisible(input({ message: msg({ status: 'streaming' }), headerProcessing: true }))).toBe(true)
    expect(
      segmentIsVisible(input({ message: msg({ status: 'streaming' }), showLivePlaceholder: true })),
    ).toBe(true)
  })

  it('пустой шаг без шапки (не первый сегмент блока) — невидим, как и в рендере', () => {
    // Точки «идёт» несёт шапка **первого** сегмента блока: не-шапочный пустой
    // сегмент рендерится как `null`, значит и линии на его границе быть не должно.
    expect(
      segmentIsVisible(
        input({ message: msg({ status: 'streaming' }), headerProcessing: true, showHeader: false }),
      ),
    ).toBe(false)
  })

  it('не-assistant сообщения видимы своим компонентом (реплика человека)', () => {
    expect(segmentIsVisible(input({ message: msg({ role: 'user', content: 'вопрос' }) }))).toBe(true)
  })
})

describe('segmentIsVisible: эффективный контент (живые части шага)', () => {
  it('DTO-части пусты, но живая часть tool_use — сегмент видим', () => {
    expect(
      segmentIsVisible(input({ message: msg({ parts: [] }), liveParts: { 'call-read': liveToolUse('read') } })),
    ).toBe(true)
  })

  it('DTO-части пусты, но живая текстовая часть — сегмент видим', () => {
    expect(
      segmentIsVisible(input({ message: msg({ parts: [] }), liveParts: { 'msg:text:4': liveText('шаг') } })),
    ).toBe(true)
  })

  it('тот же сегмент без живых частей и без DTO-контента — невидим', () => {
    // Ровно регрессия владельца: до перечитывания истории контент живёт только
    // в `partsBySession`, и предикат по одним полям сообщения давал «пусто».
    expect(segmentIsVisible(input({ message: msg({ parts: [] }) }))).toBe(false)
  })
})

describe('segmentHasStats: ряд статистики (правило ChatMessage.showStats)', () => {
  it('assistant с данными сессии — видим', () => {
    expect(segmentHasStats(msg(), true)).toBe(true)
  })

  it('без статистики в сессии — флага нет', () => {
    expect(segmentHasStats(msg(), false)).toBe(false)
  })

  it('выключенный/скрытый/служебный сегмент флага не получает', () => {
    expect(segmentHasStats(msg({ disabled: true }), true)).toBe(false)
    expect(segmentHasStats(msg({ hidden: true }), true)).toBe(false)
    expect(segmentHasStats(msg({ metadata: { tool_chain: true } }), true)).toBe(false)
  })

  it('не-assistant (реплика человека) флага не получает', () => {
    expect(segmentHasStats(msg({ role: 'user' }), true)).toBe(false)
  })
})

describe('hasVisibleBoundary: линия только между двумя видимыми сегментами', () => {
  const visible = input({ message: msg({ content: 'Шаг' }) })
  const empty = input()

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

  it('видимость не зависит от источника контента (live-части или DTO) — регрессия', () => {
    // Один и тот же шаг: контент пришёл только живыми частями и он же — в DTO.
    const liveOnly = input({ message: msg({ parts: [] }), liveParts: { 'call-read': liveToolUse('read') } })
    const fromDto = input({
      message: msg({
        parts: [{ id: 'call-read', type: 'tool_use', data: { name: 'read', args: {}, status: 'done' } }],
      }),
    })
    expect(hasVisibleBoundary(visible, liveOnly)).toBe(hasVisibleBoundary(visible, fromDto))
    expect(hasVisibleBoundary(visible, liveOnly)).toBe(true)
  })
})

/**
 * Репорт владельца: линия стояла над рядом кнопок.
 *
 * `showStats` включается у любого assistant-сегмента, если в сессии где-то есть
 * usage, поэтому по `segmentIsVisible` «видимыми» становились все пустые шаги:
 * под карточкой инструмента появлялась линия, а ниже — только ряд действий.
 * Для разделителя «хром» (статистика, строка-сводка компакта) содержимым не
 * считается.
 */
describe('segmentHasContent: только содержимое шага (без «хрома»)', () => {
  it('пустой шаг с одним usage (`showStats`) — содержимого нет', () => {
    const withStats = input({ showStats: true })
    // Рендер по-прежнему считает сегмент видимым (ранний выход не срабатывает)…
    expect(segmentIsVisible(withStats)).toBe(true)
    // …но содержимого шага нет: статистика — «хром», а не шаг.
    expect(segmentHasContent(withStats)).toBe(false)
  })

  it('пустой шаг со строкой-сводкой компакта — содержимого нет', () => {
    const summary = input({ hasServiceToggle: true, serviceKey: 'turn-1', serviceToolCount: 2 })
    expect(segmentIsVisible(summary)).toBe(true)
    expect(segmentHasContent(summary)).toBe(false)
  })

  it('текст, карточка инструмента, размышления — содержимое есть', () => {
    expect(segmentHasContent(input({ message: msg({ content: 'Шаг второй' }) }))).toBe(true)
    expect(
      segmentHasContent(
        input({ message: msg({ tool_calls: [{ name: 'read_file', id: 'call-1', args: {} }] }) }),
      ),
    ).toBe(true)
    expect(
      segmentHasContent(
        input({ message: msg({ parts: [{ id: 'msg:reasoning:0', type: 'reasoning', data: 'думаю' }] }) }),
      ),
    ).toBe(true)
    expect(segmentHasContent(input({ message: msg({ reasoning: 'думаю' }) }))).toBe(true)
  })

  it('живой пустой шаг (шапка с точками / плейсхолдер) границу держит — не мигает', () => {
    const live = input({ message: msg({ status: 'streaming' }), showLivePlaceholder: true })
    const liveHeader = input({ message: msg({ status: 'streaming' }), headerProcessing: true })
    // Содержимого нет…
    expect(segmentHasContent(live)).toBe(false)
    expect(segmentHasContent(liveHeader)).toBe(false)
    // …но граница с его участием живёт (иначе линия мигала бы в стриме).
    const withText = input({ message: msg({ content: 'Шаг первый' }) })
    expect(hasVisibleBoundary(withText, live)).toBe(true)
    expect(hasVisibleBoundary(withText, liveHeader)).toBe(true)
  })

  it('пустой шаг с usage не создаёт границу (регрессия: линия над рядом кнопок)', () => {
    const card = input({ message: msg({ content: 'Шаг первый' }) })
    const emptyWithStats = input({ showStats: true })
    expect(hasVisibleBoundary(card, emptyWithStats)).toBe(false)
    const summary = input({ hasServiceToggle: true, serviceKey: 'turn-1', serviceToolCount: 1 })
    expect(hasVisibleBoundary(card, summary)).toBe(false)
    // Два настоящих сегмента — линия есть (контроль, что предикат не «всё запретил»).
    expect(hasVisibleBoundary(card, card)).toBe(true)
  })
})
