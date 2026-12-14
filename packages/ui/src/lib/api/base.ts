// Инфраструктура API v2 (ADR-095): базовый URL, обёртка fetch, кодирование путей.
import { reportStorageFailure } from './storageSignal'
import { handleUnauthorized } from './unauthorized'

export const BASE_URL = '/api/v2'

/**
 * Дедлайн по умолчанию (~15 с) — **только для идемпотентных чтений** (`GET`/
 * `HEAD`): без него зависший запрос (например, медленный `/api/v2/meta` при
 * недоступном сервере) держал старт приложения бесконечно — «Загрузка…» без
 * выхода на экран «Сервер недоступен».
 *
 * Долгие мутации (`POST`/`PUT`/`PATCH`/`DELETE`) дефолтного дедлайна **не
 * получают**: архив, миграции, установка плагина, консолидация памяти идут
 * минутами, и обрыв по таймеру оставлял бы сервер работать «в пустоту».
 * Явный `timeoutMs` работает для любого метода.
 *
 * Внешний `signal` (git-операции, загрузка вложений) означает, что жизненным
 * циклом запроса управляет вызывающий: дефолтный таймаут тогда не ставится,
 * иначе долгий `git clone` обрывался бы на 15-й секунде.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

export interface FetchJSONOptions extends RequestInit {
  /** Явный дедлайн в мс (перекрывает поведение по умолчанию). */
  timeoutMs?: number
}

/**
 * Сигнал с дедлайном, объединённый с внешним `signal`. Возвращает `cleanup`,
 * который снимает таймер и слушатель отмены (вызывать в `finally`).
 */
export function createTimeoutSignal(
  timeoutMs: number,
  external?: AbortSignal | null,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (external) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Секунды из заголовка `Retry-After` (`429 RATE_LIMITED`): сервер отдаёт либо
 * число секунд до конца окна (`packages/core/src/server/rate-limit.ts`,
 * `packages/backend/src/middleware/rate-limiter.ts`), либо HTTP-дату
 * (RFC 9110 §10.2.3). Неразборчивое/отсутствующее значение (или прошедшая дата)
 * — `null`: выдумывать срок ожидания нельзя, форма покажет текст без отсчёта.
 *
 * Читается на **любом** не-2xx (лимит может стоять и перед другими роутами), а
 * не только на `429`: вызывающий сам решает, важен ли ему этот заголовок.
 */
export function parseRetryAfterSeconds(
  raw: string | null,
  now: number = Date.now(),
): number | null {
  if (!raw) return null
  const value = raw.trim()
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds)) {
    const whole = Math.ceil(seconds)
    return whole > 0 ? whole : null
  }
  const at = Date.parse(value)
  if (Number.isNaN(at)) return null
  const diff = Math.ceil((at - now) / 1000)
  return diff > 0 ? diff : null
}

/** `Retry-After` ответа, если он есть и разбор успешен (иначе `null`). */
export function readRetryAfterSeconds(
  response: Response,
  now: number = Date.now(),
): number | null {
  // `headers` может отсутствовать у синтетических ответов (тестовые заглушки) —
  // отсутствие заголовка не должно превращаться в исключение о разборе ответа.
  const raw =
    typeof response.headers?.get === 'function' ? response.headers.get('Retry-After') : null
  return parseRetryAfterSeconds(raw, now)
}

/** Ответ с телом **и** статусом (в т.ч. не-2xx) — см. `fetchJSONAnyStatus`. */
export interface JSONStatusResponse<T> {
  /** HTTP-статус ответа. */
  status: number
  /** Тело разобралось как JSON (иначе `null`). */
  data: T | null
}

/**
 * Разбор ответа с телом при **любом** статусе.
 *
 * Нужен там, где сервер отдаёт осмысленный результат и на ошибке тоже:
 * `POST /providers/:name/test` отвечает `502` вместе с разбором проверки
 * (`status`/`reason`/`message`/`catalog_error`/`chat_error`). Через `fetchJSON`
 * это тело терялось: вызывающий видел только текст «HTTP 502» и не мог показать
 * причину отказа (`auth_failed` ≠ `timeout` ≠ `degraded`).
 *
 * Исключения — ровно те же, что у обычного `fetch`: сеть/таймаут. `401`
 * обрабатывается как в `fetchJSON` (сессия истекла → разлогин).
 */
export async function fetchJSONAnyStatus<T>(
  url: string,
  options?: FetchJSONOptions,
): Promise<JSONStatusResponse<T>> {
  const { timeoutMs, signal: externalSignal, ...init } = options ?? {}
  const method = (init.method ?? 'GET').toUpperCase()
  const isIdempotentRead = method === 'GET' || method === 'HEAD'
  const useTimeout = timeoutMs !== undefined || (isIdempotentRead && !externalSignal)
  const deadline = useTimeout
    ? createTimeoutSignal(timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, externalSignal)
    : null
  const requestSignal = deadline?.signal ?? externalSignal

  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...init.headers,
      },
      ...(requestSignal ? { signal: requestSignal } : {}),
    })
  } finally {
    deadline?.cleanup()
  }

  if (response.status === 401) handleUnauthorized(url)
  if (response.status === 204) return { status: response.status, data: null }
  const data = (await response.json().catch(() => null)) as T | null
  return { status: response.status, data }
}

/** Форма тела ошибки API v2 (все поля опциональны: тело может быть любым). */
interface ApiErrorBody {
  detail?: string
  error?: {
    error?: string
    message?: string
    code?: string
    forceRequired?: boolean
    details?: unknown
    fields?: unknown
  }
}

/**
 * Разобрать тело ошибки из **текста** ответа.
 *
 * Не-JSON (пустой 500 от HTTP-адаптера, HTML от ingress/прокси) — не исключение,
 * а штатный случай: возвращается пустой объект, а вызывающий покажет статус и
 * начало тела (`errorBodySnippet`). Раньше здесь стоял `response.json()`, и любой
 * такой ответ превращался в бесполезное «Request failed».
 */
function parseErrorBody(raw: string): ApiErrorBody {
  if (!raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as ApiErrorBody) : {}
  } catch {
    return {}
  }
}

/**
 * Короткий человекочитаемый фрагмент не-JSON тела ошибки: без HTML-тегов,
 * схлопнутых пробелов, не длиннее 200 символов. Нужен, чтобы «HTTP 502: Bad
 * Gateway» отличался от «HTTP 500: Internal Server Error» и было видно, кто
 * ответил (приложение, ingress, прокси).
 */
function errorBodySnippet(raw: string): string {
  const text = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/**
 * Прочитать тело ошибки: текст (основной путь) или JSON (фоллбек).
 *
 * `text()` — основной путь: тело может быть не-JSON (пустой 500 от HTTP-адаптера,
 * HTML от ingress/прокси). Фоллбек на `json()` — для Response-подобных объектов
 * без `text()` (тестовые заглушки, полифилы): реальный `Response` всегда имеет
 * `text()`, так что в рантайме ветка не срабатывает.
 */
async function readErrorBody(response: Response): Promise<{ raw: string; parsed: ApiErrorBody }> {
  if (typeof response.text === 'function') {
    const raw = await response.text().catch(() => '')
    return { raw, parsed: parseErrorBody(raw) }
  }
  const parsed = await response.json().catch(() => ({}))
  return { raw: '', parsed: (parsed && typeof parsed === 'object' ? parsed : {}) as ApiErrorBody }
}

export async function fetchJSON<T>(url: string, options?: FetchJSONOptions): Promise<T> {
  const { timeoutMs, signal: externalSignal, ...init } = options ?? {}
  const method = (init.method ?? 'GET').toUpperCase()
  const isIdempotentRead = method === 'GET' || method === 'HEAD'
  // Дефолтный дедлайн — только GET/HEAD; мутации без явного timeoutMs и внешний
  // signal без таймаута управляются вызывающим (долгие операции не обрываем).
  const useTimeout = timeoutMs !== undefined || (isIdempotentRead && !externalSignal)
  const deadline = useTimeout
    ? createTimeoutSignal(timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, externalSignal)
    : null
  // Внешний signal без дедлайна всё равно обязан дойти до fetch (отмена клона и т.п.).
  const requestSignal = deadline?.signal ?? externalSignal

  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...init.headers,
      },
      ...(requestSignal ? { signal: requestSignal } : {}),
    })
  } finally {
    deadline?.cleanup()
  }

  if (!response.ok) {
    // 401 — сессия истекла (серверный срок cookie): разлогиниваем сразу.
    // Без этого UI продолжал «частично работать» — живой WS приносил события,
    // а REST молча падал, и пользователь не понимал, почему ничего не
    // сохраняется. Правила (исключения, дедуп, уведомление) — в
    // `lib/api/sessionPulse.ts`, он же регистрирует обработчик.
    if (response.status === 401) handleUnauthorized(url)
    // Тело ошибки читается **текстом**, а не `json()`: ответ может быть не-JSON
    // (пустой 500 от HTTP-адаптера, HTML от ingress/прокси, обрыв стрима). Раньше
    // такой ответ давал бесполезное «Request failed» — по нему нельзя было понять
    // ни кто ответил, ни что случилось. Теперь в сообщении есть статус и начало
    // тела, а разбор JSON — поверх текста (контракт ошибок приложения не меняется).
    const { raw: rawBody, parsed: error } = await readErrorBody(response)
    const msg = error.detail || error.error?.error || error.error?.message
      || (rawBody.trim() ? `HTTP ${response.status}: ${errorBodySnippet(rawBody)}` : `HTTP ${response.status}`)
    // `code` (ADR-075) нужен вызывающему, чтобы отличать 409-подтверждение от прочих 409/403.
    const code = error.error?.code
    // `forceRequired` (ADR-114) — признак «нужен явный force» у 409: без него
    // вызывающий не отличит подтверждение удаления (грязный worktree) от прочих
    // конфликтов и не покажет второй шаг подтверждения.
    const forceRequired = error.error?.forceRequired === true
    // `details` — машиночитаемая причина отказа (ADR-076: у 409 «путь занят» —
    // `{path, occupied: 'repo'|'stub'|'dir', entries?}`). Без него вызывающий
    // видит только текст и не может предложить действие (зарегистрировать /
    // удалить / сменить путь).
    const details = error.error?.details
    // `fields` — список полей, зафиксированных env (`409 ENV_LOCKED`, ADR-023):
    // без него UI не подсветит конкретные контролы.
    const fields = Array.isArray(error.error?.fields) ? error.error.fields : undefined
    // `retryAfterSeconds` — сколько ждать до конца окна лимита (`429 RATE_LIMITED`):
    // без него форма входа не может ни объяснить паузу, ни заблокировать повтор.
    const retryAfterSeconds = readRetryAfterSeconds(response)
    // `503 STORAGE_*` — хранилище недоступно (guard деградированного хранилища,
    // ADR-098). Это самый ранний сигнал «прямо сейчас ничего не сохранится»:
    // стор состояния хранилища перепроверит `/health` немедленно, и человек
    // увидит причину с действиями, а не только «действие не удалось»
    // (A3; правила — `stores/storageHealthStore.ts`, канал — `./storageSignal`).
    if (response.status === 503 && typeof code === 'string') reportStorageFailure({ status: 503, code })
    throw Object.assign(new Error(msg), {
      status: response.status,
      code,
      forceRequired,
      details,
      fields,
      retryAfterSeconds,
    })
  }
  if (response.status === 204) return undefined as T
  return response.json()
}

/** Кодирует относительный путь supporting-файла, сохраняя разделители `/`. */
export function encodeFilePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}
