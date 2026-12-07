// Классификация отказа `GET /auth/status` — ADR-123, аддендум 2026-12-07.
//
// Гейт входа различает два разных смысла отказа проверки входа:
//  * сервер **ответил** `401`/`403` — сессии нет (истекла cookie, отозвана,
//    пользователь не входил). Это штатный путь «покажи форму входа»;
//  * ответа **не было** (сеть, таймаут, 5xx, не-JSON) — «сервер недоступен»,
//    форма входа не показывается (ADR-123: сеть ≠ гость).
//
// Модуль намеренно без импортов: его тянет `stores/authStore.ts`, а импорт
// `sessionPulse` оттуда дал бы цикл `sessionPulse → authStore → sessionPulse`.

/** Причина последнего отказа проверки входа (для диагностики на экране «Сервер недоступен»). */
export interface StatusFailure {
  /** HTTP-статус ответа; у сетевой ошибки/таймаута его нет. */
  status?: number
  /** Машинный код ошибки сервера (`UNAUTHORIZED`, `FORBIDDEN`, …), если пришёл. */
  code?: string
  /** Момент отказа (ISO) — чтобы человек видел, когда это было. */
  at: string
}

/**
 * Отказ означает «сессии нет», а не «сервер недоступен».
 *
 * `401` — cookie истекла/отсутствует, `403` — доступ запрещён (сессия есть, но
 * не годится для этого инстанса). Оба случая решает человек: форма входа.
 * Всё остальное (`TypeError: Failed to fetch`, `TimeoutError`, `5xx`, битый
 * JSON) — недоступность сервера, а не отсутствие сессии.
 */
export function isAuthFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const status = (err as { status?: unknown }).status
  return status === 401 || status === 403
}

/**
 * Снимок отказа для диагностики: только те поля, которые реально пришли
 * (`status`/`code` прикладывает `lib/api/client.ts` к брошенной ошибке).
 */
export function statusFailureOf(err: unknown): StatusFailure {
  const source = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown }
  const failure: StatusFailure = { at: new Date().toISOString() }
  if (typeof source.status === 'number') failure.status = source.status
  if (typeof source.code === 'string' && source.code.length > 0) failure.code = source.code
  return failure
}
