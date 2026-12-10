// Расширенные параметры провайдера (`keep_alive`, `concurrency`, `extra_body`) —
// черновик формы, клиентская валидация и сборка payload (ADR-095, ADR-117).
//
// Правила валидации повторяют серверные (`packages/core/src/server/routes/
// providers.ts`: `parseKeepAlive`/`parseConcurrency`/`parseExtraBody`), но живут
// на клиенте **ради человека**: он видит, что именно не так, до запроса, а не
// получает `400 VALIDATION_ERROR` без указания строки. Границы — из общего
// контракта (`@itphx/synth-shared/types`), чтобы клиент и сервер не разъехались.

import {
  PROVIDER_CONCURRENCY_MAX,
  PROVIDER_CONCURRENCY_MIN,
  PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS,
  PROVIDER_EXTRA_BODY_MAX_BYTES,
  PROVIDER_EXTRA_BODY_MAX_DEPTH,
  PROVIDER_KEEP_ALIVE_MAX_LENGTH,
  PROVIDER_KEEP_ALIVE_MAX_SECONDS,
  PROVIDER_KEEP_ALIVE_MIN_SECONDS,
} from '@itphx/synth-shared/types'

import type { ProviderInfo } from './api/providers'

/** Строка редактора `extra_body`: ключ и значение как текст (значение — JSON или строка). */
export interface ExtraBodyRow {
  key: string
  value: string
}

/**
 * Черновик расширенных полей формы провайдера.
 *
 * Все значения — **строки**: форма не должна навязывать тип во время ввода
 * (`''` значит «не задано»), а разбор делает `buildAdvancedPayload`.
 */
export interface AdvancedDraft {
  /** `keep_alive` (Ollama): `'30m'`, `'-1'`; пусто — не задано. */
  keepAlive: string
  /** `concurrency`: целое 1..64; пусто — без ограничения. */
  concurrency: string
  /** Дополнительные поля тела запроса. */
  extraBody: ExtraBodyRow[]
}

/** Какое поле не прошло клиентскую проверку. */
export type AdvancedIssue =
  | { field: 'keepAlive'; code: 'keepAliveInvalid' }
  | { field: 'concurrency'; code: 'concurrencyInvalid' }
  | {
    field: 'extraBody'
    code: 'emptyKey' | 'forbiddenKey' | 'invalidJson' | 'badValue' | 'duplicateKey'
    /** Ключ строки (индекс — для пустого ключа). */
    key: string
  }
  | { field: 'extraBody'; code: 'tooLarge'; bytes: number }

/** Границы/сообщения — в одном месте, чтобы форма и тесты говорили одинаково. */
export const ADVANCED_LIMITS = {
  keepAliveMaxLength: PROVIDER_KEEP_ALIVE_MAX_LENGTH,
  keepAliveMinSeconds: PROVIDER_KEEP_ALIVE_MIN_SECONDS,
  keepAliveMaxSeconds: PROVIDER_KEEP_ALIVE_MAX_SECONDS,
  concurrencyMin: PROVIDER_CONCURRENCY_MIN,
  concurrencyMax: PROVIDER_CONCURRENCY_MAX,
  extraBodyMaxBytes: PROVIDER_EXTRA_BODY_MAX_BYTES,
  extraBodyMaxDepth: PROVIDER_EXTRA_BODY_MAX_DEPTH,
  extraBodyForbiddenKeys: PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS,
} as const

/** Пустой черновик (новая сущность). */
export function emptyAdvancedDraft(): AdvancedDraft {
  return { keepAlive: '', concurrency: '', extraBody: [] }
}

/**
 * Значение `extraBody` как текст для редактора: строка — как есть, остальное —
 * компактный JSON (`true`, `3`, `{"a":1}`).
 */
export function extraBodyValueToText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/** Черновик из сохранённого провайдера (значения — фактическими, не дефолтами). */
export function advancedDraftFromProvider(provider?: ProviderInfo | null): AdvancedDraft {
  if (!provider) return emptyAdvancedDraft()
  const keepAlive = provider.keepAlive === undefined || provider.keepAlive === null
    ? ''
    : String(provider.keepAlive)
  const concurrency = provider.concurrency === undefined || provider.concurrency === null
    ? ''
    : String(provider.concurrency)
  const extraBody = provider.extraBody && typeof provider.extraBody === 'object'
    ? Object.entries(provider.extraBody).map(([key, value]) => ({
      key,
      value: extraBodyValueToText(value),
    }))
    : []
  return { keepAlive, concurrency, extraBody }
}

/** Длина строки в UTF-8 байтах (без зависимости от `TextEncoder`/`Buffer`). */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code <= 0xffff) bytes += 3
    else bytes += 4
  }
  return bytes
}

function isPrimitive(value: unknown): boolean {
  if (value === null) return true
  if (typeof value === 'string' || typeof value === 'boolean') return true
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Допустимая форма значения `extraBody` — как на сервере: примитив, массив
 * примитивов или объект глубиной ≤ `PROVIDER_EXTRA_BODY_MAX_DEPTH`, внутри
 * которого только примитивы и их массивы.
 */
function isAllowedValue(value: unknown, depth: number): boolean {
  if (isPrimitive(value)) return true
  if (Array.isArray(value)) return value.every((item) => isPrimitive(item))
  if (typeof value !== 'object' || value === null) return false
  if (depth + 1 > PROVIDER_EXTRA_BODY_MAX_DEPTH) return false
  return Object.values(value as Record<string, unknown>)
    .every((item) => isAllowedValue(item, depth + 1))
}

/** Похоже ли значение на JSON (`{`, `[`, число, `true`/`false`/`null`) — иначе это строка. */
export function looksLikeJson(text: string): boolean {
  const value = text.trim()
  if (value === '') return false
  if (value === 'true' || value === 'false' || value === 'null') return true
  return /^[[{\-+.\d]/.test(value)
}

/** Разбор значения строки: JSON — если похоже, иначе строка как есть. */
export function parseExtraBodyValue(text: string): { ok: true; value: unknown } | { ok: false } {
  if (!looksLikeJson(text)) return { ok: true, value: text }
  try {
    return { ok: true, value: JSON.parse(text.trim()) }
  } catch {
    return { ok: false }
  }
}

/** Строки, которые человек ещё не заполнил, — не ошибка и не поле. */
function isBlankRow(row: ExtraBodyRow): boolean {
  return row.key.trim() === '' && row.value.trim() === ''
}

/** Разбор черновика `extraBody` в объект + список проблем (по строкам). */
function buildExtraBody(
  rows: ExtraBodyRow[],
): { ok: true; value?: Record<string, unknown>; bytes: number } | { ok: false; issues: AdvancedIssue[] } {
  const issues: AdvancedIssue[] = []
  const result: Record<string, unknown> = {}
  const seen = new Set<string>()

  for (const [index, row] of rows.entries()) {
    if (isBlankRow(row)) continue
    const key = row.key.trim()
    if (key === '') {
      issues.push({ field: 'extraBody', code: 'emptyKey', key: String(index + 1) })
      continue
    }
    if ((PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS as readonly string[]).includes(key)) {
      issues.push({ field: 'extraBody', code: 'forbiddenKey', key })
      continue
    }
    if (seen.has(key)) {
      issues.push({ field: 'extraBody', code: 'duplicateKey', key })
      continue
    }
    seen.add(key)

    const parsed = parseExtraBodyValue(row.value)
    if (!parsed.ok) {
      issues.push({ field: 'extraBody', code: 'invalidJson', key })
      continue
    }
    if (!isAllowedValue(parsed.value, 1)) {
      issues.push({ field: 'extraBody', code: 'badValue', key })
      continue
    }
    result[key] = parsed.value
  }

  if (issues.length > 0) return { ok: false, issues }

  const entries = Object.entries(result)
  if (entries.length === 0) return { ok: true, value: undefined, bytes: 2 }
  const serialized = JSON.stringify(result)
  const bytes = utf8ByteLength(serialized)
  if (bytes > PROVIDER_EXTRA_BODY_MAX_BYTES) {
    return { ok: false, issues: [{ field: 'extraBody', code: 'tooLarge', bytes }] }
  }
  return { ok: true, value: result, bytes }
}

/** Разбор `keepAlive`: пусто — снять; строка ≤ 32 символов или целое −1..86400. */
function buildKeepAlive(raw: string): string | number | undefined | { invalid: true } {
  const value = raw.trim()
  if (value === '') return undefined
  if (/^-?\d+$/.test(value)) {
    const seconds = Number(value)
    if (seconds < PROVIDER_KEEP_ALIVE_MIN_SECONDS || seconds > PROVIDER_KEEP_ALIVE_MAX_SECONDS) {
      return { invalid: true }
    }
    return seconds
  }
  if (value.length > PROVIDER_KEEP_ALIVE_MAX_LENGTH) return { invalid: true }
  return value
}

/** Разбор `concurrency`: пусто/**0** — без ограничения; целое 1..64 — значение. */
function buildConcurrency(raw: string): number | undefined | { invalid: true } {
  const value = raw.trim()
  if (value === '') return undefined
  if (!/^\d+$/.test(value)) return { invalid: true }
  const number = Number(value)
  if (number === 0) return undefined
  if (number < PROVIDER_CONCURRENCY_MIN || number > PROVIDER_CONCURRENCY_MAX) return { invalid: true }
  return number
}

/** Полная клиентская проверка черновика (для подсветки в форме). */
export function validateAdvancedDraft(draft: AdvancedDraft): AdvancedIssue[] {
  const issues: AdvancedIssue[] = []
  if (typeof buildKeepAlive(draft.keepAlive) === 'object') {
    issues.push({ field: 'keepAlive', code: 'keepAliveInvalid' })
  }
  if (typeof buildConcurrency(draft.concurrency) === 'object') {
    issues.push({ field: 'concurrency', code: 'concurrencyInvalid' })
  }
  const extraBody = buildExtraBody(draft.extraBody)
  if (!extraBody.ok) issues.push(...extraBody.issues)
  return issues
}

/**
 * Ключ словаря и параметры для проблемы черновика — одна точка перевода
 * кодов в текст (используется формой и панелью при отказе сохранения).
 */
export function advancedIssueMessage(issue: AdvancedIssue): {
  key: string
  params?: Record<string, string | number>
} {
  switch (issue.field) {
    case 'keepAlive':
      return {
        key: 'admin.providers.advanced.keepAliveInvalid',
        params: {
          maxLength: PROVIDER_KEEP_ALIVE_MAX_LENGTH,
          minSeconds: PROVIDER_KEEP_ALIVE_MIN_SECONDS,
          maxSeconds: PROVIDER_KEEP_ALIVE_MAX_SECONDS,
        },
      }
    case 'concurrency':
      return {
        key: 'admin.providers.advanced.concurrencyInvalid',
        params: { min: PROVIDER_CONCURRENCY_MIN, max: PROVIDER_CONCURRENCY_MAX },
      }
    default:
      switch (issue.code) {
        case 'emptyKey':
          return { key: 'admin.providers.advanced.extraBodyEmptyKey', params: { key: issue.key } }
        case 'forbiddenKey':
          return { key: 'admin.providers.advanced.extraBodyForbiddenKey', params: { key: issue.key } }
        case 'invalidJson':
          return { key: 'admin.providers.advanced.extraBodyInvalidJson', params: { key: issue.key } }
        case 'badValue':
          return { key: 'admin.providers.advanced.extraBodyBadValue', params: { key: issue.key } }
        case 'duplicateKey':
          return { key: 'admin.providers.advanced.extraBodyDuplicateKey', params: { key: issue.key } }
        default:
          return {
            key: 'admin.providers.advanced.extraBodyTooLarge',
            params: { bytes: issue.bytes, limit: PROVIDER_EXTRA_BODY_MAX_BYTES },
          }
      }
  }
}

/** Итог сборки payload: только **изменённые** поля и список проблем. */
export interface AdvancedPayloadResult {
  /** Тело запроса: `keep_alive`/`concurrency`/`extra_body` (снятие — явный `null`). */
  payload: Record<string, unknown>
  issues: AdvancedIssue[]
}

/**
 * Сборка payload записи провайдера.
 *
 * Поле уходит, **только если оно изменилось** относительно сохранённого
 * (`initial`): иначе сохранение формы затирало бы параметры, которых человек не
 * касался (`undefined` на сервере = «сохранить existing»). Очистка поля у
 * сущности, где оно было, отправляет явный `null` — иначе снять его нельзя.
 */
export function buildAdvancedPayload(
  draft: AdvancedDraft,
  initial: AdvancedDraft,
): AdvancedPayloadResult {
  const issues = validateAdvancedDraft(draft)
  const payload: Record<string, unknown> = {}

  if (draft.keepAlive.trim() !== initial.keepAlive.trim()) {
    const keepAlive = buildKeepAlive(draft.keepAlive)
    if (typeof keepAlive !== 'object') payload.keep_alive = keepAlive ?? null
  }

  if (draft.concurrency.trim() !== initial.concurrency.trim()) {
    const concurrency = buildConcurrency(draft.concurrency)
    if (typeof concurrency !== 'object') payload.concurrency = concurrency ?? null
  }

  const nextExtraBody = buildExtraBody(draft.extraBody)
  const prevExtraBody = buildExtraBody(initial.extraBody)
  if (nextExtraBody.ok && prevExtraBody.ok) {
    const next = nextExtraBody.value === undefined ? null : nextExtraBody.value
    const prev = prevExtraBody.value === undefined ? null : prevExtraBody.value
    if (JSON.stringify(next) !== JSON.stringify(prev)) {
      payload.extra_body = next
    }
  }

  return { payload, issues }
}

/**
 * Отличается ли черновик от сохранённого.
 *
 * Сравнение — по нормализованным значениям (те же разборы, что и в payload),
 * а не по сырому тексту: `'30m '` и `'30m'` — не изменение, а незаполненная
 * строка редактора — не удаление набора. Если собрать `extra_body` нельзя
 * (невалидный JSON в строке), сравнивается текст — бейдж «изменено» не должен
 * пропадать, пока человек правит значение.
 */
export function isAdvancedDraftChanged(draft: AdvancedDraft, initial: AdvancedDraft): boolean {
  if (draft.keepAlive.trim() !== initial.keepAlive.trim()) return true
  if (draft.concurrency.trim() !== initial.concurrency.trim()) return true

  const next = buildExtraBody(draft.extraBody)
  const prev = buildExtraBody(initial.extraBody)
  if (next.ok && prev.ok) {
    return JSON.stringify(next.value ?? null) !== JSON.stringify(prev.value ?? null)
  }
  return JSON.stringify(draft.extraBody) !== JSON.stringify(initial.extraBody)
}

/** Сохранены ли у провайдера расширенные параметры (для раскрытия блока). */
export function hasAdvancedSettings(provider?: ProviderInfo | null): boolean {
  if (!provider) return false
  const hasExtraBody = provider.extraBody !== undefined
    && provider.extraBody !== null
    && Object.keys(provider.extraBody).length > 0
  return provider.keepAlive !== undefined && provider.keepAlive !== null
    || provider.concurrency !== undefined && provider.concurrency !== null
    || hasExtraBody
}

/**
 * Размер в человекочитаемом виде (`41.2 GB`, `512 MB`) — для VRAM/весов
 * загруженной модели. Отрицательные/нечисловые значения — `—`.
 */
export function formatBytes(bytes: number, fractionDigits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 ? 0 : fractionDigits
  return `${value.toFixed(digits).replace(/\.0+$/, '')} ${units[unit]}`
}
