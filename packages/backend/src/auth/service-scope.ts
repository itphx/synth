import { createMiddleware } from 'hono/factory';
import { requireScope } from '@itphx/synth-core';
import type { ScopeGuardFactory } from '@itphx/synth-core';
import { t } from '../lib/i18n.js';

/**
 * ADR-052 (этап I): backend-обёртка scope-гейта service-key.
 *
 * Enforcement (`hasServiceScope`) остаётся в core — здесь только локализация
 * отказа `SCOPE_REQUIRED` через backend-i18n. Для интерактивных кред (нет
 * `serviceKey` в контексте) гейт пропускает запрос, поэтому managed-поведение
 * без service-key не меняется.
 *
 * Обёртки проектной проекции (`allowedProjects`) здесь нет: правило одно —
 * core `checkServiceProjectProjection`, а локализованный текст 403 кладётся в
 * контекст запроса middleware'ом приложения (`app.ts`, инвариант 16 — граница).
 */

/** Scope-гейт: делегирует проверку core-`requireScope`, переводит 403 на i18n. */
export const scopeGuard: ScopeGuardFactory = (...required: string[]) => {
  const guard = requireScope(...required);
  return createMiddleware(async (c, next) => {
    const denied = await guard(c, async () => {});
    if (denied) {
      return c.json(
        {
          error: {
            code: 'SCOPE_REQUIRED',
            message: t('errors.forbidden.scopeRequired', undefined, c),
          },
        },
        403,
      );
    }
    await next();
  });
};
