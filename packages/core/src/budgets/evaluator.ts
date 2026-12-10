/**
 * ADR-157: оценщик бюджетов — единственная точка решения «исчерпан ли лимит».
 *
 * ## Источник истины
 *
 * Расход берётся из **роллапов аналитики** (`AnalyticsRollupRepository.query`,
 * семейство `usage`, ADR-102) — окно периода календарное (сутки/месяц UTC).
 * Прямое чтение истории сессий не используется: роллап уже агрегирован по осям
 * `user`/`project`, и лимит не должен зависеть от того, сколько сессий придётся
 * перебрать.
 *
 * ## Кеш и дельта-учёт
 *
 * - Кеш чтения роллапов — **процессный**, `cacheTtlMs` (дефолт 30 с): бюджет не
 *   повод ходить в хранилище на каждый шаг хода.
 * - **Дельта-учёт текущих ходов** — in-memory (`recordUsage`): usage каждого
 *   шага учитывается сразу, не дожидаясь, пока запись попадёт в роллап. Иначе
 *   лимит «не видит» расход хода до его финализации, и один длинный ход может
 *   израсходовать в разы больше порога.
 * - Дельта живёт `deltaTtlMs` (дефолт 10 мин) и **не сбрасывается** при
 *   обновлении кеша роллапов: шаг мог быть уже посчитан в роллапе, и тогда его
 *   сумма войдёт дважды. Направление ошибки — **fail-closed** (лимит сработает
 *   на один ход раньше), обратное (недосчёт) означало бы обход лимита.
 *
 * ## Недоступные роллапы — fail-closed
 *
 * Деградированное хранилище (ADR-098) или ошибка порта → `degraded: true`, и
 * лимит считается **исчерпанным** по режиму правила. Альтернатива («нет данных —
 * нет ограничения») позволяла бы обходить лимит отключением БД, поэтому
 * отвергнута осознанно; в лог идёт предупреждение (не чаще раза в
 * `degradedLogIntervalMs`).
 */
import type { AnalyticsRollupRow } from '@itphx/synth-shared';
import {
  DEFAULT_BUDGET_PERIOD,
  hasHardMode,
  hasSoftMode,
  normalizeBudgetsConfig,
  resolveBudgetRule,
  budgetBypassRoles,
} from '@itphx/synth-shared';
import type {
  BudgetCostLimit,
  BudgetExceeded,
  BudgetMode,
  BudgetPeriod,
  BudgetRule,
  BudgetScope,
  BudgetScopeUsage,
  BudgetsConfig,
  BudgetUsageAmounts,
  BudgetUsageReport,
} from '@itphx/synth-shared';
import { utcDay } from '../analytics/service.js';
import type {
  BudgetDecision,
  BudgetScopeState,
  BudgetSubject,
  BudgetWindow,
} from './types.js';
import type { AnalyticsRollupRepository } from '../storage/ports/index.js';

/** Окно периода: календарные сутки/месяц UTC, границы включительно. */
export function budgetWindow(period: BudgetPeriod, now: Date): BudgetWindow {
  const to = utcDay(now);
  if (period === 'month') return { period, from: `${to.slice(0, 7)}-01`, to };
  return { period, from: to, to };
}

/** Меры `usage`, сумма которых считается «токенами» лимита. */
const TOKEN_MEASURES: readonly string[] = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
];

/**
 * Суммарные токены usage-записи: input+output+cache(read/write)+reasoning.
 *
 * Тот же состав, что у лимита `tokens` (ADR-157): «суммарные токены» правила —
 * именно эти пять компонент, а не только `totalTokens` провайдера (он у части
 * провайдеров не включает кэш/размышления).
 */
export function usageTokens(usage: {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
} | undefined): number {
  if (!usage) return 0;
  let total = 0;
  for (const value of [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.reasoningTokens]) {
    if (typeof value === 'number' && Number.isFinite(value)) total += value;
  }
  return total;
}

/** Суммарные токены строки роллапа (input+output+cache+reasoning). */
export function rollupTokens(row: AnalyticsRollupRow | undefined): number {
  if (!row) return 0;
  let total = 0;
  for (const name of TOKEN_MEASURES) {
    const value = row.measures?.[name];
    if (typeof value === 'number' && Number.isFinite(value)) total += value;
  }
  return total;
}

/** Оценщик: конфиг правил + расход по областям + кеш/дельты. */
export interface BudgetEvaluatorOptions {
  /**
   * Порт роллапов. `null`/`undefined` — учёта нет: лимиты считаются
   * недоступными (fail-closed, ADR-157 §2), а не «без ограничения».
   */
  repo?: AnalyticsRollupRepository | null;
  /** Источник текущего времени (тесты); по умолчанию `new Date()`. */
  now?: () => Date;
  /** TTL кеша чтения роллапов (мс). Дефолт 30 000. */
  cacheTtlMs?: number;
  /** TTL дельты текущих ходов (мс). Дефолт 600 000. */
  deltaTtlMs?: number;
  /** Интервал предупреждений о недоступности роллапов (мс). Дефолт 60 000. */
  degradedLogIntervalMs?: number;
  /** Лог (по умолчанию `console.warn`). */
  log?: (message: string) => void;
}

/** Снимок расхода одной области (с дельтой текущих ходов). */
interface CachedAmounts {
  at: number;
  amounts: BudgetUsageAmounts;
}

/** Дельта текущих ходов: накопление без обращения к хранилищу. */
interface DeltaAmounts {
  at: number;
  amounts: BudgetUsageAmounts;
}

/** Ключ кеша/дельты области. */
function scopeKey(scope: BudgetScope, id: string): string {
  return `${scope}:${id}`;
}

/** Слияние разбивок стоимости (суммирование по валютам). */
function mergeCosts(
  target: Record<string, number>,
  source: Record<string, number> | undefined,
): void {
  if (!source) return;
  for (const [currency, value] of Object.entries(source)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) continue;
    target[currency] = (target[currency] ?? 0) + value;
  }
}

/**
 * Оценщик бюджетов. Один экземпляр на процесс (`server/app/deps.ts`): кеш и
 * дельта общие для HTTP-приёма, WS, cron/таймеров и движка — иначе каждый путь
 * считал бы расход по-своему.
 */
export class BudgetEvaluator {
  private readonly _repo: AnalyticsRollupRepository | null;
  private readonly _now: () => Date;
  private readonly _cacheTtlMs: number;
  private readonly _deltaTtlMs: number;
  private readonly _degradedLogIntervalMs: number;
  private readonly _log: (message: string) => void;
  private readonly _cache = new Map<string, CachedAmounts>();
  private readonly _deltas = new Map<string, DeltaAmounts>();
  private _lastDegradedLog = 0;

  constructor(options: BudgetEvaluatorOptions = {}) {
    this._repo = options.repo ?? null;
    this._now = options.now ?? (() => new Date());
    this._cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this._deltaTtlMs = options.deltaTtlMs ?? 10 * 60_000;
    this._degradedLogIntervalMs = options.degradedLogIntervalMs ?? 60_000;
    this._log = options.log ?? ((message: string) => console.warn(message));
  }

  /**
   * Учесть usage шага (дельта в памяти процесса, без обращения к хранилищу).
   *
   * Значения — **инкремент** шага (не кумулятив хода): вызывающий передаёт
   * прирост с прошлого вызова. Ошибки не пробрасываются — учёт не должен
   * ломать ход.
   */
  recordUsage(input: {
    userId?: string;
    projectId?: string;
    tokens?: number;
    costByCurrency?: Record<string, number>;
  }): void {
    const tokens = typeof input.tokens === 'number' && Number.isFinite(input.tokens) && input.tokens > 0
      ? input.tokens
      : 0;
    const hasCost = input.costByCurrency
      && Object.values(input.costByCurrency).some((v) => typeof v === 'number' && Number.isFinite(v) && v !== 0);
    if (tokens === 0 && !hasCost) return;
    const now = this._now().getTime();
    for (const [scope, id] of [['user', input.userId], ['project', input.projectId]] as const) {
      if (!id) continue;
      const key = scopeKey(scope, id);
      const current = this._deltas.get(key);
      const fresh = current && now - current.at <= this._deltaTtlMs ? current : undefined;
      const amounts: BudgetUsageAmounts = fresh
        ? { tokens: fresh.amounts.tokens, costByCurrency: { ...fresh.amounts.costByCurrency } }
        : { tokens: 0, costByCurrency: {} };
      amounts.tokens += tokens;
      mergeCosts(amounts.costByCurrency, input.costByCurrency);
      this._deltas.set(key, { at: now, amounts });
    }
  }

  /** Сбросить кеш и дельты (тесты/смена правил). */
  reset(): void {
    this._cache.clear();
    this._deltas.clear();
    this._lastDegradedLog = 0;
  }

  /**
   * Расход области за окно: роллап (с кешем) + дельта текущих ходов.
   * `null` — роллапы недоступны (fail-closed на стороне решения).
   */
  async amounts(
    scope: BudgetScope,
    id: string,
    window: BudgetWindow,
  ): Promise<BudgetUsageAmounts | null> {
    const key = `${scopeKey(scope, id)}:${window.from}:${window.to}`;
    const now = this._now().getTime();
    let base: BudgetUsageAmounts | null = null;
    const cached = this._cache.get(key);
    if (cached && now - cached.at <= this._cacheTtlMs) {
      base = cached.amounts;
    } else if (this._repo) {
      try {
        const rows = await this._repo.query({
          family: 'usage',
          from: window.from,
          to: window.to,
          dimensions: { [scope]: id } as Partial<Record<'user' | 'project', string>>,
        });
        const row = rows[0];
        const costByCurrency: Record<string, number> = {};
        mergeCosts(costByCurrency, row?.costByCurrency);
        base = { tokens: rollupTokens(row), costByCurrency };
        this._cache.set(key, { at: now, amounts: base });
      } catch (err) {
        base = null;
        this._warnDegraded(err);
      }
    }
    if (!base) return null;

    const amounts: BudgetUsageAmounts = {
      tokens: base.tokens,
      costByCurrency: { ...base.costByCurrency },
    };
    const delta = this._deltas.get(scopeKey(scope, id));
    if (delta && now - delta.at <= this._deltaTtlMs) {
      amounts.tokens += delta.amounts.tokens;
      mergeCosts(amounts.costByCurrency, delta.amounts.costByCurrency);
    }
    return amounts;
  }

  /**
   * Решение по субъекту: считает обе области (`user`/`project`), возвращает
   * максимум превышения. Hard приоритетнее soft; область-виновник — первая в
   * порядке `user` → `project` с итоговым уровнем.
   */
  async decide(config: BudgetsConfig | undefined, subject: BudgetSubject): Promise<BudgetDecision> {
    if (subject.bypass === true) {
      return { exceeded: 'none', bypassed: true, degraded: false, scopes: [] };
    }
    const roles = subject.roles ?? [];
    const scopes: BudgetScopeState[] = [];
    let degraded = false;
    let bypassed = false;

    for (const scope of ['user', 'project'] as const) {
      const id = scope === 'user' ? subject.userId : subject.projectId;
      const rule = resolveBudgetRule(config, scope, id);
      if (!rule) continue;
      // Правило без порогов ничего не ограничивает (запись-заготовка).
      if (rule.cost === undefined && rule.tokens === undefined) continue;
      const bypassRoles = budgetBypassRoles(rule);
      if (roles.some((role) => bypassRoles.includes(role))) {
        bypassed = true;
        continue;
      }
      const period = rule.period ?? DEFAULT_BUDGET_PERIOD;
      const mode: BudgetMode = rule.mode ?? 'both';
      const window = budgetWindow(period, this._now());
      const used = id ? await this.amounts(scope, id, window) : null;
      if (used === null) {
        // Fail-closed: данных нет — лимит считается исчерпанным по режиму.
        degraded = true;
        const limitCost = rule.cost;
        const exceeded: BudgetExceeded = hasHardMode({ ...rule, mode })
          ? 'hard'
          : hasSoftMode({ ...rule, mode })
            ? 'soft'
            : 'none';
        scopes.push({
          scope,
          ...(id ? { id } : {}),
          rule,
          mode,
          window,
          used: { tokens: 0, costByCurrency: {} },
          ...(limitCost ? { limitCost } : {}),
          ...(rule.tokens !== undefined ? { limitTokens: rule.tokens } : {}),
          costExceeded: limitCost !== undefined,
          tokensExceeded: rule.tokens !== undefined,
          exceeded,
          bypassed: false,
        });
        continue;
      }
      const state = this._evaluateScope({ scope, id, rule, mode, window, used });
      scopes.push(state);
    }

    const exceeded = strongest(scopes.map((s) => s.exceeded));
    const reason = scopes.find((s) => s.exceeded === exceeded && exceeded !== 'none');
    return {
      exceeded,
      bypassed,
      degraded,
      scopes,
      ...(reason ? { reason } : {}),
      ...(scopes[0] ? { window: scopes[0].window } : {}),
    };
  }

  /**
   * Отчёт о расходе за период для областей `user`/`project`
   * (`GET /settings/budgets/usage`): разбивка по валютам **раздельно** —
   * лимит в одной валюте не смешивается с расходом в другой.
   */
  async describeUsage(
    config: BudgetsConfig | undefined,
    query: { userId?: string; projectId?: string },
  ): Promise<BudgetUsageReport> {
    const report: BudgetUsageReport = {};
    let degraded = false;
    for (const scope of ['user', 'project'] as const) {
      const id = scope === 'user' ? query.userId : query.projectId;
      if (!id) continue;
      const rule = resolveBudgetRule(config, scope, id);
      const period = rule?.period ?? DEFAULT_BUDGET_PERIOD;
      const window = budgetWindow(period, this._now());
      const used = await this.amounts(scope, id, window);
      if (used === null) degraded = true;
      const amounts: BudgetUsageAmounts = used ?? { tokens: 0, costByCurrency: {} };
      const evaluation = this._evaluateScope({
        scope,
        id,
        rule: rule ?? {},
        mode: rule?.mode ?? 'both',
        window,
        used: amounts,
      });
      /** У правила есть пороги (заготовка без пределов ничего не ограничивает). */
      const hasLimits = rule !== undefined && (rule.cost !== undefined || rule.tokens !== undefined);
      /**
       * Расход недоступен (`used === null`) — вердикт считается **fail-closed** по
       * режиму правила (ADR-157 §2), как в `decide`: иначе отчёт показывал бы
       * «в пределах», пока приём уже отклонял запросы (`429 BUDGET_EXHAUSTED`).
       */
      const exceeded: BudgetExceeded = used === null && hasLimits
        ? (hasHardMode({ ...rule, mode: rule?.mode ?? 'both' })
            ? 'hard'
            : hasSoftMode({ ...rule, mode: rule?.mode ?? 'both' })
              ? 'soft'
              : 'none')
        : evaluation.exceeded;
      const entry: BudgetScopeUsage = {
        period,
        from: window.from,
        to: window.to,
        costByCurrency: { ...amounts.costByCurrency },
        tokens: amounts.tokens,
        exceeded,
        ...(rule?.cost ? { limitCost: rule.cost } : {}),
        ...(rule?.tokens !== undefined ? { limitTokens: rule.tokens } : {}),
      };
      report[scope] = entry;
    }
    if (degraded) report.degraded = true;
    return report;
  }

  /** Пороги области: превышение по стоимости и токенам отдельно. */
  private _evaluateScope(args: {
    scope: BudgetScope;
    id?: string;
    rule: BudgetRule;
    mode: BudgetMode;
    window: BudgetWindow;
    used: BudgetUsageAmounts;
  }): BudgetScopeState {
    const { rule, used, mode } = args;
    const limitCost: BudgetCostLimit | undefined = rule.cost;
    const costUsed = limitCost ? (used.costByCurrency[limitCost.currency] ?? 0) : 0;
    const costExceeded = limitCost !== undefined && costUsed >= limitCost.amount;
    const tokensExceeded = rule.tokens !== undefined && used.tokens >= rule.tokens;
    const tripped = costExceeded || tokensExceeded;
    const exceeded: BudgetExceeded = !tripped
      ? 'none'
      : hasHardMode({ ...rule, mode })
        ? 'hard'
        : hasSoftMode({ ...rule, mode })
          ? 'soft'
          : 'none';
    return {
      scope: args.scope,
      ...(args.id ? { id: args.id } : {}),
      rule,
      mode,
      window: args.window,
      used: { tokens: used.tokens, costByCurrency: { ...used.costByCurrency } },
      ...(limitCost ? { limitCost } : {}),
      ...(rule.tokens !== undefined ? { limitTokens: rule.tokens } : {}),
      costExceeded,
      tokensExceeded,
      exceeded,
      bypassed: false,
    };
  }

  /** Предупреждение о недоступных роллапах — не чаще раза в интервал. */
  private _warnDegraded(err: unknown): void {
    const now = this._now().getTime();
    if (now - this._lastDegradedLog < this._degradedLogIntervalMs) return;
    this._lastDegradedLog = now;
    this._log(
      `[budgets] расход недоступен (роллапы аналитики): `
        + `${err instanceof Error ? err.message : String(err)} — лимиты применяются fail-closed (ADR-157)`,
    );
  }
}

/** Сильнейший уровень из набора (`hard` > `soft` > `none`). */
function strongest(levels: readonly BudgetExceeded[]): BudgetExceeded {
  if (levels.includes('hard')) return 'hard';
  if (levels.includes('soft')) return 'soft';
  return 'none';
}

/**
 * Прочитать runtime-секцию `budgets` из порта настроек (толерантно; ошибка
 * хранилища → `undefined`, действует прежнее поведение «лимитов нет»).
 */
export async function readBudgetsConfig(
  store: { getBudgets(): Promise<BudgetsConfig | undefined> } | undefined,
): Promise<BudgetsConfig | undefined> {
  if (!store) return undefined;
  try {
    return normalizeBudgetsConfig(await store.getBudgets());
  } catch {
    return undefined;
  }
}
