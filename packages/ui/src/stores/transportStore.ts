// Стор транспорта: состояние соединения, действия клиента (отправка, стоп,
// переключение транспорта) и публичная поверхность осей, вынесенных из этого
// файла декомпозицией ADR-095 — `transport/history.ts` (T1),
// `transport/live-turn.ts` (T2), `transport/queue.ts` (T3),
// `transport/dispatcher/*` + `transport/event-seq.ts` (T4). Публичные имена
// осей реэкспортируются ниже: потребители (`Header`, `ChatTab`, `ProjectsTab`,
// `MessageList`, `useStaleTurnGuard`) импортируют их отсюда же.
import { useChatStore } from './chatStore'
import { useInstanceCapabilitiesStore } from './instanceCapabilitiesStore'
import { usePermissionStore } from './permissionStore'
import { useSessionsStore } from './sessionsStore'
import { createDispatcher } from './transport/dispatcher'
import { maxEventSeq } from './transport/event-seq'
import { applyHistoryPage, restoreLiveTurnFromHistory } from './transport/history'
import { isTurnActive, restoreLiveTurnFromSession } from './transport/live-turn'
import { messageFromSnapshot } from './transport/queue'
import { useUIStore } from './useUIStore'
import { notifyMessage } from '@/hooks/useNotification'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { expireSession } from '@/lib/api/sessionPulse'
import { sessionsApi } from '@/lib/api/sessions'
import { synthApi } from '@/lib/api/synthApi'
import { MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE, TransportClient } from '@/lib/api/transport'
import { i18nText } from '@/lib/i18n/text'
import { MESSAGE_MODEL_VERSION, supportsMessageModel } from '@itphx/synth-shared/types'
import { create } from 'zustand'
import type { TransportMode } from './useUIStore'
import type { TerminalPromptContext } from '@/lib/api/sessions'
import type { TransportDisconnectReason, TransportKind } from '@/lib/api/transport'
import type { PromptAcceptedResponse, SteerMode } from '@itphx/synth-shared/types'

export {
  HISTORY_REFRESH_MIN_INTERVAL_MS,
  __resetHistoryMergeForTests,
  applyHistoryPage,
  isLiveStreamingMessage,
  maxServerOrd,
  mergeHistory,
  mergeServerMessages,
  restoreLiveTurnFromHistory,
} from './transport/history'
export type { HistoryPageInfo } from './transport/history'

export {
  LIVE_RESTORE_THROTTLE_MS,
  TURN_FOREIGN_TERMINAL_SILENCE_MS,
  TURN_START_GRACE_MS,
  __resetLiveRestoreThrottleForTests,
  isTurnEvent,
  lastEventAtBySession,
  lastTurnEventAtBySession,
  restoreLiveTurnFromSession,
  sessionSilenceMs,
} from './transport/live-turn'

// Диспетчер событий шины вынесен в `transport/dispatcher/` (ADR-095, шаг T4):
// `createDispatcher` — единственная точка входа, группы обработчиков по
// семействам событий и их общие швы живут в `dispatcher/*`, точка догона — в
// `transport/event-seq.ts`. Публичная поверхность модуля сохранена
// реэкспортом ниже (73 тест-файла импортируют `createDispatcher` отсюда же).
export { createDispatcher } from './transport/dispatcher'
export { resetEventSeqTracking } from './transport/event-seq'
export {
  TREE_REFRESH_DEBOUNCE_MS,
  __resetTreeRefreshForTests,
  closeHungTurn,
  closeTurnIfServerIdle,
  scheduleTreeRefresh,
} from './transport/dispatcher/support'

/**
 * Идентификатор отправки: уходит и в WS-кадр `send_message`, и в HTTP-тело
 * `POST /prompt` (`messageId`), поэтому серверный `message_id` (и `stream_id`
 * события `message.queued`) совпадает с id оптимистичной строки очереди.
 */
let sendSeq = 0
function nextStreamId(): string {
  sendSeq += 1
  return `stream-${sendSeq}-${Date.now()}`
}

/**
 * Ресинк после восстановления транспорта (PWA вернулась из фона / реконнект).
 *
 * Пока связи не было, другие клиенты могли удалить сессии и сообщения —
 * события об этом потеряны. После переподключения:
 * 1. перечитываем список сессий;
 * 2. закрываем center-tab'ы `chat-*`, чьих сессий больше нет (и чистим ленту);
 * 3. активному чату перечитываем историю — состав ленты приходит из снимка
 *    (`mergeServerMessages` убирает удалённые сообщения).
 *
 * Ошибки глушим: ресинк — уточнение, а не источник правды о ходе.
 *
 * Экспортируется для юнит-теста реконнекта (`resyncAfterReconnect` дёргается
 * только из `noteConnected`, поднять полноценный сокет в тесте нельзя).
 */
export async function resyncAfterReconnect(): Promise<void> {
  if (useTransportStore.getState().versionMismatch) return
  await useSessionsStore.getState().loadSessions()
  if (useTransportStore.getState().versionMismatch) return

  const known = new Set(useSessionsStore.getState().sessions.map((s) => s.id))
  for (const tab of [...useUIStore.getState().centerTabs]) {
    if (!tab.id.startsWith('chat-')) continue
    const sessionId = tab.id.slice('chat-'.length)
    if (!sessionId || known.has(sessionId)) continue
    useUIStore.getState().closeTab(tab.id)
    useChatStore.getState().clearSession(sessionId)
  }

  const activeTabId = useUIStore.getState().activeCenterTabId
  if (!activeTabId || !activeTabId.startsWith('chat-')) return
  const activeSessionId = activeTabId.slice('chat-'.length)
  if (!activeSessionId || !known.has(activeSessionId)) return
  try {
    const r = await synthApi.getSessionMessages(activeSessionId, { limit: MESSAGES_PAGE_LIMIT })
    applyHistoryPage(activeSessionId, r)
  } catch {
    // история недоступна — оставляем живое состояние ленты
  }
  // После реконнекта серверные признаки хода — источник истины: если маркеры
  // остались от убитого процесса, `restoreLiveTurnFromSession` закроет
  // зависший ход (иначе UI вечно показывал бы активность).
  //
  // Обратное тоже верно — и это отдельный класс дефекта (репорт): журнал
  // событий живёт в памяти процесса и рестарт его **не переживает**,
  // `turn.started`/`step.started` повторно не приходят, а ход на сервере
  // продолжается. Без снимка DTO клиент не открывает ни ход, ни шаг, и все
  // дельты молча отбрасываются (`ensureLiveMessage` → `undefined`). Поэтому
  // снимок читается **всегда** для активной chat-вкладки, а не только на
  // открытии вкладки (`ChatTab` → `restoreLiveTurnFromSession`).
  try {
    const session = await synthApi.getSession(activeSessionId)
    restoreLiveTurnFromSession(activeSessionId, session)
  } catch {
    // данные сессии недоступны — живое состояние не трогаем
  }
}

/**
 * Ответ на подтверждение уже принят (403 `APPROVAL_DENIED` с
 * `details.reason === 'already_consumed'`): полагать ошибкой нечего — запрос
 * закрыт, полосу надо убрать.
 */
function isAlreadyConsumed(err: unknown): boolean {
  const details = (err as { details?: { reason?: unknown } } | null)?.details
  return details?.reason === 'already_consumed'
}

/**
 * ADR-029: ожидание **восстановлено после рестарта инстанса**?
 *
 * Живой реестр подтверждений живёт в памяти процесса: после рестарта он
 * пуст, а ожидание остаётся в документе сессии (`Session.pendingApprovals`)
 * и приходит в снимке `GET /sessions/:id/permissions` с признаком
 * `restored: true`.
 *
 * Ответ на такое ожидание уходит **по HTTP** (`POST /sessions/:id/permissions/:approvalId`):
 * WS-кадр `permission_reply` знает только про живые ожидания (реестр
 * Authority в памяти процесса, привязки к восстановленному id нет).
 */
function isRestoredApproval(sessionId: string, approvalId: string): boolean {
  const requests = usePermissionStore.getState().requestsBySession[sessionId];
  return !!requests?.some((r) => r.approvalId === approvalId && r.restored === true);
}

/**
 * Фаза связи — источник истины для индикации в UI. `connected` оставлен без
 * изменения семантики (на нём завязаны Header и тесты), но он не различает
 * «первое подключение» и «потеря связи», поэтому для баннера/индикатора
 * используется `phase`.
 */
export type ConnectionPhase = 'connecting' | 'online' | 'reconnecting' | 'offline'

interface TransportState {
  transportMode: TransportMode
  activeTransport: TransportKind
  connected: boolean
  /** Текущая фаза связи. */
  phase: ConnectionPhase
  /** Момент входа в текущую фазу (мс). Не сбрасывается, если фаза не менялась. */
  phaseSince: number
  /** Было ли успешное подключение в этой загрузке страницы (connecting vs reconnecting). */
  hasEverConnected: boolean
  /** ADR-118 §8: модель сообщений инстанца не совпадает с клиентской. */
  versionMismatch: boolean
  openSessions: Set<string>

  connect: (mode: TransportMode, override?: 'ws' | 'sse') => void
  /**
   * Штатная остановка транспорта. `reason: 'auth'` — истёкшая сессия: флаг
   * `intentionalClose` у клиента выставлен (реконнекта не будет).
   */
  disconnect: (reason?: TransportDisconnectReason) => void
  /**
   * Принудительный перезапуск транспорта в обход guard'а идемпотентности
   * (`connect()` пропускает повтор к тому же транспорту). Нужен, когда
   * соединение выглядит открытым, но мертво (PWA после сна/смены сети).
   */
  restart: () => void
  setTransportMode: (mode: TransportMode) => void
  /**
   * ADR-118 §3: приём сообщения — **всегда** `202 {messageId, mode, position}`.
   * Ни SSE-ожидания, ни таймаута подтверждения: сервер отвечает сразу.
   * Возвращается принятый контракт — по `messageId` реплика показывается в ленте
   * оптимистично (статус доставки — «принято/в очереди/вмешательство»).
   * Ошибка (сеть/401/валидация) бросается.
   */
  sendMessage: (
    sessionId: string,
    text: string,
    agentRole?: string,
    provider?: string,
    model?: string,
    mode?: SteerMode,
    attachmentIds?: string[],
    context?: TerminalPromptContext,
    /**
     * ADR-118 §3: id попытки отправки (идемпотентность приёма). Композер держит
     * его стабильным, пока попытка не удалась (повтор после ошибки/двойной клик
     * не создаёт второе сообщение). Не задан — id генерируется здесь, как раньше.
     * `allowOverContext` — отправка поверх переполненного контекста (человек
     * подтвердил в диалоге): уходит в тело `POST /prompt`, сервер сам отключает
     * авторетраи такого хода.
     */
    options?: { streamId?: string; allowOverContext?: boolean },
  ) => Promise<PromptAcceptedResponse>
  cancel: (sessionId: string) => void
  /**
   * Ответ на запрос подтверждения. `true` — ответ доставлен (WS-кадр или HTTP),
   * `false` — доставить не удалось (полосу не убирать: запрос ещё открыт).
   */
  sendPermissionReply: (sessionId: string, approvalId: string, approved: boolean, once?: boolean) => Promise<boolean>
  /** «Остановить таймер» — та же семантика доставки, что у `sendPermissionReply`. */
  sendPermissionHold: (sessionId: string, approvalId: string) => Promise<boolean>
  markSessionOpen: (sid: string) => void
  markSessionClosed: (sid: string) => void
}

let transport: TransportClient | null = null
let transportReady = false
// Эффективный транспорт текущего клиента: 'ws' | 'sse' пока идёт подключение
// или соединение живо; null — клиент сброшен (disconnect/разрыв). Вместе с
// transport.getTransport() даёт идемпотентность connect() к тому же транспорту.
let activeKind: 'ws' | 'sse' | null = null
/**
 * Синхронный резерв режима на время асинхронного старта (ADR-118 §8).
 *
 * `connect()` сначала спрашивает `GET /api/v2/meta` и только потом зовёт
 * `client.connect()`, поэтому до этого момента `client.getTransport()` ещё
 * `disconnected` и guard идемпотентности его не видел. Двойной вызов в этом
 * окне (dev: StrictMode / профиль-настройка транспорта приходит после первого
 * маунта) создавал **второй** клиент, а первый оставался жить и доставлял те же
 * события второй раз (чанки применялись дважды). Резерв закрывает окно: пока
 * `connectingKind === actualMode`, повторный connect к тому же транспорту
 * пропускается.
 */
let connectingKind: 'ws' | 'sse' | null = null
/**
 * Было ли соединение в этой загрузке страницы. Первое подключение — обычный
 * старт; все следующие (после обрыва/возврата из фона/`restart`) — реконнект,
 * после которого нужен ресинк ленты и списка сессий.
 */
let everConnected = false
/** Ресинк уже запущен в текущем эпизоде соединения (WS: `onConnect` + `onBackendReady`). */
let resyncDoneThisEpisode = false

/** Сброс модульного состояния ресинка (тесты; между наборами держится модулем). */
export function __resetTransportResyncForTests(): void {
  everConnected = false
  resyncDoneThisEpisode = false
}

/** Перевести фазу связи, не сбрасывая `phaseSince`, если фаза не изменилась. */
function setPhaseIfChanged(next: ConnectionPhase): void {
  const state = useTransportStore.getState()
  if (state.phase === next) return
  useTransportStore.setState({ phase: next, phaseSince: Date.now() })
}

/** Успешное подключение: `online` и признак «связь уже была». */
function markOnline(): void {
  const state = useTransportStore.getState()
  const patch: Partial<TransportState> = { hasEverConnected: true }
  if (state.phase !== 'online') {
    patch.phase = 'online'
    patch.phaseSince = Date.now()
  }
  useTransportStore.setState(patch)
}

/** Зафиксировать успешное подключение: первый раз — запомнить, дальше — ресинк. */
function noteConnected(): void {
  if (!everConnected) {
    everConnected = true
    resyncDoneThisEpisode = true
    return
  }
  if (resyncDoneThisEpisode) return
  resyncDoneThisEpisode = true
  void resyncAfterReconnect().catch(() => {})
}

export function isTransportConnected(): boolean {
  return transportReady
}

// Очистка при HMR (hot module replacement)
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    transport?.disconnect();
    transport = null;
    transportReady = false;
    activeKind = null;
    connectingKind = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('offline', onBrowserOffline);
      window.removeEventListener('online', onBrowserOnline);
    }
  });
}

export const useTransportStore = create<TransportState>()((set, get) => ({
  transportMode: 'auto',
  activeTransport: 'disconnected',
  connected: false,
  phase: 'connecting',
  phaseSince: Date.now(),
  hasEverConnected: false,
  versionMismatch: false,
  openSessions: new Set(),

  connect: (mode: TransportMode, override?: 'ws' | 'sse') => {
    const actualMode = override || (mode === 'sse' ? 'sse' as const : 'ws' as const)

    // Идемпотентность: к тому же эффективному транспорту уже подключаемся или
    // подключены. Раньше это пересоздавало клиент и закрывало CONNECTING-сокет
    // (auto→ws + сохранённый prefs ws = один и тот же транспорт — см. ADR-024).
    // `connectingKind` закрывает окно асинхронного старта (проверка `/meta`):
    // клиент уже создан и зарезервирован, но `getTransport()` ещё `disconnected`.
    if (
      transport
      && activeKind === actualMode
      && (connectingKind === actualMode || transport.getTransport() === actualMode)
    ) {
      console.debug('[TransportStore] connect skipped (already', actualMode, ')')
      return
    }

    transport?.disconnect()
    transport = null
    transportReady = false
    activeKind = null
    connectingKind = null
    resyncDoneThisEpisode = false

    // Первое подключение — `connecting`, любое следующее — `reconnecting`
    // (связь уже была, значит это восстановление, а не старт приложения).
    const startPhase: ConnectionPhase = get().hasEverConnected ? 'reconnecting' : 'connecting'
    // `connecting` — всегда новый эпизод старта (в т.ч. поздний логин после
    // долгого простоя на экране входа): отметку времени обновляем, иначе
    // баннер «нет связи» вспыхнул бы сразу из-за старого phaseSince.
    if (get().phase !== startPhase || startPhase === 'connecting') {
      set({ phase: startPhase, phaseSince: Date.now() })
    }

    console.debug('[TransportStore] Connecting:', actualMode, '(mode=', mode, ')')
    const dispatcher = createDispatcher()

    const client = new TransportClient({
      // События покинутого клиента (обрыв/пересоздание/асинхронный старт в
      // пользу нового) не применяем: иначе одно событие доезжает дважды —
      // дельты складываются в задвоенный текст.
      onEvent: (event) => {
        if (transport !== client) return
        dispatcher(event)
      },
      onConnect: () => {
        if (transport !== client) return
        activeKind = actualMode
        if (actualMode === 'sse') {
          transportReady = true
          set({ connected: true, activeTransport: 'sse' })
          console.debug('[TransportStore] Connected (SSE):', client.getTransport())
          // SSE готов уже на `onopen`; WS ждёт кадр `connected` от backend.
          markOnline()
        } else {
          // WS: сокет открыт, но backend ещё не зарегистрировал клиента —
          // `online` только по `onBackendReady` (ниже).
          set({ connected: true })
          console.debug('[TransportStore] WS socket open, waiting for backend ready...')
        }
        noteConnected()
      },
      onBackendReady: () => {
        if (transport !== client) return
        activeKind = actualMode
        transportReady = true
        set({ connected: true, activeTransport: 'ws' })
        console.debug('[TransportStore] Backend ready:', client.getTransport())
        markOnline()
        noteConnected()
      },
      onDisconnect: (reason, closeCode) => {
        if (transport !== client) return
        // Обрыв/ручное закрытие: клиент больше не считается «активным» —
        // иначе форс-реконнект (ConnectionStatus) и auto-fallback WS→SSE
        // блокировались бы guard'ом идемпотентности.
        activeKind = null
        connectingKind = null
        transportReady = false
        // Следующее успешное подключение — новый эпизод: ресинк нужен снова.
        resyncDoneThisEpisode = false
        set({ connected: false })
        console.debug('[TransportStore] Disconnected:', reason)

        if (reason === 'manual') {
          // Выход из аккаунта: это не «потеря связи», а штатная остановка.
          setPhaseIfChanged('connecting')
          return
        }
        if (reason === 'auth') {
          // Канал закрыт сервером: `4401` — истёкшая сессия, `1008` —
          // несовместимый клиент. Реконнект и фоллбэк WS→SSE по этим причинам
          // **не** делаем: они не лечатся переподключением (сессию обновляет
          // только вход, версию — перезагрузка).
          if (closeCode === MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE) {
            // Не истёкшая сессия: разлогинивать нельзя. Но и «online» показывать
            // нечего — честная фаза потери связи, баннер даёт «Повторить».
            setPhaseIfChanged('reconnecting')
            return
          }
          // Идемпотентно: параллельные 401/закрытия дают один разлогин и одно
          // уведомление (`authPhase` уже `guest` при повторном входе сюда),
          // а транспорт останавливается через `disconnect('auth')`.
          expireSession()
          return
        }
        if (reason !== 'restart') {
          // network | heartbeat и прочие обрывы — восстанавливаемся.
          setPhaseIfChanged('reconnecting')
        }

        const failed = transport
        const failedKind = failed?.getTransport()

        // Одноразовый fallback WS→SSE в режиме auto. Для SSE (и когда транспорта
        // нет) НЕ пересоздаём клиент — TransportClient сам переподключается через
        // scheduleReconnect() с экспоненциальным backoff.
        if (get().transportMode === 'auto' && failedKind === 'ws' && failed) {
          console.debug('[TransportStore] Auto-fallback: switching to SSE')
          transport = null
          failed.disconnect()
          get().connect('auto', 'sse')
        }
      },
    })

    activeKind = actualMode
    connectingKind = actualMode
    transport = client
    // ADR-118 §8: **fail-closed** сверка версий модели сообщений. Сначала
    // возможности инстанса (`GET /api/v2/meta` — через
    // `instanceCapabilitiesStore`, единственную точку обращения к `/meta`);
    // при несовпадении — отказ подключения с понятным сообщением (тихая
    // деградация запрещена).
    const startTransport = (since: number | undefined) => {
      connectingKind = null
      // Без точки догона второй аргумент не передаём (чистый контракт connect).
      if (since === undefined) client.connect(actualMode)
      else client.connect(actualMode, { since })
    }
    void Promise.resolve()
      // `force: true` — сверка версий идёт против **живого** сервера: кэш
      // (60 с) мог бы скрыть обновление `messageModel` и привести к циклу
      // переподключений (сервер отклоняет клиента с 1008).
      .then(() => useInstanceCapabilitiesStore.getState().load({ force: true }))
      .then((caps) => {
        // Пока шла проверка, клиент мог быть заменён/сброшен — стартовать
        // покинутый клиент нельзя (иначе он жил бы параллельно с новым).
        if (transport !== client) return
        // Мета недоступна (`caps === null`) — подключаемся: гейт на сервере всё
        // равно отклонит несовместимый клиент.
        if (caps && !supportsMessageModel(caps)) {
          connectingKind = null
          activeKind = null
          transportReady = false
          set({ connected: false, activeTransport: 'disconnected', versionMismatch: true })
          notifyMessage({
            text: i18nText('chat.error.messageModelMismatch', {
              client: String(MESSAGE_MODEL_VERSION),
              server: String(caps?.messageModel ?? '?'),
            }),
            type: 'error',
            category: 'error',
          })
          client.disconnect()
          return
        }
        set({ versionMismatch: false })
        startTransport(maxEventSeq())
      })
      .catch(() => {
        if (transport !== client) return
        // Неожиданная ошибка загрузки возможностей (сам стор глотает ошибку
        // сети и отдаёт `null`) — подключаемся: гейт `messageModel=2` на
        // сервере всё равно откажет несовместимый клиент.
        set({ versionMismatch: false })
        startTransport(maxEventSeq())
      })
  },

  disconnect: (reason: TransportDisconnectReason = 'manual') => {
    transport?.disconnect(reason)
    transport = null
    transportReady = false
    activeKind = null
    connectingKind = null
    set({ connected: false, activeTransport: 'disconnected' })
    setPhaseIfChanged('connecting')
  },

  restart: () => {
    // Текущий эффективный транспорт: в режиме `auto` это фактический ws/sse
    // (после fallback — sse), а не «auto» — перезапускаем ровно его.
    const kind = activeKind
    console.debug('[TransportStore] Restart transport:', kind)
    transport?.disconnect('restart')
    transport = null
    transportReady = false
    activeKind = null
    connectingKind = null
    resyncDoneThisEpisode = false
    set({ connected: false, activeTransport: 'disconnected' })
    // `restart` сам по себе не «потеря»: фазу выставит `connect()` —
    // `reconnecting`, если связь уже была (phaseSince сохранится, если фаза та же).
    get().connect(get().transportMode, kind ?? undefined)
  },

  setTransportMode: (mode: TransportMode) => {
    const state = get()

    console.debug('[TransportStore] Switching mode:', state.transportMode, '→', mode)
    set({ transportMode: mode })
    get().connect(mode)
  },

  sendMessage: async (sessionId, text, agentRole, provider, model, mode, attachmentIds, context, options) => {
    // ADR-118 §3: приём — только HTTP (`POST /sessions/:id/prompt` → `202`).
    // WS-кадр `send_message` и ожидание ack со «Send timeout» удалены:
    // подтверждение приходит адресным событием `message.accepted`.
    // Id попытки приходит от композера (повтор после ошибки идёт с тем же id —
    // сервер дедуплицирует приём); не задан — генерируем, как раньше.
    const messageId = options?.streamId || nextStreamId()
    const isQueueMode = !mode || mode === 'queue'
    // Состояние хода читаем **до** любых вставок в ленту: от него зависит,
    // показывать реплику сразу или только строкой очереди.
    const activeTurn = isTurnActive(sessionId)
    const queued = isQueueMode && activeTurn

    // Реальная ошибка (сеть/401/валидация) бросается — сообщение не показано.
    const accepted = await synthApi.enqueueMessage(sessionId, text, {
      agentRole,
      model,
      provider,
      mode,
      streamId: messageId,
      attachments: attachmentIds,
      context,
      // Подтверждённая отправка поверх окна (диалог композера) — поле тела
      // запроса; без подтверждения его нет (поведение прежнее).
      ...(options?.allowOverContext ? { allowOverContext: true } : {}),
    })

    // Строка очереди: показывается сразу (своя реплика — не утечка чужих
    // сообщений); `message.accepted` подтвердит её по тому же id.
    const chat = useChatStore.getState()
    if (queued) {
      // Ход идёт: реплика уходит **в очередь**, а не в ленту. Оптимистичная
      // вставка в ленту давала дубль (лента + «в очереди») и разрывала текущий
      // ответ (реплика вставала между сегментами хода, хотя агент ответит на
      // неё только следующим ходом). В ленте она появится по `message.delivered`
      // — обработчик догружает историю и дедупит по `id`/`ord`.
      chat.upsertPendingMessage(sessionId, {
        id: accepted.messageId,
        content: text,
        agentRole: agentRole ?? null,
      })
      return accepted
    }

    // Ход не идёт — реплика показывается оптимистично сразу по `messageId`
    // из ответа; `message.delivered` затем «примирит» её (ord/роль/автор).
    // Режимы `steer`/`interrupt` (ADR-104) — бейдж «Вмешательство в ход»
    // виден сразу, не дожидаясь `message.delivered`.
    const steerMeta = mode === 'steer'
      ? { steer: true }
      : mode === 'interrupt'
        ? { steer: true, interrupt: true }
        : null
    const msgs = chat.messagesBySession[sessionId] || []
    const nextIndex = msgs.length > 0 ? Math.max(...msgs.map((m) => m.index)) + 1 : 0
    // ADR-118 §3: сервер отдаёт снимок принятого сообщения (`message`) — реплика
    // сразу рисуется в окончательном виде: раскрытые `#`-сниппеты (ADR-126 §4),
    // разметка раскрытого текста, части-вложения с серверными id (ADR-115),
    // метаданные (`snippetExpansions`/`secretRefs`/…). Без снимка (старое ядро,
    // режимы `steer`/`interrupt`) — прежний путь: текст как набран, а окончательный
    // вид приходит с `message.delivered`/снимком истории.
    const snapshot = accepted.message
    const fromSnapshot = snapshot
      ? messageFromSnapshot(accepted.messageId, snapshot, nextIndex)
      : null
    chat.upsertMessage(sessionId, fromSnapshot
      ? {
          ...fromSnapshot,
          status: 'completed',
          agent_role: agentRole ?? null,
          provider: provider ?? null,
          model: model ?? null,
          ...(steerMeta
            ? { metadata: { ...(fromSnapshot.metadata ?? {}), ...steerMeta } }
            : {}),
        }
      : {
          index: nextIndex,
          id: accepted.messageId,
          role: 'user',
          content: text,
          ord: null,
          turn_id: null,
          status: 'completed',
          agent_role: agentRole ?? null,
          provider: provider ?? null,
          model: model ?? null,
          disabled: false,
          pinned: false,
          hidden: false,
          ...(steerMeta ? { metadata: steerMeta } : {}),
          created_at: new Date().toISOString(),
          // Оптимистичная вставка: время клиентское — серверное придёт с
          // `message.delivered`/снимком истории.
          time_origin: 'client',
        })
    return accepted
  },

  cancel: (sessionId) => {
    // Запрос подтверждения больше не актуален: «Стоп» снимает ожидание на
    // бэкенде (ask отменяется вместе с ходом), полоса должна исчезнуть сразу.
    usePermissionStore.getState().clearSession(sessionId)
    if (transport && transportReady && transport.getTransport() === 'ws') {
      console.debug('[TransportStore] cancel via WS:', sessionId)
      transport.cancel(sessionId)
    } else {
      console.debug('[TransportStore] cancel via HTTP POST:', sessionId)
      synthApi.stopGeneration(sessionId).catch(() => {})
    }
  },

  sendPermissionReply: async (sessionId, approvalId, approved, once) => {
    // ADR-029: восстановленное после рестарта инстанса ожидание отвечаем
    // по HTTP — WS-кадр о таких ожиданиях не знает (реестр подтверждений в
    // памяти процесса, привязки нет).
    const restored = isRestoredApproval(sessionId, approvalId);
    if (!restored && transport && transportReady && transport.getTransport() === 'ws') {
      console.debug('[TransportStore] sendPermissionReply via WS:', sessionId, approvalId, approved, once)
      transport.sendPermissionReply(sessionId, approvalId, approved, once)
      return true
    }
    // WS нет (SSE/фоллбек после разрыва): отвечаем HTTP-путём — иначе запрос
    // висел бы до ask-таймаута (инцидент на test: «Запретить» терялся).
    try {
      console.debug('[TransportStore] sendPermissionReply via HTTP POST:', sessionId, approvalId, approved, 'restored:', restored)
      await sessionsApi.permissionReply(sessionId, approvalId, {
        action: approved ? 'allow' : 'deny',
        ...(once !== undefined ? { once } : {}),
      })
      return true
    } catch (err) {
      // 403 `already_consumed` — запрос уже отвечен (гонка с полосой/WS):
      // для UI это успех, полосу можно убрать.
      if (isAlreadyConsumed(err)) return true
      console.warn('[TransportStore] sendPermissionReply failed:', sessionId, approvalId, err)
      return false
    }
  },

  sendPermissionHold: async (sessionId, approvalId) => {
    if (transport && transportReady && transport.getTransport() === 'ws') {
      console.debug('[TransportStore] sendPermissionHold via WS:', sessionId, approvalId)
      transport.sendPermissionHold(sessionId, approvalId)
      return true
    }
    try {
      console.debug('[TransportStore] sendPermissionHold via HTTP POST:', sessionId, approvalId)
      await sessionsApi.permissionReply(sessionId, approvalId, { action: 'hold' })
      return true
    } catch (err) {
      if (isAlreadyConsumed(err)) return true
      console.warn('[TransportStore] sendPermissionHold failed:', sessionId, approvalId, err)
      return false
    }
  },

  markSessionOpen: (sid) => {
    const next = new Set(get().openSessions)
    next.add(sid)
    set({ openSessions: next })
    // ADR-118 §5: сессия открыта — если история уже в сторе, восстанавливаем
    // границы идущего хода (`status: 'streaming'`), иначе он отрисуется как
    // обычное сообщение и «Стоп»/«В фон» не увидят активной работы.
    const loaded = useChatStore.getState().messagesBySession[sid]
    if (loaded) restoreLiveTurnFromHistory(sid, loaded)
  },

  markSessionClosed: (sid) => {
    const next = new Set(get().openSessions)
    next.delete(sid)
    set({ openSessions: next })
  },
}))

/**
 * Фаза связи по событиям сети браузера: `offline` при уже потерянной связи —
 * `offline` (сервер точно недоступен), `online` — `reconnecting` и немедленная
 * попытка (её делает `TransportClient.resume()` на том же событии; здесь только
 * фаза, чтобы UI не ждал следующего backoff-тика).
 */
function onBrowserOffline(): void {
  const state = useTransportStore.getState()
  if (state.phase === 'online') setPhaseIfChanged('reconnecting')
  else if (state.phase !== 'offline') setPhaseIfChanged('offline')
}

function onBrowserOnline(): void {
  if (useTransportStore.getState().phase === 'online') return
  setPhaseIfChanged('reconnecting')
}

if (typeof window !== 'undefined') {
  window.addEventListener('offline', onBrowserOffline)
  window.addEventListener('online', onBrowserOnline)
}

/** Снять сетевые слушатели (HMR/тесты): без этого при перезагрузке модуля они дублируются. */
export function __detachConnectionPhaseListenersForTests(): void {
  if (typeof window === 'undefined') return
  window.removeEventListener('offline', onBrowserOffline)
  window.removeEventListener('online', onBrowserOnline)
}

