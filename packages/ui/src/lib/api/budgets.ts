// budgets: лимиты и бюджеты расхода (ADR-157, раздел «Лимиты и бюджеты»).
//
// Серверный контракт (core, `server/routes/settings-budgets.ts`):
//   GET    /api/v2/settings/budgets        → снимок эффективной секции
//            (`value`), сохранённая runtime-секция (`saved`), база без runtime
//            (`defaults`), источник (`source`), env-фиксация (`envLocked`);
//   PUT    /api/v2/settings/budgets        `{...BudgetsConfig}` — полная замена
//            секции (валидация zod: `amount >= 0`, валюта, `tokens >= 0`);
//            `400 VALIDATION_ERROR` — мусор в теле;
//   DELETE /api/v2/settings/budgets        → сброс runtime к config/default;
//   GET    /api/v2/settings/budgets/usage?userId=&projectId= → расход за период
//            с разбивкой по валютам и состоянием `exceeded`.
//
// Типы — общий контракт `@itphx/synth-shared/types` (ADR-157): дублировать их в
// UI нельзя, иначе поле «уедет» на одной стороне и останется на другой.
//
// Семантика (её же объясняет UI):
//  - лимит задаётся в **одной** валюте; расход в другой валюте не смешивается и
//    показывается отдельной строкой (`costByCurrency`);
//  - период — календарный день/месяц **UTC**;
//  - `soft` — текущий ход доигрывается, `hard` — новые запросы отклоняются
//    (`429 BUDGET_EXHAUSTED`), `both` — и то, и другое (дефолт);
//  - `bypassRoles` (по умолчанию `['ADMIN','LEAD']`) — роли вне лимита.

import {
  normalizeBudgetsConfig,
  type BudgetCostLimit,
  type BudgetExceeded,
  type BudgetMode,
  type BudgetPeriod,
  type BudgetRule,
  type BudgetScopeUsage,
  type BudgetUsageReport,
  type BudgetsConfig,
} from '@itphx/synth-shared/types'

import { BASE_URL, fetchJSON } from './base'

export type {
  BudgetCostLimit,
  BudgetExceeded,
  BudgetMode,
  BudgetPeriod,
  BudgetRule,
  BudgetScopeUsage,
  BudgetUsageReport,
}

/** Набор правил инстанса — алиас общего типа секции `budgets`. */
export type Budgets = BudgetsConfig

/** Денежный предел правила (сумма в одной валюте). */
export type BudgetCost = BudgetCostLimit

/** Расход одной области (пользователь/проект) — алиас общего типа. */
export type BudgetUsageEntry = BudgetScopeUsage

/** Ответ `GET /settings/budgets/usage`. */
export type BudgetUsage = BudgetUsageReport

/** Источник эффективного значения (env > runtime > config > default). */
export type BudgetsSource = 'env' | 'runtime' | 'config' | 'default'

/** Ответ `GET/PUT/DELETE /api/v2/settings/budgets`. */
export interface BudgetsSettings {
  /** Эффективные правила (то, что реально действует). */
  value: Budgets
  /** Сохранённая runtime-секция (`null` — не задана, действует база). */
  saved: Budgets | null
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: Budgets
  source: BudgetsSource
  /** Env зафиксировал значения — из UI не изменить. */
  envLocked: boolean
  /** Применяется без рестарта (`false` в текущем контракте). */
  restartRequired: boolean
}

/** Параметры запроса расхода (пустые значения не передаются). */
export interface BudgetUsageParams {
  userId?: string
  projectId?: string
}

const SOURCES: readonly BudgetsSource[] = ['env', 'runtime', 'config', 'default']

function isSource(value: unknown): value is BudgetsSource {
  return typeof value === 'string' && (SOURCES as readonly string[]).includes(value)
}

/** Секция из ответа: толерантная нормализация общего контракта. */
function sectionOf(raw: unknown): Budgets {
  return normalizeBudgetsConfig(raw) ?? {}
}

function normalizeSettings(raw: unknown): BudgetsSettings {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const saved = body.saved
  const hasSaved = saved !== null && saved !== undefined
  return {
    // Ответ бывает и «обёрнутым» (`{value}`), и плоским (сама секция): читаем
    // оба варианта, иначе форма теряла бы действующие правила.
    value: sectionOf(body.value ?? body),
    // `null` (runtime-секции нет) отличим от пустой секции: от этого зависит
    // доступность Reset.
    saved: hasSaved ? sectionOf(saved) : null,
    defaults: sectionOf(body.defaults),
    source: isSource(body.source) ? body.source : 'default',
    envLocked: body.envLocked === true,
    restartRequired: body.restartRequired === true,
  }
}

export const budgetsApi = {
  /** `GET /settings/budgets` — эффективные правила и состояние источников. */
  async getBudgets(): Promise<BudgetsSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/budgets`)
    return normalizeSettings(raw)
  },

  /**
   * `PUT /settings/budgets` — сохранение секции целиком.
   *
   * Тело — сама секция (`{defaults, users, projects}`): так её принимает
   * `settings-budgets` (по образцу плоского `PUT /settings/limits`). Дополнительно
   * кладём ту же секцию под `value` — это форма, в которой секцию описывает
   * контракт раздела; неизвестный ключ zod отбрасывает, а сервер, читающий
   * `{value}`, получает данные. Дублирование снимается, когда форма тела будет
   * одна (см. `budgets.test.ts` — тест фиксирует оба ключа).
   */
  async saveBudgets(value: Budgets): Promise<BudgetsSettings> {
    const config = normalizeBudgetsConfig(value) ?? {}
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/budgets`, {
      method: 'PUT',
      body: JSON.stringify({ ...config, value: config }),
    })
    return normalizeSettings(raw)
  },

  /** `DELETE /settings/budgets` — сброс runtime-секции к базе (config/default). */
  async resetBudgets(): Promise<BudgetsSettings> {
    const raw = await fetchJSON<Record<string, unknown>>(`${BASE_URL}/settings/budgets`, {
      method: 'DELETE',
    })
    return normalizeSettings(raw)
  },

  /**
   * `GET /settings/budgets/usage` — текущий расход за период.
   *
   * Расход считается по календарному дню/месяцу UTC; валюты не суммируются.
   */
  async getBudgetUsage(params?: BudgetUsageParams): Promise<BudgetUsage> {
    const query = new URLSearchParams()
    const userId = params?.userId?.trim()
    const projectId = params?.projectId?.trim()
    if (userId) query.set('userId', userId)
    if (projectId) query.set('projectId', projectId)
    const qs = query.toString()
    const raw = await fetchJSON<Record<string, unknown>>(
      `${BASE_URL}/settings/budgets/usage${qs ? `?${qs}` : ''}`,
    )
    const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const usage: BudgetUsage = {}
    const user = normalizeUsageScope(body.user)
    if (user) usage.user = user
    const project = normalizeUsageScope(body.project)
    if (project) usage.project = project
    if (body.degraded === true) usage.degraded = true
    return usage
  },
}

/** Неотрицательное конечное число (иначе `undefined`). */
function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Расход по валютам: только неотрицательные числа (`ISO → сумма`). */
function normalizeCostMap(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [currency, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = currency.trim()
    const amount = nonNegative(value)
    if (key === '' || amount === undefined) continue
    out[key] = amount
  }
  return out
}

/** Область расхода; без периода считать нечего — `undefined`. */
function normalizeUsageScope(raw: unknown): BudgetScopeUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const body = raw as Record<string, unknown>
  const period = body.period
  if (period !== 'day' && period !== 'month') return undefined
  const exceeded = body.exceeded
  const scope: BudgetScopeUsage = {
    period,
    from: typeof body.from === 'string' ? body.from : '',
    to: typeof body.to === 'string' ? body.to : '',
    costByCurrency: normalizeCostMap(body.costByCurrency),
    tokens: nonNegative(body.tokens) ?? 0,
    exceeded: exceeded === 'soft' || exceeded === 'hard' ? exceeded : 'none',
  }
  const limitCost = body.limitCost
  if (limitCost && typeof limitCost === 'object' && !Array.isArray(limitCost)) {
    const cost = limitCost as Record<string, unknown>
    const amount = nonNegative(cost.amount)
    const currency = typeof cost.currency === 'string' ? cost.currency.trim() : ''
    if (amount !== undefined && currency !== '') scope.limitCost = { amount, currency }
  }
  const limitTokens = nonNegative(body.limitTokens)
  if (limitTokens !== undefined) scope.limitTokens = limitTokens
  return scope
}
