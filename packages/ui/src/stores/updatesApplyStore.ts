// updatesApplyStore: состояние установки обновления (ADR-133).
//
// Установка — **фоновая серверная операция**: подписка (SSE) живёт в модуле
// стора, а не в компоненте. Уход из раздела настроек размонтирует карточку, но
// не рвёт установку: `AbortController` принадлежит стору, состояние и хвост
// вывода хранятся здесь, а при возврате `resume()` перечитывает снапшот (`GET
// /updates/apply/status`) и, если операция ещё идёт, переподписывается на
// `GET /updates/apply/stream` — **подписка ≠ запуск**, поэтому гонка «снапшот
// сказал `running`, операция уже завершилась» не стоит второго `npm install`.
//
// Восстановленный снапшот не выдаёт себя за свежее событие: терминальные
// `error`/`cancelled` из снапшота не поднимают алерт «только что упало»
// (`errorKind` остаётся `null`) — так показываются только живые события
// текущей вкладки. Блокировка кнопки «Обновить» привязана к конкретной версии
// (`done.version === pendingUpdate.version`), а не к факту «есть done».
//
// Прогресс при возврате в раздел: переподписка **всегда** (старый поток мог
// умереть тихо — прокси, сеть, таймаут — без события и без `abort`), а лог
// восстанавливается **одним** кадром `snapshot` с накопленным логом сервера (он
// заменяет лог целиком, без дублей с live). Лог **полностью серверный**: шапку
// (сообщение операции + `$ argv npm`) сервер кладёт в те же `lines`, поэтому
// клиент не реконструирует её ни из `start`, ни при собственном запуске. Поэтому
// `start` лог и не очищает: сброс делает только `startApply` (`IDLE_PATCH`).
//
// Отмена — только явная (`cancelApply()` → `POST /updates/apply/cancel`).
// Ожидание рестарта инстанса (`waitForRestart`) тоже живёт здесь, чтобы переход
// по разделам не терял оверлей «перезапускается…».
//
// Перезагрузка страницы — только по **реальной** смене пары `(startedAt, version)`
// из `/health` относительно известной базы: восстановленный снапшот `done`
// сначала сверяется с `/health` (совпала версия — рестарт уже применён, ждать и
// перезагружать нечего), а отсутствие базы изменением не считается — иначе
// первый же успешный ответ `/health` давал мгновенный `reload` до рестарта (D5).

import { create } from 'zustand'
import { SYNTH_VERSION } from '@itphx/synth-shared/version'

import { synthApi } from '@/lib/api/synthApi'
import { reloadAppShell } from '@/lib/appShell'
import {
  isUpdateUnsupported,
  updateErrorMessage,
  updateErrorStatus,
  updatesApi,
  type ApplyUpdateInput,
  type ResolvedUpdateChannel,
  type UpdateApplyEvent,
  type UpdateApplySnapshot,
  type UpdateApplyState,
  type UpdateDoneEvent,
} from '@/lib/api/updates'

/** Интервал опроса `/health` после перезапуска (мс). */
export const UPDATE_RESTART_POLL_INTERVAL_MS = 1000
/** Таймаут ожидания нового `(startedAt, version)` (мс). */
export const UPDATE_RESTART_TIMEOUT_MS = 90_000
/** Сколько строк прогресса установки хранится в памяти (как на сервере). */
export const UPDATE_PROGRESS_MAX_LINES = 200

/** Пара `(startedAt, version)` из `/health` — база для детекта перезапуска. */
export interface HealthBaseline {
  startedAt?: string
  version?: string
}

/** Параметры ожидания рестарта (тесты подменяют интервал и таймаут). */
export interface ApplyWaitOptions {
  pollIntervalMs?: number
  restartTimeoutMs?: number
}

/**
 * Вид ошибки установки: карточка переводит его в локализованный текст
 * (`admin.updates.*`), стор i18n не трогает.
 */
export type UpdateApplyErrorKind = 'apply' | 'cancelled' | 'restartTimeout' | 'restart'

export interface UpdatesApplyStore {
  /** Состояние операции на сервере. */
  state: UpdateApplyState
  /**
   * Лог установки как его отдаёт сервер (шапка + вывод npm): догоняется кадром
   * `snapshot` и live-событиями; клиент его не реконструирует.
   */
  lines: string[]
  version: string | null
  channel: ResolvedUpdateChannel | null
  command: string | null
  npmVersion: string | null
  restartScheduled: boolean
  message: string | null
  /** Текст ошибки как его отдал сервер (локализуется в карточке). */
  error: string | null
  errorKind: UpdateApplyErrorKind | null
  /** Самообновление недоступно в этом окружении (409 `UPDATE_UNSUPPORTED`). */
  unsupportedReason: string | null
  startedAt: string | null
  /** Идёт ожидание перезапуска инстанса (оверлей). */
  waitingRestart: boolean
  /**
   * Рестарт после установки уже применён: восстановленный `done` с
   * `restartScheduled:true`, а `/health` уже отдаёт установленную версию.
   * Ожидания и авто-перезагрузки нет — перезагрузка по действию пользователя
   * (D5: иначе вкладка перезагружалась мгновенно, до реального рестарта).
   */
  restartApplied: boolean
  /** Готовое событие `done` (установка успешно завершена). */
  done: UpdateDoneEvent | null

  /** Перечитать снапшот установки (без подписки). */
  refresh: () => Promise<UpdateApplySnapshot | null>
  /**
   * Догон после монтирования карточки: снапшот + подписка на `GET
   * /updates/apply/stream`, если установка идёт (подписка не запускает npm).
   * Живая подписка **пересоздаётся** (`controller?.abort()` + новый поток):
   * старый поток мог умереть тихо, и тогда лог замирал; снапшот-кадр нового
   * потока восстанавливает его целиком, поэтому дублей нет.
   * Восстановленный `done` с `restartScheduled:true` сверяется с `/health`:
   * совпала версия — рестарт применён (`restartApplied`, без перезагрузки),
   * иначе ожидание идёт от только что прочитанной пары (D5).
   */
  resume: (opts?: ApplyWaitOptions) => Promise<void>
  /** Запустить установку (второй npm при идущей операции не стартует). */
  startApply: (input: ApplyUpdateInput, opts?: ApplyWaitOptions & { baseline?: HealthBaseline }) => Promise<void>
  /** Явная отмена установки на сервере. */
  cancelApply: () => Promise<void>
  /**
   * Ожидание смены `(startedAt, version)` в `/health` и перезагрузка страницы.
   * Сравниваются только известные поля базы, и хотя бы одно должно быть
   * известно: пустая база не даёт мгновенного reload (D5).
   */
  waitForRestart: (baseline?: HealthBaseline, opts?: ApplyWaitOptions) => Promise<void>
  /** Показать ошибку (например провал ручного перезапуска). */
  setError: (kind: UpdateApplyErrorKind, error?: string | null) => void
  /** Снять ошибку (перед новой попыткой). */
  clearError: () => void
  /** Подмена перезагрузки страницы (карточка прокидывает проп `onReload`). */
  setReloadHandler: (handler: (() => void) | null) => void
  /** Сброс состояния в `idle` (смена канала, тесты). */
  reset: () => void
}

/** Живая подписка на поток установки (вне React: переживает размонтирование). */
let controller: AbortController | null = null
/** Подмена перезагрузки страницы (проп `onReload` карточки). */
let reloadHandler: (() => void) | null = null
/** Токен ожидания рестарта: новый вызов гасит предыдущий. */
let waitToken = 0
/** Параметры ожидания рестарта, заданные последним запуском установки. */
let waitOpts: ApplyWaitOptions = {}
/** База `(startedAt, version)` для детекта перезапуска этой установки. */
let baseline: HealthBaseline | null = null

/** Свежий `done`-событие из снапшота (для восстановления после ухода из раздела). */
function doneEventOf(snapshot: UpdateApplySnapshot): UpdateDoneEvent {
  return {
    type: 'done',
    version: snapshot.version,
    restartScheduled: snapshot.restartScheduled === true,
    message: snapshot.message,
  }
}

/**
 * Поля стора, восстановленные из снапшота сервера.
 *
 * `restored: true` — снапшот прочитан (`refresh`/`resume`), а не пришёл живым
 * событием в этой вкладке. Терминальные `error`/`cancelled` из такого снапшота
 * жили до перезагрузки/перехода по разделам: показывать их как «только что
 * случилось» нельзя (D2), поэтому `errorKind` остаётся `null` — карточка
 * алерт не поднимает. Живые события (`onEvent`, ответ `cancelApply`) идут с
 * `restored: false` и ведут себя как раньше.
 */
function snapshotPatch(snapshot: UpdateApplySnapshot, restored = false) {
  const liveError = !restored
  return {
    state: snapshot.state,
    lines: snapshot.lines,
    version: snapshot.version ?? null,
    channel: snapshot.channel ?? null,
    command: snapshot.command ?? null,
    npmVersion: snapshot.npmVersion ?? null,
    restartScheduled: snapshot.restartScheduled === true,
    message: snapshot.message ?? null,
    startedAt: snapshot.startedAt ?? null,
    done: snapshot.state === 'done' ? doneEventOf(snapshot) : null,
    error: liveError ? (snapshot.error ?? null) : null,
    errorKind:
      !liveError
        ? null
        : snapshot.state === 'error'
          ? ('apply' as const)
          : snapshot.state === 'cancelled'
            ? ('cancelled' as const)
            : null,
  }
}

/** Состояние «установки нет». */
const IDLE_PATCH = {
  state: 'idle' as UpdateApplyState,
  lines: [] as string[],
  version: null,
  channel: null,
  command: null,
  npmVersion: null,
  restartScheduled: false,
  message: null,
  error: null,
  errorKind: null,
  unsupportedReason: null,
  startedAt: null,
  waitingRestart: false,
  restartApplied: false,
  done: null,
}

/** Перезагрузка страницы: проп карточки, иначе сброс шелла с кэшами. */
function reloadPage(): void {
  if (reloadHandler) {
    reloadHandler()
    return
  }
  void reloadAppShell()
}

/** Пауза ожидания (подделывается fake timers в тестах). */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Пара `(startedAt, version)` из ответа `/health` (без пустых полей). */
function healthPair(health: HealthBaseline): HealthBaseline {
  return {
    ...(health.startedAt ? { startedAt: health.startedAt } : {}),
    ...(health.version ? { version: health.version } : {}),
  }
}

/** Есть ли в базе хоть одно известное поле (без него сравнивать нечего). */
function hasKnownField(pair: HealthBaseline): boolean {
  return Boolean(pair.startedAt) || Boolean(pair.version)
}

/**
 * Смена пары `(startedAt, version)` относительно базы — признак реального
 * перезапуска инстанса.
 *
 * Сравниваются **только известные** поля базы, и хотя бы одно из них должно быть
 * известно: иначе первый же успешный ответ `/health` считался бы «перезапуском».
 * Именно это давало преждевременную перезагрузку (D5): у восстановленного `done`
 * базы не было вовсе, и `'2026-…' !== ''` поднимало `reload` до рестарта.
 */
export function restartObserved(baseline: HealthBaseline, health: HealthBaseline): boolean {
  const startedChanged =
    Boolean(baseline.startedAt) &&
    health.startedAt !== undefined &&
    health.startedAt !== baseline.startedAt
  const versionChanged =
    Boolean(baseline.version) &&
    health.version !== undefined &&
    health.version !== baseline.version
  return startedChanged || versionChanged
}

/** Снимок `/health` как база детекта рестарта; `null` — инстанс недоступен. */
async function readHealthPair(): Promise<HealthBaseline | null> {
  try {
    return healthPair(await synthApi.getHealth())
  } catch {
    return null
  }
}

/** База `/health` до установки (ошибка сети — сравнение только по версии). */
async function readHealthBaseline(): Promise<HealthBaseline> {
  const pair = await readHealthPair()
  return pair && hasKnownField(pair) ? pair : { version: SYNTH_VERSION }
}

/** Ошибка — ответ сервера (есть HTTP-статус), а не обрыв транспорта. */
function isResponseError(err: unknown): boolean {
  return updateErrorStatus(err) !== undefined
}

export const useUpdatesApplyStore = create<UpdatesApplyStore>((set, get) => {
  /** Добавить строки вывода в лог (с тем же лимитом, что у сервера). */
  const pushLines = (raw: string): void => {
    const fresh = raw
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
    if (fresh.length === 0) return
    set((s) => ({ lines: [...s.lines, ...fresh].slice(-UPDATE_PROGRESS_MAX_LINES) }))
  }

  /** Ответ сервера по снапшоту: восстановление состояния (`restored` — не живое событие). */
  const applySnapshot = (snapshot: UpdateApplySnapshot, restored = false): void => {
    set(snapshotPatch(snapshot, restored))
  }

  /** Провал подписки/запроса установки. */
  const handleStreamFailure = (err: unknown): void => {
    const message = updateErrorMessage(err, '')
    if (isUpdateUnsupported(err)) {
      set({ state: 'idle', unsupportedReason: message || null, error: null, errorKind: null })
      return
    }
    // Обрыв потока при уже идущей установке — это обрыв **подписки**, а не
    // операции: состояние не сбрасываем, `resume()`/`refresh()` догонят прогресс.
    if (get().state === 'running' && !isResponseError(err)) return
    set({ state: 'error', error: message || null, errorKind: 'apply' })
  }

  /**
   * База для детекта рестарта: известная пара либо свежее чтение `/health`.
   * Нужна живой установке, догнанной снапшотом в другой вкладке: базы запуска
   * в этой вкладке нет, и без чтения `/health` ждать было бы не от чего.
   */
  const resolveBaseline = async (): Promise<HealthBaseline | null> => {
    if (baseline && hasKnownField(baseline)) return baseline
    const fresh = await readHealthPair()
    if (!fresh || !hasKnownField(fresh)) return null
    baseline = fresh
    return fresh
  }

  /** Ожидание рестарта после живой установки (одно на операцию). */
  const waitRestartAfterDone = async (opts: ApplyWaitOptions): Promise<void> => {
    if (get().waitingRestart) return
    const base = await resolveBaseline()
    // Базы нет (инстанс недоступен): вслепую не перезагружаем.
    if (!base) return
    await get().waitForRestart(base, opts)
  }

  /**
   * Восстановленный `done` с рестартом: применён ли рестарт уже? (D5)
   * Сверяемся с `/health`: версия из снапшота уже отдаётся — рестарт применён,
   * ждать и перезагружать нечего; версия ещё старая — ждём смену пары
   * **относительно только что прочитанного** `/health`, и только тогда reload.
   */
  const resumeRestartWait = async (
    snapshot: UpdateApplySnapshot,
    opts: ApplyWaitOptions,
  ): Promise<void> => {
    if (get().waitingRestart) return
    const health = await readHealthPair()
    // Инстанс не отвечает (рестарт в процессе) — базы нет, не перезагружаем.
    if (!health) return
    baseline = health
    const target = snapshot.version ?? null
    if (target !== null && health.version === target) {
      set({
        restartApplied: true,
        waitingRestart: false,
        // Прошлый таймаут ожидания больше не актуален: рестарт состоялся.
        ...(get().errorKind === 'restartTimeout' ? { error: null, errorKind: null } : {}),
      })
      return
    }
    await get().waitForRestart(health, opts)
  }

  /**
   * Обработка кадра SSE установки.
   *
   * Лог установки — **полностью серверный**: шапка (сообщение операции + команда)
   * уже входит в `lines` снапшота и кадра `snapshot`, поэтому `start` его не
   * трогает (и не наполняет: клиент ничего не реконструирует). Иначе шапка
   * пропадала: при собственном запуске `start` дописывал её в лог, а следующий
   * же `snapshot` (на старте он пуст — npm ещё ничего не вывел) заменял лог
   * целиком.
   */
  const onEvent = (event: UpdateApplyEvent): void => {
    switch (event.type) {
      case 'start':
        // `start` — только метаданные операции. Лог **не** очищается и не
        // дополняется: сброс делает только `startApply` при собственном запуске.
        set({
          state: 'running',
          version: event.version ?? null,
          channel: event.channel === 'beta' || event.channel === 'stable' ? event.channel : null,
          command: event.command ?? null,
          npmVersion: event.npmVersion ?? null,
          error: null,
          errorKind: null,
          done: null,
          unsupportedReason: null,
        })
        break
      case 'snapshot': {
        // Лог сервера (шапка + накопленный хвост вывода) заменяет лог целиком
        // (никаких дублей с live: новые строки приходят только `progress`/`stderr`
        // уже **после** кадра). Битые данные кадра не должны ломать разбор потока.
        const lines = Array.isArray(event.lines)
          ? event.lines.filter((line) => typeof line === 'string')
          : []
        set({ lines: [...lines] })
        break
      }
      case 'progress':
      case 'stderr': {
        const data = event.data ?? event.message
        if (data) pushLines(data)
        break
      }
      case 'done':
        set({
          state: 'done',
          done: event,
          restartScheduled: event.restartScheduled === true,
          restartApplied: false,
          message: event.message ?? null,
          error: null,
          errorKind: null,
        })
        if (event.restartScheduled === true) {
          void waitRestartAfterDone(waitOpts)
        }
        break
      case 'error':
        set({ state: 'error', error: event.message ?? null, errorKind: 'apply' })
        break
    }
  }

  /**
   * Подписка на поток установки. `body` — параметры **запуска** (`POST /apply`);
   * для чистого догона используйте `attachStream` ниже.
   *
   * Кадры обрабатываются одинаково: лог — серверный, поэтому «собственный
   * запуск» в `onEvent` никак не выделяется.
   */
  const attach = async (body: ApplyUpdateInput): Promise<void> => {
    controller?.abort()
    const ctl = new AbortController()
    controller = ctl
    try {
      await updatesApi.applyUpdate(body, onEvent, ctl.signal)
    } catch (err) {
      if (ctl.signal.aborted) return
      handleStreamFailure(err)
    } finally {
      if (controller === ctl) controller = null
    }
  }

  /**
   * Переподписка на поток уже идущей операции (`GET /updates/apply/stream`).
   * Ничего не запускает: даже если операция завершилась между снапшотом и
   * подпиской, придёт финальный кадр, а второго `npm install` не будет (D3).
   *
   * Текущая подписка всегда гасится: поток мог умереть тихо, и тогда лог
   * оставался замороженным; новый поток отдаёт `start` + кадр `snapshot`.
   */
  const attachStream = async (): Promise<void> => {
    controller?.abort()
    const ctl = new AbortController()
    controller = ctl
    try {
      await updatesApi.subscribeApply(onEvent, ctl.signal)
    } catch (err) {
      if (ctl.signal.aborted) return
      // Старый сервер без `/apply/stream`: догон недоступен, но состояние из
      // снапшота уже прочитано — свежую ошибку установки из этого не делаем.
      if (updateErrorStatus(err) === 404) return
      handleStreamFailure(err)
    } finally {
      if (controller === ctl) controller = null
    }
  }

  return {
    ...IDLE_PATCH,

    refresh: async () => {
      try {
        const snapshot = await updatesApi.getApplyStatus()
        // Восстановленный снапшот: терминальные `error`/`cancelled` не выдаём за
        // свежую ошибку (D2).
        if (snapshot) applySnapshot(snapshot, true)
        return snapshot
      } catch {
        // Снапшот недоступен (старый сервер/сеть): состояние не трогаем.
        return null
      }
    },

    resume: async (opts = {}) => {
      waitOpts = { ...waitOpts, ...opts }
      const snapshot = await get().refresh()
      if (!snapshot) return
      if (snapshot.state === 'running') {
        // Догон: `GET /apply/stream` отдаёт поток текущей операции и ничего не
        // запускает (D3). Подписка пересоздаётся **всегда**: прежний поток мог
        // умереть тихо (прокси/сеть/таймаут) — тогда лог не пополнялся бы, а
        // переподключение без сервера нельзя отличить от живого потока. Новый
        // поток присылает `snapshot` с накопленным хвостом — лог восстановится.
        await attachStream()
        return
      }
      // Восстановленный `done` с рестартом: сначала выясняем, применён ли он уже
      // (D5). Без этого ожидание шло с пустой базой и перезагружало вкладку на
      // первом же ответе `/health` — до реального рестарта.
      if (snapshot.state === 'done' && snapshot.restartScheduled === true) {
        await resumeRestartWait(snapshot, opts)
      }
    },

    startApply: async (input, opts = {}) => {
      // Второй npm при идущей операции не запускаем: сервер всё равно отдаст
      // поток текущей установки, но запрос не должен выглядеть «новым» запуском.
      if (get().state === 'running') return
      waitOpts = {
        ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
        ...(opts.restartTimeoutMs !== undefined ? { restartTimeoutMs: opts.restartTimeoutMs } : {}),
      }
      baseline = opts.baseline ?? (await readHealthBaseline())
      waitToken += 1
      set({
        ...IDLE_PATCH,
        state: 'running',
        version: input.version ?? null,
        channel: input.channel ?? null,
        restartScheduled: input.restart === true,
      })
      await attach(input)
    },

    cancelApply: async () => {
      // Отписка клиента установку не отменяет — отмена идёт отдельным запросом.
      controller?.abort()
      controller = null
      waitToken += 1
      try {
        const snapshot = await updatesApi.cancelApply()
        applySnapshot(snapshot)
        set({ waitingRestart: false })
      } catch (err) {
        set({
          error: updateErrorMessage(err, '') || null,
          errorKind: 'apply',
        })
      }
    },

    waitForRestart: async (baselineArg = {}, opts = {}) => {
      const pollIntervalMs =
        opts.pollIntervalMs ?? waitOpts.pollIntervalMs ?? UPDATE_RESTART_POLL_INTERVAL_MS
      const timeoutMs =
        opts.restartTimeoutMs ?? waitOpts.restartTimeoutMs ?? UPDATE_RESTART_TIMEOUT_MS
      waitToken += 1
      const token = waitToken
      set({ waitingRestart: true })
      const deadline = Date.now() + timeoutMs
      while (waitToken === token && Date.now() < deadline) {
        await delay(pollIntervalMs)
        if (waitToken !== token) return
        try {
          const health = await synthApi.getHealth()
          // Отсутствие известной базы изменением не считается: иначе первый
          // успешный ответ давал бы reload до реального рестарта (D5).
          if (restartObserved(baselineArg, healthPair(health))) {
            reloadPage()
            return
          }
        } catch {
          // Инстанс ещё перезапускается — запросы падают, это нормально.
        }
      }
      if (waitToken !== token) return
      set({ waitingRestart: false, error: null, errorKind: 'restartTimeout' })
    },

    setError: (kind, error = null) => set({ errorKind: kind, error }),

    clearError: () => set({ error: null, errorKind: null }),

    setReloadHandler: (handler) => {
      reloadHandler = handler
    },

    reset: () => {
      controller?.abort()
      controller = null
      waitToken += 1
      waitOpts = {}
      baseline = null
      set({ ...IDLE_PATCH })
    },
  }
})
