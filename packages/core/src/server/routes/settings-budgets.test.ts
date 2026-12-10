/**
 * ADR-157: HTTP-контракт раздела «Бюджеты» — `/api/v2/settings/budgets`.
 *
 * Что фиксируется:
 *   • `GET` отдаёт эффективную секцию, источник (`default`/`runtime`),
 *     `restartRequired:false` (правила читаются на каждое решение);
 *   • `PUT` заменяет секцию целиком и принимает **обе** формы тела — секцию в
 *     корне (`{defaults, users, projects}`) и обёртку (`{value: {...}}`): обе
 *     дают одинаковый результат;
 *   • `DELETE` сбрасывает runtime к дефолту;
 *   • валидация: отрицательная сумма, дробные токены, пустая/неизвестная валюта,
 *     пустой id, больше `MAX_BUDGET_RECORDS` записей, не-объект → `400
 *     VALIDATION_ERROR` **без записи**;
 *   • любая мутация пишет аудит `scope:'limits'` (`update`/`reset`) и сбрасывает
 *     кеши бюджета (`service.reset`) — иначе новый лимит не увидит старые цифры
 *     в пределах TTL;
 *   • `usage` отдаёт разбивку по валютам, `exceeded` и `degraded`, область без
 *     правила — расход без пределов, незапрошенная область отсутствует;
 *   • права: фабрика по умолчанию стоит на `requireAuth` (standalone), а
 *     монтирующая сторона передаёт guard'ы (managed: чтение `ADMIN`/`LEAD`,
 *     запись `ADMIN`).
 */
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { BudgetsConfig, SecurityAuditEntry } from '@itphx/synth-shared';
import { MAX_BUDGET_RECORDS } from '@itphx/synth-shared';
import { createMemoryStorage } from '../../storage/storage-context.js';
import type { AnalyticsRollupRepository } from '../../storage/ports/index.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { BudgetEvaluator } from '../../budgets/evaluator.js';
import { BudgetService } from '../../budgets/service.js';
import { createBudgetSettingsRoutes } from './settings-budgets.js';
import type { BudgetSettingsOptions } from './settings-budgets.js';

const TODAY = new Date().toISOString().slice(0, 10);

function createAudit(): SecurityAuditRepository & { entries: SecurityAuditEntry[] } {
  const entries: SecurityAuditEntry[] = [];
  return {
    entries,
    append: async (entry) => { entries.push(entry); },
    list: async () => [...entries].reverse(),
    clear: async () => { const n = entries.length; entries.length = 0; return n; },
  };
}

/** Роли запросившего — из заголовка (эмуляция managed RBAC в тесте). */
function rolesOf(c: Context): string[] {
  const raw = c.req.header('X-Roles') ?? '';
  return raw === '' ? [] : raw.split(',').map((role) => role.trim()).filter(Boolean);
}

const requireAuth = async (c: Context, next: Next) => {
  c.set('user', { id: 'actor1' });
  await next();
};

/** Аналог `kit.requirePermission(...)`: любой из ролей. */
function requirePermission(...roles: string[]) {
  return async (c: Context, next: Next) => {
    const own = rolesOf(c);
    if (!own.some((role) => roles.includes(role))) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'нет роли' } }, 403);
    }
    c.set('user', { id: 'actor1' });
    await next();
  };
}

interface AppOptions {
  /** Предустановленная runtime-секция. */
  saved?: BudgetsConfig;
  /** Порт роллапов для `usage` (по умолчанию — рабочий in-memory). */
  repo?: AnalyticsRollupRepository | null;
  /** Подключить сервис бюджета (`usage`) — по умолчанию подключён. */
  withService?: boolean;
  audit?: SecurityAuditRepository;
  /** Managed-режим: guard'ы чтения/записи ролей. */
  guards?: boolean;
}

async function createApp(options: AppOptions = {}) {
  const { settings, analyticsRollups } = createMemoryStorage();
  if (options.saved) await settings.setBudgets(options.saved);

  const service = options.withService === false
    ? undefined
    : new BudgetService({
      evaluator: new BudgetEvaluator({
        repo: options.repo === undefined ? analyticsRollups : options.repo,
        now: () => new Date(`${TODAY}T12:00:00.000Z`),
      }),
      settings,
      sessionMeta: async () => ({ ownerId: 'u1' }),
    });
  const resetSpy = vi.fn();
  if (service) vi.spyOn(service, 'reset').mockImplementation(resetSpy);

  const app = new Hono();
  const routeOptions: BudgetSettingsOptions = options.guards
    ? { readGuard: requirePermission('ADMIN', 'LEAD'), writeGuard: requirePermission('ADMIN') }
    : {};
  app.route('/api/v2/settings', createBudgetSettingsRoutes(
    { requireAuth },
    {
      settingsStore: settings,
      ...(service ? { budgets: service } : {}),
      ...(options.audit ? { securityAudit: options.audit } : {}),
    },
    routeOptions,
  ));
  return { app, settings, repo: analyticsRollups, service, resetSpy };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

function put(app: Hono, body: unknown): Promise<Response> {
  return Promise.resolve(app.request('/api/v2/settings/budgets', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
}

/** Записать usage-бакет (ось `user`). */
async function seedUserUsage(
  repo: AnalyticsRollupRepository,
  args: { tokens?: number; costByCurrency?: Record<string, number> },
): Promise<void> {
  await repo.set({
    family: 'usage',
    day: TODAY,
    dimensions: { user: 'u1' },
    measures: args.tokens === undefined ? {} : { input_tokens: args.tokens },
    ...(args.costByCurrency ? { costByCurrency: args.costByCurrency } : {}),
  });
}

describe('GET/PUT/DELETE /api/v2/settings/budgets', () => {
  it('GET по умолчанию: пустая секция, источник default, рестарт не нужен', async () => {
    const { app } = await createApp();
    const res = await app.request('/api/v2/settings/budgets');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      value: {},
      saved: null,
      defaults: {},
      source: 'default',
      envLocked: false,
      restartRequired: false,
    });
  });

  it('PUT сохраняет секцию: source runtime, saved = value, кеши сброшены', async () => {
    const { app, resetSpy } = await createApp();
    const section = {
      defaults: { user: { period: 'month', tokens: 100000, mode: 'soft' } },
      users: { u1: { cost: { amount: 5, currency: 'USD' }, mode: 'hard' } },
    };

    const res = await put(app, section);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      value: section,
      saved: section,
      defaults: {},
      source: 'runtime',
      restartRequired: false,
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);

    // Значение переживает следующий GET (оно в порте, а не в памяти ответа).
    expect(await json(await app.request('/api/v2/settings/budgets'))).toMatchObject({
      value: section,
      saved: section,
      source: 'runtime',
    });
  });

  it('DELETE сбрасывает runtime к дефолту и сбрасывает кеши', async () => {
    const { app, resetSpy } = await createApp({
      saved: { users: { u1: { tokens: 10, mode: 'hard' } } },
    });
    expect(await json(await app.request('/api/v2/settings/budgets')))
      .toMatchObject({ source: 'runtime' });

    const res = await app.request('/api/v2/settings/budgets', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      value: {},
      saved: null,
      defaults: {},
      source: 'default',
      envLocked: false,
      restartRequired: false,
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
  });

  it('PUT принимает обе формы тела и даёт одинаковый результат', async () => {
    const section = { users: { u1: { tokens: 1000, mode: 'both' } } };

    const flat = await createApp();
    const flatRes = await put(flat.app, section);
    expect(flatRes.status).toBe(200);
    const flatBody = await json(flatRes);

    const wrapped = await createApp();
    const wrappedRes = await put(wrapped.app, { value: section });
    expect(wrappedRes.status).toBe(200);
    const wrappedBody = await json(wrappedRes);

    expect(wrappedBody).toEqual(flatBody);
    expect(flatBody).toMatchObject({ value: section, source: 'runtime' });
    // Обе формы легли в порт одинаково.
    expect(await wrapped.settings.getBudgets()).toEqual(await flat.settings.getBudgets());
  });

  it('не-объект в теле и битый JSON → 400 VALIDATION_ERROR', async () => {
    const { app } = await createApp();
    for (const body of ['[]', 'null', '"budgets"', '{ not json']) {
      const res = await put(app, body);
      expect(res.status, body).toBe(400);
      const payload = await json(res);
      expect((payload.error as { code: string }).code).toBe('VALIDATION_ERROR');
    }
    // Ничего не записано.
    expect(await json(await app.request('/api/v2/settings/budgets'))).toMatchObject({ saved: null });
  });

  it.each([
    ['отрицательная сумма', { users: { u1: { cost: { amount: -1, currency: 'USD' } } } }],
    ['дробные токены', { users: { u1: { tokens: 15.5 } } }],
    ['пустая валюта при заданной сумме', { users: { u1: { cost: { amount: 10, currency: '' } } } }],
    ['валюта вне списка', { users: { u1: { cost: { amount: 10, currency: 'GBP' } } } }],
    ['пустой id записи', { users: { '': { tokens: 10 } } }],
    ['неизвестный период', { defaults: { user: { period: 'week', tokens: 10 } } }],
    ['неизвестный режим', { projects: { p1: { mode: 'hardcore', tokens: 10 } } }],
  ])('валидация: %s → 400 и запись не меняется', async (_title, section) => {
    const { app } = await createApp({ saved: { users: { keep: { tokens: 1 } } } });
    const res = await put(app, section);
    expect(res.status).toBe(400);
    const payload = await json(res) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toContain('budgets');
    // Прежнее значение не затёрто частичной записью.
    expect(await json(await app.request('/api/v2/settings/budgets')))
      .toMatchObject({ saved: { users: { keep: { tokens: 1 } } } });
  });

  it(`валидация: больше ${MAX_BUDGET_RECORDS} записей → 400`, async () => {
    const { app } = await createApp();
    const users: Record<string, { tokens: number }> = {};
    for (let i = 0; i <= MAX_BUDGET_RECORDS; i += 1) users[`u${i}`] = { tokens: 1 };

    const res = await put(app, { users });
    expect(res.status).toBe(400);
    expect((await json(res) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    // Ровно предел — принимается.
    delete users[`u${MAX_BUDGET_RECORDS}`];
    expect((await put(app, { users })).status).toBe(200);
  });

  it('аудит мутаций: scope limits, действия update и reset с before/after', async () => {
    const audit = createAudit();
    const { app } = await createApp({ audit });
    const section = { users: { u1: { tokens: 500, mode: 'hard' } } };

    await put(app, section);
    expect(audit.entries.at(-1)).toMatchObject({
      scope: 'limits',
      action: 'update',
      source: 'runtime',
      before: null,
      after: section,
      actor: 'actor1',
    });

    await app.request('/api/v2/settings/budgets', { method: 'DELETE' });
    expect(audit.entries.at(-1)).toMatchObject({
      scope: 'limits',
      action: 'reset',
      before: section,
      after: null,
    });
  });

  it('ошибка аудита не ломает ответ', async () => {
    const audit: SecurityAuditRepository = {
      append: async () => { throw new Error('audit down'); },
      list: async () => [],
      clear: async () => 0,
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app } = await createApp({ audit });

    const res = await put(app, { users: { u1: { tokens: 10 } } });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ source: 'runtime' });
    warn.mockRestore();
  });
});

describe('GET /api/v2/settings/budgets/usage', () => {
  it('разбивка по валютам, exceeded по валюте правила, незапрошенные области отсутствуют', async () => {
    const { app, repo } = await createApp({
      saved: {
        users: { u1: { period: 'day', cost: { amount: 10, currency: 'USD' }, mode: 'hard' } },
      },
    });
    await seedUserUsage(repo, { costByCurrency: { USD: 12.5, RUB: 100 }, tokens: 7 });

    const body = await json(await app.request('/api/v2/settings/budgets/usage?userId=u1'));
    expect(body.degraded).toBeUndefined();
    expect(body.project).toBeUndefined();
    expect(body.user).toMatchObject({
      period: 'day',
      from: TODAY,
      to: TODAY,
      costByCurrency: { USD: 12.5, RUB: 100 },
      tokens: 7,
      limitCost: { amount: 10, currency: 'USD' },
      exceeded: 'hard',
    });
  });

  it('область без правила — расход без пределов (не «нет данных»)', async () => {
    const { app, repo } = await createApp();
    await seedUserUsage(repo, { costByCurrency: { USD: 3 } });

    const body = await json(await app.request('/api/v2/settings/budgets/usage?userId=u1'));
    expect(body.user).toMatchObject({ costByCurrency: { USD: 3 }, exceeded: 'none' });
    expect((body.user as Record<string, unknown>).limitCost).toBeUndefined();
  });

  it('недоступные роллапы → degraded:true и fail-closed exceeded', async () => {
    const broken: AnalyticsRollupRepository = {
      increment: async () => {},
      set: async () => {},
      query: async () => { throw new Error('rollups down'); },
      prune: async () => 0,
      clear: async () => 0,
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app } = await createApp({
      saved: { users: { u1: { tokens: 100, mode: 'hard' } } },
      repo: broken,
    });

    const body = await json(await app.request('/api/v2/settings/budgets/usage?userId=u1'));
    expect(body.degraded).toBe(true);
    expect(body.user).toMatchObject({ tokens: 0, costByCurrency: {}, exceeded: 'hard' });
    warn.mockRestore();
  });

  it('без userId/projectId → 400; без подключённого сервиса → 503', async () => {
    const { app } = await createApp();
    const noParams = await app.request('/api/v2/settings/budgets/usage');
    expect(noParams.status).toBe(400);
    expect((await json(noParams) as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    const off = await createApp({ withService: false });
    const res = await off.app.request('/api/v2/settings/budgets/usage?userId=u1');
    expect(res.status).toBe(503);
    expect((await json(res) as { error: { code: string } }).error.code).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('Права раздела «Бюджеты»', () => {
  it('standalone: по умолчанию стоит requireAuth (запись доступна аутентифицированному)', async () => {
    const { app } = await createApp();
    const res = await put(app, { users: { u1: { tokens: 1 } } });
    expect(res.status).toBe(200);
  });

  it('managed: чтение — ADMIN/LEAD, запись — только ADMIN', async () => {
    const { app } = await createApp({ guards: true });

    for (const [roles, expected] of [['USER', 403], ['AUDITOR', 403], ['ADMIN', 200], ['LEAD', 200]] as const) {
      const res = await app.request('/api/v2/settings/budgets', { headers: { 'X-Roles': roles } });
      expect(res.status, roles).toBe(expected);
    }

    for (const [roles, expected] of [['USER', 403], ['LEAD', 403], ['AUDITOR', 403], ['ADMIN', 200]] as const) {
      const res = await app.request('/api/v2/settings/budgets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Roles': roles },
        body: JSON.stringify({ users: { u1: { tokens: 1 } } }),
      });
      expect(res.status, roles).toBe(expected);
    }

    // Сброс — тоже запись.
    expect((await app.request('/api/v2/settings/budgets', {
      method: 'DELETE',
      headers: { 'X-Roles': 'LEAD' },
    })).status).toBe(403);

    // Расход читается теми же ролями, что и секция.
    expect((await app.request('/api/v2/settings/budgets/usage?userId=u1', {
      headers: { 'X-Roles': 'USER' },
    })).status).toBe(403);
  });
});
