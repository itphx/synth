/**
 * Ось «очередь клиента» стора транспорта (ADR-095, шаг T3 декомпозиции
 * `transportStore.ts`).
 *
 * Клиентская сторона очереди и вмешательств в ход (ADR-118 §4, решения D5–D9) —
 * то, что в фасаде жило модульными хелперами вокруг диспетчера:
 *
 * - **состав панели**: `extractQueueItems` (`queue.state.items` — статусы строк
 *   панели `QueuePanel` по адресу `id`/`streamId`, без текста и автора) и
 *   `reconcileQueueFromApi` (сверка состава по `pending_messages`, single-flight
 *   на сессию: тексты строк событием не приходят);
 * - **снятие строки по адресу, а не по индексу** (`dropQueueRowById`): событие
 *   `stream.start` называет **поток** (`currentStream.streamId`), а строка панели
 *   адресуется `Message.id` — снимаем по любому из двух адресов, а счётчик
 *   пересчитывается от числа оставшихся строк, не «минус один»;
 * - **вклинивание (`steer`) в ленте**: `messageFromSnapshot` (снимок из
 *   `message.enqueued`/поля `message` ответа `202`; маркер `steerPending` —
 *   **только** для `delivery: 'steer'`: строки `queue` живут исключительно в
 *   панели, в ленте их нет), `steerPendingIds`/`removeSteerPendingMessages`
 *   (снятие неразрешённых вклиниваний **по явным сигналам**: доставка,
 *   `steer.dropped`, терминал хода — наличие id в `pending_messages` сигналом не
 *   является);
 * - **терминал хода**: `finishTurnAndRefreshQueue` — сначала сверка состава, и
 *   только потом снятие вклиниваний: иначе реплика исчезает из UI до того, как
 *   панель покажет вернувшееся в очередь;
 * - **возврат в очередь и доставка**: `extractDroppedMessageIds`/`notifySteerDropped`
 *   (`steer.dropped`: тост с причиной `limit`/`aborted`/`turn_ended`, дедуп окном)
 *   и `loadDeliveredMessage`/`extractMessageDto` (`message.delivered` не несёт
 *   содержания — точечная догрузка одного сообщения вместо полной истории).
 *
 * Границы оси:
 * - состояние очереди живёт в `useChatStore` (`pendingBySession`,
 *   `queueBySession`, маркер `steerPending` в ленте) — модуль пишет в него
 *   только аксессорами стора. Своё у оси ровно одно: карта single-flight сверки
 *   `queueReconcileInflight`, закрытая швом `forgetQueueReconcile(sid)` (удаление
 *   сессии не должно оставлять запись в служебной карте);
 * - **обратного импорта** из `transportStore.ts` нет (цикл «фасад ↔ ось»).
 *   Смежные оси: `transport/history.ts` (фоллбек `mergeHistory` при
 *   материализации сообщения) и `transport/live-turn.ts` (терминал хода решает,
 *   когда снимать вклинивания);
 * - логика перенесена **дословно**: ADR-118 §4/D5–D9 — контракт, а не деталь
 *   реализации. Диспетчер, который эти хелперы вызывает (`queue.state`,
 *   `stream.start`, `message.enqueued`, `message.delivered`, `steer.dropped`),
 *   остаётся в фасаде.
 */

import { useChatStore, withServerTime, type MessageData, type QueuedMessage } from '../chatStore'
import { splitQueueRows } from '@/lib/queueRows'
import type { Part } from '@itphx/synth-shared/types'
import { synthApi } from '@/lib/api/synthApi'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import { mergeHistory } from './history'
import { asNonEmptyString } from './primitives'

// Разбор `queue.state.items` вынесен в `queue-items.ts` (ADR-095: бюджет
// размера файла); реэкспорт сохраняет прежнюю точку импорта.
export { extractQueueItems } from './queue-items'

/**
 * Сверка очереди с сервером после неподтверждённой отправки (`confirmed:false`).
 * Сообщение не теряется: строка очереди остаётся, а состав/счётчик уточняются
 * по `GET /sessions/:id`.
 *
 * Состав панели — по `queue_status` с сервера (ADR-118 §4), а не по позиции:
 * in-flight сообщения может не быть в `pending_messages` (восстановлено после
 * рестарта) или оно может стоять не первым (перестановка очереди). Позиционный
 * срез терял реальную строку — при единственном сообщении панель исчезала.
 *
 * Возвращает промис: терминал хода ждёт его, чтобы снять из ленты вклинивания
 * уже **после** обновления состава очереди (см. `finishTurnAndRefreshQueue`), а
 * антишторм сверки (`requestQueueReconcile`) — чтобы отличить успех от неудачи:
 * `true` — состав обновлён, `false` — запрос не удался (`pending_messages` в DTO
 * нет — тоже неудача: уточнять состав нечем).
 */
/** Запросы за текстами строк очереди в полёте (single-flight по сессии). */
const queueReconcileInflight = new Map<string, Promise<boolean>>()

/**
 * Забыть single-flight сверки по сессии (сессия удалена).
 *
 * Нужен фасаду: карта — модульная, и прямой `Map.delete` из чужого модуля
 * означал бы, что шов оси течёт наружу. Снимается **одна** сессия: запрос в
 * полёте доработает и сам себя уберёт (см. `finally`), но нового владельца у
 * этой записи уже не будет.
 */
export function forgetQueueReconcile(sid: string): void {
  queueReconcileInflight.delete(sid)
}

export function reconcileQueueFromApi(sid: string): Promise<boolean> {
  // Single-flight: пока запрос за текстами идёт, повторный кадр `queue.state`
  // (догон после реконнекта, дубль события) второй не запускает — шторма нет.
  const inflight = queueReconcileInflight.get(sid)
  if (inflight) return inflight
  const request = synthApi.getSession(sid)
    .then((session) => {
      const data = session as unknown as Record<string, unknown>
      const pending = data.pending_messages as Array<Record<string, unknown>> | undefined
      if (!pending) return false
      const chat = useChatStore.getState()
      if (pending.length === 0) {
        chat.clearQueueState(sid)
        return true
      }
      // Адреса строк, известные до сверки, переживают её: `queue.state` мог
      // прийти раньше ответа API — и статус (`items[].status`), и поток
      // (`items[].streamId`); элемент «в работе» в панель не возвращается.
      const { rows, starting } = splitQueueRows(pending, chat.startingBySession[sid])
      // Маркер «в работе» из снимка (`queue_status: 'starting'`) принимаем
      // только для живого хода: после терминала устаревший снимок не должен
      // его воскрешать, а чужой поток (`current_stream.stream_id` ≠ поток
      // локального хода) — не тот ход. Иначе сохраняем известный маркер.
      const localTurn = chat.turnBySession[sid]
      const currentStream = data.current_stream as Record<string, unknown> | null | undefined
      const snapshotStreamId = asNonEmptyString(currentStream?.stream_id)
      const sameStream = !snapshotStreamId
        || (!!localTurn?.streamId && localTurn.streamId === snapshotStreamId)
      const snapshotStartingId = starting?.queue_status === 'starting' && typeof starting.id === 'string'
        ? starting.id
        : null
      const currentMarker = chat.startingBySession[sid] ?? null
      const nextMarker = localTurn?.status === 'streaming' && sameStream && snapshotStartingId
        ? snapshotStartingId
        : currentMarker
      const knownById = new Map<string, QueuedMessage>()
      for (const row of chat.pendingBySession[sid] || []) {
        if (row.id) knownById.set(row.id, row)
      }
      chat.setQueueRows(sid, rows.map((pm) => {
        const id = typeof pm.id === 'string' ? pm.id : ''
        const known = id ? knownById.get(id) : undefined
        // Поток строки — из DTO (`metadata.stream_id`): это второй адрес, по
        // которому `stream.start` снимает строку (у служебных сообщений
        // `Message.id` и `stream_id` разные). DTO без метаданных (старое ядро)
        // поток не уточняет — известное значение остаётся: у одного `Message.id`
        // поток не меняется, «фантома» из чужого значения не будет.
        const metadata = pm.metadata as Record<string, unknown> | null | undefined
        const streamId = asNonEmptyString(metadata?.stream_id) || known?.streamId
        const status = known?.status
        return {
          ...(id ? { id } : {}),
          ...(streamId ? { streamId } : {}),
          content: typeof pm.content === 'string' ? pm.content : '',
          agentRole: (pm.agent_role as string | undefined) ?? null,
          ...(status ? { status } : {}),
        }
      }), nextMarker)
      if (rows.length > 0) chat.updateQueueCount(sid, rows.length)
      // Снимок, где остался только элемент «в работе»: строки/счётчики снимаем,
      // но маркер сохраняем (`clearQueueRows`, не `clearQueueState`) — он нужен
      // фильтру `splitQueueRows` и реордеру.
      else chat.clearQueueRows(sid)
      return true
    })
    .catch(() => false)
    .finally(() => {
      if (queueReconcileInflight.get(sid) === request) queueReconcileInflight.delete(sid)
    })
  queueReconcileInflight.set(sid, request)
  return request
}

/**
 * ADR-118 §4: снять строку очереди **по адресу** — `id` элемента (`Message.id`)
 * либо идентификатору её потока (`metadata.stream_id`).
 *
 * Адресов два, потому что событие `stream.start` называет **поток**, а строка
 * панели адресуется `Message.id` (`pending_messages[].id`). Совпадают они лишь у
 * реплики, принятой по HTTP (клиент присылает `streamId: messageId`, ADR-118
 * §3), то есть совпадение случайно: у служебных сообщений
 * (`background_run_result` — отчёт фонового саб-агента, `requeue` steer-остатка)
 * `stream_id` выдаёт `enqueueUserMessage`/`requeueMessages` через
 * `generateStreamId()`, и раньше строка висела «В очереди» весь ход, пока её не
 * снимала сверка состава (переход `queued → starting` счётчики не меняет).
 * Поэтому строке панели известен её поток (`QueuedMessage.streamId`), а снятие
 * идёт по любому из двух адресов: сначала точный `id`, затем `streamId`.
 *
 * Строки, взятой в работу, может не быть в `pending_messages` вовсе: сообщение
 * восстановлено после рестарта (`QueueProcessor._resumeMessage`) и в очередь уже
 * не входит — тогда снимать нечего (no-op, счётчик не трогаем). Обратный случай:
 * поток строки неизвестен (старое ядро не присылает `items[].streamId`, а DTO
 * без метаданных) — поведение прежнее, снятие по `id`.
 *
 * Позиционное снятие (`removeFirstPending`) удаляло чужую реплику: элемент
 * «в работе» может отсутствовать в списке (восстановлен после рестарта) или
 * стоять не первым (перестановка очереди, DnD), а стрим суммаризации к очереди
 * пользователя не относится вовсе.
 *
 * Нет такой строки — no-op: `queue.state`, пришедший следом, уточнит счётчики.
 */
export function dropQueueRowById(sid: string, messageId: string, streamId: string): void {
  if (!messageId && !streamId) return
  const chat = useChatStore.getState()
  const rows = chat.pendingBySession[sid]
  if (!rows || rows.length === 0) return
  // Оба адреса принадлежат **одному** элементу очереди, поэтому снимаем ровно
  // найденную строку (`id` точнее — он не зависит от уточнения потока).
  const target = (messageId ? rows.find((row) => row.id === messageId) : undefined)
    ?? (streamId ? rows.find((row) => row.streamId === streamId) : undefined)
  if (!target) return
  const remaining = rows.filter((row) => row !== target)
  // Строка снята — элемент взят в работу: маркер нужен фильтру `splitQueueRows`
  // (устаревший снимок не воскресит строку) и реордеру (полный порядок).
  // Строки нет — маркер не трогаем: `stream.start` приходит и для
  // восстановленного после рестарта сообщения, которого в `pendingMessages`
  // нет; его id в маркере сломал бы реордер (409 QUEUE_CHANGED).
  chat.setQueueRows(sid, remaining, target.id || chat.startingBySession[sid] || null)
  // Счётчик — по числу оставшихся строк: арифметика «минус один» на пустом
  // месте даёт «−1 в очереди» при чужом/повторном событии. Снятие последней
  // строки чистит строки/счётчики, но маркер «в работе» сохраняет.
  if (remaining.length === 0) chat.clearQueueRows(sid)
  else if (useChatStore.getState().queueBySession[sid]) chat.updateQueueCount(sid, remaining.length)
}

/**
 * ADR-118 §4: снимок сообщения (`message.enqueued` / поле `message` ответа `202`)
 * → запись ленты.
 *
 * `ord` не выдан (сообщение ещё не материализовано в истории) — состояние
 * «вклинивается в ход» показывает поле `steerPending` (в разметку оно не
 * попадает: реплика рисуется обычным пузырём). Поля — те же, что у DTO
 * сообщения (id/role/author/content/parts/metadata/время).
 *
 * `steerPending` — только для вклинивания (`delivery: 'steer'`): обычная
 * реплика, вставленная по снимку из ответа `202`, вклиниванием не является.
 */
export function messageFromSnapshot(
  messageId: string,
  snapshot: Record<string, unknown>,
  index: number,
  opts?: { steerPending?: boolean },
): MessageData {
  const content = typeof snapshot.content === 'string' ? snapshot.content : ''
  const parts = Array.isArray(snapshot.parts) ? (snapshot.parts as Part[]) : undefined
  const role = typeof snapshot.role === 'string' ? snapshot.role : 'user'
  const author = typeof snapshot.author === 'string' ? snapshot.author : null
  const metadata = (
    snapshot.metadata && typeof snapshot.metadata === 'object'
      ? snapshot.metadata
      : null
  ) as Record<string, unknown> | null
  // DTO сообщения отдаёт время в `timestamp`, снимок события — в `created_at`.
  const createdAt = typeof snapshot.created_at === 'string'
    ? snapshot.created_at
    : typeof snapshot.timestamp === 'string'
      ? snapshot.timestamp
      : new Date().toISOString()
  return {
    index,
    id: messageId,
    role,
    content,
    ...(parts ? { parts } : {}),
    author,
    metadata,
    ord: null,
    turn_id: null,
    status: null,
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: createdAt,
    // Снимок приходит с сервера (`serializeEnqueuedMessage`) — время серверное,
    // сравнивать его с клиентским нельзя.
    time_origin: 'server',
    ...(opts?.steerPending ? { steerPending: true } : {}),
  }
}

/**
 * ADR-118 §4: id неразрешённых вклиниваний сессии (`delivery: 'steer'`,
 * ещё не материализованные в истории).
 */
function steerPendingIds(sessionId: string): string[] {
  const messages = useChatStore.getState().messagesBySession[sessionId] || []
  const ids: string[] = []
  for (const message of messages) {
    if (message.steerPending !== true) continue
    if (message.id) ids.push(message.id)
  }
  return ids
}

/**
 * ADR-118 §4: снять из ленты неразрешённые вклинивания сессии.
 *
 * Снимаются только записи с маркером `steerPending` — доставленное сообщение
 * (`message.delivered`) маркер уже сняло, его не трогаем. `ids` — сузить до
 * конкретных сообщений (терминал хода снимает только те, что висели на момент
 * терминала).
 *
 * Вклинивание снимается **только по явным сигналам**: доставка
 * (`message.delivered`), сброс (`steer.dropped`) или терминал хода. Сам факт
 * наличия id в `pending_messages` — не сигнал: ядро публикует
 * `message.enqueued` до того, как снимет сообщение из очереди, поэтому такая
 * эвристика снимала бы вклинивание сразу после его показа.
 */
export function removeSteerPendingMessages(sessionId: string, ids?: string[]): void {
  const wanted = ids && ids.length > 0 ? new Set(ids) : null
  const chat = useChatStore.getState()
  for (const message of chat.messagesBySession[sessionId] || []) {
    if (message.steerPending !== true) continue
    if (!message.id) continue
    if (wanted && !wanted.has(message.id)) continue
    chat.removeMessageById(sessionId, message.id)
  }
}

/**
 * ADR-118 §4: терминал хода — снять неразрешённые вклинивания из ленты **и**
 * перечитать состав очереди.
 *
 * Порядок — **сначала сверка, потом снятие**: пока ответ API не пришёл,
 * вклинивание остаётся в ленте (пользователь его видит) — сообщение не
 * пропадает из UI совсем. Снятие — по завершении сверки: к этому моменту панель
 * очереди уже показывает состав, вернувшийся в очередь (после «Стопа» —
 * без автозапуска, возобновляет пользователь).
 */
export function finishTurnAndRefreshQueue(sid: string): void {
  const ids = steerPendingIds(sid)
  const refreshed = reconcileQueueFromApi(sid)
  if (ids.length === 0) return
  void refreshed.then(() => removeSteerPendingMessages(sid, ids))
}

/**
 * id сообщений, снятых событием `steer.dropped` (если событие их несёт).
 *
 * Контракт события ids не содержит (`reason`/`dropped_count`/`stream_id`), но
 * ядро может их добавить — тогда снимаем точечно, а не все вклинивания сессии.
 */
export function extractDroppedMessageIds(payload: Record<string, unknown>): string[] {
  const ids: string[] = []
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value) ids.push(value)
  }
  push(payload.message_id)
  push(payload.messageId)
  for (const key of ['message_ids', 'messageIds']) {
    const raw = payload[key]
    if (!Array.isArray(raw)) continue
    for (const item of raw) push(item)
  }
  return ids
}

/**
 * ADR-118 §4: точечная догрузка сообщения по `message.delivered`.
 *
 * Событие несёт только `messageId`/`ord`/роль/автора — **без содержания**.
 * Если сообщения ещё нет в сторе, тянем **одно** сообщение
 * (`GET /sessions/:id/messages/:messageId`), а не всю историю: `message.delivered`
 * приходит на каждое материализованное сообщение, и полный `GET /messages` на
 * каждое событие — лишний трафик. Ошибка/404 → прежний фоллбек на полную
 * историю (`mergeHistory`; дедуп по `id`/`ord` там же). Окно коалесинга здесь
 * **не** применяется: для старого ядра это единственный способ получить
 * содержание сообщения — пропущенный запрос оставил бы пустой пузырь.
 */
export async function loadDeliveredMessage(
  sid: string,
  messageId: string,
  patch: Partial<MessageData>,
): Promise<void> {
  try {
    const resp = await synthApi.getSessionMessage(sid, messageId)
    const dto = extractMessageDto(resp)
    if (!dto) {
      // Ответ без сообщения (старое ядро/иная обёртка) — сверяемся с историей.
      void mergeHistory(sid)
      return
    }
    useChatStore.getState().upsertMessage(sid, withServerTime({ ...dto, ...patch }))
  } catch {
    void mergeHistory(sid)
  }
}

/**
 * Сообщение из ответа точечной загрузки: `{message}` (контракт) либо само
 * сообщение (плоский ответ старого ядра).
 */
function extractMessageDto(resp: unknown): MessageData | undefined {
  if (typeof resp !== 'object' || resp === null) return undefined
  const nested = (resp as { message?: unknown }).message
  const raw = nested && typeof nested === 'object' ? nested : resp
  const dto = raw as Partial<MessageData>
  return typeof dto.id === 'string' && typeof dto.role === 'string'
    ? (dto as MessageData)
    : undefined
}

/**
 * ADR-104: показать предупреждение о снятых инъекциях (`steer.dropped`).
 *
 * Причина в тексте: лимит на ход, остановка хода («Стоп») или закончившийся ход
 * — иначе сообщение, не попавшее в ход, «исчезало» без объяснения. Повторные
 * события подряд (одинаковая причина/количество/стрим в пределах окна)
 * не дают второго тоста — иначе серия снятий спамила бы уведомлениями.
 */
const STEER_DROPPED_DEDUP_MS = 3000
let lastSteerDropped: { key: string; at: number } | null = null

export function notifySteerDropped(sid: string, payload: Record<string, unknown>): void {
  const rawReason = payload.reason
  const reason: 'limit' | 'aborted' | 'turn_ended' =
    rawReason === 'aborted' || rawReason === 'turn_ended' ? rawReason : 'limit'
  const rawCount = Number(payload.dropped_count)
  const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1
  const streamId = typeof payload.stream_id === 'string' ? payload.stream_id : ''

  const key = `${sid}|${reason}|${count}|${streamId}`
  const now = Date.now()
  if (lastSteerDropped && lastSteerDropped.key === key && now - lastSteerDropped.at < STEER_DROPPED_DEDUP_MS) {
    return
  }
  lastSteerDropped = { key, at: now }

  notifyMessage({
    text: i18nText(`notify.steer.dropped.${reason}`, { count }),
    type: 'warning',
    category: 'system',
    sessionId: sid,
  })
}
