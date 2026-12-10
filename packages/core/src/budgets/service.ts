/**
 * ADR-157: служба бюджета — шов, который спрашивают все точки приёма запроса и
 * граница шага.
 *
 * Зачем отдельный слой поверх оценщика: точки приёма знают только `sessionId`, а
 * решение требует **субъекта** — владельца сессии и её проект (как у ACL моделей,
 * ADR-029/ADR-156: ход исполняется от имени владельца, а не запросившего).
 * Резолв субъекта, кеш ролей, текст уведомления и метрика живут здесь, чтобы
 * HTTP, WS, cron/таймеры и движок не расходились в правилах.
 *
 * Fail-closed при недоступном хранилище (ADR-157 §2) — внутри оценщика: здесь
 * только превращение вердикта в отказ (`hard`) или уведомление модели (`soft`).
 */
import type { BudgetPeriod, BudgetScope, BudgetsConfig } from '@itphx/synth-shared';
import { t as sm } from '../engine/system-messages.js';
import { BudgetEvaluator, readBudgetsConfig } from './evaluator.js';
import {
  BudgetExhaustedError,
  type BudgetDecision,
  type BudgetGate,
  type BudgetScopeState,
  type BudgetStepVerdict,
  type BudgetSubject,
} from './types.js';
import { LOCAL_USER_ID } from '../server/local-owner.js';

/** Срез метаданных сессии, нужный для субъекта бюджета. */
export interface BudgetSessionLike {
  ownerId?: string;
  userId?: string;
  projectId?: string;
}

/** Зависимости службы бюджета. */
export interface BudgetServiceOptions {
  /** Оценщик (один на процесс: кеш/дельта общие). */
  evaluator: BudgetEvaluator;
  /** Порт runtime-настроек — источник правил. Не задан — лимитов нет. */
  settings?: { getBudgets(): Promise<BudgetsConfig | undefined> };
  /** Метаданные сессии (владелец/проект). */
  sessionMeta: (sessionId: string) => Promise<BudgetSessionLike | null | undefined>;
  /** Роли пользователя (профиль инстанса). */
  ownerRoles?: (userId: string) => Promise<readonly string[] | undefined>;
  /** Локальный владелец standalone (инвариант 19: его роли — `ADMIN`). */
  isLocalOwner?: (userId: string) => boolean | Promise<boolean>;
  /** Метрика отказа (`synth_admission_rejected_total{reason}`). */
  onRejected?: (reason: 'budget_hard' | 'budget_soft') => void;
  /** TTL кеша субъекта (мс). Дефолт 30 000. */
  subjectTtlMs?: number;
  /** Источник времени (тесты). */
  now?: () => number;
}

/**
 * Служба бюджета. `admit` — отказ на приёме нового запроса (hard), `checkStep` —
 * уведомление на границе шага (soft/hard), `recordStepUsage` — дельта-учёт.
 */
export class BudgetService implements BudgetGate {
  private readonly _evaluator: BudgetEvaluator;
  private readonly _settings?: { getBudgets(): Promise<BudgetsConfig | undefined> };
  private readonly _sessionMeta: (sessionId: string) => Promise<BudgetSessionLike | null | undefined>;
  private readonly _ownerRoles?: (userId: string) => Promise<readonly string[] | undefined>;
  private readonly _isLocalOwner?: (userId: string) => boolean | Promise<boolean>;
  private readonly _onRejected?: (reason: 'budget_hard' | 'budget_soft') => void;
  private readonly _subjectTtlMs: number;
  private readonly _now: () => number;
  private readonly _subjects = new Map<string, { at: number; subject: BudgetSubject }>();

  constructor(options: BudgetServiceOptions) {
    this._evaluator = options.evaluator;
    this._settings = options.settings;
    this._sessionMeta = options.sessionMeta;
    this._ownerRoles = options.ownerRoles;
    this._isLocalOwner = options.isLocalOwner;
    this._onRejected = options.onRejected;
    this._subjectTtlMs = options.subjectTtlMs ?? 30_000;
    this._now = options.now ?? (() => Date.now());
  }

  /** Оценщик — для роутов (`usage`) и тестов. */
  get evaluator(): BudgetEvaluator {
    return this._evaluator;
  }

  /** Правила из runtime-настроек (толерантно; ошибка порта — «лимитов нет»). */
  async config(): Promise<BudgetsConfig | undefined> {
    return readBudgetsConfig(this._settings);
  }

  /**
   * Приём нового запроса: `hard`-превышение → типизированный отказ.
   *
   * Отказ бросается вызывающим точкам (HTTP → `429 BUDGET_EXHAUSTED`, WS → кадр
   * `error`, cron/таймер → запись в лог без постановки в очередь). Проверка стоит
   * **до** записи в очередь: при отказе в очередь не попадает ничего.
   */
  async admit(input: { sessionId: string; bypass?: boolean }): Promise<BudgetExhaustedError | null> {
    const config = await this.config();
    if (!config) return null;
    const subject = input.bypass === true
      ? { ...(await this.subjectOf(input.sessionId)), bypass: true }
      : await this.subjectOf(input.sessionId);
    const decision = await this._evaluator.decide(config, subject);
    if (decision.exceeded !== 'hard' || !decision.reason) return null;
    this._onRejected?.('budget_hard');
    return rejectionOf(decision.reason, decision.reason.costExceeded);
  }

  /** Граница шага: превышение → уведомление модели (ход доигрывается). */
  async checkStep(input: { sessionId: string }): Promise<BudgetStepVerdict | null> {
    const config = await this.config();
    if (!config) return null;
    const decision = await this._evaluator.decide(config, await this.subjectOf(input.sessionId));
    if (decision.exceeded === 'none' || !decision.reason) return null;
    const verdict = verdictOf(decision.reason, decision.exceeded);
    this._onRejected?.(decision.exceeded === 'hard' ? 'budget_hard' : 'budget_soft');
    return verdict;
  }

  /**
   * Учёт usage шага: дельта в памяти процесса (см. `BudgetEvaluator.recordUsage`).
   * Best-effort — субъект не разрешился, учёта нет (лимит увидит расход после
   * записи роллапа).
   */
  recordStepUsage(input: {
    sessionId: string;
    tokens?: number;
    costByCurrency?: Record<string, number>;
  }): void {
    if ((!input.tokens || input.tokens <= 0)
      && !Object.values(input.costByCurrency ?? {}).some((v) => typeof v === 'number' && v !== 0)) {
      return;
    }
    void this.subjectOf(input.sessionId)
      .then((subject) => {
        this._evaluator.recordUsage({
          ...(subject.userId ? { userId: subject.userId } : {}),
          ...(subject.projectId ? { projectId: subject.projectId } : {}),
          ...(input.tokens ? { tokens: input.tokens } : {}),
          ...(input.costByCurrency ? { costByCurrency: input.costByCurrency } : {}),
        });
      })
      .catch(() => {
        /* учёт — производная: не роняет ход */
      });
  }

  /** Текущий расход за период (HTTP `GET /settings/budgets/usage`). */
  async describeUsage(query: { userId?: string; projectId?: string }) {
    return this._evaluator.describeUsage(await this.config(), query);
  }

  /** Субъект проверки для сессии: владелец (+роли) и проект (кеш 30 с). */
  async subjectOf(sessionId: string): Promise<BudgetSubject> {
    const now = this._now();
    const cached = this._subjects.get(sessionId);
    if (cached && now - cached.at <= this._subjectTtlMs) return cached.subject;
    let subject: BudgetSubject = {};
    try {
      const meta = await this._sessionMeta(sessionId);
      if (meta) {
        const ownerId = meta.ownerId?.trim() || meta.userId?.trim();
        const roles = ownerId ? await this._rolesOf(ownerId) : [];
        subject = {
          ...(ownerId ? { userId: ownerId } : {}),
          ...(meta.projectId ? { projectId: meta.projectId } : {}),
          ...(roles.length > 0 ? { roles } : {}),
        };
      }
    } catch {
      // Метаданные недоступны — субъект пуст: лимиты областей не применяются
      // (fail-closed на уровне расхода: роллапы спросятся по пустым осям).
      subject = {};
    }
    this._subjects.set(sessionId, { at: now, subject });
    return subject;
  }

  /** Сбросить кеши субъекта и оценщика (тесты/смена правил). */
  reset(): void {
    this._subjects.clear();
    this._evaluator.reset();
  }

  /** Роли владельца: локальный владелец standalone — `ADMIN` (инвариант 19). */
  private async _rolesOf(userId: string): Promise<readonly string[]> {
    if (this._isLocalOwner) {
      try {
        if (await this._isLocalOwner(userId)) return ['ADMIN'];
      } catch {
        /* проба локального владельца не должна ломать проверку */
      }
    }
    if (userId === LOCAL_USER_ID) return ['ADMIN'];
    if (!this._ownerRoles) return [];
    try {
      return (await this._ownerRoles(userId)) ?? [];
    } catch {
      return [];
    }
  }
}

/** Отказ по области-виновнику: `details` — плоские (без текста, ADR-157 §3). */
export function rejectionOf(state: BudgetScopeState, costWins: boolean): BudgetExhaustedError {
  const scope: BudgetScope = state.scope;
  const period: BudgetPeriod = state.window.period;
  const cost = state.limitCost;
  const useCost = costWins && cost !== undefined;
  const limit = useCost ? cost.amount : (state.limitTokens ?? 0);
  const used = useCost ? (state.used.costByCurrency[cost.currency] ?? 0) : state.used.tokens;
  return new BudgetExhaustedError({
    scope,
    period,
    limit,
    used,
    ...(useCost && cost ? { currency: cost.currency } : {}),
  });
}

/** Уведомление модели: «бюджет исчерпан, заверши работу». */
export function verdictOf(
  state: BudgetScopeState,
  exceeded: 'soft' | 'hard',
): BudgetStepVerdict {
  const cost = state.limitCost;
  const useCost = state.costExceeded && cost !== undefined;
  const limit = useCost ? cost!.amount : (state.limitTokens ?? 0);
  const used = useCost ? (state.used.costByCurrency[cost!.currency] ?? 0) : state.used.tokens;
  return {
    exceeded,
    notice: sm('turn.budget_exhausted_notice', {
      scope: state.scope,
      period: state.window.period,
      limit: String(limit),
      used: String(used),
      currency: useCost && cost ? cost.currency : '-',
    }),
    scope: state.scope,
    period: state.window.period,
    limit,
    used,
    ...(useCost && cost ? { currency: cost.currency } : {}),
  };
}

/** Вердикт «мягкого» превышения без обращения к состоянию области (тесты). */
export function budgetDecisionExceeded(decision: BudgetDecision): 'none' | 'soft' | 'hard' {
  return decision.exceeded;
}
