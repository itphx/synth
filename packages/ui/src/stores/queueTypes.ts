/**
 * Типы очереди клиента (ADR-118 §4), вынесенные из `chatStore.ts` (ADR-095:
 * бюджет размера файла). `chatStore.ts` реэкспортирует их — публичная
 * поверхность импорта не менялась.
 */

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
