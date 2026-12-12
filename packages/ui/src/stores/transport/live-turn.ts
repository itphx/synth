/**
 * Ось «живой ход» стора транспорта (ADR-095, шаг T2 декомпозиции
 * `transportStore.ts`).
 *
 * Два предмета с одним хозяином — **живостью хода**:
 *
 * 1. **трекинг хода** (ADR-118 §5, addendum «живость хода»): метка любого кадра
 *    канала ({@link lastEventAtBySession} — только диагностика), метка **события
 *    хода** ({@link lastTurnEventAtBySession}), классификация кадра
 *    ({@link isTurnEvent}), тишина хода ({@link sessionSilenceMs}) и окна
 *    грации/чужого терминала ({@link TURN_START_GRACE_MS},
 *    {@link TURN_FOREIGN_TERMINAL_SILENCE_MS}). Это источник индикаторов: точка
 *    «идёт» в дереве сессий (`lib/sessionBadgeState.ts`, `ProjectsTab`), сторож
 *    зависших ходов (`hooks/useStaleTurnGuard`) и решение «чей терминал».
 *    Фоновые семейства (`process.*`, `child.*`, `terminal.*`, `timer.*`,
 *    `fs.changed`) ход **не** оживляют — иначе индикатор мигал бы вечно, а
 *    потерянный собственный терминал маскировался бы фоновыми кадрами.
 * 2. **восстановление живого хода из снимка** (ADR-118 §5, ADR-148):
 *    `restoreLiveTurnFromSession` — границы хода по признакам активного хода из
 *    `GET /sessions/:id` (`current_stream`, `status.blocked`, `activity`), снимок
 *    стримящегося шага (`current_stream.live`) и «посев» live-частей
 *    выполняющихся вызовов; плюс троттлинг самолечения потерянного кадра
 *    (`requestLiveTurnRestore`, {@link LIVE_RESTORE_THROTTLE_MS}).
 *
 * Границы оси:
 * - доменное состояние по-прежнему в `useChatStore`
 *   (`turnBySession`/`messagesBySession`/повторы): модуль пишет в него только
 *   через аксессоры стора. Своё — карты меток времени и карта троттла: это
 *   наблюдение за каналом, а не состояние сессии, и в стор его класть нельзя
 *   (каждый кадр будил бы подписчиков), а в файл — незачем (не переживает сессию);
 * - **обратного импорта** из `transportStore.ts` нет (цикл «фасад ↔ ось»):
 *   фасад реэкспортирует публичные имена оси и импортирует её внутренние швы
 *   (`requestLiveTurnRestore`, `markTurnContentStarted`, `stepMessageForTurn`,
 *   `isTurnActive`, `isTurnFresh`, `clearRetryState`,
 *   `forgetLiveRestoreThrottle`). Смежные оси — `transport/history.ts`
 *   (снимок истории, `restoreLiveTurnFromHistory`, `maxServerOrd`,
 *   `isLiveStreamingMessage`) и `transport/primitives.ts` (DTO-предикаты):
 *   обе стороны разреза читают их, циклов это не создаёт;
 * - логика перенесена **дословно**: ADR-118 §5 и ADR-148 — контракт (финальный
 *   шаг не воскрешаем, самолечение — снимком, а не перечитыванием истории,
 *   идемпотентность восстановления), а не деталь реализации.
 */

import { useChatStore, type ActiveTurn, type MessageData } from '../chatStore'
import { normalizeLiveToolPart, toLivePart, turnHasContent } from '@/lib/messageParts'
import type { Part } from '@itphx/synth-shared/types'
import { synthApi } from '@/lib/api/synthApi'
import { isLiveStreamingMessage, maxServerOrd, restoreLiveTurnFromHistory } from './history'
import { asNonEmptyString } from './primitives'

/** Сессия сейчас в ходе (есть активный ход) — обычная отправка встанет в очередь. */
export function isTurnActive(sid: string): boolean {
  const turn = useChatStore.getState().turnBySession[sid]
  return !!turn && turn.status === 'streaming'
}

/**
 * Окно троттлинга самолечения потерянного кадра (мс).
 *
 * Дельта без живого сообщения — сигнал «этот клиент не знает о ходе» (журнал
 * событий не пережил рестарт, кадр `turn.started` потерян). Лечится снимком
 * сессии, но запрос на **каждую** дельту был бы штормом (стрим — десятки кадров
 * в секунду), поэтому не чаще одного запроса на сессию в это окно.
 */
export const LIVE_RESTORE_THROTTLE_MS = 4000

/**
 * Метка последнего запроса самолечения живого хода по сессии.
 *
 * Чистится на терминале хода (`turn.finished`) и при удалении сессии: иначе
 * после паузы короче окна новое восстановление молча не запросилось бы.
 */
const liveRestoreRequestedAt = new Map<string, number>()

/**
 * Забыть метку троттла по сессии (ход завершён / сессия удалена).
 *
 * Нужен фасаду: карта — модульная, и прямой `Map.delete` из чужого модуля
 * означал бы, что шов оси течёт наружу. Имя `forget`, а не `reset`: снимается
 * **одна** сессия, а не весь троттл (для тестов — `__resetLiveRestoreThrottleForTests`).
 */
export function forgetLiveRestoreThrottle(sid: string): void {
  liveRestoreRequestedAt.delete(sid)
}

/** Сброс меток троттла (тесты: карта живёт в модуле между наборами). */
export function __resetLiveRestoreThrottleForTests(): void {
  liveRestoreRequestedAt.clear()
}

/**
 * ADR-118 §5: самолечение **потерянного кадра** живого хода.
 *
 * Признак: пришла дельта части (`part.delta`/`part.updated`), а живого
 * сообщения в сторе нет — `ensureLiveMessage` вернул `undefined`. Две причины:
 *  - ход локально идёт, а сообщение уже финальное (поздняя дельта) — это
 *    нормальный хвост шага, восстановление не нужно → выходим по `isTurnActive`;
 *  - локального хода нет вовсе, а сервер стримит (после рестарта инстанса
 *    `turn.started` не пришёл) — здесь нужен снимок `GET /sessions/:id`.
 *
 * Саму дельту **не применяем**: в снимке `current_stream.live` приходит
 * накопленный текст, и склейка с дельтой дала бы дубль.
 */
export function requestLiveTurnRestore(sid: string): void {
  // Обычный поток (ход известен) запросов не делает: живое сообщение не
  // создалось по другой причине — восстановление ему не поможет.
  if (isTurnActive(sid)) return
  const now = Date.now()
  const last = liveRestoreRequestedAt.get(sid) ?? 0
  if (now - last < LIVE_RESTORE_THROTTLE_MS) return
  liveRestoreRequestedAt.set(sid, now)
  synthApi.getSession(sid)
    .then((session) => restoreLiveTurnFromSession(sid, session))
    .catch(() => {
      // Сеть/сервер недоступны — следующая дельта попробует снова (окно уже
      // прошло бы), живое состояние не трогаем.
    })
}

/**
 * Контент хода начался (ADR-118 §5): пришла первая часть ответа.
 *
 * Индикатор «идёт» до этого живёт у реплики пользователя (плашка
 * «обработка»/«повтор»), после — в живом сегменте ответа. Флаг ставится
 * один раз на ход и не сбрасывается между шагами.
 */
export function markTurnContentStarted(sessionId: string): void {
  const turn = useChatStore.getState().turnBySession[sessionId]
  if (!turn || turn.contentStarted) return
  useChatStore.getState().patchTurn(sessionId, { contentStarted: true })
}

/**
 * Последний известный `turn_id` хода сессии — по сообщениям в сторе (с конца).
 *
 * Нужен при восстановлении хода после перезагрузки: `current_stream` старого
 * ядра не несёт `turn_id`, и `stream_id` (`stream-…`) — **не** id хода: с ним
 * live-сообщения получали `turn_id = stream-…`, а история — `turn_…`. Ход из
 * двух разных id не склеивался (блок рвался на два), а закрытие сегментов
 * по `onlyTurnId` не срабатывало — индикатор «идёт» застревал в середине
 * блока. Сообщения-уведомления о фоне `turn_id` не несут — их пропускаем.
 */
function lastKnownTurnId(messages: MessageData[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const turnId = asNonEmptyString(messages[i]?.turn_id)
    if (turnId) return turnId
  }
  return ''
}

/**
 * ADR-118 §5: применить **серверный снимок живого шага**
 * (`current_stream.live`) из `GET /sessions/:id`.
 *
 * Зачем: содержимое стримящегося шага у клиента складывается из дельт, а
 * персистентная запись отстаёт (троттлинг). Открытие сессии посреди хода
 * (вкладка, перезагрузка страницы, второй клиент) показывало только
 * зафиксированную часть, остальное дорисовывалось по чанкам. Снимок даёт всё
 * до момента запроса: текст, рассуждения и части шага.
 *
 * Идемпотентно: снимок — тот же шаг (`messageId`), части мержатся по `partId`;
 * сообщение не пересоздаётся. Финальное сообщение (терминальный статус) не
 * «воскрешается» — история по нему уже источник истины.
 */
function applyLiveStreamSnapshot(
  sessionId: string,
  stream: Record<string, unknown> | null,
): void {
  const live = (stream?.live ?? null) as Record<string, unknown> | null
  if (!live || typeof live !== 'object') return
  const messageId = asNonEmptyString(live.message_id)
  if (!messageId) return
  const content = typeof live.content === 'string' ? live.content : ''
  const reasoning = typeof live.reasoning === 'string' ? live.reasoning : ''
  const parts = Array.isArray(live.parts) ? (live.parts as Part[]) : []
  if (!content && !reasoning && parts.length === 0) return
  const stepIndex = typeof live.step_index === 'number' ? live.step_index : undefined
  const turnId = asNonEmptyString(live.turn_id) || undefined
  const chat = useChatStore.getState()
  const existing = (chat.messagesBySession[sessionId] || []).find((m) => m.id === messageId)
  // Шаг уже закрыт (терминальный статус) — снимок устарел, историю не трогаем.
  if (existing?.status && existing.status !== 'streaming') return

  if (!existing) {
    chat.upsertMessage(sessionId, {
      index: 0,
      id: messageId,
      role: 'assistant',
      content,
      status: 'streaming',
      disabled: false,
      pinned: false,
      hidden: false,
      created_at: new Date().toISOString(),
      // Живой сегмент: время клиентское (`new Date()`), серверного у него нет
      // до записи в историю — с серверным временем его сравнивать нельзя.
      time_origin: 'client',
      ...(turnId ? { turn_id: turnId } : {}),
      ...(stepIndex != null ? { step_index: stepIndex } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(parts.length > 0 ? { parts } : {}),
    })
  } else {
    const patch: Partial<MessageData> = {}
    if ((existing.content?.length ?? 0) < content.length) patch.content = content
    if ((existing.parts?.length ?? 0) === 0 && parts.length > 0) patch.parts = parts
    if (existing.status !== 'streaming') patch.status = 'streaming'
    if (!existing.turn_id && turnId) patch.turn_id = turnId
    if (existing.step_index == null && stepIndex != null) patch.step_index = stepIndex
    if (Object.keys(patch).length > 0) chat.updateMessageById(sessionId, messageId, patch)
  }

  // Live-части: `buildPartsView` собирает по ним текст/reasoning/вызовы, а
  // совпадающие `partId` мержатся с уже накопленными дельтами.
  for (const part of parts) {
    if (!part?.id) continue
    chat.upsertPart(sessionId, messageId, part.id, toLivePart(part))
  }
}

/** Позиция сообщения в ленте: `ord` (ADR-118 §2), при `null` — серверный `index`. */
function messageOrder(message: MessageData): number {
  return message.ord ?? message.index ?? 0
}

/**
 * ADR-118 §5: сообщение **шага** хода для адресации live-событий.
 *
 * Сначала — живой сегмент (`status: 'streaming'`), иначе — последнее
 * assistant-сообщение этого хода. Второй случай обязателен: ядро публикует
 * `step.finished` **до** запуска инструментов, поэтому во время длинного тула
 * сообщения со статусом `streaming` в истории уже нет, а `tool_call.*`/
 * `subagent.progress` всё ещё адресуются к сообщению шага. Без фоллбэка после
 * перезагрузки страницы карточки инструментов и прогресс саб-агентов
 * отбрасывались (`messageId` пуст).
 */
export function stepMessageForTurn(messages: MessageData[], turnId: string): MessageData | undefined {
  if (!turnId) return undefined
  const ofTurn = messages.filter((m) => m.turn_id === turnId && !!m.id)
  if (ofTurn.length === 0) return undefined
  const streaming = ofTurn.filter((m) => m.status === 'streaming')
  const candidates = streaming.length > 0 ? streaming : ofTurn.filter((m) => m.role === 'assistant')
  let best: MessageData | undefined
  for (const m of candidates) {
    if (!best || messageOrder(m) >= messageOrder(best)) best = m
  }
  return best
}

/** Вызов инструмента, восстановленный из истории сообщения шага. */
interface RestoredToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  iteration: number
  startedAt?: string
}

/**
 * ADR-118 §1/§4: вызовы инструментов сообщения шага.
 *
 * Источник — `parts` (`type: 'tool_use'`, у части могут быть аргументы в
 * провайдерской форме `data.function` — нормализуем `normalizeLiveToolPart`),
 * иначе `tool_calls` (сырая форма провайдера, `arguments` — JSON-строка).
 */
function restoreToolCalls(message: MessageData): RestoredToolCall[] {
  const calls = new Map<string, RestoredToolCall>()
  for (const part of message.parts ?? []) {
    if (!part || part.type !== 'tool_use' || !part.id) continue
    const normalized = normalizeLiveToolPart({ id: part.id, type: 'tool_use', text: '', data: part.data })
    const data = (normalized.data ?? {}) as Record<string, unknown>
    const name = typeof data.name === 'string' ? data.name : ''
    calls.set(part.id, {
      id: part.id,
      name: name || 'tool',
      args: (data.args as Record<string, unknown>) ?? {},
      iteration: typeof data.iteration === 'number' ? data.iteration : 0,
      ...(typeof data.startedAt === 'string' && data.startedAt ? { startedAt: data.startedAt } : {}),
    })
  }
  for (const call of message.tool_calls ?? []) {
    if (!call?.id || calls.has(call.id)) continue
    const fn = call.function
    const name = (typeof call.name === 'string' && call.name) || (typeof fn?.name === 'string' ? fn.name : '')
    if (!name) continue
    let args: Record<string, unknown> = (call.args as Record<string, unknown>) ?? {}
    if (typeof fn?.arguments === 'string' && fn.arguments.trim()) {
      try {
        const parsed: unknown = JSON.parse(fn.arguments)
        if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
      } catch {
        // аргументы не JSON — оставляем как есть
      }
    } else if (fn?.arguments && typeof fn.arguments === 'object') {
      args = fn.arguments as Record<string, unknown>
    }
    calls.set(call.id, {
      id: call.id,
      name,
      args,
      iteration: typeof call.iteration === 'number' ? call.iteration : 0,
      ...(typeof call.started_at === 'string' && call.started_at ? { startedAt: call.started_at } : {}),
    })
  }
  return [...calls.values()]
}

/** id завершённых вызовов: `tool`-сообщения истории (`tool_call_id`/метаданные). */
function completedToolCallIds(messages: MessageData[]): Set<string> {
  const ids = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'tool') continue
    const metadata = (m.metadata ?? {}) as Record<string, unknown>
    const id = asNonEmptyString(m.tool_call_id)
      || asNonEmptyString(metadata.call_id)
      || asNonEmptyString(metadata.tool_call_id)
    if (id) ids.add(id)
  }
  return ids
}

/**
 * ADR-118 §5: «посев» live-частей **выполняющихся** вызовов шага после
 * перезагрузки страницы.
 *
 * Событие `tool_call.started` пришло до reload и не переигрывается (полный
 * reload не передаёт `since`), поэтому части вызова в сторе нет, а
 * `patchPartData` без неё молча no-op — результат (`tool_call.result`) и
 * прогресс (`subagent.progress`) терялись. Создаём ровно недостающие части;
 * существующие не перетираем, завершённые вызовы не сеем.
 *
 * **Статус посева** (ADR-118, addendum MESSAGE_FLOW §8.2): ядро публикует
 * `tool_call.started` в момент **фактического старта**, поэтому вызов без
 * `startedAt`/`started_at` в восстановленной записи ещё не исполнялся (стоит
 * за барьером, ждёт подтверждения или медленного соседа по батчу) — он сеется
 * как `queued` (нейтральная карточка), а не как `running`. Переход в `running`
 * делает `tool_call.started` (`case 'tool_call.started'`).
 */
function seedInFlightToolParts(
  sessionId: string,
  messageId: string,
  message: MessageData,
  messages: MessageData[],
): number {
  const calls = restoreToolCalls(message)
  if (calls.length === 0) return 0
  const completed = completedToolCallIds(messages)
  const chat = useChatStore.getState()
  const existing = chat.partsBySession[sessionId]?.[messageId] ?? {}
  let seeded = 0
  for (const call of calls) {
    if (completed.has(call.id) || existing[call.id]) continue
    chat.upsertPart(sessionId, messageId, call.id, {
      id: call.id,
      type: 'tool_use',
      text: '',
      data: {
        name: call.name,
        args: call.args,
        // Нет метки старта — вызов ещё не стартовал: `queued` без спиннера.
        // `startedAt` у такого вызова нет (длительность не считается).
        status: call.startedAt ? 'running' : 'queued',
        ...(call.startedAt ? { startedAt: call.startedAt } : {}),
        iteration: call.iteration,
      },
    })
    seeded += 1
  }
  return seeded
}

/**
 * ADR-118 §5: восстановление **живого хода** по признакам активного хода из
 * `GET /sessions/:id` (`current_stream`, `status.blocked`).
 *
 * Истории (`GET /sessions/:id/messages`) для этого может не хватить: идёт
 * длинный инструмент, шаг с текстом уже `completed`, а следующего
 * assistant-сообщения ещё нет — сообщения со статусом `streaming` в истории
 * нет, значит `restoreLiveTurnFromHistory` выходит, ход не восстанавливается,
 * и в UI нет ни индикатора, ни «Стоп», ни `ctrl+b`.
 *
 * API отдаёт признак активного хода: `current_stream` (идёт стрим) и
 * `status.blocked` (ход ждёт подтверждения). По ним границы хода
 * восстанавливаются.
 *
 * **id хода** (порядок источников):
 * 1. `current_stream.turn_id` — точный id хода (ядро публикует его);
 * 2. `activity.turnId` — признак активного хода из `activity` (`busy`/`retry`):
 *    ядро отдаёт его и без `current_stream`;
 * 3. `turn_id` последнего сообщения сессии — восстановленный ход должен
 *    совпадать с id хода в истории, иначе блок хода рвётся на два;
 * 4. `current_stream.stream_id` — legacy (ядро без `turn_id`).
 *
 * `activity.type === 'retry'` даёт плашку «Повтор N/M» сразу после reload
 * (без неё она появлялась только со следующим `stream.retry`).
 *
 * Идемпотентно: уже восстановленный (или идущий) ход не перетирается.
 */
export function restoreLiveTurnFromSession(sessionId: string, session: unknown): void {
  if (!session || typeof session !== 'object') return
  const data = session as Record<string, unknown>
  const current = useChatStore.getState().turnBySession[sessionId]
  const stream = (data.current_stream ?? null) as Record<string, unknown> | null
  const status = (data.status ?? null) as Record<string, unknown> | null
  const activity = (data.activity ?? null) as Record<string, unknown> | null
  const activityType = asNonEmptyString(activity?.type)
  const activityTurnId = asNonEmptyString(activity?.turnId)
  const activityStreamId = asNonEmptyString(activity?.streamId)
  const blocked = status?.blocked
  const hasStream = stream != null
  // `busy`/`retry` — активный ход и без `current_stream` (ядро отдаёт activity).
  const hasActivity = activityType === 'busy' || activityType === 'retry'
  // ADR-118 §5: сначала применяем серверный снимок живого шага — тогда
  // `contentStarted` и границы хода считаются по нему, а не по отстающей
  // персистентной записи.
  applyLiveStreamSnapshot(sessionId, stream)
  const messages = useChatStore.getState().messagesBySession[sessionId] ?? []
  const streamId = asNonEmptyString(stream?.stream_id) || activityStreamId
  const agentRole = asNonEmptyString(stream?.agent_role)

  // Плашка автоповтора — из `activity.retry`: после перезагрузки событие
  // `stream.retry` уже не придёт, и без этого «Повтор N/M» не показывалась.
  if (activityType === 'retry') {
    const retryAtMs = Date.parse(asNonEmptyString(activity?.retryAt))
    const attempt = typeof activity?.attempt === 'number' ? activity.attempt : 1
    const maxRetries = typeof activity?.maxRetries === 'number' ? activity.maxRetries : 3
    const error = asNonEmptyString(activity?.error)
    // ADR-041 × durable: тип ошибки переживает reload — плашка показывает
    // локализованную причину, а не только сырой текст.
    const errorType = asNonEmptyString(activity?.errorType)
    useChatStore.getState().setStreamRetry(sessionId, {
      attempt,
      maxRetries,
      // Дедлайн — тот же, из которого посчитан `retryInMs`: плашка считает
      // остаток от него, поэтому после reload отсчёт правдивый (а не с полной
      // паузы, как было бы от одного `retryInMs`).
      ...(Number.isFinite(retryAtMs) ? { retryAt: retryAtMs } : {}),
      ...(error ? { error } : {}),
      ...(errorType ? { errorType } : {}),
    })
  }

  if (current && current.status === 'streaming') {
    // Сервер не подтверждает активность хода (`current_stream`/`blocked`/
    // `activity`) и в истории нет живого шага — маркеры остались от убитого
    // процесса (rolling update, рестарт): ход закрываем, иначе UI вечно
    // показывает «streaming». Streaming-сообщение в истории считается живым
    // шагом только если оно свежайшее по `ord` и не `disabled` — застрявший
    // черновик (фантомный ход, поднятый из него) здесь и закрывается.
    const maxOrd = maxServerOrd(messages)
    const hasStreamingMessage = messages.some((m) => isLiveStreamingMessage(m, maxOrd))
    if (!hasStream && !blocked && !hasActivity && !hasStreamingMessage) {
      useChatStore.getState().finishTurn(sessionId, current.turnId, 'stopped')
      return
    }
    // Ход уже восстановлен (по истории) — **дополняем** его: `stream_id` нужен
    // для сопоставления `stream.retry` (плашка автоповтора), агент/модель —
    // для шапки хода. Границы хода (`turnId`) не трогаем.
    patchTurnFromSession(sessionId, current, { streamId, agentRole, messages })
    return
  }
  if (!hasStream && !blocked && !hasActivity) return
  const turnId =
    asNonEmptyString(stream?.turn_id)
    || activityTurnId
    // Id хода из истории — только когда идёт стрим (или ход активен по
    // `activity`): при `status.blocked` границы хода восстанавливаются из
    // истории целиком (см. ниже).
    || (hasStream || hasActivity ? lastKnownTurnId(messages) : '')
    || asNonEmptyString(stream?.stream_id)
    || activityStreamId
  if (!turnId) {
    // Границы хода из истории (сообщение со статусом `streaming`).
    restoreLiveTurnFromHistory(sessionId, messages)
    return
  }
  // Сообщение шага хода (из истории) — его id/шаг нужны границам хода.
  // Если шаг уже закрыт (`step.finished`), берём последнее assistant-сообщение
  // хода: инструменты шага ещё выполняются и адресуются именно к нему.
  const step = stepMessageForTurn(messages, turnId)
  const inFlight = step?.id ? seedInFlightToolParts(sessionId, step.id, step, messages) : 0
  useChatStore.getState().startTurn(sessionId, {
    turnId,
    status: 'streaming',
    ...(streamId ? { streamId } : {}),
    ...(step?.id ? { messageId: step.id } : {}),
    ...(step?.step_index != null ? { stepIndex: step.step_index } : {}),
    ...(agentRole ? { agentRole } : {}),
    // Инструменты шага выполняются — держим точки «работы» в шапке
    // последнего сегмента хода (ADR-118 §3).
    ...(inFlight > 0 ? { toolsRunning: true } : {}),
    contentStarted: turnHasContent(messages, { turnId }, step),
  })
}

/**
 * Дополнить уже восстановленный ход данными сессии (ADR-118 §5).
 *
 * Ход, восстановленный по истории, не знает `stream_id` (по нему
 * сопоставляется статус автоповтора `stream.retry`), агента и модель: без
 * них после перезагрузки не появлялись ни плашка «повтор», ни шапка хода.
 *
 * Заполняются **только пустые** поля: непустое значение в сторе (свежее
 * истории) не перетирается значением из сессии, а `contentStarted` не
 * сбрасывается в `false` — уже начатый контент хода остаётся начатым.
 */
function patchTurnFromSession(
  sessionId: string,
  turn: ActiveTurn,
  source: { streamId?: string; agentRole?: string; messages: MessageData[] },
): void {
  const patch: Partial<ActiveTurn> = {}
  // Сообщение шага хода (из истории) — его id/шаг нужны границам хода.
  // Закрытый шаг (`step.finished`) — последнее assistant-сообщение хода; его
  // выполняющиеся вызовы нужно «посеять» в live-части и сейчас.
  const step = stepMessageForTurn(source.messages, turn.turnId)
  const inFlight = step?.id ? seedInFlightToolParts(sessionId, step.id, step, source.messages) : 0
  if (!turn.streamId && source.streamId) patch.streamId = source.streamId
  if (!turn.agentRole && source.agentRole) patch.agentRole = source.agentRole
  const model = turn.model || asNonEmptyString(step?.model)
  if (!turn.model && model) patch.model = model
  const provider = turn.provider || asNonEmptyString(step?.provider)
  if (!turn.provider && provider) patch.provider = provider
  if (!turn.messageId && step?.id) patch.messageId = step.id
  // `messageId` хода мог «повиснуть» на сообщении, которого уже нет в ленте
  // (снимок истории его не содержал) — перепривязываем к шагу хода, иначе
  // tool-события адресуются несуществующему сообщению.
  if (
    turn.messageId
    && step?.id
    && !source.messages.some((m) => m.id === turn.messageId)
  ) {
    patch.messageId = step.id
  }
  if (turn.stepIndex == null && step?.step_index != null) patch.stepIndex = step.step_index
  if (!turn.toolsRunning && inFlight > 0) patch.toolsRunning = true
  if (!turn.contentStarted && turnHasContent(source.messages, turn, step)) {
    patch.contentStarted = true
  }
  if (Object.keys(patch).length === 0) return
  useChatStore.getState().patchTurn(sessionId, patch)
}

/**
 * Метка **любого** события канала сессии (`Date.now()`, мс).
 *
 * Пишется в самом начале диспетчера — до любых ранних `return`, поэтому её
 * двигает **любой** кадр канала: и `part.delta` (событие хода), и
 * `process.started`/`child.*`/`terminal.updated`/`timer.fired`/`fs.changed`
 * (фоновая работа), и `session.*`/`plan.*`/`queue.*` (инстансные и проектные
 * мутации).
 *
 * **Для суждения о живости хода метка НЕ годится** (и не должна использоваться):
 * фоновые семейства идут и после остановки хода, их «свежесть» не означает, что
 * ход жив. Из этой метки когда-то считалась «тишина» — итог: точка сессии в
 * дереве мигала вечно, а сторож зависших ходов не срабатывал никогда (его
 * предусловие «тишина > порога» не выполнялось). Живость хода — только по
 * {@link lastTurnEventAtBySession} / {@link sessionSilenceMs}.
 *
 * Решений по **чужому** терминальному событию на ней больше **нет** (был
 * `prevEventAt` в диспетчере): фоновая работа двигает её постоянно, поэтому
 * «тишина» по ней почти нулевая и терминал потерянного хода считался бы
 * «опоздавшим» — тот же класс бага, что у индикатора. Там теперь берётся метка
 * хода (см. `prevTurnEventAt`).
 *
 * Остаётся как **диагностическая** метка (наблюдение за каналом, тесты) —
 * пишется по-прежнему на каждом кадре.
 */
export const lastEventAtBySession = new Map<string, number>()

/**
 * Метка **последнего события хода** по каналу сессии (`Date.now()`, мс).
 *
 * В отличие от {@link lastEventAtBySession} двигается только событиями хода
 * (см. {@link isTurnEvent}): семейства `turn.*`, `stream.*`/`stream_*`,
 * `step.*`/`step_*`, `part.*`, `tool_call.*`/`tool_call_*`,
 * `subagent.*`/`subagent_*` — либо любым событием, чей `turn_id`/`stream_id`
 * совпал с активным ходом сессии.
 *
 * Сюда же попадают heartbeat'ы живости (ADR-118 §5, addendum «живость хода»):
 * `tool_call.progress` (по префиксу `tool_call.`) и `turnheartbeat` (точным
 * именем в {@link TURN_EVENT_PREFIXES}) — оба означают «сервер всё ещё работает
 * над ходом», поэтому продлевают живость, хотя ничего в ленте не меняют. Именно
 * для них порог тишины (`STALE_TURN_SILENCE_MS`) остался прежним: без heartbeat'ов
 * долгий инструмент гасил индикатор несмотря на легальную работу.
 *
 * Фоновая и инстансная работа (`process.*`, `child.*`, `terminal.*`,
 * `timer.*`, `alarm.*`, `fs.changed`, `session.*`, `project.*`, `plan.*`,
 * `queue.*`, `permission.*`, `mcp.*`, `skills.*`, `models.*`, `pipeline.*`,
 * `agents.*`) её **не** продлевает: прогон в фоне, терминал или таймер — это не
 * «сервер ещё работает над ходом».
 *
 * Экспортируется для сторожа и тестов (сброс между кейсами).
 */
export const lastTurnEventAtBySession = new Map<string, number>()

/**
 * Семейства типов событий **хода** — то, что доказывает «сервер ещё работает
 * над этим ходом».
 *
 * Подчёркивания в списке не случайны: часть событий приходит в старом формате
 * (`stream_ended`, `stream_error`, `tool_call_started`, `subagent_progress`,
 * `subagent_retry`) — в диспетчере они алиасы точек с точкой.
 */
const TURN_EVENT_PREFIXES = [
  'turn.',
  // `turnheartbeat` — имя **без точки** намеренно (ADR-118 §5, addendum
  // «живость хода»): это не подтип `turn.*`, а отдельный сигнал «ход жив»
  // (молчащий вызов модели / ожидание инструмента). Префиксу `turn.` оно не
  // соответствует, поэтому стоит в списке точной строкой: событие только
  // продлевает живость хода, своего `case` в диспетчере у него нет (no-op) —
  // нулевого обработчика в `switch` нет намеренно.
  'turnheartbeat',
  'stream.',
  'stream_',
  'step.',
  'step_',
  'part.',
  // `tool_call.progress` (heartbeat длительности вызова, ADR-118 §5) покрыт
  // этим префиксом: отдельного `case` ему не нужно — важно только продление
  // живости.
  'tool_call.',
  'tool_call_',
  'subagent.',
  'subagent_',
] as const

/**
 * Семейства событий, которые живость хода **не** продлевают (явный запрет).
 *
 * Проверяется **раньше** правил хода — намеренно: запрет должен оставаться в
 * силе, даже если в payload такого события окажется идентичность хода
 * (`session.updated` несёт `turnId`/`streamId` внутри `activity`, фоновые
 * прогоны — свои id). `fs.changed` — отдельным точным сравнением (у него нет
 * точки в имени).
 */
const NON_TURN_EVENT_PREFIXES = [
  'process.',
  'child.',
  'terminal.',
  'timer.',
  'alarm.',
  'session.',
  'project.',
  'plan.',
  'queue.',
  'permission.',
  'mcp.',
  'skills.',
  'models.',
  'pipeline.',
  'agents.',
] as const

/**
 * Событие **хода** ли (`ADR-118 §5`)? Только такие продлевают живость хода.
 *
 * Правила по порядку:
 *
 * 1. явный запрет — семейства фоновой работы и инстансных мутаций
 *    ({@link NON_TURN_EVENT_PREFIXES}, `fs.changed`);
 * 2. совпадение идентичности хода: `turn_id`/`turnId` или
 *    `stream_id`/`streamId` в payload равен активному ходу сессии. Это правило
 *    ловит адресные события, чей тип сам по себе ничего не говорит (например
 *    `message.delivered` с `stream_id` текущего хода);
 * 3. семейство типа — {@link TURN_EVENT_PREFIXES}.
 *
 * Правило 2 **не** применяется к запрещённым семействам: у `session.updated`
 * снимок `activity` тоже несёт `turnId`/`streamId`, но это не событие хода.
 *
 * `message.*` правилом 3 не покрыт сознательно: реплика другого клиента — не
 * доказательство того, что наш ход жив (её приносит обычная запись сообщения),
 * поэтому живость она продлевает только по совпадению id хода (правило 2).
 *
 * Экспортируется для юнит-тестов контракта (живость хода — единственное
 * место, где ошибка в списке семейств не видна глазом).
 */
export function isTurnEvent(type: string, payload: Record<string, unknown>, sid: string): boolean {
  for (const prefix of NON_TURN_EVENT_PREFIXES) {
    if (type.startsWith(prefix)) return false
  }
  if (type === 'fs.changed') return false

  const turn = useChatStore.getState().turnBySession[sid]
  if (turn) {
    const turnId = asNonEmptyString(payload.turn_id) || asNonEmptyString(payload.turnId)
    if (turnId && turnId === turn.turnId) return true
    const streamId = asNonEmptyString(payload.stream_id) || asNonEmptyString(payload.streamId)
    if (streamId && turn.streamId && streamId === turn.streamId) return true
  }

  for (const prefix of TURN_EVENT_PREFIXES) {
    if (type.startsWith(prefix)) return true
  }
  return false
}

/**
 * Порог «ход только что стартовал» (мс): в этом окне закрытие хода по
 * серверному `activity.idle`/чужому терминалу игнорируется.
 *
 * Зачем: серверный снимок может опережать локальный старт хода (публикация
 * `session.updated` ушла до открытия стрима, WS-кадры переставлены) — без окна
 * грации свежий ход закрывался бы «на взлёте».
 */
export const TURN_START_GRACE_MS = 5000

/**
 * Порог «свой ход молчит» (мс) для решения по **чужому** терминальному
 * событию: `turn.finished`/`stream.error` с чужим `turnId`/`stream_id`.
 *
 * Терминала собственного хода нет, а событие чужого хода пришло — значит
 * сервер уже ушёл вперёд, а наш терминал потерян (разрыв транспорта, ошибка
 * провайдера с рассинхроном id). Молчащий дольше этого порога ход закрываем;
 * идущий (события идут) — не трогаем: это может быть опоздавший кадр
 * предыдущего хода (догон после реконнекта).
 */
export const TURN_FOREIGN_TERMINAL_SILENCE_MS = 5000

/**
 * Тишина **хода** (мс): от последнего события хода, но не раньше старта хода
 * (метка события могла остаться от предыдущего хода).
 *
 * Считается только по событиям хода ({@link lastTurnEventAtBySession}), а не по
 * любому кадру канала. Раньше бралась метка любого события — и фоновые семейства
 * (`process.*`, `child.*`, `terminal.*`, `timer.*`, `fs.changed`) стирали тишину
 * самим фактом своей работы: точка сессии в дереве мигала вечно, а сторож
 * зависших ходов (`hooks/useStaleTurnGuard`) не срабатывал, потому что его
 * предусловие — «тишина больше порога» — не выполнялось никогда.
 *
 * `subagent.progress` приходит с `stream_id` **родителя** только при блокирующем
 * сабагенте; после detach публикация становится no-op
 * (`packages/core/src/engine/tools/task/detachable.ts`), поэтому фоновый прогон
 * живость хода не продлевает — так и задумано.
 *
 * `Number.POSITIVE_INFINITY` — ни события хода, ни метки старта нет: судить о
 * живости нечем, ход считается давно молчащим (закрывать можно).
 */
export function sessionSilenceMs(sid: string, now: number = Date.now()): number {
  const turn = useChatStore.getState().turnBySession[sid]
  const since = Math.max(lastTurnEventAtBySession.get(sid) ?? 0, turn?.startedAt ?? 0)
  if (since <= 0) return Number.POSITIVE_INFINITY
  return Math.max(0, now - since)
}

/**
 * ADR-118 §5: метка «ход стартовал только что» — в этом окне локальный ход
 * считается свежим и по серверному/чужому терминалу не закрывается.
 */
export function isTurnFresh(sid: string, now: number): boolean {
  const turn = useChatStore.getState().turnBySession[sid]
  const startedAt = turn?.startedAt ?? 0
  return startedAt > 0 && now - startedAt < TURN_START_GRACE_MS
}

/** Снять состояния повторов сессии (хода больше нет — повторять нечего). */
export function clearRetryState(sid: string): void {
  const chat = useChatStore.getState()
  chat.setStreamRetry(sid, null)
  chat.setSubagentRetry(sid, null)
}
