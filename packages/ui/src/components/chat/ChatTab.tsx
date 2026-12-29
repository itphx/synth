import { useEffect, useRef, useCallback, useState, useMemo } from 'react'
import { useI18n } from '@/lib/i18n'
import { useProvidersStore } from '@/stores/providersStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useChatStore, type MessageData } from '@/stores/chatStore'
import { useAuthStore } from '@/stores/authStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { applyHistoryPage, restoreLiveTurnFromSession } from '@/stores/transportStore'
import { synthApi, type AgentInfo, type StickyNoteData } from '@/lib/api/synthApi'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { restorePendingPermissions, restorePendingQuestions } from '@/lib/pendingRestore'
import { useNotification } from '@/hooks/useNotification'
import { confirm } from '@/lib/confirm'
import { copyMessageText } from '@/lib/messageCopy'
import { resolveLiveParts } from '@/lib/messageParts'
import { MessageList, type MessageListHandle } from './MessageList'
import { SessionComposer } from './SessionComposer'
import { useSessionComposer } from './useSessionComposer'
import { DebugModal } from './DebugModal'
import { ChatSelectionToolbar } from './ChatSelectionToolbar'
import { PermissionRequestBar } from './PermissionRequestBar'
import { QuestionDock } from './QuestionDock'
import { StickyNotesPanel } from './StickyNotesPanel'
import { StreamErrorPanel } from './StreamErrorPanel'
import { CompletedSessionBanner } from './CompletedSessionBanner'
import { ComposerBanners } from './ComposerBanners'
import {
  useContextWindowUsage,
  useContextWindowWarning,
} from '@/hooks/useContextWindowUsage'
import { SubagentResumeBar, type SubagentSessionError } from './SubagentResumeBar'
import { RecoveryRetryButton, useRecoveryRetry } from './recoveryRetry'
import { Icon } from '../icon/Icon'
import { ArchiveReadOnlyBanner } from '../ui/ArchiveReadOnlyBanner'
import { useBackgroundHotkey } from './useBackgroundHotkey'
import type { CenterTab } from '@/stores/useUIStore'
import { useUIStore } from '@/stores/useUIStore'
import { useNotificationStore } from '@/stores/notificationStore'
import { turnKey } from '@/lib/sessionBadgeState'
import { normalizeStopReason, stopReasonInfo, type StopReason } from '@/lib/stopReason'
import { isStopRecord, isSupersededStopRecord } from '@/lib/stopRecord'
import { toQueuedMessage } from './queueMessages'
import { splitQueueRows } from '@/lib/queueRows'
import { restoreAttachmentsFromMessage } from '@/lib/attachments/restore'
import { isArchived } from '@/lib/archive'
import { registerChatSearchBridge } from './search/chatSearchBridge'
import { MAX_SEARCH_LOAD_PAGES } from './search/chatSearchNavigate'

interface ChatTabProps {
  tab: CenterTab
}

// Стабильные пустые референсы: иначе каждый рендер создаёт новые []/{}/Set,
// ломая мемоизацию memo-детей (MessageList и пр.).
const EMPTY_MESSAGES: MessageData[] = []
const EMPTY_STICKY: StickyNoteData[] = []
const EMPTY_SELECTED_IDS: Set<string> = new Set()

// `toQueuedMessage` живёт в отдельном модуле (общий с контроллером композера),
// но прежний импорт из `ChatTab` остаётся рабочим.
export { toQueuedMessage }

/**
 * Предел автодогрузки истории дочерней сессии (страниц по 200 сообщений).
 *
 * Прогон `leader` — до 200 шагов, плюс `role:'tool'` результаты; страховка от
 * бесконечного цикла, если сервер всегда отдаёт `has_more: true`.
 */
const CHILD_HISTORY_MAX_PAGES = 20

/**
 * Durable-причина плашки финальной ошибки — из `status.last_turn`.
 *
 * `null` — показывать из durable-состояния нечего: исход не ошибка либо
 * причина **неповторяема** (лимиты `steps_limit`/`context_budget`/`output_limit`,
 * `denied`, `stopped_by_user`, `restart`, `orphaned`) — кнопка «Повторить» вела бы
 * к тому же пределу, а сама причина уже видна durable-записью `execution_stopped`
 * в ленте (ADR-150). Повторяемость берётся из общей таблицы причин
 * (`lib/stopReason.ts`, поле `resumable`) — она же задаёт серверное правило
 * `RESUMABLE_TURN_ERROR_REASONS` (`core/src/sessions/manager.ts`).
 */
function durableStopReasonOf(
  lastTurn: { outcome?: string | null; reason?: string | null } | null | undefined,
): StopReason | null {
  if (!lastTurn || lastTurn.outcome !== 'error') return null
  const reason = normalizeStopReason(lastTurn.reason)
  return stopReasonInfo(reason).resumable ? reason : null
}

/**
 * Автодогрузка всей истории **дочерней** сессии (ADR-111, ADR-118 §1).
 *
 * У прогона саб-агента шаги живут отдельными сообщениями (каждый шаг несёт свои
 * `metadata.tool_results`, плюс `role:'tool'` результаты), поэтому длинный
 * прогон легко перерастает одну страницу истории. Без догрузки при открытии
 * вкладки видны только последние действия, а начало ленты остаётся за кнопкой
 * «Загрузить старые».
 *
 * Курсор и добавление старых страниц — существующий механизм `handleLoadOlder`
 * (`before: next_before`, `chat.prependMessages`, `expanded: true`). Ошибки —
 * тихие: первая страница уже показана, тост-спам при открытии недопустим.
 */
async function loadOlderHistoryPages(
  sessionId: string,
  isCancelled: () => boolean,
): Promise<void> {
  for (let page = 0; page < CHILD_HISTORY_MAX_PAGES; page += 1) {
    const cursor = useChatStore.getState().historyPageBySession[sessionId]
    if (!cursor?.hasMore || cursor.nextBefore == null) return
    let result
    try {
      result = await synthApi.getSessionMessages(sessionId, {
        limit: MESSAGES_PAGE_LIMIT,
        before: cursor.nextBefore,
      })
    } catch {
      // Тихая остановка: лента уже содержит первую страницу.
      return
    }
    if (isCancelled()) return
    const chat = useChatStore.getState()
    chat.prependMessages(sessionId, result.messages ?? [])
    chat.setHistoryPage(sessionId, {
      hasMore: result.has_more === true,
      nextBefore: typeof result.next_before === 'number' ? result.next_before : null,
      // Догруженный диапазон не «омолаживается» снимком последней страницы.
      expanded: true,
    })
  }
}

export function ChatTab({ tab }: ChatTabProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  // Текущая активная вкладка центральной панели — вход метки «просмотрено»
  // (ниже) и признак того, что вкладка сессии реально на экране.
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const messagesBySession = useChatStore(s => s.messagesBySession)
  const turnBySession = useChatStore(s => s.turnBySession)
  const finalErrorBySession = useChatStore(s => s.finalErrorBySession)
  // Снятие durable-плашки человеком (`turnKey` исхода, для которого повтор
  // невозможен) — см. `handleRetryLastFailed`.
  const dismissedDurableErrorBySession = useChatStore(s => s.dismissedDurableErrorBySession)
  const stickyNotesBySession = useChatStore(s => s.stickyNotesBySession)
  const summarizationPendingBySession = useChatStore(s => s.summarizationPendingBySession)
  const debugModalSessionId = useChatStore(s => s.debugModalSessionId)
  const debugModalMessageId = useChatStore(s => s.debugModalMessageId)
  const updateMessageById = useChatStore(s => s.updateMessageById)
  const resetQueueStalled = useChatStore(s => s.resetQueueStalled)
  const updateQueueCount = useChatStore(s => s.updateQueueCount)
  const setQueueRows = useChatStore(s => s.setQueueRows)
  const setStickyNotes = useChatStore(s => s.setStickyNotes)
  const setSummarizationPending = useChatStore(s => s.setSummarizationPending)
  const openDebugModal = useChatStore(s => s.openDebugModal)
  const closeDebugModal = useChatStore(s => s.closeDebugModal)
  const setRetryInput = useChatStore(s => s.setRetryInput)

  const sessionId = tab.data.sessionId || tab.id
  // Проект сессии — для плавающей кнопки «Терминал» (терминал живёт в проекте).
  const activeProjectId = useSessionsStore((s) => s.sessions.find((x) => x.id === sessionId)?.project_id ?? null)
  /**
   * Сессия в архиве (PROP-154: архив read-only) — признак из общего хелпера
   * `lib/archive` (один на весь UI). Источник — сводка в сторе сессий
   * (`archived_at` приходит сервером и обновляется событиями `session.updated`),
   * отдельных запросов не делаем.
   *
   * Зачем компоненту: в архиве read-only всё — композер (только чтение),
   * действия ленты, заметки, панель очереди, а действия плашки ошибки
   * гарантированно падают (`409 SESSION_ARCHIVED`) — поэтому durable-плашки в
   * архиве нет вовсе, а живая показывается без действия. Сама метка снятия
   * (`POST /:id/dismiss-error`) архив не нарушает: это view-state, такой же,
   * как `viewedTurnKey` у `/:id/view`.
   */
  const sessionArchived = useSessionsStore((s) =>
    isArchived(s.sessions.find((sess) => sess.id === sessionId)),
  )
  // Ключ текущего исхода последнего хода (`turnKey(status.last_turn)`) —
  // «идентичность» записи для метки «просмотрено». Источник — уже загруженный
  // стор сессий: новых запросов нет.
  const currentTurnKey = useSessionsStore((s) =>
    turnKey(s.sessions.find((x) => x.id === sessionId)?.status?.last_turn ?? null),
  )
  /**
   * Durable-исход последнего хода (`status.last_turn` DTO) — согласование
   * плашки финальной ошибки с серверной истиной.
   *
   * Плашка — чисто клиентское состояние, а истина об исходе хода — серверная
   * (`status.last_turn`, его пишет финализатор ядра). Поэтому показываем её
   * только когда durable-исход этому не противоречит (см. `showFinalError`
   * ниже). Источник — уже загруженный стор сессий: новых запросов нет.
   */
  const lastTurn = useSessionsStore((s) =>
    s.sessions.find((x) => x.id === sessionId)?.status?.last_turn ?? null,
  )
  /**
   * Серверная метка «плашка ошибки этого исхода снята человеком»
   * (`status.dismissed_error_turn_key`, пишет `POST /sessions/:id/dismiss-error`).
   *
   * Источник сквозного снятия: локальная отметка
   * (`dismissedDurableErrorBySession`) живёт per-browser, поэтому на другом
   * устройстве/после перезагрузки плашка возвращалась, хотя повторять уже нечего.
   * Сравнивается с текущим `turnKey` **на равенство**: новый исход (другой
   * `at`/`outcome`) делает метку недействительной сам.
   */
  const dismissedErrorTurnKey = useSessionsStore((s) =>
    s.sessions.find((x) => x.id === sessionId)?.status?.dismissed_error_turn_key ?? null,
  )
  /**
   * ADR-149 (остаток п.1): автовосстановление хода **запрещено бюджетом**
   * (`status.recovery_exhausted` DTO). Источник — уже загруженный стор сессий
   * (поле аддитивное: списки и деталь его отдают, старый бэкенд — нет).
   * Отдельного запроса не делаем.
   */
  const recoveryExhausted = useSessionsStore((s) =>
    s.sessions.find((x) => x.id === sessionId)?.status?.recovery_exhausted === true,
  )
  /** Сколько попыток автовосстановления израсходовано (`status.recovery.attempts`). */
  const recoveryAttempts = useSessionsStore((s) =>
    s.sessions.find((x) => x.id === sessionId)?.status?.recovery?.attempts ?? 0,
  )
  /**
   * Серверная активность сессии (`activity.type`): `busy`/`retry` — ход идёт
   * даже когда локального живого стрима уже нет (длинный инструмент, догон).
   * Нужна для решения «показывать ли действие восстановления»: занятая сессия
   * на повтор отвечает `409 LOCKED`.
   */
  const sessionActivity = useSessionsStore((s) =>
    s.sessions.find((x) => x.id === sessionId)?.activity?.type ?? null,
  )
  // Пагинация истории: есть ли сообщения старше загруженной страницы
  // (кнопка «Загрузить старые» над лентой).
  const historyPage = useChatStore(s => s.historyPageBySession[sessionId])
  // Заполнение контекстного окна: тост на 80% (один раз на сессию/порог) и
  // жёлтый блок над композером на 90% (оба выключаются политикой `off`).
  const contextUsage = useContextWindowUsage(sessionId)
  useContextWindowWarning(
    sessionId,
    contextUsage.percent,
    activeCenterTabId === `chat-${sessionId}`,
    contextUsage.ready,
  )
  const messages = messagesBySession[sessionId] || EMPTY_MESSAGES
  const stickyNotes = stickyNotesBySession[sessionId] || EMPTY_STICKY
  const summarizationPending = summarizationPendingBySession[sessionId] || false
  const finalError = finalErrorBySession[sessionId] || null
  /**
   * Идёт цикл автоповтора (`stream.retry` → backoff → новая попытка).
   *
   * Пока он идёт, ошибка **уже обрабатывается**: красная плашка «Остановлено»
   * с «Повторить» не должна висеть рядом с жёлтым баннером повтора. В окне
   * backoff ход ещё не открыт (`turn.finished` прошлого хода уже пришёл, а
   * `turn.started` новой попытки — ещё нет), поэтому `turnRunning` ложно
   * говорил «ход не идёт», и durable-плашка показывалась (репорт владельца:
   * «нажал Повторить, идёт 3/5, а баннер с кнопкой на месте»).
   */
  const retryActive = useChatStore((s) => s.retryBySession[sessionId] != null)
  // ADR-118 §1: единственный источник «идёт ход» — активный ход (`turnBySession`).
  const activeTurn = turnBySession[sessionId] ?? null
  const isStreaming = activeTurn?.status === 'streaming'
  const hasActiveStream = isStreaming

  // Общий контроллер композера (UI-1): отправка, «Стоп», заметки и очередь.
  // Логика живёт в хуке — её переиспользует док «Спросить агента» в терминале.
  // `readOnly` (PROP-154) — архивная сессия: мутирующие хендлеры гасятся в хуке.
  const composer = useSessionComposer(sessionId, sessionArchived)

  // ADR-111 §detach: `ctrl+b` переводит все блокирующие прогоны активной сессии
  // в фон — только пока ход идёт (вне стрима переводить нечего).
  useBackgroundHotkey(sessionId, isStreaming)
  const isEmpty = messages.length === 0 && !hasActiveStream && composer.pending.length === 0 && !summarizationPending
  const debugMessage = debugModalSessionId && debugModalMessageId
    ? messages.find((m) => m.id === debugModalMessageId) ?? null
    : null

  /**
   * B8 + ADR-150: причина остановки дочерней сессии → плашка «Продолжить».
   *
   * Два источника:
   *  1. Последнее сообщение — ошибка (`role='error'` / `metadata.error`) —
   *     прежний контракт (ядро писало ошибку сообщением).
   *  2. Последнее сообщение — durable-запись остановки (ADR-150): причина — в
   *     `metadata.reason`, тип ошибки провайдера — в `metadata.error_type`.
   *
   * **Помеченная остановка ошибкой не является** (`isSupersededStopRecord`,
   * правило — в `lib/stopRecord.ts`): ход продолжен автоматически после
   * рестарта (ADR-149), кнопки «Продолжить» и плашки нет вовсе — иначе поверх
   * уже идущего хода висело бы действие, которое сервер отклонил бы `409`.
   * Проверка нужна именно здесь: держать её только в рендере ленты (где
   * `restart_resumed` идёт последним) — совпадение, а не контракт.
   */
  const lastSessionError = useMemo<SubagentSessionError | null>(() => {
    const last = messages[messages.length - 1]
    if (!last) return null
    if (isStopRecord(last)) {
      if (isSupersededStopRecord(last)) return null
      return {
        stopReason: typeof last.metadata?.reason === 'string' ? last.metadata.reason : '',
        attempts: last.metadata?.attempts as number | undefined,
        maxRetries: last.metadata?.max_retries as number | undefined,
        errorType: last.metadata?.error_type as string | undefined,
        error: last.content,
      }
    }
    if (!(last.role === 'error' || last.metadata?.error === true)) return null
    return {
      attempts: last.metadata?.attempts as number | undefined,
      maxRetries: last.metadata?.max_retries as number | undefined,
      errorType: last.metadata?.error_type as string | undefined,
      error: (last.metadata?.error as string) || last.content,
    }
  }, [messages])

  const selectionState = useChatStore(s => s.selectionBySession[sessionId])
  const selectionMode = selectionState?.mode ?? false
  // ADR-118 §7: выделение адресуется по `id` (лента сортируется по `ord`).
  const selectedIds = selectionState?.ids ?? EMPTY_SELECTED_IDS

  const [sessionOrigin, setSessionOrigin] = useState<string | null>(null)
  /**
   * ADR-155: родитель дочерней сессии — адресат кнопки «Попросить родителя
   * продолжить» (промпт в родителя → он вызывает `task({resume_session_id})`).
   * `null` — связки нет (legacy/корневая сессия) — работает прямой resume.
   */
  const [parentSessionId, setParentSessionId] = useState<string | null>(null)
  /** Агент дочерней сессии — подпись в промпте родителю (ADR-155). */
  const [childAgentRole, setChildAgentRole] = useState<string | null>(null)
  /**
   * Источник истины о происхождении — **стор сессий**, а не локальное
   * состояние: список сессий уже несёт `session_origin`, он обновляется
   * синхронно и не зависит от того, дошла ли до конца загрузка детали.
   * Локальное состояние (`sessionOrigin`) остаётся фоллбеком для случая,
   * когда сессии нет в списке (свежая/удалённая).
   *
   * Раньше значение жило только в `useState` и заполнялось **после** `await`
   * загрузки детали: при переключении вкладок (или ошибке загрузки) в
   * основной сессии мог остаться `'subagent'` от предыдущей дочерней —
   * композер выглядел заблокированным до перезагрузки страницы.
   */
  const storeSessionOrigin = useSessionsStore(
    (s) => s.sessions.find((sess) => sess.id === sessionId)?.session_origin ?? null,
  )

  // Приоритет — стор: если список знает сессию, его `session_origin`
  // главнее. Локальное состояние — фоллбек для сессии вне списка
  // (свежая/удалённая/ещё не загруженная). Логическое ИЛИ здесь неверно:
  // залипшее `'subagent'` от предыдущей вкладки перебило бы верные данные.
  const isSubagent = storeSessionOrigin
    ? storeSessionOrigin === 'subagent'
    : sessionOrigin === 'subagent'
  /** Сессии больше нет (удалена) — ввод недоступен. */
  const [sessionUnavailable, setSessionUnavailable] = useState(false)
  /**
   * Запись сессии **уже есть** в сторе (поиск по id, новых запросов не делаем).
   *
   * Нужна как признак «состояние сессии известно»: `sessionArchived` считается
   * из той же записи, и пока её нет, `archived_at` неизвестен (нет поля и
   * `null` неразличимы — частичный `session.updated`/`PATCH`-эхо мог дать запись
   * без сводки). Пока запись не пришла, архивность неизвестна — durable-плашку
   * не показываем, чтобы в архивной сессии не мигнуть кнопкой, которая даст
   * `409 SESSION_ARCHIVED`; живая форма от этого не страдает (она описывает
   * случившееся и не предлагает действий).
   */
  const sessionKnownInStore = useSessionsStore((s) => s.sessions.some((sess) => sess.id === sessionId))
  /**
   * Ввод невозможен **вовсе** — композер заменяется плашкой:
   * - дочерняя сессия саб-агента (решение владельца): в неё пишет только
   *   родительский агент (тул `task`, `delivery: steer|queue`), человек —
   *   не пишет; ядро отвечает `403 SUBAGENT_INPUT_BLOCKED`;
   * - сессии больше нет (удалена: 404).
   */
  const isInputBlocked = isSubagent || sessionUnavailable
  /**
   * Read-only — сессия, в которой правки и действия недоступны: всё
   * вышеперечисленное плюс архив (PROP-154: архив read-only). В архивной сессии
   * композер остаётся на экране, но только для чтения (`readOnly`), а лента и
   * действия сообщений — без мутирующих кнопок.
   */
  const isReadOnly = isInputBlocked || sessionArchived
  const [inputExpanded, setInputExpanded] = useState(false)

  const agentsRef = useRef<AgentInfo[]>([])
  const forkingRef = useRef(false)
  /** Индикатор «сжатие уже идёт»: второй клик по «Сжать контекст» — no-op. */
  const compactingRef = useRef(false)
  /** Императивный API ленты: прокрутка к сообщению (поиск, переход из глобального поиска). */
  const messageListRef = useRef<MessageListHandle>(null)

  useEffect(() => {
    let cancelled = false
    // Состояние принадлежит **сессии**, а не инстансу компонента:
    // `CenterPanel` рендерит `<ChatTab>` без `key`, поэтому при переключении
    // вкладок тот же инстанс получает новый `sessionId`, а `useState`
    // сохраняется. Без сброса `sessionOrigin='subagent'` от предыдущей
    // (дочерней) сессии оставался бы видимым в основной — композер выглядел
    // бы заблокированным до перезагрузки страницы. Сброс — **до** `await`:
    // снимок грузится асинхронно, и всё это время `isReadOnly` считался бы
    // по чужой сессии.
    setSessionOrigin(null)
    setSessionUnavailable(false)
    const load = async () => {
      try {
        // Загружаем сообщения — нужно первым
        // ADR-118 + пагинация истории: грузим **последнюю** страницу
        // (`limit`), а не всю историю — старые догружаются по кнопке.
        const result = await synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT })
        if (cancelled) return
        // ADR-118 §5: снимок истории сводится с живым состоянием, а не
        // заменяет его — иначе переключение сессий во время хода затирало
        // уже показанный контент более старым снимком («мелькал» и пропадал).
        // Границы идущего хода восстанавливаются внутри мержа. Курсор
        // «Загрузить старые» выставляет сам `applyHistoryPage` (обновляется
        // снимком, пока пользователь не догружал старые страницы).
        applyHistoryPage(sessionId, result)

        // Агенты и данные сессии параллельно (независимы друг от друга)
        const [agentsResp, session] = await Promise.all([
          synthApi.getAgents(sessionId),
          synthApi.getSession(sessionId).catch((e: unknown) => {
            // 404 — сессии нет (удалена/архивирована): вкладка остаётся
            // read-only. Прочие ошибки (сеть/5xx) временны — ввод не
            // блокируем (иначе временный сбой закрыл бы чат).
            const status = (e as { status?: number } | null)?.status
            if (!cancelled) setSessionUnavailable(status === 404)
            return null
          }),
        ])
        if (cancelled) return

        if (agentsResp) agentsRef.current = agentsResp.agents

        if (session) {
          // Сессия на месте — ввод доступен (даже для дочерней: ADR-149).
          setSessionUnavailable(false)
          // Кладём актуальные данные сессии (включая mode) в стор —
          // иначе PlanActModeToggle не увидит mode и покажет дефолт 'act'.
          useSessionsStore.getState().upsertSession(session)
          // ADR-118 §5: признак активного хода из API (`current_stream` /
          // `status.blocked`). Истории может не хватить: идёт длинный
          // инструмент, шаг с текстом уже `completed`, а следующего
          // assistant-сообщения ещё нет — сообщения со статусом `streaming`
          // в истории нет, и без этого ход не восстановить (нет индикатора,
          // «Стоп» и `ctrl+b`).
          restoreLiveTurnFromSession(sessionId, session)
          // Глобальный выбор пары/агента — **память «последнего
          // использованного»**, а не источник истины для этой вкладки: показ и
          // отправка берут значения из настроек сессии через
          // `lib/composerSelection`. Запись нужна только чтобы новая сессия
          // (без своих настроек) стартовала с осмысленной парой. Не переносить
          // сюда логику выбора — иначе снова получим протекание между
          // вкладками.
          const s = session?.settings as Record<string, unknown> | undefined
          if (s) {
            const { setSelectedProvider, setSelectedModel } = useProvidersStore.getState()
            const { setActiveAgentId } = useAgentsStore.getState()
            if (typeof s.provider === 'string') setSelectedProvider(s.provider)
            if (typeof s.model === 'string') setSelectedModel(s.model)
            if (typeof s.agentRole === 'string') setActiveAgentId(s.agentRole)
          }
          const sessData = session as unknown as Record<string, unknown>
          setSessionOrigin((sessData.session_origin as string) || null)
          // ADR-155: продолжение дочерней сессии инициирует родитель — id нужен
          // кнопке «Попросить родителя продолжить» (промпт в родителя).
          setParentSessionId(
            typeof sessData.parent_id === 'string' && sessData.parent_id !== '' ? sessData.parent_id : null,
          )
          const childSettings = session?.settings as Record<string, unknown> | undefined
          setChildAgentRole(
            typeof childSettings?.agentRole === 'string' ? childSettings.agentRole : null,
          )
          const pendingMsgs = sessData.pending_messages as MessageData[] | undefined
          const hasActiveStream = sessData.current_stream != null || isStreaming
          if (pendingMsgs) {
            // ADR-118 §4: строки панели — по `queue_status` с сервера, а не по
            // позиции в массиве (in-flight может отсутствовать в очереди или
            // стоять не первым — позиционный срез терял реальную строку).
            //
            // Состав применяется **всегда**, в том числе пустой: если в очереди
            // остался только in-flight элемент (`starting`), `rows` пуст — и
            // прежняя проверка `rows.length > 0` оставляла в панели **старую**
            // строку. Владелец видел уже обработанное сообщение «в очереди»
            // (репорт: сообщение в ленте и одновременно в панели).
            const { rows, starting } = splitQueueRows(pendingMsgs)
            setQueueRows(sessionId, rows.map(toQueuedMessage), starting?.id ?? null)
            updateQueueCount(sessionId, rows.length)
          }
          if (session.sticky_notes) {
            setStickyNotes(sessionId, session.sticky_notes)
          }
          // Осознанная остановка обработки (Stop/stall) пережила рестарт:
          // без этого баннер «Обработка остановлена» не появился бы у свежего
          // клиента (событие `queue.stalled` уже опубликовано до подключения).
          const status = sessData.status as Record<string, unknown> | undefined
          if (status?.queue_stopped === true && pendingMsgs && pendingMsgs.length > 0 && !hasActiveStream) {
            useChatStore.getState().setQueueStalled(sessionId, pendingMsgs.length)
          } else {
            resetQueueStalled(sessionId)
          }
          // Дочерняя сессия: длинный прогон не влезает в одну страницу
          // (шаги ребёнка + `role:'tool'` результаты) — догружаем историю
          // целиком, иначе при открытии вкладки видны только последние
          // действия, а начало ленты прячется за «Загрузить старые».
          const isChildSession = sessData.session_origin === 'subagent'
            || (typeof sessData.parent_id === 'string' && sessData.parent_id !== '')
          if (isChildSession) {
            await loadOlderHistoryPages(sessionId, () => cancelled)
          }
        }
      } catch {
        if (!cancelled) {
          notify({ text: t('chat.error.loadSession'), type: 'error', category: 'error', sessionId })
        }
      }
    }
    load()
    return () => { cancelled = true }
  }, [sessionId])

  /**
   * Восстановление незакрытых запросов сессии: подтверждения прав
   * (`permission.asked`) и вопросы пользователю (`user_question.asked`)
   * приходят только live-событиями. После перезагрузки страницы (или
   * протухшей аутентификации) эти события уже прошли — клиент о них не
   * знает, и карточка/док пропадают: ход висит до ask-таймаута.
   *
   * Точка восстановления — здесь, а не в `PermissionRequestBar`/`QuestionDock`:
   * оба смонтированы условно (`!inputExpanded && !isSubagent`), поэтому при
   * развёрнутом композере эффект восстановления не выполнялся вовсе.
   *
   * Ошибка загрузки — тихая (запрос покажут live-события).
   */
  useEffect(() => {
    void restorePendingPermissions(sessionId)
    void restorePendingQuestions(sessionId)
  }, [sessionId])

  /**
   * Метка «просмотрено» (вход модели `sessionBadgeState`, ADR-118 §1).
   *
   * **Единственная точка** во всём UI: человек видит чат сессии → её текущий
   * исход последнего хода прочитан, и дерево больше не красит название (ошибка
   * `error` / завершение `success`).
   *
   * Два повода записать метку, и оба закрыты одной зависимостью `currentTurnKey`:
   *  1. активация вкладки (`activeCenterTabId`) — включая загрузку страницы с уже
   *     открытой вкладкой;
   *  2. **смена исхода при открытой вкладке**: ход завершился, пока человек
   *     смотрит на чат — новый ключ сразу отмечается просмотренным, иначе
   *     зелёный/красный «прилипал» бы к названию до переключения вкладки.
   *
   * Метка — ключ исхода (`turnKey`), а не время: сравнение идёт на равенство
   * серверных данных, поэтому расхождение часов клиента и сервера не мешает, и
   * метку можно персистить (см. `notificationStore.ts`).
   *
   * Запись — напрямую в стор (`getState()`), без подписки: значение пишется, но
   * в самом чате не читается — подписка давала бы лишний рендер ленты на каждое
   * открытие.
   */
  useEffect(() => {
    if (activeCenterTabId !== `chat-${sessionId}`) return
    // Серверная метка «просмотрено» (новый сервер): любой клиент, открывший
    // чат, снимает цвет названия у ВСЕХ клиентов (локальная метка — быстрый
    // предпуть и фолбэк для старого сервера без эндпоинта; 404/ошибка —
    // тихий null, чат не ломается). Ключ исхода сервер считает сам из
    // `status.lastTurn` — повторный вызов идемпотентен.
    void synthApi.markSessionViewed(sessionId)
    // Исхода нет (ход ещё ни разу не завершался) — отмечать нечего.
    if (currentTurnKey === null) return
    useNotificationStore.getState().markSessionAcked(sessionId, currentTurnKey)
  }, [activeCenterTabId, sessionId, currentTurnKey])

  /**
   * «Загрузить старые»: страница истории **перед** текущей (`before` — курсор
   * `seq`). Старые сообщения добавляются в начало ленты, курсор пагинации
   * обновляется (следующая страница — ещё старше), а признак `expanded`
   * защищает уже догруженный диапазон от «омоложения» снимком.
   *
   * Позицию скролла восстанавливает `MessageList` (он владеет контейнером
   * прокрутки): контент сверху вырос — компенсируем разницу высот.
   */
  const handleLoadOlder = useCallback(async () => {
    const page = useChatStore.getState().historyPageBySession[sessionId]
    if (!page?.hasMore || page.nextBefore == null) return
    try {
      const result = await synthApi.getSessionMessages(sessionId, {
        limit: MESSAGES_PAGE_LIMIT,
        before: page.nextBefore,
      })
      const chat = useChatStore.getState()
      chat.prependMessages(sessionId, result.messages ?? [])
      chat.setHistoryPage(sessionId, {
        hasMore: result.has_more === true,
        nextBefore: typeof result.next_before === 'number' ? result.next_before : null,
        // Пользователь догружал старые страницы: снимок последней страницы
        // больше не должен перезаписывать этот курсор.
        expanded: true,
      })
    } catch {
      notify({ text: t('chat.error.loadOlder'), type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, notify, t])

  /**
   * Мост для плавающей панели поиска: активный чат один (`CenterPanel`
   * рендерит только активную вкладку), поэтому реестр — один слот.
   */
  useEffect(() => {
    registerChatSearchBridge({
      sessionId,
      scrollToMessage: (messageId) =>
        messageListRef.current?.scrollToAnchor({ messageId }) ?? false,
      loadOlder: handleLoadOlder,
      hasOlder: () =>
        useChatStore.getState().historyPageBySession[sessionId]?.hasMore === true,
    })
    return () => {
      registerChatSearchBridge(null)
    }
  }, [sessionId, handleLoadOlder])

  /**
   * Переход к сообщению после открытия сессии из глобального поиска
   * (`pendingMessageFocus`): прокрутить, при необходимости догрузить старые
   * страницы (кап — `MAX_SEARCH_LOAD_PAGES`), затем снять запрос.
   *
   * Эффект перезапускается на смену состава ленты (`messages.length`) и
   * курсора (`historyPage`): первая страница истории приходит асинхронно, и
   * до неё `scrollToAnchor`/`hasOlder` ещё нечего проверять.
   */
  const pendingMessageFocus = useUIStore((s) => s.pendingMessageFocus)
  const focusLoadRef = useRef<{ target: string; pages: number } | null>(null)
  useEffect(() => {
    if (!pendingMessageFocus || pendingMessageFocus.sessionId !== sessionId) {
      focusLoadRef.current = null
      return
    }
    const target = pendingMessageFocus.messageId
    const clear = () => {
      focusLoadRef.current = null
      useUIStore.getState().setPendingMessageFocus(null)
    }
    if (messageListRef.current?.scrollToAnchor({ messageId: target })) {
      clear()
      return
    }
    // Первая страница истории ещё не пришла: лента пуста, `hasMore` неизвестен.
    if (messages.length === 0 && !historyPage) return
    if (!historyPage?.hasMore) {
      // Старше загруженного нет — цели в ленте нет: тихо сбрасываем запрос.
      clear()
      return
    }
    const state = focusLoadRef.current
    const current = !state || state.target !== target ? { target, pages: 0 } : state
    focusLoadRef.current = current
    if (current.pages >= MAX_SEARCH_LOAD_PAGES) {
      clear()
      return
    }
    current.pages += 1
    const before = messages.length
    void handleLoadOlder().then(() => {
      // Догрузка не изменила ленту (ошибка/пусто) — дальше ждать нечего.
      const after = useChatStore.getState().messagesBySession[sessionId]?.length ?? 0
      if (after !== before) return
      if (useUIStore.getState().pendingMessageFocus?.messageId !== target) return
      focusLoadRef.current = null
      useUIStore.getState().setPendingMessageFocus(null)
    })
  }, [pendingMessageFocus, sessionId, messages.length, historyPage, handleLoadOlder])

  /**
   * Перечитать состояние сессии и последнюю страницу истории — штатный путь
   * после серверных действий, меняющих ход (ADR-149: ручной повтор
   * восстановления). Сбрасывать флаг бюджета и живой ход оптимистично нельзя:
   * источник истины — сервер (`status.recovery`/`recovery_exhausted`,
   * `activity`), поэтому после `202` читаем сессию и историю заново.
   *
   * Ошибки тихие: тост об успехе уже показан, а состояние догонит событие
   * шины (`session.updated`/`message.*`).
   */
  const reloadSessionState = useCallback(async () => {
    try {
      const [page, session] = await Promise.all([
        synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT }),
        synthApi.getSession(sessionId),
      ])
      applyHistoryPage(sessionId, page)
      useSessionsStore.getState().upsertSession(session)
      restoreLiveTurnFromSession(sessionId, session)
    } catch {
      // Сервер/сеть недоступны — остаёмся на текущем состоянии.
    }
  }, [sessionId])

  /**
   * ADR-149: ручной повтор восстановления. Один обработчик ответов на обе
   * плашки: основную (ниже) и дочернюю (`SubagentResumeBar` — тем же хуком
   * внутри неё, с `reloadSessionState` в качестве продолжения).
   */
  const recovery = useRecoveryRetry(sessionId, reloadSessionState)

  /**
   * Ход идёт: живой стрим в клиенте **или** серверная активность `busy`/`retry`.
   * Пока ход идёт, действие восстановления не показывается — сессия занята
   * (сервер ответил бы `409 LOCKED`).
   */
  const turnRunning = hasActiveStream || sessionActivity === 'busy' || sessionActivity === 'retry'
  /**
   * Плашка основной сессии «ход остановлен: исчерпан бюджет
   * автовосстановления» (ADR-149). Только основная сессия (у дочерней — своя
   * плашка `SubagentResumeBar`), только вне хода, только пока сессия доступна.
   *
   * Тон — предупреждение, а не ошибка: это ограничитель, а не сбой (как у
   * причин-ограничителей в `lib/stopReason.ts`). Факт остановки показывает
   * durable-запись `execution_stopped` в ленте — плашка только действие, текст
   * причины здесь не дублируется.
   */
  const showRecoveryBanner = !isSubagent && !isReadOnly && recoveryExhausted && !turnRunning
  /**
   * Показывать ли плашку финальной ошибки (`StreamErrorPanel`) — **три**
   * источника, два из них показаны выше (`liveError`/`durableError`).
   *
   *  1. **живое событие** (`liveError`): `stream.error` дошёл до этого клиента и
   *     согласован с durable-истиной (`finalError.live === true` — ход упал прямо
   *     сейчас, ждать серверную сводку не нужно; либо durable говорит ошибку;
   *     либо durable-записи нет — legacy-ядро/старая сессия, другого источника
   *     истины о ходе нет);
   *  2. **durable-проекция** (`durableError`): событие до клиента **не дошло**
   *     вовсе (свежая вкладка, другое устройство без догона журнала), но
   *     серверный исход последнего хода — ошибка с повторяемой причиной. Так
   *     «Повторить» доступен на любом устройстве, а не только там, где пришло
   *     событие. Пока ход идёт (`turnRunning`) durable-плашки **нет**: после
   *     нажатия «Повторить» `status.last_turn` обновится только по финалу, и
   *     плашка висела бы всё продолжение хода. Снятие человека её гасит, пока
   *     исход хода не сменился, — двумя источниками: серверной меткой
   *     `status.dismissed_error_turn_key` (сквозной, видна всем клиентам) и
   *     локальной `dismissedDurableErrorBySession` (мгновенный фидбек того
   *     клиента, что нажал, и фоллбек для старого ядра/гибрида, где серверной
   *     метки нет);
   *  3. приоритет — у живого события (`liveError`): у него есть текст и
   *     LLM-тип ошибки, у durable-проекции — только причина (одна плашка за раз).
   *
   * **Архивная** сессия (`sessionArchived`): durable-проекции нет вовсе, живая
   * есть без кнопки «Повторить» — архив read-only (PROP-154), повтор ответил бы
   * `409 SESSION_ARCHIVED`. Снятие метки при этом разрешено: это view-state.
   *
   * Запоздавший догон журнала (старое `stream.error` после успешного
   * продолжения хода) плашку **не ставит вовсе** — `transportStore` решает это
   * в момент установки по `turn_id` и `status.last_turn`, а не по времени
   * прихода: у догона «время прихода» — всегда сейчас, поэтому сравнивать его с
   * серверной записью бессмысленно.
   */
  const durableConfirmsError = !lastTurn || lastTurn.outcome === 'error' || finalError?.live === true
  /** (A) Живая ошибка этого клиента — как было: текст и тип от события. */
  const liveError = !!finalError && durableConfirmsError && !retryActive
  /** Durable-причина плашки (только повторяемые причины, только исход `error`). */
  const durableStopReason = durableStopReasonOf(lastTurn)
  /**
   * (B) Durable-ошибка: исход хода — ошибка с повторяемой причиной, ход **не**
   * идёт и человек этот исход ещё не снял (серверная метка либо локальная).
   *
   * В **архивной** сессии durable-формы нет вовсе (PROP-154: архив read-only):
   * повтор упёрся бы в `409 SESSION_ARCHIVED`, а сама причина уже видна
   * durable-записью `execution_stopped` в ленте. Живая ошибка показывается —
   * она описывает событие, а не предлагает действие.
   *
   * Архивность известна только когда запись сессии уже в сторе
   * (`sessionKnownInStore`): иначе `archived_at` неизвестен, и плашка могла бы
   * мигнуть в архивной сессии кнопкой, которая гарантированно даст `409`.
   */
  const durableErrorDismissed = currentTurnKey !== null
    && (dismissedErrorTurnKey === currentTurnKey
      || dismissedDurableErrorBySession[sessionId] === currentTurnKey)
  const durableError = !!durableStopReason
    && !turnRunning
    && !retryActive
    && !durableErrorDismissed
    && !sessionArchived
    && sessionKnownInStore
  const showFinalError = !inputExpanded && !isSubagent && (liveError || durableError)

  const handleFork = useCallback(
    async (msg: MessageData) => {
      if (forkingRef.current) return
      forkingRef.current = true
      try {
        const fork = await useSessionsStore.getState().forkSession(sessionId, {
          message_id: msg.id || undefined,
          message_index: msg.index,
        })
        if (fork) {
          notify({ text: t('chat.message.forked'), type: 'info', category: 'message', sessionId })
          useUIStore.getState().openTab({
            id: `chat-${fork.id}`,
            type: 'chat' as const,
            title: fork.name || fork.id,
            data: { sessionId: fork.id, projectId: fork.project_id || undefined },
          })
          if (msg.role === 'user' && msg.content) {
            useChatStore.getState().setRetryInput(fork.id, msg.content)
          }
        }
      } catch (e) {
        notify({ text: `${t('chat.error.forkFailed')} ${(e as Error).message}`, type: 'error', category: 'error', sessionId })
      } finally {
        forkingRef.current = false
      }
    },
    [sessionId, notify, t]
  )

  // «Повторить» после терминальной ошибки хода — **продолжение того же хода**,
  // а не повторная отправка реплики.
  //
  // Почему серверный resume, а не `enqueueMessage` (прежняя реализация):
  // после терминальной ошибки ядро вычищает очередь (`_removeProcessed`), так
  // что «повторить провайдерский запрос» нечего, а повторная отправка текста
  // новой репликой — другой ход. Хуже того, прежний путь отключал упавшую
  // реплику (`toggleMessage` → `disabled`), а отключённая user-реплика гасит
  // **весь свой ход** (`suppressDisabledTurns`,
  // `core/src/engine/context/disabled-turns.ts`): из контекста модели исчезали
  // все уже сделанные шаги и их tool-результаты, и агент выполнял работу заново
  // (повторяя побочные эффекты инструментов). Отсюда репорт владельца: «агент
  // прерван после 100+ шагов, а повторяется последняя реплика».
  //
  // Сервер (`POST /sessions/:id/recovery/retry`) продолжает тот же ход с точки
  // обрыва: реплика уже в истории, дедупликация по `metadata.stream_id` не даёт
  // материализовать её повторно, шаги и их результаты остаются в контексте.
  //
  // Ответы: 202 (`started`/`resumed`/`retried`/`queued`) — повтор запущен;
  // 200 `nothing_to_resume` — повторять нечего (плашка устарела: снимаем её
  // локально и сквозной серверной меткой `POST /:id/dismiss-error`);
  // 409 `LOCKED` — сессия занята ходом.
  const handleRetryLastFailed = useCallback(async () => {
    // Плашку снимаем **сразу** при нажатии (оптимистично): запрос идёт секунды,
    // и до ответа человек видел «кнопка не нажалась» — жал повторно и получал
    // «сессия занята» (репорт владельца). При 409 ниже плашку вернёт серверная
    // сводка/событие, если ход действительно идёт.
    useChatStore.getState().setFinalStreamError(sessionId, null)
    try {
      const result = await synthApi.recoveryRetry(sessionId)
      if (result?.status === 'nothing_to_resume') {
        // Durable-плашка событием не снимается: она — проекция серверного
        // `status.last_turn`, а сервер в этом исходе его не поменял (повторять
        // нечего). Отмечаем текущий `turnKey` снятым — плашка исчезнет и не
        // вернётся, пока исход хода тот же; новый исход (другой `turnKey`)
        // покажет её снова. Если ключа нет (legacy-сессия без исхода) — снимать
        // нечего: durable-плашки у неё и не было.
        if (currentTurnKey !== null) {
          useChatStore.getState().dismissDurableError(sessionId, currentTurnKey)
          // Та же отметка — на сервер (сквозное снятие): локальная живёт в
          // памяти этого клиента, поэтому на другом устройстве/после
          // перезагрузки плашка возвращалась, хотя повторять нечего. Best-effort:
          // 404 (старое ядро; в гибриде запрос форвардится владельцу данных, а
          // старое удалённое ядро тоже ответит 404) и 403 (нет чтения сессии) —
          // норма, локальная отметка уже стоит и гасит плашку здесь.
          try {
            await synthApi.dismissSessionError(sessionId)
          } catch {
            // Молча: снятие плашки не должно ломать чат и показывать ошибку.
          }
        }
        notify({
          text: t('chat.streamError.nothingToRetry'),
          type: 'info',
          category: 'system',
          sessionId,
        })
        return
      }
      notify({ text: t('chat.streamError.retrySent'), type: 'info', category: 'message', sessionId })
    } catch (e) {
      // 409 — сессия занята (ход идёт): не ошибка сети, а состояние — плашку
      // не трогаем (durable-отметку тоже: исход хода не менялся), повтор
      // возможен после завершения хода.
      const status = (e as { status?: number } | null)?.status
      const code = (e as { code?: string } | null)?.code
      if (status === 409 || code === 'LOCKED') {
        notify({ text: t('chat.recovery.locked'), type: 'warning', category: 'system', sessionId })
        return
      }
      notify({ text: `${t('chat.error.retryLast')} ${(e as Error).message}`, type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, notify, t, currentTurnKey])

  // Гибрид: истекла серверная сессия (`remote_auth_expired`) — повтор запроса
  // бессмысленен, нужен повторный вход. `logout()` отключает гибрид и показывает
  // экран входа с предзаполненным сервером.
  const handleHybridLogin = useCallback(() => {
    void useAuthStore.getState().logout()
  }, [])

  /**
   * Тупик `context_length`: смысловое действие — **сжать контекст**.
   *
   * Повтор того же запроса упёрся бы в то же окно модели, а компактизация
   * освобождает место. Тот же вызов и та же обработка ответа, что у кнопки
   * «Компактизация» в диалоге подтверждения отправки (`ChatInput`): `after_tokens`
   * сразу обновляет индикатор заполнения окна, иначе он держит старый счётчик
   * до следующего хода. Плашку ошибки не снимаем — она гаснет сама после
   * успешного повтора хода (или снятия человеком).
   */
  const handleCompactContext = useCallback(async () => {
    if (compactingRef.current) return
    compactingRef.current = true
    try {
      const result = await synthApi.compactContext(sessionId)
      if (result.compressed === false) {
        // Сжимать нечего (короткая история) — плашка остаётся, человек выберет
        // другое действие (другая модель/новая сессия).
        notify({
          text: t('chat.context.compactionNothing'),
          type: 'info',
          category: 'message',
          sessionId,
        })
        return
      }
      if (typeof result.after_tokens === 'number') {
        useChatStore.getState().setContextUsage(sessionId, {
          tokens: result.after_tokens,
          limit: contextUsage.windowTokens,
          estimated: contextUsage.isEstimated,
        })
        notify({
          text: t('chat.streamError.compactDone', { tokens: result.after_tokens }),
          type: 'success',
          category: 'message',
          sessionId,
        })
        return
      }
      notify({
        text: t('chat.context.compactionDone'),
        type: 'success',
        category: 'message',
        sessionId,
      })
    } catch {
      // Причину по коду не различаем: текст сервера пользователю не показываем.
      notify({
        text: t('chat.context.compactionFailed'),
        type: 'error',
        category: 'error',
        sessionId,
      })
    } finally {
      compactingRef.current = false
    }
  }, [sessionId, contextUsage.windowTokens, contextUsage.isEstimated, notify, t])

  /**
   * Тупик `output_limit`: повтор не вырастит `max_tokens`, а человек может
   * поднять лимит вывода — открываем правую панель на вкладке «Параметры»
   * (`SessionSettingsTab`, поле `maxTokens`).
   */
  const handleOpenOutputSettings = useCallback(() => {
    const ui = useUIStore.getState()
    ui.setRightPanelOpen(true)
    ui.setRightPanelTab('params')
  }, [])

  // B8: возобновление дочерней сессии (плашка в дочерней сессии)
  const handleResumeSubagent = useCallback(async () => {
    try {
      await synthApi.resumeSubagent(sessionId)
      // Состояние «Возобновление…» придёт событием subagent.resume.started
    } catch (e) {
      notify({ text: `${t('chat.subagent.resumeFailed')}: ${(e as Error).message}`, type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, notify, t])

  /**
   * ADR-155: продолжение дочерней сессии инициирует **родитель**.
   *
   * Служебный resume ребёнка отдаёт итог вызывающему, а у отдельной кнопки
   * вызывающего нет — результат просто некому доставить (именно это раньше
   * писалось в историю родителя и рвало пары tool-вызовов). Поэтому кнопка
   * просит родителя: отправляет ему сообщение, родитель вызывает
   * `task({resume_session_id})` и получает итог обычным tool-результатом.
   * Связки нет (legacy-сессия без `parent_id`) — прежний прямой resume.
   */
  const handleAskParentToContinue = useCallback(async () => {
    if (!parentSessionId) {
      void handleResumeSubagent()
      return
    }
    const reason = lastSessionError?.stopReason
      ?? lastSessionError?.errorType
      ?? t('chat.subagent.errorStopped')
    try {
      await synthApi.enqueueMessage(
        parentSessionId,
        t('chat.subagent.askParentPrompt', {
          id: sessionId,
          agent: childAgentRole ?? '—',
          reason,
        }),
      )
      notify({ text: t('chat.subagent.askParentSent'), type: 'info', category: 'system', sessionId })
    } catch (e) {
      notify({ text: `${t('chat.subagent.askParentFailed')}: ${(e as Error).message}`, type: 'error', category: 'error', sessionId })
    }
  }, [parentSessionId, sessionId, childAgentRole, lastSessionError, handleResumeSubagent, notify, t])

  const handleStopSubagentResume = useCallback(async () => {
    try {
      await synthApi.stopGeneration(sessionId)
    } catch {
      // ignore
    }
  }, [sessionId])

  const handleCopy = useCallback(
    // Копируем видимый текст, а не legacy-`content`: там reasoning и вызовы
    // инструментов (`buildContentFromParts`) — на экране их блоки отдельные.
    async (msg: MessageData, plain?: boolean) => {
      const liveMap = useChatStore.getState().partsBySession[sessionId]?.[msg.id ?? '']
      // Как в рендере (`ChatMessage`): у финального сообщения «застрявшие»
      // live-тексты шага не используются, сливаются только tool-части.
      const liveParts = resolveLiveParts(liveMap ? Object.values(liveMap) : undefined, {
        isLive: msg.status === 'streaming',
        dtoParts: msg.parts,
      })
      const copied = await copyMessageText(msg, plain ? 'plain' : 'markdown', liveParts)
      if (copied) {
        notify({ text: t('chat.message.copied'), type: 'info', category: 'message', sessionId })
      }
    },
    [notify, t, sessionId]
  )

  const handleToggle = useCallback(
    async (msg: MessageData) => {
      try {
        if (!msg.id) return
        const result = await synthApi.toggleMessage(sessionId, msg.id)
        // ADR-118 §7: локальное состояние адресуется по `id` (индекс нестабилен).
        if (msg.id) updateMessageById(sessionId, msg.id, { disabled: result.disabled })
        notify({
          text: result.disabled ? t('chat.message.disabled') : t('chat.message.enabled'),
          type: 'info',
          category: 'message',
          sessionId,
        })
      } catch {
        notify({ text: t('chat.error.toggleMessage'), type: 'error', category: 'error', sessionId })
      }
    },
    [sessionId, updateMessageById, notify, t]
  )

  const handlePin = useCallback(
    async (msg: MessageData) => {
      try {
        if (!msg.id) return
        const result = await synthApi.pinMessage(sessionId, msg.id)
        if (msg.id) updateMessageById(sessionId, msg.id, { pinned: result.pinned })
        notify({
          text: result.pinned ? t('chat.message.pinned') : t('chat.message.unpinned'),
          type: 'info',
          category: 'message',
          sessionId,
        })
      } catch {
        notify({ text: t('chat.error.pinMessage'), type: 'error', category: 'error', sessionId })
      }
    },
    [sessionId, updateMessageById, notify, t]
  )

  /**
   * ADR-118 §10: pin на **контейнере хода** — пин всех сегментов хода.
   * Серверный вызов — пакетный (`POST /messages/:id/batch`), локальное
   * состояние адресуется по `id` (индекс нестабилен).
   */
  const handlePinTurn = useCallback(
    async (segments: MessageData[]) => {
      const targets = segments.filter((m) => !!m.id)
      if (targets.length === 0) return
      const pinned = !targets.every((m) => m.pinned)
      try {
        await synthApi.batchMessages(
          sessionId,
          'pin',
          targets.map((m) => m.id!),
          pinned,
        )
        for (const m of targets) {
          updateMessageById(sessionId, m.id!, { pinned })
        }
        notify({
          text: pinned ? t('chat.message.pinned') : t('chat.message.unpinned'),
          type: 'info',
          category: 'message',
          sessionId,
        })
      } catch {
        notify({ text: t('chat.error.pinMessage'), type: 'error', category: 'error', sessionId })
      }
    },
    [sessionId, updateMessageById, notify, t]
  )

  const handleDelete = useCallback(
    async (msg: MessageData) => {
      const ok = await confirm({ title: t('chat.actions.deleteConfirm'), variant: 'danger' })
      if (!ok) return
      try {
        if (!msg.id) return
        await synthApi.deleteMessage(sessionId, msg.id)
        // Снимок ниже не увидит удалённое **самое новое** сообщение — защита от
        // гонки `ord > maxOrd` (`mergeServerMessages`) сохранила бы его;
        // удаление адресуем явно по id (multi-client — `message.deleted`).
        useChatStore.getState().removeMessageById(sessionId, msg.id)
        const result = await synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT })
        // ADR-118 §5: мерж с живым состоянием (см. первичную загрузку).
        applyHistoryPage(sessionId, result)
        notify({ text: t('chat.message.deleted'), type: 'info', category: 'message', sessionId })
      } catch {
        notify({ text: t('chat.error.deleteMessage'), type: 'error', category: 'error', sessionId })
      }
    },
    [sessionId, notify, t]
  )

  const handleRetry = useCallback(
    async (msg: MessageData) => {
      const ok = await confirm({ title: t('chat.actions.retryConfirm'), variant: 'warning' })
      if (!ok) return
      try {
        if (!msg.id) return
        const result = await synthApi.retryMessage(sessionId, msg.id)
        const reloadResult = await synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT })
        // ADR-118 §5: мерж с живым состоянием (см. первичную загрузку).
        applyHistoryPage(sessionId, reloadResult)
        // ADR-115: вложения возвращаются в композер вместе с текстом (маркеры
        // уже в `content` — повторной вставки не будет). `restore` — до
        // `setRetryInput`, чтобы к моменту появления текста чипы уже были.
        // Потолка у черновика нет (решение владельца 2026-12-02): лимит
        // проверяется на отправке, иначе часть вложений терялась бы молча.
        restoreAttachmentsFromMessage(sessionId, msg.parts, { limit: null })
        setRetryInput(sessionId, result.content)
        notify({ text: t('chat.message.retrying'), type: 'info', category: 'message', sessionId })
      } catch {
        notify({ text: t('chat.error.retryMessage'), type: 'error', category: 'error', sessionId })
      }
    },
    [sessionId, setRetryInput, notify, t]
  )

  const handleDebug = useCallback(
    (msg: MessageData) => {
      if (msg.debug_data && Object.keys(msg.debug_data as object).length > 0 && msg.id) {
        // ADR-118 §7: отладка адресуется по `id` сообщения (индекс нестабилен).
        openDebugModal(sessionId, msg.id)
      } else {
        notify({ text: t('chat.debug.noData'), type: 'info', category: 'system', sessionId })
      }
    },
    [openDebugModal, notify, t, sessionId]
  )

  const handleSummarizeNow = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение (сервер ответил бы 409).
    if (sessionArchived) return
    try {
      await synthApi.summarizeSession(sessionId)
      setSummarizationPending(sessionId, false)
      notify({ text: t('rightPanel.context.summarizeEnqueued'), type: 'info', category: 'queue', sessionId })
    } catch {
      notify({ text: t('rightPanel.context.summarizeError'), type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, setSummarizationPending, notify, t, sessionArchived])

  const handleCancelSummarization = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение (сервер ответил бы 409).
    if (sessionArchived) return
    try {
      await synthApi.cancelSummarization(sessionId)
      setSummarizationPending(sessionId, false)
      notify({ text: t('rightPanel.context.summarizationCancelled'), type: 'info', category: 'system', sessionId })
    } catch {
      // ignore
    }
  }, [sessionId, setSummarizationPending, notify, t, sessionArchived])

  // --- Selection mode handlers ---

  const handleToggleSelect = useCallback((messageId: string) => {
    useChatStore.getState().toggleMessageSelection(sessionId, messageId)
  }, [sessionId])

  const handleSelectRange = useCallback((fromMessageId: string, toMessageId: string) => {
    useChatStore.getState().selectMessageRange(sessionId, fromMessageId, toMessageId)
  }, [sessionId])

  // --- Forward confirm ---

  const handleForwardConfirm = useCallback(async (targetSessionId: string, position: 'after' | 'before', summarize: boolean) => {
    const fm = useUIStore.getState().forwardMode
    if (!fm.active || !fm.sourceSessionId) return

    try {
      if (fm.mode === 'forward') {
        const sorted = [...fm.sourceIndices].sort((a, b) => a - b)
        const msgs = messagesBySession[sessionId] || []
        const selectedMsgs = sorted.map(i => msgs[i]).filter(Boolean)
        if (selectedMsgs.length === 0) return
        const lastSelected = selectedMsgs[selectedMsgs.length - 1]
        // Use seq numbers, not indices
        const fromSeq = selectedMsgs[0].seq ?? sorted[0] + 1
        const toSeq = lastSelected.role === 'user' && selectedMsgs.length > 1
          ? selectedMsgs[selectedMsgs.length - 2].seq ?? sorted[sorted.length - 2] + 1
          : lastSelected.seq ?? sorted[sorted.length - 1] + 1

        await synthApi.mergeMessages(targetSessionId, sessionId, {
          sourceRange: [fromSeq, toSeq],
          position,
        })

        if (lastSelected.role === 'user') {
          useChatStore.getState().setRetryInput(targetSessionId, lastSelected.content)
        }

        notify({ text: t('chat.selection.copied'), type: 'success', category: 'message', sessionId })
      } else {
        await synthApi.addSessionReference(targetSessionId, sessionId, {
          messageRange: [1, messages.length || 9999],
          position,
          autoSummarize: summarize,
        })
        notify({ text: `Ссылка на сессию добавлена`, type: 'success', category: 'message', sessionId })
      }

      useUIStore.getState().cancelForwardMode()
    } catch (e) {
      notify({ text: `Ошибка: ${(e as Error).message}`, type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, messagesBySession, messages.length, notify, t])

  // Register forward confirm handler in UIStore
  useEffect(() => {
    useUIStore.getState().forwardConfirmAction = handleForwardConfirm
    return () => {
      const state = useUIStore.getState()
      if (state.forwardConfirmAction === handleForwardConfirm) {
        state.forwardConfirmAction = null
      }
    }
  }, [handleForwardConfirm])

  const handleUpdateNote = useCallback(async (noteId: string, content: string) => {
    // PROP-154: архивная сессия — заметки только для чтения.
    if (sessionArchived) return
    try {
      const result = await synthApi.updateStickyNote(sessionId, noteId, { content })
      setStickyNotes(sessionId, result.notes)
    } catch {
      notify({ text: t('common.saveError'), type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, setStickyNotes, notify, t, sessionArchived])

  const handleToggleNote = useCallback(async (noteId: string, disabled: boolean) => {
    // PROP-154: архивная сессия — заметки только для чтения.
    if (sessionArchived) return
    try {
      const result = await synthApi.updateStickyNote(sessionId, noteId, { disabled })
      setStickyNotes(sessionId, result.notes)
    } catch {
      // ignore
    }
  }, [sessionId, setStickyNotes, sessionArchived])

  const handleDeleteNote = useCallback(async (noteId: string) => {
    // PROP-154: архивная сессия — заметки только для чтения.
    if (sessionArchived) return
    const ok = await confirm({
      title: t('chat.notes.deleteTitle'),
      message: t('chat.notes.deleteConfirm'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const result = await synthApi.deleteStickyNote(sessionId, noteId)
      setStickyNotes(sessionId, result.notes)
    } catch {
      notify({ text: t('common.saveError'), type: 'error', category: 'error', sessionId })
    }
  }, [sessionId, setStickyNotes, notify, t, sessionArchived])

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden bg-background w-full">
      {summarizationPending && !isSubagent && !sessionArchived && (
        <div className="flex items-center gap-2 px-4 py-2 bg-status-warning/10 border-b border-status-warning/20">
          <span className="text-xs text-status-warning flex-1">
            {t('rightPanel.context.summarizationPendingBanner')}
          </span>
          <button
            onClick={handleSummarizeNow}
            className="rounded px-2 py-0.5 text-xs font-medium text-status-warning hover:bg-status-warning/10 transition-colors"
          >
            {t('rightPanel.context.summarizeNow')}
          </button>
          <button
            onClick={handleCancelSummarization}
            className="rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {stickyNotes.length > 0 && (
        <StickyNotesPanel
          notes={stickyNotes}
          onUpdate={handleUpdateNote}
          onToggle={handleToggleNote}
          onDelete={handleDeleteNote}
          readOnly={sessionArchived}
        />
      )}

      {isEmpty && !isReadOnly ? (
        <div className="relative flex flex-1 flex-col items-center justify-center gap-2">
          <SessionComposer
            controller={composer}
            agents={agentsRef.current}
            isStreaming={isStreaming}
            expanded={false}
            onToggleExpand={() => setInputExpanded((v) => !v)}
            showQueue={false}
          />
          {/* В пустом чате выделять нечего — в тулбаре только «Вид и плотность». */}
          <ChatSelectionToolbar sessionId={sessionId} selectionEnabled={false} />
        </div>
      ) : (
        // Обёртка `relative` вокруг зоны ленты и композера: плавающий тулбар
        // выделения позиционируется от её верха, т.е. всегда НИЖЕ панели
        // заметок и баннера сжатия (они лежат выше, в корне вкладки).
        <div
          data-testid="chat-body"
          className="relative flex min-h-0 flex-1 flex-col"
        >
          {!inputExpanded && (
            <MessageList
              ref={messageListRef}
              messages={messages}
              turn={activeTurn}
              sessionId={sessionId}
              projectId={activeProjectId ?? undefined}
              onCopy={handleCopy}
              onToggle={handleToggle}
              onPin={handlePin}
              onPinTurn={handlePinTurn}
              onDelete={handleDelete}
              onRetry={handleRetry}
              onDebug={handleDebug}
              onFork={handleFork}
              readOnly={isReadOnly}
              isSubagent={isSubagent}
              selectionMode={selectionMode}
              selectedIds={selectedIds}
              onToggleSelect={handleToggleSelect}
              onSelectRange={handleSelectRange}
              hasOlder={historyPage?.hasMore === true}
              onLoadOlder={handleLoadOlder}
            />
          )}

          {/*
            Композерная зона, часть 1 — плашки **вне** композера (финальная
            ошибка хода, остановка/возобновление саб-агента). Ритм тот же, что
            внутри `SessionComposer`: `flex flex-col gap-2`. Контейнер ничего не
            занимает, когда плашек нет (невидимые не рендерятся, `gap` действует
            только между фактическими элементами), поэтому пустые отступы не
            рисуются.
          */}
          <CompletedSessionBanner sessionId={sessionId} />
          {/* PROP-154: архивная сессия — read-only: та же плашка, что в правой
              панели (`ArchiveReadOnlyBanner`), над композером — рядом с
              плашкой «сессия завершена». */}
          {sessionArchived && (
            <div data-testid="chat-archive-banner" className="mx-auto w-4/5 shrink-0">
              <ArchiveReadOnlyBanner kind="session" />
            </div>
          )}
          {(isSubagent || showFinalError || showRecoveryBanner) && (
            <div
              data-testid="chat-composer-zone"
              className="flex shrink-0 flex-col gap-2"
            >
              {/* Живая ошибка — есть текст и тип от события. В архивной сессии
                  плашка остаётся, а действие снимается: «Повторить» на архиве
                  гарантированно ответит `409` (архив read-only, PROP-154). */}
              {showFinalError && liveError && finalError && (
                <StreamErrorPanel
                  error={finalError.error}
                  errorType={finalError.errorType}
                  onRetry={sessionArchived ? undefined : handleRetryLastFailed}
                  onHybridLogin={handleHybridLogin}
                  // Действия тупиков: сжатие контекста и лимит вывода — правка
                  // сессии, в архиве недоступны (read-only, PROP-154).
                  onCompact={sessionArchived ? undefined : () => void handleCompactContext()}
                  onOpenOutputSettings={sessionArchived ? undefined : handleOpenOutputSettings}
                />
              )}

              {/* Durable-проекция плашки — только когда живой ошибки нет
                  (приоритет у живого события: у него есть текст и тип). */}
              {showFinalError && !liveError && durableError && durableStopReason && (
                <StreamErrorPanel
                  stopReason={durableStopReason}
                  onRetry={handleRetryLastFailed}
                />
              )}

              {showRecoveryBanner && (
                <div
                  data-testid="chat-recovery-banner"
                  className="shrink-0 mx-auto w-4/5 rounded-lg border border-status-warning/20 bg-status-warning/5"
                >
                  <div className="flex items-center gap-2 px-3 py-1.5">
                    <Icon
                      name="information"
                      className="size-3.5 shrink-0 text-status-warning"
                    />
                    <span className="min-w-0 flex-1 text-xs text-status-warning">
                      {t('chat.recovery.banner.title')}
                      <span className="block text-[0.625rem] text-muted-foreground">
                        {t('chat.recovery.banner.body', { attempts: String(recoveryAttempts) })}
                      </span>
                    </span>
                    <RecoveryRetryButton
                      recovery={recovery}
                      className="bg-status-warning/15 text-status-warning hover:bg-status-warning/25"
                    />
                  </div>
                </div>
              )}

              {isSubagent && (
                <SubagentResumeBar
                  sessionId={sessionId}
                  lastError={lastSessionError}
                  onResume={handleResumeSubagent}
                  {...(parentSessionId ? { onAskParent: () => void handleAskParentToContinue() } : {})}
                  onStop={handleStopSubagentResume}
                  recoveryExhausted={recoveryExhausted}
                  onRecoveryStarted={() => void reloadSessionState()}
                />
              )}
            </div>
          )}

          {isInputBlocked ? (
            // Ввода нет: дочерняя сессия саб-агента (запрет ввода — UI + ядро)
            // или сессии больше нет (удалена: 404). Плашка одна, текст
            // — по причине; зазоры всё равно даёт контейнер ритма (сверху —
            // `pt-2`, снизу — `mb-2` у самой плашки): собственных `mt-*`/`mb-*`
            // у неё нет.
            <div
              data-testid="chat-readonly-zone"
              className="flex shrink-0 flex-col gap-2 pt-2"
            >
              <div className="mx-auto mb-2 w-4/5 rounded-xl border border-border/60 bg-surface-subtle px-4 py-3 text-center">
                <p className="text-xs text-muted-foreground">
                  {t(isSubagent ? 'chat.input.readOnlySubagent' : 'chat.input.readOnly')}
                </p>
              </div>
            </div>
          ) : (
            // Композерная зона, часть 2: плашка «отправка заблокирована», панель
            // очереди и поле ввода — общим компонентом (`SessionComposer`).
            // Баннеры (контекст, права, вопросы) — слотами: их порядок прежний.
            // Вертикальный ритм задаёт контейнер композера (`gap-2` + `pt-2`),
            // у самих плашек своих `mt-*`/`mb-*` нет — поэтому интервал до
            // плашек из `chat-composer-zone` выше равен интервалу между ними.
            <SessionComposer
              controller={composer}
              agents={agentsRef.current}
              isStreaming={isStreaming}
              expanded={inputExpanded}
              onToggleExpand={() => setInputExpanded((v) => !v)}
              banner={<ComposerBanners sessionId={sessionId} />}
              readOnly={sessionArchived}
            >
              {/* PROP-154: в архивной сессии подтверждения прав и вопросы не
                  показываются: ответ ушёл бы в `409 SESSION_ARCHIVED`. */}
              {!sessionArchived && (
                <>
                  <PermissionRequestBar sessionId={sessionId} />
                  <QuestionDock sessionId={sessionId} />
                </>
              )}
            </SessionComposer>
          )}

          {/* Плавающий тулбар (режим выделения + «Вид и плотность»); внутри
              `chat-body` — под панелью заметок. Выделение — только в изменяемой
              сессии с лентой (не read-only/архив/развёрнутый композер). */}
          <ChatSelectionToolbar
            sessionId={sessionId}
            selectionEnabled={!isReadOnly && !inputExpanded && !isEmpty}
          />
        </div>
      )}

      {debugMessage?.debug_data && Object.keys(debugMessage.debug_data).length > 0 && (
        <DebugModal
          debug={debugMessage.debug_data as import('@/stores/chatStore').DebugData}
          onClose={closeDebugModal}
        />
      )}

    </div>
  )
}
