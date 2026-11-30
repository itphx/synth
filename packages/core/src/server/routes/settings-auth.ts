/**
 * Админ-раздел «Время жизни сессии» — runtime-настройка `auth.sessionMaxAgeMinutes`
 * (TTL cookie-сессии, минуты).
 *
 * Контракт:
 * - `GET    /api/v2/settings/auth` — эффективное значение (`sessionMaxAgeMinutes`),
 *   сохранённое runtime (`saved`), база без runtime (`defaults`), источник
 *   (`source`), env-фиксация (`envLocked`), `restartRequired: false`;
 * - `PUT    /api/v2/settings/auth` `{sessionMaxAgeMinutes: number}` —
 *   runtime-override (целое 1 … 525600), применяется к **новым** логинам без
 *   рестарта (cookie-сеттеры читают резолвер на каждую выдачу cookie);
 * - `DELETE /api/v2/settings/auth` — сброс runtime к env/config/default.
 *
 * Приоритет: env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime
 * (`settings.json`/PG) > config.yaml `auth.sessionMaxAgeMinutes` > `1440`.
 * При env-значении runtime заблокирован → `409 ENV_LOCKED` с
 * `fields: ['sessionMaxAgeMinutes']` (формат — как у `/settings/audit`).
 *
 * «Применяется сразу» означает и выдачу cookie (текущий TTL в `Max-Age`), и
 * проверку возраста уже выданной сессии по `iat` против **текущего** TTL:
 * сокращение TTL истекает ранее выданные сессии сразу (B1), открытые WS/SSE
 * закрываются на следующем такте (`4401` / завершение стрима).
 *
 * Аудит: `scope:'auth'`, `action:'update'|'reset'`, `before`/`after` — минуты
 * TTL (не секрет). Значения — только числа, без лишних полей.
 *
 * Образец — `settings-limits.ts` (структура) и `settings-audit.ts` (`ENV_LOCKED`
 * с полями); правило приоритета — в `storage/runtime-settings.ts`
 * (`resolveSessionMaxAge` — единственный источник истины и для роутов, и для
 * cookie-сеттеров standalone/managed).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { generateId, nowISO } from '@itphx/synth-shared';
import { SESSION_MAX_AGE_MINUTES_RANGE } from '@itphx/synth-shared/config';
import type { SettingsRepository } from '../../storage/ports/settings-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  resolveSessionMaxAge,
  type LiveSessionMaxAge,
  type ResolvedSessionMaxAge,
} from '../../storage/runtime-settings.js';

type Middleware = ReturnType<typeof createMiddleware>;

export interface AuthSessionSettingsDeps {
  settingsStore: SettingsRepository;
  /** `auth.sessionMaxAgeMinutes` из config.yaml (без runtime/env). */
  config?: number;
  /** Живое состояние (тот же экземпляр, что у cookie-сеттеров аутентификации). */
  live?: LiveSessionMaxAge;
  securityAudit?: SecurityAuditRepository;
  resolveActor?: (c: { get(key: 'user'): unknown }) => string;
  env?: NodeJS.ProcessEnv;
}

export interface AuthSessionSettingsMessages {
  invalidValue?: (c: Context, detail: string) => string;
  envLocked?: (c: Context) => string;
}

export interface AuthSessionSettingsOptions {
  readGuard?: Middleware;
  writeGuard?: Middleware;
  messages?: AuthSessionSettingsMessages;
}

/** Поля секции, фиксируемые env (сейчас одно — формат как у `/settings/audit`). */
export type AuthSessionSettingsField = 'sessionMaxAgeMinutes';

export interface AuthSessionSettingsView {
  /** Эффективный TTL cookie-сессии, минут. */
  sessionMaxAgeMinutes: number;
  /** Сохранённое runtime-значение (`null` — не задано). */
  saved: number | null;
  /** База без runtime/env (env/config/default). */
  defaults: number;
  source: ResolvedSessionMaxAge['source'];
  envLocked: boolean;
  restartRequired: false;
}

const FIELD: AuthSessionSettingsField = 'sessionMaxAgeMinutes';

const DEFAULT_INVALID_VALUE = (detail: string) => `auth.sessionMaxAgeMinutes: ${detail}`;
const DEFAULT_ENV_LOCKED = () =>
  'auth.sessionMaxAgeMinutes: задано через переменную окружения — изменение из UI недоступно';

/** Целое в границах схемы (1 … 525600); `0`/отрицательное/дробное отклоняются. */
function isSessionMaxAgeMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= SESSION_MAX_AGE_MINUTES_RANGE.min &&
    value <= SESSION_MAX_AGE_MINUTES_RANGE.max
  );
}

export function createAuthSessionSettingsRoutes(
  auth: { requireAuth: Middleware },
  deps: AuthSessionSettingsDeps,
  opts: AuthSessionSettingsOptions = {},
): Hono {
  const app = new Hono();
  const env = deps.env ?? process.env;
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
  const invalidValue =
    opts.messages?.invalidValue ?? ((_c: Context, detail: string) => DEFAULT_INVALID_VALUE(detail));
  const envLockedMessage = opts.messages?.envLocked ?? ((_c: Context) => DEFAULT_ENV_LOCKED());

  const actorOf = (c: { get(key: 'user'): unknown }): string => {
    if (deps.resolveActor) return deps.resolveActor(c);
    const user = c.get('user') as { id?: unknown } | undefined;
    return typeof user?.id === 'string' && user.id ? user.id : 'local';
  };

  const audit = async (
    c: { get(key: 'user'): unknown },
    action: 'update' | 'reset',
    before: number,
    after: number | null,
  ): Promise<void> => {
    if (!deps.securityAudit) return;
    try {
      await deps.securityAudit.append({
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor: actorOf(c),
        scope: 'auth',
        action,
        source: 'runtime',
        before,
        after,
        version: 1,
      });
    } catch (err) {
      console.warn(
        `[settings] аудит времени жизни сессии не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const buildView = async (): Promise<AuthSessionSettingsView> => {
    const runtime = await deps.settingsStore.getAuth();
    const resolved = resolveSessionMaxAge(deps.config, runtime?.sessionMaxAgeMinutes, env);
    const defaults = resolveSessionMaxAge(deps.config, undefined, {});
    return {
      sessionMaxAgeMinutes: resolved.value,
      saved: runtime?.sessionMaxAgeMinutes ?? null,
      defaults: defaults.value,
      source: resolved.source,
      envLocked: resolved.envLocked,
      restartRequired: false,
    };
  };

  app.get('/auth', readGuard, async (c) => c.json(await buildView()));

  app.put('/auth', writeGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = (body as { sessionMaxAgeMinutes?: unknown }).sessionMaxAgeMinutes;
    if (!isSessionMaxAgeMinutes(raw)) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: invalidValue(
              c,
              `ожидается целое число ${SESSION_MAX_AGE_MINUTES_RANGE.min}…${SESSION_MAX_AGE_MINUTES_RANGE.max} (минуты)`,
            ),
          },
        },
        400,
      );
    }

    const runtime = await deps.settingsStore.getAuth();
    const before = resolveSessionMaxAge(deps.config, runtime?.sessionMaxAgeMinutes, env);
    if (before.envLocked && raw !== before.value) {
      return c.json(
        {
          error: {
            code: 'ENV_LOCKED',
            message: envLockedMessage(c),
            fields: [FIELD],
          },
        },
        409,
      );
    }

    await deps.settingsStore.setAuth({ sessionMaxAgeMinutes: raw });
    deps.live?.setRuntime(raw);

    const view = await buildView();
    await audit(c, 'update', before.value, view.sessionMaxAgeMinutes);
    return c.json(view);
  });

  app.delete('/auth', writeGuard, async (c) => {
    const runtime = await deps.settingsStore.getAuth();
    const before = resolveSessionMaxAge(deps.config, runtime?.sessionMaxAgeMinutes, env);

    await deps.settingsStore.clearAuth();
    deps.live?.setRuntime(undefined);

    const view = await buildView();
    await audit(c, 'reset', before.value, null);
    return c.json(view);
  });

  return app;
}
