import { create } from 'zustand'
import { type ReasoningBlock } from '@itphx/synth-shared/utils'
import type { MessageStatus, Part, PartMetadata, PartType } from '@itphx/synth-shared/types'
import type { StickyNoteData } from '@/lib/api/synthApi'
import type { ContextUsage } from '@/lib/api/sessions'
import { costCurrencyKey } from '@/lib/currency'

/**
 * ADR-118 §5: статус сообщения-хода (`streaming` → терминальный) — контракт
 * из shared. Реэкспорт: UI-слои импортируют тип из стора (единая точка).
 */
export type { MessageStatus }

export type DebugData = Record<string, unknown>

/**
 * Блок рассуждений в ленте. Тип и хелпер накопления живут в shared: провайдер
 * шлёт reasoning кумулятивно, и ядро (финальные `reasoning_blocks`) и UI должны
 * склеивать его одинаково. Алиас сохранён ради существующих импортов.
 */
export type ReasoningBlockData = ReasoningBlock

export interface IntermediateTextBlockData {
  text: string
  iteration: number
}

/**
 * ADR-070 §2.6: статус **ответа** ассистента (`metadata.status`), определяет
 * префикс статистики. Не путать со статусом сообщения-хода
 * (`MessageStatus` из `@itphx/synth-shared/types` — ADR-118 §5).
 */
export type ResponseStatus = 'completed' | 'cancelled' | 'stopped' | 'error' | 'limit' | 'interrupted'

/**
 * Происхождение времени сообщения (`time_origin`, см. `MessageData`).
 *
 * `server` — время пришло из снимка истории/ответа API (`timestamp` в DTO);
 * `client` — `new Date()` на клиенте (живой сегмент хода, оптимистичная
 * реплика). Часы клиента и инстанса расходятся, поэтому сравнивать время
 * можно только внутри одного происхождения.
 */
export type MessageTimeOrigin = 'server' | 'client'

export interface MessageData {
  /** Позиционный индекс в истории (серверный, ADR-118: не идентичность). */
  index: number
  /** ADR-118 §7: устойчивый идентификатор сообщения — адресация мутаций. */
  id?: string
  seq?: number
  /**
   * ADR-118 §2: монотонный порядок записи в истории сессии. Не перенумеровывается
   * при вставке в середину; `null` — сообщение ещё не материализовано в истории.
   */
  ord?: number | null
  /** ADR-118 §1: идентификатор хода (`Turn`), которому принадлежит сообщение. */
  turn_id?: string | null
  /** ADR-118 §1: индекс шага внутри хода (0-based). */
  step_index?: number | null
  /** ADR-118 §5: статус сообщения-хода (`streaming` → терминальный). */
  status?: MessageStatus | null
  /**
   * Сообщение **вклинивается в текущий ход** (`delivery: 'steer'` в
   * `message.enqueued`), но ещё не материализовано в истории (`ord` не выдан) —
   * ADR-118 §4.
   *
   * Поле нужно для сортировки (такая запись идёт в **самый хвост** ленты —
   * после записанных сообщений и после живого сегмента хода) и для уборки:
   * сообщение, вернувшееся в обычную очередь или оставшееся неразрешённым
   * после закрытия хода, из ленты убирается.
   * В разметку это поле не попадает — реплика рисуется обычным пузырём.
   *
   * Не путать с `delivery` из `message.accepted` — там режим приёма
   * (`queue`/`steer`/`interrupt`), здесь — состояние «ждёт применения».
   */
  steerPending?: boolean
  /**
   * ADR-118 §4: состояние элемента **очереди** (`pending_messages`), приходит с
   * сервера: `starting` — взят в работу текущим ходом, `queued` — ждёт
   * следующего хода. У сообщений истории поля нет.
   *
   * Панель очереди показывает строки по этому полю, а не по позиции в массиве:
   * in-flight сообщения может не быть в `pending_messages` (восстановлено после
   * рестарта), а перестановка очереди ставит его куда угодно.
   */
  queue_status?: 'starting' | 'queued'
  origin?: string
  source_msg_id?: string | null
  /** ADR-115: части сообщения; медиа — `image`/`audio`/`video`/`file` с `MediaPartData`. */
  parts?: Part[] | null
  role: string
  content: string
  tool_calls?: Array<{
    /**
     * Имя тула. У **сырого** вызова провайдера
     * (`{type:'function', function:{name, arguments}}`) его нет — такая запись
     * карточкой не рисуется (карточка вызова приходит в финальном сообщении
     * хода, с результатом).
     */
    name?: string
    args?: Record<string, unknown>
    id?: string
    /** Сырой вызов провайдера (`{type:'function', function:{…}}`). */
    type?: string
    index?: number
    function?: { name?: string; arguments?: string }
    result?: { content: string; isError?: boolean; metadata?: Record<string, unknown> }
    started_at?: string
    completed_at?: string
    iteration?: number
  }> | null
  tool_call_id?: string | null
  disabled: boolean
  pinned: boolean
  hidden: boolean
  debug_data?: Record<string, unknown> | null
  model?: string | null
  provider?: string | null
  provider_type?: string | null
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number; cache_read_tokens?: number; cache_write_tokens?: number; reasoning_tokens?: number } | null
  reasoning?: string | null
  reasoning_blocks?: ReasoningBlockData[] | null
  intermediate_text_blocks?: IntermediateTextBlockData[] | null
  source?: string | null
  author?: string | null
  agent_role?: string | null
  summary_of?: number[] | null
  metadata?: Record<string, unknown> | null
  /**
   * Время сообщения (ISO) — клиентское представление.
   *
   * У записи из снимка истории заполняется из **серверного** `timestamp`
   * (`withServerTime`): REST-сериализатор отдаёт время только в `timestamp`,
   * поля `created_at` в DTO нет — без нормализации оно оставалось `undefined`,
   * и сортировка ленты падала в тай-брейк по `id`.
   */
  created_at: string
  /** Серверное время сообщения (`serialize.ts`: `timestamp`) — как его отдал REST. */
  timestamp?: string
  /**
   * Откуда взято `created_at` — `server` (снимок истории/событие сервера) или
   * `client` (`new Date()` на клиенте).
   *
   * Зачем: сравнивать время можно **только внутри одного происхождения** —
   * часы клиента и инстанса расходятся, и по смешанным часам «кто позже» не
   * решается. Серверное время перекрывает клиентское при сведении с историей,
   * клиентское серверное не затирает.
   */
  time_origin?: MessageTimeOrigin
  qa_pass?: boolean
  qa_reason?: string
}

/**
 * ADR-118 §4: часть сообщения в **живом** состоянии.
 *
 * Ключ — `{messageId, partId}` (upsert, а не append — ADR-118
 * «Идемпотентность доставки»). Идентификаторы частей детерминированные
 * (ADR-118 §1): текст — `msg:text:<ordinal>`, вызов инструмента — `callId`.
 */
export interface LivePart {
  id: string
  type: PartType
  /** Накопленный текст части (text/reasoning). */
  text: string
  /** Накопленный «сырой» поток (например, JSON-аргументы вызова). */
  raw?: string
  /** Структурные данные части (`tool_use`: `{name,args,status,result}`}). */
  data?: unknown
  /** Служебные метаданные части (Anthropic thinking: подпись/redacted). */
  metadata?: PartMetadata
}

/**
 * ADR-118 §1: активный ход (`Turn`) сессии — границы группировки в ленте.
 *
 * `messageId` — сообщение текущего шага (единственный «живой» источник
 * контента: ADR-118 §5 — сообщение живёт от первой дельты до терминального
 * статуса). Агент/модель/провайдер — из `stream.start` (шаг их не несёт).
 */
export interface ActiveTurn {
  turnId: string
  streamId?: string
  messageId?: string
  stepIndex?: number
  status?: 'streaming' | 'completed' | 'cancelled' | 'error' | 'stopped'
  agentRole?: string | null
  model?: string
  provider?: string
  /**
   * Контент хода начался (ADR-118 §5): пришла первая часть ответа.
   *
   * Пока флаг не выставлен, индикатор «идёт» живёт **у реплики пользователя**
   * (плашка «обработка»/«повтор»); после первой части — в живом сегменте
   * ответа. Флаг не сбрасывается между шагами хода: контент хода уже был.
   */
  contentStarted?: boolean
  /**
   * Момент старта хода (`Date.now()`, мс) — ставится в `startTurn`.
   *
   * Нужен, чтобы отличить **свежий** ход от **зависшего**: серверный `activity`
   * может опережать локальное состояние (гонка публикации), поэтому закрытие по
   * `activity.idle`/чужому терминалу игнорируется в первые секунды после старта
   * (`TURN_START_GRACE_MS` в `transportStore`). Поле аддитивное: старая запись
   * без него считается «давно идущей» — такую закрывать можно.
   */
  startedAt?: number
  /**
   * Идёт вызов инструментов шага (`step.tools.started` → `step.tools.finished`).
   *
   * Между `step.finished` шага и результатом инструмента живого сегмента в
   * ленте нет — без флага строка активности хода писала бы «Выполняется…»
   * вместо «Выполняется инструмент…». Сбрасывается на финише инструментов и
   * на любом терминальном событии хода.
   */
  toolsRunning?: boolean
}

export interface LiveToolCall {
  callId: string
  name: string
  args: Record<string, unknown>
  /**
   * `queued` — вызов ещё не стартовал (ядро публикует `tool_call.started` в
   * момент фактического старта; после reload у нестартовавшего вызова нет
   * `startedAt`), `running` — исполняется, `done` — исход известен.
   */
  status: 'queued' | 'running' | 'done'
  result?: { content: string; isError?: boolean; metadata?: Record<string, unknown> }
  startedAt: string
  completedAt?: string
  iteration: number
  parentCallId?: string
  /** Размышления саб-агента, стримящиеся внутри блока `task` (во время выполнения). */
  subagentReasoningBlocks?: ReasoningBlockData[]
  /** Промежуточный текст саб-агента, стримящийся внутри блока `task`. */
  subagentIntermediateTextBlocks?: IntermediateTextBlockData[]
}

/** ADR-070 §2.6: usage в snake_case (как в MessageData). */
export interface UsageData {
  input_tokens: number
  output_tokens: number
  total_tokens: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  reasoning_tokens?: number
}

/** ADR-070 §2.6: разбивка стоимости live-события (camelCase из ядра). */
export interface CostBreakdown {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

/** ADR-070 §2.6: live-вклад одного вызова саб-агента (по parent_call_id) в родителе. */
export interface LiveSubagentCallUsage {
  usage: UsageData
  costUsd?: number
  /** C2a: валюта `costUsd` (из stream/subagent payload). */
  costCurrency?: string
  estimated: boolean
  model?: string
  provider?: string
}

/** ADR-070 §2.6: live-вклад саб-агентов сессии (агрегат + разбивка по вызовам). */
export interface LiveSubagentSessionUsage {
  usage: UsageData
  /** Номинальная сумма вкладов (обратная совместимость); валюты не смешиваются — см. `costByCurrency`. */
  costUsd?: number
  /** C2a: валюта `costUsd` (из stream/subagent payload). */
  costCurrency?: string
  /** C2b: разбивка стоимости по валютам (код → сумма). */
  costByCurrency?: Record<string, number>
  estimated: boolean
  byCall: Record<string, LiveSubagentCallUsage>
}

/** Статус повторной попытки (событие stream.retry): «Повторная попытка N/MAX через X сек». */
export interface StreamRetry {
  attempt: number
  maxRetries: number
  /** Задержка backoff в миллисекундах */
  retryInMs: number
  /**
   * Момент следующей попытки (epoch ms) — аддитивное `retry_at` кадра
   * `stream.retry` (или `activity.retry.retryAt` при восстановлении из durable).
   *
   * Плашка считает остаток **от дедлайна**, а не от `retryInMs`: иначе при
   * перемонтировании (переключение вкладки) отсчёт начинался бы заново с
   * полной паузы. Нет поля — старое ядро, поведение прежнее (от `retryInMs`).
   */
  retryAt?: number
  error?: string
  /**
   * Тип ошибки из кадра `stream.retry` (`error_type`, аддитивное поле ядра) —
   * из него плашка автоповтора берёт **локализованную причину**
   * (`retryReasonKey`, `lib/streamErrors`). Может отсутствовать: после
   * перезагрузки состояние повтора восстанавливается из `activity.retry`
   * (durable-метаданные), где типа ошибки нет — тогда плашка показывает только
   * счётчик.
   */
  errorType?: string
}

/** Статус повторной попытки саб-агента (событие subagent.retry). */
export interface SubagentRetryState {
  /** call_id тула `task` в родительской сессии (parent_call_id); в дочерней сессии при resume отсутствует. */
  callId?: string
  attempt: number
  maxRetries: number
  /** Задержка backoff в миллисекундах */
  retryInMs: number
  /**
   * Момент следующей попытки (epoch ms) — аддитивное `retry_at` кадра
   * `subagent.retry`. Считается от дедлайна (см. `StreamRetry.retryAt`):
   * перемонтирование блока продолжает отсчёт, а не начинает с полной паузы.
   * Нет поля — старое ядро, поведение прежнее (от `retryInMs`).
   */
  retryAt?: number
}

/** Активное возобновление дочерней сессии (событие subagent.resume.started). */
export interface SubagentResumeState {
  childSessionId: string
  parentSessionId: string
  streamId: string
}

/**
 * Durable-исход последнего хода дочерней сессии (`status.last_turn` сводки
 * ребёнка из `child.sessionupdated`).
 *
 * Форма — та же, что у DTO сессии: `outcome` (`completed`/`error`/`limit`/
 * `stopped`/`cancelled`), необязательные `reason` (`StopReason`) и `at` (ISO).
 * Поле `outcome` — строка, а не union: сервер может прислать значение новее
 * клиента, и это не должно ломать карточку.
 */
export interface ChildLastTurn {
  outcome: string
  reason?: string
  at?: string
}

/** Финальная ошибка стрима (событие stream.error с can_retry: false) — плашка над полем ввода. */
export interface FinalStreamError {
  streamId: string
  error: string
  errorType: string
  /**
   * id упавшей user-реплики (`stream.error.message_id`, ADR-118 §4).
   *
   * «Повторить» должен адресоваться **этой** реплике, а не последней
   * user-реплике с устаревшим `metadata.last_error`: после ошибки UI историю
   * не перечитывает, и `last_error` у текущей реплики в сторе обычно ещё нет.
   * Поля аддитивные — старое ядро их не присылает (defensive-fallback в UI).
   */
  messageId?: string
  /** id хода, в котором произошла ошибка (`stream.error.turn_id`) — фоллбек-адресация. */
  turnId?: string
  /**
   * Ошибка относится к **текущему** ходу этого клиента (а не пришла догоном
   * журнала о давно завершившемся ходе).
   *
   * `true` — событие несёт `turn_id` живого хода клиента либо не несёт
   * `turn_id` вовсе (legacy-ядро; «вне ходовые» ошибки — отмена ретрая, сбой
   * суммаризации, `context.summarization_failed`). `false` — плашка поставлена
   * по **durable-согласию**: локального хода нет, но серверный исход последнего
   * хода — ошибка (`status.last_turn.outcome === 'error'`, ход упал на другом
   * устройстве или в прошлой вкладке).
   *
   * Почему не «время прихода события»: у догона журнала (ADR-118 §6) момент
   * прихода — всегда «сейчас», то есть позже серверной записи `last_turn.at`,
   * поэтому сравнение времён не отличало запоздавшую ошибку от свежей и
   * воскрешало плашку после успешного продолжения хода. Идентичность хода —
   * устойчивый признак: сравнение `turn_id` с локальным живым ходом и
   * `turn_id`-наличие догона решает без часов клиента.
   */
  live?: boolean
}

/**
 * Состояние пагинации истории сессии («Загрузить старые»).
 *
 * `expanded` — пользователь уже догружал старые страницы. Пока флаг не поднят,
 * курсор обновляется снимком истории (`applyHistoryPage`); после — снимок
 * последней страницы курсор **не трогает** (его `next_before` указывал бы на
 * уже загруженный диапазон).
 */
export interface HistoryPageState {
  hasMore: boolean
  nextBefore: number | null
  expanded?: boolean
}

export interface QueueState {
  pendingCount: number
  /** ADR-118 §4: сообщений-вмешательств (`steer`/`interrupt`), ждущих применения. */
  steerCount: number
  isStalled: boolean
  /**
   * Счётчики сервера (`queue.state`): обычная очередь + очередь вмешательств.
   *
   * `pendingCount` выше — счётчик **показанных строк** панели (без сообщения
   * текущего хода), а серверный счётчик включает и его. По `serverCounts` видно,
   * изменился ли состав очереди (и нужно ли перечитывать его у API).
   */
  serverCounts?: { pendingCount: number; steerCount: number }
}

/** Статус элемента очереди из `queue.state` (ADR-118 §4). */
export type QueueItemStatus = 'queued' | 'starting'

/**
 * Элемент `queue.state.items` (ADR-118 §4) в том виде, в каком его применяет стор.
 *
 * `id` — идентификатор **элемента очереди** (`Message.id`, как
 * `pending_messages[].id`), и он же — идентификатор строки панели очереди.
 *
 * `streamId` (`metadata.stream_id`) — **второй адрес** той же строки: по нему
 * её снимает `stream.start` (событие называет поток, а не элемент очереди), и
 * в сторе он нужен как уточнение адреса — событие `queue.state` может обогнать
 * ответ API, из которого поток строки берётся (`pending_messages[].metadata`).
 * Старое ядро поля не присылает вовсе (`streamId` нет, а в `id` лежит
 * `stream_id`) — тогда у строки остаётся тот адрес, что уже известен.
 */
export interface QueueStateItem {
  id: string
  /** Поток строки (`metadata.stream_id`) — второй адрес снятия, см. выше. */
  streamId?: string
  status?: QueueItemStatus
  /**
   * Синтетический элемент состава: живой стрим без сообщения в очереди.
   * Строки панели у него нет — при применении состава пропускается.
   */
  synthetic?: true
}

export interface QueuedMessage {
  /** Серверный id pending-сообщения (`pending_messages[].id`) — адресация по id. */
  id?: string
  /**
   * ADR-118 §4: поток этого сообщения (`metadata.stream_id`).
   *
   * Строку панели снимает `stream.start` — событие называет **поток**, поэтому
   * строке нужен свой `stream_id`: адресов два (`id` элемента и поток), и
   * `dropQueueRowById` пробует оба. Совпадение `id` и `streamId` — случайность
   * реплики, принятой по HTTP (клиент присылает `streamId: messageId`); у
   * служебных сообщений (`background_run_result` — отчёт фонового саб-агента,
   * `requeue` steer-остатка) `stream_id` выдаёт
   * `enqueueUserMessage`/`requeueMessages` через `generateStreamId()`, и без
   * этого поля строку не снять событием вовсе (оставалось ждать сверки состава,
   * а переход `queued → starting` счётчики не меняет).
   *
   * Заполняется из DTO (`pending_messages[].metadata.stream_id`) и уточняется
   * событием (`queue.state.items[].streamId`). Пусто — старое ядро/нет данных:
   * снятие идёт по `id`, как прежде.
   */
  streamId?: string
  content: string
  agentRole?: string | null
  /** ADR-115: число вложений сообщения (для строки очереди); нет данных — 0. */
  attachmentCount?: number
  /** Статус в очереди (`queue.state.items`): `queued` — ждёт, `starting` — уже запускается. */
  status?: QueueItemStatus
  /**
   * Оптимистичная строка: сообщение отправлено, серверное подтверждение
   * (`message.accepted`) ещё не пришло. Строка показывается сразу при отправке
   * и «подтверждается» тем же id.
   */
  sending?: boolean
}

/**
 * Ключи порядка сообщения (ADR-118 §2).
 *
 * - `ord` — монотонный порядок записи в истории (единственный «настоящий»
 *   ключ порядка): есть `ord` — место в ленте уже определено;
 * - `id` — устойчивая идентичность (ADR-118 §7), тай-брейк;
 * - `created_at` + `time_origin` — время материализации и его происхождение:
 *   фолбэк, когда `ord` есть только у одной стороны;
 * - `index` — позиция в серверном массиве: **не** ключ порядка (смешивать с
 *   `ord` нельзя — это разные шкалы);
 * - `steerPending` — маркер вклинивания (ADR-118 §4).
 *
 * `status` в ключах порядка **нет намеренно**: переход `streaming → completed`
 * не меняет места сообщения в ленте. Пока он участвовал (любое `streaming`
 * уезжало в конец), место зависело от **отсутствия полей**: шаги ответа
 * получают `ord` только мержем истории и весь ход живут клиентским временем,
 * поэтому реплика человека с серверным `ord` сравнивалась с ними по `id` и
 * уезжала под шаги ответа. Место решает `ord` (он доминирует над статусом), а
 * для незаписанных записей — происхождение времени.
 */
export type MessageOrderKey = Pick<
  MessageData,
  'ord' | 'id' | 'index' | 'steerPending' | 'time_origin'
> & {
  created_at?: string
}

/**
 * Позиционный индекс для тай-брейка: `index` может отсутствовать (legacy
 * сообщения без индекса) — тогда `NaN` в компараторе сортировки ломает
 * порядок, поэтому отсутствующий индекс считаем нулём.
 */
function tieBreakIndex(m: MessageOrderKey): number {
  return typeof m.index === 'number' && Number.isFinite(m.index) ? m.index : 0
}

/** Тай-брейк по `id` (ADR-118 §7) — при полном равенстве ключей порядок по `index`. */
function tieBreakById(a: MessageOrderKey, b: MessageOrderKey): number {
  const aid = a.id ?? ''
  const bid = b.id ?? ''
  if (aid !== bid) return aid < bid ? -1 : 1
  return tieBreakIndex(a) - tieBreakIndex(b)
}

/**
 * Класс времени сообщения — по нему решается, можно ли сравнивать метки.
 *
 * - `none` — времени нет (живая запись до первого снимка истории);
 * - `client` — клиентское время (`new Date()`: живой сегмент хода,
 *   оптимистичная реплика);
 * - `server` — серверное (снимок истории, событие сервера).
 *
 * Отсутствие отметки `time_origin` считается **серверным** временем: все точки
 * приёма проставляют происхождение явно (`withServerTime` — для REST-снимка,
 * `'client'` — для локальных созданий), а исторически `created_at` записи из
 * ленты и означал «время материализации на сервере» — без этого фолбэка
 * legacy-запись нельзя было бы сравнить ни с чем.
 *
 * Смешивать классы нельзя: часы клиента и инстанса расходятся.
 */
function messageTimeClass(m: MessageOrderKey): 'server' | 'client' | 'none' {
  const at = m.created_at
  if (!at) return 'none'
  return m.time_origin === 'client' ? 'client' : 'server'
}

/** Сравнение двух ISO-меток (лексикографически: формат фиксированный). */
function compareIso(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * Сравнить по времени материализации — только внутри одного происхождения.
 *
 * `null` — сравнивать нельзя: у одной из сторон времени нет либо классы разные
 * (клиентские часы против серверных).
 */
function compareByTime(a: MessageOrderKey, b: MessageOrderKey): number | null {
  const aClass = messageTimeClass(a)
  const bClass = messageTimeClass(b)
  if (aClass === 'none' || bClass === 'none' || aClass !== bClass) return null
  return compareIso(a.created_at!, b.created_at!)
}

/**
 * Вклинивающееся сообщение (ADR-118 §4, `message.enqueued` с
 * `delivery: 'steer'`): принято в ход, но в истории ещё не записано — `ord` не
 * выдан.
 *
 * Такое сообщение идёт в **самый конец** ленты: после всех записанных и после
 * живого сегмента хода. Обоснование — вклинивание это **самая свежая
 * пользовательская реплика**: она не может стоять выше ответа, который уже
 * печатается (иначе реплика «всплывает» над ещё не завершённым блоком хода).
 * После `message.delivered` (`ord` выдан) сообщение встаёт на своё
 * хронологическое место в истории.
 */
function isSteerPendingOrderKey(m: MessageOrderKey, ord: number | null): boolean {
  return ord === null && m.steerPending === true
}

/**
 * Сортировка сообщений по `ord` (ADR-118 §2) — монотонный порядок записи.
 *
 * Порядок проверок:
 *
 * 1. вклинивающееся сообщение (`message.enqueued`: `ord` не выдан, маркер
 *    `steerPending`) — **последнее**: это самая свежая реплика пользователя,
 *    она не может стоять выше уже печатающегося ответа; между собой — по
 *    `created_at`, при равенстве — по `id`;
 * 2. `ord` у обоих — по нему; при равном `ord` — tie-break по `id`
 *    (ADR-118 «Порядок и идемпотентность»);
 * 3. `ord` есть только у одной стороны — сначала время материализации: оно
 *    сравнимо при **одинаковом** происхождении (клиентское время шага и
 *    клиентское время оптимистичной вставки вклинивания — одни и те же часы),
 *    смешанные классы (`compareByTime` → `null`) не сравниваются; если сравнить
 *    нельзя — **незаписанная сторона новее**: её место в истории ещё не
 *    определено. Позиционный `index` здесь не участвует: это позиция в
 *    серверном массиве, а не порядок записи; смешивание шкал уводило сообщение
 *    (например, уведомление о завершении фонового прогона) под ответ агента;
 * 4. `ord` нет ни у одной — по времени, но только при одинаковом происхождении;
 *    при разном клиентская запись идёт после серверной; при
 *    равенстве/отсутствии времени — `id`, затем `index`;
 * 5. `status` в решении о порядке не участвует нигде (см. `MessageOrderKey`):
 *    застрявшие черновики отсекаются тем, что у них есть `ord` — `ord`
 *    доминирует над статусом.
 */
export function compareMessagesByOrd(a: MessageOrderKey, b: MessageOrderKey): number {
  const ao = a.ord ?? null
  const bo = b.ord ?? null

  // ADR-118 §4: вклинивающееся сообщение (`message.enqueued`) — **самое
  // последнее** в ленте: это свежайшая реплика пользователя, она не может
  // стоять выше ответа, который уже печатается.
  const aSteer = isSteerPendingOrderKey(a, ao)
  const bSteer = isSteerPendingOrderKey(b, bo)
  if (aSteer !== bSteer) return aSteer ? 1 : -1
  if (aSteer && bSteer) {
    const steerCmp = compareByTime(a, b)
    if (steerCmp !== null && steerCmp !== 0) return steerCmp
    return tieBreakById(a, b)
  }

  // Оба записаны в историю — место решает `ord`, при равенстве — `id`.
  if (ao !== null && bo !== null) {
    if (ao !== bo) return ao - bo
    return tieBreakById(a, b)
  }

  // `ord` только у одной стороны.
  if (ao !== null || bo !== null) {
    const aSaved = ao !== null
    const saved = aSaved ? a : b
    const pending = aSaved ? b : a
    /**
     * Сначала — время материализации: оно сравнимо, когда у обеих сторон одно
     * происхождение. Ограничение «только когда время серверное» снято: часы у
     * клиентских записей **одни и те же**, и оптимистичная вставка
     * вклинивания (клиентское время) сравнима с клиентским временем шага хода
     * — шаг, созданный раньше вклинивания, обязан остаться выше него.
     * Записанная сторона — источник истины по `ord`, но её серверное время с
     * клиентским не сравнивается (`compareByTime` → `null`): тогда, как и
     * раньше, незаписанная сторона считается новее — её место в истории ещё не
     * определено.
     */
    let cmp = compareByTime(saved, pending)
    if (cmp === null) cmp = -1
    else if (cmp === 0) cmp = tieBreakById(saved, pending)
    // `cmp` — позиция **записанной** стороны относительно незаписанной;
    // при обратном порядке аргументов знак меняется.
    return aSaved ? cmp : -cmp
  }

  // `ord` нет ни у одной — по времени, если происхождение одно.
  const aClass = messageTimeClass(a)
  const bClass = messageTimeClass(b)
  if (aClass !== 'none' && bClass !== 'none' && aClass !== bClass) {
    // Разное происхождение: часы несравнимы, но клиентская запись создана
    // локально и сервером ещё не подтверждена — она новее.
    return aClass === 'client' ? 1 : -1
  }
  const timeCmp = compareByTime(a, b)
  if (timeCmp !== null && timeCmp !== 0) return timeCmp
  return tieBreakById(a, b)
}

/** Сортировка сообщений сессии по `ord` (ADR-118 §2). */
export function sortMessagesByOrd(messages: MessageData[]): MessageData[] {
  return [...messages].sort(compareMessagesByOrd)
}

/**
 * Сообщение из REST-снимка (`GET /sessions/:id/messages`, `…/messages/:id`).
 *
 * DTO отдаёт время в `timestamp`, а поля `created_at` в нём нет — без
 * нормализации `created_at` оставалось `undefined`, и сортировка ленты падала в
 * тай-брейк по `id` (реплика человека уезжала под шаги ответа). Происхождение —
 * `server`: сравнивать это время можно только с серверным.
 *
 * Уже известное клиентское происхождение не переписывается: через мерж проходит
 * и то, что клиент знает как живой сегмент (клиентское время); апгрейд до
 * серверного времени — только при сведении с серверной записью
 * (`mergeKnownMessage`), где серверная сторона — источник истины.
 */
export function withServerTime(m: MessageData): MessageData {
  if (m.time_origin === 'client') return m
  const at = m.timestamp || m.created_at
  if (m.time_origin === 'server' && (!at || at === m.created_at)) return m
  return {
    ...m,
    ...(at ? { created_at: at } : {}),
    time_origin: 'server',
  }
}

interface ChatStore {
  /**
   * ADR-118 §5: **единственный** источник сообщений сессии. Живое сообщение
   * (статус `streaming`) живёт здесь же — от первой дельты до терминального
   * статуса; отдельного параллельного массива «стримов» нет.
   */
  messagesBySession: Record<string, MessageData[]>
  /**
   * ADR-118 §4: части сообщений в живом состоянии —
   * `sessionId → messageId → partId → часть` (upsert по `{messageId, partId}`).
   */
  partsBySession: Record<string, Record<string, Record<string, LivePart>>>
  /** ADR-118 §1: активный ход сессии (границы группировки в ленте). */
  turnBySession: Record<string, ActiveTurn | null>
  streamFinishTickBySession: Record<string, number>
  /**
   * Ревизия **доставки** сообщений сессии: `sessionId → счётчик`.
   *
   * Инкрементируется на `message.delivered` (сообщение материализовано в
   * истории) и служит сигналом «байты вложения теперь доступны»: до записи в
   * историю сервер отвечал на раздачу части `404` (сообщение лежало в очереди),
   * и превью в ленте оставалось битым до перезагрузки. Компоненты, у которых
   * запрос байтов уже провалился, по смене ревизии перезапрашивают; успешные
   * превью ревизию игнорируют (иначе — лишний трафик и мигание).
   */
  deliveryRevisionBySession: Record<string, number>
  queueBySession: Record<string, QueueState>
  pendingBySession: Record<string, QueuedMessage[]>
  /**
   * ADR-118 §4: id элемента очереди, взятого в работу текущим ходом
   * (`queue_status: 'starting'`), либо `null`.
   *
   * Нужен DnD-перестановке: сервер сверяет присланный список с **полным**
   * `pendingMessages`, поэтому элемент «в работе» идёт первым, а переставляются
   * только ожидающие строки.
   */
  startingBySession: Record<string, string | null>
  retryBySession: Record<string, StreamRetry | null>
  subagentRetryBySession: Record<string, SubagentRetryState | null>
  subagentResumingBySession: Record<string, SubagentResumeState | null>
  /**
   * Durable-исход последнего хода **дочерней** сессии саб-агента:
   * `childSessionId → lastTurn`.
   *
   * Ключ — id **ребёнка**, а не родителя: карточка `task` в ленте родителя
   * обязана сверять свою историческую пометку сбоя (`result.metadata.error` в
   * `metadata.tool_results` — его никто не переписывает) с **текущим**
   * состоянием ребёнка. Источник — события канала родителя
   * (`child.sessionupdated` → `status.last_turn` сводки ребёнка) и фоллбек —
   * запись ребёнка в `useSessionsStore`.
   *
   * Нет записи (`undefined`) — durable-исхода не видели (старое ядро,
   * гибрид без событий); явный `null` — ребёнок прислал сводку без исхода.
   */
  childLastTurnBySession: Record<string, ChildLastTurn | null>
  finalErrorBySession: Record<string, FinalStreamError | null>
  /**
   * Снятые человеком **durable**-плашки финальной ошибки:
   * `sessionId → turnKey` (`lib/sessionBadgeState.ts`).
   *
   * Durable-плашка (показ из `status.last_turn.outcome === 'error'`, см.
   * `ChatTab`) — проекция серверного состояния, поэтому снять её локальным
   * «убрать плашку» нельзя: она вернулась бы следующим рендером. Снимает её
   * только сам сервер, а он в этом сценарии ничего не меняет — «Повторить»
   * ответил `200 {status:'nothing_to_resume'}` (повтор невозможен: у реплики нет
   * `metadata.stream_id`, причина неповторяема). Без отметки кнопка оставалась
   * бы мёртвой, а плашка — вечной.
   *
   * Ключ — `turnKey`, а не время: смена исхода последнего хода (новый
   * `outcome`/`at`) даёт другой ключ, и плашка снова показывается — «исчезла до
   * смены исхода», ровно как требует контракт. Сравнение по времени клиента
   * разъезжалось бы с серверным `at` (часы, кэш ответа).
   */
  dismissedDurableErrorBySession: Record<string, string>
  stickyNotesBySession: Record<string, StickyNoteData[]>
  summarizationPendingBySession: Record<string, boolean>
  /**
   * ADR-119: **серверная** занятость контекстного окна сессии — источник
   * истины для индикатора (шапка чата, панель «Контекстное окно»).
   *
   * Заполняется из DTO детали сессии (`context_usage`) и из события
   * `context.summarization_applied` (`context_tokens`/`context_limit`) —
   * поэтому после компактизации индикатор уменьшается сразу, без
   * перечитывания истории. Значение `usage` последнего assistant-сообщения
   * для этого НЕ годится: после сжатия оно остаётся до-сжатым.
   */
  contextUsageBySession: Record<string, ContextUsage>
  /** ADR-070 §2.6: live-вклад саб-агентов родительской сессии (для StatsTab). */
  liveSubagentUsageBySession: Record<string, LiveSubagentSessionUsage>
  /**
   * Пагинация истории сессии: `hasMore` — есть ли сообщения старше
   * загруженной страницы, `nextBefore` — курсор следующей (более старой)
   * страницы (`seq`; `null` — старше нечего).
   *
   * Снимок истории приходит постранично (`GET /sessions/:id/messages`), поэтому
   * лента может быть неполной — состояние живёт в сторе, чтобы кнопка
   * «Загрузить старые» и её курсор переживали переключение вкладок.
   */
  historyPageBySession: Record<string, HistoryPageState>
  debugModalSessionId: string | null
  /** ADR-118 §7: отладка адресуется по `id` сообщения (индекс нестабилен). */
  debugModalMessageId: string | null

  /** ADR-118 §7: выделение адресуется по `id` сообщения (индекс нестабилен). */
  selectionBySession: Record<string, { mode: boolean; ids: Set<string> }>

  setMessages: (sessionId: string, messages: MessageData[]) => void
  /**
   * Догрузить **старые** сообщения (предыдущая страница истории) — в начало
   * ленты. Дубли по `id` не добавляются, порядок — по `ord`.
   */
  prependMessages: (sessionId: string, messages: MessageData[]) => void
  /** Курсор/наличие следующей (более старой) страницы истории. */
  setHistoryPage: (
    sessionId: string,
    page: HistoryPageState,
  ) => void
  /**
   * Удалить курсор пагинации (очистка истории/сессии): следующая загрузка или
   * мерж инициализирует его заново из снимка.
   */
  clearHistoryPage: (sessionId: string) => void
  /** Upsert сообщения по `id` (ADR-118 §7 — идентификатор устойчив). */
  upsertMessage: (sessionId: string, message: MessageData) => void
  /** Точечная правка сообщения по `id`. */
  updateMessageById: (sessionId: string, messageId: string, changes: Partial<MessageData>) => void
  /** Удаление сообщения по `id`. */
  removeMessageById: (sessionId: string, messageId: string) => void
  /** ADR-118 §5: смена статуса сообщения («финал» = смена статуса). */
  setMessageStatus: (sessionId: string, messageId: string, status: MessageStatus) => void

  /** ADR-118 §4: upsert части по `{messageId, partId}`. */
  upsertPart: (sessionId: string, messageId: string, partId: string, part: LivePart) => void
  /** ADR-118 §4: дельта части (`part.delta`) — дописывает текст. */
  appendPartDelta: (
    sessionId: string,
    messageId: string,
    partId: string,
    field: 'text' | 'raw',
    delta: string,
  ) => void
  /** Точечная правка данных части (вызов инструмента, результат, прогресс). */
  patchPartData: (
    sessionId: string,
    messageId: string,
    partId: string,
    patch: Record<string, unknown>,
  ) => void
  /** ADR-118 §1: начало хода. */
  startTurn: (sessionId: string, turn: ActiveTurn) => void
  /** ADR-118 §1: терминальный статус хода. */
  finishTurn: (sessionId: string, turnId: string, status?: ActiveTurn['status']) => void
  /** Точечная правка активного хода (агент/модель/шаг). */
  patchTurn: (sessionId: string, patch: Partial<ActiveTurn>) => void

  setStreamRetry: (sessionId: string, retry: StreamRetry | null) => void
  /**
   * Отметить доставку сообщения в историю сессии (инкремент ревизии доставки):
   * превью вложений, провалившие запрос байтов, перезапрашивают их.
   */
  bumpDeliveryRevision: (sessionId: string) => void
  setSubagentRetry: (sessionId: string, retry: SubagentRetryState | null) => void
  setSubagentResuming: (sessionId: string, state: SubagentResumeState | null) => void
  /**
   * Записать durable-исход последнего хода **ребёнка** (ключ — id ребёнка).
   * `null` — ребёнок прислал сводку без исхода (ход ни разу не завершался).
   */
  setChildLastTurn: (childSessionId: string, lastTurn: ChildLastTurn | null) => void
  setFinalStreamError: (sessionId: string, error: FinalStreamError | null) => void
  /**
   * Снять **durable-плашку** финальной ошибки для текущего исхода последнего
   * хода (`turnKey`): сервер ответил `nothing_to_resume` — повторять нечего, а
   * сам `status.last_turn` не изменился. Отметка живёт в памяти клиента и
   * перестаёт действовать со сменой исхода (другой `turnKey`).
   */
  dismissDurableError: (sessionId: string, turnKey: string) => void
  updateLiveSubagentUsage: (sessionId: string, callId: string, data: {
    usage: UsageData
    costUsd?: number
    costCurrency?: string
    estimated?: boolean
    model?: string
    provider?: string
  }) => void
  /**
   * ADR-111 §detach: переведённые в фон блокирующие прогоны (`task`/`execute_shell`)
   * больше не ждут в активном ходе. `callIds` не заданы — снимаются все running
   * парты этих тулов сессии (то, что переводит кнопка хода и `ctrl+b`).
   */
  dropDetachedToolCalls: (sessionId: string, callIds?: string[]) => void

  setPendingMessages: (sessionId: string, pending: QueuedMessage[]) => void
  /**
   * ADR-118 §4: состав панели очереди из DTO сессии — строки **и** id элемента
   * «в работе» (`queue_status: 'starting'`).
   *
   * Один экшен на все точки загрузки: правило «какой элемент взят в работу»
   * приходит с сервера, а не выводится из позиции в массиве (позиционная
   * эвристика теряла реальную строку очереди).
   */
  setQueueRows: (sessionId: string, rows: QueuedMessage[], startingId: string | null) => void
  setQueueStalled: (sessionId: string, pendingCount: number) => void
  clearQueueState: (sessionId: string) => void
  resetQueueStalled: (sessionId: string) => void
  updateQueueCount: (sessionId: string, pendingCount: number) => void
  /** ADR-118 §4: счётчики очереди из события `queue.state`. */
  setQueueCounts: (sessionId: string, pendingCount: number, steerCount: number) => void
  /**
   * ADR-118 §4: статусы элементов очереди из `queue.state.items` **и** уточнение
   * их второго адреса (`streamId`).
   *
   * Строка ищется **только** по `id` (= `Message.id`, как `pending_messages[].id`):
   * это идентификатор строки панели, поэтому у служебных сообщений
   * (`background_run_result`, где `id` ≠ `stream_id`) статус `starting` находит
   * свою строку — раньше адресом был `stream_id` и панель держала выполняемое
   * сообщение как «В очереди».
   *
   * `streamId` здесь — **уточнение**, а не поиск: событие `queue.state` может
   * прийти раньше ответа API, из которого поток строки известен
   * (`pending_messages[].metadata.stream_id`). Известное значение не
   * перезаписывается: у одного `Message.id` поток не меняется.
   *
   * Строка, которой нет в `items`, статус сохраняет: **понижать `starting` до
   * `queued` нельзя** — в момент claim сообщение уходит из `pendingMessages`, а
   * синтетический элемент приходит с `id` = `streamId` (строки с таким id нет),
   * и понижение мигало бы «В очереди» на кадр. Строку, взятую в работу,
   * снимает событие её начала (`stream.start` → `dropQueueRowById`: по `id` либо
   * по `streamId`), а сверка состава (`reconcileQueueFromApi`) уточняет состав,
   * а не служит способом снятия.
   */
  /**
   * Применить **состав** очереди из события `queue.state` (ADR-118 §4).
   *
   * Возвращает `true`, если состав изменился (строка добавлена или снята) —
   * вызывающий по этому признаку один раз перечитывает DTO за текстами.
   * Смена статуса (`queued → starting`) составом не считается: она
   * применяется локально, без запроса.
   */
  setQueueItems: (sessionId: string, items: QueueStateItem[]) => boolean
  addPendingMessage: (sessionId: string, msg: QueuedMessage) => void
  /**
   * Подтверждение строки очереди серверным событием: строка с тем же `id`
   * заменяется (дедуп оптимистичной и серверной записи), иначе добавляется.
   */
  upsertPendingMessage: (sessionId: string, msg: QueuedMessage) => void
  /**
   * Снять строку очереди по id — способ снятия по **точному** адресу
   * (`Message.id`): так снимает композер (возврат строки в поле ввода) и
   * `dropQueueRowById`, когда совпал `id`. Снятие по второму адресу (`streamId`,
   * `dropQueueRowById`) идёт заменой состава — строк у одного элемента две не
   * бывает.
   *
   * Позиционное снятие (`removeFirstPending`) удалено: позиция в списке
   * недостоверна (очередь переставляется DnD, элемент «в работе» может стоять
   * не первым или отсутствовать), поэтому «снять первую строку» удаляло
   * **чужую** реплику (дефект D7/D8).
   */
  removePendingById: (sessionId: string, id: string) => void
  /**
   * Переупорядочивание очереди по списку серверных `id` (DnD-перетаскивание):
   * элементы идут в порядке `ids`, отсутствующие (в т.ч. без `id`) — в конце
   * с сохранением прежнего относительного порядка.
   */
  reorderPending: (sessionId: string, ids: string[]) => void
  clearSession: (sessionId: string) => void
  setStickyNotes: (sessionId: string, notes: StickyNoteData[]) => void
  addStickyNote: (sessionId: string, note: StickyNoteData) => void
  updateStickyNote: (sessionId: string, noteId: string, changes: Partial<StickyNoteData>) => void
  deleteStickyNote: (sessionId: string, noteId: string) => void
  openDebugModal: (sessionId: string, messageId: string) => void
  closeDebugModal: () => void
  setSummarizationPending: (sessionId: string, pending: boolean) => void
  /**
   * ADR-119: записать серверную занятость контекста сессии.
   *
   * `null` — значение неизвестно (сессия без оценки): индикатор падает на
   * клиентский фоллбэк (последний assistant-сообщение).
   */
  setContextUsage: (sessionId: string, usage: ContextUsage | null) => void

  retryInputBySession: Record<string, string>
  setRetryInput: (sessionId: string, text: string) => void
  /**
   * **Добавить** текст к ожидающему ввода (возврат из очереди).
   *
   * Замена (`setRetryInput`) опасна для серии возвратов: два возврата до
   * применения эффекта композера перезаписывали бы друг друга — первый текст
   * терялся. Очередь возвратов копится в сторе, композер применяет её целиком.
   */
  appendRetryInput: (sessionId: string, text: string) => void
  clearRetryInput: (sessionId: string) => void

  toggleSelectionMode: (sessionId: string) => void
  /** ADR-118 §7: toggle выделения — по `id` сообщения. */
  toggleMessageSelection: (sessionId: string, messageId: string) => void
  selectMessageRange: (sessionId: string, fromMessageId: string, toMessageId: string) => void
  selectAllMessages: (sessionId: string) => void
  clearSelection: (sessionId: string) => void
}

/**
 * Инструментальный вызов (`tool_use`) → часть сообщения (ADR-118 §1:
 * идентификатор части вызова инструмента — `callId`).
 */
export function toolCallToPart(tc: LiveToolCall): LivePart {
  return {
    id: tc.callId,
    type: 'tool_use',
    text: '',
    data: {
      name: tc.name,
      args: tc.args,
      status: tc.status,
      result: tc.result,
      startedAt: tc.startedAt,
      completedAt: tc.completedAt,
      iteration: tc.iteration,
      parentCallId: tc.parentCallId,
      subagentReasoningBlocks: tc.subagentReasoningBlocks,
      subagentIntermediateTextBlocks: tc.subagentIntermediateTextBlocks,
    },
  }
}

/** Часть `tool_use` → инструментальный вызов (для рендера `ToolCallPart`). */
export function partToToolCall(part: LivePart): LiveToolCall | null {
  if (part.type !== 'tool_use') return null
  const d = (part.data ?? {}) as Record<string, unknown>
  const name = typeof d.name === 'string' ? d.name : 'unknown'
  const args = (d.args as Record<string, unknown>) || {}
  const rawResult = d.result as { content: string; isError?: boolean; metadata?: Record<string, unknown> } | undefined
  const status: LiveToolCall['status'] = d.status === 'done' || rawResult
    ? 'done'
    : d.status === 'queued'
      ? 'queued'
      : 'running'
  return {
    callId: part.id,
    name,
    args,
    status,
    result: rawResult,
    startedAt: typeof d.startedAt === 'string' ? d.startedAt : '',
    completedAt: typeof d.completedAt === 'string' ? d.completedAt : undefined,
    iteration: typeof d.iteration === 'number' ? d.iteration : 0,
    parentCallId: typeof d.parentCallId === 'string' ? d.parentCallId : undefined,
    subagentReasoningBlocks: d.subagentReasoningBlocks as ReasoningBlockData[] | undefined,
    subagentIntermediateTextBlocks: d.subagentIntermediateTextBlocks as IntermediateTextBlockData[] | undefined,
  }
}

export const useChatStore = create<ChatStore>((set) => ({
  messagesBySession: {},
  partsBySession: {},
  turnBySession: {},
  streamFinishTickBySession: {},
  deliveryRevisionBySession: {},
  queueBySession: {},
  pendingBySession: {},
  startingBySession: {},
  retryBySession: {},
  subagentRetryBySession: {},
  subagentResumingBySession: {},
  childLastTurnBySession: {},
  finalErrorBySession: {},
  dismissedDurableErrorBySession: {},
  stickyNotesBySession: {},
  summarizationPendingBySession: {},
  contextUsageBySession: {},
  liveSubagentUsageBySession: {},
  historyPageBySession: {},
  debugModalSessionId: null,
  debugModalMessageId: null,
  retryInputBySession: {},
  selectionBySession: {},

  setMessages: (sessionId, messages) =>
    set((s) => ({
      messagesBySession: { ...s.messagesBySession, [sessionId]: sortMessagesByOrd(messages) },
    })),

  /**
   * Старые сообщения — **в начало** ленты (страница истории «до» курсора).
   *
   * Состав страницы авторитетен для своего диапазона: сообщение с тем же id
   * заменяется свежим снимком (сервер — источник истины по содержимому
   * истории), порядок — по `ord`.
   */
  prependMessages: (sessionId, messages) =>
    set((s) => {
      if (messages.length === 0) return s
      const current = s.messagesBySession[sessionId] || []
      const merged = new Map<string, MessageData>()
      for (const m of current) merged.set(m.id ?? `idx:${m.index}`, m)
      // Страница приходит из снимка истории (`GET /sessions/:id/messages`) —
      // время серверное, `created_at` заполняется из `timestamp`.
      for (const m of messages) {
        const serverMessage = withServerTime(m)
        merged.set(serverMessage.id ?? `idx:${serverMessage.index}`, serverMessage)
      }
      return {
        messagesBySession: {
          ...s.messagesBySession,
          [sessionId]: sortMessagesByOrd([...merged.values()]),
        },
      }
    }),

  setHistoryPage: (sessionId, page) =>
    set((s) => ({
      historyPageBySession: { ...s.historyPageBySession, [sessionId]: page },
    })),

  clearHistoryPage: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.historyPageBySession)) return s
      const historyPageBySession = { ...s.historyPageBySession }
      delete historyPageBySession[sessionId]
      return { historyPageBySession }
    }),

  upsertMessage: (sessionId, message) =>
    set((s) => {
      const current = s.messagesBySession[sessionId] || []
      const at = message.id
        ? current.findIndex((m) => m.id === message.id)
        : current.findIndex((m) => m.index === message.index)
      if (at === -1) {
        return {
          messagesBySession: {
            ...s.messagesBySession,
            [sessionId]: sortMessagesByOrd([...current, message]),
          },
        }
      }
      const prev = current[at]!
      const merged: MessageData = {
        ...prev,
        ...message,
        // Контент из `message.added` может быть усечён (500 симв.); не затираем
        // уже известный полный контент.
        content: prev.content || message.content,
        metadata: { ...(prev.metadata ?? {}), ...(message.metadata ?? {}) },
        // Частичный снимок (`message.enqueued`, `message.added` без DTO-полей)
        // не должен затирать уже известный порядок/статус/ход `null`'ом — иначе
        // живой шаг терял `ord` и уезжал в конец ленты от любого неполного
        // события (а `ord` — единственный ключ места в истории).
        ord: message.ord ?? prev.ord ?? null,
        status: message.status ?? prev.status ?? null,
        turn_id: message.turn_id ?? prev.turn_id ?? null,
        // Материализованное сообщение (`ord` выдан) вклинивающимся быть не
        // может: маркер ожидания снимается (ADR-118 §4, `message.enqueued`).
        ...(message.ord != null ? { steerPending: false } : {}),
      }
      const next = [...current]
      next[at] = merged
      return { messagesBySession: { ...s.messagesBySession, [sessionId]: sortMessagesByOrd(next) } }
    }),

  updateMessageById: (sessionId, messageId, changes) =>
    set((s) => {
      const current = s.messagesBySession[sessionId]
      if (!current) return s
      const at = current.findIndex((m) => m.id === messageId)
      if (at === -1) return s
      const next = [...current]
      next[at] = { ...next[at]!, ...changes }
      // `ord` приходит сюда из `message.delivered` (ADR-118 §4) — пересортировываем,
      // чтобы порядок в сторе совпадал с порядком отрисовки (и с `index` сервера).
      return { messagesBySession: { ...s.messagesBySession, [sessionId]: sortMessagesByOrd(next) } }
    }),

  removeMessageById: (sessionId, messageId) =>
    set((s) => {
      const current = s.messagesBySession[sessionId]
      if (!current) return s
      const next = current.filter((m) => m.id !== messageId)
      if (next.length === current.length) return s
      return { messagesBySession: { ...s.messagesBySession, [sessionId]: next } }
    }),

  setMessageStatus: (sessionId, messageId, status) =>
    set((s) => {
      const current = s.messagesBySession[sessionId]
      if (!current) return s
      const at = current.findIndex((m) => m.id === messageId)
      if (at === -1) return s
      const next = [...current]
      next[at] = { ...next[at]!, status }
      return { messagesBySession: { ...s.messagesBySession, [sessionId]: next } }
    }),

  upsertPart: (sessionId, messageId, partId, part) =>
    set((s) => {
      const sessionParts = s.partsBySession[sessionId] || {}
      const messageParts = sessionParts[messageId] || {}
      if (messageParts[partId] === part) return s
      return {
        partsBySession: {
          ...s.partsBySession,
          [sessionId]: {
            ...sessionParts,
            [messageId]: { ...messageParts, [partId]: part },
          },
        },
      }
    }),

  appendPartDelta: (sessionId, messageId, partId, field, delta) =>
    set((s) => {
      if (!delta) return s
      const sessionParts = s.partsBySession[sessionId] || {}
      const messageParts = sessionParts[messageId] || {}
      const existing = messageParts[partId]
      const next: LivePart = existing
        ? field === 'raw'
          ? { ...existing, raw: (existing.raw ?? '') + delta }
          : { ...existing, text: existing.text + delta }
        : {
            id: partId,
            type: field === 'raw' ? 'tool_use' : 'text',
            text: field === 'raw' ? '' : delta,
            ...(field === 'raw' ? { raw: delta } : {}),
          }
      return {
        partsBySession: {
          ...s.partsBySession,
          [sessionId]: {
            ...sessionParts,
            [messageId]: { ...messageParts, [partId]: next },
          },
        },
      }
    }),

  patchPartData: (sessionId, messageId, partId, patch) =>
    set((s) => {
      const sessionParts = s.partsBySession[sessionId]
      const messageParts = sessionParts?.[messageId]
      const existing = messageParts?.[partId]
      if (!existing) return s
      const data = (existing.data ?? {}) as Record<string, unknown>
      return {
        partsBySession: {
          ...s.partsBySession,
          [sessionId]: {
            ...sessionParts,
            [messageId]: {
              ...messageParts,
              [partId]: { ...existing, data: { ...data, ...patch } },
            },
          },
        },
      }
    }),

  startTurn: (sessionId, turn) =>
    set((s) => ({
      turnBySession: {
        ...s.turnBySession,
        // `startedAt` — метка старта хода (нужна сторожу зависших ходов, см.
        // `ActiveTurn.startedAt`). Ставится здесь, а не у вызывающих: ход
        // создаётся только этим экшеном.
        [sessionId]: { ...turn, startedAt: turn.startedAt ?? Date.now() },
      },
    })),

  finishTurn: (sessionId, turnId, status) =>
    set((s) => {
      const current = s.turnBySession[sessionId]
      if (!current || current.turnId !== turnId) return s
      return {
        turnBySession: {
          ...s.turnBySession,
          [sessionId]: {
            ...current,
            status: status ?? 'completed',
            // Терминальный ход не может «выполнять инструмент»: иначе флаг
            // пережил бы ход и строка активности соврала бы в следующем.
            toolsRunning: false,
          },
        },
      }
    }),

  patchTurn: (sessionId, patch) =>
    set((s) => {
      const current = s.turnBySession[sessionId]
      if (!current) return s
      return {
        turnBySession: { ...s.turnBySession, [sessionId]: { ...current, ...patch } },
      }
    }),

  setStreamRetry: (sessionId, retry) =>
    set((s) => ({
      retryBySession: { ...s.retryBySession, [sessionId]: retry },
    })),
  bumpDeliveryRevision: (sessionId) =>
    set((s) => ({
      deliveryRevisionBySession: {
        ...s.deliveryRevisionBySession,
        [sessionId]: (s.deliveryRevisionBySession[sessionId] ?? 0) + 1,
      },
    })),

  setSubagentRetry: (sessionId, retry) =>
    set((s) => ({
      subagentRetryBySession: { ...s.subagentRetryBySession, [sessionId]: retry },
    })),

  setSubagentResuming: (sessionId, state) =>
    set((s) => ({
      subagentResumingBySession: { ...s.subagentResumingBySession, [sessionId]: state },
    })),

  setChildLastTurn: (childSessionId, lastTurn) =>
    set((s) => {
      const prev = s.childLastTurnBySession[childSessionId]
      // То же значение — no-op: сводка `child.sessionupdated` приходит на
      // каждую запись сообщения ребёнка, лишние рендеры карточке не нужны.
      if (
        prev === lastTurn
        || (prev && lastTurn && prev.outcome === lastTurn.outcome
          && prev.reason === lastTurn.reason && prev.at === lastTurn.at)
      ) {
        return s
      }
      return {
        childLastTurnBySession: { ...s.childLastTurnBySession, [childSessionId]: lastTurn },
      }
    }),

  setFinalStreamError: (sessionId, error) =>
    set((s) => {
      const prev = s.finalErrorBySession[sessionId]
      // no-op если значение не меняется — иначе лишние перерендеры
      if (prev === error || (prev === null && error === null)) return s
      if (
        prev
        && error
        && prev.streamId === error.streamId
        && prev.error === error.error
        && prev.errorType === error.errorType
      ) {
        // Поля адресации ошибки (`message_id`/`turn_id`) могли дойти позже
        // первой публикации — тогда ошибка не «та же самая», обновляем запись.
        if (prev.messageId === error.messageId && prev.turnId === error.turnId) return s
      }
      return {
        finalErrorBySession: { ...s.finalErrorBySession, [sessionId]: error },
      }
    }),

  dismissDurableError: (sessionId, turnKey) =>
    set((s) => {
      // Тот же ключ уже снят — no-op (иначе лишний рендер на повторный клик).
      if (s.dismissedDurableErrorBySession[sessionId] === turnKey) return s
      return {
        dismissedDurableErrorBySession: {
          ...s.dismissedDurableErrorBySession,
          [sessionId]: turnKey,
        },
      }
    }),

  updateLiveSubagentUsage: (sessionId, callId, data) =>
    set((s) => {
      const sessionUsage = s.liveSubagentUsageBySession[sessionId]
      const byCall = { ...(sessionUsage?.byCall || {}) }
      const prev = byCall[callId]
      byCall[callId] = {
        usage: data.usage ?? prev?.usage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        costUsd: data.costUsd ?? prev?.costUsd,
        costCurrency: data.costCurrency ?? prev?.costCurrency,
        estimated: data.estimated ?? prev?.estimated ?? false,
        model: data.model ?? prev?.model,
        provider: data.provider ?? prev?.provider,
      }

      let input = 0
      let output = 0
      let total = 0
      let cacheRead = 0
      let cacheWrite = 0
      let reasoning = 0
      let cost = 0
      let anyCost = false
      let anyEstimated = false
      // C2b: не смешиваем валюты — копим раздельно по кодам, номинальная сумма
      // (`costUsd`) остаётся для обратной совместимости.
      const costByCurrency: Record<string, number> = {}
      for (const call of Object.values(byCall)) {
        input += call.usage.input_tokens || 0
        output += call.usage.output_tokens || 0
        total += call.usage.total_tokens || 0
        cacheRead += call.usage.cache_read_tokens || 0
        cacheWrite += call.usage.cache_write_tokens || 0
        reasoning += call.usage.reasoning_tokens || 0
        if (call.costUsd !== undefined) {
          cost += call.costUsd
          anyCost = true
          const key = costCurrencyKey(call.costCurrency)
          costByCurrency[key] = (costByCurrency[key] ?? 0) + call.costUsd
        }
        if (call.estimated) anyEstimated = true
      }
      const currencies = Object.keys(costByCurrency)
      const costCurrency = currencies.length === 1 ? currencies[0] : undefined

      return {
        liveSubagentUsageBySession: {
          ...s.liveSubagentUsageBySession,
          [sessionId]: {
            usage: {
              input_tokens: input,
              output_tokens: output,
              total_tokens: total,
              cache_read_tokens: cacheRead,
              cache_write_tokens: cacheWrite,
              reasoning_tokens: reasoning,
            },
            ...(anyCost ? { costUsd: cost } : {}),
            ...(costCurrency !== undefined ? { costCurrency } : {}),
            ...(currencies.length > 0 ? { costByCurrency } : {}),
            estimated: anyEstimated,
            byCall,
          },
        },
      }
    }),

  dropDetachedToolCalls: (sessionId, callIds) =>
    set((s) => {
      const sessionParts = s.partsBySession[sessionId]
      if (!sessionParts) return s
      const targets = callIds && callIds.length > 0 ? new Set(callIds) : null
      let changed = false
      const nextSession: Record<string, Record<string, LivePart>> = {}
      for (const [messageId, messageParts] of Object.entries(sessionParts)) {
        const nextMessage: Record<string, LivePart> = {}
        for (const [partId, part] of Object.entries(messageParts)) {
          const call = partToToolCall(part)
          const isDetachable =
            call != null &&
            call.status === 'running' &&
            (call.name === 'task' || call.name === 'execute_shell')
          if (isDetachable && (!targets || targets.has(call.callId))) {
            changed = true
            continue
          }
          nextMessage[partId] = part
        }
        if (Object.keys(nextMessage).length > 0) nextSession[messageId] = nextMessage
      }
      if (!changed) return s
      return { partsBySession: { ...s.partsBySession, [sessionId]: nextSession } }
    }),

  setPendingMessages: (sessionId, pending) =>
    set((s) => ({
      pendingBySession: { ...s.pendingBySession, [sessionId]: pending },
    })),

  setQueueRows: (sessionId, rows, startingId) =>
    set((s) => ({
      pendingBySession: { ...s.pendingBySession, [sessionId]: rows },
      startingBySession: { ...s.startingBySession, [sessionId]: startingId },
    })),

  setQueueStalled: (sessionId, pendingCount) =>
    set((s) => ({
      queueBySession: {
        ...s.queueBySession,
        [sessionId]: { pendingCount, steerCount: 0, isStalled: true },
      },
    })),

  clearQueueState: (sessionId) =>
    set((s) => {
      const queueBySession = { ...s.queueBySession }
      delete queueBySession[sessionId]
      const pendingBySession = { ...s.pendingBySession }
      delete pendingBySession[sessionId]
      const startingBySession = { ...s.startingBySession }
      delete startingBySession[sessionId]
      return { queueBySession, pendingBySession, startingBySession }
    }),

  resetQueueStalled: (sessionId) =>
    set((s) => {
      const prev = s.queueBySession[sessionId]
      if (!prev) return s
      return {
        queueBySession: {
          ...s.queueBySession,
          [sessionId]: { ...prev, isStalled: false },
        },
      }
    }),

  updateQueueCount: (sessionId, pendingCount) =>
    set((s) => {
      const prev = s.queueBySession[sessionId]
      return {
        queueBySession: {
          ...s.queueBySession,
          [sessionId]: {
            pendingCount,
            steerCount: prev?.steerCount ?? 0,
            isStalled: prev?.isStalled ?? false,
            // Серверные счётчики не трогаем: они — основа для решения
            // «изменился ли состав очереди» (см. `serverCounts`).
            ...(prev?.serverCounts ? { serverCounts: prev.serverCounts } : {}),
          },
        },
      }
    }),

  setQueueCounts: (sessionId, pendingCount, steerCount) =>
    set((s) => {
      const prev = s.queueBySession[sessionId]
      return {
        queueBySession: {
          ...s.queueBySession,
          [sessionId]: {
            pendingCount,
            steerCount,
            isStalled: prev?.isStalled ?? false,
            serverCounts: { pendingCount, steerCount },
          },
        },
      }
    }),

  setQueueItems: (sessionId, items) => {
    /**
     * Состав изменился (строка добавлена/снята) — вызывающий перечитает DTO за
     * текстами. Смена статуса составом не считается.
     */
    let compositionChanged = false
    set((s) => {
      const current = s.pendingBySession[sessionId] ?? []
      const byId = new Map<string, QueueStateItem>()
      for (const item of items) {
        const id = typeof item?.id === 'string' ? item.id : ''
        if (!id) continue
        byId.set(id, item)
      }
      // 1. Существующие строки: статус и (если ещё не знали) `streamId`.
      //    Строки, которой нет в `items`, статус **не понижаем** — понижение
      //    `starting → queued` мигало бы «В очереди» на кадр claim'а; снимает
      //    строку состав (шаг 2).
      let changed = false
      const kept: QueuedMessage[] = []
      for (const msg of current) {
        const found = msg.id ? byId.get(msg.id) : undefined
        if (msg.id && !found && !msg.sending) {
          // Строки нет в серверном составе — её сняли (обработали/вернули/
          // очистили). Оптимистичную (`sending`) не трогаем: сервер её ещё не
          // подтвердил, кадр мог обогнать приём.
          compositionChanged = true
          continue
        }
        const status: QueueItemStatus = (found?.status ?? msg.status) ?? 'queued'
        const streamId = msg.streamId || found?.streamId || undefined
        if (msg.status === status && (msg.streamId || undefined) === streamId) {
          kept.push(msg)
          continue
        }
        changed = true
        kept.push(streamId ? { ...msg, status, streamId } : { ...msg, status })
      }
      // 2. Новые элементы состава: строка-заглушка без текста (текст придёт из
      //    DTO после перечитывания). Синтетический элемент (`synthetic`) —
      //    живой стрим без сообщения в очереди: строки панели у него нет.
      const known = new Set(kept.map((msg) => msg.id).filter(Boolean) as string[])
      for (const item of items) {
        if (item.synthetic) continue
        const id = typeof item?.id === 'string' ? item.id : ''
        if (!id || known.has(id)) continue
        compositionChanged = true
        kept.push({
          id,
          content: '',
          agentRole: null,
          status: item.status === 'starting' ? 'starting' : 'queued',
          ...(item.streamId ? { streamId: item.streamId } : {}),
        })
      }
      if (!changed && !compositionChanged) return s
      return { pendingBySession: { ...s.pendingBySession, [sessionId]: kept } }
    })
    return compositionChanged
  },

  addPendingMessage: (sessionId, msg) =>
    set((s) => {
      const pending = [...(s.pendingBySession[sessionId] || []), msg]
      return { pendingBySession: { ...s.pendingBySession, [sessionId]: pending } }
    }),

  upsertPendingMessage: (sessionId, msg) =>
    set((s) => {
      const current = s.pendingBySession[sessionId] || []
      // Дедup: оптимистичная строка (id = id отправки) и серверное `message.accepted`
      // с тем же `message_id` — одна строка, а не две.
      const at = msg.id ? current.findIndex((item) => item.id === msg.id) : -1
      const pending = at >= 0
        ? current.map((item, i) => (i === at ? { ...item, ...msg, sending: false } : item))
        : [...current, msg]
      return { pendingBySession: { ...s.pendingBySession, [sessionId]: pending } }
    }),

  removePendingById: (sessionId, id) =>
    set((s) => {
      const current = s.pendingBySession[sessionId]
      if (!current) return s
      const pending = current.filter((item) => item.id !== id)
      if (pending.length === current.length) return s
      return { pendingBySession: { ...s.pendingBySession, [sessionId]: pending } }
    }),

  reorderPending: (sessionId, ids) =>
    set((s) => {
      const current = s.pendingBySession[sessionId]
      if (!current || current.length === 0) return s
      if (ids.length === 0) return s
      // Новый порядок: сначала id из списка (в его порядке), затем всё, чего в
      // списке нет (оптимистичные строки без серверного id) — в прежнем порядке.
      const byId = new Map<string, QueuedMessage>()
      for (const item of current) {
        if (item.id) byId.set(item.id, item)
      }
      const ordered: QueuedMessage[] = []
      const placed = new Set<QueuedMessage>()
      for (const id of ids) {
        const item = byId.get(id)
        if (!item || placed.has(item)) continue
        ordered.push(item)
        placed.add(item)
      }
      for (const item of current) {
        if (!placed.has(item)) ordered.push(item)
      }
      if (ordered.length !== current.length) return s
      if (ordered.every((item, index) => item === current[index])) return s
      return { pendingBySession: { ...s.pendingBySession, [sessionId]: ordered } }
    }),

  clearSession: (sessionId) =>
    set((s) => {
      const messagesBySession = { ...s.messagesBySession }
      delete messagesBySession[sessionId]
      const partsBySession = { ...s.partsBySession }
      delete partsBySession[sessionId]
      const turnBySession = { ...s.turnBySession }
      delete turnBySession[sessionId]
      const queueBySession = { ...s.queueBySession }
      delete queueBySession[sessionId]
      const pendingBySession = { ...s.pendingBySession }
      delete pendingBySession[sessionId]
      const startingBySession = { ...s.startingBySession }
      delete startingBySession[sessionId]
      const retryBySession = { ...s.retryBySession }
      delete retryBySession[sessionId]
      const subagentRetryBySession = { ...s.subagentRetryBySession }
      delete subagentRetryBySession[sessionId]
      const subagentResumingBySession = { ...s.subagentResumingBySession }
      delete subagentResumingBySession[sessionId]
      // Карта исходов ребёнка ключуется **его** id: очистка сессии ребёнка
      // снимает его запись (очистка родителя записи детей не трогает — они
      // перезапишутся следующим `child.sessionupdated`).
      const childLastTurnBySession = { ...s.childLastTurnBySession }
      delete childLastTurnBySession[sessionId]
      const finalErrorBySession = { ...s.finalErrorBySession }
      delete finalErrorBySession[sessionId]
      // Отметка снятой durable-плашки принадлежит сессии: без очистки ключ
      // прошлого исхода мог бы «навсегда» скрыть новую ошибку.
      const dismissedDurableErrorBySession = { ...s.dismissedDurableErrorBySession }
      delete dismissedDurableErrorBySession[sessionId]
      const liveSubagentUsageBySession = { ...s.liveSubagentUsageBySession }
      delete liveSubagentUsageBySession[sessionId]
      const historyPageBySession = { ...s.historyPageBySession }
      delete historyPageBySession[sessionId]
      // Ревизия доставки принадлежит сессии: без очистки счётчик прошлой
      // сессии с тем же id «оживил» бы превью при первом же рендере.
      const deliveryRevisionBySession = { ...s.deliveryRevisionBySession }
      delete deliveryRevisionBySession[sessionId]
      return {
        messagesBySession,
        partsBySession,
        turnBySession,
        queueBySession,
        pendingBySession,
        retryBySession,
        subagentRetryBySession,
        subagentResumingBySession,
        childLastTurnBySession,
        finalErrorBySession,
        dismissedDurableErrorBySession,
        liveSubagentUsageBySession,
        historyPageBySession,
        deliveryRevisionBySession,
      }
    }),

  setStickyNotes: (sessionId, notes) =>
    set((s) => ({
      stickyNotesBySession: { ...s.stickyNotesBySession, [sessionId]: notes },
    })),

  addStickyNote: (sessionId, note) =>
    set((s) => {
      const notes = [...(s.stickyNotesBySession[sessionId] || [])]
      if (notes.find((n) => n.id === note.id)) return s
      return {
        stickyNotesBySession: { ...s.stickyNotesBySession, [sessionId]: [...notes, note] },
      }
    }),

  updateStickyNote: (sessionId, noteId, changes) =>
    set((s) => {
      const notes = [...(s.stickyNotesBySession[sessionId] || [])]
      const idx = notes.findIndex((n) => n.id === noteId)
      if (idx === -1) return s
      notes[idx] = { ...notes[idx]!, ...changes }
      return { stickyNotesBySession: { ...s.stickyNotesBySession, [sessionId]: notes } }
    }),

  deleteStickyNote: (sessionId, noteId) =>
    set((s) => {
      const notes = (s.stickyNotesBySession[sessionId] || []).filter((n) => n.id !== noteId)
      return { stickyNotesBySession: { ...s.stickyNotesBySession, [sessionId]: notes } }
    }),

  openDebugModal: (sessionId, messageId) =>
    set({ debugModalSessionId: sessionId, debugModalMessageId: messageId }),

  closeDebugModal: () =>
    set({ debugModalSessionId: null, debugModalMessageId: null }),

  setSummarizationPending: (sessionId, pending) =>
    set((s) => ({
      summarizationPendingBySession: { ...s.summarizationPendingBySession, [sessionId]: pending },
    })),

  setContextUsage: (sessionId, usage) =>
    set((s) => {
      const next = { ...s.contextUsageBySession }
      if (usage) next[sessionId] = usage
      else delete next[sessionId]
      return { contextUsageBySession: next }
    }),

  setRetryInput: (sessionId, text) =>
    set((s) => ({
      retryInputBySession: { ...s.retryInputBySession, [sessionId]: text },
    })),

  appendRetryInput: (sessionId, text) =>
    set((s) => {
      if (!text) return s
      const current = s.retryInputBySession[sessionId] ?? ''
      const next = current ? `${current}\n\n${text}` : text
      return {
        retryInputBySession: { ...s.retryInputBySession, [sessionId]: next },
      }
    }),

  clearRetryInput: (sessionId) =>
    set((s) => {
      const retryInputBySession = { ...s.retryInputBySession }
      delete retryInputBySession[sessionId]
      return { retryInputBySession }
    }),

  toggleSelectionMode: (sessionId) =>
    set((s) => {
      const current = s.selectionBySession[sessionId]
      if (current?.mode) {
        // Exiting selection mode: clear everything
        const selectionBySession = { ...s.selectionBySession }
        delete selectionBySession[sessionId]
        return { selectionBySession }
      }
      // Entering selection mode
      return {
        selectionBySession: {
          ...s.selectionBySession,
          [sessionId]: { mode: true, ids: new Set<string>() },
        },
      }
    }),

  toggleMessageSelection: (sessionId, messageId) =>
    set((s) => {
      const current = s.selectionBySession[sessionId]
      if (!current?.mode) return s
      const next = new Set(current.ids)
      if (next.has(messageId)) {
        next.delete(messageId)
      } else {
        next.add(messageId)
      }
      return {
        selectionBySession: {
          ...s.selectionBySession,
          [sessionId]: { mode: true, ids: next },
        },
      }
    }),

  selectMessageRange: (sessionId, fromMessageId, toMessageId) =>
    set((s) => {
      const current = s.selectionBySession[sessionId]
      if (!current?.mode) return s
      const next = new Set(current.ids)
      // Границы диапазона — позиции в отсортированной ленте (по `ord`), само
      // выделение по-прежнему хранит `id`.
      const msgs = s.messagesBySession[sessionId] || []
      const from = msgs.findIndex((m) => m.id === fromMessageId)
      const to = msgs.findIndex((m) => m.id === toMessageId)
      if (from < 0 || to < 0) return s
      const start = Math.min(from, to)
      const end = Math.max(from, to)
      for (let i = start; i <= end; i++) {
        const id = msgs[i]?.id
        if (id) next.add(id)
      }
      return {
        selectionBySession: {
          ...s.selectionBySession,
          [sessionId]: { mode: true, ids: next },
        },
      }
    }),

  selectAllMessages: (sessionId) =>
    set((s) => {
      const current = s.selectionBySession[sessionId]
      if (!current?.mode) return s
      const msgs = s.messagesBySession[sessionId] || []
      const next = new Set<string>()
      for (const m of msgs) if (m.id) next.add(m.id)
      return {
        selectionBySession: {
          ...s.selectionBySession,
          [sessionId]: { mode: true, ids: next },
        },
      }
    }),

  clearSelection: (sessionId) =>
    set((s) => {
      const current = s.selectionBySession[sessionId]
      if (!current) return s
      return {
        selectionBySession: {
          ...s.selectionBySession,
          [sessionId]: { ...current, ids: new Set<string>() },
        },
      }
    }),
}))

/**
 * ADR-070 §2.6: селектор live-вклада саб-агентов сессии (для StatsTab).
 * Использование: `useChatStore(selectLiveSubagentUsage(sessionId))`.
 */
export function selectLiveSubagentUsage(sessionId: string) {
  return (s: { liveSubagentUsageBySession: Record<string, LiveSubagentSessionUsage> }):
    LiveSubagentSessionUsage | undefined => s.liveSubagentUsageBySession[sessionId]
}

/**
 * ADR-118 §5: сообщение сессии со статусом `streaming` — «живой» черновик
 * (единственный источник live-контента).
 */
export function selectStreamingMessage(sessionId: string) {
  return (s: { messagesBySession: Record<string, MessageData[]> }): MessageData | undefined =>
    s.messagesBySession[sessionId]?.find((m) => m.status === 'streaming')
}
