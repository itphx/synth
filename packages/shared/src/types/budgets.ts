/**
 * ADR-157: лимиты на пользователя/проект по стоимости и токенам.
 *
 * ## Решение владельца (контракт)
 *
 * - **Одна валюта на лимит**: `BudgetRule.cost` несёт `{amount, currency}`, и
 *   правило сравнивает расход **только в своей валюте**. Расход в другой валюте
 *   не смешивается (курсов в инстансе нет) — он показывается отдельно в отчёте
 *   `GET /api/v2/settings/budgets/usage`.
 * - **Период — календарный** `day` | `month` в **UTC** (сутки/месяц роллапов
 *   аналитики, ADR-102): окно считается от начала суток/месяца до текущего дня.
 * - **Режим**: `soft` — разрешено завершить текущий ход (модель получает
 *   уведомление «бюджет исчерпан, заверши работу»); `hard` — новые запросы не
 *   принимаются (отказ до постановки в очередь); `both` — и то, и другое
 *   (дефолт).
 * - **Bypass**: роли из `bypassRoles` (дефолт `ADMIN`/`LEAD`) лимит не
 *   применяют — иначе администратор запирает сам себя, а сквозной обзор
 *   перестаёт быть сквозным (то же правило, что у ACL моделей).
 *
 * Типы — провод и порт хранения; чтение runtime-секции толерантно
 * (`normalizeBudgetRule`), запись валидируется zod-схемой
 * (`budgetsConfigSchema` в `schemas/index.ts`).
 */

/** Период лимита: календарные сутки/месяц UTC. */
export const BUDGET_PERIODS = ['day', 'month'] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

/** Режим лимита. `soft` — доиграть ход, `hard` — не принимать новый, `both` — оба. */
export const BUDGET_MODES = ['soft', 'hard', 'both'] as const;
export type BudgetMode = (typeof BUDGET_MODES)[number];

/** Область лимита (ось учёта). */
export const BUDGET_SCOPES = ['user', 'project'] as const;
export type BudgetScope = (typeof BUDGET_SCOPES)[number];

/**
 * Роли, которым лимит не указ, по умолчанию: `ADMIN` (управляет лимитами) и
 * `LEAD` (сквозной обзор инстанса). Настраивается полем `bypassRoles`.
 */
export const DEFAULT_BUDGET_BYPASS_ROLES: readonly string[] = ['ADMIN', 'LEAD'];

/** Предел числа записей в `users`/`projects` (одна карта — не склад). */
export const MAX_BUDGET_RECORDS = 500;

/** Предел числа ролей в `bypassRoles` одной записи. */
export const MAX_BUDGET_BYPASS_ROLES = 16;

/** Дефолтный период правила. */
export const DEFAULT_BUDGET_PERIOD: BudgetPeriod = 'day';

/** Дефолтный режим правила. */
export const DEFAULT_BUDGET_MODE: BudgetMode = 'both';

/** Денежный лимит: сумма в одной валюте (ISO-код из `CURRENCIES`). */
export interface BudgetCostLimit {
  /** Порог, `>= 0` (`0` — «бюджета нет»: любой расход превышает). */
  amount: number;
  /** Валюта лимита (RUB/USD/CNY — поддерживаемые каталогом провайдеров). */
  currency: string;
}

/** Правило лимита пользователя/проекта. */
export interface BudgetRule {
  /** Период (дефолт `day`). */
  period?: BudgetPeriod;
  /** Лимит стоимости в одной валюте; не задан — только токены. */
  cost?: BudgetCostLimit;
  /** Лимит суммарных токенов (input+output+cache+reasoning); `>= 0`. */
  tokens?: number;
  /** Режим (дефолт `both`). */
  mode?: BudgetMode;
  /** Роли-исключения (дефолт `ADMIN`/`LEAD`). */
  bypassRoles?: string[];
}

/** Секция `budgets` runtime-настроек. */
export interface BudgetsConfig {
  /** Лимиты по умолчанию для всех пользователей/проектов. */
  defaults?: { user?: BudgetRule; project?: BudgetRule };
  /** Индивидуальные лимиты пользователей (ключ — `userId`). */
  users?: Record<string, BudgetRule>;
  /** Индивидуальные лимиты проектов (ключ — `projectId`). */
  projects?: Record<string, BudgetRule>;
}

/**
 * Состояние превышения области: `none` — в пределах, `soft` — исчерпан мягкий
 * режим (ход доигрывается), `hard` — исчерпан жёсткий (новые запросы не
 * принимаются).
 */
export type BudgetExceeded = 'none' | 'soft' | 'hard';

/** Расход области за период (сырые суммы; валюта → сумма). */
export interface BudgetUsageAmounts {
  /** Стоимость по валютам (только реально потраченные валюты). */
  costByCurrency: Record<string, number>;
  /** Суммарные токены за период. */
  tokens: number;
}

/** Отчёт по одной области (`GET /settings/budgets/usage`). */
export interface BudgetScopeUsage extends BudgetUsageAmounts {
  /** Эффективный период правила. */
  period: BudgetPeriod;
  /** Начало окна (`YYYY-MM-DD`, UTC). */
  from: string;
  /** Конец окна (`YYYY-MM-DD`, UTC) — текущие сутки. */
  to: string;
  /** Лимит стоимости правила (только если задан). */
  limitCost?: BudgetCostLimit;
  /** Лимит токенов правила (только если задан). */
  limitTokens?: number;
  /** Итоговое состояние области. */
  exceeded: BudgetExceeded;
}

/**
 * Ответ `GET /api/v2/settings/budgets/usage`: расход за период по областям
 * `user`/`project` с разбивкой по валютам. Область опускается, если она не
 * запрошена; правило для неё может отсутствовать — тогда запись несёт расход без
 * пределов (`limitCost`/`limitTokens` не заданы, `exceeded: 'none'`).
 */
export interface BudgetUsageReport {
  user?: BudgetScopeUsage;
  project?: BudgetScopeUsage;
  /**
   * Роллапы недоступны (деградированное хранилище): цифры пустые, а лимит
   * действует **fail-closed** (см. ADR-157 §«Учёт»).
   */
  degraded?: boolean;
}

/**
 * Толерантная нормализация правила из хранилища (JSON-файл мог быть правлен
 * руками): неизвестные значения отбрасываются, `undefined` — правила нет.
 *
 * Пустое правило (`{}`) сохраняется как валидное «правило без порогов» —
 * вызывающий сам решает, что с ним делать (применять нечего).
 */
export function normalizeBudgetRule(raw: unknown): BudgetRule | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const rule: BudgetRule = {};

  if (typeof source.period === 'string' && (BUDGET_PERIODS as readonly string[]).includes(source.period)) {
    rule.period = source.period as BudgetPeriod;
  }
  if (typeof source.mode === 'string' && (BUDGET_MODES as readonly string[]).includes(source.mode)) {
    rule.mode = source.mode as BudgetMode;
  }
  const cost = source.cost;
  if (cost && typeof cost === 'object' && !Array.isArray(cost)) {
    const entry = cost as Record<string, unknown>;
    const amount = entry.amount;
    const currency = entry.currency;
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0
      && typeof currency === 'string' && currency.trim() !== '') {
      rule.cost = { amount, currency: currency.trim().toUpperCase() };
    }
  }
  if (typeof source.tokens === 'number' && Number.isFinite(source.tokens) && source.tokens >= 0) {
    rule.tokens = Math.floor(source.tokens);
  }
  if (Array.isArray(source.bypassRoles)) {
    const roles: string[] = [];
    for (const role of source.bypassRoles) {
      if (typeof role !== 'string') continue;
      const value = role.trim();
      if (value === '' || roles.includes(value)) continue;
      roles.push(value);
      if (roles.length >= MAX_BUDGET_BYPASS_ROLES) break;
    }
    rule.bypassRoles = roles;
  }
  return rule;
}

/** Карта правил из «мусора»: только валидные записи, не более `MAX_BUDGET_RECORDS`. */
function normalizeRuleMap(raw: unknown): Record<string, BudgetRule> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, BudgetRule> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const id = key.trim();
    if (id === '') continue;
    const rule = normalizeBudgetRule(value);
    if (!rule) continue;
    out[id] = rule;
    count += 1;
    if (count >= MAX_BUDGET_RECORDS) break;
  }
  return out;
}

/**
 * Толерантная нормализация секции `budgets` из runtime-настроек.
 * `undefined` — секция не задана (лимитов нет).
 */
export function normalizeBudgetsConfig(raw: unknown): BudgetsConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const config: BudgetsConfig = {};
  const defaults = source.defaults;
  if (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) {
    const entry = defaults as Record<string, unknown>;
    const user = normalizeBudgetRule(entry.user);
    const project = normalizeBudgetRule(entry.project);
    if (user || project) {
      config.defaults = { ...(user ? { user } : {}), ...(project ? { project } : {}) };
    }
  }
  const users = normalizeRuleMap(source.users);
  if (users && Object.keys(users).length > 0) config.users = users;
  const projects = normalizeRuleMap(source.projects);
  if (projects && Object.keys(projects).length > 0) config.projects = projects;
  return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Эффективное правило области: индивидуальная запись приоритетнее дефолта.
 * `undefined` — лимита для области нет.
 */
export function resolveBudgetRule(
  config: BudgetsConfig | undefined,
  scope: BudgetScope,
  id: string | undefined,
): BudgetRule | undefined {
  if (!config) return undefined;
  if (scope === 'user') {
    if (id) {
      const own = config.users?.[id];
      if (own) return own;
    }
    return config.defaults?.user;
  }
  if (id) {
    const own = config.projects?.[id];
    if (own) return own;
  }
  return config.defaults?.project;
}

/** Есть ли у правила жёсткая составляющая (новый запрос не принимается). */
export function hasHardMode(rule: BudgetRule): boolean {
  const mode = rule.mode ?? DEFAULT_BUDGET_MODE;
  return mode === 'hard' || mode === 'both';
}

/** Есть ли у правила мягкая составляющая (ход доигрывается с уведомлением). */
export function hasSoftMode(rule: BudgetRule): boolean {
  const mode = rule.mode ?? DEFAULT_BUDGET_MODE;
  return mode === 'soft' || mode === 'both';
}

/** Роли-bypass правила (дефолт — `DEFAULT_BUDGET_BYPASS_ROLES`). */
export function budgetBypassRoles(rule: BudgetRule): readonly string[] {
  return rule.bypassRoles && rule.bypassRoles.length > 0
    ? rule.bypassRoles
    : DEFAULT_BUDGET_BYPASS_ROLES;
}
