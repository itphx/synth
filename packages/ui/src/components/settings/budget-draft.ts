// Черновик правил бюджета (форма «Лимиты и бюджеты»).
//
// Форма редактирует числа строками (пустое поле = «лимита нет»), а контракт
// ждёт числа: `amount`/`tokens` **отсутствуют**, когда предела нет. Здесь —
// единственное место перевода `BudgetRule ⇄ BudgetRuleDraft` и валидации,
// чтобы компонент не собирал payload по месту (иначе «пусто» и `0` начнут
// означать разное в разных ветках формы).
//
// Валидация отдаёт **коды** (`BudgetRuleErrorCode`), а не тексты: тексты живут
// в i18n и подставляются в компоненте.

import {
  DEFAULT_BUDGET_BYPASS_ROLES,
  DEFAULT_BUDGET_MODE,
  DEFAULT_BUDGET_PERIOD,
  type BudgetMode,
  type BudgetPeriod,
  type BudgetRule,
  type BudgetsConfig,
} from '@itphx/synth-shared/types'

/** Тип секции `budgets` (общий контракт ADR-157). */
export type Budgets = BudgetsConfig

/** Роли вне лимита по умолчанию (контракт shared: `['ADMIN','LEAD']`). */
export const DEFAULT_BYPASS_ROLES: readonly string[] = DEFAULT_BUDGET_BYPASS_ROLES

/** Роли, которые можно выбрать в исключения (порядок — как в UI). */
export const BUDGET_ROLE_OPTIONS: readonly string[] = ['ADMIN', 'LEAD', 'USER', 'AUDITOR']

/** Режимы исчерпания в порядке сегментов формы. */
export const BUDGET_MODE_OPTIONS: readonly BudgetMode[] = ['soft', 'hard', 'both']

/** Периоды в порядке сегментов формы. */
export const BUDGET_PERIOD_OPTIONS: readonly BudgetPeriod[] = ['day', 'month']

/** Одно правило в виде формы: числа — строками, пусто = предела нет. */
export interface BudgetRuleDraft {
  period: BudgetPeriod
  /** Сумма денежного предела (`''` — предела нет). */
  amount: string
  /** ISO-код валюты предела (лимит в одной валюте). */
  currency: string
  /** Предел токенов (`''` — предела нет). */
  tokens: string
  mode: BudgetMode
  /** Роли вне лимита (пустой список допустим — «никого не исключаем»). */
  bypassRoles: string[]
}

/** Переопределение: id владельца + правило. */
export interface BudgetOverrideDraft {
  id: string
  rule: BudgetRuleDraft
}

/** Весь набор в виде формы (дефолты + упорядоченные переопределения). */
export interface BudgetsDraft {
  user: BudgetRuleDraft
  project: BudgetRuleDraft
  users: BudgetOverrideDraft[]
  projects: BudgetOverrideDraft[]
}

/** Коды ошибок правила (тексты — в i18n). */
export type BudgetRuleErrorCode = 'amountInvalid' | 'tokensInvalid' | 'currencyRequired' | 'ruleEmpty'

/** Ошибки правила по полям (`undefined` — поле валидно). */
export interface BudgetRuleErrors {
  amount?: BudgetRuleErrorCode
  tokens?: BudgetRuleErrorCode
  currency?: BudgetRuleErrorCode
  /** Общая ошибка правила (например, «не задан ни один предел»). */
  rule?: BudgetRuleErrorCode
}

/** Валюта предела по умолчанию, если правило её не задало. */
export const DEFAULT_BUDGET_CURRENCY = 'USD'

/** Пустой черновик правила: пределов нет, период/режим — дефолты контракта. */
export function emptyRuleDraft(period: BudgetPeriod = DEFAULT_BUDGET_PERIOD): BudgetRuleDraft {
  return {
    period,
    amount: '',
    currency: DEFAULT_BUDGET_CURRENCY,
    tokens: '',
    mode: DEFAULT_BUDGET_MODE,
    bypassRoles: [...DEFAULT_BYPASS_ROLES],
  }
}

/** Правило контракта → черновик (отсутствующий предел — пустая строка). */
export function toRuleDraft(rule?: BudgetRule | null): BudgetRuleDraft {
  const base = emptyRuleDraft(rule?.period ?? DEFAULT_BUDGET_PERIOD)
  if (!rule) return base
  return {
    period: rule.period ?? base.period,
    amount: rule.cost ? String(rule.cost.amount) : '',
    currency: rule.cost?.currency?.trim() || base.currency,
    tokens: rule.tokens === undefined ? '' : String(rule.tokens),
    mode: rule.mode ?? base.mode,
    bypassRoles: rule.bypassRoles ? [...rule.bypassRoles] : base.bypassRoles,
  }
}

/** Строка → неотрицательное конечное число (`''`/мусор — `undefined`). */
function parseNumber(raw: string): number | undefined {
  const text = raw.trim()
  if (text === '') return undefined
  const value = Number(text)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Валиден ли черновик правила; `ruleEmpty` — если не задан ни один предел. */
export function validateRuleDraft(draft: BudgetRuleDraft): BudgetRuleErrors {
  const errors: BudgetRuleErrors = {}
  const amountText = draft.amount.trim()
  const tokensText = draft.tokens.trim()

  if (amountText !== '') {
    const amount = parseNumber(amountText)
    if (amount === undefined) errors.amount = 'amountInvalid'
    if (draft.currency.trim() === '') errors.currency = 'currencyRequired'
  }
  if (tokensText !== '') {
    const tokens = parseNumber(tokensText)
    // Токены — целое: дробный предел не имеет смысла (и сервер его отвергнет).
    if (tokens === undefined || !Number.isInteger(tokens)) errors.tokens = 'tokensInvalid'
  }
  return errors
}

/** Есть ли в правиле хотя бы один предел. */
export function ruleHasLimit(draft: BudgetRuleDraft): boolean {
  return draft.amount.trim() !== '' || draft.tokens.trim() !== ''
}

/**
 * Черновик → правило контракта.
 *
 * Предел попадает в payload **только** при валидном значении: иначе форма
 * отправила бы `NaN`/отрицательное число, а сервер ответил бы `400`. Порядок
 * ролей нормализуется по `BUDGET_ROLE_OPTIONS` (детерминированный payload).
 */
export function fromRuleDraft(draft: BudgetRuleDraft): BudgetRule {
  const rule: BudgetRule = { period: draft.period, mode: draft.mode }
  const amount = parseNumber(draft.amount)
  const currency = draft.currency.trim()
  if (amount !== undefined && currency !== '') rule.cost = { amount, currency }
  const tokens = parseNumber(draft.tokens)
  if (tokens !== undefined && Number.isInteger(tokens)) rule.tokens = tokens
  const selected = new Set(draft.bypassRoles)
  rule.bypassRoles = BUDGET_ROLE_OPTIONS.filter((role) => selected.has(role))
  // Роли вне фиксированного списка (старое значение/кастом) не теряем.
  for (const role of draft.bypassRoles) {
    if (!BUDGET_ROLE_OPTIONS.includes(role)) rule.bypassRoles.push(role)
  }
  return rule
}

/** Набор контракта → черновик формы. */
export function toBudgetsDraft(budgets: Budgets | null | undefined): BudgetsDraft {
  return {
    user: toRuleDraft(budgets?.defaults?.user),
    project: toRuleDraft(budgets?.defaults?.project),
    users: Object.entries(budgets?.users ?? {}).map(([id, rule]) => ({ id, rule: toRuleDraft(rule) })),
    projects: Object.entries(budgets?.projects ?? {}).map(([id, rule]) => ({
      id,
      rule: toRuleDraft(rule),
    })),
  }
}

/** Переопределения → словарь (`id → правило`), пустые записи отбрасываются. */
function overridesToRecord(entries: BudgetOverrideDraft[]): Record<string, BudgetRule> | undefined {
  const out: Record<string, BudgetRule> = {}
  for (const entry of entries) {
    const id = entry.id.trim()
    if (id === '') continue
    out[id] = fromRuleDraft(entry.rule)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Черновик → набор контракта.
 *
 * Дефолт попадает в payload только если у него есть предел (пустая форма =
 * «лимита нет», а не «правило с пустым периодом»). Пустые блоки не создаются —
 * payload не засоряется `{defaults:{}}`.
 */
export function fromBudgetsDraft(draft: BudgetsDraft): Budgets {
  const out: Budgets = {}
  const defaults: NonNullable<Budgets['defaults']> = {}
  if (ruleHasLimit(draft.user)) defaults.user = fromRuleDraft(draft.user)
  if (ruleHasLimit(draft.project)) defaults.project = fromRuleDraft(draft.project)
  if (Object.keys(defaults).length > 0) out.defaults = defaults
  const users = overridesToRecord(draft.users)
  if (users) out.users = users
  const projects = overridesToRecord(draft.projects)
  if (projects) out.projects = projects
  return out
}

/** Есть ли несохранённые изменения (сравнение по нормализованному payload). */
export function budgetsDraftDirty(draft: BudgetsDraft, saved: Budgets | null | undefined): boolean {
  return JSON.stringify(fromBudgetsDraft(draft)) !== JSON.stringify(fromBudgetsDraft(toBudgetsDraft(saved)))
}

/** id переопределения занят (сравнение без учёта регистра и пробелов по краям). */
export function overrideIdTaken(
  entries: BudgetOverrideDraft[],
  id: string,
  exceptId?: string,
): boolean {
  const needle = id.trim().toLowerCase()
  if (needle === '') return false
  const skip = exceptId?.trim().toLowerCase()
  return entries.some((entry) => {
    const key = entry.id.trim().toLowerCase()
    return key === needle && key !== skip
  })
}
