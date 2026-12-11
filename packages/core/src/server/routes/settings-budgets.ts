/**
 * ADR-157: админ-раздел «Бюджеты» — лимиты на пользователя/проект по стоимости и
 * токенам (runtime-настройка `budgets`).
 *
 * Контракт (по образцу `routes/settings-limits.ts`):
 * - `GET    /api/v2/settings/budgets` — эффективная секция, сохранённая runtime,
 *   база (config/default), источник, env-фиксация; `restartRequired: false`
 *   (правила читаются на каждое решение);
 * - `PUT    /api/v2/settings/budgets` `{...BudgetsConfig}` — полная замена
 *   секции (валидация zod: `amount >= 0`, валюта из поддерживаемых, `tokens >= 0`,
 *   непустые id, ≤ `MAX_BUDGET_RECORDS` записей на scope);
 * - `DELETE /api/v2/settings/budgets` — сброс runtime к config/default;
 * - `GET    /api/v2/settings/budgets/usage?userId=&projectId=` — текущий расход
 *   за период с **разбивкой по валютам** и состоянием `exceeded`.
 *
 * Права: чтение — `ADMIN`/`LEAD` (guard'ы передаёт монтирующая сторона), запись —
 * `ADMIN`. Аудит — `scope:'limits'` (та же область, что у лимита операций).
 *
 * Приоритет эффективного значения: config.yaml `budgets` > default (пусто).
 * Env-переопределения секции нет (правил много и они структурные) — поле
 * `envLocked` остаётся в ответе ради единой формы с `settings-limits`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { budgetsConfigSchema, generateId, normalizeBudgetsConfig, nowISO } from '@itphx/synth-shared';
import type { BudgetsConfig } from '@itphx/synth-shared';
import type { SettingsRepository } from '../../storage/ports/settings-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { BudgetService } from '../../budgets/service.js';
// ADR-052: проектная проекция service-key — тот же шов, что у projects/fs/models.
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

type Middleware = ReturnType<typeof createMiddleware>;

export interface BudgetSettingsDeps {
  settingsStore: SettingsRepository;
  /** Сервис бюджета — расход за период (`usage`) и сброс кеша на мутацию. */
  budgets?: BudgetService;
  securityAudit?: SecurityAuditRepository;
  resolveActor?: (c: { get(key: 'user'): unknown }) => string;
}

export interface BudgetSettingsMessages {
  invalidValue?: (c: Context, detail: string) => string;
  usageUnavailable?: (c: Context) => string;
}

export interface BudgetSettingsOptions {
  readGuard?: Middleware;
  writeGuard?: Middleware;
  messages?: BudgetSettingsMessages;
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`; дефолт —
   * `checkServiceProjectProjection`, managed — i18n-обёртка).
   *
   * Секция `budgets` — instance-настройка, но в ней лежат лимиты **всех**
   * проектов, поэтому:
   *
   * - `GET /budgets?projectId=<id>` и `GET /budgets/usage?projectId=<id>` —
   *   проектный адрес: проекция до чтения порта/роллапов, отказ
   *   `403 PROJECT_FORBIDDEN`; без `projectId` ограниченный ключ получает отказ
   *   (ответ был бы суммой по чужим проектам — fail-closed);
   * - в ответе `GET /budgets` остаются только лимиты разрешённых проектов —
   *   фильтрация по `allowedProjects`, а не 403 (панель должна жить);
   * - `PUT /budgets` дополнительно проверяет **каждый фактически изменяемый**
   *   проект: ключ, ограниченный p1, не снимет hard-stop у p2;
   * - `DELETE /budgets` снимает лимиты всех проектов — instance-политика,
   *   для ограниченного ключа fail-closed.
   *
   * Для интерактивных кред и ключей без `allowedProjects` — no-op.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

export interface BudgetSettingsView {
  /** Эффективная секция (то, что реально действует). */
  value: BudgetsConfig;
  /** Сохранённая runtime-секция; `null` — не задана (действует дефолт). */
  saved: BudgetsConfig | null;
  /** База: config.yaml/default (сегодня — пусто: лимитов по умолчанию нет). */
  defaults: BudgetsConfig;
  source: 'runtime' | 'config' | 'default';
  envLocked: false;
  restartRequired: false;
}

const DEFAULT_INVALID_VALUE = (detail: string) => `budgets: ${detail}`;

/** Пустая секция: «лимитов нет». */
const EMPTY: BudgetsConfig = {};

/** Стабильная JSON-форма правила: порядок ключей не влияет на сравнение «было → стало». */
function stableJson(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value) ?? 'null';
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, raw]) => [key, stableJson(raw)] as const);
  return JSON.stringify(entries);
}

/**
 * Проекты, чьи лимиты запрос фактически меняет: появление, исчезновение или
 * правка правила. Нужен для `PUT /budgets` (ADR-052): `PUT` — **полная замена**
 * секции, поэтому «ключ ограничен p1» ещё не значит «он не тронул p2».
 */
function changedProjectIds(before: BudgetsConfig | null, next: BudgetsConfig): string[] {
  const ids = new Set([
    ...Object.keys(before?.projects ?? {}),
    ...Object.keys(next.projects ?? {}),
  ]);
  return [...ids].filter(
    (id) => stableJson(before?.projects?.[id] ?? null) !== stableJson(next.projects?.[id] ?? null),
  );
}

/** Меняет ли запрос instance-часть секции (`defaults`/`users`) — политику вне проектов. */
function instancePolicyChanged(before: BudgetsConfig | null, next: BudgetsConfig): boolean {
  return stableJson(before?.defaults ?? null) !== stableJson(next.defaults ?? null)
    || stableJson(before?.users ?? null) !== stableJson(next.users ?? null);
}

export function createBudgetSettingsRoutes(
  auth: { requireAuth: Middleware },
  deps: BudgetSettingsDeps,
  opts: BudgetSettingsOptions = {},
): Hono {
  const app = new Hono();
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
  // ADR-052: граница service-key — проекция `allowedProjects` до RBAC и до порта.
  const projectProjection = opts.serviceProjectProjection ?? checkServiceProjectProjection;
  const invalidValue = opts.messages?.invalidValue ?? ((_c: Context, detail: string) => DEFAULT_INVALID_VALUE(detail));

  const actorOf = (c: { get(key: 'user'): unknown }): string => {
    if (deps.resolveActor) return deps.resolveActor(c);
    const user = c.get('user') as { id?: unknown } | undefined;
    return typeof user?.id === 'string' && user.id ? user.id : 'local';
  };

  const audit = async (
    c: { get(key: 'user'): unknown },
    action: 'update' | 'reset',
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    if (!deps.securityAudit) return;
    try {
      await deps.securityAudit.append({
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor: actorOf(c),
        scope: 'limits',
        action,
        source: 'runtime',
        before,
        after,
        version: 1,
      });
    } catch (err) {
      console.warn(
        `[settings] аудит бюджетов не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const buildView = async (): Promise<BudgetSettingsView> => {
    let saved: BudgetsConfig | undefined;
    try {
      saved = normalizeBudgetsConfig(await deps.settingsStore.getBudgets());
    } catch {
      saved = undefined;
    }
    const value = saved ?? EMPTY;
    return {
      value,
      saved: saved ?? null,
      defaults: EMPTY,
      source: saved ? 'runtime' : 'default',
      envLocked: false,
      restartRequired: false,
    };
  };

  /**
   * Секция без лимитов невидимых проектов (ADR-052): фильтрация, а не 403 —
   * иначе ограниченный ключ не увидел бы и своего лимита.
   */
  const visibleProjectBudgets = (c: Context, view: BudgetSettingsView): BudgetSettingsView => {
    const filter = (config: BudgetsConfig | null): BudgetsConfig | null => {
      if (!config?.projects) return config;
      const projects = Object.fromEntries(
        Object.entries(config.projects).filter(([id]) => !projectProjection(c, id)),
      );
      return { ...config, projects };
    };
    return { ...view, value: filter(view.value) ?? EMPTY, saved: filter(view.saved) };
  };

  app.get('/budgets', readGuard, async (c) => {
    // ADR-052: проекция на адрес проекта — до чтения порта настроек.
    const denied = projectProjection(c, c.req.query('projectId')?.trim() || undefined);
    if (denied) return denied;
    return c.json(visibleProjectBudgets(c, await buildView()));
  });

  app.put('/budgets', writeGuard, async (c) => {
    // ADR-052: проекция — до разбора тела и до порта: адрес запроса (`?projectId=`)
    // и каждый фактически изменяемый проект проверяются отдельно (`PUT` — полная
    // замена секции, поэтому без этого ключ с p1 снял бы hard-stop у p2).
    const deniedAddress = projectProjection(c, c.req.query('projectId')?.trim() || undefined);
    if (deniedAddress) return deniedAddress;
    const body = await c.req.json().catch(() => undefined);
    if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidValue(c, 'ожидается объект конфигурации') },
      }, 400);
    }
    // Две допустимые формы тела (совместимость контракта и клиента):
    // секция в корне (`{defaults, users, projects}`) и обёртка (`{value: {...}}`) —
    // как у остальных runtime-секций (`settings-limits`).
    const wrapped = (body as Record<string, unknown>).value;
    const payload = wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)
      ? wrapped
      : body;
    const parsed = budgetsConfigSchema.safeParse(payload);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'budgets'}: ${issue.message}`)
        .join('; ');
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidValue(c, detail) },
      }, 400);
    }

    const before = normalizeBudgetsConfig(await deps.settingsStore.getBudgets()) ?? null;
    const next = normalizeBudgetsConfig(parsed.data) ?? EMPTY;
    for (const id of changedProjectIds(before, next)) {
      const denied = projectProjection(c, id);
      if (denied) return denied;
    }
    // `defaults`/`users` — политика инстанса (вне проекции): ограниченному
    // ключу менять её нельзя.
    if (instancePolicyChanged(before, next)) {
      const denied = projectProjection(c);
      if (denied) return denied;
    }
    await deps.settingsStore.setBudgets(next);
    // Правила применяются сразу: кеш расхода/субъекта сбрасываем, иначе новый
    // лимит «не видит» старые цифры в пределах TTL.
    deps.budgets?.reset();

    const view = await buildView();
    await audit(c, 'update', before, view.value);
    return c.json(view);
  });

  app.delete('/budgets', writeGuard, async (c) => {
    // ADR-052: сброс секции снимает лимиты **всех** проектов (включая чужие) —
    // instance-политика: для ограниченного ключа fail-closed.
    const denied = projectProjection(c);
    if (denied) return denied;
    const before = normalizeBudgetsConfig(await deps.settingsStore.getBudgets()) ?? null;
    await deps.settingsStore.clearBudgets();
    deps.budgets?.reset();

    const view = await buildView();
    await audit(c, 'reset', before, null);
    return c.json(view);
  });

  app.get('/budgets/usage', readGuard, async (c) => {
    const userId = c.req.query('userId')?.trim() || undefined;
    const projectId = c.req.query('projectId')?.trim() || undefined;
    // ADR-052: расход адресован проекту; без `projectId` ответ — сумма по всем
    // проектам (instance-срез) → для ограниченного ключа fail-closed.
    const deniedUsage = projectProjection(c, projectId);
    if (deniedUsage) return deniedUsage;
    if (!userId && !projectId) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: invalidValue(c, 'ожидается userId и/или projectId'),
        },
      }, 400);
    }
    if (!deps.budgets) {
      return c.json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: opts.messages?.usageUnavailable?.(c)
            ?? 'budgets: расход недоступен (сервис бюджетов не подключён)',
        },
      }, 503);
    }
    return c.json(await deps.budgets.describeUsage({
      ...(userId ? { userId } : {}),
      ...(projectId ? { projectId } : {}),
    }));
  });

  return app;
}
