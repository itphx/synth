import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Сеть подменяем на уровне домена: стор ходит только через `healthApi.getHealth`
// и `maintenanceApi.*` — этого достаточно, чтобы проверить нормализацию режимов,
// опрос и реакции на сигналы.
vi.mock('@/lib/api/health', () => ({ healthApi: { getHealth: vi.fn() } }))
vi.mock('@/lib/api/maintenance', () => ({
  maintenanceApi: { getStorageStatus: vi.fn(), restartInstance: vi.fn() },
}))

import { fetchJSON } from '@/lib/api/base'
import { healthApi, type HealthResponse, type HealthStorageBlock } from '@/lib/api/health'
import { maintenanceApi } from '@/lib/api/maintenance'
import { reportStorageStateEvent } from '@/lib/api/storageSignal'
import { useAuthStore } from '@/stores/authStore'
import {
  STORAGE_HEALTH_POLL_INTERVAL_MS,
  __resetStorageHealthForTests,
  canMutateStorage,
  resolveStorageHealthState,
  startStorageHealthPolling,
  stopStorageHealthPolling,
  useStorageHealthStore,
} from './storageHealthStore'

const getHealthMock = vi.mocked(healthApi.getHealth)
const getStorageStatusMock = vi.mocked(maintenanceApi.getStorageStatus)
const restartInstanceMock = vi.mocked(maintenanceApi.restartInstance)

const SINCE = '2026-01-01T10:00:00.000Z'
const LAST_OK = '2026-01-01T09:59:00.000Z'

function healthResponse(storage?: HealthStorageBlock, status: string = 'healthy'): HealthResponse {
  return { status, version: '0.13.11', time: '2026-01-01T10:00:00.000Z', storage }
}

/** Деградация без `recovery`: аварийный файловый фоллбек (A1). */
const DEGRADED_STORAGE: HealthStorageBlock = {
  degraded: true,
  backend: 'file-fallback',
  fallbackDir: '/var/synth/data-fallback',
  reason: 'connect ECONNREFUSED 127.0.0.1:5432',
  since: SINCE,
  restartRequired: true,
  autoRecovery: false,
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('storageHealthStore: нормализация режимов', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetStorageHealthForTests()
    useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
  })

  it('нормальный ответ → ok, мутации разрешены', async () => {
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres', state: 'ok' }))
    await useStorageHealthStore.getState().refresh()

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('ok')
    expect(state.backend).toBe('postgres')
    expect(state.recovery).toBe(false)
    expect(canMutateStorage(state.state)).toBe(true)
  })

  it('degraded без recovery → unavailable: причина, since, backend, мутации запрещены', async () => {
    getHealthMock.mockResolvedValue(healthResponse(DEGRADED_STORAGE, 'degraded'))
    await useStorageHealthStore.getState().refresh()

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('unavailable')
    expect(state.reason).toBe('connect ECONNREFUSED 127.0.0.1:5432')
    expect(state.since).toBe(SINCE)
    expect(state.backend).toBe('file-fallback')
    expect(state.fallbackDir).toBe('/var/synth/data-fallback')
    expect(canMutateStorage(state.state)).toBe(false)
  })

  it('storage.recovery → recovery (только чтение)', async () => {
    getHealthMock.mockResolvedValue(
      healthResponse({ ...DEGRADED_STORAGE, recovery: true }, 'degraded'),
    )
    await useStorageHealthStore.getState().refresh()

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('recovery')
    expect(state.recovery).toBe(true)
    expect(canMutateStorage(state.state)).toBe(false)
  })

  it('storage.state=disconnected (живой обрыв БД) → disconnected', async () => {
    getHealthMock.mockResolvedValue(
      healthResponse({ backend: 'postgres', state: 'disconnected', since: SINCE, lastOkAt: LAST_OK }),
    )
    await useStorageHealthStore.getState().refresh()

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('disconnected')
    expect(state.since).toBe(SINCE)
    expect(state.lastOkAt).toBe(LAST_OK)
    // Данные, загруженные ранее, остаются на экране — блокируются только мутации.
    expect(canMutateStorage(state.state)).toBe(false)
  })

  it('неизвестный статус сервера считается нормой (forward-compatibility)', () => {
    expect(resolveStorageHealthState({ status: 'starting', storage: {} })).toBe('ok')
    expect(resolveStorageHealthState(null)).toBe('connecting')
    expect(resolveStorageHealthState({ status: 'healthy' })).toBe('ok')
  })

  it('восстановление сбрасывает причину прошлого режима', async () => {
    getHealthMock.mockResolvedValue(healthResponse(DEGRADED_STORAGE, 'degraded'))
    await useStorageHealthStore.getState().refresh()
    expect(useStorageHealthStore.getState().reason).toBeTruthy()

    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres', state: 'ok' }))
    await useStorageHealthStore.getState().refresh()

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('ok')
    expect(state.reason).toBeUndefined()
    expect(state.since).toBeUndefined()
  })
})

describe('storageHealthStore: сетевой сбой и опрос', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    __resetStorageHealthForTests()
    useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
    setVisibility('visible')
  })

  afterEach(() => {
    stopStorageHealthPolling()
    vi.useRealTimers()
  })

  it('таймаут/нет ответа → connecting (мутации разрешены, работу не блокируем)', async () => {
    getHealthMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await useStorageHealthStore.getState().refresh()

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('connecting')
    expect(canMutateStorage(state.state)).toBe(true)
  })

  it('опрос: снимок обновляется на каждом тике', async () => {
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres', state: 'ok' }))
    startStorageHealthPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(getHealthMock).toHaveBeenCalledTimes(1)
    expect(useStorageHealthStore.getState().state).toBe('ok')

    // БД пропала между тиками — экран узнаёт об этом по опросу.
    getHealthMock.mockResolvedValue(healthResponse(DEGRADED_STORAGE, 'degraded'))
    await vi.advanceTimersByTimeAsync(STORAGE_HEALTH_POLL_INTERVAL_MS)
    expect(getHealthMock).toHaveBeenCalledTimes(2)
    expect(useStorageHealthStore.getState().state).toBe('unavailable')
  })

  it('скрытая вкладка — опрос на паузе; возврат видимости — мгновенный refresh', async () => {
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres', state: 'ok' }))
    startStorageHealthPolling()
    await vi.advanceTimersByTimeAsync(0)
    expect(getHealthMock).toHaveBeenCalledTimes(1)

    setVisibility('hidden')
    await vi.advanceTimersByTimeAsync(STORAGE_HEALTH_POLL_INTERVAL_MS * 3)
    expect(getHealthMock).toHaveBeenCalledTimes(1)

    setVisibility('visible')
    await vi.advanceTimersByTimeAsync(0)
    expect(getHealthMock).toHaveBeenCalledTimes(2)
  })

  it('опрос не стартует для гостя и останавливается при уходе в guest', async () => {
    useAuthStore.setState({ authPhase: 'guest', isAuthenticated: false })
    startStorageHealthPolling()
    await vi.advanceTimersByTimeAsync(STORAGE_HEALTH_POLL_INTERVAL_MS * 2)
    expect(getHealthMock).not.toHaveBeenCalled()

    useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
    await useStorageHealthStore.getState().refresh()
    expect(getHealthMock).toHaveBeenCalledTimes(1)

    stopStorageHealthPolling()
    useAuthStore.setState({ authPhase: 'guest', isAuthenticated: false })
    await vi.advanceTimersByTimeAsync(STORAGE_HEALTH_POLL_INTERVAL_MS * 2)
    expect(getHealthMock).toHaveBeenCalledTimes(1)
  })

  it('single-flight: параллельные refresh не дают двух запросов', async () => {
    let resolveHealth: ((value: HealthResponse) => void) | null = null
    getHealthMock.mockImplementation(
      () => new Promise<HealthResponse>((resolve) => { resolveHealth = resolve }),
    )

    const first = useStorageHealthStore.getState().refresh()
    const second = useStorageHealthStore.getState().refresh()
    expect(getHealthMock).toHaveBeenCalledTimes(1)

    resolveHealth!(healthResponse({ backend: 'postgres' }))
    await Promise.all([first, second])
    expect(useStorageHealthStore.getState().state).toBe('ok')
  })
})

describe('storageHealthStore: сигналы события и 503', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    __resetStorageHealthForTests()
    useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
    setVisibility('visible')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('событие storage.state обновляет режим мгновенно (не дожидаясь тика)', async () => {
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres', state: 'ok' }))
    await useStorageHealthStore.getState().refresh()
    expect(useStorageHealthStore.getState().state).toBe('ok')

    // Подтверждающий refresh уже отвечает «обрыв», но событие должно примениться
    // **сразу** — до того, как ответ на refresh придёт.
    getHealthMock.mockReturnValue(new Promise<HealthResponse>(() => {}))
    reportStorageStateEvent({ state: 'disconnected', reason: 'connection terminated', since: SINCE, lastOkAt: LAST_OK })

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('disconnected')
    expect(state.reason).toBe('connection terminated')
    expect(state.since).toBe(SINCE)
    // Событие подтверждается снимком `/health` (payload не несёт backend/fallbackDir).
    expect(getHealthMock).toHaveBeenCalledTimes(2)
  })

  it('событие storage.state с recovery ставит режим восстановления', async () => {
    getHealthMock.mockReturnValue(new Promise<HealthResponse>(() => {}))
    reportStorageStateEvent({ recovery: true, reason: 'degraded', since: SINCE })
    expect(useStorageHealthStore.getState().state).toBe('recovery')
    expect(useStorageHealthStore.getState().recovery).toBe(true)
  })

  it('событие storage.state ok возвращает норму и снимает причину', async () => {
    getHealthMock.mockReturnValue(new Promise<HealthResponse>(() => {}))
    reportStorageStateEvent({ state: 'disconnected', reason: 'broken', since: SINCE })
    reportStorageStateEvent({ state: 'ok', lastOkAt: LAST_OK })

    const state = useStorageHealthStore.getState()
    expect(state.state).toBe('ok')
    expect(state.reason).toBeUndefined()
    expect(canMutateStorage(state.state)).toBe(true)
  })

  it('неизвестное состояние в событии ничего не ломает', async () => {
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres' }))
    await useStorageHealthStore.getState().refresh()
    reportStorageStateEvent({ state: 'quarantined' })
    expect(useStorageHealthStore.getState().state).toBe('ok')
  })

  it('503 STORAGE_DEGRADED_READONLY при отправке сообщения → немедленный refresh стора', async () => {
    // До мутации состояние нормальное: оверлея нет.
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres', state: 'ok' }))
    await useStorageHealthStore.getState().refresh()
    expect(useStorageHealthStore.getState().state).toBe('ok')
    getHealthMock.mockClear()

    // Общий HTTP-фуннель получает 503 от guard'а деградированного хранилища.
    getHealthMock.mockResolvedValue(healthResponse(DEGRADED_STORAGE, 'degraded'))
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'STORAGE_DEGRADED_READONLY', message: 'read-only' } }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      fetchJSON('/api/v2/sessions/s1/prompt', { method: 'POST', body: '{}' }),
    ).rejects.toThrow(/read-only/)

    await vi.advanceTimersByTimeAsync(0)
    expect(getHealthMock).toHaveBeenCalled()
    expect(useStorageHealthStore.getState().state).toBe('unavailable')
  })

  it('503 с не-STORAGE кодом не трогает состояние хранилища', async () => {
    getHealthMock.mockResolvedValue(healthResponse({ backend: 'postgres' }))
    await useStorageHealthStore.getState().refresh()
    getHealthMock.mockClear()

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'PROVIDER_DISABLED', message: 'nope' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    await expect(fetchJSON('/api/v2/sessions/s1/prompt', { method: 'POST', body: '{}' })).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    expect(getHealthMock).not.toHaveBeenCalled()
  })
})

describe('storageHealthStore: действия в оверлее', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetStorageHealthForTests()
    useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
  })

  it('«Проверить соединение» отдаёт latency и hint сервера', async () => {
    getStorageStatusMock.mockResolvedValue({
      status: 'degraded',
      degraded: true,
      recovery: {
        autoRecovery: false,
        restartRequired: true,
        hint: 'поднимите БД и перезапустите сервис',
        connection: { ok: true, latencyMs: 12 },
      },
    })

    const result = await useStorageHealthStore.getState().probeConnection()
    expect(result).toEqual({
      ok: true,
      latencyMs: 12,
      error: undefined,
      hint: 'поднимите БД и перезапустите сервис',
    })
    expect(useStorageHealthStore.getState().probe?.ok).toBe(true)
    expect(useStorageHealthStore.getState().probing).toBe(false)
  })

  it('«Проверить соединение»: нормальное хранилище считается доступным', async () => {
    getStorageStatusMock.mockResolvedValue({ status: 'healthy', degraded: false })
    const result = await useStorageHealthStore.getState().probeConnection()
    expect(result?.ok).toBe(true)
  })

  it('«Проверить соединение»: ошибка запроса не бросается, а показывается', async () => {
    getStorageStatusMock.mockRejectedValue(new Error('socket hang up'))
    const result = await useStorageHealthStore.getState().probeConnection()
    expect(result).toEqual({ ok: false, error: 'socket hang up' })
    expect(useStorageHealthStore.getState().probing).toBe(false)
  })

  it('«Перезапустить инстанс» помечает запрос принятым', async () => {
    restartInstanceMock.mockResolvedValue({
      status: 'restarting',
      restartId: 'rst_1',
      mode: 'supervisor',
      startedAt: SINCE,
    })
    const response = await useStorageHealthStore.getState().requestRestart()
    expect(response?.restartId).toBe('rst_1')
    expect(useStorageHealthStore.getState().restartRequested).toBe(true)
    expect(useStorageHealthStore.getState().restarting).toBe(false)
  })

  it('«Перезапустить инстанс»: отказ сервера пробрасывается вызывающему', async () => {
    restartInstanceMock.mockRejectedValue(new Error('restart disabled'))
    await expect(useStorageHealthStore.getState().requestRestart()).rejects.toThrow('restart disabled')
    expect(useStorageHealthStore.getState().restarting).toBe(false)
  })

  it('сворачивание/показ оверлея recovery', () => {
    useStorageHealthStore.getState().dismissRecoveryOverlay()
    expect(useStorageHealthStore.getState().recoveryOverlayDismissed).toBe(true)
    useStorageHealthStore.getState().showRecoveryOverlay()
    expect(useStorageHealthStore.getState().recoveryOverlayDismissed).toBe(false)
  })
})
