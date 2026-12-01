// updatesApplyStore: состояние установки обновления живёт вне компонента.
//
// Баг, ради которого появился стор: «Обновление, запущенное из UI, прерывается
// при переходе в другой раздел настроек» — карточка размонтировалась, её
// cleanup звал `abort()` и вместе с SSE умирал `npm install -g`. Теперь
// подписка принадлежит стору: обрыв потока при идущей установке состояние **не**
// сбрасывает, а `resume()` догоняет прогресс через `GET /updates/apply/status`
// и переподписывается на `GET /updates/apply/stream` (подписка ≠ запуск, D3).
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'

import { synthApi } from '@/lib/api/synthApi'
import {
  updatesApi,
  type UpdateApplySnapshot,
  type UpdateDoneEvent,
} from '@/lib/api/updates'
import { restartObserved, useUpdatesApplyStore } from './updatesApplyStore'

vi.mock('@/lib/appShell', () => ({ reloadAppShell: vi.fn(async () => undefined) }))

const IDLE: UpdateApplySnapshot = { state: 'idle', lines: [] }

const START_EVENT = {
  type: 'start' as const,
  message: 'Установка @itphx/synth@0.20.0...',
  version: '0.20.0',
  channel: 'stable' as const,
  registry: 'https://registry.npmjs.org',
  command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
  npmVersion: '10.9.0',
}

/**
 * Шапка лога, как её отдаёт сервер в `lines`/кадре `snapshot` (клиент её не
 * реконструирует): сообщение операции + `$ argv npm`.
 */
const HEADER = [
  'Установка @itphx/synth@0.20.0 (канал stable, реестр https://registry.npmjs.org)...',
  '$ npm install -g @itphx/synth@0.20.0 --prefer-online (npm 10.9.0)',
]

let applyMock: MockInstance
let streamMock: MockInstance
let statusMock: MockInstance
let cancelMock: MockInstance
let healthMock: MockInstance

beforeEach(() => {
  vi.clearAllMocks()
  useUpdatesApplyStore.getState().reset()
  useUpdatesApplyStore.getState().setReloadHandler(null)
  applyMock = vi
    .spyOn(updatesApi, 'applyUpdate')
    .mockImplementation(async () => undefined)
  streamMock = vi
    .spyOn(updatesApi, 'subscribeApply')
    .mockImplementation(async () => undefined)
  statusMock = vi.spyOn(updatesApi, 'getApplyStatus').mockResolvedValue(IDLE)
  cancelMock = vi.spyOn(updatesApi, 'cancelApply').mockResolvedValue(IDLE)
  healthMock = vi.spyOn(synthApi, 'getHealth').mockResolvedValue({
    status: 'ok',
    version: '0.19.0',
    time: '2026-11-11T10:00:00.000Z',
    startedAt: '2026-11-11T09:00:00.000Z',
  })
})

afterEach(() => {
  useUpdatesApplyStore.getState().reset()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('updatesApplyStore (ADR-133)', () => {
  it('startApply: состояние и лог собираются из событий потока', async () => {
    applyMock.mockImplementation(async (_input, onEvent) => {
      onEvent(START_EVENT)
      // Лог серверный: шапка приходит в `lines` кадра `snapshot`.
      onEvent({ type: 'snapshot', lines: [...HEADER] })
      onEvent({ type: 'progress', data: 'added 1 package' })
      onEvent({ type: 'stderr', data: 'npm warn deprecated' })
      onEvent({
        type: 'done',
        version: '0.20.0',
        restartScheduled: false,
        message: 'installed',
      } satisfies UpdateDoneEvent)
    })

    await useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.20.0', channel: 'stable', restart: false })

    const state = useUpdatesApplyStore.getState()
    expect(state.state).toBe('done')
    expect(state.done).toEqual({
      type: 'done',
      version: '0.20.0',
      restartScheduled: false,
      message: 'installed',
    })
    expect(state.lines).toEqual([
      ...HEADER,
      'added 1 package',
      'npm warn deprecated',
    ])
    expect(state.version).toBe('0.20.0')
    expect(state.channel).toBe('stable')
    expect(applyMock).toHaveBeenCalledTimes(1)
    // Подписка идёт с сигналом стора (не компонента).
    const [, , signal] = applyMock.mock.calls[0]!
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  it('второй startApply при идущей установке второй npm не запускает', async () => {
    let release: (() => void) | undefined
    applyMock.mockImplementation(
      (_input, onEvent) =>
        new Promise<void>((resolve) => {
          onEvent(START_EVENT)
          release = resolve
        }),
    )

    void useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.20.0', channel: 'stable', restart: false })
    await vi.waitFor(() => expect(useUpdatesApplyStore.getState().state).toBe('running'))

    await useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.21.0', channel: 'stable', restart: false })
    expect(applyMock).toHaveBeenCalledTimes(1)
    expect(useUpdatesApplyStore.getState().version).toBe('0.20.0')

    release?.()
  })

  it('обрыв потока (сеть) при идущей установке не сбрасывает состояние', async () => {
    applyMock.mockImplementation(async (_input, onEvent) => {
      onEvent(START_EVENT)
      onEvent({ type: 'snapshot', lines: [...HEADER] })
      throw new TypeError('network error')
    })

    await useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.20.0', channel: 'stable', restart: false })

    const state = useUpdatesApplyStore.getState()
    // Установка идёт на сервере: подписка — не операция.
    expect(state.state).toBe('running')
    expect(state.errorKind).toBeNull()
    // Лог сервера (шапка) уже получен — обрыв подписки его не теряет.
    expect(state.lines).toEqual([...HEADER])
  })

  it('409 UPDATE_UNSUPPORTED — причина сохранена, состояние возвращается в idle', async () => {
    applyMock.mockRejectedValue(
      Object.assign(new Error('instance is managed by Kubernetes'), {
        status: 409,
        code: 'UPDATE_UNSUPPORTED',
      }),
    )

    await useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.20.0', channel: 'stable', restart: false })

    const state = useUpdatesApplyStore.getState()
    expect(state.unsupportedReason).toBe('instance is managed by Kubernetes')
    expect(state.state).toBe('idle')
    expect(state.errorKind).toBeNull()
  })

  it('cancelApply: явный эндпоинт отмены, состояние cancelled', async () => {
    applyMock.mockImplementation(
      (_input, onEvent) =>
        new Promise<void>(() => {
          onEvent(START_EVENT)
        }),
    )
    cancelMock.mockResolvedValue({
      state: 'cancelled',
      lines: [],
      message: 'Установка отменена',
    })

    void useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.20.0', channel: 'stable', restart: false })
    await vi.waitFor(() => expect(useUpdatesApplyStore.getState().state).toBe('running'))

    await useUpdatesApplyStore.getState().cancelApply()

    const state = useUpdatesApplyStore.getState()
    expect(cancelMock).toHaveBeenCalledTimes(1)
    expect(state.state).toBe('cancelled')
    expect(state.errorKind).toBe('cancelled')
  })

  it('resume: снапшот + переподписка; при живой подписке переподключается', async () => {
    statusMock.mockResolvedValue({
      state: 'running',
      version: '0.20.0',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
      lines: ['added 1 package'],
    })
    const signals: AbortSignal[] = []
    let release: (() => void) | undefined
    streamMock.mockImplementation((_onEvent: unknown, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<void>((resolve) => {
        release = resolve
      })
    })

    void useUpdatesApplyStore.getState().resume({})
    await vi.waitFor(() => expect(streamMock).toHaveBeenCalledTimes(1))

    const state = useUpdatesApplyStore.getState()
    expect(state.state).toBe('running')
    expect(state.lines).toEqual(['added 1 package'])

    // Повторный вход в раздел: поток мог умереть тихо (прокси/сеть), поэтому
    // подписка пересоздаётся, а старый поток гасится (без двух живых потоков).
    void useUpdatesApplyStore.getState().resume({})
    await vi.waitFor(async () => expect(statusMock).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(streamMock).toHaveBeenCalledTimes(2))
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)
    // Лог не потерян: снапшот из новой подписки остаётся в сторе.
    expect(useUpdatesApplyStore.getState().lines).toEqual(['added 1 package'])

    release?.()
  })

  it('D3: resume подписывается на GET /apply/stream, POST /apply (запуск) не зовётся', async () => {
    statusMock.mockResolvedValue({
      state: 'running',
      version: '0.20.0',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      lines: [],
    })

    await useUpdatesApplyStore.getState().resume({})

    // Подписка ≠ запуск: догон идёт потоком-подпиской, второй npm невозможен.
    expect(streamMock).toHaveBeenCalledTimes(1)
    expect(applyMock).not.toHaveBeenCalled()
    // Сигнал принадлежит стору (обрыв подписки установку не трогает).
    const [, signal] = streamMock.mock.calls[0]!
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  it('D2: терминальный снапшот не выглядит свежей ошибкой', async () => {
    statusMock.mockResolvedValueOnce({
      state: 'cancelled',
      version: '0.20.0',
      channel: 'stable',
      message: 'Установка отменена',
      lines: ['added 1 package'],
    })
    await useUpdatesApplyStore.getState().resume({})
    let state = useUpdatesApplyStore.getState()
    expect(state.state).toBe('cancelled')
    expect(state.errorKind).toBeNull()
    expect(state.error).toBeNull()

    statusMock.mockResolvedValueOnce({
      state: 'error',
      version: '0.20.0',
      channel: 'stable',
      error: 'ETARGET',
      message: 'ETARGET',
      lines: [],
    })
    await useUpdatesApplyStore.getState().resume({})
    state = useUpdatesApplyStore.getState()
    expect(state.state).toBe('error')
    expect(state.errorKind).toBeNull()
    expect(state.error).toBeNull()
    // Живой поток по-прежнему поднимает ошибку.
    expect(streamMock).not.toHaveBeenCalled()
  })

  it('D2: живой кадр error и живая отмена поднимают алерт (поведение прежнее)', async () => {
    applyMock.mockImplementation(async (_input, onEvent) => {
      onEvent(START_EVENT)
      onEvent({ type: 'error', message: 'npm ERR! ETARGET' })
    })
    await useUpdatesApplyStore
      .getState()
      .startApply({ version: '0.20.0', channel: 'stable', restart: false })

    let state = useUpdatesApplyStore.getState()
    expect(state.state).toBe('error')
    expect(state.errorKind).toBe('apply')
    expect(state.error).toBe('npm ERR! ETARGET')

    cancelMock.mockResolvedValue({ state: 'cancelled', lines: [], message: 'Установка отменена' })
    await useUpdatesApplyStore.getState().cancelApply()
    state = useUpdatesApplyStore.getState()
    expect(state.errorKind).toBe('cancelled')
  })

  it('resume на завершённой установке не подписывается заново', async () => {
    statusMock.mockResolvedValue({
      state: 'done',
      version: '0.20.0',
      channel: 'stable',
      restartScheduled: false,
      message: 'installed',
      lines: ['added 1 package'],
    })

    await useUpdatesApplyStore.getState().resume({})

    expect(applyMock).not.toHaveBeenCalled()
    expect(useUpdatesApplyStore.getState().state).toBe('done')
    expect(useUpdatesApplyStore.getState().done?.version).toBe('0.20.0')
  })

  /**
   * Баг владельца: «прогресс пропадает при переходе в другой раздел, после F5
   * появляется». Раньше `start` в догоне очищал лог (`lines: []`), и если
   * накопленные строки не доехали, лог оставался пустым до перезагрузки.
   */
  describe('догон прогресса: start не очищает лог, snapshot его заменяет', () => {
    /** Снапшот идущей операции: лог сервера вместе с шапкой. */
    const RUNNING_SNAPSHOT: UpdateApplySnapshot = {
      state: 'running',
      version: '0.20.0',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
      lines: [...HEADER, 'added 1 package'],
    }

    it('start из догона не очищает лог и не дублирует шапку', async () => {
      statusMock.mockResolvedValue(RUNNING_SNAPSHOT)
      // Догон: только `start` (без снапшота) — лог не должен обнулиться.
      streamMock.mockImplementation(async (onEvent) => {
        onEvent({
          type: 'start',
          message: 'Установка @itphx/synth@0.20.0...',
          version: '0.20.0',
          channel: 'stable',
          registry: 'https://registry.npmjs.org',
          command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
        })
      })

      await useUpdatesApplyStore.getState().resume({})

      const state = useUpdatesApplyStore.getState()
      expect(state.state).toBe('running')
      // Лог = `lines` сервера (шапка уже в нём); клиент шапку не дописывает.
      expect(state.lines).toEqual([...HEADER, 'added 1 package'])
      expect(state.command).toBe('npm install -g @itphx/synth@0.20.0 --prefer-online')
    })

    it('snapshot заменяет лог целиком, live-строки идут после', async () => {
      statusMock.mockResolvedValue({ ...RUNNING_SNAPSHOT, lines: [...HEADER, 'stale'] })
      streamMock.mockImplementation(async (onEvent) => {
        onEvent({ type: 'start', version: '0.20.0', channel: 'stable' })
        onEvent({
          type: 'snapshot',
          lines: [...HEADER, 'added 1 package', 'added 2 packages'],
        })
        onEvent({ type: 'progress', data: 'added 3 packages' })
      })

      await useUpdatesApplyStore.getState().resume({})

      expect(useUpdatesApplyStore.getState().lines).toEqual([
        ...HEADER,
        'added 1 package',
        'added 2 packages',
        'added 3 packages',
      ])
    })

    it('пустой snapshot очищает лог (операция только началась)', async () => {
      statusMock.mockResolvedValue(RUNNING_SNAPSHOT)
      streamMock.mockImplementation(async (onEvent) => {
        onEvent({ type: 'start', version: '0.20.0', channel: 'stable' })
        onEvent({ type: 'snapshot', lines: [] })
      })

      await useUpdatesApplyStore.getState().resume({})

      expect(useUpdatesApplyStore.getState().lines).toEqual([])
    })

    /**
     * Баг владельца: «в логе обновления вообще ничего не отображается». Клиент
     * собирал шапку из кадра `start`, а первый же кадр `snapshot` (на старте он
     * пуст — npm ещё ничего не вывел) заменял лог целиком. Теперь шапка — часть
     * серверного `lines`, и после `start` + `snapshot` лог не пуст.
     */
    it('собственный запуск: `start` + `snapshot` с шапкой → лог не пуст', async () => {
      applyMock.mockImplementation(async (_input, onEvent) => {
        onEvent(START_EVENT)
        // Клиент больше не реконструирует шапку: сразу после `start` лог пуст.
        expect(useUpdatesApplyStore.getState().lines).toEqual([])
        onEvent({ type: 'snapshot', lines: [...HEADER] })
      })

      await useUpdatesApplyStore
        .getState()
        .startApply({ version: '0.20.0', channel: 'stable', restart: false })

      expect(useUpdatesApplyStore.getState().lines).toEqual([...HEADER])
    })

    it('собственный запуск: `start` без `snapshot` лог не наполняет', async () => {
      applyMock.mockImplementation(async (_input, onEvent) => {
        onEvent(START_EVENT)
      })

      await useUpdatesApplyStore
        .getState()
        .startApply({ version: '0.20.0', channel: 'stable', restart: false })

      const state = useUpdatesApplyStore.getState()
      // Метаданные из `start` есть, лог — нет (его источник — только `lines`).
      expect(state.state).toBe('running')
      expect(state.command).toBe('npm install -g @itphx/synth@0.20.0 --prefer-online')
      expect(state.npmVersion).toBe('10.9.0')
      expect(state.lines).toEqual([])
    })
  })

  it('установка из этой же вкладки: baseline прочитан до ожидания — поведение прежнее', async () => {
    vi.useFakeTimers()
    const reload = vi.fn()
    useUpdatesApplyStore.getState().setReloadHandler(reload)
    // Baseline читается `startApply` до запуска установки.
    healthMock.mockResolvedValueOnce({
      status: 'ok',
      version: '0.19.0',
      time: '2026-11-11T10:00:00.000Z',
      startedAt: '2026-11-11T09:00:00.000Z',
    })
    healthMock.mockResolvedValue({
      status: 'ok',
      version: '0.20.0',
      time: '2026-11-11T10:05:00.000Z',
      startedAt: '2026-11-11T10:05:00.000Z',
    })
    applyMock.mockImplementation(async (_input, onEvent) => {
      onEvent({
        type: 'done',
        version: '0.20.0',
        restartScheduled: true,
        message: 'installed',
      } satisfies UpdateDoneEvent)
    })

    await useUpdatesApplyStore
      .getState()
      .startApply(
        { version: '0.20.0', channel: 'stable', restart: true },
        { pollIntervalMs: 10, restartTimeoutMs: 1_000 },
      )
    expect(useUpdatesApplyStore.getState().waitingRestart).toBe(true)
    // База уже прочитана: дополнительного чтения `/health` перед ожиданием нет.
    expect(healthMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(20)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('таймаут ожидания рестарта — оверлей снят, ошибка restartTimeout', async () => {
    vi.useFakeTimers()
    applyMock.mockImplementation(async (_input, onEvent) => {
      onEvent({
        type: 'done',
        version: '0.20.0',
        restartScheduled: true,
        message: 'installed',
      } satisfies UpdateDoneEvent)
    })

    await useUpdatesApplyStore
      .getState()
      .startApply(
        { version: '0.20.0', channel: 'stable', restart: true },
        { pollIntervalMs: 10, restartTimeoutMs: 30 },
      )

    await vi.advanceTimersByTimeAsync(60)
    const state = useUpdatesApplyStore.getState()
    expect(state.waitingRestart).toBe(false)
    expect(state.errorKind).toBe('restartTimeout')
  })

  /**
   * D5: `resume()` на восстановленном `done` с `restartScheduled:true` больше не
   * зовёт `waitForRestart` с пустой базой — иначе первый же ответ `/health`
   * считался «сменой пары» и вкладка перезагружалась до реального рестарта.
   */
  describe('D5: восстановленный done с рестартом и /health', () => {
    const OLD_HEALTH = {
      status: 'ok',
      version: '0.19.0',
      time: '2026-11-11T10:00:00.000Z',
      startedAt: '2026-11-11T09:00:00.000Z',
    }
    const NEW_HEALTH = {
      status: 'ok',
      version: '0.20.0',
      time: '2026-11-11T10:05:00.000Z',
      startedAt: '2026-11-11T10:05:00.000Z',
    }

    /** Снапшот завершённой установки с запрошенным рестартом. */
    const doneSnapshot = (version: string): UpdateApplySnapshot => ({
      state: 'done',
      version,
      channel: 'stable',
      restartScheduled: true,
      message: 'installed',
      lines: ['added 1 package'],
    })

    it('`/health` не менялся — перезагрузки нет', async () => {
      vi.useFakeTimers()
      const reload = vi.fn()
      useUpdatesApplyStore.getState().setReloadHandler(reload)
      statusMock.mockResolvedValue(doneSnapshot('0.20.0'))
      // Рестарт ещё не произошёл: пара `(startedAt, version)` та же.
      healthMock.mockResolvedValue(OLD_HEALTH)

      // Ожидание внутри resume (сканирует /health с fake timers) — сначала
      // прогоняем время, потом дожидаемся самого промиса.
      const resuming = useUpdatesApplyStore
        .getState()
        .resume({ pollIntervalMs: 10, restartTimeoutMs: 40 })
      await vi.advanceTimersByTimeAsync(120)
      await resuming

      expect(healthMock).toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
      // Ожидание завершилось таймаутом: «перезагрузки не было» — не случайность.
      expect(useUpdatesApplyStore.getState().waitingRestart).toBe(false)
      expect(useUpdatesApplyStore.getState().errorKind).toBe('restartTimeout')
    })

    it('`/health` уже отдаёт версию установки — рестарт применён, перезагрузки нет', async () => {
      vi.useFakeTimers()
      const reload = vi.fn()
      useUpdatesApplyStore.getState().setReloadHandler(reload)
      statusMock.mockResolvedValue(doneSnapshot('0.20.0'))
      healthMock.mockResolvedValue(NEW_HEALTH)

      await useUpdatesApplyStore.getState().resume({ pollIntervalMs: 10, restartTimeoutMs: 40 })
      await vi.advanceTimersByTimeAsync(120)

      const state = useUpdatesApplyStore.getState()
      expect(state.restartApplied).toBe(true)
      expect(state.waitingRestart).toBe(false)
      expect(state.errorKind).toBeNull()
      // Старая вкладка живёт со старым бандлом: перезагрузка — по действию пользователя.
      expect(reload).not.toHaveBeenCalled()
      // Авто-ожидание не запускалось вовсе — `/health` прочитан один раз (сверка).
      expect(healthMock).toHaveBeenCalledTimes(1)
    })

    it('пара `(startedAt, version)` сменилась — перезагрузка ровно один раз', async () => {
      vi.useFakeTimers()
      const reload = vi.fn()
      useUpdatesApplyStore.getState().setReloadHandler(reload)
      statusMock.mockResolvedValue(doneSnapshot('0.20.0'))
      healthMock.mockResolvedValueOnce(OLD_HEALTH).mockResolvedValue(NEW_HEALTH)

      const resuming = useUpdatesApplyStore
        .getState()
        .resume({ pollIntervalMs: 10, restartTimeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(20)
      await resuming

      expect(reload).toHaveBeenCalledTimes(1)
      // Повторный вход в раздел уже ничего не перезагружает.
      await useUpdatesApplyStore.getState().resume({ pollIntervalMs: 10, restartTimeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(200)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('пустая база не считается сменой пары (ожидание без перезагрузки)', async () => {
      vi.useFakeTimers()
      const reload = vi.fn()
      useUpdatesApplyStore.getState().setReloadHandler(reload)
      healthMock.mockResolvedValue(NEW_HEALTH)

      const waiting = useUpdatesApplyStore
        .getState()
        .waitForRestart({}, { pollIntervalMs: 10, restartTimeoutMs: 40 })
      await vi.advanceTimersByTimeAsync(120)
      await waiting

      expect(reload).not.toHaveBeenCalled()
      expect(useUpdatesApplyStore.getState().errorKind).toBe('restartTimeout')
    })

    /**
     * Живой `done` после догона (`resume()` подписался на поток, базы запуска в
     * этой вкладке нет) — именно этот путь раньше звал `waitForRestart({})` и
     * перезагружал вкладку на первом же ответе `/health`, до реального рестарта.
     */
    const attachStreamWithDone = (): void => {
      statusMock.mockResolvedValue({
        state: 'running',
        version: '0.20.0',
        channel: 'stable',
        registry: 'https://registry.npmjs.org',
        lines: [],
      })
      streamMock.mockImplementation(
        async (onEvent: Parameters<typeof updatesApi.subscribeApply>[0]) => {
          onEvent({ type: 'start', version: '0.20.0', channel: 'stable' })
          onEvent({
            type: 'done',
            version: '0.20.0',
            restartScheduled: true,
            message: 'installed',
          })
        },
      )
    }

    it('живой done после догона, `/health` не менялся — перезагрузки нет', async () => {
      vi.useFakeTimers()
      const reload = vi.fn()
      useUpdatesApplyStore.getState().setReloadHandler(reload)
      attachStreamWithDone()
      // Инстанс ещё не перезапустился: версия/старт прежние.
      healthMock.mockResolvedValue(OLD_HEALTH)

      await useUpdatesApplyStore.getState().resume({ pollIntervalMs: 10, restartTimeoutMs: 40 })
      await vi.advanceTimersByTimeAsync(120)

      // База взята из `/health` до ожидания — первый ответ не считается сменой.
      expect(healthMock).toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
      expect(useUpdatesApplyStore.getState().errorKind).toBe('restartTimeout')
    })

    it('живой done после догона: пара сменилась — перезагрузка один раз', async () => {
      vi.useFakeTimers()
      const reload = vi.fn()
      useUpdatesApplyStore.getState().setReloadHandler(reload)
      attachStreamWithDone()
      // Первое чтение — база до рестарта, дальше процесс уже новый.
      healthMock.mockResolvedValueOnce(OLD_HEALTH).mockResolvedValue(NEW_HEALTH)

      await useUpdatesApplyStore.getState().resume({ pollIntervalMs: 10, restartTimeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(20)

      expect(reload).toHaveBeenCalledTimes(1)
    })
  })

  /**
   * D5 (предикат): сравниваются только известные поля базы, и хотя бы одно
   * должно быть известно — иначе `'' !== '2026-…'` даёт ложный «перезапуск».
   */
  describe('restartObserved', () => {
    it('пустая база изменением не считается', () => {
      expect(restartObserved({}, { startedAt: '2026-11-11T10:05:00.000Z', version: '0.20.0' })).toBe(
        false,
      )
    })

    it('известное поле сравнивается, неизвестное игнорируется', () => {
      expect(restartObserved({ version: '0.19.0' }, { startedAt: '2026-11-11T09:00:00.000Z', version: '0.20.0' })).toBe(
        true,
      )
      expect(restartObserved({ version: '0.19.0' }, { startedAt: '2026-11-11T10:05:00.000Z', version: '0.19.0' })).toBe(
        false,
      )
      expect(
        restartObserved(
          { startedAt: '2026-11-11T09:00:00.000Z' },
          { startedAt: '2026-11-11T10:05:00.000Z', version: '0.19.0' },
        ),
      ).toBe(true)
    })

    it('отсутствие поля в ответе /health изменением не считается', () => {
      expect(restartObserved({ version: '0.19.0' }, {})).toBe(false)
      expect(restartObserved({ startedAt: '2026-11-11T09:00:00.000Z' }, { version: '0.20.0' })).toBe(
        false,
      )
    })
  })
})
