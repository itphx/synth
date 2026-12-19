import { useChatStore } from '../../chatStore'
import { useSkillsStore } from '../../skillsStore'
import { applyHistoryPage, mergeHistory } from '../history'
import { markTurnContentStarted } from '../live-turn'
import { appendDeltaBlock, mapUsage, messageIdByIndex, parseRetryAt, progressDelta, refreshSessionFromApi } from './support'
import { notifyMessage } from '@/hooks/useNotification'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { reportStorageStateEvent } from '@/lib/api/storageSignal'
import { synthApi } from '@/lib/api/synthApi'
import { i18nText } from '@/lib/i18n/text'
import { resolveToolCallArgs } from '@/lib/messageParts'
import type { IntermediateTextBlockData, ReasoningBlockData } from '../../chatStore'
import type { SessionEventScope } from './context'

// Вызовы инструментов и саб-агенты: карточки `tool_call.*`, прогресс
// субагента, сжатие контекста, вызовы скиллов/команд, состояние хранилища.
// Вынесено из `transportStore.ts` (ADR-095, шаг T4); тела обработчиков перенесены
// дословно (`break` → `return true`).
//
// Контракт группы: кадр своего семейства обработан → `true`; чужой кадр →
// `false` (диспетчер пробует следующую группу). Семейства не пересекаются,
// поэтому порядок групп в `dispatcher/index.ts` на поведение не влияет.

export function handleToolEvents(scope: SessionEventScope): boolean {
  const { type, payload, sid } = scope
  const { upsertPart, updateLiveSubagentUsage, dropLiveSubagentCall, setSummarizationPending, patchPartData, setSubagentRetry, setSubagentResuming } = scope.chat
  const liveToolMessageId = scope.liveToolMessageId
  const ensureLiveMessage = scope.ensureLiveMessage

  switch (type) {
      case 'tool_call.started':
      case 'tool_call_started': {
        const callId = (payload.call_id as string) || ''
        if (!callId) return true
        const messageId = liveToolMessageId()
        if (!messageId) return true
        // Вызов относится к шагу, даже если шаг уже закрыт: ядро публикует
        // `step.finished` **до** запуска тулов, а результат приходит позже
        // (`tool_call.result`). Поэтому финальный статус сообщения не мешает
        // — карточка тула вешается в сообщение шага (ADR-118 §1).
        if (!ensureLiveMessage(messageId, undefined, { allowTerminal: true })) return true
        const startedAt = new Date().toISOString()
        // ADR-118 (addendum MESSAGE_FLOW §8.2): событие приходит в момент
        // **фактического** старта вызова, поэтому оно — переход `queued`
        // (посев после reload) → `running`. Часть могла уже существовать:
        // тогда **точечно** патчим статус/`startedAt`, а не пересоздаём её —
        // иначе потерялись бы уже пришедшие `result` и `subagent.progress`.
        const part = useChatStore.getState().partsBySession[sid]?.[messageId]?.[callId]
        if (part) {
          const data = (part.data ?? {}) as Record<string, unknown>
          const hasStartedAt = typeof data.startedAt === 'string' && data.startedAt.length > 0
          // Результат уже пришёл (перестановка событий) — карточка остаётся
          // закрытой: возврат в `running` спрятал бы результат и зажёг бы
          // индикатор работы у завершённого вызова.
          const finished = data.status === 'done' || data.result != null
          const patch: Record<string, unknown> = {}
          if (!finished) patch.status = 'running'
          if (!hasStartedAt) patch.startedAt = startedAt
          // Аргументы могли не дойти в части (создана из `part.updated`/
          // восстановления) — пустые аргументы дополняются из события.
          // Непустые не перетираем: авторитет — то, что уже в карточке.
          const payloadArgs = payload.arguments
          const hasPayloadArgs =
            !!payloadArgs &&
            typeof payloadArgs === 'object' &&
            !Array.isArray(payloadArgs) &&
            Object.keys(payloadArgs as Record<string, unknown>).length > 0
          if (hasPayloadArgs && Object.keys(resolveToolCallArgs(data)).length === 0) {
            patch.args = payloadArgs
          }
          if (Object.keys(patch).length > 0) patchPartData(sid, messageId, callId, patch)
          markTurnContentStarted(sid)
          return true
        }
        // ADR-118 §1: вызов инструмента — часть сообщения с id = `callId`.
        upsertPart(sid, messageId, callId, {
          id: callId,
          type: 'tool_use',
          text: '',
          data: {
            name: payload.name as string,
            args: (payload.arguments as Record<string, unknown>) || {},
            status: 'running',
            startedAt,
            iteration: (payload.iteration as number) || 0,
            parentCallId: (payload.parent_call_id as string) || undefined,
          },
        })
        // ADR-118 §5: вызов инструмента — тоже контент хода. Шаг «только вызовы
        // инструментов» иначе не поднял бы флаг — строка активности хода и
        // индикатор в живом сегменте не включились бы.
        markTurnContentStarted(sid)
        return true
      }

      case 'tool_call.result':
      case 'tool_call_result': {
        const callId = (payload.call_id as string) || ''
        if (!callId) return true
        // Тул завершён (в т.ч. isError) — статус ожидания ретрая этого саб-агента
        // снят. Делаем это до адресации по живому сообщению: часть могла быть
        // снята (detach/новая попытка), а плашка ретрая обязана уйти.
        const taskRetry = useChatStore.getState().subagentRetryBySession[sid]
        if (taskRetry && taskRetry.callId && taskRetry.callId === callId) {
          setSubagentRetry(sid, null)
        }
        // Тул `task` вернулся — live-вклад саб-агента по этому вызову снимаем
        // сразу (токены уже уходят в серверную статистику). Делаем это до
        // адресации по живому сообщению: сообщения может не быть, а строка
        // статистики обязана уйти.
        dropLiveSubagentCall(sid, callId)
        const messageId = liveToolMessageId()
        if (!messageId) return true
        const result = payload.result as Record<string, unknown> | undefined
        patchPartData(sid, messageId, callId, {
          status: 'done',
          completedAt: new Date().toISOString(),
          result: {
            content: (result?.content as string) || '',
            isError: result?.isError as boolean | undefined,
            metadata: result?.metadata as Record<string, unknown> | undefined,
          },
        })
        // Контент хода начался (как и для вызова тула) — «только вызовы
        // инструментов» тоже считаются содержимым хода.
        markTurnContentStarted(sid)
        return true
      }

      case 'subagent.progress':
      case 'subagent_progress': {
        // Стриминг размышлений/промежуточного текста саб-агента родителю —
        // вкладываются в блок `task` (по parent_call_id, т.е. call_id задачи).
        // Ядро присылает **дельты** (`content_delta`/`reasoning_delta`), которые
        // накапливаются в live-блоке.
        const parentCallId = (payload.parent_call_id as string) || ''
        if (!parentCallId) return true
        // Повтор разрешился: ребёнок снова стримит. Отдельного «resolved»-события
        // нет — первый признак успешной попытки это именно прогресс (дельты/
        // usage), а снимался статус раньше только по `tool_call.result` того же
        // `call_id` (то есть когда сам тул `task` вернулся) — на длинном прогоне
        // ребёнка плашка висела весь ход (репорт владельца).
        //
        // Гасим **только после дедлайна**: прогресс, пришедший раньше `retryAt`,
        // — хвост предыдущей попытки (троттлинг дельт), и снятие по нему
        // соврало бы «повтор прошёл», пока он ещё не начинался. Без `retryAt`
        // (старое ядро) дедлайна нет — прогресс остаётся единственным
        // признаком, иначе плашка висела бы вечно.
        const pendingRetry = useChatStore.getState().subagentRetryBySession[sid]
        if (pendingRetry && pendingRetry.callId && pendingRetry.callId === parentCallId) {
          if (pendingRetry.retryAt == null || Date.now() >= pendingRetry.retryAt) {
            setSubagentRetry(sid, null)
          }
        }
        // ADR-070 §2.6: live-вклад саб-агента (для строки статистики в блоке
        // `task` и секции StatsTab) — учитывается независимо от того, есть ли
        // уже живое сообщение хода (usage-кадр может прийти первым).
        updateLiveSubagentUsage(sid, parentCallId, {
          usage: mapUsage(payload.usage) ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          costUsd: payload.cost_usd as number | undefined,
          costCurrency: payload.cost_currency as string | undefined,
          estimated: payload.estimated as boolean | undefined,
          model: payload.model as string | undefined,
          provider: payload.provider as string | undefined,
        })
        const messageId = liveToolMessageId()
        if (!messageId) return true
        const parts = useChatStore.getState().partsBySession[sid]?.[messageId] || {}
        const livePart = parts[parentCallId]
        const liveData = (livePart?.data ?? {}) as Record<string, unknown>
        const reasoningBlocks = (liveData.subagentReasoningBlocks as ReasoningBlockData[]) || []
        const textBlocks = (liveData.subagentIntermediateTextBlocks as IntermediateTextBlockData[]) || []
        const lastReasoning = reasoningBlocks.at(-1)?.text ?? ''
        const lastContent = textBlocks.at(-1)?.text ?? ''
        const iteration = (payload.iteration as number) || 0
        patchPartData(sid, messageId, parentCallId, {
          subagentReasoningBlocks: appendDeltaBlock(
            reasoningBlocks,
            progressDelta(payload, 'reasoning_delta', 'reasoning', lastReasoning),
            iteration,
          ),
          subagentIntermediateTextBlocks: appendDeltaBlock(
            textBlocks,
            progressDelta(payload, 'content_delta', 'content', lastContent),
            iteration,
          ),
        })
        return true
      }
      case 'subagent.context_budget': {
        // Предохранитель бюджета контекста сработал: прогон завершён отчётом
        // (работа частично сделана) — предупреждаем пользователя.
        notifyMessage({
          text: i18nText('subagent.context_budget', {
            tokens: String(payload.tokens ?? '?'),
            steps: String(payload.steps ?? 0),
          }),
          type: 'warning',
          category: 'system',
        })
        return true
      }

      case 'subagent.retry':
      case 'subagent_retry': {
        // Повторная попытка провайдера внутри саб-агента: показываем в блоке
        // саб-агента «Повторная попытка N/M через Xс». Привязка к блоку — по
        // parent_call_id (call_id тула task в родителе); в дочерней сессии при
        // resume parent_call_id отсутствует — состояние на уровне сессии.
        // `retry_at` — аддитивное поле (момент следующей попытки). Без него
        // (старое ядро) плашка считает от `retryInMs`, как раньше.
        const retryAt = parseRetryAt(payload.retry_at)
        setSubagentRetry(sid, {
          callId: (payload.parent_call_id as string) || undefined,
          attempt: (payload.attempt as number) || 1,
          maxRetries: (payload.max_retries as number) || 3,
          ...(retryAt != null ? { retryAt } : {}),
        })
        return true
      }

      case 'subagent.resume.started': {
        // Возобновление дочерней сессии пошло: событие публикуется в обе сессии
        // (родительскую и дочернюю). Состояние выставляем по обоим id — страховка
        // на случай отсутствия подписки на одну из них.
        const state = {
          childSessionId: (payload.child_session_id as string) || sid,
          parentSessionId: (payload.parent_session_id as string) || sid,
          streamId: (payload.stream_id as string) || '',
        }
        setSubagentResuming(sid, state)
        if (state.childSessionId && state.childSessionId !== sid) {
          setSubagentResuming(state.childSessionId, state)
        }
        return true
      }

      case 'subagent.resume.finished': {
        // Возобновление завершено: снимаем состояние плашки, статус ретрая и
        // обновляем родительскую сессию (итоговое INFO-сообщение приходит
        // отдельным message.added — refresh гарантирует консистентность стора).
        const childId = payload.child_session_id as string | undefined
        const parentId = payload.parent_session_id as string | undefined
        setSubagentResuming(sid, null)
        setSubagentRetry(sid, null)
        if (childId && childId !== sid) {
          setSubagentResuming(childId, null)
          setSubagentRetry(childId, null)
        }
        if (parentId) refreshSessionFromApi(parentId)
        if (sid !== parentId) refreshSessionFromApi(sid)
        return true
      }

      case 'context.summarization_pending': {
        setSummarizationPending(sid, true)
        return true
      }

      // Ядро применило сжатие истории (обычный путь и overflow,
      // `_forceCompressForOverflow`): плашка снимается, лента перечитывается
      // последней страницей. Именно страница (`applyHistoryPage`, не
      // `setMessages`) — догруженные пользователем старые страницы не теряются.
      case 'context.summarization_applied': {
        setSummarizationPending(sid, false)
        // ADR-119: занятость контекста из события — значение «прямо сейчас»
        // после сжатия. Кладём его ДО перечитывания истории: индикатор
        // уменьшается сразу, даже если история не перечиталась.
        const contextTokens = payload.context_tokens
        const contextLimit = payload.context_limit
        if (typeof contextTokens === 'number' && typeof contextLimit === 'number') {
          useChatStore.getState().setContextUsage(sid, {
            tokens: contextTokens,
            limit: contextLimit,
            estimated: false,
          })
        }
        // Перечитывание истории не глотаем молча: `mergeHistory` —
        // single-flight с trailing-прогоном; при неудаче — один повтор.
        // Значение из события остаётся фолбэком для индикатора. Это **явный**
        // путь (ждём результат и повторяем при неудаче), поэтому окно
        // коалесинга терминальных событий к нему не применяется.
        void mergeHistory(sid).then((ok) => (ok ? undefined : mergeHistory(sid)))
        refreshSessionFromApi(sid)
        return true
      }

      // Провал сжатия контекста (ADR-128): плашка ожидания снимается, а
      // пользователь видит понятное уведомление — иначе провал виден только
      // в логе ядра, а контекст продолжает расти.
      case 'context.summarization_failed': {
        setSummarizationPending(sid, false)
        /**
         * `reason: 'output_limit'` — ответ сжатия обрезан лимитом вывода.
         * Технический текст ядра («ответ обрезан») пользователю ничего не
         * объясняет: это частая и **преодолимая** причина, поэтому даём
         * отдельную подсказку с действием.
         */
        const text = payload.reason === 'output_limit'
          ? i18nText('notify.compactionFailed.outputLimit')
          : String(payload.message || i18nText('notify.compactionFailed'))
        notifyMessage({
          text,
          type: 'warning',
          category: 'error',
          sessionId: sid,
        })
        return true
      }

      case 'context.sliding_window_applied': {
        const indices = payload.disabled_indices as number[] | undefined
        if (indices && Array.isArray(indices) && indices.length > 0) {
          // ADR-118 §7: мутации адресуются по `id` сообщения; серверный
          // позиционный индекс — только способ найти сообщение в сторе.
          const chat = useChatStore.getState()
          for (const idx of indices) {
            const id = messageIdByIndex(sid, idx)
            if (id) chat.updateMessageById(sid, id, { disabled: true })
          }
        } else {
          synthApi.getSessionMessages(sid, { limit: MESSAGES_PAGE_LIMIT }).then((r) => {
            // Снимок — страница истории: мерж с живым состоянием (не `setMessages`),
            // иначе догруженные старые страницы ленты терялись бы.
            applyHistoryPage(sid, r)
          }).catch(() => {})
        }
        return true
      }

      // ADR-126 §12: вызовы скиллов/команд — счётчики и последний вызов (часть b).
      case 'skill.invoked': {
        useSkillsStore.getState().recordSkillInvoked({
          sessionId: sid,
          name: String(payload.name ?? ''),
          source: payload.source === 'model' ? 'model' : 'user',
          scope: typeof payload.scope === 'string' ? payload.scope : undefined,
          agent: typeof payload.agent === 'string' ? payload.agent : undefined,
          timestamp: typeof payload.timestamp === 'string' ? payload.timestamp : undefined,
        })
        return true
      }

      case 'command.invoked': {
        useSkillsStore.getState().recordCommandInvoked({
          sessionId: sid,
          command: String(payload.command ?? ''),
          args: typeof payload.args === 'string' ? payload.args : undefined,
          actor: payload.actor === 'cli' ? 'cli' : 'user',
          timestamp: typeof payload.timestamp === 'string' ? payload.timestamp : undefined,
        })
        return true
      }

      // A3: состояние хранилища изменилось (инстансное событие A2).
      // Payload — `{state, reason?, since?, lastOkAt?, recovery?}`; UI нужен
      // мгновенный переход (обрыв БД виден сразу, а не через тик опроса).
      // Обработчик — в `stores/storageHealthStore.ts`, регистрируется он сам.
      case 'storage.state': {
        reportStorageStateEvent({
          state: typeof payload.state === 'string' ? payload.state : undefined,
          reason: typeof payload.reason === 'string' ? payload.reason : undefined,
          since: typeof payload.since === 'string' ? payload.since : undefined,
          lastOkAt:
            typeof payload.lastOkAt === 'string'
              ? payload.lastOkAt
              : typeof payload.last_ok_at === 'string'
                ? payload.last_ok_at
                : undefined,
          recovery: payload.recovery === true,
        })
        return true
      }
  }

  return false
}
