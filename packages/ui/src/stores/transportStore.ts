// Стор транспорта: state-контракт (`TransportState`), действия клиента
// (отправка, «Стоп», ответы на подтверждения, отметки открытых сессий),
// единственный `TransportClient` (ADR-024) и реэкспорт публичной поверхности
// осей/диспетчера/подключения, вынесенных декомпозицией ADR-095:
// `transport/history.ts` (T1), `transport/live-turn.ts` (T2),
// `transport/queue.ts` (T3), `transport/dispatcher/*` + `transport/event-seq.ts`
// (T4), `transport/connection.ts` (T5). Потребители (`Header`, `ChatTab`,
// `ProjectsTab`, `MessageList`, `useStaleTurnGuard`, `BackendConnection`)
// импортируют имена отсюда же — публичная поверхность не менялась.
import { useChatStore } from './chatStore'
import { usePermissionStore } from './permissionStore'
import { connectTransport, disconnectTransport, registerConnectionStore, restartTransport, wsTransportClient } from './transport/connection'
import { restoreLiveTurnFromHistory } from './transport/history'
import { isTurnActive } from './transport/live-turn'
import { messageFromSnapshot } from './transport/queue'
import { sessionsApi } from '@/lib/api/sessions'
import { synthApi } from '@/lib/api/synthApi'
import { create } from 'zustand'
import type { ConnectionPhase } from './transport/connection'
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

// Подключение, реконнект и готовность вынесены в `transport/connection.ts`
// (ADR-095, шаг T5): там `TransportClient`, фоллбек WS→SSE, фазы связи,
// auth-коды канала (4401 → разлогин), ресинк после реконнекта и сетевые
// слушатели браузера. Фасад оставляет действия стора и state-контракт.
export {
  __detachConnectionPhaseListenersForTests,
  __resetTransportResyncForTests,
  isTransportConnected,
  resyncAfterReconnect,
} from './transport/connection'
export type { ConnectionPhase } from './transport/connection'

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

// Соединение (connect/restart/ресинк/фазы) вынесено в `transport/connection.ts`
// (ADR-095, шаг T5). Модуль не импортирует фасад (цикл «фасад ↔ модуль») — он
// получает доступ к публичному состоянию через регистрацию ниже.
export const useTransportStore = create<TransportState>()((set, get) => {
  registerConnectionStore({ get, set })

  return {
  transportMode: 'auto',
  activeTransport: 'disconnected',
  connected: false,
  phase: 'connecting',
  phaseSince: Date.now(),
  hasEverConnected: false,
  versionMismatch: false,
  openSessions: new Set(),

  connect: (mode, override) => connectTransport(mode, override),

  disconnect: (reason) => disconnectTransport(reason),

  restart: () => restartTransport(),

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
    // Клиент спрашиваем у модуля соединения: WS-кадр уходит только при живом WS.
    const ws = wsTransportClient()
    if (ws) {
      console.debug('[TransportStore] cancel via WS:', sessionId)
      ws.cancel(sessionId)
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
    const ws = wsTransportClient()
    if (!restored && ws) {
      console.debug('[TransportStore] sendPermissionReply via WS:', sessionId, approvalId, approved, once)
      ws.sendPermissionReply(sessionId, approvalId, approved, once)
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
    const ws = wsTransportClient()
    if (ws) {
      console.debug('[TransportStore] sendPermissionHold via WS:', sessionId, approvalId)
      ws.sendPermissionHold(sessionId, approvalId)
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
  }
})
