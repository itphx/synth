/**
 * Состояние хранилища — **одна** точка правды для UI (A3).
 *
 * Проблема (репорт владельца): при недоступной БД приложение загружалось, но
 * «много чего было сломано» — списки приходили пустыми (200 + пусто), действия
 * падали с `503`, а единой причины на экране не было. Пользователь видел не
 * «хранилище недоступно», а набор случайных симптомов.
 *
 * Здесь состояние нормализуется в пять понятных режимов:
 *
 * | Режим          | Откуда берётся                                               | Что делает UI                            |
 * |----------------|--------------------------------------------------------------|------------------------------------------|
 * | `ok`           | `/health` без `degraded`, `storage.state !== 'disconnected'`  | ничего                                    |
 * | `connecting`   | `/health` не ответил/таймаут (сервер перезапускается)         | мягкий баннер                             |
 * | `disconnected` | `storage.state === 'disconnected'` (живой обрыв БД, A2)       | баннер «переподключаемся» + мутации off   |
 * | `unavailable`  | `status === 'degraded'` без `recovery`                        | блокирующий оверлей + мутации off         |
 * | `recovery`     | `storage.recovery === true` (только чтение, ADR-098)          | оверлей + постоянная плашка read-only     |
 *
 * Источники обновления (все ведут в один `refresh`/`handleEvent`):
 * 1. опрос `GET /api/v2/health` раз в `STORAGE_HEALTH_POLL_INTERVAL_MS` — только
 *    для `authPhase === 'authenticated'`, с паузой в скрытой вкладке
 *    (самопланирующийся `setTimeout` + single-flight, как в
 *    `stores/processesStore.ts`, а не `setInterval`: медленный ответ не должен
 *    наслаивать запросы);
 * 2. инстансное событие `storage.state` (A2) — мгновенное применение payload +
 *    подтверждающий refresh (событие несёт только состояние, не весь снимок);
 * 3. ответ `503 STORAGE_*` из общего HTTP-фуннеля (`lib/api/base.ts`) — самый
 *    ранний сигнал «прямо сейчас ничего не сохранится»;
 * 4. действия человека в оверлее: «Проверить соединение» (`GET
 *    /storage/status` — реальная проба БД) и «Перезапустить инстанс»
 *    (`POST /maintenance/restart`).
 *
 * Связь с низкоуровневыми модулями — через держатели
 * `lib/api/storageSignal.ts` (без цикла импортов, тот же приём, что в B2
 * `lib/api/unauthorized.ts`).
 */
import { create } from 'zustand'
import { healthApi, type HealthResponse, type HealthStorageBlock } from '@/lib/api/health'
import { maintenanceApi, type RestartResponse, type StorageStatusResponse } from '@/lib/api/maintenance'
import {
  isStorageFailureCode,
  setStorageFailureHandler,
  setStorageStateHandler,
  type StorageFailureInfo,
  type StorageStateEventPayload,
} from '@/lib/api/storageSignal'
import { useAuthStore } from '@/stores/authStore'

/**
 * Период опроса `/health` — **12 с**.
 *
 * `/health` — дешёвый снимок (без пробы БД), поэтому опрос частый: обрыв БД
 * должен появляться на экране за секунды, а не за минуту. Рядом с опросом идёт
 * событие `storage.state` (мгновенно), опрос — страховка на случай, если канал
 * событий тоже лёг или событие потерялось.
 */
export const STORAGE_HEALTH_POLL_INTERVAL_MS = 12_000

/** Режим хранилища, нормализованный для UI. */
export type StorageHealthState = 'ok' | 'connecting' | 'unavailable' | 'disconnected' | 'recovery'

/** Результат пробы `GET /api/v2/storage/status` (кнопка «Проверить соединение»). */
export interface StorageProbeResult {
  ok: boolean
  latencyMs?: number
  error?: string
  /** Что делать человеку (текст сервера). */
  hint?: string
}

/** Поля снимка, которые приходят из `/health`/события (без UI-состояния действий). */
export interface StorageHealthSnapshot {
  /** Текущий режим (см. таблицу в шапке файла). */
  state: StorageHealthState
  /** Причина недоступности (текст сервера). */
  reason?: string
  /** ISO-метка начала текущего состояния. */
  since?: string
  /** Backend хранения (`postgres` | `file` | `file-fallback`). */
  backend?: string
  /** Каталог файлового фоллбека. */
  fallbackDir?: string
  /** ISO-метка последнего успешного обращения к хранилищу. */
  lastOkAt?: string
  /** Режим восстановления (ADR-098): данные исходного backend'а недоступны. */
  recovery: boolean
  /** ISO-метка последней успешной проверки `/health` (диагностика). */
  lastCheckedAt?: string
}

/** Состояние действий и диагностики (живёт независимо от опроса). */
export interface StorageHealthActionsState {
  /** Идёт проба соединения (кнопка «Проверить соединение»). */
  probing: boolean
  /** Последний результат пробы соединения. */
  probe: StorageProbeResult | null
  /** Идёт запрос перезапуска инстанса. */
  restarting: boolean
  /** Запрос перезапуска принят сервером. */
  restartRequested: boolean
  /** Человек свернул оверлей `recovery` — осталась плашка read-only (просмотр разрешён). */
  recoveryOverlayDismissed: boolean
}

export interface StorageHealthStateData extends StorageHealthSnapshot, StorageHealthActionsState {
  /** Перечитать `/health` (single-flight; только для авторизованного). */
  refresh: () => Promise<void>
  /** Применить инстансное событие `storage.state` + подтвердить refresh. */
  handleEvent: (payload: StorageStateEventPayload) => void
  /** Проба соединения с исходным backend'ом (`GET /storage/status`). */
  probeConnection: () => Promise<StorageProbeResult | null>
  /** Запросить graceful restart инстанса (`POST /maintenance/restart`). */
  requestRestart: () => Promise<RestartResponse | null>
  /** Свернуть оверлей `recovery` в плашку read-only (просмотр диагностики). */
  dismissRecoveryOverlay: () => void
  /** Снова показать оверлей `recovery` (кнопка «Показать причину» на плашке). */
  showRecoveryOverlay: () => void
  /** Сброс к `ok` (тесты/смена пользователя). */
  reset: () => void
}

const INITIAL_STATE: StorageHealthSnapshot & StorageHealthActionsState = {
  state: 'ok',
  recovery: false,
  probing: false,
  probe: null,
  restarting: false,
  restartRequested: false,
  recoveryOverlayDismissed: false,
}

/**
 * Мутации в UI разрешены?
 *
 * `unavailable`/`recovery`/`disconnected` — нет: сервер всё равно ответит `503`
 * (guard деградированного хранилища) либо запись уйдёт в файловый фоллбек и
 * «потеряется» для БД. Это **UX-слой**: серверная блокировка остаётся
 * единственной настоящей.
 *
 * `connecting` мутации разрешает: это короткое состояние («сервер
 * перезапускается»), и запрещать всё на каждом старте приложения нельзя.
 */
export function canMutateStorage(state: StorageHealthState): boolean {
  return state === 'ok' || state === 'connecting'
}

/**
 * React-хук: мутации в UI сейчас запрещены?
 *
 * Единая точка для компонентов (`ChatInput`, `SettingsActions`, тулбары и
 * контекстные меню дерева): правило одно, дублировать условие по местам нельзя —
 * иначе часть действий останется доступной и будет падать с `503`.
 */
export function useStorageMutationsBlocked(): boolean {
  return useStorageHealthStore((s) => !canMutateStorage(s.state))
}

/** То же вне React (обработчики, сторы, контроллеры). */
export function isStorageMutationsBlocked(): boolean {
  return !canMutateStorage(useStorageHealthStore.getState().state)
}

/**
 * Нормализация ответа `/health` в режим UI.
 *
 * Порядок проверок важен: `storage.state === 'disconnected'` (живой обрыв БД,
 * A2) точнее, чем `status === 'degraded'` — при обрыве сервер продолжает
 * отвечать, и путать это с «аварийным файловым фоллбеком» нельзя. `recovery`
 * (ADR-098) — отдельный режим: чтение работает, запись нет.
 */
export function resolveStorageHealthState(
  health: Pick<HealthResponse, 'status' | 'storage'> | null | undefined,
): StorageHealthState {
  if (!health) return 'connecting'
  const storage: HealthStorageBlock | undefined = health.storage
  if (storage?.state === 'disconnected') return 'disconnected'
  if (storage?.recovery === true) return 'recovery'
  if (health.status === 'degraded' || storage?.degraded === true) return 'unavailable'
  return 'ok'
}

/** Снимок из ответа `/health` — чистая функция (тестируется без сети). */
export function snapshotFromHealth(health: HealthResponse): StorageHealthSnapshot {
  const state = resolveStorageHealthState(health)
  const storage = health.storage
  const healthy = state === 'ok' || state === 'connecting'
  return {
    state,
    // В норме `reason`/`since` не тащим: иначе причина прошлого обрыва висела бы
    // в диагностике после восстановления.
    reason: healthy ? undefined : storage?.reason,
    since: healthy ? undefined : storage?.since,
    backend: storage?.backend,
    fallbackDir: storage?.fallbackDir,
    lastOkAt: storage?.lastOkAt,
    recovery: storage?.recovery === true,
    lastCheckedAt: new Date().toISOString(),
  }
}

/**
 * Снимок из инстансного события `storage.state` (A2).
 *
 * Событие несёт **только** состояние и метки — полный снимок (`backend`,
 * `fallbackDir`) остаётся от предыдущего опроса, а подтверждающий `refresh`
 * догоняет остальное. `null` — состояние непонятно клиенту
 * (forward-compatibility: новый режим сервера не должен ломать UI).
 */
export function snapshotFromStorageEvent(
  payload: StorageStateEventPayload,
  current: StorageHealthSnapshot & Pick<StorageHealthActionsState, 'recoveryOverlayDismissed'>,
): Partial<StorageHealthSnapshot & StorageHealthActionsState> | null {
  if (payload.recovery === true) {
    return {
      state: 'recovery',
      recovery: true,
      reason: payload.reason ?? current.reason,
      since: payload.since ?? current.since,
      lastOkAt: payload.lastOkAt ?? current.lastOkAt,
      // Новый переход в recovery — снова показываем оверлей.
      recoveryOverlayDismissed: current.state === 'recovery' ? current.recoveryOverlayDismissed : false,
    }
  }
  if (payload.state === 'disconnected') {
    return {
      state: 'disconnected',
      recovery: false,
      reason: payload.reason ?? current.reason,
      since: payload.since ?? current.since,
      lastOkAt: payload.lastOkAt ?? current.lastOkAt,
      recoveryOverlayDismissed: false,
    }
  }
  if (payload.state === 'ok') {
    return {
      state: 'ok',
      recovery: false,
      reason: undefined,
      since: undefined,
      lastOkAt: payload.lastOkAt ?? new Date().toISOString(),
      recoveryOverlayDismissed: false,
    }
  }
  return null
}

// --- загрузка снимка (single-flight) -------------------------------------------

let refreshInFlight: Promise<void> | null = null

async function loadHealth(): Promise<void> {
  try {
    const health = await healthApi.getHealth()
    const snapshot = snapshotFromHealth(health)
    useStorageHealthStore.setState((s) => ({
      ...snapshot,
      // Опрос не должен «разворачивать» свёрнутый человеком оверлей каждые 12 с:
      // признак сбрасывается только при **переходе** в recovery.
      recoveryOverlayDismissed:
        snapshot.state === 'recovery'
          ? s.state === 'recovery'
            ? s.recoveryOverlayDismissed
            : false
          : false,
    }))
  } catch {
    // Нет ответа/таймаут: сервер перезапускается (или недоступен вовсе — тогда об
    // этом говорит `UnreachableScreen`/`ConnectionStatus`). Причину прошлого
    // режима не тащим: она уже неактуальна, а режим `connecting` ничего не блокирует.
    useStorageHealthStore.setState({
      state: 'connecting',
      reason: undefined,
      since: undefined,
      recovery: false,
      recoveryOverlayDismissed: false,
    })
  }
}

/** Перечитать `/health`, не наслаивая параллельные запросы. */
function refreshCoalesced(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  // Опрос имеет смысл только для авторизованного: гостю хранилище не нужно, а
  // экран входа не должен дёргать `/health` в цикле.
  if (useAuthStore.getState().authPhase !== 'authenticated') return Promise.resolve()
  refreshInFlight = loadHealth().finally(() => {
    refreshInFlight = null
  })
  return refreshInFlight
}

export const useStorageHealthStore = create<StorageHealthStateData>()((set, get) => ({
  ...INITIAL_STATE,

  refresh: () => refreshCoalesced(),

  handleEvent: (payload) => {
    const next = snapshotFromStorageEvent(payload, get())
    if (next) set(next)
    // Подтверждаем событие снимком: payload не содержит `backend`/`fallbackDir`,
    // а возврат в `ok` должен вернуть в норму и остальные поля.
    void refreshCoalesced()
  },

  probeConnection: async () => {
    set({ probing: true })
    try {
      const status: StorageStatusResponse = await maintenanceApi.getStorageStatus()
      const connection = status.recovery?.connection
      const result: StorageProbeResult = {
        // В норме сервер отвечает `{status:'healthy'}` без блока `recovery` —
        // значит соединение с исходным backend'ом есть.
        ok: status.status === 'healthy' ? true : connection?.ok === true,
        latencyMs: connection?.latencyMs,
        error: connection?.error,
        hint: status.recovery?.hint,
      }
      set({ probing: false, probe: result })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const result: StorageProbeResult = { ok: false, error: message }
      set({ probing: false, probe: result })
      return result
    }
  },

  requestRestart: async () => {
    set({ restarting: true })
    try {
      const response = await maintenanceApi.restartInstance()
      set({ restarting: false, restartRequested: true })
      return response
    } catch (error) {
      set({ restarting: false })
      throw error
    }
  },

  dismissRecoveryOverlay: () => set({ recoveryOverlayDismissed: true }),

  showRecoveryOverlay: () => set({ recoveryOverlayDismissed: false }),

  // Поля-«хвосты» (`reason`/`since`/`backend`/…) сбрасываются явно: zustand-`set`
  // мержит состояние поверх старого, и без этого причина прошлого обрыва
  // оставалась бы в диагностике после смены пользователя/выхода.
  reset: () =>
    set({
      ...INITIAL_STATE,
      reason: undefined,
      since: undefined,
      backend: undefined,
      fallbackDir: undefined,
      lastOkAt: undefined,
      lastCheckedAt: undefined,
    }),
}))

// --- опрос ---------------------------------------------------------------------

let pollTimer: ReturnType<typeof setTimeout> | null = null
let pollActive = false
let visibilityAttached = false

function clearPollTimer(): void {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}

/**
 * Самопланирующийся `setTimeout` (не `setInterval`): следующий тик считается
 * после завершения запроса, поэтому медленный `/health` не наслаивает опросы.
 * В скрытой вкладке тик не планируется вовсе — опрос возобновляет
 * `visibilitychange` (мгновенный refresh + расписание).
 */
function scheduleNextPoll(): void {
  clearPollTimer()
  if (!pollActive) return
  pollTimer = setTimeout(() => {
    pollTimer = null
    void refreshCoalesced().finally(() => {
      if (pollActive) scheduleNextPoll()
    })
  }, STORAGE_HEALTH_POLL_INTERVAL_MS)
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function onVisibilityChange(): void {
  if (isDocumentHidden()) {
    clearPollTimer()
    return
  }
  void refreshCoalesced()
  scheduleNextPoll()
}

/**
 * Запустить опрос (идемпотентно). Вызывается менеджером транспорта
 * (`components/layout/BackendConnection.tsx`) при `authPhase === 'authenticated'`
 * — рядом с пульсом сессии.
 */
export function startStorageHealthPolling(): void {
  if (typeof window === 'undefined') return
  pollActive = true
  if (!visibilityAttached) {
    document.addEventListener('visibilitychange', onVisibilityChange)
    visibilityAttached = true
  }
  // Первый снимок — сразу: до него UI считает состояние `ok` (не блокирует работу).
  void refreshCoalesced()
  if (!isDocumentHidden()) scheduleNextPoll()
}

/** Остановить опрос (уход в `guest`/`unreachable`, размонтирование). */
export function stopStorageHealthPolling(): void {
  pollActive = false
  clearPollTimer()
  if (!visibilityAttached || typeof window === 'undefined') return
  document.removeEventListener('visibilitychange', onVisibilityChange)
  visibilityAttached = false
}

// --- регистрация обработчиков низкоуровневых сигналов ---------------------------

/**
 * `503 STORAGE_*` — самый ранний признак: ответ пришёл от guard'а деградированного
 * хранилища, значит `/health` уже отдаёт `degraded`. Перечитываем снимок сразу,
 * чтобы человек увидел причину и оверлей, а не только тост «действие не удалось».
 */
function onStorageFailure(info: StorageFailureInfo): void {
  if (!isStorageFailureCode(info.code)) return
  void refreshCoalesced()
}

// HMR: перезагрузка модуля не должна оставлять второй таймер/слушатели.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    stopStorageHealthPolling()
    refreshInFlight = null
    setStorageStateHandler(null)
    setStorageFailureHandler(null)
  })
}

setStorageStateHandler((payload) => useStorageHealthStore.getState().handleEvent(payload))
setStorageFailureHandler(onStorageFailure)

/** Сброс модульного состояния опроса (тесты). */
export function __resetStorageHealthForTests(): void {
  stopStorageHealthPolling()
  refreshInFlight = null
  useStorageHealthStore.getState().reset()
}
