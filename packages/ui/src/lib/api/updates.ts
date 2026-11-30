// updates: каналы обновлений и проверка обновлений (ADR-133).
//
// Контракт API v2: `GET /updates/check?channel&force` (ADR-133 §2/§3),
// `GET/PUT/DELETE /settings/updates` (канал выводится из установленной версии,
// автопроверка по умолчанию выключена), `POST /updates/apply` — SSE-поток
// установки (`start`/`snapshot`/`progress`/`stderr`/`done`/`error`) и `GET
// /updates/apply/stream` — тот же поток **без запуска** (подписка ≠ запуск).
//
// Типы объявлены локально: бизнес-типы живут в core, но тянуть core в
// браузерный бандл нельзя (см. `packages/ui/AGENTS.md`).

import { BASE_URL, fetchJSON } from './base'

/** Канал обновлений в настройках: `auto` — по установленной версии. */
export type UpdateChannel = 'auto' | 'stable' | 'beta'

/** Разрешённый канал проверки (в ответе `auto` уже сведён к одному из них). */
export type ResolvedUpdateChannel = 'stable' | 'beta'

/** Источник эффективного значения настройки (env > runtime > config > default). */
export type UpdatesSettingsSource = 'env' | 'runtime' | 'config' | 'default'

/** Последняя проверка обновлений (кэш сервера без учёта TTL). */
export interface LastUpdateCheck {
  /** Метка проверки, ISO-8601. */
  checkedAt: string
  /** Канал проверки (`auto` уже разрешён сервером). */
  channel: ResolvedUpdateChannel
  currentVersion: string
  latestVersion: string
  /** Обновление доступно (на момент проверки). */
  hasUpdate: boolean
  /** Запись старше TTL (`intervalHours`; ошибка — 1 ч). */
  stale: boolean
  /** Причина неудачи проверки. */
  error?: string
}

/** `GET/PUT/DELETE /api/v2/settings/updates`. */
export interface UpdatesSettings {
  /** Автопроверка обновлений (по умолчанию выключена). */
  check: boolean
  source: UpdatesSettingsSource
  /** Значение зафиксировано переменной окружения — мутация вернёт 409. */
  envLocked: boolean
  channel: UpdateChannel
  /** Интервал автопроверки, часы. */
  intervalHours: number
  /** Реестр стабильного канала. */
  stableRegistry: string
  /** Реестр бета-канала (Gitea). */
  betaRegistry: string
  /** Последняя проверка из кэша сервера; старый сервер/нет данных — `null`. */
  lastCheck: LastUpdateCheck | null
  restartRequired: boolean
}

/** `GET /api/v2/updates/check` — результат явной проверки. */
export interface UpdateCheckResult {
  currentVersion: string
  latestVersion: string
  /** Канал, по которому шла проверка (`auto` уже разрешён). */
  channel: ResolvedUpdateChannel
  /** Целевая версия — пре-релиз. */
  prerelease: boolean
  /** Реестр, из которого читались dist-теги. */
  registry: string
  hasUpdate: boolean
  checkedAt: string
  /** Причина неудачи проверки (явная проверка возвращает её в теле). */
  error?: string
}

/** События SSE-потока `POST /api/v2/updates/apply`. */
export type UpdateApplyEvent =
  | {
      type: 'start'
      message?: string
      version?: string
      channel?: string
      registry?: string
      /** Фактический argv дочернего npm (без секретов) — аддитивное поле. */
      command?: string
      /** Версия npm, которой идёт установка (аддитивное поле, может отсутствовать). */
      npmVersion?: string
    }
  | { type: 'progress'; data?: string; message?: string }
  | { type: 'stderr'; data?: string; message?: string }
  /**
   * Накопленный хвост вывода **одним** кадром (догон подписки): идёт сразу после
   * `start` и **заменяет** лог целиком. Дублей с live нет: новые строки приходят
   * дальше только `progress`/`stderr`.
   */
  | { type: 'snapshot'; lines: string[] }
  | { type: 'done'; version?: string; restartScheduled?: boolean; message?: string }
  | { type: 'error'; message?: string }

/** Тело `POST /api/v2/updates/apply`. */
export interface ApplyUpdateInput {
  /** Точная версия; без неё сервер берёт последнюю в канале. */
  version?: string
  channel?: ResolvedUpdateChannel
  /** Перезапустить инстанс после установки (graceful shutdown, exit 75). */
  restart?: boolean
}

/** Тип события `done` (для обработчика успеха). */
export type UpdateDoneEvent = Extract<UpdateApplyEvent, { type: 'done' }>

/** Состояние установки обновления на сервере (фоновая операция, ADR-133). */
export type UpdateApplyState = 'idle' | 'running' | 'done' | 'error' | 'cancelled'

/**
 * Снапшот установки (`GET /api/v2/updates/apply/status`).
 *
 * Установка живёт на сервере вне SSE-подписчика: уход из раздела не прерывает
 * её, а состояние и хвост вывода читаются этим снапшотом при возврате.
 */
export interface UpdateApplySnapshot {
  state: UpdateApplyState
  /** Целевая версия. */
  version?: string
  channel?: ResolvedUpdateChannel
  registry?: string
  /** Фактический argv дочернего npm (без секретов). */
  command?: string
  npmVersion?: string
  /** Рестарт запрошен (или запросится по завершении). */
  restartScheduled?: boolean
  /** Человекочитаемое сообщение (идёт установка / успех / отмена). */
  message?: string
  /** Причина ошибки. */
  error?: string
  startedAt?: string
  finishedAt?: string
  /** Хвост вывода npm (последние строки). */
  lines: string[]
}

const APPLY_STATES: readonly UpdateApplyState[] = ['idle', 'running', 'done', 'error', 'cancelled']

const isApplyState = (value: unknown): value is UpdateApplyState =>
  typeof value === 'string' && (APPLY_STATES as readonly string[]).includes(value)

/** Разбор снапшота установки: битые/отсутствующие поля не ломают карточку. */
function normalizeApplySnapshot(raw: unknown): UpdateApplySnapshot {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const lines = Array.isArray(body.lines)
    ? body.lines.filter((line): line is string => typeof line === 'string')
    : []
  return {
    state: isApplyState(body.state) ? body.state : 'idle',
    ...(typeof body.version === 'string' ? { version: body.version } : {}),
    ...(body.channel === 'beta' || body.channel === 'stable'
      ? { channel: body.channel }
      : {}),
    ...(typeof body.registry === 'string' ? { registry: body.registry } : {}),
    ...(typeof body.command === 'string' ? { command: body.command } : {}),
    ...(typeof body.npmVersion === 'string' ? { npmVersion: body.npmVersion } : {}),
    ...(body.restartScheduled === true ? { restartScheduled: true } : {}),
    ...(typeof body.message === 'string' ? { message: body.message } : {}),
    ...(typeof body.error === 'string' ? { error: body.error } : {}),
    ...(typeof body.startedAt === 'string' ? { startedAt: body.startedAt } : {}),
    ...(typeof body.finishedAt === 'string' ? { finishedAt: body.finishedAt } : {}),
    lines,
  }
}

const CHANNELS: readonly UpdateChannel[] = ['auto', 'stable', 'beta']
const SOURCES: readonly UpdatesSettingsSource[] = ['env', 'runtime', 'config', 'default']

const isChannel = (value: unknown): value is UpdateChannel =>
  typeof value === 'string' && (CHANNELS as readonly string[]).includes(value)

const isSource = (value: unknown): value is UpdatesSettingsSource =>
  typeof value === 'string' && (SOURCES as readonly string[]).includes(value)

const asString = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback

/** Разбор `lastCheck`: нет поля/битые данные — `null` (не падаем на старом сервере). */
function normalizeLastCheck(raw: unknown): LastUpdateCheck | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const body = raw as Record<string, unknown>
  if (typeof body.checkedAt !== 'string' || body.checkedAt.length === 0) return null
  return {
    checkedAt: body.checkedAt,
    channel: body.channel === 'beta' ? 'beta' : 'stable',
    currentVersion: asString(body.currentVersion, ''),
    latestVersion: asString(body.latestVersion, ''),
    hasUpdate: body.hasUpdate === true,
    stale: body.stale === true,
    error: typeof body.error === 'string' ? body.error : undefined,
  }
}

function normalizeSettings(raw: unknown): UpdatesSettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const interval = typeof body.intervalHours === 'number' ? body.intervalHours : Number(body.intervalHours)
  return {
    check: body.check === true,
    source: isSource(body.source) ? body.source : 'default',
    envLocked: body.envLocked === true,
    channel: isChannel(body.channel) ? body.channel : 'auto',
    intervalHours: Number.isFinite(interval) && interval > 0 ? interval : 24,
    stableRegistry: asString(body.stableRegistry, 'https://registry.npmjs.org'),
    betaRegistry: asString(body.betaRegistry, ''),
    lastCheck: normalizeLastCheck(body.lastCheck),
    restartRequired: body.restartRequired === true,
  }
}

/** Код машиночитаемой ошибки (`UPDATE_UNSUPPORTED`, `UPDATE_CHECK_FAILED`, …). */
export function updateErrorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown })?.code
  return typeof code === 'string' ? code : undefined
}

/** HTTP-статус ошибки (409 — self-update недоступен, 502 — реестр не ответил). */
export function updateErrorStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown })?.status
  return typeof status === 'number' ? status : undefined
}

/** Текст ошибки, пригодный для показа пользователю (без «сырого» JSON). */
export function updateErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message
  return fallback
}

/** `true` — самообновление недоступно в этом окружении (Docker/Helm/managed). */
export function isUpdateUnsupported(err: unknown): boolean {
  return updateErrorCode(err) === 'UPDATE_UNSUPPORTED'
}

/** Ошибка не-2xx ответа потока: `{error:{code, message}}` → `Error` с `status`/`code`. */
async function toStreamError(response: Response): Promise<Error> {
  const raw = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string }
    detail?: string
  } | null
  const message = raw?.error?.message ?? raw?.detail ?? `HTTP ${response.status}`
  return Object.assign(new Error(message), {
    status: response.status,
    code: raw?.error?.code,
  })
}

/** Разбор одного SSE-кадра (`data: {...}`); служебные/битые кадры игнорируются. */
function parseFrame(frame: string): UpdateApplyEvent | null {
  const payload = frame
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
  if (!payload) return null
  try {
    const parsed = JSON.parse(payload) as { type?: unknown }
    if (parsed && typeof parsed.type === 'string') return parsed as UpdateApplyEvent
  } catch {
    // Обрывок кадра (недочитанный JSON) — событие не доставляется.
  }
  return null
}

/** Вынимает из буфера завершённые кадры (разделитель — пустая строка). */
function drainFrames(buffer: string, onEvent: (event: UpdateApplyEvent) => void): string {
  let rest = buffer
  for (;;) {
    const match = /\r?\n\r?\n/.exec(rest)
    if (!match || match.index === undefined) return rest
    const frame = rest.slice(0, match.index)
    rest = rest.slice(match.index + match[0].length)
    const event = parseFrame(frame)
    if (event) onEvent(event)
  }
}

/**
 * Чтение SSE-потока установки (общее для запуска и подписки): кадры `data:
 * {...}` разбираются построчно, `signal` рвёт только чтение.
 */
async function readApplyStream(
  url: string,
  init: RequestInit,
  onEvent: (event: UpdateApplyEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(url, signal ? { ...init, signal } : init)
  if (!response.ok) throw await toStreamError(response)
  if (!response.body) {
    throw Object.assign(new Error('Streaming unavailable'), { status: response.status })
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', cancelReader, { once: true })
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      buffer = drainFrames(buffer, onEvent)
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail) {
      const event = parseFrame(tail)
      if (event) onEvent(event)
    }
  } finally {
    signal?.removeEventListener('abort', cancelReader)
  }
}

/** Запрос к SSE-потоку установки: `Accept: text/event-stream` (+ JSON-тело запуска). */
function applyStreamInit(method: 'GET' | 'POST', body?: string): RequestInit {
  return {
    method,
    credentials: 'include',
    headers:
      body === undefined
        ? { Accept: 'text/event-stream' }
        : { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body }),
  }
}

export const updatesApi = {
  /** GET /settings/updates — канал, автопроверка и реестры. */
  async getUpdatesSettings(): Promise<UpdatesSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/updates`)
    return normalizeSettings(raw)
  },

  /** PUT /settings/updates — переключает автопроверку (`{check}`). */
  async putUpdatesSettings(patch: { check: boolean }): Promise<UpdatesSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/updates`, {
      method: 'PUT',
      body: JSON.stringify({ check: patch.check }),
    })
    return normalizeSettings(raw)
  },

  /** DELETE /settings/updates — сброс к env/config/default. */
  async resetUpdatesSettings(): Promise<UpdatesSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/updates`, {
      method: 'DELETE',
    })
    return normalizeSettings(raw)
  },

  /**
   * GET /updates/check — проверка обновлений.
   * `force: true` игнорирует серверный кэш (кнопка «Проверить» в UI).
   */
  async checkUpdates(opts: { channel?: UpdateChannel; force?: boolean } = {}): Promise<UpdateCheckResult> {
    const params = new URLSearchParams()
    if (opts.channel) params.set('channel', opts.channel)
    if (opts.force) params.set('force', '1')
    const qs = params.toString()
    const raw = await fetchJSON<Partial<UpdateCheckResult>>(
      `${BASE_URL}/updates/check${qs ? `?${qs}` : ''}`,
    )
    const channel: ResolvedUpdateChannel = raw.channel === 'beta' ? 'beta' : 'stable'
    return {
      currentVersion: asString(raw.currentVersion, ''),
      latestVersion: asString(raw.latestVersion, ''),
      channel,
      prerelease: raw.prerelease === true,
      registry: asString(raw.registry, ''),
      hasUpdate: raw.hasUpdate === true,
      checkedAt: asString(raw.checkedAt, ''),
      error: typeof raw.error === 'string' ? raw.error : undefined,
    }
  },

  /**
   * POST /updates/apply — **запуск** установки; ответ — SSE-поток её прогресса.
   *
   * Установка — **фоновая операция на сервере**: `signal` отписывает только
   * поток (уход из раздела, закрытие вкладки), саму установку он не отменяет.
   * Догон прогресса идёт `GET /updates/apply/stream` (`subscribeApply`) —
   * подписка не запускает второй npm. Отмена — только явный `cancelApply()`.
   */
  async applyUpdate(
    input: ApplyUpdateInput,
    onEvent: (event: UpdateApplyEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await readApplyStream(
      `${BASE_URL}/updates/apply`,
      applyStreamInit(
        'POST',
        JSON.stringify({
          ...(input.version ? { version: input.version } : {}),
          ...(input.channel ? { channel: input.channel } : {}),
          restart: input.restart === true,
        }),
      ),
      onEvent,
      signal,
    )
  },

  /**
   * GET /updates/apply/stream — SSE-поток текущей/последней операции **без
   * запуска** (подписка ≠ запуск, D3).
   *
   * Догон после ухода из раздела: сервер отдаёт синтетический кадр `start` из
   * снапшота, затем **один** кадр `snapshot` с накопленным хвостом (заменяет лог
   * целиком), затем live-события; для завершённой операции — `start` + `snapshot`
   * + финальный `done`/`error` и закрытие. Второго `npm install` этот запрос не
   * запускает даже если операция завершилась между `getApplyStatus()` и подпиской.
   */
  async subscribeApply(
    onEvent: (event: UpdateApplyEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await readApplyStream(
      `${BASE_URL}/updates/apply/stream`,
      applyStreamInit('GET'),
      onEvent,
      signal,
    )
  },

  /**
   * GET /updates/apply/status — снапшот идущей/последней установки.
   *
   * Установка — фоновая серверная операция: этим запросом UI восстанавливает
   * состояние и хвост вывода после ухода из раздела (и после перезагрузки
   * вкладки). Отсутствующий эндпоинт (старый сервер) → `null`.
   */
  async getApplyStatus(): Promise<UpdateApplySnapshot | null> {
    try {
      const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/updates/apply/status`)
      return normalizeApplySnapshot(raw)
    } catch (err) {
      // 404 — сервер без фоновой установки: снапшота нет, карточка работает как раньше.
      if (updateErrorStatus(err) === 404) return null
      throw err
    }
  },

  /**
   * POST /updates/apply/cancel — явная отмена установки (SIGTERM дочернему npm).
   * Идемпотентно: при простое сервер вернёт `state: 'idle'`.
   */
  async cancelApply(): Promise<UpdateApplySnapshot> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/updates/apply/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
    return normalizeApplySnapshot(raw)
  },
}
