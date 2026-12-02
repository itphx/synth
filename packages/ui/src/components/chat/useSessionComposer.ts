// Контроллер композера сессии (UI-1).
//
// Общая логика композера чата: отправка, «Стоп», заметки и всё, что касается
// очереди (панель очереди, «в разрыв», возврат в редактор, удаление, DnD).
// Логика вынесена из `ChatTab` без изменения семантики — чтобы будущий док
// «Спросить агента» в терминале (UI-2) использовал **тот же** контроллер,
// а не вторую копию правил очереди.
//
// Что НЕ здесь: лента, баннеры (ошибка хода, контекст, права, вопросы) и
// разметка — это остаётся у вызывающего (`ChatTab`).

import { useCallback, useEffect, useState } from 'react'
import type { Part, SteerMode } from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { restoreAttachmentsFromMessage } from '@/lib/attachments/restore'
import { useNotification } from '@/hooks/useNotification'
import { composerGlobalDefaults, composerSessionSettings, resolveComposerSelection, useComposerSelection } from '@/lib/composerSelection'
import { useChatStore, type MessageData, type QueuedMessage, type QueueState } from '@/stores/chatStore'
import { useTransportStore } from '@/stores/transportStore'
import { synthApi } from '@/lib/api/synthApi'
import type { TerminalPromptContext } from '@/lib/api/sessions'
import { isQueueChangedError } from '@/lib/api/queue'
import { isContextWindowExceededError } from '@/lib/api/errors'
import { stickyNoteErrorKey, useStickyNotesLimits } from '@/lib/api/stickyNotesLimits'
import { sendBlockedFromError, type SendBlockedState } from './SendBlockedPanel'
import { toQueuedMessage } from './queueMessages'
import { splitQueueRows } from '@/lib/queueRows'

/** Стабильная пустая очередь: иначе каждый рендер создаёт новый массив. */
const EMPTY_PENDING: QueuedMessage[] = []

/**
 * Необязательные параметры отправки — единый объект в конце сигнатуры
 * (позиционные аргументы выше не меняются: вызывающие без них остаются как были).
 */
export interface SessionSendOptions {
  /**
   * PROP-132: контекст терминала. Сервер сохраняет его отдельным сообщением
   * **до** вопроса, поэтому текст остаётся чистым. Чат его не передаёт.
   */
  context?: TerminalPromptContext
  /**
   * ADR-118 §3: id попытки отправки (идемпотентность приёма). Композер держит
   * его стабильным, пока попытка не удалась: повтор после ошибки или двойное
   * нажатие не создают второе сообщение. Не задан — id генерирует транспорт.
   */
  streamId?: string
  /**
   * Отправка **поверх** контекстного окна — только после явного подтверждения
   * человека в диалоге композера (`ContextConfirmDialog`). Сервер сам отключает
   * авторетраи такого хода. Не задан — поля в теле запроса нет.
   */
  allowOverContext?: boolean
}

/**
 * Отправка сообщения — сигнатура как у `ChatInput.onSend`.
 *
 * Пятый аргумент — **необязательные параметры**: контекст терминала
 * (PROP-132, Ф4б) и id попытки (ADR-118 §3). Чат передаёт только `streamId`,
 * док терминала — ещё и `context`.
 */
export type SessionComposerSend = (
  text: string,
  agentRole?: string,
  mode?: SteerMode,
  attachmentIds?: string[],
  options?: SessionSendOptions,
) => Promise<void>

/** Контроллер композера: состояние + обработчики. */
export interface SessionComposerController {
  /** Сессия, к которой относится композер. */
  sessionId: string
  /** Строки очереди (pending-сообщения сессии). */
  pending: QueuedMessage[]
  /** Счётчики/статусы очереди (`null` — очереди нет). */
  queue: QueueState | null
  /** Плашка «отправка заблокирована» (`null` — отправка разрешена). */
  sendBlocked: SendBlockedState | null
  /** Отправка сообщения (ошибка пробрасывается композеру). */
  handleSend: SessionComposerSend
  /** «Стоп»: отмена ретрая либо активного хода. */
  handleStop: () => Promise<void>
  /** «Стоп» + очистка очереди. */
  handleStopAll: () => Promise<void>
  /** Создание липкой заметки. */
  handleCreateNote: (text: string) => Promise<void>
  /** «Продолжить» — возобновление обработки очереди. */
  handleResumeQueue: () => Promise<void>
  /** «Очистить очередь». */
  handleClearQueue: () => Promise<void>
  /** «Вернуть в редактор» — все сообщения очереди. */
  handleReturnQueue: () => Promise<void>
  /** «Вернуть в редактор» — одно сообщение очереди (по индексу в панели). */
  handleReturnMsg: (uiIndex: number) => Promise<void>
  /** «В разрыв» — отправить сообщение очереди в текущий ход. */
  handleSteerMsg: (uiIndex: number) => Promise<void>
  /** «Удалить» — снять сообщение очереди (текст выбрасывается). */
  handleRemoveMsg: (uiIndex: number) => Promise<void>
  /** DnD-переупорядочивание очереди (серверные id в желаемом порядке). */
  handleReorderQueue: (ids: string[]) => Promise<void>
}

/**
 * Контроллер композера сессии.
 *
 * Состояние очереди берётся из `chatStore`, отправка — из `transportStore`,
 * провайдер/модель/агент — из их сторов. Хук не монтирует транспорт и не
 * знает про разметку — только правила отправки и очереди.
 */
export function useSessionComposer(sessionId: string): SessionComposerController {
  const { t } = useI18n()
  const { notify } = useNotification()

  const pending = useChatStore((s) => s.pendingBySession[sessionId]) || EMPTY_PENDING
  const queue = useChatStore((s) => s.queueBySession[sessionId]) ?? null

  // Отправка заблокирована отключённым провайдером/моделью: понятная плашка
  // над композером (вместо общего тоста). Снимается при успешной отправке,
  // смене модели/провайдера и переключении сессии.
  // Пара, показанная в композере, — по тому же правилу, что показ и отправка
  // (`lib/composerSelection`): плашка «отправка заблокирована» должна сниматься
  // при смене **эффективной** пары, а не глобального выбора.
  const { provider: effectiveProvider, model: effectiveModel } = useComposerSelection(sessionId)
  const [sendBlocked, setSendBlocked] = useState<SendBlockedState | null>(null)
  useEffect(() => {
    setSendBlocked(null)
  }, [sessionId, effectiveProvider, effectiveModel])

  // Лимиты заметок нужны для понятного текста отказа (409/400) вместо общего.
  const stickyNotesLimits = useStickyNotesLimits()

  const handleSend = useCallback<SessionComposerSend>(
    async (text, agentRole, mode, attachmentIds, options) => {
      // Показ и отправка — ОДНО правило (`lib/composerSelection`): настройки
      // сессии → глобальный выбор. Раньше каждое из значений бралось по-своему,
      // из-за чего отправка в окне переключения сессии уходила агенту/модели
      // предыдущей сессии.
      const selection = resolveComposerSelection(
        composerSessionSettings(sessionId),
        composerGlobalDefaults(),
      )

      // Сообщение пользователя появляется в чате только когда сервер
      // начинает его обработку (event message.added из QueueProcessor)

      try {
        useChatStore.getState().setStreamRetry(sessionId, null)
        // ADR-115: id загруженных вложений уходят в тело запроса промпта.
        // ADR-118 §3: ответ — `202 {messageId, mode, position}`; реплика уже
        // показана в ленте оптимистично по `messageId`.
        // PROP-132: `context` (вывод терминала) — отдельное сообщение-контекст.
        // ADR-118 §3: `streamId` попытки пробрасывается как есть — при повторе
        // после ошибки сервер узнает сообщение и не создаст второе.
        await useTransportStore.getState().sendMessage(
          sessionId,
          text,
          selection.agentRole,
          selection.provider,
          selection.model,
          mode,
          attachmentIds,
          options?.context,
          options?.streamId || options?.allowOverContext
            ? {
                ...(options.streamId ? { streamId: options.streamId } : {}),
                // Подтверждённая отправка поверх окна (диалог композера).
                ...(options.allowOverContext ? { allowOverContext: true } : {}),
              }
            : undefined,
        )
        setSendBlocked(null)
        notify({
          text: t('chat.message.sent'),
          type: 'info',
          category: 'message',
          sessionId,
        })
      } catch (e) {
        // Переполнение контекста (`409 CONTEXT_WINDOW_EXCEEDED`) — не «ошибка
        // провайдера»: композер открывает диалог подтверждения (Отмена /
        // Компактизация / Всё равно отправить), тост об ошибке не нужен.
        if (isContextWindowExceededError(e)) throw e
        const blocked = sendBlockedFromError(e)
        if (blocked) {
          // Отключённая пара: показываем плашку по коду (тост не дублируем).
          setSendBlocked(blocked)
        } else {
          notify({ text: `${t('chat.error.sendFailed')} ${(e as Error).message}`, type: 'error', category: 'error', sessionId })
        }
        // Ошибку пробрасываем композеру: он не очищает вложения при неудаче.
        throw e
      }
    },
    [sessionId, notify, t]
  )

  const handleStop = useCallback(async () => {
    // Во время ретрая «Стоп» = отмена повторных попыток (иначе abort оставит
    // pending-сообщение и сессия зависнет до queue.stalled).
    const retry = useChatStore.getState().retryBySession[sessionId]
    if (retry) {
      try {
        await synthApi.cancelQueueRetry(sessionId)
        useChatStore.getState().setStreamRetry(sessionId, null)
      } catch {
        // ignore
      }
      return
    }
    try {
      useTransportStore.getState().cancel(sessionId)
    } catch {
      // ignore
    }
  }, [sessionId])

  const handleStopAll = useCallback(async () => {
    try {
      useTransportStore.getState().cancel(sessionId)
      await synthApi.clearQueue(sessionId)
      useChatStore.getState().clearQueueState(sessionId)
    } catch {
      // ignore
    }
  }, [sessionId])

  const handleCreateNote = useCallback(async (text: string) => {
    try {
      const result = await synthApi.addStickyNote(sessionId, text)
      useChatStore.getState().setStickyNotes(sessionId, result.notes)
      notify({ text: t('chat.message.sent'), type: 'info', category: 'message', sessionId })
    } catch (err) {
      // Сервер отклонил заметку по лимитам (409 LIMIT_EXCEEDED / 400
      // VALIDATION_ERROR) — показываем причину, а не общий «ошибка сохранения».
      const key = stickyNoteErrorKey(err)
      notify({
        text: key
          ? t(key, {
              maxCount: stickyNotesLimits.maxCount,
              maxChars: stickyNotesLimits.maxChars,
            })
          : t('common.saveError'),
        type: 'error',
        category: 'error',
        sessionId,
      })
    }
  }, [sessionId, notify, t, stickyNotesLimits.maxCount, stickyNotesLimits.maxChars])

  /**
   * Полный рефреш очереди с сервера: после отказа steer (409 `NO_ACTIVE_TURN`,
   * 429 лимит инъекций) локальное состояние могло разойтись с серверным.
   * Семантика та же, что у первичной загрузки: при живом стриме первый
   * pending-элемент — текущее сообщение хода, в списке очереди его нет.
   */
  const refreshQueueFromApi = useCallback(async () => {
    try {
      const session = await synthApi.getSession(sessionId)
      const data = session as unknown as Record<string, unknown>
      const pendingMsgs = data.pending_messages as MessageData[] | undefined
      if (!pendingMsgs || pendingMsgs.length === 0) {
        useChatStore.getState().clearQueueState(sessionId)
        return
      }
      // ADR-118 §4: «в работе» — по `queue_status` с сервера, а не по позиции
      // (in-flight может отсутствовать в очереди или стоять не первым).
      const { rows, starting } = splitQueueRows(pendingMsgs)
      if (rows.length === 0) {
        useChatStore.getState().clearQueueState(sessionId)
        return
      }
      useChatStore.getState().setQueueRows(sessionId, rows.map(toQueuedMessage), starting?.id ?? null)
      useChatStore.getState().updateQueueCount(sessionId, rows.length)
    } catch {
      // Сеть/сервер недоступны — оставляем UI как есть, ошибку показал вызывающий.
    }
  }, [sessionId])

  const handleResumeQueue = useCallback(async () => {
    try {
      await synthApi.resumeQueue(sessionId)
      useChatStore.getState().clearQueueState(sessionId)
      notify({ text: t('chat.queue.resumed'), type: 'success', category: 'queue', sessionId })
    } catch {
      notify({ text: t('chat.error.resumeQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, notify, t])

  const handleClearQueue = useCallback(async () => {
    try {
      await synthApi.clearQueue(sessionId)
      useChatStore.getState().clearQueueState(sessionId)
      notify({ text: t('chat.queue.cleared'), type: 'success', category: 'queue', sessionId })
    } catch {
      notify({ text: t('chat.error.clearQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, notify, t])

  const handleReturnQueue = useCallback(async () => {
    try {
      const resp = await synthApi.returnQueue(sessionId)
      const data = resp as { texts?: string[]; messages?: Array<{ parts?: Part[] }> }
      if (data?.texts && data.texts.length > 0) {
        // ADR-115: вложения возвращаются в композер вместе с текстом — снимки
        // возвращённых сообщений несут `parts` (без них терялись картинки/файлы).
        for (const message of data.messages ?? []) {
          restoreAttachmentsFromMessage(sessionId, message.parts)
        }
        useChatStore.getState().setRetryInput(sessionId, data.texts.join('\n\n'))
        useChatStore.getState().setPendingMessages(sessionId, [])
        useChatStore.getState().clearQueueState(sessionId)
        notify({ text: t('chat.queue.returned'), type: 'success', category: 'queue', sessionId })
      } else {
        notify({ text: t('chat.queue.empty'), type: 'info', category: 'queue', sessionId })
      }
    } catch {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, notify, t])

  const handleReturnMsg = useCallback(async (uiIndex: number) => {
    const queued = pending[uiIndex]
    // Адресация — только по серверному id: индекс мог сдвинуться (стрим/очередь).
    if (!queued?.id) {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
      return
    }
    try {
      const resp = await synthApi.returnQueue(sessionId, { id: queued.id })
      const data = resp as { texts?: string[]; messages?: Array<{ parts?: Part[] }> }
      if (data?.texts && data.texts.length > 0) {
        // ADR-115: вложения возвращаются в композер вместе с текстом.
        for (const message of data.messages ?? []) {
          restoreAttachmentsFromMessage(sessionId, message.parts)
        }
        useChatStore.getState().setRetryInput(sessionId, data.texts[0])
        const cur = useChatStore.getState().pendingBySession[sessionId] || []
        useChatStore.getState().setPendingMessages(sessionId, cur.filter((_, i) => i !== uiIndex))
        const qs = useChatStore.getState().queueBySession[sessionId]
        if (qs && qs.pendingCount > 0) {
          if (qs.pendingCount <= 1) {
            useChatStore.getState().clearQueueState(sessionId)
          } else {
            useChatStore.getState().updateQueueCount(sessionId, qs.pendingCount - 1)
          }
        }
        notify({ text: t('chat.queue.returned'), type: 'success', category: 'queue', sessionId })
      } else {
        notify({ text: t('chat.queue.empty'), type: 'info', category: 'queue', sessionId })
      }
    } catch {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, notify, t, pending, refreshQueueFromApi])

  /**
   * Локальное снятие элемента очереди после успешного действия (steer/удаление):
   * та же арифметика, что у возврата в редактор (`handleReturnMsg`).
   */
  const dropPendingAt = useCallback((uiIndex: number) => {
    const store = useChatStore.getState()
    const cur = store.pendingBySession[sessionId] || []
    store.setPendingMessages(sessionId, cur.filter((_, i) => i !== uiIndex))
    const qs = store.queueBySession[sessionId]
    if (qs && qs.pendingCount > 0) {
      if (qs.pendingCount <= 1) {
        store.clearQueueState(sessionId)
      } else {
        store.updateQueueCount(sessionId, qs.pendingCount - 1)
      }
    }
  }, [sessionId])

  /** «В разрыв»: принудительный steer сообщения из очереди в текущий ход (ADR-104). */
  const handleSteerMsg = useCallback(async (uiIndex: number) => {
    const queued = pending[uiIndex]
    if (!queued?.id) {
      notify({ text: t('chat.error.steerQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
      return
    }
    try {
      await synthApi.steerQueue(sessionId, { id: queued.id })
      dropPendingAt(uiIndex)
      notify({ text: t('chat.queue.steered'), type: 'success', category: 'queue', sessionId })
    } catch {
      // 409 `NO_ACTIVE_TURN`/`CONFLICT` / 429 лимит инъекций / 404: локально
      // ничего не меняем и перечитываем очередь целиком — иначе UI разойдётся.
      notify({ text: t('chat.error.steerQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
    }
  }, [sessionId, dropPendingAt, refreshQueueFromApi, notify, t, pending])

  /**
   * DnD-переупорядочивание очереди: локально применяем порядок сразу
   * (перетаскивание не должно «отскакивать»), затем фиксируем на сервере.
   *
   * `409 QUEUE_CHANGED` — очередь на сервере уже другая (элемент увели/добавили):
   * локальный порядок недостоверен, перечитываем состав у сервера и
   * предупреждаем пользователя. Прочие ошибки — перечитываем с тостом ошибки.
   */
  const handleReorderQueue = useCallback(async (ids: string[]) => {
    if (ids.length === 0) return
    useChatStore.getState().reorderPending(sessionId, ids)
    // ADR-118 §4: сервер сверяет список с **полным** `pendingMessages`, поэтому
    // элемент «в работе» (`starting`) идёт первым, а переставляются только
    // ожидающие строки. Без него любой реордер при активном ходе — 409
    // `QUEUE_CHANGED`.
    const startingId = useChatStore.getState().startingBySession[sessionId] ?? null
    const fullOrder = startingId ? [startingId, ...ids] : ids
    try {
      await synthApi.reorderQueue(sessionId, fullOrder)
    } catch (err) {
      if (isQueueChangedError(err)) {
        notify({ text: t('chat.queue.changed'), type: 'info', category: 'queue', sessionId })
      } else {
        notify({ text: t('chat.error.reorderQueue'), type: 'error', category: 'queue', sessionId })
      }
      void refreshQueueFromApi()
    }
  }, [sessionId, refreshQueueFromApi, notify, t])

  /** «Удалить»: сообщение снимается с сервера, возвращённый текст выбрасывается. */
  const handleRemoveMsg = useCallback(async (uiIndex: number) => {
    const queued = pending[uiIndex]
    if (!queued?.id) {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
      return
    }
    try {
      const resp = await synthApi.returnQueue(sessionId, { id: queued.id })
      const data = resp as { texts?: string[] }
      if (data?.texts && data.texts.length > 0) {
        dropPendingAt(uiIndex)
      } else {
        notify({ text: t('chat.queue.empty'), type: 'info', category: 'queue', sessionId })
      }
    } catch {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, dropPendingAt, refreshQueueFromApi, notify, t, pending])

  return {
    sessionId,
    pending,
    queue,
    sendBlocked,
    handleSend,
    handleStop,
    handleStopAll,
    handleCreateNote,
    handleResumeQueue,
    handleClearQueue,
    handleReturnQueue,
    handleReturnMsg,
    handleSteerMsg,
    handleRemoveMsg,
    handleReorderQueue,
  }
}
