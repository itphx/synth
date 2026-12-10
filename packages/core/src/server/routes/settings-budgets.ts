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

export function createBudgetSettingsRoutes(
  auth: { requireAuth: Middleware },
  deps: BudgetSettingsDeps,
  opts: BudgetSettingsOptions = {},
): Hono {
  const app = new Hono();
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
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

  app.get('/budgets', readGuard, async (c) => c.json(await buildView()));

  app.put('/budgets', writeGuard, async (c) => {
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
    await deps.settingsStore.setBudgets(next);
    // Правила применяются сразу: кеш расхода/субъекта сбрасываем, иначе новый
    // лимит «не видит» старые цифры в пределах TTL.
    deps.budgets?.reset();

    const view = await buildView();
    await audit(c, 'update', before, view.value);
    return c.json(view);
  });

  app.delete('/budgets', writeGuard, async (c) => {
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
