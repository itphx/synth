import { useChatStore } from '../../chatStore'
import { useGitStore } from '../../gitStore'
import { usePermissionStore } from '../../permissionStore'
import { useSessionsStore } from '../../sessionsStore'
import { requestHistoryRefresh } from '../history'
import { TURN_FOREIGN_TERMINAL_SILENCE_MS, forgetLiveRestoreThrottle, markTurnContentStarted, requestLiveTurnRestore } from '../live-turn'
import { asNonEmptyString } from '../primitives'
import { finishTurnAndRefreshQueue } from '../queue'
import { closeHungTurn, mapUsage } from './support'
import { partText } from '@/lib/messageParts'
import type { MessageData } from '../../chatStore'
import type { SessionEventScope } from './context'

// События хода и шага: старт/финиш хода, шаги, вызовы инструментов шага,
// части сообщения (`part.*`). Вынесено из `transportStore.ts` (ADR-095, шаг T4);
// тела обработчиков перенесены дословно (`break` → `return true`).
//
// Контракт группы: кадр своего семейства обработан → `true`; чужой кадр →
// `false` (диспетчер пробует следующую группу). Семейства не пересекаются,
// поэтому порядок групп в `dispatcher/index.ts` на поведение не влияет.

export function handleTurnEvents(scope: SessionEventScope): boolean {
  const { type, payload, sid, prevTurnEventAt } = scope
  const { updateMessageById, setMessageStatus, upsertPart, appendPartDelta, startTurn, finishTurn, bumpStreamFinishTick, patchTurn, setStreamRetry, setFinalStreamError } = scope.chat
  const liveToolMessageId = scope.liveToolMessageId
  const ensureLiveMessage = scope.ensureLiveMessage
  const finalizeStreamingSegments = scope.finalizeStreamingSegments
  const discardLiveMessage = scope.discardLiveMessage

  switch (type) {
      case 'turn.started': {
        const turnId = (payload.turnId as string) || ''
        if (!turnId) return true
        /**
         * Агент/провайдер/модель хода — аддитивные поля кадра (старое ядро их
         * не шлёт). `stream.start` приходит **только на первой попытке**, а
         * каждая повторная открывает новый ход: без этих полей шапка
         * ответа-повтора оставалась пустой до первого assistant-сообщения
         * (репорт владельца). Пустое значение известное не перетирает.
         */
        const startedAgentRole = asNonEmptyString(payload.agentRole)
        const startedProvider = asNonEmptyString(payload.provider)
        const startedModel = asNonEmptyString(payload.model)
        const active = useChatStore.getState().turnBySession[sid]
        if (active && active.status === 'streaming') {
          // Ход уже открыт (`stream.start` приходит раньше): **не заменяем** его —
          // `startTurn` стёр бы `streamId`/агента/модель, а по `streamId`
          // сопоставляется статус автоповтора (`stream.retry`).
          // `messageId` из payload — id **реплики пользователя**, а не живого
          // сообщения шага (оно придёт в `step.started`).
          patchTurn(sid, {
            turnId,
            status: 'streaming',
            ...(startedAgentRole ? { agentRole: startedAgentRole } : {}),
            ...(startedProvider ? { provider: startedProvider } : {}),
            ...(startedModel ? { model: startedModel } : {}),
          })
        } else {
          startTurn(sid, {
            turnId,
            status: 'streaming',
            contentStarted: false,
            ...(startedAgentRole ? { agentRole: startedAgentRole } : {}),
            ...(startedProvider ? { provider: startedProvider } : {}),
            ...(startedModel ? { model: startedModel } : {}),
          })
        }
        // Новый ход — снимаем следы прошлого: статус ретрая и плашку финальной
        // ошибки (иначе они «висели» бы над новым ответом).
        setStreamRetry(sid, null)
        setFinalStreamError(sid, null)
        return true
      }

      // ADR-118 §1/§4: терминал хода.
      case 'turn.finished': {
        const turnId = (payload.turnId as string) || ''
        if (!turnId) return true
        const status = (payload.status as 'completed' | 'cancelled' | 'error' | 'stopped') || 'completed'
        // Чужой `turnId` при локально идущем ходе: `finishTurn` молча ничего не
        // сделает — и ход, чей терминал потерян, остался бы «streaming» навсегда.
        // Решаем по тишине: свой ход молчит дольше порога — терминал потерян,
        // закрываем зависший ход; события идут — это опоздавший кадр прошлого
        // хода (догон), текущий не трогаем и пишем отладочную строку.
        const active = useChatStore.getState().turnBySession[sid]
        if (active && active.status === 'streaming' && active.turnId !== turnId) {
          // Тишина — по метке **хода** и её **предыдущему** значению (чужой
          // `turn.finished` — тоже событие хода и сам освежает метку; с новой
          // тишина была бы нулевой). Фоновая работа метку хода не двигает —
          // идущий в фоне прогон/терминал потерянный терминал не маскирует.
          const silence = Date.now() - Math.max(prevTurnEventAt ?? 0, active.startedAt ?? 0)
          if (silence > TURN_FOREIGN_TERMINAL_SILENCE_MS) {
            closeHungTurn(sid, status, `turn.finished чужого хода ${turnId}`)
          } else {
            console.debug(
              '[TransportStore] turn.finished чужого хода проигнорирован (ход живой):',
              sid, active.turnId, '≠', turnId,
            )
          }
        }
        finishTurn(sid, turnId, status)
        // Ход завершён — сигнал потребителям, которые перечитывают состояние
        // после хода (например, «Состав промпта» в «Статистике»): `turn.finished`
        // часто обновляет assistant-сообщение без смены id.
        bumpStreamFinishTick(sid)
        // Плашка финальной ошибки относится к **последнему** ходу. Эта ветвь
        // закрывает случай «завершился **другой** (более новый) ход»: ошибка
        // прошлого хода устарела, плашку снимаем — иначе она пережила бы
        // следующий ход и висела бы в открытой вкладке.
        //
        // Сценарий «Повторить» (resume того же хода) закрывается не здесь, а
        // дополнительно: продолжение приходит новыми `turn.started`/
        // `stream.start` (плашка снимается на старте хода) и сводкой
        // `session.updated` с `status.last_turn.outcome !== 'error'`. Эта ветвь
        // для него — резерв, если новый `turn_id` окажется иным.
        {
          const currentError = useChatStore.getState().finalErrorBySession[sid] ?? null
          if (currentError?.turnId && currentError.turnId !== turnId) {
            setFinalStreamError(sid, null)
          }
        }
        // Ход завершён — ни один сегмент **этого** хода не может остаться
        // «живым»: закрываем оставшиеся `streaming` (даже если `step.finished`
        // потерялся). Опоздавшее `turn.finished` прошлого хода закрывает
        // только его сегменты — индикатор текущего хода не гасим.
        finalizeStreamingSegments(
          status === 'completed' ? 'completed' : status === 'error' ? 'error' : 'cancelled',
          { onlyTurnId: turnId },
        )
        // Ход завершён — висящих запросов подтверждения по нему быть не может
        // (ask снят ответом/отменой/таймаутом): полосу убираем.
        usePermissionStore.getState().clearSession(sid)
        // Ход завершён — неразрешённые вклинивания из ленты убираем и состав
        // очереди перечитываем (ADR-118 §4): применённые уже пришли с
        // `message.delivered` (маркер снят), неприменённые вернулись в очередь.
        finishTurnAndRefreshQueue(sid)
        // Ход завершён — троттл самолечения потерянного кадра больше не нужен:
        // следующий ход (новый стрим) должен получить право на свой снимок, а не
        // молчать в остатке прежнего окна.
        forgetLiveRestoreThrottle(sid)
        // Ход мог изменить файлы (правки агента, git-операции) — статус
        // рабочего дерева перечитываем принудительно, минуя клиентский TTL.
        {
          const projectId = useSessionsStore.getState().sessions.find((s) => s.id === sid)?.project_id
          if (projectId) void useGitStore.getState().loadStatus(projectId, { force: true })
        }
        // Сверка с историей за **ход**, а не за шаг (ADR-118 §4): терминал —
        // единственная точка, где нужна серверная запись целиком (части и
        // контент последних шагов, `last_error` упавшей реплики). Раньше это
        // делал каждый `step.finished` — до 10 загрузок истории на tool-loop;
        // окно коалесинга склеивает пачку терминалов в один запрос.
        requestHistoryRefresh(sid)
        return true
      }

      // ADR-118 §1/§4: шаг хода — assistant-сообщение создаётся здесь и живёт
      // до `step.finished` («финал» = смена статуса, ADR-118 §5).
      case 'step.started': {
        const turnId = (payload.turnId as string) || ''
        const messageId = (payload.messageId as string) || ''
        if (!messageId) return true
        const stepIndex = typeof payload.stepIndex === 'number' ? payload.stepIndex : undefined
        const active = useChatStore.getState().turnBySession[sid]
        const activeTurnId = active?.turnId
        if (turnId) {
          if (!activeTurnId) {
            // Хода в сторе нет — шаг его открывает (границы хода, ADR-118 §1).
            startTurn(sid, {
              turnId,
              messageId,
              status: 'streaming',
              ...(stepIndex != null ? { stepIndex } : {}),
            })
          } else if (activeTurnId === turnId) {
            patchTurn(sid, { messageId, ...(stepIndex != null ? { stepIndex } : {}) })
          } else if (active?.status !== 'streaming') {
            // Текущий ход завершён, а событие — уже другого хода: `turn.started`
            // мог не дойти — открываем ход события.
            startTurn(sid, {
              turnId,
              messageId,
              status: 'streaming',
              ...(stepIndex != null ? { stepIndex } : {}),
            })
          }
          // Иначе ход события — **другой** (текущий идёт): событие опоздавшее,
          // границы текущего хода не переписываем.
        }
        // Новый шаг закрывает предыдущие сегменты хода: живым остаётся только
        // он (индикатор не может «застрять» в середине склеенного блока).
        // Заодно закрываются сегменты прошлого хода, чей `step.finished` потерян.
        finalizeStreamingSegments('completed', { keepMessageId: messageId, onlyTurnId: turnId || undefined })
        ensureLiveMessage(
          messageId,
          {
            ...(turnId ? { turn_id: turnId } : {}),
            ...(stepIndex != null ? { step_index: stepIndex } : {}),
            /**
             * ADR-119: служебный шаг сжатия — это **резюме**, а не ответ
             * ассистента: роль `summary` вместо `assistant`, чтобы расход
             * вызова сжатия не выглядел в ленте и в индикаторе как ответ
             * агента (роль сервера потом побеждает — он пришлёт `summary`).
             */
            ...(payload.kind === 'compression' ? { role: 'summary' } : {}),
            status: 'streaming',
          },
          { turnId: turnId || undefined },
        )
        return true
      }

      // ADR-118 §3: инструменты шага запущены — между `step.finished` и
      // результатом инструмента живого сегмента в ленте нет. Флаг хода даёт
      // строке активности честный текст («Выполняется инструмент…»).
      // Учитываем только активный ход и только его собственный `turnId`:
      // опоздавшее событие прошлого хода индикатор текущего не переключает.
      case 'step_tools_started':
      case 'step.tools.started': {
        const turnId = (payload.turnId as string) || ''
        const turn = useChatStore.getState().turnBySession[sid]
        if (!turn || turn.status !== 'streaming') return true
        if (turnId && turn.turnId && turnId !== turn.turnId) return true
        const messageId = (payload.messageId as string) || liveToolMessageId()
        const stepIndex = typeof payload.stepIndex === 'number' ? payload.stepIndex : undefined
        patchTurn(sid, {
          toolsRunning: true,
          ...(messageId ? { messageId } : {}),
          ...(stepIndex != null ? { stepIndex } : {}),
        })
        return true
      }

      // ADR-118 §3: инструменты шага завершены — возвращаем обычный индикатор.
      case 'step_tools_finished':
      case 'step.tools.finished': {
        patchTurn(sid, { toolsRunning: false })
        return true
      }

      // ADR-118 §4: шаг завершён — терминальный статус сообщения + учёт токенов.
      case 'step.finished': {
        const messageId = (payload.messageId as string) || ''
        if (!messageId) return true
        /**
         * ADR-119: `discard: true` — содержимое шага в историю **не** попало
         * (провал или обрезка лимитом вывода служебного шага сжатия). Живой
         * сегмент удаляем: истории у него нет и не будет, а пузырь с обрывком
         * резюме выглядел в ленте как ответ агента. Ни статус, ни `usage`, ни
         * `mergeHistory` для него не применяем — шага в истории нет.
         *
         * Ход при этом закрывается как обычно (`turn.finished`/`stream.error`
         * → `finishTurn`/`closeTurnOnTerminal`), просто без пузыря шага.
         */
        if (payload.discard === true) {
          discardLiveMessage(messageId)
          return true
        }
        const turnId = (payload.turnId as string) || ''
        const status = (payload.status as 'completed' | 'cancelled' | 'error') || 'completed'
        // Опоздавшее событие прошлого хода: сообщения нет и активного хода нет —
        // создавать нечего (финальное сообщение не воскрешаем).
        const live = ensureLiveMessage(messageId, undefined, { turnId: turnId || undefined })
        // Замена удалённых `stream.usage`/`stream.done`: расход, модель и
        // стоимость шага приходят здесь (ADR-118 §4) — кладём в сообщение,
        // иначе статистика/аналитика теряют live-данные.
        const patch: Partial<MessageData> = {}
        /**
         * ADR-119: у служебного шага сжатия `usage` — расход **вызова
         * сжатия** (весь транскрипт на входе), а не занятость контекстного
         * окна: в сообщение-резюме его не кладём (в историю оно придёт из
         * серверной записи резюме, а индикатор резюме не учитывает).
         */
        const usage = payload.kind === 'compression' ? undefined : mapUsage(payload.usage)
        if (usage) patch.usage = usage
        if (typeof payload.provider === 'string' && payload.provider) patch.provider = payload.provider
        if (typeof payload.model === 'string' && payload.model) patch.model = payload.model
        if (typeof payload.agentRole === 'string' && payload.agentRole) patch.agent_role = payload.agentRole
        const extraMeta: Record<string, unknown> = {}
        if (payload.costUsd !== undefined) extraMeta.cost_usd = payload.costUsd
        if (payload.costCurrency !== undefined) extraMeta.cost_currency = payload.costCurrency
        if (payload.timings !== undefined) extraMeta.timings = payload.timings
        if (payload.attachments !== undefined) extraMeta.attachments = payload.attachments
        if (Object.keys(extraMeta).length > 0) {
          const known = useChatStore.getState().messagesBySession[sid]
            ?.find((m) => m.id === messageId)?.metadata
          patch.metadata = { ...(known ?? {}), ...extraMeta }
        }
        /**
         * ADR-118 §2: `ord` шага приходит **событием**, а не мержем истории.
         *
         * Шаг живёт в ленте без `ord` с `step.started` до перечитывания
         * истории, а она перечитывается только на терминале хода (ход идёт
         * минутами). Пока `ord` шага не было, сообщение, материализованное
         * внутри хода (вклинивание: `message.delivered` с настоящим `ord`),
         * вставало выше шагов, записанных раньше него. Ядро сообщает `ord`
         * сохранённой записи шага в `step.finished` — место шага известно
         * сразу, без `GET /messages` (его здесь намеренно нет).
         */
        if (typeof payload.ord === 'number' && Number.isFinite(payload.ord)) patch.ord = payload.ord
        if (Object.keys(patch).length > 0) updateMessageById(sid, messageId, patch)
        // ADR-118 §5: «финал» шага = **смена статуса**, и она происходит
        // **сразу**, синхронно: индикатор работы гаснет в момент финала шага,
        // а не после ответа `GET /messages` (до этого точки «работы» висели в
        // середине склеенного блока хода — у уже завершённого шага).
        //
        // Live-части при этом НЕ снимаем: карточка инструмента шага должна
        // остаться видимой (ядро публикует `step.finished` **до** запуска
        // тулов, результат приходит позже через `tool_call.result` — с
        // очисткой карточка мигала бы на всё время исполнения тула).
        // «Застрявший» текст прошлого шага в рендер не попадает: текст и
        // рассуждения берутся только из dto-частей (`resolveLiveParts`).
        if (!live) return true
        setMessageStatus(sid, messageId, status)
        // Перечитывания истории здесь **не** делаем: `step.finished` приходит
        // на каждый шаг tool-loop, а `GET /messages` на сервере читает весь
        // документ сессии (на живой сессии — 113 запросов за 30 минут).
        // Содержимое шага живёт в live-частях (они не снимаются), а историю
        // сверяем один раз за ход — на `turn.finished` (`requestHistoryRefresh`).
        return true
      }

      // ADR-118 §4: дельта части — **upsert** по `{messageId, partId}`.
      case 'part.delta': {
        const messageId = (payload.messageId as string) || ''
        const partId = (payload.partId as string) || ''
        if (!messageId || !partId) return true
        // Сообщения нет (опоздавшая дельта прошлого хода) или оно финальное —
        // дельта мусорна: игнорируем (ADR-118 §5). Если же локального хода нет
        // вовсе, а сервер стримит (журнал событий не пережил рестарт) — лечим
        // потерянный кадр снимком сессии (с троттлингом, без применения дельты).
        if (!ensureLiveMessage(messageId)) {
          requestLiveTurnRestore(sid)
          return true
        }
        // Части идут — статус ретрая и плашка финальной ошибки прошлой попытки
        // больше не актуальны (как у прежнего `stream.chunk`).
        if (useChatStore.getState().retryBySession[sid]) setStreamRetry(sid, null)
        setFinalStreamError(sid, null)
        // Первая часть ответа — контент хода начался: индикатор «идёт»
        // переезжает с реплики пользователя в живой сегмент ответа.
        markTurnContentStarted(sid)
        appendPartDelta(
          sid,
          messageId,
          partId,
          (payload.field as 'text' | 'raw') || 'text',
          (payload.delta as string) || '',
        )
        return true
      }

      // ADR-118 §4: часть обновлена целиком — upsert по `{messageId, partId}`.
      case 'part.updated': {
        const messageId = (payload.messageId as string) || ''
        const partId = (payload.partId as string) || ''
        const part = payload.part as { id?: string; type?: string; data?: unknown } | undefined
        if (!messageId || !partId) return true
        // Как и для дельты: финальное сообщение не воскрешаем; живого хода
        // локально нет — потерянный кадр лечится снимком сессии (троттлинг).
        if (!ensureLiveMessage(messageId)) {
          requestLiveTurnRestore(sid)
          return true
        }
        // Часть обновлена — контент хода начался (как и для дельты).
        markTurnContentStarted(sid)
        upsertPart(sid, messageId, partId, {
          id: partId,
          type: (part?.type as never) || 'text',
          text: partText(part?.data),
          data: part?.data,
        })
        return true
      }

  }

  return false
}
