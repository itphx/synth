/**
 * HTTP-контур per-user настроек UI (PROP-154, Ф2).
 *
 * Фабрика `createUserSettingsRoutes(auth, deps)` — Hono на `/api/v2/user-settings`:
 * - `GET /` — свой документ (userId из `resolveUserId`; core — `local`, backend —
 *   id из AuthKit). Нет записи — пустой документ с дефолтами (не создаётся).
 * - `PUT /` — мерж патча `{pinnedSessions?, favoriteProjects?, treeSortMode?}`
 *   поверх существующего (нормализация: невалидное молча отбрасывается) +
 *   событие `user_settings.updated` в личный канал пользователя.
 * - `POST /sessions/:id/pin` тело `{pinned: boolean}` — toggle закрепления.
 * - `POST /projects/:id/favorite` тело `{favorite: boolean}` — toggle «Избранного».
 *
 * Права: только сам пользователь — запись адресуется `resolveUserId` запроса
 * (другого userId в URL нет; `ADMIN`/`LEAD` сквозного обзора не получают —
 * per-user это личное, инвариант 21). Не резолвится пользователь → 403
 * `FORBIDDEN`. Невалидное тело (не объект / `pinned`|`favorite` не boolean) →
 * 400 `VALIDATION_ERROR`.
 *
 * Событие: `deps.eventBus.publish(userId, 'user_settings.updated', …)` — канал
 * личный (произвольная строка канала у `EventBus.publish`, ADR-118); в core
 * standalone `eventBus` из deps, в backend — тот же `deps.eventBus`.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { EventBus } from '../../index.js';
import { LOCAL_USER_ID } from '../local-owner.js';
import { UserSettingsService } from '../../sessions/user-settings-service.js';
import type { UserSettingsDoc, UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';

/** Middleware — совпадает с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

export interface UserSettingsRoutesAuth {
  requireAuth: Middleware;
}

/** Шина для события в личный канал пользователя (канал = userId). */
export interface UserSettingsEventBusLike {
  publish(channel: string, event: string, payload: unknown): void;
}

export interface UserSettingsRoutesDeps {
  userSettings: UserSettingsRepository;
  /** Резолвер id текущего пользователя (core — `() => LOCAL_USER_ID`, backend — из AuthKit). */
  resolveUserId?: (c: Context) => string | Promise<string>;
  /** `EventBus` — публикация `user_settings.updated` в канал userId (не задан — без события). */
  eventBus?: UserSettingsEventBusLike;
}

export interface UserSettingsRouteMessages {
  forbidden: (c: Context) => string;
  validationError: (c: Context) => string;
}

export interface UserSettingsRoutesOptions {
  messages?: Partial<UserSettingsRouteMessages>;
}

const DEFAULT_MESSAGES: UserSettingsRouteMessages = {
  forbidden: () => 'Доступ запрещён',
  validationError: () => 'Невалидное тело запроса user-settings',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createUserSettingsRoutes(
  auth: UserSettingsRoutesAuth,
  deps: UserSettingsRoutesDeps,
  opts: UserSettingsRoutesOptions = {},
): Hono {
  const app = new Hono();
  const messages: UserSettingsRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  const resolveUserId = deps.resolveUserId ?? (() => LOCAL_USER_ID);
  const service = new UserSettingsService({
    userSettings: deps.userSettings,
    publishUserEvent: deps.eventBus
      ? (userId, event, payload) => {
          deps.eventBus!.publish(userId, event, payload);
        }
      : undefined,
  });

  const forbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  const validationError = (c: Context) =>
    c.json({ error: { code: 'VALIDATION_ERROR', message: messages.validationError(c) } }, 400);

  // GET /api/v2/user-settings — свой документ (нет записи — дефолты, без сохранения).
  app.get('/', auth.requireAuth, async (c) => {
    const userId = await resolveUserId(c);
    if (!userId) return forbidden(c);
    const settings = await service.getUserSettings(userId);
    return c.json({ settings }, 200);
  });

  // PUT /api/v2/user-settings — мерж патча + событие.
  app.put('/', auth.requireAuth, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return validationError(c);
    }
    if (!isPlainObject(body)) return validationError(c);
    const userId = await resolveUserId(c);
    if (!userId) return forbidden(c);
    const patch: Partial<UserSettingsDoc> = body as Partial<UserSettingsDoc>;
    const settings = await service.putUserSettings(userId, patch);
    return c.json({ settings }, 200);
  });

  return app;
}