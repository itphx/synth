/**
 * Backend-обёртка над core-фабрикой per-user настроек UI (PROP-154, Ф2).
 *
 * Тонкий слой: RBAC не разграничивает (запись — только сам пользователь,
 * `resolveUserId` из AuthKit; `ADMIN`/`LEAD` читают/пишут своё же — per-user
 * это личное, сквозного обзора в руте нет), локализация — через `t()`.
 * Вся логика — в `createUserSettingsRoutes` из `@itphx/synth-core`.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type { EventBus, StorageContext } from '@itphx/synth-core';
import { createUserSettingsRoutes } from '@itphx/synth-core';
import { t } from '../lib/i18n.js';

/** Зависимости обёртки — backend-депс-объект (storageContext + eventBus). */
export interface UserSettingsBackendDeps {
  storageContext: StorageContext;
  eventBus: EventBus;
}

/**
 * ADR-095 (шаг 4b): backend-контур `/api/v2/user-settings` — core-фабрика с
 * резолвером пользователя из AuthKit и i18n-сообщениями. Событие
 * `user_settings.updated` публикуется в личный канал пользователя (`eventBus`).
 */
export function createUserSettingsBackendRoutes(kit: AuthKit, deps: UserSettingsBackendDeps): Hono {
  return createUserSettingsRoutes(
    { requireAuth: kit.requireAuth },
    {
      userSettings: deps.storageContext.userSettings,
      resolveUserId: async (c: Context) => (await kit.getCurrentUser(c))?.id ?? '',
      eventBus: deps.eventBus,
    },
    {
      messages: {
        forbidden: (c: Context) => t('auth.forbidden', undefined, c),
        validationError: (c: Context) => t('errors.validation.invalidUserSettingsBody', undefined, c),
      },
    },
  );
}