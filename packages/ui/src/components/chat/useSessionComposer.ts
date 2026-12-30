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
import { useChatStore, type QueuedMessage, type QueueState } from '@/stores/chatStore'
import { makeChatTabPermanent } from '@/lib/chatTabs'
import { useTransportStore } from '@/stores/transportStore'
import { reconcileQueueFromApi } from '@/stores/transport/queue'
import { synthApi } from '@/lib/api/synthApi'
import { confirm } from '@/lib/confirm'
import type { TerminalPromptContext } from '@/lib/api/sessions'
import { isQueueChangedError, isMessageRunningError, isQueueItemNotFoundError } from '@/lib/api/queue'
import { isContextWindowExceededError } from '@/lib/api/errors'
import { stickyNoteErrorKey, useStickyNotesLimits } from '@/lib/api/stickyNotesLimits'
import { sendBlockedFromError, type SendBlockedState } from './SendBlockedPanel'

/** Стабильная пустая очередь: иначе каждый рендер создаёт новый массив. */
const EMPTY_PENDING: QueuedMessage[] = []

/**
 * Текст тоста для отказа действия над очередью.
 *
 * Три разных смысла не должны выглядеть одинаково: «сообщение уже выполняется
 * в текущем ходе» (`409 MESSAGE_RUNNING`), «сообщения больше нет в очереди»
 * (`404` — устаревшая строка) и прочие отказы (общий текст действия).
 */
function queueActionErrorKey(err: unknown, fallback: string): string {
  if (isMessageRunningError(err)) return 'chat.error.queueMessageRunning'
  if (isQueueItemNotFoundError(err)) return 'chat.error.queueItemNotFound'
  return fallback
}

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
  /**
   * «Вернуть в редактор» — одно сообщение очереди, **по серверному id строки**
   * (позиция в панели недостоверна: очередь переставляется, элемент «в работе»
   * может отсутствовать). Пустой id — строка ещё не подтверждена сервером.
   */
  handleReturnMsg: (id: string) => Promise<void>
  /** «В разрыв» — отправить сообщение очереди (по id) в текущий ход. */
  handleSteerMsg: (id: string) => Promise<void>
  /** «Удалить» — снять сообщение очереди (по id); текст выбрасывается. */
  handleRemoveMsg: (id: string) => Promise<void>
  /** DnD-переупорядочивание очереди (серверные id в желаемом порядке). */
  handleReorderQueue: (ids: string[]) => Promise<void>
}

/**
 * Контроллер композера сессии.
 *
 * Состояние очереди берётся из `chatStore`, отправка — из `transportStore`,
 * провайдер/модель/агент — из их сторов. Хук не монтирует транспорт и не
 * знает про разметку — только правила отправки и очереди.
 *
 * `readOnly` (PROP-154) — архивная сессия: все мутирующие хендлеры
 * (отправка, «Стоп», заметка, управление очередью) — ранний возврат без
 * вызова `synthApi`/очереди (сервер всё равно ответил бы `409 SESSION_ARCHIVED`).
 */
export function useSessionComposer(sessionId: string, readOnly = false): SessionComposerController {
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
  // ADR-156: смена балансира — тоже смена выбора, поэтому плашка снимается и
  // при переходе «группа ↔ явная пара» (иначе отказ по исчерпанной группе
  // висел бы после того, как человек выбрал живую модель).
  const {
    provider: effectiveProvider,
    model: effectiveModel,
    modelGroup: effectiveModelGroup,
  } = useComposerSelection(sessionId)
  const [sendBlocked, setSendBlocked] = useState<SendBlockedState | null>(null)
  useEffect(() => {
    setSendBlocked(null)
  }, [sessionId, effectiveProvider, effectiveModel, effectiveModelGroup])

  // Лимиты заметок нужны для понятного текста отказа (409/400) вместо общего.
  const stickyNotesLimits = useStickyNotesLimits()

  const handleSend = useCallback<SessionComposerSend>(
    async (text, agentRole, mode, attachmentIds, options) => {
      // PROP-154: архивная сессия — только чтение: отправка не уходит.
      if (readOnly) return
      // Показ и отправка — ОДНО правило (`lib/composerSelection`): настройки
      // сессии → глобальный выбор. Раньше каждое из значений бралось по-своему,
      // из-за чего отправка в окне переключения сессии уходила агенту/модели
      // предыдущей сессии.
      const selection = resolveComposerSelection(
        composerSessionSettings(sessionId),
        composerGlobalDefaults(),
      )
      // Агент хода: `@`-упоминание в тексте сильнее всего — `@fixer …` уходит
      // фиксеру, даже если сессия настроена на другого агента (упоминание
      // приходит сюда из `ChatInput.splitMessageWithTags`). Без него действует
      // агент сессии (`selection.agentRole`), он сильнее глобального выбора.
      // Модель/провайдер по-прежнему из `selection`: фиксированную пару
      // упомянутого агента сервер применит сам по `body.agent`.
      const effectiveAgentRole = agentRole?.trim() || selection.agentRole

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
          effectiveAgentRole,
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
        // Отправка сообщения делает вкладку сессии постоянной.
        makeChatTabPermanent(sessionId)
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
    [sessionId, notify, t, readOnly]
  )

  const handleStop = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение: отменять нечего.
    if (readOnly) return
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
  }, [sessionId, readOnly])

  const handleStopAll = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    const pendingCount = (useChatStore.getState().pendingBySession[sessionId] ?? []).length
    if (pendingCount > 0) {
      const ok = await confirm({
        title: t('chat.queue.clearConfirmTitle'),
        message: t('chat.queue.clearConfirmMessage'),
        variant: 'danger',
      })
      if (!ok) return
    }
    try {
      useTransportStore.getState().cancel(sessionId)
      await synthApi.clearQueue(sessionId)
      useChatStore.getState().clearQueueState(sessionId)
    } catch {
      // ignore
    }
  }, [sessionId, t, readOnly])

  const handleCreateNote = useCallback(async (text: string) => {
    // PROP-154: архивная сессия — только чтение: заметка не создаётся.
    if (readOnly) return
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
  }, [sessionId, notify, t, stickyNotesLimits.maxCount, stickyNotesLimits.maxChars, readOnly])

  /**
   * Полный рефреш очереди с сервера: после отказа steer (409 `NO_ACTIVE_TURN`,
   * 429 лимит инъекций) локальное состояние могло разойтись с серверным.
   * Один путь со сверкой транспорта (`reconcileQueueFromApi`): правило «какой
   * элемент взят в работу» и сохранение маркера `starting` не должны
   * разъезжаться между композером и стором.
   */
  const refreshQueueFromApi = useCallback(async () => {
    await reconcileQueueFromApi(sessionId)
  }, [sessionId])

  const handleResumeQueue = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    try {
      await synthApi.resumeQueue(sessionId)
      useChatStore.getState().clearQueueState(sessionId)
      notify({ text: t('chat.queue.resumed'), type: 'success', category: 'queue', sessionId })
    } catch {
      notify({ text: t('chat.error.resumeQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, notify, t, readOnly])

  const handleClearQueue = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    const ok = await confirm({
      title: t('chat.queue.clearConfirmTitle'),
      message: t('chat.queue.clearConfirmMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      await synthApi.clearQueue(sessionId)
      useChatStore.getState().clearQueueState(sessionId)
      notify({ text: t('chat.queue.cleared'), type: 'success', category: 'queue', sessionId })
    } catch {
      notify({ text: t('chat.error.clearQueue'), type: 'error', category: 'queue', sessionId })
    }
  }, [sessionId, notify, t, readOnly])

  /**
   * Локальное снятие строки очереди **по id** (единственный способ).
   *
   * Счётчик — по числу оставшихся строк, а не «минус один»: снятие по позиции
   * удаляло чужую реплику, а арифметика на пустом месте давала «−1 в очереди»
   * при повторном/чужом событии.
   */
  const dropPendingById = useCallback((id: string) => {
    const store = useChatStore.getState()
    const rows = store.pendingBySession[sessionId] ?? []
    if (!rows.some((row) => row.id === id)) return
    store.removePendingById(sessionId, id)
    const remaining = useChatStore.getState().pendingBySession[sessionId]?.length ?? 0
    if (!useChatStore.getState().queueBySession[sessionId]) return
    if (remaining === 0) store.clearQueueState(sessionId)
    else store.updateQueueCount(sessionId, remaining)
  }, [sessionId])

  const handleReturnQueue = useCallback(async () => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    try {
      const resp = await synthApi.returnQueue(sessionId)
      const data = resp as { texts?: string[]; messages?: Array<{ parts?: Part[] }> }
      if (data?.texts && data.texts.length > 0) {
        // ADR-115: вложения возвращаются в композер вместе с текстом — снимки
        // возвращённых сообщений несут `parts` (без них терялись картинки/файлы).
        // Потолка при восстановлении нет (решение владельца 2026-12-02): лимит
        // проверяется на отправке, иначе при возврате пачки сообщений часть
        // вложений молча выпадала.
        for (const message of data.messages ?? []) {
          restoreAttachmentsFromMessage(sessionId, message.parts, { limit: null })
        }
        // Серия возвратов копится в сторе: два быстрых возврата не должны
        // перезаписать друг друга (эффект композера применяет текст целиком).
        useChatStore.getState().appendRetryInput(sessionId, data.texts.join('\n\n'))
        useChatStore.getState().setPendingMessages(sessionId, [])
        useChatStore.getState().clearQueueState(sessionId)
        notify({ text: t('chat.queue.returned'), type: 'success', category: 'queue', sessionId })
      } else {
        // Сервер ничего не вернул — локальную очередь **не трогаем**: она
        // достоверна, а «успех» с очисткой оставил бы человека без сообщений
        // (ни в очереди, ни в поле ввода).
        notify({ text: t('chat.queue.empty'), type: 'info', category: 'queue', sessionId })
      }
    } catch (err) {
      notify({
        text: t(queueActionErrorKey(err, 'chat.error.returnQueue')),
        type: 'error',
        category: 'queue',
        sessionId,
      })
    }
  }, [sessionId, notify, t, readOnly])

  const handleReturnMsg = useCallback(async (id: string) => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    // Адресация — только по серверному id: индекс мог сдвинуться (стрим/очередь,
    // перестановка DnD), поэтому позиция не годится.
    if (!id) {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
      return
    }
    try {
      const resp = await synthApi.returnQueue(sessionId, { id })
      const data = resp as { texts?: string[]; messages?: Array<{ parts?: Part[] }> }
      if (data?.texts && data.texts.length > 0) {
        // ADR-115: вложения возвращаются в композер вместе с текстом — без
        // потолка черновика (лимит проверяется на отправке).
        for (const message of data.messages ?? []) {
          restoreAttachmentsFromMessage(sessionId, message.parts, { limit: null })
        }
        useChatStore.getState().appendRetryInput(sessionId, data.texts[0] ?? '')
        dropPendingById(id)
        notify({ text: t('chat.queue.returned'), type: 'success', category: 'queue', sessionId })
      } else {
        // Ничего не вернулось — строку не снимаем и очередь не чистим.
        notify({ text: t('chat.queue.empty'), type: 'info', category: 'queue', sessionId })
      }
    } catch (err) {
      notify({
        text: t(queueActionErrorKey(err, 'chat.error.returnQueue')),
        type: 'error',
        category: 'queue',
        sessionId,
      })
      // Строки на сервере уже нет / она в работе — локальный список разошёлся
      // с сервером: перечитываем состав очереди.
      if (isQueueItemNotFoundError(err) || isMessageRunningError(err)) void refreshQueueFromApi()
    }
  }, [sessionId, notify, t, dropPendingById, refreshQueueFromApi, readOnly])

  /** «В разрыв»: принудительный steer сообщения из очереди в текущий ход (ADR-104). */
  const handleSteerMsg = useCallback(async (id: string) => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    if (!id) {
      notify({ text: t('chat.error.steerQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
      return
    }
    try {
      await synthApi.steerQueue(sessionId, { id })
      dropPendingById(id)
      notify({ text: t('chat.queue.steered'), type: 'success', category: 'queue', sessionId })
    } catch (err) {
      // 409 `NO_ACTIVE_TURN`/`MESSAGE_RUNNING`/`CONFLICT` / 429 лимит инъекций /
      // 404: локально ничего не меняем и перечитываем очередь целиком — иначе
      // UI разойдётся с сервером.
      notify({
        text: t(queueActionErrorKey(err, 'chat.error.steerQueue')),
        type: 'error',
        category: 'queue',
        sessionId,
      })
      void refreshQueueFromApi()
    }
  }, [sessionId, dropPendingById, refreshQueueFromApi, notify, t, readOnly])

  /**
   * DnD-переупорядочивание очереди: локально применяем порядок сразу
   * (перетаскивание не должно «отскакивать»), затем фиксируем на сервере.
   *
   * `409 QUEUE_CHANGED` — очередь на сервере уже другая (элемент увели/добавили):
   * локальный порядок недостоверен, перечитываем состав у сервера и
   * предупреждаем пользователя. Прочие ошибки — перечитываем с тостом ошибки.
   */
  const handleReorderQueue = useCallback(async (ids: string[]) => {
    // PROP-154: архивная сессия — только чтение (ни локально, ни на сервере).
    if (readOnly) return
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
  }, [sessionId, refreshQueueFromApi, notify, t, readOnly])

  /** «Удалить»: сообщение снимается с сервера, возвращённый текст выбрасывается. */
  const handleRemoveMsg = useCallback(async (id: string) => {
    // PROP-154: архивная сессия — только чтение.
    if (readOnly) return
    if (!id) {
      notify({ text: t('chat.error.returnQueue'), type: 'error', category: 'queue', sessionId })
      void refreshQueueFromApi()
      return
    }
    const ok = await confirm({
      title: t('chat.queue.removeConfirmTitle'),
      message: t('chat.queue.removeConfirmMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const resp = await synthApi.returnQueue(sessionId, { id })
      const data = resp as { texts?: string[] }
      if (data?.texts && data.texts.length > 0) {
        dropPendingById(id)
      } else {
        notify({ text: t('chat.queue.empty'), type: 'info', category: 'queue', sessionId })
      }
    } catch (err) {
      notify({
        text: t(queueActionErrorKey(err, 'chat.error.returnQueue')),
        type: 'error',
        category: 'queue',
        sessionId,
      })
      if (isQueueItemNotFoundError(err) || isMessageRunningError(err)) void refreshQueueFromApi()
    }
  }, [sessionId, dropPendingById, refreshQueueFromApi, notify, t, readOnly])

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
