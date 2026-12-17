/**
 * Админ-раздел «Инструкции проекта» — instance-wide лимиты `instructions`.
 *
 * Контракт (согласован с UI):
 * - `GET    /api/v2/settings/instructions` — эффективные лимиты (runtime поверх
 *   config.yaml), сохранённый runtime-патч, источник;
 * - `PUT    /api/v2/settings/instructions` `{limits: Partial<InstructionsLimits>}`
 *   — runtime-override (мёржится поверх config; применяется **сразу**:
 *   оркестратор читает резолвер при каждой сборке блока инструкций);
 * - `DELETE /api/v2/settings/instructions` — сброс runtime к config/default.
 *
 * Приоритет эффективного значения: runtime (`settings.json`/PG) > config.yaml
 * `instructions` > default схемы (10000/3000/100000). Это **ограничения
 * инстанса**, а не дефолты сессии: применяются ко всем сессиям; уже собранные
 * блоки не пересобираются ретроактивно.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import {
  generateId,
  nowISO,
  patchObjectSchema,
  instructionsLimitsSchema,
  type InstructionsLimits,
} from '@itphx/synth-shared';
import type { SettingsRepository } from '../../storage/ports/settings-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  resolveInstructionsLimits,
  type LiveInstructionsLimits,
  type ResolvedInstructionsLimits,
} from '../../storage/runtime-settings.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Схема частичного патча: ключи/границы из `instructionsLimitsSchema`, без дефолтов. */
const instructionsLimitsPatchSchema = patchObjectSchema(instructionsLimitsSchema).strict();

/** Зависимости фабрики. */
export interface InstructionsSettingsDeps {
  /** Порт runtime-настроек (`{dataDir}/settings.json` / PG). */
  settingsStore: SettingsRepository;
  /** Значение `instructions` из config.yaml (без runtime). */
  config?: Partial<InstructionsLimits>;
  /**
   * Живое состояние лимитов процесса (тот же экземпляр, что читает
   * оркестратор): после PUT/DELETE обновляется без рестарта.
   */
  live?: LiveInstructionsLimits;
  /** Аудит изменений (best-effort). */
  securityAudit?: SecurityAuditRepository;
  /** Актор (id пользователя) для записей аудита. */
  resolveActor?: (c: { get(key: 'user'): unknown }) => string;
}

/** i18n-сообщения (backend передаёт `t(...)`; core — русские дефолты). */
export interface InstructionsSettingsMessages {
  invalidLimits?: (c: Context, detail: string) => string;
}

/** Опции фабрики: guard'ы и сообщения. */
export interface InstructionsSettingsOptions {
  /** Guard чтения; по умолчанию — `auth.requireAuth`. Managed — ADMIN. */
  readGuard?: Middleware;
  /** Guard мутаций; по умолчанию — `auth.requireAuth`. Managed — ADMIN. */
  writeGuard?: Middleware;
  messages?: InstructionsSettingsMessages;
}

const DEFAULT_INVALID_LIMITS = (detail: string) => `instructions: ${detail}`;

/** Ответ GET/PUT/DELETE — контракт с UI. */
export interface InstructionsSettingsView {
  /** Эффективные лимиты (runtime > config > default). */
  limits: InstructionsLimits;
  /** Сохранённый runtime-патч (`null` — runtime-значение не задано). */
  saved: Partial<InstructionsLimits> | null;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: InstructionsLimits;
  /** Источник эффективного значения. */
  source: ResolvedInstructionsLimits['source'];
  /** Применяется сразу — рестарт не требуется. */
  restartRequired: false;
}

/**
 * Фабрика роутов `/api/v2/settings/instructions`.
 * `auth.requireAuth` — обязательный guard по умолчанию.
 */
export function createInstructionsSettingsRoutes(
  auth: { requireAuth: Middleware },
  deps: InstructionsSettingsDeps,
  opts: InstructionsSettingsOptions = {},
): Hono {
  const app = new Hono();
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
  const invalidLimits =
    opts.messages?.invalidLimits ??
    ((_c: Context, detail: string) => DEFAULT_INVALID_LIMITS(detail));

  /** Актор изменения (id пользователя; core без RBAC — `local`). */
  const actorOf = (c: { get(key: 'user'): unknown }): string => {
    if (deps.resolveActor) return deps.resolveActor(c);
    const user = c.get('user') as { id?: unknown } | undefined;
    return typeof user?.id === 'string' && user.id ? user.id : 'local';
  };

  /** Best-effort аудит изменения: ошибка записи не ломает операцию. */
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
        scope: 'instructions',
        action,
        source: 'runtime',
        before,
        after,
        version: 1,
      });
    } catch (err) {
      console.warn(
        `[settings] аудит лимитов инструкций не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /** Снимок: эффективные значения, runtime-патч, база без runtime, источник. */
  const buildView = async (): Promise<InstructionsSettingsView> => {
    const runtime = await deps.settingsStore.getInstructionsLimits();
    const resolved = resolveInstructionsLimits(deps.config, runtime);
    return {
      limits: resolved.value,
      saved: runtime ?? null,
      defaults: resolveInstructionsLimits(deps.config, undefined).value,
      source: resolved.source,
      restartRequired: false,
    };
  };

  app.get('/instructions', readGuard, async (c) => c.json(await buildView()));

  app.put('/instructions', writeGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = (body as { limits?: unknown }).limits;
    const parsed = instructionsLimitsPatchSchema.safeParse(raw);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: invalidLimits(c, detail || 'ожидается объект с полями maxChars/lazyMaxChars/totalMaxChars'),
          },
        },
        400,
      );
    }

    // PUT — частичный патч: мержим поверх сохранённого runtime-значения.
    const current = (await deps.settingsStore.getInstructionsLimits()) ?? {};
    const before = resolveInstructionsLimits(deps.config, current);
    const next = { ...current, ...parsed.data } as Partial<InstructionsLimits>;
    await deps.settingsStore.setInstructionsLimits(next);
    deps.live?.setRuntime(next);

    const view = await buildView();
    await audit(c, 'update', before.value, view.limits);
    return c.json(view);
  });

  app.delete('/instructions', writeGuard, async (c) => {
    const before = resolveInstructionsLimits(
      deps.config,
      await deps.settingsStore.getInstructionsLimits(),
    );

    await deps.settingsStore.clearInstructionsLimits();
    deps.live?.setRuntime(undefined);

    const view = await buildView();
    await audit(c, 'reset', before.value, null);
    return c.json(view);
  });

  return app;
}
