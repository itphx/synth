/**
 * Истечение сессии — **одна** точка правил (B2).
 *
 * Зачем: cookie-сессия имеет серверный срок (`auth.sessionMaxAgeMinutes`), и
 * после его истечения UI раньше продолжал «частично работать» — живой WS/SSE
 * продолжал приносить события (список сессий обновлялся), а REST отвечал `401`.
 * Пользователь видел работающий интерфейс, который ничего не сохраняет.
 *
 * Здесь живут все три части правила, чтобы они не разъехались по файлам:
 * 1. `handleUnauthorized` — обработчик `401` из общего HTTP-фуннеля
 *    (`lib/api/base.ts` и `lib/api/client.ts`) с **списком исключений**;
 * 2. `expireSession` — идемпотентный разлогин (уведомление + `guest` +
 *    штатная остановка транспорта);
 * 3. `probeSession` / `startSessionPulse` / `stopSessionPulse` — независимый
 *    пульс `GET /auth/status`, который не зависит от состояния связи (баннер
 *    «нет связи» виден только при не-`online` фазе, поэтому при живом WS он
 *    не проверял сессию **никогда**).
 *
 * Серверная часть (B1) закрывает каналы событий кодом `4401` при истёкшем
 * `iat` — клиент к этому готов: см. `lib/api/transport.ts`
 * (`SESSION_EXPIRED_CLOSE_CODE`) и `stores/transportStore.ts`.
 */
import { api } from './client'
import { setUnauthorizedHandler } from './unauthorized'
import { i18nText } from '@/lib/i18n/text'
import { notifyMessage } from '@/hooks/useNotification'
import { useAuthStore } from '@/stores/authStore'
import { useTransportStore } from '@/stores/transportStore'

/**
 * Период независимого пульса сессии — **3 минуты**.
 *
 * Число выбрано так: cookie живёт десятки минут/часы, а запрос лёгкий
 * (`GET /auth/status`, дедлайн 8 с). Проверять чаще — лишний трафик на каждую
 * открытую вкладку; реже — пользователь дольше работает «в пустоту» после
 * истечения. Мгновенная проверка дополнительно идёт при возврате фокуса/вкладки.
 */
export const SESSION_PULSE_INTERVAL_MS = 180_000

/**
 * Период повтора после **ошибки** проба — **30 секунд**.
 *
 * Ошибка (сеть/таймаут/5xx) не говорит, что сессия жива: сервер мог подняться
 * через полминуты, а человек всё это время работает «в пустоту». Ждать штатные
 * 3 минуты после сбоя — слишком долго; частый повтор при живом сервере не нужен,
 * поэтому интервал зависит от результата предыдущей проверки.
 */
export const SESSION_PULSE_RETRY_MS = 30_000

/**
 * Пути, для которых `401` — **не** истёкшая сессия. Проверка именно по списку
 * (а не «на глаз» по коду ответа в каждом вызывающем).
 */
const UNAUTHORIZED_EXEMPT_PATHS = [
  // Вход: `401` здесь = неверный ключ/пароль. Это ошибка формы, а не протухшая
  // сессия — разлогинивать нечего, пользователь как раз логинится.
  '/api/v2/auth/login',
  '/api/v2/auth/spa-login',
  '/auth/login',
  '/auth/spa-login',
  // Выход: пользователь уже выходит, повторный сброс бессмыслен.
  '/api/v2/auth/logout',
  '/auth/logout',
  // Пробер сессии: истечение он сообщает полем `authenticated: false` (HTTP 200),
  // а `401` здесь означал бы поломку сервера, а не нашу сессию. Если бы такой
  // ответ разлогинивал, `reauthenticate()` тут же перевёл бы гейт в
  // `unreachable` — пользователь увидел бы «сервер недоступен» вместо входа.
  '/auth/status',
  '/api/v2/auth/status',
  // Публичные пути (ADR-094/ADR-118 §8): `401` не отдают, но правило должно
  // быть явным — иначе случайный `401` от них выкинул бы на форму входа.
  '/api/v2/health',
  '/api/v2/meta',
  '/api/v2/i18n/',
  '/api/v2/hybrid/status',
] as const

/** `401` по этому адресу не означает истёкшую сессию (см. список выше). */
export function isUnauthorizedExempt(url: string): boolean {
  const path = url.split('?')[0] ?? url
  return UNAUTHORIZED_EXEMPT_PATHS.some(
    (exempt) => path === exempt || (exempt.endsWith('/') && path.startsWith(exempt)),
  )
}

/**
 * Сессия истекла: уведомить, локально разлогинить и остановить транспорт.
 *
 * **Идемпотентно** — дедуп держит сам стор: первый вызов переводит гейт входа в
 * `guest`, поэтому параллельные `401` (десятки запросов панелей одновременно)
 * и закрытие канала `4401` дают одно уведомление и один сброс. `sessionExpired()`
 * безопасен для повторных вызовов и не ходит в сеть.
 *
 * Срабатывает и из `unreachable`: пока висит экран «Сервер недоступен», `401` от
 * любого другого запроса или закрытие канала `4401` — **доказательство** мёртвой
 * сессии, а не догадка. Без этого экран «недоступен» был тупиком: сервер уже
 * отвечает, а формы входа нет (ADR-123, аддендум 2026-12-07). `checking`/`guest`
 * остаются no-op — там сбрасывать нечего.
 *
 * @returns `true`, если сессия действительно была сброшена этим вызовом.
 */
export function expireSession(): boolean {
  const auth = useAuthStore.getState()
  if (auth.authPhase !== 'authenticated' && auth.authPhase !== 'unreachable') return false

  notifyMessage({
    text: i18nText('connection.sessionExpired'),
    type: 'error',
    category: 'connection',
  })
  auth.sessionExpired()
  // Транспорт — **штатная** остановка: после истечения сессии реконнект
  // бессмыслен (сервер закроет канал тем же `4401`), а фоллбэк WS→SSE лишь
  // маскировал бы причину бесконечным циклом переподключений.
  useTransportStore.getState().disconnect('auth')
  return true
}

/**
 * Обработчик `401` из HTTP-фуннеля (`lib/api/base.ts`, `lib/api/client.ts`).
 * Вызывается **до** формирования ошибки: вызывающий всё равно получит
 * исключение с `status: 401` (форма входа, например, покажет свой текст).
 */
export function handleUnauthorized(url: string): void {
  if (isUnauthorizedExempt(url)) return
  expireSession()
}

/** Единая проверка в полёте: параллельные вызовы не дают потока запросов. */
let probeInFlight: Promise<boolean> | null = null

/**
 * Одна проверка `GET /auth/status`.
 *
 * - `authenticated: false` → сессия реально истекла (`expireSession`).
 * - Сетевой сбой/таймаут — **игнорируется**: отсутствие ответа не повод
 *   разлогинивать (связью занимается `ConnectionStatus`). Иначе «сервер
 *   недоступен» выкидывал бы на форму входа с потерей контекста.
 * - Не `authenticated` — не проверяем вовсе (гостю/на `unreachable` нечего
 *   сбрасывать, а `checking` ещё не знает, есть ли сессия).
 *
 * @returns `true`, если ответ сервера получен (любой — в т.ч. `authenticated:
 *   false`), `false` — если ответа не было (сеть/таймаут/5xx). Результат
 *   выбирает интервал следующего тика пульса (180 с / 30 с).
 */
export function probeSession(): Promise<boolean> {
  if (probeInFlight) return probeInFlight
  if (useAuthStore.getState().authPhase !== 'authenticated') return Promise.resolve(false)

  probeInFlight = (async () => {
    try {
      const status = await api.getStatus()
      if (status.authenticated === false) expireSession()
      return true
    } catch {
      // Нет ответа (сеть/таймаут/5xx) — состояние не меняем.
      return false
    } finally {
      probeInFlight = null
    }
  })()
  return probeInFlight
}

/** Таймер пульса — **один на приложение** (не на компонент). */
let pulseTimer: ReturnType<typeof setTimeout> | null = null
let pulseActive = false
let pulseListenersAttached = false

function clearPulseTimer(): void {
  if (pulseTimer) {
    clearTimeout(pulseTimer)
    pulseTimer = null
  }
}

/**
 * Самопланирующийся `setTimeout` (а не `setInterval`): следующий тик считается
 * после завершения проверки, поэтому медленный ответ не наслаивает запросы.
 *
 * Интервал зависит от результата: ответ получен — штатные 3 минуты, ошибка —
 * 30 секунд (сервер мог подняться, а человек всё ещё работает «в пустоту»).
 */
function scheduleNextPulse(delayMs: number = SESSION_PULSE_INTERVAL_MS): void {
  clearPulseTimer()
  pulseTimer = setTimeout(() => {
    pulseTimer = null
    // `probeSession` не бросает: результат — только «был ответ / не было».
    void probeSession().then((answered) => {
      if (pulseActive) scheduleNextPulse(answered ? SESSION_PULSE_INTERVAL_MS : SESSION_PULSE_RETRY_MS)
    })
  }, delayMs)
}

function onPulseVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  void probeSession()
}

function onPulseFocus(): void {
  void probeSession()
}

/**
 * Запустить пульс (идемпотентно). Вызывается менеджером транспорта
 * (`components/layout/BackendConnection.tsx`) при `authPhase === 'authenticated'`.
 */
export function startSessionPulse(): void {
  if (typeof window === 'undefined') return
  pulseActive = true
  if (!pulseListenersAttached) {
    // Возврат вкладки/фокуса — повод проверить сессию немедленно: cookie могла
    // истечь, пока пользователь не смотрел на приложение.
    document.addEventListener('visibilitychange', onPulseVisibilityChange)
    window.addEventListener('focus', onPulseFocus)
    pulseListenersAttached = true
  }
  scheduleNextPulse()
}

/** Остановить пульс: уход в `guest`/`unreachable` или размонтирование. */
export function stopSessionPulse(): void {
  pulseActive = false
  clearPulseTimer()
  if (!pulseListenersAttached || typeof window === 'undefined') return
  document.removeEventListener('visibilitychange', onPulseVisibilityChange)
  window.removeEventListener('focus', onPulseFocus)
  pulseListenersAttached = false
}

// HMR: перезагрузка модуля не должна оставлять второй таймер/слушатели.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    stopSessionPulse()
    probeInFlight = null
    setUnauthorizedHandler(null)
  })
}

// Единственная точка правил подключается к HTTP-фуннелям здесь: `base.ts` и
// `client.ts` не могут импортировать этот модуль напрямую (цикл
// `base → стор → … → base` ломал порядок инициализации), поэтому они зовут
// `handleUnauthorized` из `./unauthorized`, а реализацию регистрирует он сам.
setUnauthorizedHandler(handleUnauthorized)

/** Сброс модульного состояния пульса (тесты). */
export function __resetSessionPulseForTests(): void {
  stopSessionPulse()
  probeInFlight = null
}
