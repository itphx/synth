// settings-recovery: runtime-настройки секции `recovery` — бюджет
// автовосстановления прерванных ходов после рестарта инстанса (ADR-149) —
// `/api/v2/settings/recovery`.
//
// Серверный контракт (core, `server/routes/settings-recovery.ts`):
//   GET    /api/v2/settings/recovery  → снимок эффективных значений,
//            источник по каждому полю (`sources`), сохранённый runtime-патч
//            (`saved`), база без runtime (`defaults`), env-фиксация;
//   PUT    /api/v2/settings/recovery  {…частичный патч…} → тот же снимок;
//            `crashLoop` — вложенный объект, мёржится по своим полям;
//            `400 VALIDATION_ERROR` — неизвестный ключ/тип/границы,
//            `409 ENV_LOCKED` с `fields` — поле зафиксировано env;
//   DELETE /api/v2/settings/recovery  → сброс runtime всех полей.
//
// Применяется **после перезапуска** (`restartRequired: true`): бюджет
// восстановления читается один раз в boot-контуре (ADR-149), «на лету» его
// не переинициализируют (инвариант 24).

import { BASE_URL, fetchJSON } from './base'

/** Поля секции в плоском виде (порядок — как в форме). */
export const RECOVERY_SETTINGS_FIELDS = [
  'autoResume',
  'maxAttempts',
  'crashLoop.windowMinutes',
  'crashLoop.maxRestarts',
] as const

export type RecoverySettingsField = (typeof RECOVERY_SETTINGS_FIELDS)[number]

/** Источник эффективного значения (env > runtime > config > default). */
export type RecoverySettingsSource = 'env' | 'runtime' | 'config' | 'default'

/** Детект crash-loop: окно (минуты) и число рестартов в нём. */
export interface RecoveryCrashLoop {
  /** Окно подсчёта рестартов, минут. */
  windowMinutes: number
  /** Предел рестартов в окне. */
  maxRestarts: number
}

/** Эффективные значения секции. */
export interface RecoverySettingsValues {
  /** Мастер-выключатель автовосстановления прерванных ходов. */
  autoResume: boolean
  /** Максимум автовосстановлений одного хода. */
  maxAttempts: number
  /** Детект crash-loop. */
  crashLoop: RecoveryCrashLoop
}

/**
 * Частичный патч runtime (незаданное поле не меняется; `crashLoop` мёржится
 * по вложенным полям — патч `{crashLoop:{maxRestarts}}` не сбрасывает окно).
 */
export interface RecoverySettingsPatch {
  autoResume?: boolean
  maxAttempts?: number
  crashLoop?: { windowMinutes?: number; maxRestarts?: number }
}

/** Ответ `GET/PUT/DELETE /api/v2/settings/recovery`. */
export interface RecoverySettings extends RecoverySettingsValues {
  /** Сохранённый runtime-патч (`null` — не задан). */
  saved: RecoverySettingsPatch | null
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: RecoverySettingsValues
  /** Источник эффективных значений — наиболее специфичный слой среди полей. */
  source: RecoverySettingsSource
  /** Источник **каждого** поля (старый сервер — пустой объект). */
  sources: Partial<Record<RecoverySettingsField, RecoverySettingsSource>>
  /** Env зафиксировал хотя бы одно поле. */
  envLocked: boolean
  /** Поля, зафиксированные env (из UI они `disabled`). */
  envLockedFields: RecoverySettingsField[]
  /** Бюджет читается при следующем старте — рестарт требуется. */
  restartRequired: boolean
}

const SOURCES: readonly RecoverySettingsSource[] = ['env', 'runtime', 'config', 'default']

/** Дефолты схемы (`recovery` в `@itphx/synth-shared/config`) — фоллбек разбора. */
const FALLBACK: RecoverySettingsValues = {
  autoResume: true,
  maxAttempts: 3,
  crashLoop: { windowMinutes: 10, maxRestarts: 3 },
}

function isSource(value: unknown): value is RecoverySettingsSource {
  return typeof value === 'string' && (SOURCES as readonly string[]).includes(value)
}

function isField(value: unknown): value is RecoverySettingsField {
  return typeof value === 'string' && (RECOVERY_SETTINGS_FIELDS as readonly string[]).includes(value)
}

/** Целое число ≥ 1 (границы схемы: `0`/дробное/строка — не значение). */
function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback
}

function normalizeCrashLoop(raw: unknown): RecoveryCrashLoop {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    windowMinutes: positiveInt(body.windowMinutes, FALLBACK.crashLoop.windowMinutes),
    maxRestarts: positiveInt(body.maxRestarts, FALLBACK.crashLoop.maxRestarts),
  }
}

function normalizeValues(raw: unknown): RecoverySettingsValues {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    autoResume: typeof body.autoResume === 'boolean' ? body.autoResume : FALLBACK.autoResume,
    maxAttempts: positiveInt(body.maxAttempts, FALLBACK.maxAttempts),
    crashLoop: normalizeCrashLoop(body.crashLoop),
  }
}

/** Сохранённый runtime-патч: только известные поля (`null` — патча нет). */
function normalizeSaved(raw: unknown): RecoverySettingsPatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const body = raw as Record<string, unknown>
  const patch: RecoverySettingsPatch = {}
  if (typeof body.autoResume === 'boolean') patch.autoResume = body.autoResume
  if (typeof body.maxAttempts === 'number' && Number.isInteger(body.maxAttempts) && body.maxAttempts >= 1) {
    patch.maxAttempts = body.maxAttempts
  }
  if (body.crashLoop && typeof body.crashLoop === 'object' && !Array.isArray(body.crashLoop)) {
    const nested = body.crashLoop as Record<string, unknown>
    const crashLoop: { windowMinutes?: number; maxRestarts?: number } = {}
    if (
      typeof nested.windowMinutes === 'number' &&
      Number.isInteger(nested.windowMinutes) &&
      nested.windowMinutes >= 1
    ) {
      crashLoop.windowMinutes = nested.windowMinutes
    }
    if (
      typeof nested.maxRestarts === 'number' &&
      Number.isInteger(nested.maxRestarts) &&
      nested.maxRestarts >= 1
    ) {
      crashLoop.maxRestarts = nested.maxRestarts
    }
    if (Object.keys(crashLoop).length > 0) patch.crashLoop = crashLoop
  }
  return Object.keys(patch).length > 0 ? patch : null
}

/** Источники по полям (неизвестные/отсутствующие — отбрасываются). */
function normalizeSources(
  raw: unknown,
): Partial<Record<RecoverySettingsField, RecoverySettingsSource>> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Partial<Record<RecoverySettingsField, RecoverySettingsSource>> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isField(key) && isSource(value)) out[key] = value
  }
  return out
}

/** Поля, зафиксированные env (неизвестные — отбрасываются). */
function normalizeLockedFields(raw: unknown): RecoverySettingsField[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(isField)
}

function normalize(raw: unknown): RecoverySettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    ...normalizeValues(body),
    saved: normalizeSaved(body.saved),
    defaults: normalizeValues(body.defaults),
    source: isSource(body.source) ? body.source : 'default',
    sources: normalizeSources(body.sources),
    // Старый сервер без списка полей фиксирует всё (fail-closed) — UI это
    // трактует так же, как соседние секции.
    envLocked: body.envLocked === true,
    envLockedFields: normalizeLockedFields(body.envLockedFields),
    restartRequired: body.restartRequired === true,
  }
}

export const recoverySettingsApi = {
  async getRecoverySettings(): Promise<RecoverySettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/recovery`)
    return normalize(raw)
  },

  /** PUT — частичный патч: незаданные поля сохраняются на сервере. */
  async updateRecoverySettings(patch: RecoverySettingsPatch): Promise<RecoverySettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/recovery`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    })
    return normalize(raw)
  },

  async resetRecoverySettings(): Promise<RecoverySettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/recovery`, {
      method: 'DELETE',
    })
    return normalize(raw)
  },
}
