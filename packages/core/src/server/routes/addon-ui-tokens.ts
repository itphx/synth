/**
 * PROP-165 §3 / ADR-166: in-memory хранилище панельных токенов
 * (`synth_uipt_…`) для sandboxed-iframe панели аддона.
 *
 * Панель аддона встраивается в Synth в `sandbox` без `allow-same-origin` —
 * origin документа становится opaque (`Origin: null`), cookie Synth в запросы
 * панели не уходят. Чтобы панель могла обращаться к прокси
 * (`/api/v2/addons/:name/ui/*`), окно Synth получает короткоживущий
 * capability-токен (`POST /api/v2/addons/:name/ui-session`) и передаёт его в
 * iframe мостом `synth:context.token`; запросы к прокси идут с
 * `Authorization: Bearer synth_uipt_…`, а подзапросы/навигации sandboxed-iframe
 * (`GET`/`HEAD`) — с панельной cookie `synth_addon_ui` (тот же токен).
 *
 * Хранилище — только в памяти процесса (`Map`) в замыкании фабрики роутов:
 * - токен — 32 случайных байта `base64url` с префиксом `synth_uipt_`;
 * - TTL — 3600 с (`ADDON_UI_TOKEN_TTL_SECONDS`);
 * - запись привязана к паку (`packName`) и пользователю (`userId`,
 *   `username?`, `roles?`) — прокси восстанавливает из неё контекст
 *   пользователя (`X-Synth-User`/`X-Synth-Roles`);
 * - истёкшие записи чистятся при создании и проверке;
 * - размер ограничен (`ADDON_UI_TOKEN_MAX_ENTRIES`, по умолчанию 5000): при
 *   переполнении вытесняются самые старые записи (порядок вставки `Map`).
 */
import { randomBytes } from 'node:crypto';

/** Префикс панельного токена (`Authorization: Bearer synth_uipt_…`). */
export const ADDON_UI_TOKEN_PREFIX = 'synth_uipt_';
/** Имя панельной cookie (тот же capability-токен для GET/HEAD прокси). */
export const ADDON_UI_COOKIE_NAME = 'synth_addon_ui';
/** TTL панельного токена в секундах (1 час). */
export const ADDON_UI_TOKEN_TTL_SECONDS = 3600;
/** Предел числа панельных токенов в памяти (вытеснение самых старых). */
export const ADDON_UI_TOKEN_MAX_ENTRIES = 5000;
/** Длина случайной части токена в байтах. */
const ADDON_UI_TOKEN_BYTES = 32;
/** Префикс заголовка `Authorization`. */
const BEARER_RE = /^Bearer\s+(\S+)$/i;

/** Запись панельного токена: пак, пользователь и срок действия. */
export interface AddonUiTokenRecord {
  packName: string;
  userId: string;
  username?: string;
  roles?: string[];
  /** Момент истечения (ISO-8601). */
  expiresAt: string;
}

export interface AddonUiTokenStoreOptions {
  /** TTL в секундах (по умолчанию `ADDON_UI_TOKEN_TTL_SECONDS`). */
  ttlSeconds?: number;
  /** Предел числа записей (по умолчанию `ADDON_UI_TOKEN_MAX_ENTRIES`). */
  maxEntries?: number;
  /** Часы (мс, тесты); по умолчанию `Date.now`. */
  now?: () => number;
}

export interface AddonUiTokenStore {
  issue(input: Omit<AddonUiTokenRecord, 'expiresAt'>): { token: string; expiresAt: string };
  resolve(token: string, packName: string): AddonUiTokenRecord | null;
  size(): number;
}

/** Значение настройки: положительное конечное число, иначе дефолт. */
function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** TTL панельного токена из опций фабрики (положительное конечное число, иначе дефолт). */
export function resolveAddonUiTokenTtlSeconds(value: number | undefined): number {
  return positiveNumber(value, ADDON_UI_TOKEN_TTL_SECONDS);
}

/**
 * Создать in-memory хранилище панельных токенов (одно на фабрику роутов).
 * `issue` выдаёт новый токен, `resolve` проверяет токен для конкретного пака
 * (совпадение `packName` и неистёкший срок), `size` — число записей.
 */
export function createAddonUiTokenStore(opts: AddonUiTokenStoreOptions = {}): AddonUiTokenStore {
  const ttlSeconds = resolveAddonUiTokenTtlSeconds(opts.ttlSeconds);
  const maxEntries = Math.max(
    1,
    Math.floor(positiveNumber(opts.maxEntries, ADDON_UI_TOKEN_MAX_ENTRIES)),
  );
  const now = opts.now ?? Date.now;
  const entries = new Map<string, AddonUiTokenRecord>();

  /** Удалить истёкшие записи (`expiresAt <= at`). */
  const pruneExpired = (at: number): void => {
    for (const [token, record] of entries) {
      if (Date.parse(record.expiresAt) <= at) entries.delete(token);
    }
  };

  return {
    issue(input) {
      const at = now();
      pruneExpired(at);
      // Вытеснение самых старых (порядок вставки Map) до появления места.
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (typeof oldest !== 'string') break;
        entries.delete(oldest);
      }
      const token = `${ADDON_UI_TOKEN_PREFIX}${randomBytes(ADDON_UI_TOKEN_BYTES).toString('base64url')}`;
      const expiresAt = new Date(at + ttlSeconds * 1000).toISOString();
      const record: AddonUiTokenRecord = {
        packName: input.packName,
        userId: input.userId,
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.roles !== undefined ? { roles: input.roles } : {}),
        expiresAt,
      };
      entries.set(token, record);
      return { token, expiresAt };
    },

    resolve(token, packName) {
      if (typeof token !== 'string' || !token.startsWith(ADDON_UI_TOKEN_PREFIX)) return null;
      pruneExpired(now());
      const record = entries.get(token);
      if (!record) return null;
      if (record.packName !== packName) return null;
      return record;
    },

    size: () => entries.size,
  };
}

/** Путь действия панельной cookie — прокси конкретного пака (без хвостового `/`). */
export function buildAddonUiCookiePath(packName: string): string {
  return `/api/v2/addons/${encodeURIComponent(packName)}/ui`;
}

/**
 * `Set-Cookie` панельного токена: `HttpOnly; SameSite=None; Secure;
 * Partitioned`, `Path` — строго прокси этого пака, `Max-Age` = TTL токена (тот
 * же, что у записи store).
 *
 * `Partitioned` (CHIPS): кука привязана к top-level site Synth; сторонний сайт
 * своей партиции не имеет — его кросс-сайтовый запрос (`SameSite=None`) эту
 * cookie не получит. Закрывает кросс-сайтовый CSRF через панельную cookie.
 */
export function serializeAddonUiCookie(
  packName: string,
  token: string,
  ttlSeconds: number,
): string {
  const path = buildAddonUiCookiePath(packName);
  const maxAge = Math.max(0, Math.floor(ttlSeconds));
  return `${ADDON_UI_COOKIE_NAME}=${token}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=None; Secure; Partitioned`;
}

/**
 * Значение панельной cookie из заголовка `Cookie` (первое совпадение имени с
 * префиксом `synth_uipt_`), иначе `null`.
 */
export function parseAddonUiCookie(cookieHeader: string | undefined): string | null {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== ADDON_UI_COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    if (value.startsWith(ADDON_UI_TOKEN_PREFIX)) return value;
  }
  return null;
}

/** Пользователь контекста из записи панельного токена (`X-Synth-User`/`Roles`). */
export function addonUiTokenUser(record: AddonUiTokenRecord): {
  id: string;
  username?: string;
  roles: string[];
} {
  return {
    id: record.userId,
    ...(record.username !== undefined ? { username: record.username } : {}),
    roles: record.roles ?? [],
  };
}

/** Заголовок `Authorization` несёт панельный токен (`Bearer synth_uipt_…`)? */
export function hasAddonUiPanelToken(authorization: string | undefined): boolean {
  if (typeof authorization !== 'string') return false;
  const match = BEARER_RE.exec(authorization.trim());
  return match !== null && match[1]!.startsWith(ADDON_UI_TOKEN_PREFIX);
}
