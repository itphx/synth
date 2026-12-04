import { cn } from '@/lib/utils'
import { Fragment, memo, useId, type ReactNode } from 'react'
import { MarkdownContent } from './MarkdownContent'
import { SecretMarkdown, SecretUserMarkdown } from './SecretPlaceholder'
import { MessageHeader } from './MessageHeader'
import { MessageActions } from './MessageActions'
import { MessageStats, hasMessageStats } from './MessageStats'
import { ReasoningBlock } from './ReasoningBlock'
import { ToolCallPart } from './ToolCallPart'
import { SubagentPart, type SubagentPartData } from './SubagentPart'
import { RetryStatus } from './RetryStatus'
import { CommandMessage } from './CommandMessage'
import { Notice, type NoticeVariant } from './Notice'
import { sessionMovedEffectLines, sessionMovedEffects } from './session-moved-notice'
import { MessageAttachments, hasMediaParts, mediaPartsOf } from './attachments/MessageAttachments'
import { attachmentContentUrl, attachmentThumbnailUrl } from '@/lib/api/attachments'
import {
  backgroundNoticeName,
  backgroundNoticeRelayedFrom,
  backgroundTerminalLines,
  backgroundToolCall,
  resolveBackgroundKind,
  resolveBackgroundState,
} from './background-notice'
import { useUIStore } from '@/stores/useUIStore'
import { useChatStore } from '@/stores/chatStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useI18n, useResolveI18n } from '@/lib/i18n'
import type { MessageData, LiveToolCall, ReasoningBlockData, IntermediateTextBlockData, StreamRetry } from '@/stores/chatStore'
import { buildSegmentContent } from '@/lib/messageParts'
import { segmentHasBody, segmentIsVisible, segmentHasStats } from '@/lib/segmentContent'
import { buildUsageSegments } from '@/lib/statsSegments'
import { isExcludedFromContext } from './messageVisibility'
import { normalizeStopReason, stopReasonInfo, type StopSeverity } from '@/lib/stopReason'
import { isSupersededStopRecord } from '@/lib/stopRecord'
import { moveSessionToBackground } from '@/lib/backgroundDetach'
import { StatsPopoverButton } from './StatsPopoverButton'
import { synthApi } from '@/lib/api/synthApi'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { applyHistoryPage } from '@/stores/transportStore'
import { useCallback, useMemo, useState } from 'react'
import { Icon, type IconName } from '@/components/icon/Icon'
import { SERVICE_USER_MESSAGE_TYPES, readableTaskResult } from '@itphx/synth-shared/types'

/**
 * ADR-150: тело конверта остановки — сырой текст провайдера.
 *
 * Конверт, который видит модель:
 * `<execution_stopped reason="…" error_type="…" …>\n<текст>\n</execution_stopped>`.
 * В чате конверт не показываем (как конверт таймера) — только тело.
 *
 * Тело — всё между первым `>` открывающего тега и последним
 * `</execution_stopped>`; пустое тело — `null` (блок рисуется без тела).
 */
function extractExecutionStoppedBody(content: string): string | null {
  const open = content.indexOf('<execution_stopped')
  if (open === -1) return null
  const tagEnd = content.indexOf('>', open)
  if (tagEnd === -1) return null
  const close = content.lastIndexOf('</execution_stopped>')
  if (close === -1 || close <= tagEnd) return null
  const body = content.slice(tagEnd + 1, close).replace(/^\r?\n/, '').trim()
  return body.length > 0 ? body : null
}

/**
 * Тело служебной записи без машинного конверта `<task_result>`.
 *
 * `readableTaskResult` (`@itphx/synth-shared/types`) вырезает машинные блоки,
 * **когда конверт — весь текст**. В реальной записи ядра (`task-resume.ts`)
 * конверт вклеен в человеческую фразу:
 * `Resumed subagent "fixer" failed: <task_result>…</task_result>` — поэтому
 * конверт вырезаем по месту, а остаток отдаём общему хелперу (он оставляет
 * человеческую причину провала). Обычный текст возвращается как есть.
 */
function serviceBodyText(content: string): string {
  const text = typeof content === 'string' ? content : ''
  const start = text.indexOf('<task_result')
  if (start === -1) return readableTaskResult(text)
  const closeTag = '</task_result>'
  const end = text.indexOf(closeTag, start)
  const envelope = end === -1 ? text.slice(start) : text.slice(start, end + closeTag.length)
  const rest = `${text.slice(0, start)} ${end === -1 ? '' : text.slice(end + closeTag.length)}`
  return `${rest} ${readableTaskResult(envelope)}`.replace(/\s+/g, ' ').trim()
}

/**
 * ADR-150: вариант `Notice` по тону причины остановки (`lib/stopReason.ts`).
 * Штатное завершение ограничителем — не ошибка (янтарный блок), остановка
 * человеком — нейтральный системный блок.
 */
const STOP_NOTICE_VARIANT: Record<StopSeverity, NoticeVariant> = {
  error: 'error',
  warning: 'warning',
  neutral: 'info',
}

/**
 * Общий размер компактных маркеров сообщения («Шаг не отправлен модели»,
 * «Шаг прерван»): один вид у всех — бейджи в шапке или строкой над пузырём
 * (фоллбек). Цвета различаются только токенами темы.
 */
const MESSAGE_BADGE_CLASS =
  'inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] leading-4'

interface ChatMessageProps {
  message: MessageData
  /**
   * Сессия сообщения — для URL вложений (`/sessions/:id/attachments/:partId`).
   * Не задана — берётся из активной центральной вкладки.
   */
  sessionId?: string
  // Колбэки принимают сообщение/индекс: MessageList передаёт стабильные ссылки,
  // а ChatMessage связывает их с конкретным сообщением внутри (см. useCallback ниже).
  // Это нужно, чтобы React.memo(ChatMessage) сравнивал пропсы по ссылке.
  onCopy: (msg: MessageData, plain?: boolean) => void
  onToggle: (msg: MessageData) => void
  onPin: (msg: MessageData) => void
  onDelete: (msg: MessageData) => void
  onRetry: (msg: MessageData) => void
  onDebug: (msg: MessageData) => void
  onFork: (msg: MessageData) => void
  /**
   * ADR-118 §1: сообщение, дебаг которого открывает кнопка «Отладка».
   *
   * `debug_data` пишется только в **финальное** сообщение хода, а действия
   * рисуются у последнего сегмента каждой группы — в ходе, разорванном
   * уведомлением, у первой группы кнопки не было. `MessageList` передаёт сюда
   * дебаг-цель хода; `undefined` — цель — само сообщение (одиночные сообщения).
   */
  debugTarget?: MessageData
  readOnly?: boolean
  /** true если сессия — дочерняя (сабагент) */
  isSubagent?: boolean
  selectionMode?: boolean
  isSelected?: boolean
  /** ADR-118 §7: выделение адресуется по `id` сообщения (индекс нестабилен). */
  onToggleSelect?: (messageId: string, shiftKey: boolean) => void
  /**
   * Статус активного стрима, связанного с этим user-сообщением (по metadata.stream_id),
   * пока провайдер ещё не вернул ни одного чанка. null — статус не показываем.
   */
  pending?: PendingStreamStatus | null
  /**
   * Новая UX-модель индикатора: заголовок агента/модели есть у **каждой**
   * assistant-группы хода; `compact` лишь убирает зазор между сегментами.
   */
  showHeader?: boolean
  /**
   * ADR-118 §1: сегмент хода, склеенный с предыдущим (без визуального зазора).
   */
  compact?: boolean
  /**
   * Ход идёт и это **последний** assistant-сегмент хода: в шапке вместо
   * времени — три точки (`MessageHeader processing`).
   */
  headerProcessing?: boolean
  /**
   * ADR-118 §1: сегмент внутри **общего** блока хода (группа из >1 сегмента):
   * «пузырь» (фон/рамка/скругление/отступы) рисует контейнер группы
   * (`MessageList`, `data-testid="turn-block"`), сегмент даёт только типографику.
   */
  bare?: boolean
  /** Показывать ряд действий сообщения (в блоке хода — только у последнего). */
  showActions?: boolean
  /**
   * Активный автоповтор хода (`RetryStatus`): у assistant — внизу ответа
   * последнего сегмента хода; у user — под репликой, пока контент хода ещё не
   * начался (ошибка провайдера до первого чанка: assistant-сегмента-якоря в
   * ленте ещё нет).
   */
  retry?: StreamRetry | null
  /** Рисовать ли плашку автоповтора у **этого** сообщения (якорь выбирает `MessageList`). */
  showRetry?: boolean
  onRetryNow?: () => void
  onCancelRetry?: () => void
  /**
   * ADR-118 §5: пустой живой сегмент (новый шаг до первого токена) рисуется
   * **только заголовком с точками** — без тела. Если сегмент не первый в
   * группе (`showHeader === false`), не рендерится: шапка блока уже несёт точки.
   */
  showLivePlaceholder?: boolean
  /**
   * Ключ группы-ответа для кнопки «Развернуть» в шапке. У многошагового хода
   * пузырь рисует контейнер группы (`MessageList`), у одношагового — сам
   * `ChatMessage`; ключ общий — `MessageGroup.key`.
   */
  expandKey?: string
  /** Развёрнут ли ответ агента на всю ширину области чата. */
  expanded?: boolean
  /** Тумблер разворота (стабильная ссылка из `MessageList`). */
  onToggleExpand?: (key: string) => void
  /**
   * Компактная плотность ленты (прошлый ход): не рисовать размышления,
   * промежуточные тексты и карточки инструментов. Карточки саб-агентов
   * (`item.type === 'subagent'`) остаются — это результат прогона.
   */
  serviceCollapsed?: boolean
  /** Вызовов инструментов в ходе — для строки-сводки скрытых шагов. */
  serviceToolCount?: number
  /** Блоков размышлений в ходе — для строки-сводки скрытых шагов. */
  serviceReasoningCount?: number
  /** Ключ группы-хода (сводка рендерится один раз на группу). */
  serviceKey?: string
  /** Сводка скрытых шагов раскрыта. */
  serviceExpanded?: boolean
  /** Тумблер сводки (стабильная ссылка из `MessageList`). */
  onToggleService?: (key: string) => void
  /**
   * Фоллбек шапки (часть C репорта): агент/модель из предыдущего сегмента блока,
   * иначе из состояния хода. Нужен пустому живому сегменту — его шапка без
   * фоллбека оставалась «только три точки без агента и модели».
   */
  headerFallback?: { agentRole?: string; model?: string }
  /**
   * Часть E репорта: служебная запись `restart_resumed` рисуется **компактной
   * строкой внутри блока своего хода**, а не отдельным `Notice` в хвосте ленты
   * (ядро пишет её в конец истории — она висела последней строкой чата).
   * Флаг ставит `MessageList`: `true` только когда у записи есть блок с другими
   * сегментами; одиночное сообщение рисуется как раньше.
   */
  noticeInline?: boolean
}

export interface PendingStreamStatus {
  status: 'processing'
}

function ChatMessageInner({
  message,
  sessionId: sessionIdProp,
  onCopy,
  onToggle,
  onPin,
  onDelete,
  onRetry,
  onDebug,
  onFork,
  readOnly,
  isSubagent,
  selectionMode,
  isSelected,
  onToggleSelect,
  pending,
  showHeader = true,
  compact = false,
  bare = false,
  showActions = true,
  headerProcessing = false,
  retry,
  showRetry = false,
  onRetryNow,
  onCancelRetry,
  showLivePlaceholder = false,
  debugTarget,
  expandKey,
  expanded = false,
  onToggleExpand,
  serviceCollapsed = false,
  serviceToolCount = 0,
  serviceReasoningCount = 0,
  serviceKey,
  serviceExpanded = false,
  onToggleService,
  headerFallback,
  noticeInline = false,
}: ChatMessageProps) {
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'
  const isError = message.role === 'error'
  const isInfo = message.role === 'info'
  const isSummary = message.role === 'summary'
  const isDebug = message.role === 'debug'
  // ADR-051: сообщения планировщика (source:'cron') приходят как role:'user' с
  // metadata.scheduler === true — рисуем их служебным Notice, а не user-пузырём.
  const isScheduler = isUser && message.metadata?.scheduler === true
  // ADR-111/ADR-113: уведомление о завершении фонового прогона приходит как
  // role:'user' с metadata.type === 'background_run_result' — тоже системный
  // блок (автор прогона — не текущий пользователь, конверт модели в UI лишний).
  const isBackgroundResult = isUser && message.metadata?.type === 'background_run_result'
  // ADR-115: вложение, доставленное инструментом (`metadata.source === 'tool-attachment'`),
  // приходит как role:'user' с `author:'Tool'` — это служебный блок, а не
  // реплика пользователя (автор — не текущий пользователь).
  const isToolAttachment = isUser && message.metadata?.source === 'tool-attachment'
  // PROP-141 (Часть B): срабатывание таймера/будильника приходит как role:'user'
  // с metadata.type === 'timer_fired' и автором `Timer` — системный блок
  // (как сообщение планировщика), а не реплика человека.
  const isTimerFired = isUser && message.metadata?.type === 'timer_fired'
  // PROP-141 (Часть D): уведомление о переносе сессии между проектами
  // приходит как role:'user' с metadata.type === 'session_moved' и автором
  // `Session` — системный блок (как сообщение планировщика), а не реплика
  // человека.
  const isSessionMoved = isUser && message.metadata?.type === 'session_moved'
  // ADR-150: durable-запись о причине остановки хода приходит как role:'user'
  // с автором `System` и metadata.type === 'execution_stopped' — служебный
  // блок (как сообщение планировщика), а не реплика человека.
  //
  // Фоллбек по телу конверта: запись без маркера в `metadata` (исторические
  // записи, другой писатель, потерянный metadata при мерже) иначе рисовалась
  // бы **обычной репликой пользователя** с машинным EN-текстом движка —
  // ровно то, что видел владелец (`<execution_stopped reason="output_limit" …>`).
  // Фоллбек — по **целому** конверту (открывающий и закрывающий маркер):
  // обычная реплика, цитирующая одну строку `<execution_stopped …>`, не должна
  // превращаться в служебный блок.
  const stopEnvelope = isUser && typeof message.content === 'string'
    && message.content.trimStart().startsWith('<execution_stopped')
    && message.content.includes('</execution_stopped>')
  const isExecutionStopped = isUser
    && (message.metadata?.type === 'execution_stopped' || stopEnvelope)
  // Вид автоматизации: будильник (`alarm`) — своя иконка, таймер — часы.
  const isTimerAlarm = isTimerFired && message.metadata?.timer_kind === 'alarm'
  /**
   * `metadata.type` служебной записи ядра (`role:'user'`, но не реплика
   * человека). Классификация — **общая** с ядром
   * (`SERVICE_USER_MESSAGE_TYPES`, `@itphx/synth-shared/types`): раньше список
   * маркеров жил здесь копией и разъезжался с ядром — тип, добавленный в ядре,
   * но не в UI, рисовался правым пузырём человека с машинным текстом движка
   * (репорт владельца: `subagent_resumed_result` с сырым конвертом
   * `<task_result>` в пузыре).
   */
  const serviceType = isUser && typeof message.metadata?.type === 'string'
    ? message.metadata.type
    : undefined
  // ADR-149: результат возобновления саб-агента (`engine/tools/task-resume.ts`),
  // автор `Subagent`, `resume_status: completed|failed|aborted`.
  // legacy: ядро больше не пишет такие записи (ADR-155) — resume возвращает
  // итог вызывающему, а не в историю родителя. Ветка рендера остаётся для
  // уже сохранённых исторических записей.
  const isSubagentResumed = serviceType === 'subagent_resumed_result'
  // ADR-149: служебное сообщение-продолжение после «Стопа»/падения
  // (`engine/tools/instance-sessions.ts`), автор `System`.
  const isResumeNotice = serviceType === 'resume_notice'
  // ADR-041 × continuation: инструкция модели продолжить после лимита вывода.
  const isOutputLimitNotice = serviceType === 'output_limit_notice'
  // ADR-041 × task: диагностика повторного пустого ответа саб-агента.
  const isEmptyResponseNotice = serviceType === 'empty_response_notice'
  // ADR-101 §9: результат пайплайна — `role:'user'`, `author:'Pipeline'`,
  // `metadata.pipeline = { runId, pipelineId, version }` (без `type`).
  const pipelineMeta = isUser && message.metadata?.pipeline
    && typeof message.metadata.pipeline === 'object'
    ? message.metadata.pipeline as { pipelineId?: unknown }
    : undefined
  const isPipelineResult = !!pipelineMeta
  // ADR-104: инъекция во время активного хода (`metadata.steer`) — **без
  // маркера**: реплика, вклинившаяся в ход, рисуется обычным пузырём.
  // Режим `interrupt` (`metadata.interrupt === true`) — маркером «прерывание
  // хода» (маркер остаётся).
  const isInterruptSteer = isUser && message.metadata?.interrupt === true
  // ADR-104 (этап 2): прерванная генерация — ответ частичный, ход продолжился
  // с новым сообщением. Маркер — `metadata.interrupted` (его ставит
  // `StreamMessageDraft.abort`); у штатного прерывания хода статус ответа уже
  // `interrupted`.
  //
  // Терминальная ошибка основной сессии в ленту больше **не попадает**
  // (решение владельца 2026-11-06): ядро не создаёт assistant-сообщение, а
  // legacy-записи скрывает `isLlmFailureMessage` (`MessageList`). Поэтому
  // `status: 'error'` у частичного ответа после сбоя («Стоп»/прерывание,
  // `metadata.interrupted === true`) — это именно ответ с бейджем «Шаг прерван»,
  // а не ошибка: условие по статусу здесь больше не нужно.
  const isInterrupted = isAssistant && (
    message.metadata?.status === 'interrupted'
    || message.metadata?.interrupted === true
  )
  /**
   * Починка разорванной цепочки вызовов инструментов (`metadata.repaired`,
   * маркер ставит ядро: `MESSAGE_REPAIRED_METADATA_KEY` =
   * `ORPHAN_TOOL_CALLS_REPAIRED` в `@itphx/synth-shared/types`, ADR-144): шаг с
   * вызовами без результатов **исключён из контекста** (`disabled`), но **не
   * прерывался** — пользователь видел его полностью. Это не «Шаг прерван» и не
   * ошибка, а нейтральное пояснение, почему шаг помечен выключенным; история при
   * этом сохранена. Маркер сравниваем строкой — как соседние маркеры
   * `metadata` (`interrupted`, `background_run_result`, …) в этом компоненте.
   *
   * Приоритет при обоих маркерах — реальное прерывание (`isInterrupted`):
   * «Шаг прерван» описывает то, что видел человек, а починка — техническая причина
   * исключения из контекста. Подменять «Шаг прерван» технической пометкой нельзя.
   */
  const isRepaired = isAssistant
    && message.metadata?.repaired === 'orphan_tool_calls'
    && message.disabled === true
    && !isInterrupted
  const canRetry = isUser
  /** Дебаг-цель хода (финальное сообщение с `debug_data`) — фоллбек на само сообщение. */
  const debugMessage = debugTarget ?? message
  const hasDebug =
    !!debugMessage.debug_data && Object.keys(debugMessage.debug_data).length > 0

  // LLM Gateway (ADR-036): реальные значения секретов для плейсхолдеров ⟦SYNTH_SECRET_N⟧.
  const secrets = (message.metadata?.secrets as Record<string, string> | undefined) ?? undefined
  // i18n ядра: metadata.i18n → перевод по ключу (fallback — content).
  const resolveI18nText = useResolveI18n()
  const { t } = useI18n()
  const i18nMeta = message.metadata?.i18n
  // Реестр агентов — подсветка `@`-упоминаний в сообщениях пользователя.
  const agents = useAgentsStore((s) => s.agents)
  // Как показывать сообщения пользователя: markdown-разметка или текст (настройка).
  const userMessageMarkdown = useUIStore((s) => s.userMessageMarkdown)
  const activeTab = useUIStore((s) => s.centerTabs.find((t) => t.id === s.activeCenterTabId))
  /**
   * Открыть сессию ребёнка во вкладке чата (действие служебного блока
   * результата возобновления): полный отчёт живёт там, в ленте родителя —
   * только выжимка.
   */
  const openChatTab = useCallback((id: string, title?: string) => {
    if (!id) return
    useUIStore.getState().openTab({
      id: `chat-${id}`,
      type: 'chat',
      title: title || id.slice(0, 8),
      data: { sessionId: id },
    })
  }, [])
  // Сессия — из пропа (MessageList/ChatTab), фоллбек — активная вкладка:
  // от неё зависят URL вложений и подсветка плейсхолдеров секретов.
  const sessionId = sessionIdProp || (activeTab?.data?.sessionId as string) || undefined
  // Отладка открыта глобально (chatStore) — подсветить кнопку только у того
  // сообщения и сессии, для которых вызвано окно.
  const debugModalSessionId = useChatStore((s) => s.debugModalSessionId)
  const debugModalMessageId = useChatStore((s) => s.debugModalMessageId)
  const debugActive =
    !!sessionId && debugModalSessionId === sessionId && !!message.id && debugModalMessageId === message.id

  /**
   * Шаг исключён из LLM-контекста (`disabled` либо `assistant` + `status:
   * 'error'`) — именно его зачёркиваем и приглушаем: правило владельца
   * «зачёркнуто = не уходит модели» (предикат — `isExcludedFromContext`,
   * комментарий с обоснованием там же).
   *
   * Считается **до** классов пузыря: от того же флага зависят место шапки,
   * сам класс `opacity-50 line-through` и атрибут
   * `data-excluded-from-context`, по которому зачёркиваются потомки-карточки
   * (в flex-контейнер `text-decoration` не проходит).
   */
  const excludedFromContext = isExcludedFromContext(message)

  const containerClass = cn(
    'flex group',
    bare ? 'w-full min-w-0 px-0' : 'px-4',
    bare || compact ? 'py-0' : 'py-3',
    selectionMode ? 'flex-row items-start' : 'flex-col',
    isUser && 'items-end',
    isAssistant && 'items-start'
  )

  // ADR-118 §1: `bare` — сегмент внутри общего блока хода: пузырь рисует
  // контейнер группы, здесь только типографика (и состояния disabled/pinned).
  //
  // Развёрнутый ответ агента занимает всю ширину области чата: у пузыря —
  // `max-w-full` вместо `max-w-[85%]`. Именно выбор одного класса, а не
  // наложение двух: порядок в сгенерированном CSS не гарантирует победу
  // `max-w-full`. `bare`-сегменты не трогаем — их ширину задаёт контейнер группы.
  const bubbleClass = cn(
    bare
      ? 'w-full min-w-0 text-foreground'
      : cn(
          isAssistant && expanded ? 'max-w-full' : 'max-w-[85%]',
          'rounded-lg px-4 py-3',
          isUser && 'bg-primary/10 text-foreground rounded-br-sm',
          isAssistant && 'bg-card border border-border/50 text-foreground rounded-bl-sm',
        ),
    excludedFromContext && 'opacity-50 line-through',
    message.pinned && 'ring-1 ring-primary/30',
  )

  const actionsSupported = isUser || isAssistant || isSummary || isDebug
  const actionsVisible = (showActions || (isAssistant && message.status === 'streaming')) && actionsSupported

  // ADR-070 §2.6: строка статистики — только для ответов ассистента с данными.
  // Скрытые/выключенные и служебные tool-chain сообщения исключаем.
  // Во время хода у стримящегося сообщения ещё нет usage/длительности — чтобы
  // кнопка статистики не «мигала», берём разбивку последнего завершённого
  // шага с данными (кнопки относятся к последнему завершённому шагу).
  const sessionMessages = useChatStore((s) => (sessionId ? s.messagesBySession[sessionId] : undefined))
  const statsSourceMessage = useMemo(() => {
    if (hasMessageStats(message)) return message
    if (!sessionMessages) return null
    for (let i = sessionMessages.length - 1; i >= 0; i--) {
      const m = sessionMessages[i]
      if (m && m.role === 'assistant' && m !== message && hasMessageStats(m)) return m
    }
    return null
  }, [message, sessionMessages])
  // Правило флага — общее с предикатом видимости (`lib/segmentContent`):
  // разделитель шага и ряд статистики не должны расходиться.
  const showStats = segmentHasStats(message, !!statsSourceMessage)

  /**
   * Компактные маркеры сообщения: «Шаг не отправлен модели» (`isRepaired`) и
   * «Шаг прерван» (`isInterrupted`).
   *
   * Решение владельца: они живут **в шапке ответа** — справа от имени агента и
   * модели (`MessageHeader.badges`), а не отдельной строкой над пузырём. Один
   * размер у всех маркеров: `inline-flex items-center gap-1 rounded-sm px-1.5
   * py-0.5 text-[11px] leading-4`; цвета и иконки — прежние.
   *
   * Собираются **один раз**: те же элементы уходят либо в шапку, либо (фоллбек)
   * в общую строку над пузырём — если шапки нет. Условия (`isRepaired`,
   * `isInterrupted`), их приоритет и тексты не менялись — поменялось только
   * место.
   */
  const repairedBadge = isRepaired ? (
    <span
      data-testid="message-repaired-badge"
      className={cn(MESSAGE_BADGE_CLASS, 'bg-muted text-muted-foreground')}
      title={t('chat.messageRepairedHint')}
    >
      <Icon name="information" className="size-3" />
      {t('chat.messageRepaired')}
    </span>
  ) : null
  const interruptedBadge = isInterrupted ? (
    <span
      data-testid="message-interrupted-badge"
      className={cn(MESSAGE_BADGE_CLASS, 'bg-status-warning/15 text-status-warning')}
      title={t('chat.messageStats.interruptedHint')}
    >
      <Icon name="stop" className="size-3" />
      {t('chat.messageStats.interrupted')}
    </span>
  ) : null
  const messageBadges = repairedBadge || interruptedBadge
    ? (
        <>
          {repairedBadge}
          {interruptedBadge}
        </>
      )
    : undefined
  /**
   * Шапка «своих» бейджей есть только у assistant-сегмента с `showHeader`:
   * в блоке хода шапку рисует первый сегмент. Везде остальное — фоллбек
   * строкой над пузырём: информация не теряется.
   */
  const showBadgesInHeader = isAssistant && showHeader

  // Локальные стабильные обработчики: зависят только от ссылки на колбэк и
  // самого сообщения, поэтому пропсы дочерних компонентов не «дрожат» зря.
  // `MessageActions` передаёт вторым аргументом режим копирования (Shift+клик —
  // без разметки); другие места (`Notice`, `CommandMessage`) его не передают.
  const handleCopy = useCallback(
    (_messageId?: string, plain?: boolean) => onCopy(message, plain),
    [onCopy, message],
  )
  const handleToggle = useCallback(() => onToggle(message), [onToggle, message])
  const handlePin = useCallback(() => onPin(message), [onPin, message])
  const handleDelete = useCallback(() => onDelete(message), [onDelete, message])
  const handleRetry = useCallback(() => onRetry(message), [onRetry, message])
  const handleDebug = useCallback(
    () => onDebug(debugTarget ?? message),
    [onDebug, message, debugTarget],
  )
  const handleFork = useCallback(() => onFork(message), [onFork, message])
  const handleToggleSelect = useCallback(
    (shiftKey: boolean) => {
      if (!message.id) return
      onToggleSelect?.(message.id, shiftKey)
    },
    [onToggleSelect, message.id]
  )

  /**
   * Тумблер разворота ответа на всю ширину. Пропс прокидывается в шапку
   * **только для ответа агента**; ссылка стабильна при неизменных
   * `expandKey`/`onToggleExpand` — `React.memo(ChatMessage)` не слетает.
   */
  const handleToggleExpand = useCallback(() => {
    if (expandKey && onToggleExpand) onToggleExpand(expandKey)
  }, [expandKey, onToggleExpand])

  /**
   * Компактная плотность ленты: сводка скрытых шагов хода. Показываем её, когда
   * есть что скрывать (`serviceKey` передаёт только владелец сводки группы).
   * Колбэк/идентификатор стабильны — `React.memo(ChatMessage)` не слетает.
   */
  const serviceStepCount = serviceToolCount + serviceReasoningCount
  const hasServiceSummary =
    !!onToggleService && !!serviceKey && serviceStepCount > 0
  const serviceContentId = useId()
  const handleToggleService = useCallback(() => {
    if (serviceKey) onToggleService?.(serviceKey)
  }, [serviceKey, onToggleService])
  const serviceSummaryLabel = useMemo(() => {
    const chunks: string[] = []
    if (serviceToolCount > 0) chunks.push(t('chat.compact.tools', { count: serviceToolCount }))
    if (serviceReasoningCount > 0) {
      chunks.push(t('chat.compact.reasoning', { count: serviceReasoningCount }))
    }
    return chunks.join(' · ')
  }, [serviceToolCount, serviceReasoningCount, t])

  const handleOriginClick = () => {
    const parentSessionId = (message.metadata as Record<string, unknown>)?.source_session_id as string | undefined
    if (parentSessionId) {
      useUIStore.getState().openTab({
        id: `chat-${parentSessionId}`,
        type: 'chat',
        title: 'Родительская сессия',
        data: { sessionId: parentSessionId },
      })
    }
  }

  const intermediateTextMode = useUIStore((s) => s.intermediateTextDisplay)
  const isInline = intermediateTextMode !== 'bottom'
  const isLive = message.status === 'streaming'

  /**
   * ADR-118 §5: единственный источник контента — **части**. Живое сообщение
   * (статус `streaming`) и финальное рисуются одним компонентом: текст,
   * рассуждения и вызовы инструментов собираются из частей (`parts` из DTO +
   * накопленное живое состояние `partsBySession`).
   */
  const livePartMap = useChatStore((s) => {
    if (!sessionId || !message.id) return undefined
    return s.partsBySession[sessionId]?.[message.id]
  })
  /**
   * Эффективный контент сегмента (ADR-118 §1/§5) — **общая** сборка с
   * предикатом видимости (`lib/segmentContent`): части DTO + живые части шага
   * (источник истины во время шага), фоллбеки истории до ADR-118 и
   * промежуточные тексты шага.
   */
  const segmentContent = useMemo(
    () => buildSegmentContent(message, livePartMap),
    [message, livePartMap],
  )
  const partsView = segmentContent.partsView
  const liveToolCalls = partsView.toolCalls
  const reasoningBlocks = partsView.reasoning

  /**
   * ADR-118 §1/§5: промежуточные тексты.
   *
   * Текст каждого шага лежит в **своём** сообщении шага (сегмент хода) —
   * он и рисуется в этом сегменте. У сообщения финального шага
   * `intermediate_text_blocks` — это тексты *прошлых* шагов: они уже
   * нарисованы в своих сегментах склеенного блока хода, рисовать их снова
   * нельзя (текст шага дублировался бы в блоке хода); промежуточный текст,
   * совпадающий с основным текстом сообщения, тоже не рисуется — основной
   * текст показывается ровно один раз. Отбор — в `buildSegmentContent`
   * (общий с предикатом видимости сегмента).
   */
  const intermediateTextBlocks = segmentContent.intermediateTextBlocks

  /**
   * ADR-111 §detach + ADR-070 §2.6: живое сообщение несёт индикатор хода,
   * live-статистику, «В фон» и «Стоп» (отдельной плашки стрима больше нет —
   * индикатор живёт в самом сегменте шага/в строке активности хода).
   */
  const [detaching, setDetaching] = useState(false)
  const detachTargets = liveToolCalls.filter(
    (c) => c.status === 'running' && (c.name === 'task' || c.name === 'execute_shell'),
  )
  const canDetach = isLive && !!sessionId && detachTargets.length > 0
  const handleBackground = () => {
    if (!sessionId || detaching) return
    setDetaching(true)
    void moveSessionToBackground(sessionId, {
      callIds: detachTargets.map((c) => c.callId),
    }).finally(() => setDetaching(false))
  }
  const liveSegments = useMemo(() => buildUsageSegments({
    usage: message.usage ?? undefined,
    costUsd: typeof message.metadata?.cost_usd === 'number' ? message.metadata.cost_usd : undefined,
    costCurrency: typeof message.metadata?.cost_currency === 'string' ? message.metadata.cost_currency : undefined,
    tokenPrefix: message.metadata?.usage_estimated === true ? '~' : '',
  }, t), [message.usage, message.metadata, t])

  // ADR-126 §14: локальный ответ системной (builtin) команды — нейтральный
  // system-блок без шапки агента/статистики; команда и вывод объединены
  // (`metadata.command === true` на assistant-сообщении). Шаблонные/skill/bundle
  // команды сюда не попадают: у них `metadata.command` — объект, а не `true`.
  if (isAssistant && message.metadata?.command === true) {
    return <CommandMessage message={message} onCopy={handleCopy} sessionId={sessionId} />
  }

  const getSubagentData = (tc: LiveToolCall): SubagentPartData | null => {
    if (tc.name !== 'task') return null
    const meta = tc.result?.metadata as Record<string, unknown> | undefined
    const args = (tc.args ?? {}) as Record<string, unknown>
    const prompt = typeof args.prompt === 'string' ? args.prompt : undefined
    const liveReasoning = tc.subagentReasoningBlocks ?? []
    const liveTexts = tc.subagentIntermediateTextBlocks ?? []
    /**
     * Живой саб-агент (в т.ч. **синхронный**, блокирующий ход).
     *
     * Пока прогон идёт, `result.metadata` ещё нет: шаги ребёнка приходят
     * событиями `subagent.progress` (размышления/промежуточный текст) и
     * `tool_call.*` с `parent_call_id` (вызовы внутри ребёнка). Строим
     * карточку из этих данных — иначе в основной сессии был виден только
     * PROMPT, а шаги и ответ появлялись лишь после завершения.
     */
    if (!meta && prompt == null && liveReasoning.length === 0 && liveTexts.length === 0) {
      return null
    }
    // `queued` (вызов `task` ещё не стартовал — ждёт барьер/подтверждение/соседа
    // по батчу) живым прогоном не считается: ни кнопки «В фон», ни плашки
    // повтора — но карточка остаётся в ходе (ниже `regularCalls`/`items`).
    const running = tc.status === 'running'
    const metaToolCalls = meta?.tool_calls as SubagentPartData['tool_calls']
    /**
     * ADR-111: **фоновый** прогон. У него `result.metadata` — только
     * `child_session_id`/`status`/`background_run_id`: тул вернул управление
     * сразу, публикация в родительский стрим отключена, поэтому ни шагов, ни
     * `tool_calls` в метаданных нет. Шаги лежат в истории дочерней сессии —
     * карточка догружает их лениво (`stores/subagentRunsStore`).
     */
    const background = meta?.child_session_id != null
      && metaToolCalls == null
      && meta?.steps == null
    return {
      name: (meta?.subagent_type as string) || (args.subagent_type as string) || 'task',
      prompt,
      response: (meta?.final_content as string) || (meta?.description as string) || '',
      sessionId: meta?.child_session_id as string | undefined,
      callId: tc.callId,
      live: running,
      running,
      background,
      errorInfo: {
        isError: tc.result?.isError === true || meta?.error === true,
        attempts: meta?.attempts as number | undefined,
        maxRetries: meta?.max_retries as number | undefined,
        errorType: meta?.error_type as string | undefined,
        error: meta?.error as string | undefined,
        // Ядро разрешает повтор этого сбоя (то же значение, что ушло в
        // durable-запись остановки). Поле аддитивное: у старых записей его нет
        // (`undefined`) — карточка падает на таблицу recoverable-типов.
        retryable: typeof meta?.retryable === 'boolean' ? meta.retryable : undefined,
      },
      reasoning_blocks:
        (meta?.reasoning_blocks as SubagentPartData['reasoning_blocks'])
        ?? (liveReasoning.length > 0 ? liveReasoning : undefined),
      intermediate_text_blocks:
        (meta?.intermediate_text_blocks as SubagentPartData['intermediate_text_blocks'])
        ?? (liveTexts.length > 0 ? liveTexts : undefined),
      tool_calls: metaToolCalls,
      steps: meta?.steps as number | undefined,
      description: (args.description as string | undefined) || (meta?.description as string | undefined),
    }
  }

  /**
   * Вызовы инструментов **внутри** саб-агента (`parent_call_id` = callId
   * карточки). В основной ленте они не рисуются отдельными карточками —
   * они шаги саб-агента внутри его блока.
   */
  const childToolCalls = (callId: string): NonNullable<SubagentPartData['tool_calls']> =>
    liveToolCalls
      .filter((c) => c.parentCallId === callId)
      .map((c) => ({
        name: c.name,
        args: c.args,
        id: c.callId,
        result: c.result
          ? { content: c.result.content, isError: c.result.isError }
          : undefined,
        started_at: c.startedAt,
        completed_at: c.completedAt,
        iteration: c.iteration,
      }))

  const bottomContent = !isInline && intermediateTextBlocks.length > 0
    ? [...intermediateTextBlocks.map((it) => it.text), partsView.text].filter(Boolean).join('\n\n')
    : null
  const displayContent = bottomContent ?? partsView.text

  // ADR-115: вложения приходят частями сообщения (у user и у assistant —
  // ассистент может вернуть картинку/файл через тул).
  const messageParts = message.parts ?? []
  const hasAttachments = hasMediaParts(messageParts)

  /**
   * Подсказки для подсветки плейсхолдеров вложений в тексте реплики
   * (`[image: photo.png]`): плейсхолдер остаётся текстом, но выделяется только
   * когда вложение действительно прикреплено и его байты отдаются.
   *
   * Адреса — те же, что у превью в `MessageAttachments` (миниатюра → оригинал):
   * проверка доступности попадает в кэш браузера и ничего лишнего не грузит.
   * Мемоизация обязательна: массив входит в зависимости эффекта подсветки.
   */
  const mediaPlaceholders = useMemo(() => {
    if (!isUser || !sessionId) return undefined
    const hints = mediaPartsOf(messageParts)
      .filter((part) => !!part.data.name)
      .map((part) => ({
        type: part.type,
        name: part.data.name as string,
        ...(part.type === 'image'
          ? {
              probeUrl: attachmentThumbnailUrl(sessionId, part.id),
              fallbackUrl: attachmentContentUrl(sessionId, part.id),
            }
          : {}),
      }))
    return hints.length > 0 ? hints : undefined
  }, [isUser, sessionId, messageParts])

  /**
   * Входы предиката видимости сегмента (`lib/segmentContent`) — **те же данные,
   * что у рендера**. Один экземпляр правила на ранний выход ниже и на
   * разделитель шага в `MessageList`: иначе «пустой сегмент» считался бы по
   * двум разным наборам данных (регрессия нестабильных разделителей).
   */
  const visibilityInput = {
    message,
    content: segmentContent,
    liveParts: livePartMap,
    hasAttachments,
    showStats,
    hasServiceToggle: !!onToggleService,
    serviceKey,
    serviceToolCount,
    serviceReasoningCount,
    showHeader,
    headerProcessing,
    showLivePlaceholder,
  }

  // ADR-126 §14: reasoning / intermediate / tool-call блоки. Для assistant
  // рендерятся в пузыре напрямую, для summary/debug — внутри Notice-тела.
  const partsContent = isAssistant || isSummary || isDebug
    ? (() => {
        const items: Array<
          | { type: 'reasoning'; data: ReasoningBlockData }
          | { type: 'intermediate_text'; data: IntermediateTextBlockData }
          | { type: 'subagent'; data: SubagentPartData }
          | { type: 'tool_calls'; calls: LiveToolCall[] }
        > = []

        const maxIter = Math.max(
          0,
          ...reasoningBlocks.map((r) => r.iteration),
          ...intermediateTextBlocks.map((it) => it.iteration),
          ...liveToolCalls.map((tc) => tc.iteration),
        )

        for (let iter = 0; iter <= maxIter; iter++) {
          for (const r of reasoningBlocks) {
            if (r.iteration === iter) items.push({ type: 'reasoning', data: r })
          }
          if (isInline) {
            for (const it of intermediateTextBlocks) {
              if (it.iteration === iter) items.push({ type: 'intermediate_text', data: it })
            }
          }
          const iterCalls = liveToolCalls.filter((tc) => tc.iteration === iter)
          const regularCalls: LiveToolCall[] = []
          for (const tc of iterCalls) {
            if (tc.name === 'task') {
              const sa = getSubagentData(tc)
              if (sa) {
                // Живые шаги ребёнка — из событий с `parent_call_id`
                // (у завершённого прогона они уже в `result.metadata`).
                if (!sa.tool_calls || sa.tool_calls.length === 0) {
                  const child = childToolCalls(tc.callId)
                  if (child.length > 0) sa.tool_calls = child
                }
                if (sa.steps == null && sa.tool_calls && sa.tool_calls.length > 0) {
                  sa.steps = Math.max(...sa.tool_calls.map((c) => c.iteration || 0)) + 1
                }
                items.push({ type: 'subagent', data: sa })
                continue
              }
            }
            if (tc.parentCallId) continue
            regularCalls.push(tc)
          }
          if (regularCalls.length > 0) {
            items.push({ type: 'tool_calls', calls: regularCalls })
          }
        }

        return items.map((item, i) => {
          // Компактная плотность прошлого хода: карточки саб-агентов — это
          // результат прогона, их оставляем; размышления, промежуточные тексты
          // и карточки инструментов скрыты строкой-сводкой.
          if (serviceCollapsed && item.type !== 'subagent') return null
          if (item.type === 'reasoning') {
            return <ReasoningBlock key={`r${i}`} reasoning={item.data.text} />
          }
          if (item.type === 'intermediate_text') {
            // Собственного отступа у блока нет: вертикальный ритм частей шага
            // задаёт контейнер `[data-parts]` (`styles/index.css`).
            return (
              <div key={`it${i}`} className="text-sm">
                <SecretMarkdown content={item.data.text} secrets={secrets} sessionId={sessionId} streaming={isLive} />
              </div>
            )
          }
          if (item.type === 'subagent') {
            return <SubagentPart key={`sa${i}`} subagent={item.data} />
          }
          if (item.type === 'tool_calls') {
            return item.calls.map((tc, j) => (
              <ToolCallPart key={tc.callId || j} toolCall={tc} secrets={secrets} sessionId={sessionId} />
            ))
          }
          return null
        })
      })()
    : null

  /**
   * Контейнер частей шага (`[data-parts]`). Вертикальный ритм карточек —
   * **только его дело** (числа заданы в `styles/index.css`: 8px в подробном
   * виде, 4px в ленте).
   *
   * Раньше отступ нёс каждый блок сам (`mb-2` у `ReasoningBlock`/
   * `SubagentPart`/`ToolCallPart`, `my-2` у промежуточного текста), а вдобавок
   * правило ленты перебивало его у `[data-card='service']`. `data-card` в
   * `ToolCallPart` стоит на **внутреннем** блоке, поэтому к его собственному
   * `mb-2` добавлялся ещё `margin-bottom` правила: зазор «тул → тул» (12px)
   * вдвое превышал зазор «размышление → тул» (4px). Теперь собственные отступы
   * детей обнулены контейнером, и любая пара карточек шага равноудалена.
   *
   * Пустой контейнер не рендерим: его `margin-bottom` сдвинул бы текст шага.
   */
  const hasParts = Array.isArray(partsContent) && partsContent.some(Boolean)
  const partsNode = hasParts ? <div data-parts="">{partsContent}</div> : null

  /**
   * Контент частей при наличии сводки оборачиваем в невидимый контейнер
   * (`display: contents` — раскладка не меняется) ради `aria-controls`;
   * контейнер частей `[data-parts]` вкладывается **внутрь** него.
   *
   * Обёртка рендерится и тогда, когда частей нет вовсе: при свёрнутой сводке
   * компакта все блоки шага скрыты (`partsNode === null`), но `aria-controls`
   * у кнопки-сводки должен указывать на существующий элемент.
   */
  const partsContentEl = hasServiceSummary
    ? (
        <div id={serviceContentId} data-service-content="" className="contents">
          {partsNode}
        </div>
      )
    : partsNode

  /**
   * Тихая строка-сводка скрытых шагов (компактная плотность): «N инструментов ·
   * M размышлений». Клик раскрывает/скрывает содержимое хода.
   */
  const serviceSummaryEl = hasServiceSummary ? (
    <button
      type="button"
      data-testid="service-summary"
      aria-expanded={serviceExpanded}
      aria-controls={serviceContentId}
      aria-label={serviceExpanded ? t('chat.compact.collapse') : t('chat.compact.expand')}
      title={serviceExpanded ? t('chat.compact.collapse') : t('chat.compact.expand')}
      onClick={handleToggleService}
      className="service-summary"
    >
      <Icon name={serviceReasoningCount > 0 ? 'brain' : 'tools'} className="size-3.5" />
      {serviceExpanded ? t('chat.compact.hide') : serviceSummaryLabel}
    </button>
  ) : null

  /**
   * Служебная запись ядра (`role:'user'`, но не реплика человека) — единый
   * центрированный блок `Notice`: шапка (`metaOnly`), тело, полный набор
   * действий и чекбокс режима выделения — как у соседних служебных веток
   * (фон/планировщик/таймер/перенос).
   *
   * Локальный помощник, а не копия в каждой ветке: веток стало шесть (ADR-149,
   * ADR-041, результат пайплайна и общий фоллбек по
   * `SERVICE_USER_MESSAGE_TYPES`), и копия «чекбокс + Notice + MessageActions»
   * разошлась бы при первой же правке.
   */
  const serviceNoticeEl = (opts: {
    variant: NoticeVariant
    icon?: IconName
    label: string
    testId: string
    body?: ReactNode
    /**
     * Дополнительное действие в футере (перед `MessageActions`): у результата
     * возобновления — «Открыть сессию» ребёнка, где лежит полный отчёт.
     */
    extraActions?: ReactNode
  }) => {
    const actionsEl = (opts.extraActions || actionsVisible) ? (
      <>
        {opts.extraActions}
        {actionsVisible && (
          <MessageActions
            embedded
            showCopy={false}
            messageId={message.id}
            role={message.role}
            disabled={message.disabled}
            pinned={message.pinned}
            canRetry={canRetry}
            hasDebug={hasDebug}
            debugActive={debugActive}
            readOnly={readOnly}
            hasStats={showStats}
            statsContent={<MessageStats message={statsSourceMessage ?? message} />}
            onCopy={handleCopy}
            onToggle={handleToggle}
            onPin={handlePin}
            onDelete={handleDelete}
            onRetry={handleRetry}
            onDebug={handleDebug}
            onFork={handleFork}
          />
        )}
      </>
    ) : undefined
    const el = (
      <Notice
        variant={opts.variant}
        icon={opts.icon}
        label={opts.label}
        ariaLabel={opts.label}
        testId={opts.testId}
        meta={<MessageHeader message={message} metaOnly />}
        actions={actionsEl}
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {opts.body}
      </Notice>
    )

    if (!selectionMode) return el
    return (
      <div className="flex items-start">
        <div className="flex items-center self-stretch pr-1">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={(e) => {
              const ev = e.nativeEvent as MouseEvent
              handleToggleSelect(ev.shiftKey ?? false)
            }}
            className="size-4 rounded border-border cursor-pointer accent-primary"
          />
        </div>
        <div className="min-w-0 flex-1">{el}</div>
      </div>
    )
  }

  // ADR-150: durable-запись о причине остановки хода — центрированный
  // служебный блок (как сообщение планировщика и завершение фонового прогона):
  // автор остановки — система (`System`), а не текущий пользователь.
  // Подпись и тон берутся из единой таблицы причин (`lib/stopReason.ts`):
  // штатный лимит шагов — «Завершено с ограничением» (янтарный), а не красная
  // ошибка. Тело конверта `<execution_stopped …>` показывается только там, где
  // в нём настоящий текст провайдера (`provider_error`); у остальных причин это
  // машинный EN-текст движка — в ленте он выглядел «ошибкой из ничего».
  // Модель хода в подписи не дублируется — она идёт в правую часть блока
  // (`Notice` → `meta`) рядом с временем. Взять её из `MessageHeader` нельзя:
  // у служебной записи `role: 'user'`, а бейдж модели там для user-сообщений
  // не рисуется (ADR-150); пустое значение не выводится.
  //
  // `metadata.superseded_by_resume` — ход **продолжен автоматически** после
  // рестарта: блок рисуется компактной строкой-информацией (`variant: 'info'`),
  // без тела конверта (текст провайдера — уже история, а не текущая ошибка) и
  // без тултипа о попытках/повторе. Это не отмена durable-факта: остановка
  // была, но она не финальная — ход идёт дальше.
  if (isExecutionStopped) {
    const stopMeta = message.metadata ?? undefined
    // Причина: из `metadata.reason`, иначе — из атрибута конверта (фоллбек
    // для записей без маркера в metadata — иначе причина потерялась бы и блок
    // деградировал в «внутренняя ошибка»).
    const reason = typeof stopMeta?.reason === 'string'
      ? stopMeta.reason
      : (/reason="([^"]*)"/.exec(typeof message.content === 'string' ? message.content : '')?.[1] ?? '')
    const normalized = normalizeStopReason(reason)
    const stopInfo = stopReasonInfo(reason)
    const severity = stopInfo.severity
    // Исход лимита шагов: поле `report_delivered` ядро присылает не всегда
    // (старые записи) — отсутствие поля трактуем как «отчёта нет».
    const reportDelivered = typeof stopMeta?.report_delivered === 'boolean'
      ? stopMeta.report_delivered
      : undefined
    const stepsLimitNoReport = normalized === 'steps_limit' && reportDelivered !== true
    /**
     * Ход **продолжен автоматически** после рестарта (ADR-150 × ADR-149):
     * запись остановки остаётся durable-фактом, но финальной ошибкой уже не
     * является. Раньше рядом с «Работа восстановлена после рестарта» висела
     * красная карточка «Остановлено: ошибка провайдера / This operation was
     * aborted» — два взаимоисключающих утверждения в одной ленте.
     *
     * Метку ставит ядро (`engine/stop-record.ts` →
     * `markLastStopRecordSuperseded`) в шве авто-возобновления
     * (`sessions/restart-resume.ts`), а читается она **только** через
     * `lib/stopRecord.ts`: то же правило решает, показывать ли плашку
     * «Продолжить» (`ChatTab.lastSessionError`) — две копии сравнения
     * расходились бы.
     */
    const superseded = isSupersededStopRecord(message)
    const reasonLabel = t(
      stepsLimitNoReport
        ? 'chat.notice.stopReason.stepsLimitNoReport'
        : normalized === 'steps_limit'
          ? 'chat.notice.stopReason.stepsLimitDelivered'
          : stopInfo.labelKey,
    )
    const labelTemplate = stepsLimitNoReport
      ? 'chat.notice.executionStopped'
      : severity === 'warning'
        ? 'chat.notice.executionStoppedLimited'
        : severity === 'neutral'
          ? 'chat.notice.executionStoppedInterrupted'
          : 'chat.notice.executionStopped'
    const label = superseded
      ? t('chat.notice.executionStoppedSuperseded', { reason: reasonLabel })
      : t(labelTemplate, { reason: reasonLabel })
    const attempts = typeof stopMeta?.attempts === 'number' ? stopMeta.attempts : undefined
    const retryable = typeof stopMeta?.retryable === 'boolean' ? stopMeta.retryable : undefined
    const tooltip = t('chat.notice.executionStoppedMeta', {
      attempts: String(attempts ?? '-'),
      retryable:
        retryable === true
          ? t('chat.notice.yes')
          : retryable === false
            ? t('chat.notice.no')
            : '-',
    })
    const body = superseded
      ? null
      : stopInfo.showProviderBody ? extractExecutionStoppedBody(displayContent) : null
    /** Модель хода из метаданных записи (`metadata.model`) — в правой части блока. */
    const stopModel = typeof stopMeta?.model === 'string' ? stopMeta.model : ''

    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const stoppedEl = (
      <Notice
        variant={superseded ? 'info' : STOP_NOTICE_VARIANT[severity]}
        label={<span title={superseded ? undefined : tooltip}>{label}</span>}
        ariaLabel={label}
        meta={
          <span className="inline-flex items-center gap-1.5">
            {stopModel && (
              <span data-testid="execution-stopped-model" className="text-muted-foreground/70">
                {stopModel}
              </span>
            )}
            <MessageHeader message={message} metaOnly />
          </span>
        }
        actions={
          actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {body && (
          <SecretMarkdown
            content={body}
            secrets={secrets}
            sessionId={sessionId}
          />
        )}
      </Notice>
    )

    if (!selectionMode) return stoppedEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{stoppedEl}</div>
      </div>
    )
  }

  // ADR-070 §2.6: пустой отменённый ответ (отмена до первого токена) всё равно
  // показываем — статус «Остановлено» и статистика идут через metadata.
  // ADR-115: сообщение только из вложений (картинка от ассистента без текста) — тоже рендерим.
  // Новая UX-модель индикатора: пустой живой сегмент (новый шаг до первого
  // токена) рисуется **только заголовком с точками** — без тела.
  // Компакт: сегмент со сводкой не должен исчезать, даже если весь его контент
  // скрыт (иначе пропала бы строка-сводка с тумблером).
  //
  // Условие — **общий** предикат (`lib/segmentContent`, `segmentHasBody`),
  // которым пользуется и разделитель шага (`MessageList`): контент считается
  // по эффективным данным рендера (части DTO + живые части шага).
  if (!segmentHasBody(visibilityInput)) {
    // Пустой сегмент: рендерится **только шапка с точками** — когда это
    // шапка блока активного хода (`headerProcessing`, точки «идёт» в шапке
    // вместо времени) либо живой плейсхолдер шага (`showLivePlaceholder`).
    // Не-шапочный пустой сегмент — `null` (шапку блока уже несёт первый
    // сегмент, дублировать точки нельзя). Закрывает окно «точек нет нигде»:
    // пузырь ответа хода уже в ленте, контента ещё нет — точки у реплики
    // погашены (`turnAnswerPresent`), шапка ответа обязана их показать.
    //
    // Исключение — **плашка автоповтора** (часть B репорта): после ретрая
    // нижним сегментом блока становится новый **пустой** ход, и плашка
    // «Повтор N/M» жила бы «в воздухе» (якорь — этот сегмент, а он ранний
    // выход). Сегмент с плашкой рендерится даже без шапки.
    if (!isAssistant) return null
    const liveHeaderVisible = segmentIsVisible(visibilityInput)
    const retryEl = showRetry && retry
      ? <RetryStatus retry={retry} onRetryNow={onRetryNow} onCancelRetry={onCancelRetry} />
      : null
    if (!liveHeaderVisible && !retryEl) return null
    return (
      <div className={containerClass} data-message-id={message.id} data-role={message.role}>
        <div className={bubbleClass} data-bubble="">
          {liveHeaderVisible && (
            <MessageHeader
              message={message}
              isSubagent={isSubagent}
              onOriginClick={handleOriginClick}
              processing={headerProcessing}
              badges={messageBadges}
              agentRoleFallback={headerFallback?.agentRole}
              modelFallback={headerFallback?.model}
            />
          )}
          {retryEl}
        </div>
      </div>
    )
  }

  // ADR-126 §14: служебные сообщения (сводка/отладка/ошибка/инфо) — единый Notice.
  const noticeVariant: NoticeVariant | null = isSummary
    ? 'summary'
    : isDebug
      ? 'debug'
      : isError
        ? 'error'
        : isInfo
          ? 'info'
          : null

  /**
   * E репорта: `restart_resumed` **внутри блока** своего хода — компактная
   * строка, а не карточка `Notice`.
   *
   * Ядро пишет эту запись в хвост истории (`appendMessage`), поэтому раньше она
   * вставала после сегментов прерванного хода и висела последней строкой
   * ленты. Группировка теперь приклеивает её к блоку хода, а место в блоке —
   * перед разделителем/рядом действий. Одиночная запись (`noticeInline`
   * выключен) рисуется как раньше — отдельным `Notice`.
   */
  if (
    noticeInline &&
    isInfo &&
    (message.metadata as Record<string, unknown> | undefined)?.type === 'restart_resumed'
  ) {
    const inlineText = resolveI18nText(i18nMeta, displayContent)
    return (
      <div
        className={containerClass}
        data-message-id={message.id}
        data-role={message.role}
        data-testid="restart-resumed-inline"
      >
        <div className={bubbleClass} data-bubble="">
          <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-[0.6875rem] text-muted-foreground/70">
            <Icon name="information" className="size-3 shrink-0" />
            <span>{t('chat.notice.restartResumed')}</span>
            {inlineText && (
              <>
                <span aria-hidden="true">·</span>
                <span>{inlineText}</span>
              </>
            )}
          </div>
          {actionsVisible && (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          )}
        </div>
      </div>
    )
  }

  if (noticeVariant) {
    // Автопродолжение после рестарта: отдельная подпись вместо общего «Инфо»;
    // текст блока локализуется штатно — из `metadata.i18n`.
    const isRestartResumed = isInfo
      && (message.metadata as Record<string, unknown> | undefined)?.type === 'restart_resumed'
    /**
     * Терминальная ошибка **саб-агента** (ADR-111): ребёнок сохраняет её
     * сообщением `role: 'error'` (`run-cycle.ts`), и для пользователя это —
     * системное сообщение по центру, как завершение фонового прогона
     * (`Notice` variant `process`), только красное. Подпись — «Ошибка
     * саб-агента · <имя>», шапка несёт модель/время (как у
     * `background_run_result`), тело — локализованный текст ошибки.
     *
     * Основная сессия таких сообщений больше не создаёт (§8.14); legacy-записи
     * скрывает `isLlmFailureMessage` (`MessageList`), поэтому ветка ниже
     * остаётся только для совместимости.
     */
    const isSubagentError = isError && isSubagent === true
    const subagentName = isSubagentError
      ? (() => {
          const role = typeof message.agent_role === 'string' ? message.agent_role : ''
          if (!role) return ''
          return agents.find((a) => a.id === role)?.display_name || role
        })()
      : ''
    const label = isSubagentError
      ? (subagentName
          ? t('chat.notice.subagentError', { name: subagentName })
          : t('chat.notice.error'))
      : isRestartResumed
        ? t('chat.notice.restartResumed')
        : t(`chat.notice.${noticeVariant}`)
    const withMeta = noticeVariant === 'summary' || noticeVariant === 'debug' || isSubagentError
    // Действия — прежний набор: у summary/debug — полный ряд (рядом с копией
    // `Notice`), у ошибки (в т.ч. саб-агента) — только копирование.
    const withActions = noticeVariant === 'summary' || noticeVariant === 'debug'
    const noticeIcon = isSubagentError ? 'robot-2' : undefined
    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const noticeEl = (
      <Notice
        variant={noticeVariant}
        icon={noticeIcon}
        label={label}
        ariaLabel={label}
        meta={withMeta ? <MessageHeader message={message} metaOnly /> : undefined}
        actions={
          withActions && actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {withMeta && partsNode}
        {displayContent &&
          (isInfo && (message.metadata as Record<string, unknown>)?.type === 'session_reference' ? (
            <SessionReferenceCard
              sessionId={String((message.metadata as Record<string, unknown>)?.session_id || '')}
              content={displayContent}
              metadata={message.metadata as Record<string, unknown> | undefined}
            />
          ) : (
            <SecretMarkdown
              content={resolveI18nText(i18nMeta, displayContent)}
              secrets={secrets}
              sessionId={sessionId}
            />
          ))}
      </Notice>
    )

    if (!selectionMode) return noticeEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{noticeEl}</div>
      </div>
    )
  }

  // ADR-111/ADR-113: уведомление о завершении фонового прогона — центрированный
  // системный блок (`Notice`, как у сообщений планировщика): шапка с иконкой
  // прогона и подписью «Фоновый процесс · <команда> · <статус>», внутри —
  // сворачиваемая карточка результата (лог или итог прогона без конверта
  // `<process …>`/`<subagent …>` — конверт нужен модели, в чате лишний).
  // Действия — полный набор как у user-сообщения (внутри `Notice`).
  if (isBackgroundResult) {
    const metadata = message.metadata ?? undefined
    const kind = resolveBackgroundKind(metadata)
    const state = resolveBackgroundState(metadata)
    const name = backgroundNoticeName(metadata, kind)
    // Контекст терминала — не «фоновый процесс»: подпись «Содержимое
    // терминала» (+ число строк), без статуса прогона.
    const terminalLines = backgroundTerminalLines(metadata)
    const terminalLabel = [
      t('chat.notice.terminalContext'),
      terminalLines !== undefined
        ? t('chat.notice.terminalContextLines', { count: terminalLines })
        : '',
    ]
      .filter(Boolean)
      .join(' · ')
    const baseLabel =
      kind === 'subagent'
        ? t('chat.notice.backgroundSubagent', { name })
        : t('chat.notice.backgroundProcess', { name })
    const stateLabel =
      state === 'failed'
        ? t('chat.notice.backgroundState.failed')
        : state === 'cancelled'
          ? t('chat.notice.backgroundState.cancelled')
          : state === 'limit'
            ? t('chat.notice.backgroundState.limit')
            : t('chat.notice.backgroundState.completed')
    // Без имени («Фоновый процесс · ») убираем висящий разделитель.
    const relayedFrom = backgroundNoticeRelayedFrom(metadata)
    const relayedSuffix = relayedFrom
      ? ` · ${t('chat.backgroundNotice.relayedFrom', { title: relayedFrom })}`
      : ''
    const label =
      kind === 'terminal'
        ? terminalLabel
        : `${name ? baseLabel : baseLabel.replace(/\s*·\s*$/, '')} · ${stateLabel}${relayedSuffix}`

    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const backgroundEl = (
      <Notice
        variant="process"
        icon={kind === 'subagent' ? 'robot-2' : 'terminal-box'}
        label={label}
        ariaLabel={label}
        meta={<MessageHeader message={message} metaOnly />}
        actions={
          actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        <ToolCallPart
          toolCall={backgroundToolCall(metadata, displayContent)}
          resultFirst
          plain
          secrets={secrets}
          sessionId={sessionId}
        />
      </Notice>
    )

    if (!selectionMode) return backgroundEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{backgroundEl}</div>
      </div>
    )
  }

  // ADR-115: вложение, доставленное инструментом, — центрированный служебный
  // блок (как у фонового результата), а не правый user-пузырь: автор сообщения —
  // системный `Tool`, агент — в `metadata.agent_role`. Подпись —
  // «Агент · <имя> · вложение» (без известной роли — «Агент · вложение»),
  // внутри — вложения сообщения, действия — полный набор.
  if (isToolAttachment) {
    const meta = message.metadata as Record<string, unknown> | undefined
    const role = typeof meta?.agent_role === 'string' ? meta.agent_role : ''
    const agentName = role
      ? agents.find((a) => a.id === role)?.display_name || role
      : ''
    const label = agentName
      ? t('chat.notice.toolAttachment', { name: agentName })
      : t('chat.notice.toolAttachmentAnonymous')

    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const attachmentEl = (
      <Notice
        variant="attachment"
        icon="attachment-2"
        label={label}
        ariaLabel={label}
        meta={<MessageHeader message={message} metaOnly />}
        actions={
          actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {hasAttachments && sessionId ? (
          <MessageAttachments sessionId={sessionId} parts={messageParts} />
        ) : null}
      </Notice>
    )

    if (!selectionMode) return attachmentEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{attachmentEl}</div>
      </div>
    )
  }

  // ADR-051: служебное сообщение планировщика (source:'cron') — центрированный
  // блок с иконкой расписания и подписью «Планировщик · <имя задания>» вместо
  // правого user-пузыря с шапкой текущего пользователя. Контент — чистый текст
  // задания; действия — полный набор как у user-сообщения.
  if (isScheduler) {
    const scheduleName = message.metadata?.schedule_name
    const label =
      typeof scheduleName === 'string' && scheduleName.length > 0
        ? t('chat.notice.schedulerNamed', { name: scheduleName })
        : t('chat.notice.scheduler')

    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const schedulerEl = (
      <Notice
        variant="scheduler"
        label={label}
        ariaLabel={label}
        meta={<MessageHeader message={message} metaOnly />}
        actions={
          actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {displayContent && (
          <SecretMarkdown
            content={resolveI18nText(i18nMeta, displayContent)}
            secrets={secrets}
            sessionId={sessionId}
          />
        )}
      </Notice>
    )

    if (!selectionMode) return schedulerEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{schedulerEl}</div>
      </div>
    )
  }

  // PROP-141 (Часть B): срабатывание таймера/будильника — центрированный
  // служебный блок (как сообщение планировщика и завершение фонового прогона):
  // автор срабатывания — система (`Timer`), а не текущий пользователь.
  // Тело — комментарий таймера («единственный смысл срабатывания»); конверт
  // `<timer …>` модели не показываем.
  if (isTimerFired) {
    const timerName =
      typeof message.metadata?.timer_name === 'string' ? message.metadata.timer_name : ''
    const timerComment =
      typeof message.metadata?.comment === 'string' ? message.metadata.comment : ''
    const label = isTimerAlarm
      ? timerName
        ? t('chat.notice.timerAlarmNamed', { name: timerName })
        : t('chat.notice.timerAlarm')
      : timerName
        ? t('chat.notice.timerNamed', { name: timerName })
        : t('chat.notice.timer')

    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const timerEl = (
      <Notice
        variant="timer"
        icon={isTimerAlarm ? 'alarm' : 'time'}
        label={label}
        ariaLabel={label}
        meta={<MessageHeader message={message} metaOnly />}
        actions={
          actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {(timerComment || displayContent) && (
          <SecretMarkdown
            content={timerComment || displayContent}
            secrets={secrets}
            sessionId={sessionId}
          />
        )}
      </Notice>
    )

    if (!selectionMode) return timerEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{timerEl}</div>
      </div>
    )
  }

  // PROP-141 (Часть D): уведомление о переносе сессии между проектами —
  // центрированный служебный блок (как сообщение планировщика): автор —
  // система (`Session`), а не текущий пользователь. Тело — локализованный
  // список последствий переноса (что остановили/закрыли/отменили); без
  // эффектов — фоллбек на конверт `content`.
  if (isSessionMoved) {
    const effectLines = sessionMovedEffectLines(
      sessionMovedEffects(message.metadata),
      t,
    )
    const label = t('chat.notice.sessionMoved')

    const selectionCheckboxEl = selectionMode ? (
      <div className="flex items-center self-stretch pr-1">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={(e) => {
            const ev = e.nativeEvent as MouseEvent
            handleToggleSelect(ev.shiftKey ?? false)
          }}
          className="size-4 rounded border-border cursor-pointer accent-primary"
        />
      </div>
    ) : null

    const movedEl = (
      <Notice
        variant="session-moved"
        icon="arrow-left-right"
        label={label}
        ariaLabel={label}
        meta={<MessageHeader message={message} metaOnly />}
        actions={
          actionsVisible ? (
            <MessageActions
              embedded
              showCopy={false}
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          ) : undefined
        }
        onCopy={handleCopy}
        disabled={message.disabled}
      >
        {effectLines.length > 0 ? (
          <ul className="m-0 list-disc space-y-0.5 pl-4 text-sm">
            {effectLines.map((line, i) => (
              <li key={`${i}-${line}`} data-testid="session-moved-effect">
                {line}
              </li>
            ))}
          </ul>
        ) : (
          displayContent && (
            <SecretMarkdown
              content={displayContent}
              secrets={secrets}
              sessionId={sessionId}
            />
          )
        )}
      </Notice>
    )

    if (!selectionMode) return movedEl
    return (
      <div className="flex items-start">
        {selectionCheckboxEl}
        <div className="min-w-0 flex-1">{movedEl}</div>
      </div>
    )
  }

  // ADR-149: результат возобновления саб-агента (`task-resume.ts`) — служебная
  // запись, а не реплика человека. Подпись «Саб-агент · <имя> · <состояние>»,
  // тело — человеческая причина без машинного конверта `<task_result>`
  // (исторические записи хранят его целиком — репорт владельца).
  if (isSubagentResumed) {
    const meta = message.metadata ?? {}
    const role = typeof meta.agent_role === 'string' ? meta.agent_role : ''
    const name = role || (typeof message.author === 'string' ? message.author : '')
    const status = typeof meta.resume_status === 'string' ? meta.resume_status : ''
    const stateLabel = status === 'completed'
      ? t('chat.notice.resumeState.completed')
      : status === 'aborted'
        ? t('chat.notice.resumeState.aborted')
        : status === 'failed'
          ? t('chat.notice.resumeState.failed')
          : ''
    const label = [t('chat.notice.subagentResumed'), name, stateLabel]
      .filter(Boolean)
      .join(' · ')
    /**
     * Тело — **выжимка** отчёта ребёнка, без машинной фразы движка.
     *
     * Ядро кладёт в `metadata.i18n.params.summary` компактный текст
     * (`compactText`, первый абзац), а в `content` — тот же текст внутри
     * английского шаблона `Resumed subagent "…" completed. Result:` (он нужен
     * модели). Для человека шаблон лишний, а полный отчёт ребёнка дублировать
     * в ленте родителя нельзя — он живёт в его сессии (репорт владельца).
     * Исторические записи без выжимки — через `serviceBodyText`.
     */
    const i18nParams = (i18nMeta as { params?: Record<string, string> } | undefined)?.params
    const excerpt = typeof i18nParams?.summary === 'string' ? i18nParams.summary.trim() : ''
    const body = excerpt || serviceBodyText(resolveI18nText(i18nMeta, displayContent))
    const childSessionId = typeof meta.child_session_id === 'string' ? meta.child_session_id : ''

    return serviceNoticeEl({
      variant: 'process',
      icon: 'robot-2',
      label,
      testId: 'service-subagent-resumed',
      body: body
        ? <SecretMarkdown content={body} secrets={secrets} sessionId={sessionId} />
        : undefined,
      extraActions: childSessionId ? (
        <button
          type="button"
          onClick={() => openChatTab(childSessionId, name)}
          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[0.6875rem] font-medium text-status-info transition-colors hover:bg-status-info/10"
        >
          <Icon name="external-link" className="size-3" />
          {t('chat.notice.openChildSession')}
        </button>
      ) : undefined,
    })
  }

  // ADR-155 (аддендум): ответ на вопрос получен после восстановления —
  // служебная реплика, которая поднимает ход. Тело — **человеческий** текст
  // (свой ключ), а не машинный конверт `questionanswer.notice`: тот уходит
  // модели и содержит `[ОТВЕТ НА ВОПРОС]`, в ленте это лишний шум.
  if (serviceType === 'question_answer_notice') {
    return serviceNoticeEl({
      variant: 'info',
      label: t('chat.notice.questionAnswerNotice'),
      testId: 'service-question-answer-notice',
      body: (
        <SecretMarkdown
          content={t('chat.notice.questionAnswerNoticeBody')}
          secrets={secrets}
          sessionId={sessionId}
        />
      ),
    })
  }

  // ADR-149: служебное сообщение-продолжение после «Стопа»/падения
  // (`instance-sessions.ts`, автор `System`) — нейтральный системный блок.
  if (isResumeNotice) {
    return serviceNoticeEl({
      variant: 'info',
      label: t('chat.notice.resumeNotice'),
      testId: 'service-resume-notice',
      body: displayContent
        ? <SecretMarkdown content={displayContent} secrets={secrets} sessionId={sessionId} />
        : undefined,
    })
  }

  // ADR-041 × continuation: инструкция модели продолжить ответ, срезанный
  // лимитом вывода, — янтарный блок (это не сбой, а ограничение).
  if (isOutputLimitNotice) {
    return serviceNoticeEl({
      variant: 'warning',
      label: t('chat.notice.outputLimitNotice'),
      testId: 'service-output-limit',
      body: displayContent
        ? <SecretMarkdown content={displayContent} secrets={secrets} sessionId={sessionId} />
        : undefined,
    })
  }

  // ADR-041 × task: диагностика повторного пустого ответа саб-агента — янтарный
  // блок (повтор уже идёт, это пояснение причины).
  if (isEmptyResponseNotice) {
    return serviceNoticeEl({
      variant: 'warning',
      label: t('chat.notice.emptyResponseNotice'),
      testId: 'service-empty-response',
      body: displayContent
        ? <SecretMarkdown content={displayContent} secrets={secrets} sessionId={sessionId} />
        : undefined,
    })
  }

  // ADR-101 §9: результат пайплайна (`author:'Pipeline'`, `metadata.pipeline`) —
  // служебный блок: автор записи не текущий пользователь.
  if (isPipelineResult) {
    const pipelineId = typeof pipelineMeta?.pipelineId === 'string' ? pipelineMeta.pipelineId : ''
    const label = pipelineId
      ? t('chat.notice.pipelineResult', { id: pipelineId })
      : t('chat.notice.pipelineResultAnonymous')

    return serviceNoticeEl({
      variant: 'process',
      label,
      testId: 'service-pipeline-result',
      body: displayContent
        ? <SecretMarkdown content={displayContent} secrets={secrets} sessionId={sessionId} />
        : undefined,
    })
  }

  /**
   * Общий фоллбек служебных записей ядра.
   *
   * Тип из `SERVICE_USER_MESSAGE_TYPES`, для которого выше нет своей ветки
   * рендера, — нейтральный системный блок, а **не** пузырь человека. Это и есть
   * защита от расхождения: новый тип служебной записи в ядре UI получает
   * автоматически (список — единый источник истины в shared).
   *
   * Ветки steer/ephemeral/synthetic сюда осознанно **не** попадают: они тоже
   * служебные по `isServiceUserMessage`, но UI обязан рисовать их пузырями
   * (ADR-104/ADR-126 §14) — поэтому условие только по списку типов.
   */
  if (isUser && serviceType !== undefined && SERVICE_USER_MESSAGE_TYPES.has(serviceType)) {
    const body = serviceBodyText(resolveI18nText(i18nMeta, displayContent))

    return serviceNoticeEl({
      variant: 'info',
      label: t('chat.notice.serviceMessage'),
      testId: 'service-message',
      body: body
        ? <SecretMarkdown content={body} secrets={secrets} sessionId={sessionId} />
        : undefined,
    })
  }

  /**
   * Шапка ответа агента — собирается один раз: место зависит от `disabled`.
   *
   * У выключенного шага пузырь рисуется с `opacity-50 line-through` — маркер
   * «Шаг не отправлен модели» в такой шапке был бы полупрозрачным и нечитаемым,
   * хотя он именно этот шаг и объясняет. Поэтому у `disabled`-сообщения шапка
   * (вместе с маркерами) выносится **над** пузырём; у обычного — остаётся
   * внутри, где всегда и была.
   *
   * То же правило — для **любого** шага, исключённого из контекста
   * (`excludedFromContext`: `disabled` либо `assistant` + `status: 'error'`):
   * шапка (вместе с маркерами «Шаг прерван»/«Шаг не отправлен модели») должна
   * читаться, а не быть зачёркнутой вместе с содержимым.
   */
  const assistantHeaderEl = isAssistant && showHeader ? (
    <MessageHeader
      message={message}
      isSubagent={isSubagent}
      onOriginClick={handleOriginClick}
      processing={headerProcessing}
      // Маркеры сообщения («Шаг не отправлен модели» / «Шаг прерван») —
      // в шапке, сразу после бейджа модели.
      badges={messageBadges}
      expanded={expanded}
      // Часть C репорта: у сегмента без своих `agent_role`/`model` — значения
      // предыдущего сегмента блока (иначе из состояния хода): шапка никогда не
      // остаётся «только точки».
      agentRoleFallback={headerFallback?.agentRole}
      modelFallback={headerFallback?.model}
      // Кнопка «Развернуть» — только у ответа агента; в user-шапку,
      // metaOnly-шапки (Notice/фон/планировщик) и пустой live-сегмент
      // пропс не передаётся.
      onToggleExpand={onToggleExpand ? handleToggleExpand : undefined}
    />
  ) : null
  // Шапка вне пузыря — у шага, исключённого из контекста (чтобы не попасть под
  // `opacity-50 line-through`). Обёртка даёт тот же горизонтальный отступ, что
  // у пузыря, и не даёт шапке прилипнуть к левому краю ленты.
  const headerAboveBubble = !!assistantHeaderEl && excludedFromContext

  return (
    <div className={containerClass} data-message-id={message.id} data-role={message.role}>
      {selectionMode && (
        <div className="flex items-center self-stretch pr-1">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={(e) => {
              const ev = e.nativeEvent as MouseEvent
              handleToggleSelect(ev.shiftKey ?? false)
            }}
            className="size-4 rounded border-border cursor-pointer accent-primary"
          />
        </div>
      )}
      {/*
        Колонка «пояснение + пузырь». В обычном режиме обёртка прозрачна
        (`display: contents`) — раскладку не меняет: пояснение и пузырь
        остаются элементами контейнера сообщения (как раньше были маркеры с
        пузырём). В режиме выделения контейнер — `flex-row` (чекбокс + тело),
        поэтому тело становится своей колонкой — как у служебных блоков.
      */}
      <div className={selectionMode ? 'flex min-w-0 flex-1 flex-col items-start' : 'contents'}>
        {/*
          Фоллбек маркеров: шапки нет (сегмент без `showHeader` — шапку рисует
          первый сегмент блока хода) — маркеры остаются строкой над пузырём,
          как было. Строка — **вне** пузыря осознанно: у `disabled` пузыря
          `opacity-50 line-through`, а здесь лежит маркер починки шага — тот
          самый, что показывается как раз у выключенного шага.
        */}
        {!showBadgesInHeader && messageBadges && (
          <div className="mb-1 flex flex-wrap items-center gap-1 self-start">
            {repairedBadge}
            {interruptedBadge}
          </div>
        )}

        {headerAboveBubble && (
          <div className="w-full min-w-0 px-1">{assistantHeaderEl}</div>
        )}

        {/*
          `data-excluded-from-context` — шов для зачёркивания **потомков**:
          `text-decoration` с пузыря не проходит в flex/grid-контейнеры карточек
          инструментов (`ToolCallPart`/`ReasoningBlock`), а они тоже не уходят
          модели. Правило — в `styles/index.css` (`[data-excluded-from-context] *`).
        */}
        <div
          className={bubbleClass}
          data-bubble=""
          {...(excludedFromContext ? { 'data-excluded-from-context': 'true' } : {})}
        >
          {/*
            ADR-104: маркер **прерывания** хода (`metadata.interrupt`) — оставлен.
            Маркера «вмешательство в ход» (`metadata.steer`) больше нет: реплика,
            вклинившаяся в ход, рисуется обычным пузырём ( ADR-118 §4).
            Это маркер **user**-реплики — шапки у неё нет, место не менялось.
          */}
          {isInterruptSteer && (
            <span
              data-testid="message-interrupt-marker"
              className="mb-1 inline-flex items-center gap-1 self-end rounded-sm bg-primary/10 px-1.5 py-0.5 text-[11px] leading-4 text-primary"
              title={t('chat.steer.interruptMarker')}
            >
              <Icon name="stop" className="size-3" />
              {t('chat.steer.interruptMarker')}
            </span>
          )}

          {!headerAboveBubble && assistantHeaderEl}

          {partsContentEl}

          {isUser && (
            <MessageHeader
              message={message}
              isSubagent={isSubagent}
              onOriginClick={handleOriginClick}
              processing={pending?.status === 'processing'}
            />
          )}

          {hasAttachments && sessionId && (
            <MessageAttachments sessionId={sessionId} parts={messageParts} />
          )}

          {displayContent && (
            isUser ? (
              <SecretUserMarkdown
                content={displayContent}
                secrets={secrets}
                sessionId={sessionId}
                agents={agents}
                mode={userMessageMarkdown}
                mediaPlaceholders={mediaPlaceholders}
              />
            ) : isInfo && (message.metadata as Record<string, unknown>)?.type === 'session_reference' ? (
              <SessionReferenceCard
                sessionId={String((message.metadata as Record<string, unknown>)?.session_id || '')}
                content={displayContent}
                metadata={message.metadata as Record<string, unknown> | undefined}
              />
            ) : (
              <SecretMarkdown
                content={resolveI18nText(i18nMeta, displayContent)}
                secrets={secrets}
                sessionId={sessionId}
                streaming={isLive}
                agents={agents}
                highlightMentions
              />
            )
          )}

          {/*
            Автоповтор хода: у assistant — внизу ответа последнего сегмента
            хода; у user — под репликой, пока контент хода не начался (якорь
            выбирает `MessageList`: `segmentRetry` / `retryById`).
          */}
          {serviceSummaryEl}

          {showRetry && retry && (
            <RetryStatus retry={retry} onRetryNow={onRetryNow} onCancelRetry={onCancelRetry} />
          )}

          {/*
            ADR-118 §1/§5: live-статистика и «В фон» (ADR-111 §detach) — в
            **конце** содержимого сегмента. Точек-индикатора в теле больше нет:
            «идёт» показывают точки в шапке последнего сегмента хода.
          */}
          {isLive && (
            <div className="mt-1 flex flex-wrap items-center gap-1 self-start text-[11px] text-muted-foreground">
              {liveSegments.length > 0 && (
                <StatsPopoverButton>
                  <span className="flex flex-nowrap items-center gap-1 whitespace-nowrap" data-testid="live-stats">
                    {liveSegments.map((segment, i) => (
                      <Fragment key={segment}>
                        {i > 0 && <span aria-hidden="true">·</span>}
                        <span>{segment}</span>
                      </Fragment>
                    ))}
                  </span>
                </StatsPopoverButton>
              )}
              {canDetach && (
                <button
                  type="button"
                  onClick={handleBackground}
                  disabled={detaching}
                  title={t('chat.background.hint')}
                  aria-label={t('chat.background.move')}
                  className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-interactive-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
                >
                  <Icon name="download" className="size-3" />
                  {t('chat.background.move')}
                </button>
              )}
            </div>
          )}

          {actionsVisible && (
            <MessageActions
              messageId={message.id}
              role={message.role}
              disabled={message.disabled}
              pinned={message.pinned}
              canRetry={canRetry}
              hasDebug={hasDebug}
              debugActive={debugActive}
              readOnly={readOnly}
              hasStats={showStats}
              // ADR-070 §2.6: статистика ответа — в поповере по кнопке (единый путь).
              statsContent={<MessageStats message={statsSourceMessage ?? message} />}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
            />
          )}
        </div>
      </div>
    </div>
  )
}

function SessionReferenceCard({
  sessionId,
  content,
  metadata,
}: {
  sessionId: string
  content: string
  metadata?: Record<string, unknown>
}) {
  const activeTab = useUIStore((s) => {
    const tab = s.centerTabs.find((t) => t.id === s.activeCenterTabId)
    return tab
  })
  const currentSessionId = (activeTab?.data?.sessionId as string) || ''
  const openTab = useUIStore((s) => s.openTab)

  const label = (metadata?.label as string) || undefined
  const sourceSessionName = (metadata?.sourceSessionName as string) || undefined
  const messageRange =
    (metadata?.messageRange as [number, number]) ||
    (metadata?.range as [number, number]) ||
    undefined
  const autoSummary =
    (metadata?.autoSummary as string) ||
    (metadata?.auto_summary as string) ||
    undefined

  const displayName = label || sourceSessionName || sessionId.slice(0, 8)
  const shortId = sessionId.slice(0, 8)

  const handleOpen = () => {
    if (!sessionId) return
    openTab({
      id: `chat-${sessionId}`,
      type: 'chat' as const,
      title: displayName,
      data: { sessionId },
    })
  }

  const handleRemove = async () => {
    if (!currentSessionId || !sessionId) return
    try {
      await synthApi.removeSessionReference(currentSessionId, sessionId)
      const result = await synthApi.getSessionMessages(currentSessionId, { limit: MESSAGES_PAGE_LIMIT })
      // Снимок — страница истории: мерж с живым состоянием (не `setMessages`),
      // иначе догруженные старые страницы ленты терялись бы.
      applyHistoryPage(currentSessionId, result)
    } catch {
      // ignore
    }
  }

  return (
    <div className="flex flex-col gap-2 p-3 rounded-lg bg-status-info/5 border border-status-info/15 text-xs">
      {/* Заголовок с иконкой и названием */}
      <div className="flex items-center gap-2">
        <Icon name="link" className="h-4 w-4 text-status-info shrink-0" />
        <span className="font-medium text-status-info truncate">
          {displayName}
        </span>
        {displayName !== shortId && (
          <span className="text-muted-foreground font-mono text-[0.625rem] shrink-0">{shortId}</span>
        )}
      </div>

      {/* Мета-информация: диапазон, авто-саммари */}
      {(messageRange || autoSummary) && (
        <div className="text-muted-foreground space-y-0.5">
          {messageRange && (
            <div>Сообщения {messageRange[0]}–{messageRange[1]}</div>
          )}
          {autoSummary && <p className="line-clamp-3">{autoSummary}</p>}
        </div>
      )}

      {/* Контент (если передан) */}
      {content && <MarkdownContent content={content} />}

      {/* Кнопки действий */}
      <div className="flex gap-2">
        <button
          onClick={handleOpen}
          className="inline-flex items-center gap-1 px-2 py-1 rounded text-[0.6875rem] font-medium text-status-info hover:bg-status-info/10 transition-colors"
        >
          <Icon name="external-link" className="h-3 w-3" />
          Открыть сессию
        </button>
        {currentSessionId && (
          <button
            onClick={handleRemove}
            className="inline-flex items-center gap-1 px-2 py-1 rounded text-[0.6875rem] text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
          >
            <Icon name="close" className="h-3 w-3" />
            Удалить
          </button>
        )}
      </div>
    </div>
  )
}

export const ChatMessage = memo(ChatMessageInner);
