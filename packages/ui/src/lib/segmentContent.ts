// ADR-118 §1: «сегмент шага что-то рисует» — предикат для разделителей шагов.
//
// В блоке хода (`turn-block`) сегменты-сообщения идут подряд, а между ними
// рисуется тонкая линия (`data-step-divider`). Сегмент, у которого нечего
// показать, рендерится как `null` (`ChatMessage` — ранний выход), и линия
// оставалась висеть под карточкой инструмента «в пустоте»: разделять было
// нечего. Правило владельца: линию рисуем только если **с обеих сторон**
// границы есть видимое содержимое.
//
// Определение намеренно консервативное: «пустой» — только заведомо невидимый
// сегмент. Лишний разделитель безобиден, пропавший — ломает ритм хода.

import type { Part } from '@itphx/synth-shared/types'
import { partText } from '@/lib/messageParts'
import type { MessageData, ReasoningBlockData } from '@/stores/chatStore'

/**
 * Есть ли у блока рассуждений текст.
 *
 * `ReasoningBlock` рисуется только при непустом тексте (`if (!reasoning)
 * return null`), поэтому пустая часть/блок размышлений — **невидимое**
 * содержимое. Пробельный текст считается видимым: карточка с тумблером
 * «Показать размышления» рисуется и тогда.
 */
function hasReasoningText(blocks: ReasoningBlockData[] | null | undefined): boolean {
  if (!blocks || blocks.length === 0) return false
  return blocks.some((block) => typeof block?.text === 'string' && block.text !== '')
}

/**
 * Часть сообщения даёт видимое содержимое?
 *
 * Правила повторяют рендер `ChatMessage` (`buildPartsView` + `partsContent`):
 * - `text` — только с непустым (после `trim`) текстом;
 * - `reasoning` — только с непустым текстом (`ReasoningBlock`);
 * - `tool_use` — карточка инструмента видна всегда (в т.ч. с именем `unknown`);
 * - `tool_result` — **не** виден сам по себе: результат приклеивается к карточке
 *   своего вызова (`buildPartsView`), без вызова рисовать нечего;
 * - медиа — вложение (`MessageAttachments`), видно;
 * - `session_reference` и неизвестные типы — консервативно видимы (лучше лишняя
 *   линия, чем пропавшая).
 */
function partHasVisibleContent(part: Part): boolean {
  // Результат без своего вызова ничего не рисует: `buildPartsView` приклеивает
  // его к карточке вызова по `tool_use_id`/`callId`.
  if (part.type === 'tool_result') return false
  if (part.type === 'text') return partText(part.data).trim() !== ''
  if (part.type === 'reasoning') return partText(part.data) !== ''
  // `tool_use` (карточка инструмента), медиа (`image`/`audio`/`video`/`file` —
  // вложение), `session_reference` и неизвестные типы — консервативно видимы.
  return true
}

/**
 * Сегмент шага что-то рисует?
 *
 * `false` — только заведомо невидимый сегмент: пустой assistant-шаг без текста,
 * без вызовов инструментов, без размышлений и без частей с отображаемым
 * содержимым. Всё остальное — видимое:
 *
 * - не-assistant сообщения (реплика человека, служебный `Notice`, карточка
 *   команды) рисуются своим компонентом — их видимость из тела ответа не
 *   выводится;
 * - `status: 'error'` — красный `Notice`, виден даже без текста;
 * - `status: 'streaming'` — живой шаг до первого токена рисует шапку с точками
 *   (`showLivePlaceholder`), это видимое содержимое;
 * - `tool_calls` (карточки вызовов), `reasoning`/`reasoning_blocks` и
 *   промежуточные тексты шага (`intermediate_text_blocks`) — тоже содержимое.
 */
export function hasVisibleSegmentContent(message: MessageData): boolean {
  // Не-assistant — отдельный компонент рендера (пузырь человека, `Notice`,
  // `CommandMessage`): считаем видимым, не заглядывая в тело.
  if (message.role !== 'assistant') return true

  // Терминальная ошибка: тело может быть пустым — плашка ошибки всё равно видна.
  if (message.status === 'error') return true

  // Живой шаг: до первого токена остаётся шапка с индикатором «идёт».
  if (message.status === 'streaming') return true

  // Тело ответа: текст (источник истины — `parts`, фоллбек — `content`).
  if (typeof message.content === 'string' && message.content.trim() !== '') return true

  // Рассуждения: строка `reasoning` дробится на блоки, каждый с непустым текстом.
  if (typeof message.reasoning === 'string' && message.reasoning !== '') return true
  if (hasReasoningText(message.reasoning_blocks)) return true

  // Промежуточные тексты прошлых шагов (в финальном сообщении шага).
  if ((message.intermediate_text_blocks?.length ?? 0) > 0) return true
  const metaIntermediate = message.metadata?.intermediate_text_blocks
  if (Array.isArray(metaIntermediate) && metaIntermediate.length > 0) return true

  // Карточки инструментов (`tool_calls` из истории до ADR-118).
  if ((message.tool_calls?.length ?? 0) > 0) return true

  // Части сообщения (ADR-118 §1) — текст, размышления, вызовы, вложения.
  for (const part of message.parts ?? []) {
    if (part && partHasVisibleContent(part)) return true
  }

  return false
}

/**
 * Нужна ли линия-разделитель на границе двух сегментов хода?
 *
 * Только когда **оба** соседа рисуют видимое содержимое. Разделитель — шов
 * `data-step-divider` (CSS-правило в `styles/index.css`), поэтому решение
 * принимается здесь, а разметка остаётся прежней.
 */
export function hasVisibleBoundary(
  previous: MessageData | undefined,
  current: MessageData | undefined,
): boolean {
  if (!previous || !current) return false
  return hasVisibleSegmentContent(previous) && hasVisibleSegmentContent(current)
}
