import { useMemo } from 'react'
import { isServiceUserMessage } from '@itphx/synth-shared/types'
import { userColor } from '@/lib/utils'
import type { ActiveTurn, MessageData } from '@/stores/chatStore'
import { isHumanReply, type MessageGroup } from '../messageGroups'
import { isExcludedFromContext } from '../messageVisibility'

/** Статус якоря ответа (для цвета полоски и подписи в панели). */
export type ChatAnchorStatus = 'error' | 'limit' | 'stopped' | 'streaming' | null

/** Вид якоря: реплика человека (промпт) или блок ответа агента. */
export type ChatAnchorKind = 'prompt' | 'answer'

export interface ChatAnchor {
  /** Стабильный ключ (group.key). */
  id: string
  /** Ключ группы для `MessageListHandle.scrollToAnchor`. */
  groupKey: string
  /** Вид якоря: от него зависит цель подсветки и прокрутки (`MessageList`). */
  kind: ChatAnchorKind
  /**
   * id сообщения-цели: у промпта — сама реплика, у ответа — **последний шаг**
   * блока (к нему прокручиваем и его подсвечиваем).
   */
  messageId: string
  /** Вес полоски — сумма длин `content` сообщений блока (мин. 1). */
  weight: number
  /** Первая непустая строка, схлопнутые пробелы, ≤160 симв. */
  preview: string
  /** Текст сообщения для тултипа окна (схлопнутые пробелы, ≤`ANCHOR_TEXT_MAX`). */
  text: string
  /** Для промпта: `author` сообщения (как есть). */
  author?: string
  /** Для промпта: `userColor(author || 'local')`. */
  color?: string
  /** Для ответа: статус последнего assistant-сообщения группы. */
  status?: ChatAnchorStatus
  /** Отключено (исключено из контекста модели) — в окне показываем зачёркнутым. */
  disabled?: boolean
  agentRole?: string
  model?: string
  createdAt?: string
}

export interface ChatAnchorsResult {
  prompts: ChatAnchor[]
  answers: ChatAnchor[]
  /** Хотя бы один рейл обрезан капом. */
  truncated: boolean
  promptsTruncated: boolean
  answersTruncated: boolean
}

/** Кап якорей на рейл: длинная лента не должна раздувать панель и DOM. */
export const MAX_CHAT_ANCHORS = 300
const PREVIEW_MAX = 160
/** Потолок текста тултипа (символы): очень длинные сообщения не раздувают окно. */
export const ANCHOR_TEXT_MAX = 1200

function contentWeight(messages: MessageData[]): number {
  let total = 0
  for (const msg of messages) {
    if (typeof msg.content === 'string') total += msg.content.length
  }
  return Math.max(1, total)
}

function collapseForTooltip(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= ANCHOR_TEXT_MAX) return collapsed
  return `${collapsed.slice(0, ANCHOR_TEXT_MAX).trimEnd()}…`
}

/**
 * Текст якоря для тултипа окна: `preferred` (если у него есть текст), иначе —
 * последнее непустое сообщение группы.
 */
function anchorText(messages: MessageData[], preferred?: MessageData): string {
  if (preferred && typeof preferred.content === 'string' && preferred.content.trim()) {
    return collapseForTooltip(preferred.content)
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (typeof msg.content === 'string' && msg.content.trim()) return collapseForTooltip(msg.content)
  }
  return ''
}

function firstLinePreview(messages: MessageData[]): string {
  for (const msg of messages) {
    const content = typeof msg.content === 'string' ? msg.content : ''
    for (const line of content.split(/\r?\n/)) {
      const collapsed = line.replace(/\s+/g, ' ').trim()
      if (collapsed) return collapsed.slice(0, PREVIEW_MAX)
    }
  }
  return ''
}

function answerStatus(msg: MessageData): ChatAnchorStatus {
  const meta = msg.metadata
  const i18nKey = (meta?.i18n as { key?: string } | undefined)?.key
  // Лимит проверяется раньше ошибки: fallback-ответ `session.output_limit`
  // сохраняется с `status: 'error'`, но ошибкой не является (см.
  // `NON_ERROR_FALLBACK_KEYS` в `messageVisibility.ts`) — на рейле он янтарный.
  if (meta?.status === 'limit' || i18nKey === 'session.output_limit') return 'limit'
  if (msg.status === 'error') return 'error'
  if (msg.status === 'cancelled') return 'stopped'
  if (msg.status === 'streaming') return 'streaming'
  return null
}

function capAnchors(anchors: ChatAnchor[]): { anchors: ChatAnchor[]; truncated: boolean } {
  if (anchors.length <= MAX_CHAT_ANCHORS) return { anchors, truncated: false }
  return { anchors: anchors.slice(-MAX_CHAT_ANCHORS), truncated: true }
}

/**
 * Модель якорей минимапа: промпты (реплики людей) и ответы агента.
 *
 * Считается по группам ленты без замеров DOM — переживает виртуализацию и
 * пагинацию. Вес полоски — сумма длин текста блока (символы), превью — первая
 * непустая строка. Кап — последние 300 якорей на рейл.
 */
export function useChatAnchors(
  groups: MessageGroup[],
  turn?: ActiveTurn | null,
): ChatAnchorsResult {
  return useMemo(() => {
    const prompts: ChatAnchor[] = []
    const answers: ChatAnchor[] = []

    for (const group of groups) {
      const first = group.messages[0]
      if (!first) continue

      // Реплика человека: `isHumanReply` (локальные исключения UI) + общий
      // классификатор служебных user-сообщений ядра (`isServiceUserMessage`:
      // `execution_stopped`, `question_answer_notice`, `resume_notice`, …) —
      // иначе служебная запись вроде `<execution_stopped …>` становилась бы
      // якорем-промптом.
      if (first.role === 'user' && isHumanReply(first) && !isServiceUserMessage(first)) {
        const author =
          typeof first.author === 'string' && first.author.length > 0 ? first.author : undefined
        prompts.push({
          id: group.key,
          groupKey: group.key,
          kind: 'prompt',
          messageId: first.id ?? '',
          weight: contentWeight(group.messages),
          preview: firstLinePreview(group.messages),
          text: anchorText(group.messages, first),
          ...(first.disabled === true ? { disabled: true } : {}),
          author,
          color: userColor(author || 'local'),
          createdAt: first.created_at,
        })
      }

      const assistantMessages = group.messages.filter(
        (msg) => msg.role === 'assistant' && msg.metadata?.command !== true,
      )
      if (assistantMessages.length > 0) {
        const lastAssistant = assistantMessages[assistantMessages.length - 1]!
        const activeTurn = turn && group.turnIds.includes(turn.turnId) ? turn : null
        answers.push({
          id: group.key,
          groupKey: group.key,
          kind: 'answer',
          // Цель ответа — последний шаг блока (скролл на его начало и подсветка).
          messageId: lastAssistant.id ?? first.id ?? '',
          weight: contentWeight(group.messages),
          preview: firstLinePreview(group.messages),
          text: anchorText(group.messages, lastAssistant),
          status: answerStatus(lastAssistant),
          ...(isExcludedFromContext(lastAssistant) ? { disabled: true } : {}),
          agentRole: lastAssistant.agent_role ?? activeTurn?.agentRole ?? undefined,
          model: lastAssistant.model ?? activeTurn?.model ?? undefined,
          createdAt: first.created_at,
        })
      }
    }

    const cappedPrompts = capAnchors(prompts)
    const cappedAnswers = capAnchors(answers)
    return {
      prompts: cappedPrompts.anchors,
      answers: cappedAnswers.anchors,
      truncated: cappedPrompts.truncated || cappedAnswers.truncated,
      promptsTruncated: cappedPrompts.truncated,
      answersTruncated: cappedAnswers.truncated,
    }
  }, [groups, turn])
}
