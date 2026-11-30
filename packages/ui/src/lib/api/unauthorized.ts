/**
 * Канал «сессия истекла» для HTTP-фуннелей (`lib/api/base.ts`, `lib/api/client.ts`).
 *
 * Базовый HTTP-модуль **не должен** зависеть от слоя сторов: `fetchJSON`
 * импортируют десятки модулей, в том числе загружающихся раньше сторов, и
 * статический импорт стора из `base.ts` замыкал цикл `base → стор → … → base`
 * и ломал порядок инициализации модулей. Поэтому здесь — только функция-держатель
 * обработчика без единого импорта, а сам обработчик регистрирует
 * `lib/api/sessionPulse.ts` при загрузке (он и есть единственная точка правил
 * «когда разлогиниваем»: список исключений, дедуп, уведомление, остановка
 * транспорта и пульс сессии).
 */
type UnauthorizedHandler = (url: string) => void

let handler: UnauthorizedHandler | null = null

/** Зарегистрировать обработчик `401` (вызывает `lib/api/sessionPulse.ts`). */
export function setUnauthorizedHandler(next: UnauthorizedHandler | null): void {
  handler = next
}

/**
 * Сообщить об ответе `401`. Обработчик не зарегистрирован — делать нечего:
 * модуль правил ещё не загружен, а значит и запросов из UI быть не может.
 */
export function handleUnauthorized(url: string): void {
  handler?.(url)
}
