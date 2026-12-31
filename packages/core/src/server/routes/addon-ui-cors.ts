/**
 * PROP-165 §3 / ADR-166: граница прокси UI-панелей аддонов — распознавание
 * путей прокси, отложенная аутентификация и CORS для sandboxed-iframe.
 *
 * Панель аддона встраивается в `sandbox` без `allow-same-origin`: origin
 * документа opaque, запросы к прокси идут как cross-origin с `Origin: null`
 * и без cookie Synth (аутентификация — панельным токеном `synth_uipt_…`:
 * `Authorization: Bearer` или cookie `synth_addon_ui` для `GET`/`HEAD`).
 *
 * CORS (только для `Origin: null`, на путях прокси):
 * - preflight `OPTIONS` — до guard (без аутентификации) → 204 с фиксированным
 *   набором заголовков; `Access-Control-Allow-Credentials` НЕ ставится
 *   (запросы с панельным токеном, а не с cookie);
 * - обычные ответы при `Origin: null` — `Access-Control-Allow-Origin: null`,
 *   `Vary: Origin`, `Access-Control-Expose-Headers`;
 * - при отсутствии `Origin`/другом `Origin` CORS-заголовков нет.
 */
import { cors } from 'hono/cors';
import type { MiddlewareHandler } from 'hono';
import type { Context } from 'hono';
import { ADDON_UI_COOKIE_NAME, hasAddonUiPanelToken } from './addon-ui-tokens.js';

/** Тип middleware, совпадающий с core/backend AuthKit. */
type Middleware = MiddlewareHandler;
/** Опции встроенного CORS-middleware Hono. */
type HonoCorsOptions = NonNullable<Parameters<typeof cors>[0]>;

/** Разрешённые методы прокси (preflight). */
export const ADDON_UI_CORS_ALLOW_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE';
/** Разрешённые заголовки запроса (preflight). */
export const ADDON_UI_CORS_ALLOW_HEADERS =
  'authorization, content-type, accept, accept-language, cache-control, last-event-id, ' +
  'x-requested-with, range, if-none-match, if-modified-since, if-range';
/** Заголовки ответа, читаемые панелью в sandboxed-iframe. */
export const ADDON_UI_CORS_EXPOSE_HEADERS =
  'content-type, content-length, cache-control, etag, last-event-id, location';
/** Время кэширования preflight (секунды). */
export const ADDON_UI_CORS_MAX_AGE = '600';

/** Путь прокси UI-панели аддона (`/…/addons/:name/ui` или `…/ui/*`). */
const ADDON_UI_PROXY_PATH_RE = /\/addons\/[^/]+\/ui(?:\/.*)?$/;

/** Путь прокси UI-панели аддона (`/…/addons/:name/ui` или `…/ui/*`)? */
export function isAddonUiProxyPath(path: string): boolean {
  return ADDON_UI_PROXY_PATH_RE.test(path);
}

/** Запрос пришёл из opaque-origin sandboxed-iframe (`Origin: null`)? */
export function isAddonUiNullOrigin(c: Context): boolean {
  return (c.req.header('origin') ?? '') === 'null';
}

/**
 * Запрос, аутентификацию которого выполняет фабрика аддонов (`proxyGuard`), а
 * не общий fail-closed гейт приложения: прокси UI-панели + панельный токен
 * (`Authorization: Bearer synth_uipt_…`) либо `Origin: null` (CORS-preflight
 * и 401 с CORS-заголовками), либо панельная cookie `synth_addon_ui` на
 * `GET`/`HEAD` без `Origin` или с `Origin: null` (подзапросы и навигации
 * sandboxed-iframe). Всё остальное — обычный гейт.
 */
export function isAddonUiDeferredAuthRequest(
  method: string,
  path: string,
  authorization: string | undefined,
  origin: string | undefined,
  cookie?: string,
): boolean {
  // Отложенная аутентификация — только на путях прокси UI-панелей аддонов:
  // глобальный fail-closed гейт приложения (`/api/v2/*`) не ослабляется для
  // остальных маршрутов (в т.ч. `OPTIONS` — preflight бывает только от
  // sandboxed-iframe, `Origin: null`, и только к прокси).
  if (!isAddonUiProxyPath(path)) return false;
  const upper = method.toUpperCase();
  if (upper === 'OPTIONS') return origin === 'null';
  if (origin === 'null' || hasAddonUiPanelToken(authorization)) return true;
  // Панельная cookie аутентифицирует только без `Origin` или с `Origin: null`:
  // явный чужой `Origin` — кросс-сайтовый запрос (CSRF), гейт не откладывается
  // → обычный `requireAuth` → 401.
  const cookieOriginOk = origin === undefined || origin === '' || origin === 'null';
  return (upper === 'GET' || upper === 'HEAD') && cookieOriginOk && hasAddonUiCookie(cookie);
}

/** В заголовке `Cookie` есть панельная cookie `synth_addon_ui`? */
function hasAddonUiCookie(cookie: string | undefined): boolean {
  if (typeof cookie !== 'string' || cookie.length === 0) return false;
  return cookie.split(';').some((part) => {
    const eq = part.indexOf('=');
    return eq >= 0 && part.slice(0, eq).trim() === ADDON_UI_COOKIE_NAME;
  });
}

/** Добавить `Origin` в `Vary`, не дублируя токен. */
function withVaryOrigin(existing: string | null): string {
  const parts = (existing ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (!parts.some((part) => part.toLowerCase() === 'origin')) parts.push('Origin');
  return parts.join(', ');
}

/**
 * CORS-контур прокси UI-панелей аддонов (только `Origin: null`). Вешается на
 * пути `/:name/ui` и `/:name/ui/*` ДО guard'а: preflight отвечает 204 без
 * аутентификации, обычные ответы получают CORS-заголовки без credentials.
 */
export function createAddonUiCorsMiddleware(): Middleware {
  return async (c, next) => {
    if (!isAddonUiNullOrigin(c)) {
      await next();
      return;
    }
    if (c.req.method.toUpperCase() === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': 'null',
          'Access-Control-Allow-Methods': ADDON_UI_CORS_ALLOW_METHODS,
          'Access-Control-Allow-Headers': ADDON_UI_CORS_ALLOW_HEADERS,
          'Access-Control-Max-Age': ADDON_UI_CORS_MAX_AGE,
          Vary: 'Origin',
        },
      });
    }
    await next();
    c.header('Access-Control-Allow-Origin', 'null');
    c.header('Vary', withVaryOrigin(c.res.headers.get('vary')));
    c.header('Access-Control-Expose-Headers', ADDON_UI_CORS_EXPOSE_HEADERS);
  };
}

/**
 * Глобальный CORS приложения, исключающий пути прокси UI-панелей аддонов: на
 * них действует собственный CORS-контур фабрики (только `Origin: null`, без
 * credentials). Иначе общий CORS отвечал бы на preflight раньше фабрики — с
 * `Access-Control-Allow-Credentials: true` и чужим набором заголовков.
 */
export function createAddonUiAwareCors(options: HonoCorsOptions): Middleware {
  const globalCors = cors(options);
  return async (c, next) => {
    if (isAddonUiProxyPath(c.req.path)) {
      await next();
      return;
    }
    return (globalCors as Middleware)(c, next);
  };
}
