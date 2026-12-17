// Проектные инструкции (AGENTS.md): лимиты уровня инстанса (`context.instructions`).
//
// Настройка уровня инстанса (`GET/PUT/DELETE /api/v2/settings/instructions`):
// сколько символов корневого файла попадает в контекст (`maxChars`) и сколько
// символов инструкций подкаталога подгружается в результат тула (`lazyMaxChars`).
// Сервер проверяет лимиты на чтении инструкций, клиент — заранее, чтобы не
// отправлять заведомо отклоняемое значение.
//
// UI-правило: неизвестный ответ/ошибка/404 (старый сервер, гибрид) — работаем
// с дефолтами `60000/20000` и не падаем.

import { BASE_URL, fetchJSON } from './base'

/** Лимиты проектных инструкций уровня инстанса. */
export interface InstructionsLimits {
  /** Максимум символов корневого файла, попадающих в контекст. */
  maxChars: number
  /** Максимум символов инструкций подкаталога, подгружаемых в результат тула. */
  lazyMaxChars: number
}

/** Источник эффективного значения (runtime > config > default). */
export type InstructionsLimitsSource = 'runtime' | 'config' | 'default'

/** Ответ `GET/PUT/DELETE /api/v2/settings/instructions`. */
export interface InstructionsLimitsSettings {
  /** Эффективные лимиты. */
  limits: InstructionsLimits
  /** Сохранённый runtime-патч (`null`/отсутствует — runtime не задан). */
  saved?: Partial<InstructionsLimits> | null
  /** База без runtime (к чему вернёт сброс). */
  defaults?: InstructionsLimits
  /** Источник эффективного значения. */
  source?: InstructionsLimitsSource
  /** Применяется сразу — рестарт не требуется. */
  restartRequired?: boolean
}

/** Дефолт, когда API недоступен/не знает настройки. */
export const DEFAULT_INSTRUCTIONS_LIMITS: InstructionsLimits = {
  maxChars: 60_000,
  lazyMaxChars: 20_000,
}

/** Допустимые границы полей (валидация до PUT и подсказки в UI). */
export const INSTRUCTIONS_LIMITS_BOUNDS: Record<keyof InstructionsLimits, { min: number; max: number }> = {
  maxChars: { min: 1_000, max: 500_000 },
  lazyMaxChars: { min: 1_000, max: 200_000 },
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isSource(value: unknown): value is InstructionsLimitsSource {
  return value === 'runtime' || value === 'config' || value === 'default'
}

/** Нормализует частичный объект лимитов: известные поля поверх дефолта. */
function normalizeLimits(raw: unknown): InstructionsLimits {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    maxChars: isPositiveInteger(body.maxChars)
      ? body.maxChars
      : DEFAULT_INSTRUCTIONS_LIMITS.maxChars,
    lazyMaxChars: isPositiveInteger(body.lazyMaxChars)
      ? body.lazyMaxChars
      : DEFAULT_INSTRUCTIONS_LIMITS.lazyMaxChars,
  }
}

function normalizeSaved(raw: unknown): Partial<InstructionsLimits> | null {
  if (!raw || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  const saved: Partial<InstructionsLimits> = {}
  if (isPositiveInteger(body.maxChars)) saved.maxChars = body.maxChars
  if (isPositiveInteger(body.lazyMaxChars)) saved.lazyMaxChars = body.lazyMaxChars
  return Object.keys(saved).length > 0 ? saved : null
}

/**
 * Разбор ответа `GET/PUT/DELETE /settings/instructions`. Терпим к старому
 * серверу: отсутствующие поля не ломают чтение, лимиты деградируют к дефолтам.
 * Плоская форма `{maxChars,lazyMaxChars}` (на случай сервера без обёртки) тоже
 * понимается.
 */
function normalizeSettings(raw: unknown): InstructionsLimitsSettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const limitsSource = body.limits ?? body
  return {
    limits: normalizeLimits(limitsSource),
    saved: normalizeSaved(body.saved),
    defaults: normalizeLimits(body.defaults ?? DEFAULT_INSTRUCTIONS_LIMITS),
    source: isSource(body.source) ? body.source : undefined,
    restartRequired: body.restartRequired === true,
  }
}

/**
 * `GET /settings/instructions` со строгой ошибкой — для админ-раздела:
 * он показывает причину сбоя и кнопку «Повторить», а не молча деградирует.
 */
export async function fetchInstructionsLimits(): Promise<InstructionsLimitsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/instructions`)
  return normalizeSettings(raw)
}

/**
 * `PUT /settings/instructions` `{limits}` — runtime-override. Применяется сразу
 * (сервер читает лимиты на каждой операции с инструкциями).
 */
export async function putInstructionsLimits(
  patch: Partial<InstructionsLimits>,
): Promise<InstructionsLimitsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/instructions`, {
    method: 'PUT',
    body: JSON.stringify({ limits: patch }),
  })
  return normalizeSettings(raw)
}

/**
 * `DELETE /settings/instructions` — сброс runtime-значения к config/default.
 */
export async function deleteInstructionsLimits(): Promise<InstructionsLimitsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/instructions`, {
    method: 'DELETE',
  })
  return normalizeSettings(raw)
}
