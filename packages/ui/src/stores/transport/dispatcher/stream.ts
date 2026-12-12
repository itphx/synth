import { useChatStore } from '../../chatStore'
import { usePermissionStore } from '../../permissionStore'
import { useSessionsStore } from '../../sessionsStore'
import { requestHistoryRefresh } from '../history'
import { asNonEmptyString } from '../primitives'
import { dropQueueRowById } from '../queue'
import { TEXT_PART_PREFIX, mapCostBreakdown, mapUsage, parseRetryAt } from './support'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import type { MessageData, ResponseStatus } from '../../chatStore'
import type { SessionEventScope } from './context'

// События потоковой выдачи (`stream.*`): чанки, usage, финал, отмена,
// ошибка и автоповтор. Вынесено из `transportStore.ts` (ADR-095, шаг T4);
// тела обработчиков перенесены дословно (`break` → `return true`).
//
// Контракт группы: кадр своего семейства обработан → `true`; чужой кадр →
// `false` (диспетчер пробует следующую группу). Семейства не пересекаются,
// поэтому порядок групп в `dispatcher/index.ts` на поведение не влияет.

export function handleStreamEvents(scope: SessionEventScope): boolean {
  const { type, payload, sid } = scope
  const { setMessageStatus, appendPartDelta, startTurn, patchTurn, setStreamRetry, setQueueStalled, resetQueueStalled, updateQueueCount, setFinalStreamError } = scope.chat
  const liveMessageId = scope.liveMessageId
  const ensureLiveMessage = scope.ensureLiveMessage
  const finalizeStreamingSegments = scope.finalizeStreamingSegments
  const closeTurnOnTerminal = scope.closeTurnOnTerminal

  switch (type) {
      case 'stream_start':
      case 'stream.start': {
        const agentRole = (payload.agent_role as string) || null
        const streamId = (payload.stream_id as string) || ''
        // ADR-118 §1: ход начинается; его границы — `turnId`/`streamId`.
        const turnId = (payload.turnId as string) || streamId
        if (turnId) {
          const active = useChatStore.getState().turnBySession[sid]
          if (active && active.status === 'streaming') {
            // Живой ход уже открыт (`turn.started` или восстановление после
            // перезагрузки) — **не заменяем** его: `startTurn` сбросил бы
            // `contentStarted` и потерял поля хода. Дополняем ход данными
            // стрима; `contentStarted` не трогаем (контент хода уже был).
            patchTurn(sid, {
              ...(streamId ? { streamId } : {}),
              ...(agentRole ? { agentRole } : {}),
              ...(payload.model ? { model: payload.model as string } : {}),
              ...(payload.provider ? { provider: payload.provider as string } : {}),
            })
          } else {
            startTurn(sid, {
              turnId,
              streamId: streamId || undefined,
              status: 'streaming',
              agentRole,
              model: payload.model as string | undefined,
              provider: payload.provider as string | undefined,
              // Контента хода ещё нет — индикатор «идёт» живёт у реплики.
              contentStarted: false,
            })
          }
        }
        // Новая попытка — сбрасываем статус ретрая предыдущей
        setStreamRetry(sid, null)
        // Новый стрим — плашка финальной ошибки больше не актуальна
        setFinalStreamError(sid, null)

        // ADR-118 §4: строку очереди, взятую в работу, снимаем **по адресу** —
        // `messageId` (Message.id) либо `stream_id` (поток). Равными они не
        // предполагаются: у реплики, принятой по HTTP, совпадают (клиент
        // присылает `streamId: messageId`), у служебного сообщения
        // (`background_run_result`, `requeue` steer-остатка) — нет, и панель
        // держала такую строку «В очереди» до сверки состава.
        // Позиционное снятие удаляло чужую строку: in-flight может отсутствовать
        // в очереди (восстановление после рестарта) или стоять не первым
        // (перестановка), а стрим суммаризации к очереди пользователя не относится.
        dropQueueRowById(sid, asNonEmptyString(payload.messageId), streamId)
        // Ход начался — очередь больше не «стоит» (`queue.stalled` снимается
        // стартом обработки; серверный снимок потом уточнит счётчики).
        if (useChatStore.getState().queueBySession[sid]) resetQueueStalled(sid)
        return true
      }

      // ADR-118 §4: дельта части приходит отдельным событием (`part.delta`).
      // Прежний `stream.chunk` (удалён без dual-emit) оставлен как совместимость
      // со старым ядром: текст кладётся в текстовую часть.
      case 'stream_chunk':
      case 'stream.chunk': {
        // Стрим реально пошёл после ретрая — сбрасываем «зависшую» надпись о
        // повторе (финал хода мог не дойти/быть потерян при разрыве транспорта).
        if (useChatStore.getState().retryBySession[sid]) setStreamRetry(sid, null)
        // Чанки идут — финальная ошибка прошлой попытки больше не актуальна
        setFinalStreamError(sid, null)
        const messageId = liveMessageId()
        if (!messageId) return true
        if (!ensureLiveMessage(messageId)) return true
        const content = (payload.content as string) || ''
        const reasoning = (payload.reasoning as string) || ''
        const iteration = (payload.iteration as number) ?? 0
        if (content) appendPartDelta(sid, messageId, `${TEXT_PART_PREFIX}${iteration}`, 'text', content)
        if (reasoning) appendPartDelta(sid, messageId, `msg:reasoning:${iteration}`, 'text', reasoning)
        return true
      }

      // ADR-070 §2.6: live-статистика стрима (кумулятивный usage, cost, model).
      case 'stream_usage':
      case 'stream.usage': {
        const messageId = liveMessageId()
        if (!messageId) return true
        ensureLiveMessage(messageId, {
          usage: mapUsage(payload.usage),
          metadata: {
            ...(payload.cost_usd !== undefined ? { cost_usd: payload.cost_usd } : {}),
            ...(payload.cost_currency !== undefined ? { cost_currency: payload.cost_currency } : {}),
            ...(payload.cost_breakdown !== undefined ? { cost_breakdown: mapCostBreakdown(payload.cost_breakdown) } : {}),
            ...(payload.usage_estimated !== undefined ? { usage_estimated: payload.usage_estimated } : {}),
            ...(payload.duration_ms !== undefined ? { duration_ms: payload.duration_ms } : {}),
          } as Record<string, unknown>,
          model: (payload.model as string) || undefined,
          provider: (payload.provider as string) || undefined,
        })
        return true
      }

      // ADR-118 §4: `stream.done` удалён без dual-emit; прежний финал хода —
      // `step.finished` + `turn.finished`. Совместимость со старым ядром:
      // финализируем живое сообщение теми же данными.
      case 'stream_done':
      case 'stream.done': {
        const messageId = liveMessageId() || (payload.message_id as string) || ''
        const status = (payload.status as ResponseStatus) || 'completed'
        const usage = mapUsage(payload.usage)
        const metadata = {
          ...(payload.metadata as Record<string, unknown> | undefined),
          ...(payload.duration_ms !== undefined ? { duration_ms: payload.duration_ms } : {}),
          ...(payload.cost_usd !== undefined ? { cost_usd: payload.cost_usd } : {}),
          ...(payload.cost_currency !== undefined ? { cost_currency: payload.cost_currency } : {}),
          ...(payload.cost_breakdown !== undefined ? { cost_breakdown: mapCostBreakdown(payload.cost_breakdown) } : {}),
          ...(payload.usage_estimated !== undefined ? { usage_estimated: payload.usage_estimated } : {}),
        }
        if (messageId) {
          const live = ensureLiveMessage(messageId, {
            content: (payload.content as string) || undefined,
            usage,
            metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
            model: (payload.model as string) || undefined,
            provider: (payload.provider as string) || undefined,
            tool_calls: (payload.tool_calls as MessageData['tool_calls']) ?? undefined,
          })
          if (live) {
            setMessageStatus(
              sid,
              messageId,
              status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'error',
            )
          }
          // Терминал хода: прочих «живых» сегментов остаться не должно.
          // Закрываем сегменты **того же** хода (опоздавшее `stream.done`
          // прошлого хода не гасит индикатор текущего).
          const eventTurnId = (payload.turnId as string) || (payload.turn_id as string) || ''
          finalizeStreamingSegments(
            status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'error',
            { keepMessageId: messageId, onlyTurnId: eventTurnId || undefined },
          )
        }
        setStreamRetry(sid, null)
        setFinalStreamError(sid, null)
        // Ход завершён — висящих запросов подтверждения по нему быть не может
        // (ask снят ответом/отменой/таймаутом): полосу убираем.
        usePermissionStore.getState().clearSession(sid)

        const pendingCount = payload.pending_count as number | undefined
        if (pendingCount !== undefined && pendingCount > 0) {
          updateQueueCount(sid, pendingCount)
        } else if (pendingCount === 0) {
          useChatStore.getState().clearQueueState(sid)
        }
        return true
      }

      // ADR-070 §2.6: терминальное live-событие дочерней сессии саб-агента
      // (task.ts). Сообщение ребёнка сохраняется отдельно.
      case 'stream_ended':
      case 'stream.ended': {
        // Терминал хода в канале сессии: сверяем историю (окно коалесинга не
        // даёт пачке терминальных событий превратиться в несколько запросов).
        requestHistoryRefresh(sid)
        return true
      }

      case 'stream_cancelled':
      case 'stream.cancelled': {
        // ADR-118 §4: отмена хода — `step.finished` со статусом `cancelled`.
        // Совместимость со старым ядром: финализируем живое сообщение.
        const messageId = liveMessageId()
        if (messageId) {
          if (ensureLiveMessage(messageId)) setMessageStatus(sid, messageId, 'cancelled')
        }
        // Терминал хода — закрываем ход (иначе композер остаётся в режиме
        // «в очередь + Стоп», а следующие сообщения не стартуют напрямую).
        closeTurnOnTerminal(asNonEmptyString(payload.stream_id), 'cancelled')
        setStreamRetry(sid, null)
        // Отмена («Стоп»)/таймаут снимают ожидание подтверждения на бэкенде —
        // полоса не должна оставаться после отмены.
        usePermissionStore.getState().clearSession(sid)
        return true
      }

      // ADR-104 (этап 2): прерывание текущей генерации (`interrupt`). Ход НЕ
      // завершается и НЕ отменяется («Стоп» — отдельный механизм, ADR-005):
      // накопленный текст прерванной генерации уже сохранён отдельным
      // сообщением (ADR-118 §4: `step.finished` со статусом `cancelled`).
      case 'stream_interrupted':
      case 'stream.interrupted': {
        const messageId = liveMessageId()
        if (messageId) setMessageStatus(sid, messageId, 'cancelled')
        return true
      }

      case 'stream_error':
      case 'stream.error': {
        const streamId = payload.stream_id as string
        const errorType = (payload.error_type as string) || ''
        const rawError = (payload.error as string) || 'Unknown error'
        const canRetry = Boolean(payload.can_retry)
        // Адресация «Повторить»: id упавшей user-реплики и id хода (аддитивные
        // поля нового ядра; старое их не присылает — UI обязан жить и без них).
        // Читаем до всех гейтов: они нужны и решению «чужой ли это терминал».
        const failedMessageId = asNonEmptyString(payload.message_id)
          || asNonEmptyString(payload.messageId)
        const failedTurnId = asNonEmptyString(payload.turn_id)
          || asNonEmptyString(payload.turnId)

        if (canRetry) {
          // Recoverable-ошибка: бэкенд продолжит ретраи. Ход НЕ завершаем,
          // ничего пользователю не показываем — статус ретрая придёт событием
          // stream.retry (отобразится в user-сообщении).
          return true
        }

        // Решение о плашке — **в момент установки**: свежая ошибка текущего
        // хода или запоздавший догон журнала (ADR-118 §6)?
        //
        //  - `liveMatch` — ошибка про ход, который этот клиент прямо сейчас
        //    стримит: это живой сбой, плашка нужна;
        //  - `durableOutcome` — серверный исход последнего хода
        //    (`status.last_turn.outcome`, источник — уже загруженный стор
        //    сессий). Догон приносит старое `stream.error` **после** успешного
        //    продолжения хода, и durable-запись об этом знает: «не ошибка» ⇒
        //    ошибка устарела;
        //  - `staleReplay` — событие адресовано не текущему ходу клиента и
        //    durable-исход ошибку не подтверждает ⇒ плашку не ставим. Времена
        //    для этого не годятся: у догона `at` — всегда «сейчас», то есть
        //    позже серверной записи (дефект прежней версии).
        //
        // Остальные действия события сохраняются при любом решении: закрытие
        // зависшего хода по тишине, перечитывание истории, тост.
        const activeTurn = useChatStore.getState().turnBySession[sid]
        const liveMatch = !!failedTurnId
          && activeTurn?.status === 'streaming'
          && activeTurn.turnId === failedTurnId
        // Чужой **живой** ход: локально идёт другой ход, а ошибка пришла про
        // завершившийся ранее. Плашку не ставим даже при durable `error` (так
        // бывает: прошлый ход упал, человек отправил новое сообщение, догон
        // принёс ошибку прошлого хода — красная плашка поверх идущего ответа
        // соврала бы).
        const foreignLiveTurn = !!failedTurnId
          && !liveMatch
          && !!activeTurn
          && activeTurn.status === 'streaming'
          && !!activeTurn.turnId
        const durableOutcome = useSessionsStore.getState().sessions
          .find((item) => item.id === sid)?.status?.last_turn?.outcome
        const staleReplay = !!failedTurnId && !liveMatch && durableOutcome !== 'error'
        const skipPlaque = staleReplay || foreignLiveTurn
        if (skipPlaque) {
          console.debug(
            '[TransportStore] stream.error: плашка не ставится —',
            staleReplay
              ? `запоздавший догон (durable last_turn.outcome=${String(durableOutcome)})`
              : 'ошибка чужого хода при живом локальном ходе',
            { session: sid, errorTurnId: failedTurnId, activeTurnId: activeTurn?.turnId },
          )
        }

        // Ошибка переполнения контекстного окна — показываем дружелюбный текст
        // вместо сырого сообщения провайдера.
        const error = errorType === 'context_length'
          ? i18nText('chat.error.contextLength')
          : rawError

        // Финальная ошибка (неrecoverable / исчерпаны попытки / отменено):
        // завершаем ход, убираем ретраи и индикатор обработки, показываем
        // стандартное уведомление (toast + история) и плашку над полем ввода
        // с возможностью повторить (для recoverable error_type — см. StreamErrorPanel).
        setStreamRetry(sid, null)
        const messageId = liveMessageId()
        if (messageId) {
          if (ensureLiveMessage(messageId)) setMessageStatus(sid, messageId, 'error')
        }
        // Терминал хода — закрываем ход (иначе композер остаётся в режиме
        // «в очередь + Стоп», а следующие сообщения не стартуют напрямую).
        closeTurnOnTerminal(asNonEmptyString(payload.stream_id), 'error')
        if (!skipPlaque) {
          setFinalStreamError(sid, {
            streamId,
            error: rawError,
            errorType: errorType || 'unknown',
            ...(failedMessageId ? { messageId: failedMessageId } : {}),
            ...(failedTurnId ? { turnId: failedTurnId } : {}),
            // `live` — для гейта в `ChatTab`: ошибка текущего хода клиента либо
            // «вне ходовая» ошибка без `turn_id` показывается всегда, а
            // поставленная по durable-согласию (локального хода нет, но
            // `last_turn.outcome === 'error'`) — только пока durable это
            // подтверждает.
            live: !failedTurnId || liveMatch,
          })
        }
        // Тост остаётся, но действия от человека не требует: цвет названия в
        // дереве даёт durable `status.last_turn` (его рисует дерево, не unread).
        // Запоздавшему догону и ошибке чужого хода тост не нужен: это событие о
        // **прошлом** ходе (при реконнекте он всплывал бы поверх свежей работы),
        // а сам факт остановки человек видит durable-записью в ленте (ADR-150).
        if (!skipPlaque) {
          notifyMessage({
            text: error,
            type: 'error',
            category: 'error',
            sessionId: sid,
            requiresAction: false,
          })
        }
        // `last_error` упавшей реплики ядро пишет в историю уже после события —
        // без перечитывания стора «Повторить» не находит текущую реплику и
        // целится в более старую с устаревшим `last_error`. Терминальная
        // ошибка — событие хода: перечитывание коалесцируется окном
        // (`requestHistoryRefresh`), пачка «ошибка + `turn.finished`» даёт
        // один запрос истории.
        requestHistoryRefresh(sid)
        return true
      }

      case 'stream_retry':
      case 'stream.retry': {
        const attempt = (payload.attempt as number) || 1
        const maxRetries = (payload.max_retries as number) || 3
        // `error_type` — аддитивное поле кадра (ядро классифицирует ошибку):
        // плашка показыва��т по нему локализованную причину. Старые ядра поля
        // не шлют — тогда плашка остаётся со счётчиком и сырым текстом в деталях.
        const errorType = asNonEmptyString(payload.error_type)
        // `retry_at` — аддитивное поле кадра (момент следующей попытки):
        // плашка считает остаток от дедлайна, а не от длительности. Старые
        // ядра поля не шлют — тогда работает прежний отсчёт от `retryInMs`.
        const retryAt = parseRetryAt(payload.retry_at)

        setStreamRetry(sid, {
          attempt,
          maxRetries,
          ...(retryAt != null ? { retryAt } : {}),
          error: payload.error as string | undefined,
          ...(errorType ? { errorType } : {}),
        })
        return true
      }
      case 'queue_stalled':
      case 'queue.stalled': {
        setQueueStalled(sid, (payload.pending_count as number) || 0)
        return true
      }

  }

  return false
}
