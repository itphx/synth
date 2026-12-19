import { useChatStore } from '../../chatStore'
import { TURN_FOREIGN_TERMINAL_SILENCE_MS, clearRetryState, isTurnActive, stepMessageForTurn } from '../live-turn'
import { isTerminalMessageStatus } from '../primitives'
import { finishTurnAndRefreshQueue } from '../queue'
import { closeHungTurn } from './support'
import type { MessageData, MessageStatus } from '../../chatStore'
import type { WSEvent } from '@/lib/api/transport'

// Контекст одного кадра шины для обработчиков-групп (ADR-095, шаг T4).
//
// Диспетчер раскладывает событие на группы по семействам (`dispatcher/*.ts`),
// и каждой группе нужен один и тот же «прицел» на сессию: адрес (`sid`),
// содержимое кадра (`payload`) и общие швы хода — поиск живого сообщения,
// его создание, закрытие сегментов и терминал хода. Раньше это были замыкания
// внутри `createDispatcher`, теперь — один объект на кадр.
//
// Действия стора берутся снимком на кадр — ровно как было в фасаде
// (`useChatStore.getState()` один раз на событие), поэтому поведение и число
// обращений к стору не изменились.

/** Действия `useChatStore`, нужные обработчикам событий (снимок на кадр). */
export type ChatEventActions = Pick<
  ReturnType<typeof useChatStore.getState>,
  'upsertMessage'
  | 'updateMessageById'
  | 'setMessageStatus'
  | 'upsertPart'
  | 'appendPartDelta'
  | 'startTurn'
  | 'finishTurn'
  | 'bumpStreamFinishTick'
  | 'patchTurn'
  | 'updateLiveSubagentUsage'
  | 'dropLiveSubagentCall'
  | 'setStreamRetry'
  | 'setQueueStalled'
  | 'resetQueueStalled'
  | 'setSummarizationPending'
  | 'updateQueueCount'
  | 'setQueueCounts'
  | 'setQueueItems'
  | 'patchPartData'
  | 'upsertPendingMessage'
  | 'setSubagentRetry'
  | 'setSubagentResuming'
  | 'setFinalStreamError'
>

/** Адрес и содержимое кадра шины плюс общие швы хода. */
export interface SessionEventScope {
  event: WSEvent
  type: string
  payload: Record<string, unknown>
  sid: string
  /** Метка событий **хода** до записи текущего кадра (см. `closeTurnOnTerminal`). */
  prevTurnEventAt: number | undefined
  chat: ChatEventActions
  liveMessageId: () => string
  liveToolMessageId: () => string
  ensureLiveMessage: (
    messageId: string,
    extra?: Partial<MessageData>,
    opts?: { turnId?: string; allowTerminal?: boolean },
  ) => MessageData | undefined
  finalizeStreamingSegments: (status: MessageStatus, opts?: { keepMessageId?: string; onlyTurnId?: string }) => void
  discardLiveMessage: (messageId: string) => void
  closeTurnOnTerminal: (streamId: string | undefined, status: 'error' | 'cancelled') => void
}

/**
 * Собрать контекст кадра: адрес, payload и швы хода поверх снимка стора.
 *
 * Вызывается диспетчером **после** ранних `return` инстансных веток и проверки
 * `sid` — так же, как раньше деструктуризация стора в фасаде.
 */
export function createSessionEventScope(
  event: WSEvent,
  channel: {
    type: string
    payload: Record<string, unknown>
    sid: string
    prevTurnEventAt: number | undefined
  },
): SessionEventScope {
  const { type, payload, sid, prevTurnEventAt } = channel

    const {
      upsertMessage,
      updateMessageById,
      setMessageStatus,
      upsertPart,
      appendPartDelta,
      startTurn,
      finishTurn,
      bumpStreamFinishTick,
      patchTurn,
      updateLiveSubagentUsage,
      dropLiveSubagentCall,
      setStreamRetry,
      setQueueStalled,
      resetQueueStalled,
      setSummarizationPending,
      updateQueueCount,
      setQueueCounts,
      setQueueItems,
      patchPartData,
      upsertPendingMessage,
      setSubagentRetry,
      setSubagentResuming,
      setFinalStreamError,
    } = useChatStore.getState()

    /**
     * ADR-118 §5: сообщение-хода живёт от первой дельты до терминального
     * статуса. Идентификатор сообщения — из `step.started`/`message.delivered`;
     * если его ещё нет (старое ядро), берём id сообщения хода из стора.
     *
     * Id **хода** (`turnId`) фоллбэком не подставляется: в окне
     * `turn.started → step.started` это создало бы фантомное сообщение с id
     * хода (в ленте появился бы пузырь без содержимого).
     */
    const liveMessageId = (): string => {
      const turn = useChatStore.getState().turnBySession[sid]
      return (payload.messageId as string)
        || (payload.message_id as string)
        || turn?.messageId
        || ''
    }

    /**
     * ADR-118 §5: id сообщения шага для **tool-событий** (`tool_call.*`,
     * `subagent.progress`), отдельно от `liveMessageId` (тот остаётся строгой
     * привязкой к текущему шагу для `part.delta`/`part.updated`).
     *
     * Ядро публикует `tool_call.started` без `messageId` (только `stream_id`,
     * `call_id`, имя и аргументы), а `step.finished` приходит **до** запуска
     * инструментов. Поэтому `turn.messageId` (id шага) может быть пуст, когда
     * шаг уже закрыт: после перезагрузки `restoreLiveTurnFromSession` не
     * находит `streaming`-сообщения и не заполняет его. Фоллбэк — последнее
     * assistant-сообщение активного хода: именно в нём живут части вызовов.
     */
    const liveToolMessageId = (): string => {
      const chat = useChatStore.getState()
      const turn = chat.turnBySession[sid]
      const direct = (payload.messageId as string)
        || (payload.message_id as string)
      if (direct) return direct
      const messages = chat.messagesBySession[sid] ?? []
      // id хода доверяем, только пока сообщение есть в ленте: после смены
      // вкладок/снимка истории оно могло выпасть (гонка записи), и событие
      // инструмента адресовалось бы несуществующему сообщению.
      if (turn?.messageId && messages.some((m) => m.id === turn.messageId)) {
        return turn.messageId
      }
      const turnId = turn?.turnId
      if (!turnId) return ''
      return stepMessageForTurn(messages, turnId)?.id ?? ''
    }

    /**
     * Живое сообщение assistant'а: создаётся при первом событии хода
     * (ADR-118 §5) и живёт до терминального статуса.
     *
     * Возвращает `undefined`, когда сообщение трогать нельзя:
     * - сообщения ещё нет и **активного хода нет** — это опоздавшее событие
     *   прошлого хода (иначе в ленте появился бы фантомный пузырь);
     * - сообщение уже **финальное** (`completed`/`cancelled`/`error`) —
     *   поздняя дельта к финальному сообщению — мусор (ADR-118 §5); исключение
     *   — `opts.allowTerminal` (вызов инструмента относится к шагу и приходит
     *   уже после `step.finished`: ядро публикует финал шага **до** запуска
     *   тулов, и карточка тула обязана появиться в сообщении шага);
     * - событие относится к **другому** ходу (`opts.turnId`), а идёт ход —
     *   сообщение старого хода не создаём (фантом в блоке текущего хода).
     */
    const ensureLiveMessage = (
      messageId: string,
      extra?: Partial<MessageData>,
      opts?: { turnId?: string; allowTerminal?: boolean },
    ): MessageData | undefined => {
      if (!messageId) return undefined
      const chat = useChatStore.getState()
      const existing = chat.messagesBySession[sid]?.find((m) => m.id === messageId)
      if (existing) {
        // Финальное сообщение не воскрешаем: поздняя дельта — мусор.
        if (isTerminalMessageStatus(existing.status) && !opts?.allowTerminal) return undefined
        if (extra) chat.updateMessageById(sid, messageId, extra)
        return useChatStore.getState().messagesBySession[sid]?.find((m) => m.id === messageId)
      }
      // Активного хода нет — сообщение не создаём (опоздавшее событие).
      if (!isTurnActive(sid)) return undefined
      const turn = chat.turnBySession[sid]
      // Событие — другого хода (опоздавшее): сообщение не создаём.
      if (opts?.turnId && turn?.turnId && opts.turnId !== turn.turnId) return undefined
      const msgs = chat.messagesBySession[sid] || []
      const indexes = msgs
        .map((m) => m.index)
        .filter((i): i is number => typeof i === 'number' && Number.isFinite(i))
      const index = indexes.length > 0 ? Math.max(...indexes) + 1 : 0
      const message: MessageData = {
        index,
        id: messageId,
        role: 'assistant',
        content: '',
        parts: [],
        status: 'streaming',
        turn_id: turn?.turnId ?? null,
        step_index: turn?.stepIndex ?? null,
        agent_role: turn?.agentRole ?? undefined,
        model: turn?.model ?? undefined,
        provider: turn?.provider ?? undefined,
        disabled: false,
        pinned: false,
        hidden: false,
        created_at: new Date().toISOString(),
        time_origin: 'client',
        ...extra,
      }
      chat.upsertMessage(sid, message)
      return message
    }

    /**
     * ADR-118 §1/§5: индикатор «идёт» может быть только у **последнего**
     * (живого) сегмента хода. Перед новым шагом и в конце хода закрываем
     * оставшиеся `streaming` сегменты: `step.finished` мог не дойти или не
     * примениться (разрыв транспорта), и тогда точки «работы» оставались
     * в середине склеенного блока хода.
     *
     * Закрываются сегменты **того же хода**, что и событие (`onlyTurnId`):
     * опоздавшее событие старого хода (догон/реконнект/задержка) не должно
     * гасить индикатор текущего хода. Если ход события — текущий активный,
     * заведомо мёртвые сегменты прошлых ходов тоже закрываются. `onlyTurnId`
     * не задан — прежнее поведение (закрыть все).
     */
    const finalizeStreamingSegments = (
      status: MessageStatus,
      opts?: { keepMessageId?: string; onlyTurnId?: string },
    ): void => {
      const messages = useChatStore.getState().messagesBySession[sid] ?? []
      const activeTurnId = useChatStore.getState().turnBySession[sid]?.turnId
      for (const m of messages) {
        if (m.status !== 'streaming' || !m.id) continue
        if (opts?.keepMessageId && m.id === opts.keepMessageId) continue
        if (opts?.onlyTurnId) {
          const sameTurn = m.turn_id === opts.onlyTurnId
          // Сегмент **другого** хода не трогаем: опоздавшее событие старого
          // хода не должно гасить индикатор текущего.
          if (!sameTurn && opts.onlyTurnId !== activeTurnId) continue
        }
        setMessageStatus(sid, m.id, status)
      }
    }

    /**
     * ADR-119: снять живой сегмент шага, содержимое которого в историю **не**
     * попало (`step.finished` с `discard: true` — провал/обрезка шага сжатия).
     *
     * Такой шаг ничего не пишет в историю, поэтому ни снимок `GET /messages`,
     * ни `mergeHistory` его не уберут: у сообщения нет `ord`, а
     * `mergeServerMessages` сообщения без `ord` сохраняет (гонка «снимок старше
     * записи»). Без этого пузырь с частью сжатого резюме висел в ленте как
     * ответ агента до перезагрузки страницы. Снимаем его вместе с live-частями —
     * по образцу `message.deleted`.
     */
    const discardLiveMessage = (messageId: string): void => {
      const chat = useChatStore.getState()
      const known = chat.messagesBySession[sid]?.some((m) => m.id === messageId) ?? false
      if (known) chat.removeMessageById(sid, messageId)
      if (!chat.partsBySession[sid]?.[messageId]) return
      useChatStore.setState((s) => {
        const sessionParts = s.partsBySession[sid]
        if (!sessionParts?.[messageId]) return s
        const nextSession = { ...sessionParts }
        delete nextSession[messageId]
        return { partsBySession: { ...s.partsBySession, [sid]: nextSession } }
      })
    }

    /**
     * Терминальное событие хода (`stream.error`/`stream.cancelled`) закрывает
     * ход.
     *
     * `turn.finished` может не дойти (ошибка/отмена пришли раньше или
     * потерялись при разрыве транспорта) — без закрытия
     * `turnBySession.status` остаётся `streaming`: композер навсегда в
     * режиме «в очередь + Стоп», а следующие сообщения не стартуют напрямую.
     *
     * Чужой/опоздавший ход не трогаем: закрывается только **активный** ход.
     * Несовпадение `stream_id` — не повод молчать (баг «вечного индикатора»):
     * если терминал чужого потока пришёл, а свой ход молчит дольше
     * `TURN_FOREIGN_TERMINAL_SILENCE_MS`, собственный терминал потерян и сервер
     * ушёл вперёд — ход закрываем (с отладочной строкой в лог).
     *
     * Молчание считается по метке **событий хода** и её предыдущему значению
     * (`prevTurnEventAt`): фоновая работа канал оживляет, ход — нет, иначе
     * идущий в фоне прогон/терминал маскировал бы потерянный терминал (тот же
     * класс бага, что у мигающего индикатора).
     */
    const closeTurnOnTerminal = (
      streamId: string | undefined,
      status: 'error' | 'cancelled',
    ): void => {
      const turn = useChatStore.getState().turnBySession[sid]
      if (!turn || turn.status !== 'streaming') return
      if (streamId && turn.streamId && turn.streamId !== streamId) {
        // Судим по **метке хода** и по её **предыдущему** значению: этот чужой
        // терминал — сам событие семейства хода и уже «освежил» метку (с новой
        // тишина была бы нулевой), а фоновая работа (`process.*`,
        // `terminal.*`, `fs.changed`) метку хода не двигает и потерянный
        // собственный терминал не маскирует.
        const silence = Date.now() - Math.max(prevTurnEventAt ?? 0, turn.startedAt ?? 0)
        if (silence > TURN_FOREIGN_TERMINAL_SILENCE_MS) {
          closeHungTurn(sid, status, `терминал чужого потока ${streamId}`)
        } else {
          console.debug(
            '[TransportStore] терминал чужого потока проигнорирован (ход живой):',
            sid, turn.streamId, '≠', streamId,
          )
        }
        return
      }
      finishTurn(sid, turn.turnId, status)
      // Ход закрыт — повторять/дожидаться больше нечего: статусы повторов
      // (автоповтор стрима и ожидание ретрая саб-агента) снимаем здесь же —
      // иначе плашка «повтор» переживёт упавший ход.
      clearRetryState(sid)
      // Ход закрыт — неразрешённые вклинивания из ленты убираем и состав
      // очереди перечитываем (ADR-118 §4): вклинивание либо применят позже
      // (отдельным `message.delivered`), либо оно вернулось в очередь.
      finishTurnAndRefreshQueue(sid)
    }

  return {
    event,
    type,
    payload,
    sid,
    prevTurnEventAt,
    chat: {
      upsertMessage,
      updateMessageById,
      setMessageStatus,
      upsertPart,
      appendPartDelta,
      startTurn,
      finishTurn,
      bumpStreamFinishTick,
      patchTurn,
      updateLiveSubagentUsage,
      dropLiveSubagentCall,
      setStreamRetry,
      setQueueStalled,
      resetQueueStalled,
      setSummarizationPending,
      updateQueueCount,
      setQueueCounts,
      setQueueItems,
      patchPartData,
      upsertPendingMessage,
      setSubagentRetry,
      setSubagentResuming,
      setFinalStreamError,
    },
    liveMessageId,
    liveToolMessageId,
    ensureLiveMessage,
    finalizeStreamingSegments,
    discardLiveMessage,
    closeTurnOnTerminal,
  }
}
