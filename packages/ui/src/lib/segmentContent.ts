// ADR-118 §1: «сегмент шага что-то рисует» — предикат для разделителей шагов.
//
// В блоке хода (`turn-block`) сегменты-сообщения идут подряд, а между ними
// рисуется тонкая линия (`data-step-divider`). Сегмент, у которого нечего
// показать, рендерится как `null` (`ChatMessage` — ранний выход), и линия
// оставалась висеть под карточкой инструмента «в пустоте»: разделять было
// нечего. Правило владельца: линию рисуем только если **с обеих сторон**
// границы есть видимое содержимое.
//
// Правил здесь два, и они отвечают на **разные** вопросы:
//
// - `segmentHasBody` / `segmentIsVisible` — «пузырь вообще что-то рисует»
//   (ранний выход `ChatMessage`): сюда входит и «хром» — ряд статистики
//   (`showStats`) и строка-сводка компакта. Этим пользуется только рендер.
// - `segmentHasContent` — «в сегменте есть **содержимое шага**» (текст,
//   размышления, карточки инструментов, промежуточные тексты, вложения);
//   статистика и строка-сводка содержимым **не** считаются. Этим пользуется
//   разделитель (`hasVisibleBoundary`).
//
// Почему разделитель считает иначе (репорт владельца): `showStats` включается у
// **любого** assistant-сегмента, если в сессии где-то есть usage
// (`MessageList` → `segmentHasStats`). По `segmentIsVisible` пустой хвостовой
// шаг с одним рядом статистики считался видимым — и под карточкой инструмента
// висела линия, ниже которой был только ряд кнопок.
//
// Контент считается по **эффективным** данным рендера —
// `buildSegmentContent` (части DTO + живые части шага `partsBySession`), а не по
// полям `message` из стора: пока шаг живой, контент лежит в live-частях, а
// `message.parts`/`content` ещё пусты. Предикат по одним DTO-полям говорил
// «пусто» (линии нет), после перечитывания истории (`GET /messages`) части
// приходили в DTO — и линии «разом» появлялись (регрессия нестабильности
// разделителей: решение зависело от того, откуда взялся контент).

import {
  buildSegmentContent,
  type LivePartsInput,
  type SegmentContent,
} from '@/lib/messageParts'
import type { MessageData } from '@/stores/chatStore'

/**
 * Входы предиката — те же данные, что у рендера `ChatMessage`.
 *
 * Обязательны только `message`; необязательные флаги повторяют пропсы
 * компонента и его дефолты (`showHeader` по умолчанию `true`, остальные —
 * `false`), а флаги контента (`showStats`, `hasAttachments`) при отсутствии
 * считаются **не** дающими содержимого: они лишь подтверждают видимость
 * сегмента, но не создают её (иначе любая сессия со статистикой давала бы линию
 * на каждой границе, включая пустые шаги).
 */
export interface SegmentVisibilityInput {
  /** Сообщение-сегмент шага. */
  message: MessageData
  /**
   * Живые части шага: сырая карта из стора
   * (`partsBySession[sessionId][message.id]`) либо результат
   * `resolveLiveParts(...)`.
   */
  liveParts?: LivePartsInput
  /**
   * Готовый эффективный контент сегмента (`buildSegmentContent`) — если у
   * вызывающего он уже есть: рендер не собирает его второй раз, а предикат
   * отвечает ровно по тому же объекту, что и рисуется.
   */
  content?: SegmentContent
  /**
   * Вложения сегмента (`hasMediaParts(message.parts)`) — отдельный блок рендера.
   * Не передан — выводится из эффективных частей (`partsViewmedia`): это
   * надмножество проверки рендера, т.е. консервативно «видимо».
   */
  hasAttachments?: boolean
  /** Ряд статистики у сегмента (`segmentHasStats`). */
  showStats?: boolean
  /** Есть ли тумблер сводки скрытых шагов (`ChatMessage.onToggleService`). */
  hasServiceToggle?: boolean
  /** Ключ группы-хода для сводки (`ChatMessage.serviceKey`). */
  serviceKey?: string
  /** Вызовов инструментов в ходе — для строки-сводки. */
  serviceToolCount?: number
  /** Блоков размышлений в ходе — для строки-сводки. */
  serviceReasoningCount?: number
  /** Шапка «агент · модель · время» у сегмента (`ChatMessage.showHeader`). */
  showHeader?: boolean
  /** Шапка несёт точки «идёт» (`ChatMessage.headerProcessing`). */
  headerProcessing?: boolean
  /** Живой плейсхолдер шага (`ChatMessage.showLivePlaceholder`). */
  showLivePlaceholder?: boolean
}

/**
 * Ряд статистики у сегмента — правило `ChatMessage.showStats`.
 *
 * Вынесено, чтобы `MessageList` (проверка границы) и `ChatMessage` (ранний
 * выход) считали флаг одинаково. `sessionHasStats` — есть ли в сессии хоть
 * одно assistant-сообщение со статистикой (`hasMessageStats`): во время хода у
 * стримящегося сегмента usage ещё нет, и берётся разбивка последнего
 * завершённого шага.
 */
export function segmentHasStats(message: MessageData, sessionHasStats: boolean): boolean {
  return (
    message.role === 'assistant' &&
    message.disabled !== true &&
    message.hidden !== true &&
    message.metadata?.tool_chain !== true &&
    sessionHasStats
  )
}

/**
 * У сегмента есть **тело** (то, ради чего рисуется пузырь)?
 *
 * `false` — это ровно тот случай, в котором `ChatMessage` уходит в ранний выход
 * «пустой сегмент»: ни текста, ни размышлений, ни карточек инструментов, ни
 * промежуточных текстов, ни вложений, ни статистики, ни сводки.
 *
 * Не-assistant сообщения (реплика человека, `Notice`, `CommandMessage`) и
 * локальный ответ системной команды (`metadata.command`) рисуются своим
 * компонентом — их видимость из тела не выводится.
 */
export function segmentHasBody(input: SegmentVisibilityInput): boolean {
  const { message } = input
  // Не-assistant — отдельный компонент рендера (пузырь человека, `Notice`):
  // видим, не заглядывая в тело.
  if (message.role !== 'assistant') return true
  // ADR-126 §14: локальный ответ системной (builtin) команды — `CommandMessage`
  // (ветка рендера **выше** раннего выхода).
  if (message.metadata?.command === true) return true

  const content = input.content ?? buildSegmentContent(message, input.liveParts)
  const hasServiceSummary =
    input.hasServiceToggle === true &&
    !!input.serviceKey &&
    (input.serviceToolCount ?? 0) + (input.serviceReasoningCount ?? 0) > 0

  // Тело ответа: текст (части + фоллбек `content`). Проверка — как у рендера:
  // строгая пустота (`!displayContent`), поэтому пробельный текст телом считается
  // (пузырь рисуется, пусть и пустой — как и в `ChatMessage`).
  if (content.partsView.text !== '') return true
  // Рассуждения: поле `reasoning` дробится на блоки, части дают блоки сами.
  if (typeof message.reasoning === 'string' && message.reasoning !== '') return true
  // Карточки вызовов инструментов (`tool_use`, затем `tool_calls` истории).
  if (content.partsView.toolCalls.length > 0) return true
  // Блоки рассуждений (`reasoning`-части либо `reasoning_blocks`).
  if (content.partsView.reasoning.length > 0) return true
  // Промежуточные тексты прошлых шагов (в финальном сообщении шага).
  if (content.intermediateTextBlocks.length > 0) return true
  // Вложения (`MessageAttachments`) — отдельный блок в пузыре.
  if (input.hasAttachments ?? content.partsView.media.length > 0) return true
  // Компакт: строка-сводка скрытых шагов с тумблером.
  if (input.showStats === true) return true
  return hasServiceSummary
}

/**
 * Есть ли у сегмента **содержимое шага** — то, что разделитель обязан отделять?
 *
 * Отличие от `segmentHasBody` — ровно в «хроме»: ряд статистики (`showStats`:
 * usage/токены/длительность) и строка-сводка компакта (`hasServiceSummary`)
 * содержимым шага **не** считаются. Это осознанно (решение владельца):
 *
 * - `showStats` включается у любого assistant-сегмента, если в сессии где-то
 *   есть usage, — по нему видимыми становились **все** пустые шаги, и линия
 *   вставала над рядом кнопок «в пустоте»;
 * - ряд действий (`.message-actions` + pin) видим всегда и привязан к
 *   последнему завершённому шагу — он тоже «хром»: нормально, что над ним
 *   идёт следующий шаг.
 *
 * Содержимое: текст ответа, размышления (`reasoning` строкой и
 * `reasoning`-части), карточки инструментов (`tool_use`/`tool_calls`, включая
 * карточку саб-агента — вызов `task`), промежуточные тексты шагов, вложения.
 *
 * Живая шапка с точками (`segmentHasLiveHeader`) — **отдельная** часть правила
 * границы: пустой шаг, который уже стримится, границу держит (`hasVisibleBoundary`),
 * иначе линия мигала бы в ходе стрима.
 */
export function segmentHasContent(input: SegmentVisibilityInput): boolean {
  const { message } = input
  // Не-assistant — свой компонент рендера (пузырь человека, `Notice`): видим.
  if (message.role !== 'assistant') return true
  // ADR-126 §14: локальный ответ системной (builtin) команды — `CommandMessage`.
  if (message.metadata?.command === true) return true

  const content = input.content ?? buildSegmentContent(message, input.liveParts)

  // Текст ответа (`partsView.text` — склейка частей + фоллбек `content`).
  if (content.partsView.text !== '') return true
  // Рассуждения строкой (история до ADR-118 дробится на блоки).
  if (typeof message.reasoning === 'string' && message.reasoning !== '') return true
  // Карточки вызовов инструментов (`tool_use`, затем `tool_calls` истории).
  if (content.partsView.toolCalls.length > 0) return true
  // Блоки рассуждений (`reasoning`-части либо `reasoning_blocks`).
  if (content.partsView.reasoning.length > 0) return true
  // Промежуточные тексты прошлых шагов (в финальном сообщении шага).
  if (content.intermediateTextBlocks.length > 0) return true
  // Вложения (`MessageAttachments`) — отдельный блок в пузыре.
  if (input.hasAttachments ?? content.partsView.media.length > 0) return true
  return false
}

/**
 * Пустой сегмент рисуется **только шапкой с точками**?
 *
 * Условие ветки раннего выхода `ChatMessage`: пустой живой сегмент (новый шаг до
 * первого токена) — это шапка последнего блока активного хода
 * (`headerProcessing`, точки «идёт») либо живой плейсхолдер шага
 * (`showLivePlaceholder`); шапку несёт первый сегмент блока (`showHeader`).
 */
export function segmentHasLiveHeader(input: SegmentVisibilityInput): boolean {
  if (input.message.role !== 'assistant') return false
  if (input.showHeader === false) return false
  return input.showLivePlaceholder === true || input.headerProcessing === true
}

/**
 * Сегмент вообще что-то рисует (тело **или** шапка с точками)?
 *
 * `true` — сегмент занимает место в ленте; `false` — рендерится как `null`, и
 * разделитель на его границе висел бы в пустоте.
 */
export function segmentIsVisible(input: SegmentVisibilityInput): boolean {
  return segmentHasBody(input) || segmentHasLiveHeader(input)
}

/**
 * Сторона границы «что-то отделяет»: содержимое шага **или** живая шапка.
 *
 * `segmentHasBody` сюда осознанно не входит: он считает телом `showStats` и
 * строку-сводку компакта, из-за чего линия вставала над рядом кнопок (репорт
 * владельца). Живая шапка остаётся — иначе линия мигала бы во время стрима:
 * шаг уже идёт, а контента ещё нет.
 */
function segmentHoldsBoundary(input: SegmentVisibilityInput): boolean {
  return segmentHasContent(input) || segmentHasLiveHeader(input)
}

/**
 * Нужна ли линия-разделитель на границе двух сегментов хода?
 *
 * Только когда **оба** соседа несут содержимое шага (или живую шапку). «Хром»
 * (ряд действий, статистика/usage, строка-сводка компакта) содержимым не
 * считается: линия над рядом кнопок рисовала пустой хвостовой шаг. Разделитель —
 * шов `data-step-divider` (CSS-правило в `styles/index.css`), поэтому решение
 * принимается здесь, а разметка остаётся прежней.
 */
export function hasVisibleBoundary(
  previous: SegmentVisibilityInput | undefined,
  current: SegmentVisibilityInput | undefined,
): boolean {
  if (!previous || !current) return false
  return segmentHoldsBoundary(previous) && segmentHoldsBoundary(current)
}
