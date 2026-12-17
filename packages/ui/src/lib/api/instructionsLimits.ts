// Проектные инструкции (AGENTS.md): лимиты уровня инстанса (`context.instructions`).
//
// Настройка уровня инстанса (`GET/PUT/DELETE /api/v2/settings/instructions`):
// сколько символов корневого файла попадает в контекст (`maxChars`), сколько
// символов инструкций подкаталога подгружается в результат тула (`lazyMaxChars`)
// и с какого суммарного объёма показывать предупреждение над композером
// (`totalMaxChars` — жёсткий порог, а не лимит чтения).
// Сервер проверяет лимиты на чтении инструкций, клиент — заранее, чтобы не
// отправлять заведомо отклоняемое значение.
//
// UI-правило: неизвестный ответ/ошибка/404 (старый сервер, гибрид) — работаем
// с дефолтами `10000/3000/524288` и не падаем.

import { useEffect, useSyncExternalStore } from 'react'
import { BASE_URL, fetchJSON } from './base'

/** Лимиты проектных инструкций уровня инстанса. */
export interface InstructionsLimits {
  /** Максимум символов корневого файла, попадающих в контекст. */
  maxChars: number
  /** Максимум символов инструкций подкаталога, подгружаемых в результат тула. */
  lazyMaxChars: number
  /**
   * Порог предупреждения: суммарный объём загруженных инструкций, выше которого
   * над композером показывается баннер. Не лимит чтения — только сигнал.
   */
  totalMaxChars: number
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
  maxChars: 10_000,
  lazyMaxChars: 3_000,
  totalMaxChars: 524_288,
}

/** Допустимые границы полей (валидация до PUT и подсказки в UI). */
export const INSTRUCTIONS_LIMITS_BOUNDS: Record<keyof InstructionsLimits, { min: number; max: number }> = {
  maxChars: { min: 1_000, max: 500_000 },
  lazyMaxChars: { min: 1_000, max: 200_000 },
  totalMaxChars: { min: 1_000, max: 1_000_000 },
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
    totalMaxChars: isPositiveInteger(body.totalMaxChars)
      ? body.totalMaxChars
      : DEFAULT_INSTRUCTIONS_LIMITS.totalMaxChars,
  }
}

function normalizeSaved(raw: unknown): Partial<InstructionsLimits> | null {
  if (!raw || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  const saved: Partial<InstructionsLimits> = {}
  if (isPositiveInteger(body.maxChars)) saved.maxChars = body.maxChars
  if (isPositiveInteger(body.lazyMaxChars)) saved.lazyMaxChars = body.lazyMaxChars
  if (isPositiveInteger(body.totalMaxChars)) saved.totalMaxChars = body.totalMaxChars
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
  const settings = normalizeSettings(raw)
  syncCache(settings.limits)
  return settings
}

/**
 * `DELETE /settings/instructions` — сброс runtime-значения к config/default.
 */
export async function deleteInstructionsLimits(): Promise<InstructionsLimitsSettings> {
  const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/instructions`, {
    method: 'DELETE',
  })
  const settings = normalizeSettings(raw)
  syncCache(settings.limits)
  return settings
}

/**
 * `GET /settings/instructions`. Любая ошибка (сеть, 404, старый сервер) — `null`:
 * вызывающий берёт дефолт, а не показывает ложный порог.
 */
export async function getInstructionsLimits(): Promise<InstructionsLimitsSettings | null> {
  try {
    return await fetchInstructionsLimits()
  } catch {
    return null
  }
}

// --- Кэш на модуль -----------------------------------------------------------
// Порог предупреждения — инстанс-настройка, а не поток данных: читается один раз
// за жизнь вкладки. Повторный `GET` на каждый баннер/панель был бы лишним трафиком.

let cachedLimits: InstructionsLimits | null = null
let inflight: Promise<InstructionsLimits> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** Обновляет модульный кэш после успешной мутации и будит подписчиков. */
function syncCache(limits: InstructionsLimits): void {
  cachedLimits = limits
  emit()
}

/** Текущий порог предупреждения (для тестов и не-React потребителей). */
export function getInstructionsTotalLimit(): number {
  return (cachedLimits ?? DEFAULT_INSTRUCTIONS_LIMITS).totalMaxChars
}

/** Загружает лимиты (идемпотентно; ошибка → дефолт). */
export async function loadInstructionsLimits(): Promise<InstructionsLimits> {
  if (cachedLimits !== null) return cachedLimits
  if (!inflight) {
    inflight = getInstructionsLimits()
      .then((settings) => {
        cachedLimits = settings?.limits ?? DEFAULT_INSTRUCTIONS_LIMITS
        emit()
        return cachedLimits
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Порог предупреждения о суммарном объёме инструкций (live, дефолт 524 288).
 *
 * Нужен баннеру над композером: он сравнивает `totalBySession` с этим числом.
 * Пока настройка не загрузилась — действует дефолт (баннер не «прыгает»).
 */
export function useInstructionsTotalLimit(): number {
  const limit = useSyncExternalStore(
    subscribe,
    getInstructionsTotalLimit,
    getInstructionsTotalLimit,
  )
  useEffect(() => {
    void loadInstructionsLimits()
  }, [])
  return limit
}

/**
 * Сброс кэша — только для тестов (лимиты живут на модуль). Аргумент позволяет
 * задать значение без похода в API.
 */
export function resetInstructionsLimitsCache(limits: InstructionsLimits | null = null): void {
  cachedLimits = limits
  inflight = null
  emit()
}
