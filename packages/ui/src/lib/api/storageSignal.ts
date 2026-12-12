/**
 * Канал «состояние хранилища» для HTTP-фуннелей и транспорта (A3).
 *
 * Зачем: при недоступной БД UI раньше показывал пустые списки (200 + пусто) и
 * падающие действия (503) — единой причины на экране не было. Теперь состояние
 * хранилища живёт в `stores/storageHealthStore.ts`, но **сообщать** о нём должны
 * две низкоуровневые точки, которые не имеют права импортировать сторы:
 *
 * 1. `lib/api/base.ts` — общий `fetchJSON`: ответ `503` с кодом `STORAGE_*`
 *    (guard деградированного хранилища) — прямой сигнал «прямо сейчас ничего не
 *    сохранится», и стор обязан перепроверить `/health` немедленно, а не ждать
 *    следующего тика опроса;
 * 2. `stores/transport/dispatcher/` — диспетчер событий: инстансное событие
 *    `storage.state` (`{state, reason?, since?, lastOkAt?, recovery?}`) приходит
 *    по живому каналу в момент обрыва/восстановления БД.
 *
 * Статический импорт стора из `base.ts` замыкал бы цикл
 * `base → стор → … → base` (десятки модулей импортируют `fetchJSON`, часть — до
 * инициализации сторов), поэтому здесь — только функции-держатели без единого
 * импорта, а реализацию регистрирует `stores/storageHealthStore.ts` при
 * загрузке. Тот же приём, что у `lib/api/unauthorized.ts` (B2).
 */

/** Payload инстансного события `storage.state` (аддитивно, A2). */
export interface StorageStateEventPayload {
  /** `ok` | `disconnected` — состояние соединения с хранилищем. */
  state?: string
  /** Человекочитаемая причина обрыва (уже локализована сервером). */
  reason?: string
  /** ISO-метка начала текущего состояния. */
  since?: string
  /** ISO-метка последнего успешного обращения к хранилищу. */
  lastOkAt?: string
  /** Режим восстановления (файловый фоллбек, только чтение). */
  recovery?: boolean
}

/** Признак отказа хранилища из HTTP-ответа (`503` + код `STORAGE_*`). */
export interface StorageFailureInfo {
  /** HTTP-статус ответа (всегда `503`). */
  status: number
  /** Машинный код отказа, напр. `STORAGE_DEGRADED_READONLY`. */
  code?: string
}

type StorageStateHandler = (payload: StorageStateEventPayload) => void
type StorageFailureHandler = (info: StorageFailureInfo) => void

let stateHandler: StorageStateHandler | null = null
let failureHandler: StorageFailureHandler | null = null

/** Зарегистрировать обработчик события `storage.state` (вызывает стор). */
export function setStorageStateHandler(next: StorageStateHandler | null): void {
  stateHandler = next
}

/** Зарегистрировать обработчик отказа `503 STORAGE_*` (вызывает стор). */
export function setStorageFailureHandler(next: StorageFailureHandler | null): void {
  failureHandler = next
}

/**
 * Сообщить о событии `storage.state`. Обработчик не зарегистрирован — делать
 * нечего: стор ещё не загружен, показывать состояние некому.
 */
export function reportStorageStateEvent(payload: StorageStateEventPayload | null | undefined): void {
  if (!payload) return
  stateHandler?.(payload)
}

/**
 * Сообщить об ответе `503` с кодом `STORAGE_*`. Вызывается из `fetchJSON`
 * **после** разбора тела (код известен только оттуда).
 */
export function reportStorageFailure(info: StorageFailureInfo): void {
  failureHandler?.(info)
}

/** `code` ответа — отказ хранилища (`STORAGE_DEGRADED`, `STORAGE_DEGRADED_READONLY`, …)? */
export function isStorageFailureCode(code: unknown): boolean {
  return typeof code === 'string' && code.startsWith('STORAGE_')
}
