import { Fragment, useRef, useCallback, useState, useEffect, useLayoutEffect, useMemo, type ComponentProps } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ChatMessage, type PendingStreamStatus } from './ChatMessage'
import { ScrollToBottomButton } from './ScrollToBottomButton'
import { TerminalFloatingButton } from './TerminalFloatingButton'
import { ScrollableOverlay } from '../ui/ScrollableOverlay'
import { cn } from '@/lib/utils'
import { isLlmFailureMessage, isVisibleMessage } from './messageVisibility'
import { hasMediaParts } from './attachments/MessageAttachments'
import { hasMessageStats } from './MessageStats'
import { turnHasContent } from '@/lib/messageParts'
import {
  hasVisibleBoundary,
  segmentHasStats,
  type SegmentVisibilityInput,
} from '@/lib/segmentContent'
import {
  sortMessagesByOrd,
  useChatStore,
  type ActiveTurn,
  type MessageData,
  type StreamRetry,
} from '@/stores/chatStore'
import { useUIStore } from '@/stores/useUIStore'
import { useBackClose } from '@/hooks/useBackClose'
import { useI18n } from '@/lib/i18n'
import { readChatScroll } from '@/lib/chatScrollMemory'
import { useStickToBottom } from '@/hooks/useStickToBottom'

/**
 * Группа сообщений ленты (ADR-118 §1): **сегменты одного визуального блока**
 * склеиваются в одну группу — заголовок (агент/модель) рисуется только у
 * первого сегмента, между сегментами нет вертикального зазора.
 *
 * Граница блока — **реплика человека**, а не `turn_id` (репорт владельца):
 * автоповтор и продолжение после сбоя открывают **новый** ход, и по прежнему
 * правилу («склеиваем только при равном `turn_id`») каждый ретрай разваливал
 * один ответ на отдельные блоки — своя шапка (агент·модель·время) и свой ряд
 * действий у каждого прогона.
 */
export interface MessageGroup {
  /** Стабильный ключ группы (для React/виртуализатора). */
  key: string
  /** **Первый** ход группы; `null` — сообщение вне хода (user/системное). */
  turnId: string | null
  /**
   * **Все** ходы группы, по порядку появления (без повторов).
   *
   * Цепь ответа пересекает границу хода: ретрай/продолжение после сбоя
   * начинают новый `turn_id`, оставаясь тем же ответом. Счётчики сводки
   * скрытых шагов агрегируются по этому списку (`serviceCountsByGroup`).
   */
  turnIds: string[]
  messages: MessageData[]
}

/** Счётчики «скрытых» шагов хода для сводки компактной плотности. */
export interface ServiceCounts {
  tools: number
  reasoning: number
}

/**
 * Служебная запись о продолжении хода после рестарта инстанса
 * (`metadata.type === 'restart_resumed'`, role `info`).
 *
 * Ядро пишет её в **хвост** истории (`appendMessage`), поэтому в одиночку она
 * вставала последней строкой ленты и висела там, пока ход не начинал писать.
 * Правильное место — строка внутри блока **своего** хода (часть E репорта).
 */
export function isRestartResumedNotice(msg: MessageData): boolean {
  return msg.role === 'info' && msg.metadata?.type === 'restart_resumed'
}

/**
 * Сообщение — **сегмент цепи ответа**?
 *
 * Цепь — соседние не-user сообщения одного визуального блока: сегменты ответа
 * агента и служебная строка хода (`restart_resumed`). Реплика с
 * `role: 'user'` любого вида (человек, уведомление фона, таймер, планировщик)
 * — граница цепи, через неё блоки не склеиваются (осознанный регресс-барьер).
 * Локальный ответ системной команды (`metadata.command === true`) — свой
 * компонент (`CommandMessage`), в цепь не входит.
 */
function isChainSegment(msg: MessageData): boolean {
  if (isRestartResumedNotice(msg)) return true
  if (msg.metadata?.command === true) return false
  return msg.role === 'assistant'
}

/**
 * Сгруппировать сообщения в визуальные блоки ленты.
 *
 * - порядок — по `ord` (`sortMessagesByOrd`): при равном `ord` — тай-брейк по
 *   `id`; если `ord` есть только у одной стороны — незаписанная идёт после,
 *   когда её время клиентское (или его нет), иначе — по серверному
 *   `created_at` (позиционный `index` с `ord` не смешивается);
 * - граница блока — **реплика с `role: 'user'`** (человек, уведомление фона,
 *   таймер, планировщик) и локальный ответ системной команды; соседние
 *   сегменты цепи склеиваются **независимо от `turn_id`** — ретрай и
 *   продолжение после сбоя дают новый ход, но остаются тем же ответом
 *   (репорт владельца: каждый ретрай добавлял шапку и ряд действий);
 * - сообщения без `turn_id` (legacy-история, где ход ещё не писался) друг с
 *   другом не склеиваются — как и раньше.
 */
export function groupMessagesByTurn(messages: MessageData[]): MessageGroup[] {
  const groups: MessageGroup[] = []
  let current: MessageGroup | null = null

  for (const msg of sortMessagesByOrd(messages)) {
    const turnId = msg.turn_id ?? null
    const prev = current?.messages[current.messages.length - 1]
    // Цепь: оба соседа — сегменты ответа, и хотя бы у одного есть ход.
    const joinsChain =
      current !== null &&
      prev !== undefined &&
      isChainSegment(prev) &&
      isChainSegment(msg) &&
      (turnId !== null || (prev.turn_id ?? null) !== null)

    if (joinsChain && current) {
      current.messages.push(msg)
      if (turnId !== null && !current.turnIds.includes(turnId)) current.turnIds.push(turnId)
      continue
    }

    current = {
      key: `${turnId ? `turn:${turnId}` : 'msg'}:${msg.id ?? msg.index}`,
      turnId,
      turnIds: turnId ? [turnId] : [],
      messages: [msg],
    }
    groups.push(current)
  }

  return groups
}

interface MessageListProps {
  messages: MessageData[]
  /**
   * ADR-118 §1: активный ход сессии (`turnBySession`) — границы группировки и
   * источник статуса «идёт обработка» у user-реплики.
   */
  turn?: ActiveTurn | null
  /** Сессия — для URL вложений сообщений (ADR-115). */
  sessionId?: string
  /** Проект сессии — для плавающей кнопки «Терминал» (PROP-132). */
  projectId?: string
  onCopy: (msg: MessageData) => void
  onToggle: (msg: MessageData) => void
  onPin: (msg: MessageData) => void
  /** ADR-118 §10: pin на контейнере хода — все сегменты группы. */
  onPinTurn?: (segments: MessageData[]) => void
  onDelete: (msg: MessageData) => void
  onRetry: (msg: MessageData) => void
  onDebug: (msg: MessageData) => void
  onFork: (msg: MessageData) => void
  readOnly?: boolean
  /** true если сессия — дочерняя (сабагент) */
  isSubagent?: boolean
  selectionMode?: boolean
  /** ADR-118 §7: выделение адресуется по `id` сообщения (индекс нестабилен). */
  selectedIds?: Set<string>
  onToggleSelect?: (messageId: string, shiftKey: boolean) => void
  onSelectRange?: (fromMessageId: string, toMessageId: string) => void
  /** Статус повторной попытки (stream.retry) — показываем вместо «крутилки» */
  retry?: StreamRetry | null
  onRetryNow?: () => void
  onCancelRetry?: () => void
  /**
   * Есть ли сообщения **старше** загруженной страницы истории (пагинация
   * `GET /sessions/:id/messages`). Пока флаг снят — над лентой рисуется кнопка
   * «Загрузить старые».
   */
  hasOlder?: boolean
  /** Догрузка старой страницы (обработчик владельца данных — `ChatTab`). */
  onLoadOlder?: () => void | Promise<void>
}

const VIRTUALIZE_THRESHOLD = 30
const OVERSCAN = 30

/**
 * Предел кадров, отведённых на восстановление позиции после смены сессии.
 *
 * Лента меряется асинхронно (виртуализатор считает высоты шагов, markdown и
 * шрифты догружаются), поэтому позицию доводим кадрами, а не одним выстрелом;
 * бюджет — страховка от бесконечного цикла. Дальше позицию держит обычный
 * автоскролл вниз (если прокрутка была к нему «приклеена»).
 */
const SCROLL_RESTORE_MAX_FRAMES = 30

/**
 * ADR-118 §1: «пузырьными» классами рисует группа-ход из нескольких сегментов —
 * её сегменты идут с `bare` (только типографика, без собственной карточки).
 * Значения совпадают с assistant-пузырём `ChatMessage`.
 */
const TURN_BLOCK_CLASS =
  'group flex w-full max-w-[85%] flex-col items-start rounded-lg px-4 py-3 bg-card border border-border/50 text-foreground rounded-bl-sm'

/**
 * Тот же блок хода, но **развёрнутый** на всю ширину области чата (рендерится
 * только в развёрнутой панели — `message-expanded-pane`).
 *
 * Отдельная готовая строка классов, а не наложение `max-w-[85%]` + `max-w-full`:
 * порядок правил в сгенерированном CSS не гарантирует победу `max-w-full`.
 */
const TURN_BLOCK_CLASS_EXPANDED =
  'group flex w-full max-w-full flex-col items-start rounded-lg px-4 py-3 bg-card border border-border/50 text-foreground rounded-bl-sm'

/** Поля ввода со своим поведением `Esc` — панель ответа их не перехватывает. */
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

/** Сегмент, который обычно рисует собственный пузырь (assistant без системной команды). */
function isBubbleSegment(msg: MessageData): boolean {
  // Служебная строка `restart_resumed` — тоже сегмент блока (часть E репорта):
  // внутри группы она рендерится компактной строкой, а не отдельным `Notice`.
  if (isRestartResumedNotice(msg)) return true
  return msg.role === 'assistant' && msg.metadata?.command !== true
}

/**
 * Группа рендерится **одним** блоком-пузырём, если в ней больше одного сегмента
 * и все они — assistant-шаги (user-реплики в группы не склеиваются по построению,
 * а служебные `Notice`-сообщения блок не образуют).
 */
function isTurnBlock(group: MessageGroup): boolean {
  return group.messages.length > 1 && group.messages.every(isBubbleSegment)
}

/**
 * Ключ сообщения для адресации (ADR-118 §7) — `id`; у legacy-сообщений без
 * `id` — позиционный индекс (иначе статус «обработка» к ним не привязать).
 */
function messageKeyOf(msg: MessageData): string {
  return msg.id ?? `idx:${msg.index}`
}

/**
 * Реплика **человека** (не служебная).
 *
 * Плашка «обработка»/«повтор» должна быть у реплики пользователя. Но
 * служебные сообщения тоже приходят с `role: 'user'` и рисуются как
 * `Notice` (без плашки): уведомление о фоне
 * (`metadata.type === 'background_run_result'`), сообщения шедулера, вложение
 * тула (`metadata.source === 'tool-attachment'`) и системные команды. Если
 * такая реплика оказывалась последней, плашка уезжала на неё, а индикатор
 * работы хода пропадал.
 */
function isHumanReply(msg: MessageData): boolean {
  const meta = msg.metadata
  if (!meta) return true
  if (meta.type === 'background_run_result') return false
  if (meta.state === true) return false
  if (meta.commandPrompt === true) return false
  if (meta.scheduler) return false
  // PROP-141 (Часть B): срабатывание таймера/будильника — системный блок,
  // а не реплика человека.
  if (meta.type === 'timer_fired') return false
  // PROP-141 (Часть D): уведомление о переносе сессии — системный блок,
  // а не реплика человека.
  if (meta.type === 'session_moved') return false
  if (msg.author === 'Scheduler') return false
  // ADR-115: вложение тула — не реплика человека (служебный блок).
  if (meta.source === 'tool-attachment') return false
  return true
}

/**
 * Последняя **человеческая** user-реплика **перед цепью ответа** активного
 * хода — **единый** якорь для плашек у реплики: «обработка» (`pendingById`) и
 * автоповтор (`retryById`).
 *
 * Равенства `turn_id` осознанно **нет** (репорт владельца): автоповтор
 * открывает **новый** ход, а реплика остаётся с прежним `turn_id` — прежняя
 * проверка возвращала `null`, и плашка «Повтор N/M» исчезала совсем. Смысл
 * якоря — «реплика, с которой начался этот ответ», а не совпадение id.
 *
 * - цепи ответа ещё нет (ошибка провайдера до первого сегмента) — якорь
 *   последняя человеческая реплика;
 * - иначе — последняя человеческая реплика **до** первого сегмента активного
 *   хода (уведомления фона и прочие служебные `role:'user'` не в счёт);
 * - реплики **после** цепи не берём: они относятся к следующему запросу;
 * - ADR-118 §7: адресация — по `id` сообщения (индекс нестабилен).
 */
function lastHumanReplyBeforeTurn(
  messages: MessageData[],
  turn: ActiveTurn | null | undefined,
): MessageData | null {
  const lastHumanReply = (): MessageData | null => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (m.role === 'user' && isHumanReply(m)) return m
    }
    return null
  }
  const turnId = turn?.turnId
  const messageId = turn?.messageId
  if (!turnId && !messageId) return lastHumanReply()
  // Начало цепи ответа — первый assistant-сегмент активного хода (пустой живой
  // сегмент шага — тоже сегмент, он в ленте есть).
  let chainStart = -1
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role !== 'assistant') continue
    if ((!!turnId && m.turn_id === turnId) || (!!messageId && m.id === messageId)) {
      chainStart = i
      break
    }
  }
  if (chainStart < 0) return lastHumanReply()
  for (let i = chainStart - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'user' && isHumanReply(m)) return m
  }
  return null
}

/**
 * Пузырь ответа хода уже в видимой ленте? (ADR-118 §1, новая UX-модель
 * индикатора: «идёт» живёт ровно в одном месте.)
 *
 * Пока assistant-сообщения текущего хода в ленте нет, точки «обработка»
 * остаются у последней человеческой user-реплики; как только пузырь ответа
 * появился (assistant-сообщение с `turn_id` хода — в т.ч. пустой живой сегмент
 * шага до первого токена), точки у реплики гаснут и остаются только в шапке
 * последнего блока хода (`headerProcessing`). Принадлежность хода — как у
 * `turnHasContent`: по `turn_id` либо по `id` сообщения шага (восстановленный
 * ход, где live-сообщение адресуется по `messageId`).
 */
function turnAnswerPresent(
  messages: MessageData[],
  turn: ActiveTurn | null | undefined,
): boolean {
  const turnId = turn?.turnId
  const messageId = turn?.messageId
  if (turnId == null && messageId == null) return false
  return messages.some((m) => {
    if (m.role !== 'assistant') return false
    if (turnId != null && m.turn_id === turnId) return true
    return messageId != null && m.id === messageId
  })
}

/**
 * Статус «идёт обработка» у последней user-реплики, пока в ходе ещё нет живого
 * сообщения (первой дельты). Возвращает `null` — статус не показываем.
 */
function computePendingStatus(
  turn: ActiveTurn | null | undefined,
): PendingStreamStatus | null {
  if (!turn || turn.status !== 'streaming') return null
  return { status: 'processing' }
}

export function MessageList({
  messages,
  turn,
  sessionId,
  onCopy,
  onToggle,
  onPin,
  onPinTurn,
  onDelete,
  onRetry,
  onDebug,
  onFork,
  readOnly,
  isSubagent,
  selectionMode,
  selectedIds,
  onToggleSelect,
  onSelectRange,
  retry,
  onRetryNow,
  onCancelRetry,
  hasOlder,
  onLoadOlder,
  projectId,
}: MessageListProps) {
  const { t } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const chatZoneRef = useRef<HTMLDivElement>(null)
  const [btnLeft, setBtnLeft] = useState<number | null>(null)
  const lastClickedRef = useRef<string | null>(null)
  /**
   * Идёт восстановление позиции после монтирования/смены сессии.
   *
   * Пока флаг поднят, автоскролл вниз не вмешивается: пассивный эффект
   * автоскролла может быть выполнен с **устаревшим** `autoScroll` (состояние
   * ещё от предыдущей сессии), и без этого флага он утаскивал бы ленту вниз
   * поверх восстанавливаемой позиции. Тот же флаг уважает коррекция высоты
   * (`useStickToBottom`).
   */
  const restoringRef = useRef(false)

  /**
   * «Приклеен к низу», кнопка «вниз», затенение краёв и память позиции —
   * **единый шов** `useStickToBottom`: высоту контента видит `ResizeObserver`,
   * пороги терпимы к дробным пикселям масштаба UI, состояние пересчитывается
   * сразу после коррекции (а не только по событию `scroll`).
   */
  const {
    autoScroll,
    setAutoScroll,
    showScrollBtn,
    handleScroll,
    scrollToBottom,
    syncScrollState,
    observeContent,
  } = useStickToBottom({ scrollRef, sessionId, restoringRef })

  /**
   * Колбэк-ref контента ленты. Один узел нужен двум потребителям: наблюдение за
   * высотой (`observeContent`) и расчёт позиции кнопки «вниз» (`btnLeft`).
   */
  const zoneRef = useCallback(
    (node: HTMLDivElement | null) => {
      chatZoneRef.current = node
      observeContent(node)
    },
    [observeContent],
  )

  /**
   * Развёрнутый ответ агента (ключ `MessageGroup.key`, `null` — свёрнуто).
   *
   * Панель одна: разворот другой группы заменяет текущую, повторный клик по
   * той же (кнопка в панели) — закрывает. Пока панель открыта, **лента не
   * рендерится** — панель её заменяет (DOM не дублируется). Состояние живёт
   * в `useUIStore` и персистится (`expandedChatGroup`).
   */
  const expandedGroupKey = useUIStore((s) => s.expandedChatGroup)
  /** Позиция прокрутки ленты до разворота — восстанавливается после закрытия. */
  const savedScrollTopRef = useRef<number | null>(null)
  /** Сегмент, из которого открыли панель, — для возврата фокуса после закрытия. */
  const focusReturnIdRef = useRef<string | null>(null)

  /**
   * Закрыть панель. Стабильная ссылка: используется и тумблером, и `Esc`.
   * Закрытие — тумблер того же ключа в сторе (отдельного set-экшена нет).
   */
  const closeExpanded = useCallback(() => {
    const current = useUIStore.getState().expandedChatGroup
    if (current !== null) useUIStore.getState().toggleChatExpanded(current)
  }, [])

  // Кнопка «назад» закрывает развёрнутый ответ (это оверлей поверх ленты).
  useBackClose(expandedGroupKey !== null, closeExpanded)

  /**
   * Тумблер разворота группы. Стабильная ссылка (`useCallback`): пропсы
   * `onToggleExpand`/`expandKey` в `ChatMessage` не должны быть новыми на каждом
   * рендере списка, иначе слетает `React.memo(ChatMessage)`
   * (`ChatMessage.memo.test.tsx`).
   */
  const toggleGroupExpanded = useCallback(
    (key: string) => {
      // Предыдущее значение берём из стора: колбэк стабилен и не видит state.
      const current = useUIStore.getState().expandedChatGroup
      if (current === key) {
        closeExpanded()
        return
      }
      // Первый разворот — запомнить прокрутку ленты, пока она ещё в DOM.
      if (current === null) {
        savedScrollTopRef.current = scrollRef.current?.scrollTop ?? null
      }
      useUIStore.getState().toggleChatExpanded(key)
    },
    [closeExpanded],
  )

  /**
   * Раскрытые человеком сводки скрытых шагов прошлых ходов (компактная
   * плотность). Состояние персистится (`revealedServiceGroups`, массив — `Set`
   * в JSON не сериализуется), ключ — `MessageGroup.key`. Стабильная ссылка
   * (`useCallback`) — иначе слетит `React.memo(ChatMessage)`.
   */
  const revealedServiceGroups = useUIStore((s) => s.revealedServiceGroups)
  const revealedServiceSet = useMemo(() => new Set(revealedServiceGroups), [revealedServiceGroups])

  const toggleServiceExpanded = useCallback((key: string) => {
    useUIStore.getState().toggleServiceRevealed(key)
  }, [])

  const chatDensity = useUIStore((s) => s.chatDensity)
  const chatViewMode = useUIStore((s) => s.chatViewMode)

  // Кнопка «Вниз»: чуть правее правой границы зоны чата; если места справа нет — внутрь зоны.
  useEffect(() => {
    const container = containerRef.current
    const zone = chatZoneRef.current
    if (!container || !zone) return

    const update = () => {
      const cw = container.clientWidth
      const zw = zone.clientWidth
      const zoneRight = (cw - zw) / 2 + zw
      const btnW = 36
      const gap = 8
      setBtnLeft(cw - zoneRight >= btnW + gap ? zoneRight + gap : cw - btnW - gap)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(container)
    ro.observe(zone)
    return () => ro.disconnect()
  }, [])

  /**
   * Карта живых частей сессии (ADR-118 §5) — **один** селектор на список.
   *
   * По ней предикат видимости (`hasVisibleBoundary`) видит тот же контент шага,
   * что и рендер (`ChatMessage` берёт части из того же `partsBySession`). Хуки
   * внутри маппинга групп/сегментов недопустимы — читаем один раз здесь и
   * пробрасываем вниз.
   */
  const livePartsByMessage = useChatStore((s) =>
    sessionId ? s.partsBySession[sessionId] : undefined,
  )

  /**
   * Есть ли в сессии хоть одно assistant-сообщение со статистикой — вход
   * флага `showStats` (`segmentHasStats`). В `ChatMessage` тот же флаг считается
   * по `messagesBySession`, т.е. по этому же списку сообщений.
   */
  const sessionHasStats = useMemo(
    () => messages.some((m) => m.role === 'assistant' && hasMessageStats(m)),
    [messages],
  )

  // Служебные сообщения tool-chain (metadata.tool_chain === true) не рендерятся
  // отдельными пузырями — их визуальное представление уже в сообщениях шагов
  // хода (части, вызовы инструментов, рассуждения — ADR-118 §1). Durable
  // state-сообщения режима/плана/todo (ADR-070 §2.8) тоже скрыты в UI.
  //
  // Терминальная ошибка **основной** сессии в ленте не показывается (решение
  // владельца 2026-11-06): новые ошибки сообщением не сохраняются, а legacy-
  // записи отсекает `isLlmFailureMessage`. Фильтр — **до** группировки по ходу,
  // иначе скрытый сегмент оставлял бы пустой блок хода/разделитель. У дочерней
  // сессии (`isSubagent`) ошибка остаётся: ребёнок рисует её системным
  // сообщением `role: 'error'`.
  const visibleMessages = useMemo(
    () => messages.filter(
      (m) => (isSubagent === true || !isLlmFailureMessage(m)) && isVisibleMessage(m),
    ),
    [messages, isSubagent],
  )
  /**
   * Лента в порядке ленты (`ord`): и группировка, и якоря плашек ищут соседей
   * по **видимому** порядку, а не по порядку массива из стора.
   */
  const sortedMessages = useMemo(() => sortMessagesByOrd(visibleMessages), [visibleMessages])
  /** Группы-блоки (ADR-118 §1) — единица рендера и виртуализации. */
  const groups = useMemo(() => groupMessagesByTurn(sortedMessages), [sortedMessages])

  /**
   * Развёрнутая группа. Если её больше нет в ленте (новый ход, очистка) —
   * `null`: рендерится обычная лента, а состояние сбрасывает эффект ниже.
   */
  const expandedGroup = useMemo(
    () => (expandedGroupKey ? (groups.find((group) => group.key === expandedGroupKey) ?? null) : null),
    [groups, expandedGroupKey],
  )

  // Группа исчезла из ленты — `pruneChatViewState` снимает разворот и лишние
  // раскрытые сводки (иначе панель «залипла» бы на несуществующем ходе).
  // Пустую ленту не пруним: при загрузке `groups` пуст, а сохранённое состояние
  // должно дождаться настоящего состава.
  useEffect(() => {
    if (groups.length === 0) return
    useUIStore.getState().pruneChatViewState(groups.map((group) => group.key))
  }, [groups])

  // Сегмент текущей панели — чтобы вернуть фокус на его кнопку разворота.
  useEffect(() => {
    if (expandedGroup) focusReturnIdRef.current = expandedGroup.messages[0]?.id ?? null
  }, [expandedGroup])

  /**
   * Возврат из панели: лента отрисована заново (новый DOM) — восстанавливаем
   * прокрутку и фокус на кнопке разворота того же ответа.
   */
  const prevExpandedKeyRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    const wasOpen = prevExpandedKeyRef.current !== null
    prevExpandedKeyRef.current = expandedGroupKey
    if (!wasOpen || expandedGroupKey !== null) return

    const top = savedScrollTopRef.current
    savedScrollTopRef.current = null
    if (top != null) {
      if (scrollRef.current) scrollRef.current.scrollTop = top
      // Виртуализатор мог ещё не перемерить элементы — доводим позицию кадром позже.
      requestAnimationFrame(() => {
        if (scrollRef.current && Math.abs(scrollRef.current.scrollTop - top) > 1) {
          scrollRef.current.scrollTop = top
        }
      })
    }

    const messageId = focusReturnIdRef.current
    focusReturnIdRef.current = null
    if (!messageId) return
    const button = containerRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${messageId}"] [data-testid="message-expand"]`,
    )
    button?.focus()
  }, [expandedGroupKey])

  // `Esc` закрывает панель — только пока она открыта и только если фокус не в
  // поле ввода (там `Esc` свой: снять ввод/автодополнение).
  useEffect(() => {
    if (!expandedGroup) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || EDITABLE_TAGS.has(target.tagName))) return
      event.preventDefault()
      closeExpanded()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [expandedGroup, closeExpanded])

  /**
   * Счётчики скрытых шагов **группы** — сумма по всем ходам цепи
   * (`group.turnIds`): ретрай/продолжение после сбоя дают новый `turn_id`, а
   * строка-сводка у блока одна. Источник — части сообщения (`tool_use`,
   * `reasoning`); фоллбек — DTO-поля `tool_calls`/`reasoning_blocks`.
   */
  const serviceCountsByGroup = useMemo(() => {
    const byTurn = new Map<string, ServiceCounts>()
    for (const msg of sortedMessages) {
      if (!msg.turn_id) continue
      const parts = Array.isArray(msg.parts) ? msg.parts : []
      let tools = 0
      let reasoning = 0
      for (const part of parts) {
        if (part?.type === 'tool_use') tools += 1
        else if (part?.type === 'reasoning') reasoning += 1
      }
      if (tools === 0) tools = msg.tool_calls?.length ?? 0
      if (reasoning === 0) {
        reasoning = msg.reasoning_blocks?.length ?? (msg.reasoning ? 1 : 0)
      }
      if (tools === 0 && reasoning === 0) continue
      const acc = byTurn.get(msg.turn_id) ?? { tools: 0, reasoning: 0 }
      acc.tools += tools
      acc.reasoning += reasoning
      byTurn.set(msg.turn_id, acc)
    }
    const byGroup = new Map<string, ServiceCounts>()
    for (const group of groups) {
      let tools = 0
      let reasoning = 0
      for (const turnId of group.turnIds) {
        const counts = byTurn.get(turnId)
        if (!counts) continue
        tools += counts.tools
        reasoning += counts.reasoning
      }
      if (tools === 0 && reasoning === 0) continue
      byGroup.set(group.key, { tools, reasoning })
    }
    return byGroup
  }, [sortedMessages, groups])

  /**
   * Блок, в котором живёт **активный ход** (последний по ленте) — его шапка
   * несёт точки «идёт» (`headerProcessing`).
   *
   * Смысл — «блок», а не «ход»: цепь может содержать несколько ходов
   * (ретраи), и точки должны стоять в шапке того блока, где ход виден.
   */
  const activeTurnBlockKey = useMemo(() => {
    const turnId = turn?.turnId
    if (!turnId) return null
    let key: string | null = null
    for (const group of groups) {
      if (group.turnIds.includes(turnId)) key = group.key
    }
    return key
  }, [groups, turn?.turnId])

  /**
   * Сегмент-якорь плашки автоповтора **после** начала контента (часть B
   * репорта): нижний сегмент блока активного хода.
   *
   * Прежний якорь требовал `assistant`-сегмент **с `id`**, а после ретрая новым
   * последним сегментом становится **пустой** живой сегмент нового хода — его
   * надо рисовать (хотя бы с плашкой). Приоритет — последний `assistant`-сегмент
   * блока (в нём живёт тело и ряд действий), фоллбек — последний сегмент.
   */
  const retryAnchorKey = useMemo(() => {
    if (!activeTurnBlockKey) return null
    const group = groups.find((g) => g.key === activeTurnBlockKey)
    if (!group || group.messages.length === 0) return null
    for (let i = group.messages.length - 1; i >= 0; i--) {
      const msg = group.messages[i]!
      if (msg.role === 'assistant') return messageKeyOf(msg)
    }
    return messageKeyOf(group.messages[group.messages.length - 1]!)
  }, [groups, activeTurnBlockKey])

  /**
   * ADR-118 §5: контент хода уже начался? — **единый предикат**
   * (`turnHasContent`): флаг `contentStarted` хода либо непустой контент
   * assistant-сообщения хода (для восстановленного после перезагрузки хода).
   *
   * Предикат остаётся для якоря автоповтора (`retryById`, ниже) и
   * восстановления хода: плашка «Повтор N/M» живёт у реплики, пока контент
   * хода не начался (assistant-сегмента-якоря в ленте ещё нет). Гейт точек
   * «обработка» у реплики — НЕ этот предикат, а `turnAnswerPresent` (пузырь
   * ответа хода в видимой ленте): точки у реплики гаснут, как только пузырь
   * появился, не дожидаясь первой части ответа — иначе в окне «пузырь уже
   * в ленте, контента ещё нет» точки горели бы и у реплики, и в шапке ответа.
   */
  const turnContentStarted = useMemo(
    () => turnHasContent(sortedMessages, turn),
    [sortedMessages, turn],
  )

  /**
   * Статус «обработка» — только у последней **человеческой** user-реплики и
   * только пока в видимой ленте нет пузыря ответа хода (assistant-сообщение
   * с `turn_id` хода; пустой живой сегмент шага до первого токена — тоже
   * пузырь). Как только пузырь появился, точки у реплики гаснут и остаются
   * только в шапке последнего блока хода (`headerProcessing`). Мемоизирован,
   * чтобы `React.memo(ChatMessage)` не сбрасывался на каждом рендере списка.
   *
   * ADR-118 §7: адресация — по `id` сообщения (индекс нестабилен).
   */
  const pendingById = useMemo(() => {
    const map = new Map<string, PendingStreamStatus>()
    if (turnAnswerPresent(sortedMessages, turn)) return map
    const status = computePendingStatus(turn)
    if (!status) return map
    const lastUser = lastHumanReplyBeforeTurn(sortedMessages, turn)
    if (!lastUser) return map
    map.set(messageKeyOf(lastUser), status)
    return map
  }, [sortedMessages, turn])

  /**
   * Автоповтор до первого чанка активного хода: якорь плашки «Повтор N/M» —
   * последняя **человеческая** реплика **перед цепью** ответа (равенства
   * `turn_id` не требуем: ретрай открывает новый ход, реплика остаётся с
   * прежним — прежняя проверка обнуляла якорь, и плашка пропадала совсем).
   *
   * Как только контент хода начался, якорь переезжает на нижний сегмент блока
   * (`retryAnchorKey`, ниже `segmentRetry`); этот мемо в этот момент пустеет —
   * двойного показа нет.
   *
   * ADR-118 §7: адресация — по `id` сообщения (индекс нестабилен).
   */
  const retryById = useMemo(() => {
    const map = new Map<string, StreamRetry>()
    if (turnContentStarted) return map
    if (!turn || turn.status !== 'streaming') return map
    if (!retry || !turn.streamId || retry.streamId !== turn.streamId) return map
    const lastUser = lastHumanReplyBeforeTurn(sortedMessages, turn)
    if (!lastUser) return map
    map.set(messageKeyOf(lastUser), retry)
    return map
  }, [sortedMessages, turn, turnContentStarted, retry])

  /**
   * `toolsRunning` — идёт вызов инструмента шага (`step.tools.started`):
   * контента ответа может не быть, но ход жив — пустой живой сегмент рисуется
   * заголовком с точками, а не пузырём.
   */
  const toolsRunning = turn?.toolsRunning === true

  /**
   * Дебаг-цель каждого хода: последнее assistant-сообщение этого `turn_id` с
   * непустым `debug_data` (пишется только в **финальное** сообщение хода).
   * Кнопка «Отладка» видна у любого сегмента хода — ключ — конкретный
   * `msg.turn_id`, поэтому цепь из нескольких ходов (ретраи) не теряет цель.
   */
  const debugTargetByTurn = useMemo(() => {
    const map = new Map<string, MessageData>()
    for (const group of groups) {
      for (const msg of group.messages) {
        if (msg.role !== 'assistant' || !msg.turn_id) continue
        if (!msg.debug_data || Object.keys(msg.debug_data).length === 0) continue
        map.set(msg.turn_id, msg)
      }
    }
    return map
  }, [groups])

  /**
   * ADR-118 §10: pin на контейнере хода — у группы из нескольких сегментов
   * действие первого сегмента пинит **весь** ход. Обработчики мемоизированы,
   * чтобы `React.memo(ChatMessage)` не сбрасывался на каждом рендере списка.
   */
  const pinTurnHandlers = useMemo(() => {
    if (!onPinTurn) return null
    const map = new Map<string, (msg: MessageData) => void>()
    for (const group of groups) {
      if (group.messages.length > 1) map.set(group.key, () => onPinTurn(group.messages))
    }
    return map
  }, [groups, onPinTurn])

  const virtualizer = useVirtualizer({
    count: groups.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 200,
    overscan: OVERSCAN,
  })

  /**
   * Смена плотности или вида меняет высоту каждой группы (свёрнутые ходы
   * заметно ниже, «лента» снимает пузырь и отступы): без сброса кэша
   * `estimateSize` виртуализатор считал бы позиции по старым оценкам и лента
   * «прыгала». Авто-скролл вниз — в эффекте ниже (зависимости `chatDensity` и
   * `chatViewMode`).
   */
  useEffect(() => {
    virtualizer.measure()
  }, [chatDensity, chatViewMode, virtualizer])

  /**
   * Восстановление позиции прокрутки сессии — **после фактической отрисовки**
   * ленты.
   *
   * Одного кадра недостаточно: при монтировании и при смене сессии высота ещё
   * не реальная — виртуализатор считает её оценками (`estimateSize`), а
   * сообщения могут прийти позже. Позиция доводится кадрами до стабилизации
   * высоты и через `ResizeObserver` на контенте (догрузились сообщения,
   * отрисовался markdown, подтянулись шрифты).
   *
   * Если человек был внизу (`atBottom`) — держим низ (новые сообщения
   * продолжают прокручивать ленту обычным автоскроллом); иначе возвращаем
   * `scrollTop` с ограничением по фактической высоте. Восстановление
   * прекращается, как только ленту сдвинули не мы (ручная прокрутка): дальше
   * позицией владеет человек.
   */
  useLayoutEffect(() => {
    const saved = sessionId ? readChatScroll(sessionId) : null
    // Нет памяти о сессии — прежнее поведение: лента открывается внизу.
    setAutoScroll(saved ? saved.atBottom : true)
    restoringRef.current = true

    const target: number | null = saved && !saved.atBottom ? saved.scrollTop : null
    let raf: number | null = null
    let frames = 0
    let lastHeight = -1
    let stable = 0
    /** Позиция, которую выставили мы сами — чужие сдвиги считаем ручными. */
    let applied: number | null = null
    let done = false
    let observer: ResizeObserver | null = null

    const stop = () => {
      done = true
      restoringRef.current = false
      if (raf != null) {
        cancelAnimationFrame(raf)
        raf = null
      }
      observer?.disconnect()
      observer = null
    }

    /**
     * Восстановление закончено на реальной высоте: снять флаг и **сразу**
     * пересчитать состояние по факту (маска краёв, кнопка «вниз», «приклеен»).
     *
     * Без этого до первого `scroll`/изменения высоты затенение оставалось от
     * прошлого состояния ленты — именно так лента «не доходила» до низа и
     * оставалась с маской снизу.
     */
    const finish = () => {
      stop()
      syncScrollState(false)
    }

    /** Есть ли у ленты реальная высота (пустая/схлопнутая — контент ещё не отрисован). */
    const hasContent = (el: HTMLElement) => el.scrollHeight > el.clientHeight + 1

    const apply = () => {
      const el = scrollRef.current
      if (!el) {
        stop()
        return
      }
      if (applied != null && Math.abs(el.scrollTop - applied) > 1) {
        // Ленту сдвинули не мы (ручная прокрутка) — не мешаем.
        stop()
        return
      }
      const max = Math.max(0, el.scrollHeight - el.clientHeight)
      const wanted = target == null ? max : Math.min(target, max)
      if (Math.abs(el.scrollTop - wanted) > 1) el.scrollTop = wanted
      applied = el.scrollTop

      const height = el.scrollHeight
      stable = height === lastHeight ? stable + 1 : 0
      lastHeight = height
      frames += 1
      // Позиция выставлена на реальной и уже установившейся высоте — готово.
      if (stable >= 2 && frames >= 2 && hasContent(el)) {
        finish()
      }
    }

    apply()
    if (!done) {
      const tick = () => {
        raf = null
        if (done) return
        apply()
        if (done) return
        if (frames >= SCROLL_RESTORE_MAX_FRAMES) {
          // Бюджет кадров исчерпан: если лента уже отрисована — восстановление
          // закончено, иначе дальше ждём только роста высоты (`ResizeObserver`)
          // и не крутим кадры вхолостую.
          const node = scrollRef.current
          if (!node || hasContent(node)) finish()
          raf = null
          return
        }
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
      // Поздний рост контента (догрузка истории, markdown, шрифты) — доводим
      // позицию сразу по факту изменения высоты, не дожидаясь кадра.
      const content = scrollRef.current?.firstElementChild
      if (content && typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => {
          if (!done) apply()
        })
        observer.observe(content)
      }
    }

    return () => {
      stop()
      restoringRef.current = false
    }
  }, [sessionId])

  useEffect(() => {
    // Во время восстановления позицию держит restore-цикл (см. `restoringRef`).
    if (restoringRef.current) return
    if (autoScroll && scrollRef.current) {
      requestAnimationFrame(() => {
        scrollToBottom(false)
      })
    }
  }, [messages, turn?.status, autoScroll, scrollToBottom, chatDensity, chatViewMode])

  /**
   * Пагинация истории: догрузка **старых** сообщений по кнопке над лентой.
   *
   * Позиция скролла сохраняется: контент сверху вырос — компенсируем разницу
   * высот, иначе пользователя «прыгало» бы в начало/конец ленты.
   */
  const [loadingOlder, setLoadingOlder] = useState(false)
  const loadOlderScrollRef = useRef<{ top: number; height: number; count: number } | null>(null)

  const handleLoadOlder = useCallback(async () => {
    if (!onLoadOlder || loadingOlder) return
    const el = scrollRef.current
    if (el) {
      loadOlderScrollRef.current = {
        top: el.scrollTop,
        height: el.scrollHeight,
        count: messages.length,
      }
    }
    // Автоскролл вниз на время догрузки выключаем: пользователь смотрит наверх.
    setAutoScroll(false)
    setLoadingOlder(true)
    try {
      await onLoadOlder()
    } finally {
      setLoadingOlder(false)
    }
  }, [loadingOlder, messages.length, onLoadOlder])

  // Восстановление позиции после вставки старых сообщений (layout-эффект —
  // до отрисовки, поэтому лента не «моргает»).
  useLayoutEffect(() => {
    const state = loadOlderScrollRef.current
    if (!state) return
    if (messages.length === state.count) return
    loadOlderScrollRef.current = null
    const el = scrollRef.current
    if (!el) return
    const delta = el.scrollHeight - state.height
    if (delta > 0) el.scrollTop = state.top + delta
  }, [messages.length])

  const shouldVirtualize = visibleMessages.length > VIRTUALIZE_THRESHOLD
  const virtualItems = virtualizer.getVirtualItems()

  const handleToggleSelect = useCallback((messageId: string, shiftKey: boolean) => {
    if (shiftKey && lastClickedRef.current != null) {
      // Границы диапазона вычисляет стор (по позициям в отсортированной ленте).
      onSelectRange?.(lastClickedRef.current, messageId)
    } else {
      onToggleSelect?.(messageId, shiftKey)
    }
    lastClickedRef.current = messageId
  }, [onToggleSelect, onSelectRange])

  /**
   * Фоллбек шапки для сегмента без `agent_role`/`model` (часть C репорта):
   * значения из ближайшего предыдущего сегмента группы, иначе — из состояния
   * хода (`turn`). Живая шапка-заглушка перестаёт быть «только три точки»: у неё
   * всегда есть агент и модель.
   */
  const resolveHeaderFallback = (
    group: MessageGroup,
    index: number,
  ): { agentRole?: string; model?: string } | undefined => {
    const out: { agentRole?: string; model?: string } = {}
    for (let i = index - 1; i >= 0 && (!out.agentRole || !out.model); i--) {
      const m = group.messages[i]!
      if (!out.agentRole && m.agent_role) out.agentRole = m.agent_role
      if (!out.model && m.model) out.model = m.model
    }
    if (!out.agentRole && turn?.agentRole) out.agentRole = turn.agentRole
    if (!out.model && turn?.model) out.model = turn.model
    return out.agentRole || out.model ? out : undefined
  }

  /**
   * Стабильная идентичность фоллбека по значению.
   *
   * `React.memo(ChatMessage)` сравнивает пропсы поверхностно: новый объект
   * фоллбека на каждый рендер списка сбрасывал бы memo у всех сегментов.
   */
  const headerFallbackCacheRef = useRef(new Map<string, { agentRole?: string; model?: string }>())
  const cachedHeaderFallback = (
    key: string,
    value: { agentRole?: string; model?: string } | undefined,
  ): { agentRole?: string; model?: string } | undefined => {
    if (!value) return undefined
    const cache = headerFallbackCacheRef.current
    const prev = cache.get(key)
    if (prev && prev.agentRole === value.agentRole && prev.model === value.model) return prev
    cache.set(key, value)
    return value
  }

  /**
   * Данные одного сегмента: пропсы рендера + входы предиката видимости.
   *
   * Считаются **один раз** на сегмент и используются дважды: в `ChatMessage` и в
   * `hasVisibleBoundary`. Это ключ к стабильности разделителей: правило «сегмент
   * что-то рисует» (`lib/segmentContent`) не должно считаться по другому набору
   * данных, чем рендер сегмента (раньше оно смотрело только поля сообщения из
   * стора — и линии появлялись только после перечитывания истории, когда контент
   * приходил в DTO, а до того жил лишь в живых частях).
   */
  const segmentView = (
    group: MessageGroup,
    msg: MessageData,
    first: boolean,
    opts?: {
      bare?: boolean
      last?: boolean
      expanded?: boolean
      /** Фоллбек шапки (агент/модель) — считает `renderGroup`. */
      headerFallback?: { agentRole?: string; model?: string }
      /** Служебная строка `restart_resumed` внутри блока (а не отдельный `Notice`). */
      noticeInline?: boolean
    },
  ): { props: ComponentProps<typeof ChatMessage>; visibility: SegmentVisibilityInput } => {
    const bare = opts?.bare === true
    const last = opts?.last === true
    const headerFallback = opts?.headerFallback
    // Развёрнутый ответ (панель `message-expanded-pane`): пузырь на всю ширину.
    const expanded = opts?.expanded === true
    // Одна шапка на визуальный блок: у первого сегмента группы. Точки «идёт» —
    // в шапке **блока активного хода**, независимо от того, какой сегмент сейчас
    // стримится (шаг может быть уже `completed` — идут инструменты).
    const isHeaderSegment =
      first &&
      !!turn &&
      turn.status === 'streaming' &&
      activeTurnBlockKey != null &&
      group.key === activeTurnBlockKey
    // Автоповтор — внизу **нижнего сегмента** блока активного хода (часть B
    // репорта: прежний якорь требовал `assistant`-сегмент с `id` в **том же**
    // `turn_id` — после ретрая им оказывался новый пустой ход, и плашка
    // пропадала). Гейт по `turnContentStarted` сохраняет взаимоисключение с
    // `retryById` (у реплики): плашка ровно одна.
    const isRetryAnchorSegment =
      !!turn &&
      turn.status === 'streaming' &&
      turnContentStarted &&
      activeTurnBlockKey != null &&
      group.key === activeTurnBlockKey &&
      retryAnchorKey === messageKeyOf(msg)
    const segmentRetry = isRetryAnchorSegment && retry && turn?.streamId && retry.streamId === turn.streamId
      ? retry
      : null
    const shownRetry = segmentRetry ?? (msg.role === 'user' ? retryById.get(messageKeyOf(msg)) ?? null : null)
    // ADR-118 §10: у контейнера хода pin пинит весь ход — у первого сегмента
    // (прежнее поведение) и у последнего в едином блоке (там ряд действий).
    const pinTurn = pinTurnHandlers?.get(group.key)
    const pinHandler = (first || (bare && last)) && pinTurn ? pinTurn : onPin
    /**
     * Компактная плотность: прошлый (завершённый) ход сворачивается в одну
     * тихую строку-сводку. Текущий ход и ход с ошибкой всегда раскрыты.
     * Содержимое скрывается у **каждого** сегмента группы, сводка — у её
     * последнего assistant-сегмента (там же ряд действий) — строка стоит ровно
     * перед `MessageActions`.
     */
    const isPastTurn =
      group.turnIds.length > 0 &&
      (turn?.turnId == null || !group.turnIds.includes(turn.turnId))
    const groupHasError = group.messages.some((m) => m.status === 'error')
    const groupHasAssistant = group.messages.some((m) => m.role === 'assistant')
    const serviceActive =
      chatDensity === 'compact' && isPastTurn && !groupHasError && groupHasAssistant
    const serviceRevealed = revealedServiceSet.has(group.key)
    const serviceCollapsed = serviceActive && !serviceRevealed
    const serviceCounts = serviceCountsByGroup.get(group.key)
    let summaryOwnerKey: string | undefined
    for (const m of group.messages) {
      if (m.role === 'assistant') summaryOwnerKey = messageKeyOf(m)
    }
    // Сводка — у последнего assistant-сегмента **своего** блока; счётчики при
    // этом общие на блок (`group.turnIds`), поэтому у хода, разорванного
    // уведомлением, обе группы показывают суммарные числа, а цепь из
    // нескольких ходов (ретраи) — один счётчик.
    const ownsSummary = serviceActive && summaryOwnerKey === messageKeyOf(msg)
    /**
     * Пропсы сегмента — **только вычисления без JSX**: тот же объект уходит и в
     * `ChatMessage`, и в предикат видимости (см. `visibility` ниже).
     */
    const props: ComponentProps<typeof ChatMessage> = {
      message: msg,
      sessionId,
      onCopy,
      onToggle,
      onPin: pinHandler,
      onDelete,
      onRetry,
      onDebug,
      onFork,
      readOnly,
      isSubagent,
      selectionMode,
      isSelected: msg.id ? (selectedIds?.has(msg.id) ?? false) : false,
      onToggleSelect: handleToggleSelect,
      pending: pendingById.get(messageKeyOf(msg)) ?? null,
      // Одна шапка «агент · модель · время» на визуальный блок — у первого
      // сегмента группы.
      showHeader: first,
      compact: !first,
      // ADR-118 §1: в общем блоке хода пузырь рисует контейнер группы.
      bare,
      // …и ряд действий — только у последнего сегмента (внизу блока).
      showActions: !bare || last,
      // Пока ход идёт — в шапке последнего блока точки вместо времени.
      headerProcessing: isHeaderSegment,
      // Пустой живой сегмент (новый шаг до первого токена) — только шапка с
      // точками; до начала контента хода индикатор живёт у реплики.
      showLivePlaceholder:
        msg.status === 'streaming' && (turn?.contentStarted === true || toolsRunning),
      // Автоповтор — внизу последнего сегмента активного хода; пока контента
      // хода нет (ошибка провайдера до первого чанка) — у последней
      // user-реплики хода (якорь `retryById`), иначе плашка висела бы в воздухе.
      retry: shownRetry,
      showRetry: shownRetry != null,
      onRetryNow,
      onCancelRetry,
      /**
       * ADR-118 §1: дебаг-цель хода (финальное сообщение с `debug_data`).
       * Смысл «ход» — конкретный `msg.turn_id` (цепь может нести несколько
       * ходов: свои `debug_data` у каждого прогона).
       * `undefined` — цель совпадает с самим сообщением (одиночные сообщения).
       */
      debugTarget: (() => {
        const turnId = msg.turn_id ?? group.turnId
        return turnId ? debugTargetByTurn.get(turnId) : undefined
      })(),
      // Фоллбек шапки: агент/модель из предыдущего сегмента блока, иначе из
      // состояния хода (пустой живой сегмент без своих полей).
      headerFallback,
      // Разворот ответа агента: ключ — группа (ход), ссылки стабильны между
      // рендерами (см. `toggleGroupExpanded`). `expanded` — только в панели.
      expandKey: group.key,
      expanded,
      onToggleExpand: toggleGroupExpanded,
      // Компактная плотность ленты: у прошлых ходов скрываем размышления и
      // карточки инструментов, оставляя тихую строку-сводку (раскрывается
      // кликом). Все значения — примитивы, колбэк стабилен (memo).
      serviceCollapsed,
      serviceToolCount: ownsSummary ? (serviceCounts?.tools ?? 0) : 0,
      serviceReasoningCount: ownsSummary ? (serviceCounts?.reasoning ?? 0) : 0,
      serviceKey: ownsSummary ? group.key : undefined,
      serviceExpanded: serviceRevealed,
      onToggleService: serviceActive ? toggleServiceExpanded : undefined,
      // Служебная строка хода (`restart_resumed`) — только внутри блока с
      // другими сегментами: одиночное сообщение рисуется как раньше (`Notice`).
      noticeInline: opts?.noticeInline === true,
    }
    /**
     * Входы предиката видимости — из **тех же** значений, что ушли в рендер, плюс
     * живые части шага (`partsBySession`): контент живого сегмента лежит только
     * там, а флаги-контент (`showStats`, вложения, сводка) считаются теми же
     * правилами, что в `ChatMessage`.
     */
    const visibility: SegmentVisibilityInput = {
      message: msg,
      liveParts: msg.id ? livePartsByMessage?.[msg.id] : undefined,
      hasAttachments: hasMediaParts(msg.parts),
      showStats: segmentHasStats(msg, sessionHasStats),
      hasServiceToggle: props.onToggleService != null,
      serviceKey: props.serviceKey,
      serviceToolCount: props.serviceToolCount,
      serviceReasoningCount: props.serviceReasoningCount,
      showHeader: props.showHeader,
      headerProcessing: props.headerProcessing,
      showLivePlaceholder: props.showLivePlaceholder,
    }
    return { props, visibility }
  }

  /**
   * Подпись разделителя **попыток** внутри блока (часть D репорта).
   *
   * Разделитель — исторический факт («здесь сменился прогон»), а не живое
   * состояние: секунд и кнопок у него нет — это работа плашки автоповтора
   * (`RetryStatus`), поэтому дубля нет. Если для **этого** прогона активен
   * автоповтор — пишем номер попытки, иначе нейтрально (сбой → «продолжение
   * после сбоя», прочее → «новая попытка»).
   */
  const attemptLabel = (prevMsg: MessageData, msg: MessageData): string => {
    const liveRetryRun =
      !!retry &&
      !!turn?.streamId &&
      retry.streamId === turn.streamId &&
      !!turn.turnId &&
      msg.turn_id === turn.turnId
    if (liveRetryRun && retry) {
      return t('chat.attempt.retry', {
        current: String(retry.attempt),
        max: String(retry.maxRetries),
      })
    }
    const prevFailed =
      prevMsg.status === 'error' ||
      prevMsg.metadata?.interrupted === true ||
      prevMsg.metadata?.status === 'interrupted'
    return prevFailed ? t('chat.attempt.continued') : t('chat.attempt.new')
  }

  /**
   * Одна группа-блок: либо контейнер-пузырь с `bare`-сегментами, либо как раньше.
   *
   * `pane` — рендер внутри развёрнутой панели: та же разметка сегментов, но без
   * обёртки виртуализатора (`data-index`/`measureElement`), ответ развёрнут, а
   * контейнеры растянуты по высоте (цепочка flex, CSS `message-expanded-pane`).
   */
  const renderGroup = (group: MessageGroup, opts?: { pane?: boolean }) => {
    const pane = opts?.pane === true
    const turnBlock = isTurnBlock(group)
    /**
     * Групповое состояние компакта: прошлый завершённый ход с ответом агента
     * свёрнут в строку-сводку (живой ход и ход с ошибкой всегда раскрыты).
     * В этом состоянии содержимое сегментов скрыто — разделители шагов между
     * ними рисовать не нужно, иначе от хода остаются «полоски» пустых границ.
     */
    const groupHasError = group.messages.some((m) => m.status === 'error')
    const groupHasAssistant = group.messages.some((m) => m.role === 'assistant')
    const isPastTurn =
      group.turnIds.length > 0 &&
      (turn?.turnId == null || !group.turnIds.includes(turn.turnId))
    const compactCollapsed =
      chatDensity === 'compact' &&
      isPastTurn &&
      !groupHasError &&
      groupHasAssistant &&
      !revealedServiceSet.has(group.key)
    /**
     * Данные сегментов группы — считаются один раз: те же объекты уходят в
     * `ChatMessage` и в проверку границы (`hasVisibleBoundary`).
     */
    const views = group.messages.map((msg, i) =>
      segmentView(group, msg, i === 0, {
        bare: turnBlock,
        last: i === group.messages.length - 1,
        expanded: pane,
        headerFallback: cachedHeaderFallback(messageKeyOf(msg), resolveHeaderFallback(group, i)),
        // Служебная строка хода — только внутри блока (одиночное сообщение
        // рисуется как раньше, отдельным `Notice`).
        noticeInline: turnBlock && isRestartResumedNotice(msg),
      }),
    )
    const segments = group.messages.map((msg, i) => {
      const view = views[i]!
      const segment = (
        <ChatMessage
          key={msg.id ?? `${msg.role}-${msg.index}-${msg.created_at}`}
          {...view.props}
        />
      )
      const prevMsg = i > 0 ? group.messages[i - 1] : undefined
      /**
       * D: граница **прогонов** внутри блока — там, где меняется `turn_id`
       * (ретрай или продолжение после сбоя). Разделитель — исторический факт,
       * живую плашку автоповтора (`RetryStatus`) он не дублирует: текст без
       * кнопок и без счётчика секунд.
       */
      const attemptBoundary =
        !!prevMsg &&
        prevMsg.turn_id != null &&
        msg.turn_id != null &&
        prevMsg.turn_id !== msg.turn_id
      // Первый сегмент разделителя не имеет; при свёрнутой сводке компакта
      // разделители **шагов** скрыты вместе с содержимым шагов (возвращаются
      // после раскрытия — `revealedServiceGroups`). Разделитель попыток
      // остаётся даже в свёрнутой сводке — он часть самой сводки.
      const showStepDivider =
        turnBlock &&
        i > 0 &&
        !compactCollapsed &&
        !attemptBoundary &&
        !isRestartResumedNotice(msg) &&
        hasVisibleBoundary(views[i - 1]!.visibility, views[i]!.visibility)
      if (!showStepDivider && !attemptBoundary) return segment
      // Между шагами — тонкий разделитель, без отдельных карточек. Это
      // **отдельный элемент** (сиблиг сегмента), а не обёртка сегмента: так DOM
      // хода однороден, а `data-step-divider` — прямой ребёнок `turn-block`
      // (структурные CSS-правила и тесты на `:scope > [data-step-divider]`).
      //
      // Линия — внутри обёртки с **симметричными** паддингами (`py-1` = 4px
      // сверху и снизу от линии). Раньше зазор задавал `my-1` на самой линии,
      // и он складывался с `mb` соседних блоков: сверху выходило больше, чем
      // снизу (разные источники отступа давали разные числа). Теперь зазор даёт
      // только паддинг обёртки, а `mb`/`mt` соседей снимают структурные правила
      // (`styles/index.css`) — зазоры детерминированы, без удачи на соседях.
      return (
        <Fragment key={`divider:${msg.id ?? msg.index}`}>
          {showStepDivider && (
            <div data-step-divider className="w-full py-1">
              <div className="border-t border-border/30" />
            </div>
          )}
          {attemptBoundary && (
            <div
              data-attempt-divider
              data-testid="attempt-divider"
              className={chatDensity === 'compact' ? 'w-full py-0.5' : 'w-full py-1'}
            >
              <div className="flex w-full items-center gap-2">
                <div className="h-px flex-1 bg-border/30" />
                <span className="whitespace-nowrap text-[11px] leading-4 text-muted-foreground/70">
                  {attemptLabel(prevMsg!, msg)}
                </span>
                <div className="h-px flex-1 bg-border/30" />
              </div>
            </div>
          )}
          {segment}
        </Fragment>
      )
    })
    if (!turnBlock) return segments
    const block = (
      <div
        data-testid="turn-block"
        className={cn(
          pane ? TURN_BLOCK_CLASS_EXPANDED : TURN_BLOCK_CLASS,
          // В панели блок хода растёт по контенту и не сжимается (скролл — у панели).
          pane && 'min-h-0 grow shrink-0',
        )}
      >
        {segments}
      </div>
    )
    if (pane) {
      // Обёртка группы в панели — звено цепочки растяжения по высоте:
      // панель → `.chat-column` → обёртка → блок хода (см. `styles/index.css`).
      return (
        <div key={group.key} className="flex min-h-0 grow shrink-0 flex-col">
          {block}
        </div>
      )
    }
    // Внешний прозрачный отступ блока хода (12px сверху и снизу) — вертикальный
    // ритм ленты: между разными сообщениями 24px. Именно **padding**, а не
    // margin/gap: при виртуализации измеряется высота элемента, и отступ
    // обязан входить в неё, иначе скролл прыгает.
    return (
      <div key={group.key} className="py-3">
        {block}
      </div>
    )
  }

  return (
    <div ref={containerRef} className="relative flex-1 overflow-hidden">
      {expandedGroup ? (
        // Развёрнутый ответ: лента на это время **не рендерится** — панель её
        // заменяет (одна копия сообщений в DOM), прокрутка своя внутри панели.
        <div
          className="message-expanded-pane absolute inset-0 z-20 flex flex-col bg-background"
          data-testid="message-expanded"
        >
          <div
            className="chat-column mx-auto flex min-h-full w-full flex-1 flex-col overflow-y-auto py-3"
            data-view-mode={chatViewMode}
            data-density={chatDensity}
          >
            {renderGroup(expandedGroup, { pane: true })}
          </div>
        </div>
      ) : (
        <ScrollableOverlay
          ref={scrollRef as unknown as React.Ref<HTMLElement>}
          outerClassName="h-full"
          className="overflow-y-auto overflow-x-hidden chat-scroll-container"
          onScroll={handleScroll}
        >
          <div
            ref={zoneRef}
            className="chat-column mx-auto w-full"
            data-view-mode={chatViewMode}
            data-density={chatDensity}
          >
            {hasOlder && (
              <div className="flex justify-center py-2">
                <button
                  type="button"
                  data-testid="load-older"
                  onClick={() => { void handleLoadOlder() }}
                  disabled={loadingOlder}
                  className="rounded-full border border-border/60 bg-card px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-60"
                >
                  {loadingOlder ? t('chat.loadingOlder') : t('chat.loadOlder')}
                </button>
              </div>
            )}
            <div
              className="relative w-full"
              style={{
                height: shouldVirtualize ? `${virtualizer.getTotalSize()}px` : 'auto',
              }}
            >
              {shouldVirtualize ? (
                <div
                  className="absolute top-0 left-0 w-full"
                  style={{
                    transform: `translateY(${virtualItems[0]?.start ?? 0}px)`,
                  }}
                >
                  {virtualItems.map((vi) => {
                    const group = groups[vi.index]
                    if (!group) return null
                    return (
                      <div key={group.key} data-index={vi.index} ref={virtualizer.measureElement}>
                        {renderGroup(group)}
                      </div>
                    )
                  })}
                </div>
              ) : (
                groups.map((group) => <div key={group.key}>{renderGroup(group)}</div>)
              )}
            </div>
          </div>
        </ScrollableOverlay>
      )}

      {!expandedGroup && (
        <ScrollToBottomButton visible={showScrollBtn} onClick={() => scrollToBottom()} left={btnLeft ?? undefined} />
      )}

      {!expandedGroup && (
        <TerminalFloatingButton sessionId={sessionId} projectId={projectId} left={btnLeft ?? undefined} />
      )}
    </div>
  )
}
