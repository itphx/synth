// Проектные лимиты инструкций (AGENTS.md) — настройка уровня проекта.
//
// `GET/PUT/DELETE /api/v2/projects/:id/instructions`: сколько символов корневого
// файла попадает в контекст (`maxChars`) и сколько символов инструкций
// подкаталога подгружается в результат тула (`lazyMaxChars`) **для этого
// проекта**. Значения перекрывают инстансные (`settings/instructions`), а
// отсутствие проектного значения означает «действует инстанс».
//
// `null` в теле `PUT` — сброс конкретного поля к инстансному значению (не «0» и
// не «не менять»): поэтому тип патча допускает `null` у каждого поля.
//
// UI-правило: неизвестный ответ/ошибка/404 (старый сервер, гибрид) — работаем
// с дефолтами и не падаем.

import { BASE_URL, fetchJSON } from './base'

/** Лимиты инструкций уровня проекта. */
export interface ProjectInstructionsLimits {
  /** Максимум символов корневого файла, попадающих в контекст. */
  maxChars: number
  /** Максимум символов инструкций подкаталога, подгружаемых в результат тула. */
  lazyMaxChars: number
}

/** Источник эффективного значения (project > runtime > config > default). */
export type ProjectInstructionsSource = 'project' | 'runtime' | 'config' | 'default'

/** Ответ `GET/PUT/DELETE /api/v2/projects/:id/instructions`. */
export interface ProjectInstructionsSettings {
  /** Эффективные лимиты. */
  limits: ProjectInstructionsLimits
  /** Сохранённый проектный патч (`null` — проектных значений нет). */
  saved?: Partial<ProjectInstructionsLimits> | null
  /** База без проектного патча (к чему вернёт сброс). */
  defaults?: ProjectInstructionsLimits
  /** Источник эффективного значения. */
  source?: ProjectInstructionsSource
  /** Применяется сразу — рестарт не требуется. */
  restartRequired?: boolean
}

/** Тело `PUT /projects/:id/instructions`: `null` — сброс поля. */
export type ProjectInstructionsPatch = {
  [K in keyof ProjectInstructionsLimits]?: number | null
}

/** Дефолт, когда API недоступен/не знает настройки. */
export const DEFAULT_PROJECT_INSTRUCTIONS_LIMITS: ProjectInstructionsLimits = {
  maxChars: 10_000,
  lazyMaxChars: 3_000,
}

/** Допустимые границы полей (валидация до PUT и подсказки в UI). */
export const PROJECT_INSTRUCTIONS_LIMITS_BOUNDS: Record<
  keyof ProjectInstructionsLimits,
  { min: number; max: number }
> = {
  maxChars: { min: 1_000, max: 500_000 },
  lazyMaxChars: { min: 1_000, max: 200_000 },
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

function isSource(value: unknown): value is ProjectInstructionsSource {
  return (
    value === 'project' || value === 'runtime' || value === 'config' || value === 'default'
  )
}

/** Нормализует частичный объект лимитов: известные поля поверх дефолта. */
function normalizeLimits(raw: unknown): ProjectInstructionsLimits {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    maxChars: isPositiveInteger(body.maxChars)
      ? body.maxChars
      : DEFAULT_PROJECT_INSTRUCTIONS_LIMITS.maxChars,
    lazyMaxChars: isPositiveInteger(body.lazyMaxChars)
      ? body.lazyMaxChars
      : DEFAULT_PROJECT_INSTRUCTIONS_LIMITS.lazyMaxChars,
  }
}

function normalizeSaved(raw: unknown): Partial<ProjectInstructionsLimits> | null {
  if (!raw || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  const saved: Partial<ProjectInstructionsLimits> = {}
  if (isPositiveInteger(body.maxChars)) saved.maxChars = body.maxChars
  if (isPositiveInteger(body.lazyMaxChars)) saved.lazyMaxChars = body.lazyMaxChars
  return Object.keys(saved).length > 0 ? saved : null
}

/**
 * Разбор ответа `GET/PUT/DELETE /projects/:id/instructions`. Терпим к старому
 * серверу: отсутствующие поля не ломают чтение, лимиты деградируют к дефолтам.
 * Плоская форма `{maxChars,lazyMaxChars}` (сервер без обёртки) тоже понимается.
 */
function normalizeSettings(raw: unknown): ProjectInstructionsSettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const limitsSource = body.limits ?? body
  return {
    limits: normalizeLimits(limitsSource),
    saved: normalizeSaved(body.saved),
    defaults: normalizeLimits(body.defaults ?? DEFAULT_PROJECT_INSTRUCTIONS_LIMITS),
    source: isSource(body.source) ? body.source : undefined,
    restartRequired: body.restartRequired === true,
  }
}

/** `GET /projects/:id/instructions` — эффективные лимиты проекта. */
export async function fetchProjectInstructions(
  projectId: string,
): Promise<ProjectInstructionsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(
    `${BASE_URL}/projects/${encodeURIComponent(projectId)}/instructions`,
  )
  return normalizeSettings(raw)
}

/**
 * `PUT /projects/:id/instructions` `{limits}` — проектный патч. `null` у поля
 * снимает проектное значение (действует инстансное).
 */
export async function putProjectInstructions(
  projectId: string,
  patch: ProjectInstructionsPatch,
): Promise<ProjectInstructionsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(
    `${BASE_URL}/projects/${encodeURIComponent(projectId)}/instructions`,
    { method: 'PUT', body: JSON.stringify({ limits: patch }) },
  )
  return normalizeSettings(raw)
}

/** `DELETE /projects/:id/instructions` — сброс всех проектных значений. */
export async function deleteProjectInstructions(
  projectId: string,
): Promise<ProjectInstructionsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(
    `${BASE_URL}/projects/${encodeURIComponent(projectId)}/instructions`,
    { method: 'DELETE' },
  )
  return normalizeSettings(raw)
}
