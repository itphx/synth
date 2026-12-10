/**
 * ADR-157: оценщик бюджетов — матрица решений.
 *
 * Что фиксируется здесь (без HTTP и движка):
 *   • режимы `soft`/`hard`/`both` × пределы `cost`/`tokens`/оба;
 *   • календарное окно периода в UTC (`day`: 23:59:59 vs 00:00:00, `month`: 1-е
 *     число) — расход «вчера»/«в прошлом месяце» в период не попадает;
 *   • области `user`/`project`/обе: превышены обе → `hard` в решении, виновник —
 *     первая область с итоговым уровнем;
 *   • одна валюта на лимит: расход в другой валюте не смешивается и не поднимает
 *     `exceeded`, но виден в `describeUsage`;
 *   • bypass-роли (`bypassRoles`, дефолт `ADMIN`/`LEAD`) и локальный владелец
 *     standalone (`local` → `ADMIN`);
 *   • недоступные роллапы → `degraded: true` + fail-closed по режиму правила;
 *   • кеш чтения роллапов (30 с) и in-memory дельта текущих ходов;
 *   • правила: нет правила/пустые пределы → `none`, индивидуальная запись
 *     приоритетнее дефолта, мусор в конфиге нормализуется.
 *
 * Источник расхода — `AnalyticsRollupRepository` (семейство `usage`), поэтому
 * тесты пишут в реальный in-memory порт (`createMemoryStorage`) и подменяют
 * только время и (где нужно) сам порт.
 */
import { describe, it, expect, vi } from 'vitest';
import type {
  AnalyticsRollupQuery,
  BudgetRule,
  BudgetsConfig,
} from '@itphx/synth-shared';
import { normalizeBudgetRule, normalizeBudgetsConfig, resolveBudgetRule } from '@itphx/synth-shared';
import type { AnalyticsRollupRepository } from '../storage/ports/index.js';
import { createMemoryStorage } from '../storage/storage-context.js';
import {
  BudgetEvaluator,
  budgetWindow,
  readBudgetsConfig,
  rollupTokens,
  usageTokens,
} from './evaluator.js';
import { BudgetService } from './service.js';
import { BudgetExhaustedError } from './types.js';

/** Фиксированное «сейчас»: 10 мая 2026, 12:00 UTC. */
const NOW = new Date('2026-05-10T12:00:00.000Z');
const TODAY = '2026-05-10';

function storage(): ReturnType<typeof createMemoryStorage> {
  return createMemoryStorage();
}

function evaluator(options: {
  repo?: AnalyticsRollupRepository | null;
  now?: () => Date;
  cacheTtlMs?: number;
  deltaTtlMs?: number;
  log?: (message: string) => void;
} = {}): BudgetEvaluator {
  return new BudgetEvaluator({
    repo: options.repo === undefined ? storage().analyticsRollups : options.repo,
    now: options.now ?? (() => NOW),
    ...(options.cacheTtlMs !== undefined ? { cacheTtlMs: options.cacheTtlMs } : {}),
    ...(options.deltaTtlMs !== undefined ? { deltaTtlMs: options.deltaTtlMs } : {}),
    ...(options.log ? { log: options.log } : {}),
  });
}

/** Записать usage-бакет: ось (`user`|`project`) или без оси. */
async function seedUsage(
  repo: AnalyticsRollupRepository | null | undefined,
  args: {
    day?: string;
    user?: string;
    project?: string;
    tokens?: number;
    costByCurrency?: Record<string, number>;
  },
): Promise<void> {
  // Засев расхода без роллап-порта — ошибка теста, а не сценарий.
  if (!repo) throw new Error('seedUsage: порт роллапов не подключён');
  await repo.set({
    family: 'usage',
    day: args.day ?? TODAY,
    dimensions: {
      ...(args.user ? { user: args.user } : {}),
      ...(args.project ? { project: args.project } : {}),
    },
    measures: args.tokens === undefined ? {} : { input_tokens: args.tokens },
    ...(args.costByCurrency ? { costByCurrency: args.costByCurrency } : {}),
  });
}

/** Порт с журналом запросов — проверка кеша/дельты. */
function countingRepo(
  inner: AnalyticsRollupRepository,
): AnalyticsRollupRepository & { queries: AnalyticsRollupQuery[] } {
  const queries: AnalyticsRollupQuery[] = [];
  return {
    queries,
    increment: (bucket) => inner.increment(bucket),
    set: (bucket) => inner.set(bucket),
    query: async (query) => {
      queries.push(query);
      return inner.query(query);
    },
    prune: (day) => inner.prune(day),
    clear: () => inner.clear(),
  };
}

/** Правило для области `user` (одна запись конфига). */
function userBudget(rule: BudgetRule): BudgetsConfig {
  return { users: { u1: rule } };
}

describe('ADR-157: окно периода (UTC)', () => {
  it('день: 23:59:59 и 00:00:00 — те же сутки, полночь следующих суток — новое окно', () => {
    const late = budgetWindow('day', new Date('2026-05-10T23:59:59.000Z'));
    expect(late).toEqual({ period: 'day', from: '2026-05-10', to: '2026-05-10' });

    const early = budgetWindow('day', new Date('2026-05-10T00:00:00.000Z'));
    expect(early).toEqual(late);

    const nextDay = budgetWindow('day', new Date('2026-05-11T00:00:00.000Z'));
    expect(nextDay).toEqual({ period: 'day', from: '2026-05-11', to: '2026-05-11' });
  });

  it('месяц: начало — 1-е число UTC; последние сутки месяца остаются в том же окне', () => {
    expect(budgetWindow('month', new Date('2026-05-01T00:00:00.000Z')))
      .toEqual({ period: 'month', from: '2026-05-01', to: '2026-05-01' });
    expect(budgetWindow('month', new Date('2026-05-31T23:59:59.000Z')))
      .toEqual({ period: 'month', from: '2026-05-01', to: '2026-05-31' });
    // Смена месяца — новое окно.
    expect(budgetWindow('month', new Date('2026-06-01T00:00:00.000Z')))
      .toEqual({ period: 'month', from: '2026-06-01', to: '2026-06-01' });
  });

  it('день: расход вчерашних суток в период не попадает', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { day: '2026-05-09', user: 'u1', costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 10, currency: 'USD' }, mode: 'hard' }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe('none');
    expect(decision.scopes[0]!.used.costByCurrency).toEqual({});
  });

  it('месяц: расход прошлого месяца в период не попадает, первое число — попадает', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { day: '2026-04-30', user: 'u1', costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });
    const config = userBudget({
      period: 'month',
      cost: { amount: 10, currency: 'USD' },
      mode: 'hard',
    });

    expect((await evaluatorInstance.decide(config, { userId: 'u1' })).exceeded).toBe('none');

    await seedUsage(repo, { day: '2026-05-01', user: 'u1', costByCurrency: { USD: 1 } });
    // Сброс кеша чтения (30 с): иначе второе решение увидело бы снимок до записи.
    evaluatorInstance.reset();
    const decision = await evaluatorInstance.decide(config, { userId: 'u1' });
    expect(decision.exceeded).toBe('none');
    expect(decision.scopes[0]!.window).toEqual({ period: 'month', from: '2026-05-01', to: '2026-05-10' });
    expect(decision.scopes[0]!.used.costByCurrency).toEqual({ USD: 1 });
  });
});

describe('ADR-157: режимы soft/hard/both × пределы cost/tokens', () => {
  /** Ожидаемый уровень превышения для режима (`both` включает hard). */
  const MODE_EXPECTATION: Array<[BudgetRule['mode'], 'soft' | 'hard']> = [
    ['soft', 'soft'],
    ['hard', 'hard'],
    ['both', 'hard'],
    [undefined, 'hard'], // дефолт `DEFAULT_BUDGET_MODE` = both
  ];

  it.each(MODE_EXPECTATION)('стоимость, режим %s → %s', async (mode, expected) => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 10 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ ...(mode ? { mode } : {}), cost: { amount: 10, currency: 'USD' } }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe(expected);
    expect(decision.reason?.scope).toBe('user');
    expect(decision.scopes[0]).toMatchObject({ costExceeded: true, tokensExceeded: false });
  });

  it.each(MODE_EXPECTATION)('предел не достигнут (режим %s) → none', async (mode, _expected) => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 9.99 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ ...(mode ? { mode } : {}), cost: { amount: 10, currency: 'USD' } }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe('none');
    expect(decision.reason).toBeUndefined();
    expect(decision.scopes[0]!.costExceeded).toBe(false);
  });

  it.each(MODE_EXPECTATION)('токены (input+output ≥ порога), режим %s → %s', async (mode, expected) => {
    const { analyticsRollups: repo } = storage();
    // Суммарные токены = input+output+cache(read/write)+reasoning.
    await repo.set({
      family: 'usage',
      day: TODAY,
      dimensions: { user: 'u1' },
      measures: { input_tokens: 700, output_tokens: 250, cache_read_tokens: 40, reasoning_tokens: 10 },
    });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ ...(mode ? { mode } : {}), tokens: 1000 }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe(expected);
    expect(decision.scopes[0]).toMatchObject({ tokensExceeded: true, costExceeded: false });
    expect(decision.scopes[0]!.used.tokens).toBe(1000);
  });

  it('токены: на единицу меньше порога → none', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 999 });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(userBudget({ tokens: 1000, mode: 'hard' }), {
      userId: 'u1',
    });
    expect(decision.exceeded).toBe('none');
  });

  it('оба предела: превышен только один → состояние по нему, второй чист', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 10, costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ tokens: 1000, cost: { amount: 50, currency: 'USD' }, mode: 'both' }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe('hard');
    expect(decision.scopes[0]).toMatchObject({ costExceeded: true, tokensExceeded: false });
  });

  it('оба предела превышены → флаги оба, решение по режиму', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 5000, costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ tokens: 1000, cost: { amount: 50, currency: 'USD' }, mode: 'soft' }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe('soft');
    expect(decision.scopes[0]).toMatchObject({ costExceeded: true, tokensExceeded: true });
  });
});

describe('ADR-157: области user/project', () => {
  it('правило только для пользователя → в решении одна область', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 10 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 5, currency: 'USD' }, mode: 'hard' }),
      { userId: 'u1', projectId: 'p1' },
    );
    expect(decision.scopes).toHaveLength(1);
    expect(decision.scopes[0]!.scope).toBe('user');
    expect(decision.reason?.scope).toBe('user');
  });

  it('правило только для проекта → расход по оси проекта', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { project: 'p1', costByCurrency: { RUB: 500 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      { projects: { p1: { cost: { amount: 100, currency: 'RUB' }, mode: 'hard' } } },
      { userId: 'u1', projectId: 'p1' },
    );
    expect(decision.exceeded).toBe('hard');
    expect(decision.reason?.scope).toBe('project');
    expect(decision.reason?.id).toBe('p1');
  });

  it('превышены обе области → hard в решении, виновник — первая с итоговым уровнем', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 100 } });
    await seedUsage(repo, { project: 'p1', costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      {
        users: { u1: { cost: { amount: 10, currency: 'USD' }, mode: 'hard' } },
        projects: { p1: { cost: { amount: 10, currency: 'USD' }, mode: 'hard' } },
      },
      { userId: 'u1', projectId: 'p1' },
    );
    expect(decision.exceeded).toBe('hard');
    expect(decision.scopes.map((s) => s.scope)).toEqual(['user', 'project']);
    expect(decision.reason?.scope).toBe('user');
  });

  it('user=soft + project=hard → решение hard, виновник — проект', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 100 } });
    await seedUsage(repo, { project: 'p1', costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      {
        users: { u1: { cost: { amount: 10, currency: 'USD' }, mode: 'soft' } },
        projects: { p1: { cost: { amount: 10, currency: 'USD' }, mode: 'hard' } },
      },
      { userId: 'u1', projectId: 'p1' },
    );
    expect(decision.exceeded).toBe('hard');
    expect(decision.reason?.scope).toBe('project');
  });

  it('оба правила soft → решение soft (не эскалируется)', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 100 } });
    await seedUsage(repo, { project: 'p1', costByCurrency: { USD: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      {
        users: { u1: { cost: { amount: 10, currency: 'USD' }, mode: 'soft' } },
        projects: { p1: { cost: { amount: 10, currency: 'USD' }, mode: 'soft' } },
      },
      { userId: 'u1', projectId: 'p1' },
    );
    expect(decision.exceeded).toBe('soft');
  });
});

describe('ADR-157: одна валюта на лимит', () => {
  it('лимит RUB: расход USD не поднимает exceeded, но виден в расходе', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 500, RUB: 50 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 100, currency: 'RUB' }, mode: 'hard' }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe('none');
    expect(decision.scopes[0]!.used.costByCurrency).toEqual({ USD: 500, RUB: 50 });
  });

  it('лимит RUB исчерпан расходом RUB → hard (сумма берётся только по своей валюте)', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 500, RUB: 100 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 100, currency: 'RUB' }, mode: 'hard' }),
      { userId: 'u1' },
    );
    expect(decision.exceeded).toBe('hard');
    // В отказе — сумма именно лимитной валюты.
    expect(decision.reason?.used.costByCurrency[decision.reason.limitCost!.currency]).toBe(100);
  });

  it('describeUsage: разбивка по валютам раздельно, exceeded — по валюте правила', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 500, RUB: 50 } });
    const evaluatorInstance = evaluator({ repo });

    const report = await evaluatorInstance.describeUsage(
      userBudget({ cost: { amount: 100, currency: 'RUB' }, mode: 'hard' }),
      { userId: 'u1' },
    );
    expect(report.user).toMatchObject({
      period: 'day',
      from: TODAY,
      to: TODAY,
      costByCurrency: { USD: 500, RUB: 50 },
      tokens: 0,
      exceeded: 'none',
      limitCost: { amount: 100, currency: 'RUB' },
    });
    expect(report.project).toBeUndefined();
    expect(report.degraded).toBeUndefined();
  });
});

describe('ADR-157: bypass-роли', () => {
  it('роль из bypassRoles снимает лимит (области пропускаются)', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 1000 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard', bypassRoles: ['AUDITOR'] }),
      { userId: 'u1', roles: ['AUDITOR'] },
    );
    expect(decision.exceeded).toBe('none');
    expect(decision.bypassed).toBe(true);
    expect(decision.scopes).toHaveLength(0);
  });

  it('роли нет → лимит действует', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 1000 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard', bypassRoles: ['AUDITOR'] }),
      { userId: 'u1', roles: ['USER'] },
    );
    expect(decision.exceeded).toBe('hard');
    expect(decision.bypassed).toBe(false);
  });

  it('дефолтные bypass-роли: ADMIN и LEAD проходят, USER — нет', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 1000 } });
    const evaluatorInstance = evaluator({ repo });
    const config = userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard' });

    for (const role of ['ADMIN', 'LEAD']) {
      const decision = await evaluatorInstance.decide(config, { userId: 'u1', roles: [role] });
      expect(decision.exceeded, role).toBe('none');
      expect(decision.bypassed, role).toBe(true);
    }
    expect((await evaluatorInstance.decide(config, { userId: 'u1', roles: ['USER'] })).exceeded)
      .toBe('hard');
  });

  it('явный bypass субъекта (`recovery/retry`) → none без обращения к порту', async () => {
    const repo = countingRepo(storage().analyticsRollups);
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 0, currency: 'USD' }, mode: 'hard' }),
      { userId: 'u1', bypass: true },
    );
    expect(decision).toMatchObject({ exceeded: 'none', bypassed: true, degraded: false, scopes: [] });
    expect(repo.queries).toHaveLength(0);
  });
});

describe('ADR-157: недоступные роллапы — fail-closed', () => {
  it('ошибка порта → degraded:true и hard-правило даёт отказ', async () => {
    const log = vi.fn();
    const broken: AnalyticsRollupRepository = {
      increment: async () => {},
      set: async () => {},
      query: async () => { throw new Error('rollups unavailable'); },
      prune: async () => 0,
      clear: async () => 0,
    };
    const evaluatorInstance = evaluator({ repo: broken, log });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 10, currency: 'USD' }, mode: 'hard' }),
      { userId: 'u1' },
    );
    expect(decision.degraded).toBe(true);
    expect(decision.exceeded).toBe('hard');
    expect(decision.reason?.scope).toBe('user');
    expect(decision.reason?.used).toEqual({ tokens: 0, costByCurrency: {} });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain('fail-closed');
  });

  it('порт не подключён (repo=null) → degraded:true, soft-правило даёт soft', async () => {
    const evaluatorInstance = evaluator({ repo: null });

    const decision = await evaluatorInstance.decide(
      userBudget({ cost: { amount: 10, currency: 'USD' }, mode: 'soft' }),
      { userId: 'u1' },
    );
    expect(decision.degraded).toBe(true);
    expect(decision.exceeded).toBe('soft');
  });

  it('предупреждение о деградации не чаще интервала', async () => {
    const log = vi.fn();
    let now = NOW;
    const broken: AnalyticsRollupRepository = {
      increment: async () => {},
      set: async () => {},
      query: async () => { throw new Error('down'); },
      prune: async () => 0,
      clear: async () => 0,
    };
    const evaluatorInstance = new BudgetEvaluator({
      repo: broken,
      now: () => now,
      log,
      cacheTtlMs: 0,
    });
    const config = userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard' });

    await evaluatorInstance.decide(config, { userId: 'u1' });
    await evaluatorInstance.decide(config, { userId: 'u1' });
    expect(log).toHaveBeenCalledTimes(1);

    // Через интервал (60 с дефолт) — следующее предупреждение.
    now = new Date(NOW.getTime() + 61_000);
    await evaluatorInstance.decide(config, { userId: 'u1' });
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('describeUsage при недоступных роллапах: degraded:true, цифры пустые', async () => {
    const evaluatorInstance = evaluator({ repo: null });
    const report = await evaluatorInstance.describeUsage(
      userBudget({ cost: { amount: 10, currency: 'USD' }, mode: 'hard' }),
      { userId: 'u1' },
    );
    expect(report.degraded).toBe(true);
    expect(report.user).toMatchObject({ costByCurrency: {}, tokens: 0, exceeded: 'hard' });
  });
});

describe('ADR-157: кеш и дельта текущих ходов', () => {
  it('два решения в пределах TTL → один запрос к порту; после TTL — новый', async () => {
    const repo = countingRepo(storage().analyticsRollups);
    await seedUsage(repo, { user: 'u1', tokens: 10 });
    let now = NOW;
    const evaluatorInstance = new BudgetEvaluator({ repo, now: () => now });
    const config = userBudget({ tokens: 1000, mode: 'hard' });

    await evaluatorInstance.decide(config, { userId: 'u1' });
    await evaluatorInstance.decide(config, { userId: 'u1' });
    expect(repo.queries).toHaveLength(1);

    now = new Date(NOW.getTime() + 31_000);
    await evaluatorInstance.decide(config, { userId: 'u1' });
    expect(repo.queries).toHaveLength(2);
  });

  it('дельта шага поднимает расход без роллапа; без дельты лимит не срабатывает', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 400 });
    const evaluatorInstance = evaluator({ repo });
    const config = userBudget({ tokens: 900, mode: 'hard' });

    expect((await evaluatorInstance.decide(config, { userId: 'u1' })).exceeded).toBe('none');

    evaluatorInstance.recordUsage({ userId: 'u1', tokens: 500 });
    const decision = await evaluatorInstance.decide(config, { userId: 'u1' });
    expect(decision.exceeded).toBe('hard');
    expect(decision.scopes[0]!.used.tokens).toBe(900);
  });

  it('дельта учитывается по обеим осям субъекта и суммируется по валютам', async () => {
    const { analyticsRollups: repo } = storage();
    const evaluatorInstance = evaluator({ repo });

    evaluatorInstance.recordUsage({ userId: 'u1', projectId: 'p1', costByCurrency: { USD: 3 } });
    evaluatorInstance.recordUsage({ userId: 'u1', projectId: 'p1', costByCurrency: { USD: 2, RUB: 7 } });

    expect(await evaluatorInstance.amounts('user', 'u1', { period: 'day', from: TODAY, to: TODAY }))
      .toEqual({ tokens: 0, costByCurrency: { USD: 5, RUB: 7 } });
    expect(await evaluatorInstance.amounts('project', 'p1', { period: 'day', from: TODAY, to: TODAY }))
      .toEqual({ tokens: 0, costByCurrency: { USD: 5, RUB: 7 } });
  });

  it('дельта живёт TTL и затем забывается (дальше — только роллап)', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 400 });
    let now = NOW;
    const evaluatorInstance = new BudgetEvaluator({
      repo,
      now: () => now,
      cacheTtlMs: 0,
      deltaTtlMs: 60_000,
    });
    evaluatorInstance.recordUsage({ userId: 'u1', tokens: 500 });

    const fresh = await evaluatorInstance.amounts('user', 'u1', { period: 'day', from: TODAY, to: TODAY });
    expect(fresh!.tokens).toBe(900);

    now = new Date(NOW.getTime() + 61_000);
    const stale = await evaluatorInstance.amounts('user', 'u1', { period: 'day', from: TODAY, to: TODAY });
    expect(stale!.tokens).toBe(400);
  });

  it('recordUsage без положительных значений — no-op', async () => {
    const { analyticsRollups: repo } = storage();
    const evaluatorInstance = evaluator({ repo });
    evaluatorInstance.recordUsage({ userId: 'u1', tokens: 0, costByCurrency: { USD: 0 } });
    expect(await evaluatorInstance.amounts('user', 'u1', { period: 'day', from: TODAY, to: TODAY }))
      .toEqual({ tokens: 0, costByCurrency: {} });
  });
});

describe('ADR-157: правила конфига', () => {
  it('конфига нет → лимитов нет (ни одной области)', async () => {
    const evaluatorInstance = evaluator();
    const decision = await evaluatorInstance.decide(undefined, { userId: 'u1', projectId: 'p1' });
    expect(decision).toMatchObject({ exceeded: 'none', degraded: false, scopes: [] });
  });

  it('правило без пределов (заготовка) ничего не ограничивает', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 1_000_000, costByCurrency: { USD: 1_000_000 } });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide({ users: { u1: {} } }, { userId: 'u1' });
    expect(decision.scopes).toHaveLength(0);
    expect(decision.exceeded).toBe('none');
  });

  it('нет правила для конкретного id и нет дефолта → области нет', async () => {
    const evaluatorInstance = evaluator();
    const decision = await evaluatorInstance.decide({ users: { other: { tokens: 1 } } }, {
      userId: 'u1',
    });
    expect(decision.scopes).toHaveLength(0);
  });

  it('индивидуальная запись приоритетнее дефолта', () => {
    const config: BudgetsConfig = {
      defaults: { user: { tokens: 10 } },
      users: { u1: { tokens: 5000 } },
    };
    expect(resolveBudgetRule(config, 'user', 'u1')).toEqual({ tokens: 5000 });
    // Без своей записи действует дефолт.
    expect(resolveBudgetRule(config, 'user', 'u2')).toEqual({ tokens: 10 });
  });

  it('индивидуальное правило с большим пределом снимает дефолтный лимит', async () => {
    const { analyticsRollups: repo } = storage();
    await seedUsage(repo, { user: 'u1', tokens: 100 });
    const evaluatorInstance = evaluator({ repo });

    const decision = await evaluatorInstance.decide({
      defaults: { user: { tokens: 50, mode: 'hard' } },
      users: { u1: { tokens: 5000, mode: 'hard' } },
    }, { userId: 'u1' });
    expect(decision.exceeded).toBe('none');
    expect(decision.scopes[0]!.limitTokens).toBe(5000);
  });

  it('мусор в правиле нормализуется: неизвестные значения отбрасываются, дроби токенов усекаются', () => {
    expect(normalizeBudgetRule({
      period: 'week',
      mode: 'weird',
      tokens: 15.9,
      cost: { amount: -5, currency: 'usd' },
      bypassRoles: [' ADMIN ', 'ADMIN', '', 42],
    })).toEqual({ tokens: 15, bypassRoles: ['ADMIN'] });

    expect(normalizeBudgetRule(null)).toBeUndefined();
    expect(normalizeBudgetRule('hard')).toBeUndefined();
    expect(normalizeBudgetRule([])).toBeUndefined();
    // Валюта приводится к верхнему регистру, сумма сохраняется.
    expect(normalizeBudgetRule({ cost: { amount: 10, currency: ' usd ' } }))
      .toEqual({ cost: { amount: 10, currency: 'USD' } });
  });

  it('мусор в секции нормализуется; пустой id отбрасывается', () => {
    expect(normalizeBudgetsConfig('nonsense')).toBeUndefined();
    expect(normalizeBudgetsConfig({})).toBeUndefined();
    expect(normalizeBudgetsConfig({
      defaults: { user: { tokens: 10 }, project: 'bad' },
      users: { '': { tokens: 1 }, u1: { tokens: 5 } },
      projects: { p1: { cost: { amount: 1, currency: 'RUB' } } },
    })).toEqual({
      defaults: { user: { tokens: 10 } },
      users: { u1: { tokens: 5 } },
      projects: { p1: { cost: { amount: 1, currency: 'RUB' } } },
    });
  });

  it('readBudgetsConfig толерантен: ошибка порта → undefined, мусор → нормализованный', async () => {
    expect(await readBudgetsConfig(undefined)).toBeUndefined();
    expect(await readBudgetsConfig({
      getBudgets: async () => { throw new Error('storage down'); },
    })).toBeUndefined();
    expect(await readBudgetsConfig({
      getBudgets: async () => ({ users: { u1: { tokens: 10 } } }),
    })).toEqual({ users: { u1: { tokens: 10 } } });
  });

  it('суммарные токены: пять компонент usage и строки роллапа', () => {
    expect(usageTokens({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5 }))
      .toBe(15);
    expect(usageTokens(undefined)).toBe(0);
    expect(rollupTokens({
      dimensions: {},
      measures: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4, reasoning_tokens: 5, requests: 100 },
    })).toBe(15);
    expect(rollupTokens(undefined)).toBe(0);
  });
});

describe('ADR-157: BudgetService — субъект, bypass и вердикты', () => {
  /** Сервис над in-memory роллапами и заданными правилами. */
  function makeService(options: {
    config?: BudgetsConfig;
    meta?: (sessionId: string) => Promise<{ ownerId?: string; userId?: string; projectId?: string } | null>;
    roles?: (userId: string) => Promise<readonly string[] | undefined>;
    isLocalOwner?: (userId: string) => boolean;
    onRejected?: (reason: 'budget_hard' | 'budget_soft') => void;
    repo?: AnalyticsRollupRepository | null;
    now?: () => number;
  } = {}) {
    const repo = options.repo === undefined ? storage().analyticsRollups : options.repo;
    const evaluatorInstance = new BudgetEvaluator({ repo, now: () => NOW });
    const service = new BudgetService({
      evaluator: evaluatorInstance,
      settings: { getBudgets: async () => options.config },
      sessionMeta: options.meta ?? (async () => ({ ownerId: 'u1' })),
      ...(options.roles ? { ownerRoles: options.roles } : {}),
      ...(options.isLocalOwner ? { isLocalOwner: options.isLocalOwner } : {}),
      ...(options.onRejected ? { onRejected: options.onRejected } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    return { service, repo, evaluatorInstance };
  }

  it('hard-превышение → BudgetExhaustedError с плоскими details', async () => {
    const { service, repo } = makeService({
      config: userBudget({ cost: { amount: 10, currency: 'USD' }, mode: 'hard' }),
    });
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 12 } });

    const rejection = await service.admit({ sessionId: 's1' });
    expect(rejection).toBeInstanceOf(BudgetExhaustedError);
    expect(rejection!.code).toBe('BUDGET_EXHAUSTED');
    expect(rejection!.details).toEqual({ scope: 'user', period: 'day', limit: 10, used: 12, currency: 'USD' });
    // Текст собирается сервером, но details — источник истины для клиента.
    expect(rejection!.message).toContain('12');
    expect(rejection!.message).toContain('10');
  });

  it('soft-превышение приём не блокирует, но checkStep отдаёт уведомление', async () => {
    const rejected: string[] = [];
    const { service, repo } = makeService({
      config: userBudget({ tokens: 100, mode: 'soft' }),
      onRejected: (reason) => rejected.push(reason),
    });
    await seedUsage(repo, { user: 'u1', tokens: 100 });

    expect(await service.admit({ sessionId: 's1' })).toBeNull();

    const verdict = await service.checkStep({ sessionId: 's1' });
    expect(verdict).toMatchObject({ exceeded: 'soft', scope: 'user', period: 'day', limit: 100, used: 100 });
    expect(verdict!.notice).toContain('100');
    expect(rejected).toEqual(['budget_soft']);
  });

  it('явный bypass (`recovery/retry`) проходит при исчерпанном бюджете', async () => {
    const { service, repo } = makeService({
      config: userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard' }),
    });
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 100 } });

    expect(await service.admit({ sessionId: 's1', bypass: true })).toBeNull();
    expect(await service.admit({ sessionId: 's1' })).toBeInstanceOf(BudgetExhaustedError);
  });

  it('роль владельца из профиля (ADMIN) снимает лимит; USER — нет', async () => {
    const config = userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard' });
    const { analyticsRollups: repo } = storage();

    const adminService = makeService({ config, roles: async () => ['ADMIN'], repo }).service;
    const userService = makeService({ config, roles: async () => ['USER'], repo }).service;
    await seedUsage(repo, { user: 'u1', costByCurrency: { USD: 100 } });

    expect(await adminService.admit({ sessionId: 's1' })).toBeNull();
    expect(await userService.admit({ sessionId: 's1' })).toBeInstanceOf(BudgetExhaustedError);
  });

  it('локальный владелец standalone (`local`) — ADMIN, лимит не действует', async () => {
    const { service, repo } = makeService({
      config: userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard' }),
      meta: async () => ({ ownerId: 'local' }),
    });
    await seedUsage(repo, { user: 'local', costByCurrency: { USD: 100 } });

    expect(await service.admit({ sessionId: 's1' })).toBeNull();
  });

  it('isLocalOwner (legacy-UUID профиля local) → ADMIN', async () => {
    const { service, repo } = makeService({
      config: userBudget({ cost: { amount: 1, currency: 'USD' }, mode: 'hard' }),
      meta: async () => ({ ownerId: 'uuid-of-local' }),
      isLocalOwner: (id) => id === 'uuid-of-local',
    });
    await seedUsage(repo, { user: 'uuid-of-local', costByCurrency: { USD: 100 } });

    expect(await service.admit({ sessionId: 's1' })).toBeNull();
  });

  it('субъект кешируется: повторный admit не перечитывает метаданные сессии', async () => {
    const meta = vi.fn(async () => ({ ownerId: 'u1' }));
    const { service } = makeService({ config: userBudget({ tokens: 1000, mode: 'hard' }), meta });

    await service.admit({ sessionId: 's1' });
    await service.admit({ sessionId: 's1' });
    expect(meta).toHaveBeenCalledTimes(1);

    service.reset();
    await service.admit({ sessionId: 's1' });
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it('недоступные метаданные сессии → субъект пуст, лимиты областей не применяются', async () => {
    const { service } = makeService({
      config: userBudget({ tokens: 1, mode: 'hard' }),
      meta: async () => { throw new Error('sessions down'); },
    });
    expect(await service.admit({ sessionId: 's1' })).toBeNull();
  });

  it('recordStepUsage поднимает расход без роллапа (дельта процесса)', async () => {
    const { service, repo } = makeService({ config: userBudget({ tokens: 900, mode: 'hard' }) });
    await seedUsage(repo, { user: 'u1', tokens: 400 });

    service.recordStepUsage({ sessionId: 's1', tokens: 501 });
    // Учёт асинхронный (резолв субъекта) — ждём микрозадачи.
    await vi.waitFor(async () => {
      const verdict = await service.checkStep({ sessionId: 's1' });
      expect(verdict?.exceeded).toBe('hard');
    });
  });

  it('describeUsage: область проекта есть, область без правила — расход без пределов', async () => {
    const { service, repo } = makeService({
      config: { projects: { p1: { tokens: 10, mode: 'hard' } } },
      meta: async () => ({ ownerId: 'u1', projectId: 'p1' }),
    });
    await seedUsage(repo, { project: 'p1', tokens: 4 });

    const report = await service.describeUsage({ userId: 'u1', projectId: 'p1' });
    expect(report.project).toMatchObject({ tokens: 4, exceeded: 'none', limitTokens: 10 });
    // Пользователь запрошен, но правила для него нет: расход показывается без пределов.
    expect(report.user).toMatchObject({ tokens: 0, exceeded: 'none' });
    expect(report.user!.limitCost).toBeUndefined();
    expect(report.user!.limitTokens).toBeUndefined();
    // Незапрошенная область в отчёте отсутствует.
    expect(await service.describeUsage({ userId: 'u1' })).toMatchObject({ user: { tokens: 0 } });
    expect((await service.describeUsage({})).project).toBeUndefined();
  });
});
