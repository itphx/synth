/**
 * HTTP-контур per-user настроек UI (PROP-154, Ф2).
 *
 * Фабрика `createUserSettingsRoutes(auth, deps)` — Hono на `/api/v2/user-settings`:
 * - `GET /` — свой документ (userId из `resolveUserId`; core — `local`, backend —
 *   id из AuthKit). Нет записи — пустой документ с дефолтами (не создаётся).
 * - `PUT /` — замена списков `{pinned_sessions?, favorite_projects?,
 *   addon_rail_pins?, tree_sort_mode?}` (отсутствующий список → `[]`; валидные
 *   значения нормализуются) + событие `user_settings.updated` в личный канал
 *   пользователя.
 * - `POST /sessions/:id/pin` тело `{pinned: boolean}` — toggle закрепления
 *   (`createSessionRoutes`).
 * - `POST /projects/:id/favorite` тело `{favorite: boolean}` — toggle «Избранного»
 *   (`createProjectRoutes`).
 *
 * **Контракт (snake_case на границе).** API v2 отдаёт поля в snake_case, как весь
 * остальной API; внутри порта/сервиса документ остаётся camelCase (`UserSettingsDoc`).
 * Маппинг — `docToWire` (наружу) и `wireToDoc` (тело запроса), рядом с фабрикой:
 *
 * - ответ `GET`/`PUT` (а также `pin`/`favorite`):
 *   `{ settings: { pinned_sessions: string[], favorite_projects: string[],
 *                  addon_rail_pins: Array<{pack, panel, side}>,
 *                  tree_sort_mode: 'added'|'alpha'|'updated' } }`;
 * - тело `PUT` — те же snake_case поля;
 * - событие `user_settings.updated` в личный канал: `{ user_id, settings: {…}}`.
 *
 * `addon_rail_pins` (ADR-166 §3) — закрепления UI-панелей аддонов на рейках:
 * `{pack, panel, side: 'left'|'right'|'none'}`. Валидация строгая: `pack` —
 * `packNameSchema`, `panel` — `PACK_UI_PANEL_ID_REGEX`, `side` — enum; иначе
 * 400 `VALIDATION_ERROR`. Дубликаты по `pack+panel` — первая запись побеждает,
 * порядок сохраняется, потолок `USER_SETTINGS_LIST_MAX`. Отсутствие поля в
 * теле `PUT` — замена на `[]` (как у списков).
 *
 * Раньше наружу уходил camelCase, а UI (`lib/api/user-settings.ts`,
 * `stores/userSettingsStore.ts`) читал/слал snake_case: «Избранное» не
 * сохранялось вообще, а каждый `PUT` затирал списки в `[]` (поля «не найдены»).
 *
 * Права: только сам пользователь — запись адресуется `resolveUserId` запроса
 * (другого userId в URL нет; `ADMIN`/`LEAD` сквозного обзора не получают —
 * per-user это личное, инвариант 21). Не резолвится пользователь → 403
 * `FORBIDDEN`. Невалидное тело (не объект / список не массив строк /
 * `tree_sort_mode` не из enum / `pinned`|`favorite` не boolean) → 400
 * `VALIDATION_ERROR` — молчаливого отбрасывания полей нет (иначе опечатка в
 * имени поля выглядела бы как «затереть в пустое»).
 *
 * Событие: `deps.eventBus.publish(userId, 'user_settings.updated', …)` — канал
 * личный (произвольная строка канала у `EventBus.publish`, ADR-118); в core
 * standalone `eventBus` из deps, в backend — тот же `deps.eventBus`.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { PACK_UI_PANEL_ID_REGEX, packNameSchema } from '@itphx/synth-shared';
import { LOCAL_USER_ID } from '../local-owner.js';
import { UserSettingsService, normalizeAddonRailPins } from '../../sessions/user-settings-service.js';
import type { UserSettingsView } from '../../sessions/user-settings-service.js';
import type {
  AddonRailPin,
  AddonRailPinSide,
  UserSettingsDoc,
  UserSettingsRepository,
} from '../../storage/ports/user-settings-repository.js';
import {
  USER_SETTINGS_DEFAULT_TREE_SORT_MODE,
  USER_SETTINGS_LIST_MAX,
} from '../../storage/ports/user-settings-repository.js';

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

/** Режим сортировки дерева (значение enum, без `undefined`). */
export type UserSettingsTreeSortMode = NonNullable<UserSettingsDoc['treeSortMode']>;

/** Дефолт режима (одно место — константа порта, без литерала в двух видах). */
const DEFAULT_TREE_SORT_MODE: UserSettingsTreeSortMode = USER_SETTINGS_DEFAULT_TREE_SORT_MODE ?? 'updated';

/** Wire-форма закрепления панели аддона на рейке (snake_case, ADR-166 §3). */
export interface UserSettingsWireRailPin {
  pack: string;
  panel: string;
  side: AddonRailPinSide;
}

/**
 * Wire-форма per-user настроек (контракт API v2, snake_case).
 *
 * Все поля **всегда присутствуют**: отсутствующие в документе значения
 * отдаются с дефолтами (пустые списки / режим `updated`) — UI не различает
 * «нет поля» и «пусто».
 */
export interface UserSettingsWireDoc {
  pinned_sessions: string[];
  favorite_projects: string[];
  addon_rail_pins: UserSettingsWireRailPin[];
  tree_sort_mode: UserSettingsTreeSortMode;
}

/** Результат разбора тела `PUT`: патч (camelCase) либо текст ошибки валидации. */
export type UserSettingsWireParse =
  | { ok: true; patch: Partial<UserSettingsDoc> }
  | { ok: false; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Внутренний документ (camelCase) → wire-форма API v2 (snake_case).
 *
 * Нормализация та же, что у сервиса: дедупликация с сохранением порядка,
 * потолок 500 на список (защита от раздувания ответа).
 */
export function docToWire(doc: UserSettingsDoc | UserSettingsView): UserSettingsWireDoc {
  return {
    pinned_sessions: normalizeWireList(doc.pinnedSessions),
    favorite_projects: normalizeWireList(doc.favoriteProjects),
    addon_rail_pins: normalizeWireRailPins(doc.addonRailPins),
    tree_sort_mode: doc.treeSortMode ?? DEFAULT_TREE_SORT_MODE,
  };
}

/** Закрепления панелей аддонов для отдачи: нормализация сервиса, дефолт `[]`. */
function normalizeWireRailPins(value: unknown): UserSettingsWireRailPin[] {
  return (normalizeAddonRailPins(value) ?? []).map((pin) => ({
    pack: pin.pack,
    panel: pin.panel,
    side: pin.side,
  }));
}

/** Разбор `addon_rail_pins` из тела `PUT`: строгая валидация (400 вместо отбрасывания). */
function parseWireRailPins(
  value: unknown,
): { ok: true; value: AddonRailPin[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) {
    return {
      ok: false,
      message: 'Поле "addon_rail_pins" должно быть массивом объектов {pack, panel, side}',
    };
  }
  const pins: AddonRailPin[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) {
      return {
        ok: false,
        message: 'Элемент "addon_rail_pins" должен быть объектом {pack, panel, side}',
      };
    }
    const { pack, panel, side } = item;
    if (typeof pack !== 'string' || !packNameSchema.safeParse(pack).success) {
      return { ok: false, message: 'Поле "addon_rail_pins[].pack" должно быть именем пака' };
    }
    if (typeof panel !== 'string' || !PACK_UI_PANEL_ID_REGEX.test(panel)) {
      return {
        ok: false,
        message: 'Поле "addon_rail_pins[].panel" должно быть id панели (kebab-case)',
      };
    }
    if (side !== 'left' && side !== 'right' && side !== 'none') {
      return { ok: false, message: 'Поле "addon_rail_pins[].side" допускает: left, right, none' };
    }
    pins.push({ pack, panel, side });
  }
  return { ok: true, value: normalizeAddonRailPins(pins) ?? [] };
}

/** Список для отдачи: только строки, без дубликатов, потолок 500. */
function normalizeWireList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    if (seen.has(item)) continue;
    seen.add(item);
    if (out.length >= USER_SETTINGS_LIST_MAX) break;
    out.push(item);
  }
  return out;
}

/**
 * Wire-тело `PUT` (snake_case) → патч документа (camelCase) либо ошибка.
 *
 * Валидация **строгая** (400 вместо молчаливого отбрасывания — иначе опечатка
 * в имени поля затирала бы список в пустое):
 * - `pinned_sessions`/`favorite_projects`: если поле присутствует — обязано
 *   быть массивом строк (иначе ошибка); дубликаты/потолок — нормализация;
 * - `tree_sort_mode`: если присутствует — только `added`/`alpha`/`updated`;
 * - отсутствующее поле списка = «заменить на пустой» (семантика замены);
 * - неизвестные поля игнорируются (passthrough-совместимость).
 */
export function wireToDoc(body: unknown): UserSettingsWireParse {
  if (!isPlainObject(body)) {
    return { ok: false, message: 'Тело запроса должно быть объектом' };
  }
  const patch: Partial<UserSettingsDoc> = {};

  for (const [wireKey, docKey, label] of [
    ['pinned_sessions', 'pinnedSessions', 'pinned_sessions'],
    ['favorite_projects', 'favoriteProjects', 'favorite_projects'],
  ] as const) {
    const value = body[wireKey];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      return { ok: false, message: `Поле "${label}" должно быть массивом строк` };
    }
    patch[docKey] = normalizeWireList(value);
  }

  const mode = body.tree_sort_mode;
  if (mode !== undefined) {
    if (mode !== 'added' && mode !== 'alpha' && mode !== 'updated') {
      return { ok: false, message: 'Поле "tree_sort_mode" допускает: added, alpha, updated' };
    }
    patch.treeSortMode = mode;
  }

  // ADR-166 §3: закрепления панелей аддонов. Отсутствие поля в теле — замена на
  // `[]` (как у списков); присутствующее — строгая валидация.
  if (body.addon_rail_pins === undefined) {
    patch.addonRailPins = [];
  } else {
    const pins = parseWireRailPins(body.addon_rail_pins);
    if (!pins.ok) return { ok: false, message: pins.message };
    patch.addonRailPins = pins.value;
  }

  return { ok: true, patch };
}

/**
 * Payload события `user_settings.updated`: `{ user_id, settings: {…snake_case…} }`.
 *
 * Форма — та же, что у HTTP-ответа (UI читает snake_case и обновляет списки
 * «Избранного»/режим сортировки во всех клиентах пользователя).
 */
export function userSettingsUpdatedPayload(
  userId: string,
  settings: UserSettingsDoc | UserSettingsView,
): { user_id: string; settings: UserSettingsWireDoc } {
  return { user_id: userId, settings: docToWire(settings) };
}

/**
 * Обёртка «сервис → шина»: сервис публикует внутреннюю (camelCase) вьюху, в
 * личный канал уходит wire-форма. Не задана шина — события нет (тесты/контур
 * без транспорта).
 */
export function userSettingsEventPublisher(
  bus: UserSettingsEventBusLike | undefined,
): ((userId: string, event: string, payload: unknown) => void) | undefined {
  if (!bus) return undefined;
  return (userId, event, payload) => {
    const view = (isPlainObject(payload) && isPlainObject(payload.settings) ? payload.settings : {}) as UserSettingsDoc;
    bus.publish(userId, event, userSettingsUpdatedPayload(userId, view));
  };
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
    publishUserEvent: userSettingsEventPublisher(deps.eventBus),
  });

  const forbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  const validationError = (c: Context, message?: string) =>
    c.json({ error: { code: 'VALIDATION_ERROR', message: message ?? messages.validationError(c) } }, 400);

  // GET /api/v2/user-settings — свой документ (нет записи — дефолты, без сохранения).
  app.get('/', auth.requireAuth, async (c) => {
    const userId = await resolveUserId(c);
    if (!userId) return forbidden(c);
    const settings = await service.getUserSettings(userId);
    return c.json({ settings: docToWire(settings) }, 200);
  });

  // PUT /api/v2/user-settings — замена списков (snake_case на границе) + событие.
  app.put('/', auth.requireAuth, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return validationError(c);
    }
    const parsed = wireToDoc(body);
    if (!parsed.ok) return validationError(c, parsed.message);
    const userId = await resolveUserId(c);
    if (!userId) return forbidden(c);
    const settings = await service.putUserSettings(userId, parsed.patch);
    return c.json({ settings: docToWire(settings) }, 200);
  });

  return app;
}
