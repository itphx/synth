/**
 * PROP-165 §3: прокси UI-панелей аддонов через origin Synth —
 * `/api/v2/addons/:name/ui` и `/api/v2/addons/:name/ui/*`.
 *
 * ADR-166 §5: `GET /api/v2/addons/ui-catalog` — узкий read-контур перечня UI-панелей
 * активных паков для любого аутентифицированного (в managed реестр паков — только
 * ADMIN, а рейка панелей нужна всем): `{name, version, configured, panels[]}` без
 * значения `uiBaseUrl`, манифеста и секретов; service-key с `allowedProjects` —
 * fail-closed (`403 PROJECT_FORBIDDEN`, instance-операция). То же правило
 * проекции — у прокси (instance-операция: читает instance-секрет пака).
 *
 * `POST /api/v2/addons/:name/ui-session` — выдача capability-токена панели
 * (`synth_uipt_…`, TTL 3600 с) для sandboxed-iframe (`Origin: null`, без
 * cookie): окно Synth получает токен по cookie-сессии и передаёт его в iframe
 * мостом `synth:context.token`; сам роут панельный токен НЕ принимает.
 *
 * Зачем прокси: UI аддона (synth-media/synth-slides) живёт на своём стенде
 * (`uiBaseUrl` записи пака), но встраивается в рабочую область Synth iframe'ом
 * (мост postMessage; sandboxed-вариант — opaque origin). Прокси форвардит
 * запрос на зарегистрированный `uiBaseUrl` (SSRF-allowlist: только запись пака),
 * вырезает из ответа то, что мешает встраиванию (`X-Frame-Options`,
 * `frame-ancestors` в CSP, `Set-Cookie`), и строго переписывает `Location` на
 * прокси-префикс.
 *
 * Правила (fail-closed):
 * - пакет установлен и `status === 'active'`, у манифеста валидный непустой
 *   `provides.ui.panels`, `uiBaseUrl` задан и валиден (http/https) — иначе 404
 *   `ADDON_UI_NOT_FOUND`;
 * - остаток пути после `/ui/`: запрет `..` (включая percent-encoded `%2e%2e`;
 *   декодирование — до неподвижной точки с жёстким пределом 8 итераций и
 *   длиной 4096, не сошлось → небезопасно), `\`, NUL, абсолютных URL/`//`;
 *   нормализованный URL обязан остаться на origin `uiBaseUrl` и под префиксом
 *   `basePath` — иначе 400 `ADDON_UI_BAD_PATH`;
 * - `Location` ответа переписывается на прокси-префикс **только** если это
 *   однозначно (абсолютный URL на origin `uiBaseUrl` под `basePath` либо
 *   path-absolute под `basePath`); иначе — 502 `ADDON_UI_UNAVAILABLE`
 *   (редирект наружу не отдаётся);
 * - методы — GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS, иначе 405;
 * - аутентификация прокси — cookie-сессия (`requireAuth` фабрики) **или**
 *   панельный токен `Authorization: Bearer synth_uipt_…` (хранилище в памяти
 *   фабрики, `addon-ui-tokens.ts`): токен обязан совпадать по `packName` из
 *   пути и быть неистёкшим, контекст пользователя (`X-Synth-User/Roles`)
 *   восстанавливается из записи; невалидный панельный токен → 401; для
 *   `GET`/`HEAD` тот же токен принимается панельной cookie `synth_addon_ui`
 *   (`Path` — прокси пака, `HttpOnly; SameSite=None; Secure`), которую ставит
 *   `ui-session`; мутации cookie не принимают;
 * - CORS — только на прокси-путях и только для `Origin: null` (sandboxed-iframe):
 *   preflight `OPTIONS` до guard → 204 (без `Access-Control-Allow-Credentials`),
 *   обычные ответы — `Access-Control-Allow-Origin: null` + `Vary: Origin` +
 *   `Access-Control-Expose-Headers`; иной `Origin` — без CORS-заголовков;
 * - в запрос уходят только заголовки из allowlist + `X-Synth-Proxy/User/Roles`
 *   + `X-Synth-Theme` (подсказка темы из query, санитизируется) + токен
 *   (`resolveUiToken` → `Authorization: Bearer`, значение наружу не отдаётся);
 *   `Cookie`, `Authorization` клиента (в т.ч. панельный токен), `Origin`,
 *   `Referer`, `Host` не форвардятся;
 *   `projectId`/`sessionId` из query **не** превращаются в заголовки и не пишутся
 *   в журнал egress — это клиентский контекст iframe (не подтверждение доступа:
 *   аддон обязан авторизовать сам), доверенный контекст доходит мостом
 *   `synth:context`; сам query форвардится upstream как есть;
 * - транспорт — `egressFetchLong` (ADR-099, инвариант 22): TLS/прокси процесса,
 *   `signal` клиента отменяет upstream; сетевая ошибка → 502 `ADDON_UI_UNAVAILABLE`;
 * - каждый запрос проходит через единый egress-шов (`fetchWithEgressGuard`,
 *   `scope: 'addons'`, политика `egress.tools`, `pinTransport` — пиннинг адреса
 *   соединения на коннекте, PROP-100): `redirect: 'manual'` +
 *   `stopOnRedirect` — сервер **не** следит за редиректами (каждый хоп браузер
 *   проходит через прокси заново), запрещённый адрес → 403
 *   `ADDON_UI_EGRESS_BLOCKED`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { packSecretVaultName, packUiProvidesSchema } from '@itphx/synth-shared';
import type { EgressPolicy, PackUiProvides, PackUiPanelScope } from '@itphx/synth-shared';
import type { PackRepository } from '../../storage/ports/pack-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { egressFetchLong } from '../../security/tls.js';
import type { FetchLike } from '../../security/tls.js';
import type { HostResolver } from '../../engine/mcp/network-policy.js';
import { EgressBlockedError, fetchWithEgressGuard } from '../../engine/net/egress-guard.js';
import { currentEgressLog, resolveToolsEgressPolicy } from '../../engine/net/egress-runtime.js';
import {
  queryHeaderValue,
  sanitizeHeaderValue,
  userHeaderValue,
} from './addon-ui-headers.js';
import { hasControlChar, rawProvides } from './pack-manifest.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import { createAddonUiCorsMiddleware } from './addon-ui-cors.js';
import {
  ADDON_UI_TOKEN_PREFIX,
  addonUiTokenUser,
  createAddonUiTokenStore,
  parseAddonUiCookie,
  resolveAddonUiTokenTtlSeconds,
  serializeAddonUiCookie,
} from './addon-ui-tokens.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface AddonUiRoutesAuth {
  requireAuth: Middleware;
}

/** Локализуемые сообщения прокси UI аддона (backend передаёт t(), core — литералы). */
export interface AddonUiRouteMessages {
  notFound: (c: Context) => string;
  badPath: (c: Context) => string;
  methodNotAllowed: (c: Context) => string;
  unavailable: (c: Context) => string;
  egressBlocked: (c: Context) => string;
  unauthorized: (c: Context) => string;
}

export interface AddonUiRoutesDeps {
  /** Реестр установок пакетов (ADR-086 §5): `status`/манифест/`uiBaseUrl`. */
  packs: PackRepository;
  /** Транспорт (тесты); по умолчанию — `egressFetchLong` (ADR-099). */
  fetchImpl?: FetchLike;
  /**
   * Сервисный токен пака (vault-секрет `pack-<slug>-<hash>-uiToken`,
   * instance-скоуп): `undefined` — заголовок `Authorization` не ставится.
   * Значение токена наружу не отдаётся.
   */
  resolveUiToken?: (packName: string) => Promise<string | undefined>;
  /**
   * Живой резолвер egress-политики (тесты); по умолчанию —
   * `resolveToolsEgressPolicy` (`egress.tools`, читается на каждый запрос).
   */
  egressPolicy?: () => Promise<EgressPolicy>;
  /** Инъекция DNS-резолвера (тесты) для egress-проверки цели. */
  resolveHost?: HostResolver;
  /** TTL панельного токена, сек (тесты); по умолчанию `ADDON_UI_TOKEN_TTL_SECONDS`. */
  tokenTtlSeconds?: number;
  /** Предел панельных токенов в памяти (тесты); по умолчанию 5000. */
  tokenMaxEntries?: number;
  /** Часы (мс, тесты) для срока панельных токенов; по умолчанию `Date.now`. */
  now?: () => number;
}

export interface AddonUiRoutesOptions {
  /** Guard на прокси (`requireAuth` — панель пользовательская, не ADMIN). */
  guard?: Middleware;
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<AddonUiRouteMessages>;
}

const DEFAULT_MESSAGES: AddonUiRouteMessages = {
  notFound: () => 'UI аддона недоступен',
  badPath: () => 'Недопустимый путь к UI аддона',
  methodNotAllowed: () => 'Метод не поддерживается',
  unavailable: () => 'Сервис UI аддона недоступен',
  egressBlocked: () => 'Запрос к UI аддона заблокирован сетевой политикой',
  unauthorized: () => 'Требуется аутентификация',
};

/** Разрешённые методы прокси (остальные — 405). */
export const ADDON_UI_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
] as const;
const ADDON_UI_METHOD_SET = new Set<string>(ADDON_UI_METHODS);

/**
 * Методы, регистрируемые явными роутами (перепись доступа видит их по
 * методу+пути); HEAD/OPTIONS ловит `app.all` (CORS-preflight обрабатывается
 * middleware до роутинга, а HEAD в переписи анонимного гейта не проверяется —
 * тело ответа пустое).
 */
const ADDON_UI_EXPLICIT_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** Заголовки запроса, которые можно форвардить аддону (allowlist). */
const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-type',
  'range',
  'if-none-match',
  'if-modified-since',
  'if-range',
  'cache-control',
  'last-event-id',
  'x-requested-with',
]);

/** Hop-by-hop заголовки ответа (не пробрасываются клиенту). */
const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'content-length',
  'content-encoding',
  'set-cookie',
]);

/**
 * Остаток пути после `/ui` (может быть пустым). Ищет сегмент `ui` по `name`,
 * чтобы префикс монтирования мог быть любым (`/api/v2/addons`).
 */
function uiRemainder(path: string, name: string): string {
  const segments = path.split('/');
  for (let i = segments.length - 1; i >= 1; i -= 1) {
    if (segments[i] !== 'ui') continue;
    let prev = segments[i - 1] ?? '';
    try {
      prev = decodeURIComponent(prev);
    } catch {
      // битый percent-encoding — сравнение как есть
    }
    if (prev !== name) continue;
    return segments.slice(i + 1).join('/');
  }
  return '';
}

/** Жёсткий предел итераций декодирования остатка пути (обход нормализации). */
const MAX_REMAINDER_DECODE_STEPS = 8;
/** Жёсткий предел длины остатка пути (до и после декодирования). */
const MAX_REMAINDER_LENGTH = 4096;

/**
 * Небезопасный остаток пути? Запрещены `..` (включая многократно
 * percent-encoded), `\`, NUL/управляющие символы, абсолютные URL и `//`.
 *
 * Декодирование идёт до неподвижной точки с жёстким пределом
 * (`MAX_REMAINDER_DECODE_STEPS`, `MAX_REMAINDER_LENGTH`): не сошлось за предел,
 * стало пустым (из непустого) или слишком длинным → небезопасно.
 */
function isUnsafeRemainder(rel: string): boolean {
  if (rel.startsWith('/')) return true; // `//evil` и любой absolute-path
  if (rel.length > MAX_REMAINDER_LENGTH) return true;
  if (rel === '') return false;
  const decodedVariants: string[] = [rel];
  let current = rel;
  let settled = false;
  for (let i = 0; i < MAX_REMAINDER_DECODE_STEPS; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return true; // битый percent-encoding — тоже небезопасно
    }
    if (next === current) {
      settled = true;
      break;
    }
    if (next === '' || next.length > MAX_REMAINDER_LENGTH) return true;
    decodedVariants.push(next);
    current = next;
  }
  if (!settled) return true; // предел итераций: нормализация не сошлась
  for (const variant of decodedVariants) {
    if (variant.includes('..')) return true;
    if (variant.includes('\\')) return true;
    if (variant.includes('//')) return true;
    if (hasControlChar(variant)) return true;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(variant)) return true; // абсолютный URL
  }
  return false;
}

/**
 * Строгое переписывание `Location` ответа на прокси-префикс: абсолютный URL на
 * origin `uiBaseUrl` (под `basePath`) либо path-absolute под `basePath`.
 * `null` — `Location` нельзя однозначно переписать в `proxyPrefix` (чужой
 * origin, path-absolute вне `basePath`, невалидный URL, `//host`, не-HTTP
 * схема, относительный путь) — наружу такой редирект не отдаётся.
 */
export function rewriteAddonLocation(
  location: string,
  uiBaseUrl: string,
  basePath: string,
  proxyPrefix: string,
): string | null {
  const base = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  const withPrefix = (rest: string): string => `${proxyPrefix}${rest === '' ? '/' : rest}`;

  // Абсолютный URL со схемой — только http(s) на origin `uiBaseUrl`.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(location)) {
    if (!/^https?:\/\//i.test(location)) return null;
    let url: URL;
    let baseUrl: URL;
    try {
      url = new URL(location);
      baseUrl = new URL(uiBaseUrl);
    } catch {
      return null;
    }
    if (url.origin !== baseUrl.origin) return null;
    if (base !== '' && !(url.pathname === base || url.pathname.startsWith(`${base}/`))) {
      return null;
    }
    const rest = base === '' ? url.pathname : url.pathname.slice(base.length);
    return `${withPrefix(rest)}${url.search}${url.hash}`;
  }

  // Path-absolute (`/…`, но не `//…`).
  if (location.startsWith('/')) {
    if (location.startsWith('//')) return null;
    const match = /^([^?#]*)(.*)$/.exec(location);
    const pathPart = match?.[1] ?? location;
    const suffix = match?.[2] ?? '';
    if (base === '') return `${proxyPrefix}${pathPart}${suffix}`;
    if (pathPart === base || pathPart.startsWith(`${base}/`)) {
      return `${withPrefix(pathPart.slice(base.length))}${suffix}`;
    }
    return null;
  }
  return null;
}

/**
 * Разбить значение `content-security-policy` на список политик: Fetch склеивает
 * несколько одноимённых заголовков через `, `. Запятая — разделитель политик,
 * только если следующий сегмент начинается с имени директивы (`name` +
 * пробел/`;`/конец): так запятая внутри значения директивы (`style-src a, b`)
 * не рвёт политику.
 */
function splitCspPolicies(csp: string): string[] {
  const policies: string[] = [];
  let current = '';
  for (const part of csp.split(',')) {
    const trimmed = part.trim();
    const startsPolicy = /^[a-zA-Z][a-zA-Z0-9-]*(?:\s|;|$)/.test(trimmed);
    if (current !== '' && startsPolicy) {
      policies.push(current);
      current = part;
    } else if (current === '') {
      current = part;
    } else {
      current += `,${part}`;
    }
  }
  if (current.trim() !== '') policies.push(current);
  return policies;
}

/**
 * `content-security-policy` без директивы `frame-ancestors` во **всех**
 * политиках (регистр не важен); пустые политики отбрасываются, все пусты → `null`.
 */
function stripFrameAncestors(csp: string): string | null {
  const keptPolicies: string[] = [];
  for (const policy of splitCspPolicies(csp)) {
    const kept = policy
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !/^frame-ancestors(\s|$)/i.test(part));
    if (kept.length > 0) keptPolicies.push(kept.join('; '));
  }
  return keptPolicies.length > 0 ? keptPolicies.join(', ') : null;
}

/** ADR-166 §5: панель аддона в каталоге UI-панелей (только поля контракта). */
export interface AddonUiCatalogPanel {
  id: string;
  title: string;
  icon?: string;
  path: string;
  scope: PackUiPanelScope;
}

/** ADR-166 §5: пак в каталоге UI-панелей — без `uiBaseUrl`, манифеста и секретов. */
export interface AddonUiCatalogPack {
  name: string;
  version: string;
  /** Адрес UI (`uiBaseUrl`) задан и валиден (http/https); само значение наружу не отдаётся. */
  configured: boolean;
  /** `provides.ui.singleTab`: одна кнопка на рейке и одна вкладка `addon-<pack>`. */
  singleTab: boolean;
  panels: AddonUiCatalogPanel[];
}

/** Ответ `GET /api/v2/addons/ui-catalog`. */
export interface AddonUiCatalogResponse {
  packs: AddonUiCatalogPack[];
}

/** Адрес UI пака: непустая строка и валидный http(s) URL (то же правило, что у прокси). */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'http:' || url.protocol === 'https:';
}

/**
 * Фабрика роутов прокси UI-панелей аддонов (`/api/v2/addons`).
 *
 * Монтируется без RBAC-роли ADMIN: панель — пользовательская (любой
 * аутентифицированный пользователь); доступ к `uiBaseUrl` и токену решает
 * запись пака, которой управляет ADMIN.
 */
export function createAddonUiRoutes(
  auth: AddonUiRoutesAuth,
  deps: AddonUiRoutesDeps,
  opts: AddonUiRoutesOptions = {},
): Hono {
  const app = new Hono();
  const guard: Middleware = opts.guard ?? auth.requireAuth;
  const messages: AddonUiRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  const tokenTtlSeconds = resolveAddonUiTokenTtlSeconds(deps.tokenTtlSeconds);
  const tokenStore = createAddonUiTokenStore({
    ttlSeconds: tokenTtlSeconds,
    ...(deps.tokenMaxEntries !== undefined ? { maxEntries: deps.tokenMaxEntries } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });

  const notFound = (c: Context): Response =>
    c.json({ error: { code: 'ADDON_UI_NOT_FOUND', message: messages.notFound(c) } }, 404);
  const unauthorized = (c: Context): Response =>
    c.json({ error: { code: 'UNAUTHORIZED', message: messages.unauthorized(c) } }, 401);
  const badPath = (c: Context): Response =>
    c.json({ error: { code: 'ADDON_UI_BAD_PATH', message: messages.badPath(c) } }, 400);
  const unavailable = (c: Context): Response =>
    c.json({ error: { code: 'ADDON_UI_UNAVAILABLE', message: messages.unavailable(c) } }, 502);
  const egressBlocked = (c: Context): Response =>
    c.json({ error: { code: 'ADDON_UI_EGRESS_BLOCKED', message: messages.egressBlocked(c) } }, 403);

  /** UI-провайдер пака: `{ ui, uiBaseUrl }` либо `null` (fail-closed → 404). */
  async function resolveAddonUi(packName: string): Promise<{
    ui: PackUiProvides;
    uiBaseUrl: string;
  } | null> {
    const record = await deps.packs.get(packName);
    if (!record || record.status !== 'active') return null;
    const rawUi = rawProvides(record.manifest).ui;
    if (rawUi === undefined || rawUi === null) return null;
    const parsed = packUiProvidesSchema.safeParse(rawUi);
    if (!parsed.success || parsed.data.panels.length === 0) return null;
    const uiBaseUrl = record.uiBaseUrl;
    if (!isHttpUrl(uiBaseUrl)) return null;
    return { ui: parsed.data, uiBaseUrl };
  }

  /**
   * ADR-166 §5: каталог UI-панелей активных аддонов для рейки панелей.
   *
   * Видимость — любой аутентифицированный (guard фабрики), но service-key с
   * непустым `allowedProjects` — fail-closed: каталог — instance-операция
   * (`checkServiceProjectProjection(c)` без projectId). Наружу — только имя,
   * версия, флаг `configured` (валиден ли `uiBaseUrl`) и поля панелей: ни
   * значения `uiBaseUrl`, ни манифеста, ни секретов.
   */
  const catalogHandler = async (c: Context): Promise<Response> => {
    const denied = checkServiceProjectProjection(c);
    if (denied) return denied;
    const records = await deps.packs.list();
    const packs: AddonUiCatalogPack[] = [];
    for (const record of records) {
      if (!record || record.status !== 'active') continue;
      const rawUi = rawProvides(record.manifest).ui;
      if (rawUi === undefined || rawUi === null) continue;
      const parsed = packUiProvidesSchema.safeParse(rawUi);
      if (!parsed.success || parsed.data.panels.length === 0) continue;
      packs.push({
        name: record.name,
        version: record.version,
        configured: isHttpUrl(record.uiBaseUrl),
        singleTab: parsed.data.singleTab,
        panels: parsed.data.panels.map((panel) => ({
          id: panel.id,
          title: panel.title,
          ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
          path: panel.path,
          scope: panel.scope,
        })),
      });
    }
    packs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return c.json({ packs } satisfies AddonUiCatalogResponse, 200);
  };

  /** Восстановить пользователя из записи панельного токена (Bearer или cookie). */
  const applyPanelToken = (c: Context, token: string): boolean => {
    const record = tokenStore.resolve(token, c.req.param('name') ?? '');
    if (record) c.set('user' as never, addonUiTokenUser(record) as never);
    return record !== null;
  };

  /**
   * Аутентификация прокси: cookie-сессия (штатный `guard` фабрики) **или**
   * панельный токен `Authorization: Bearer synth_uipt_…` из хранилища фабрики
   * (sandboxed-iframe, `Origin: null`, без cookie). Токен обязан совпадать по
   * паку из пути и быть неистёкшим; контекст пользователя восстанавливается из
   * записи (иначе `X-Synth-User`/`X-Synth-Roles` не работали бы). Невалидный
   * панельный токен — fail-closed 401, без отката на cookie.
   *
   * Cookie `synth_addon_ui` (тот же панельный токен) принимается только для
   * `GET`/`HEAD` **и только без `Origin` либо с `Origin: null`** (подзапросы и
   * навигации sandboxed-iframe `Origin` не шлют, fetch из opaque-origin шлёт
   * `Origin: null`; явный чужой `Origin` — кросс-сайтовый запрос, cookie не
   * аутентифицирует). Протухшая/битая/чужая cookie не 401 — запрос
   * проваливается в штатный `guard` (cookie-сессия Synth), чтобы не ломать
   * валидную сессионную навигацию. Мутации — только Bearer или сессия.
   */
  const proxyGuard: Middleware = createMiddleware(async (c, next) => {
    const authorization = c.req.header('authorization');
    const bearer = /^Bearer\s+(\S+)$/i.exec((authorization ?? '').trim())?.[1];
    if (bearer && bearer.startsWith(ADDON_UI_TOKEN_PREFIX)) {
      if (!applyPanelToken(c, bearer)) return unauthorized(c);
      await next();
      return;
    }
    const method = c.req.method.toUpperCase();
    // CSRF: cookie — только без `Origin` (навигации/подзапросы) или `Origin: null`.
    const origin = c.req.header('origin');
    const cookieOriginOk = origin === undefined || origin === '' || origin === 'null';
    if ((method === 'GET' || method === 'HEAD') && cookieOriginOk) {
      const cookieToken = parseAddonUiCookie(c.req.header('cookie'));
      if (cookieToken && applyPanelToken(c, cookieToken)) {
        await next();
        return;
      }
    }
    return guard(c, next);
  });

  /**
   * `POST /api/v2/addons/:name/ui-session` — capability-токен панели
   * (`synth_uipt_…`, TTL 3600 с): guard — cookie-сессия (панельный токен здесь
   * не принимается), service-key с `allowedProjects` — fail-closed (instance-
   * операция, как у каталога и прокси). Тело ответа `{token, expiresAt}` и
   * `Set-Cookie` панельной cookie (`synth_addon_ui`, см. `addon-ui-tokens.ts`).
   */
  const uiSessionHandler = async (c: Context): Promise<Response> => {
    const denied = checkServiceProjectProjection(c);
    if (denied) return denied;
    const name = c.req.param('name') ?? '';
    const addon = await resolveAddonUi(name);
    if (!addon) return notFound(c);
    const user = c.get('user') as
      | { id?: string; username?: string; roles?: string[] }
      | undefined;
    if (!user || typeof user.id !== 'string' || user.id.length === 0) return unauthorized(c);
    const issued = tokenStore.issue({
      packName: name,
      userId: user.id,
      ...(typeof user.username === 'string' ? { username: user.username } : {}),
      ...(Array.isArray(user.roles)
        ? { roles: user.roles.filter((role): role is string => typeof role === 'string') }
        : {}),
    });
    c.header('set-cookie', serializeAddonUiCookie(name, issued.token, tokenTtlSeconds));
    return c.json({ token: issued.token, expiresAt: issued.expiresAt }, 200);
  };

  const handler = async (c: Context): Promise<Response> => {
    const denied = checkServiceProjectProjection(c);
    if (denied) return denied;
    const name = c.req.param('name') ?? '';
    const addon = await resolveAddonUi(name);
    if (!addon) return notFound(c);

    const method = c.req.method.toUpperCase();
    if (!ADDON_UI_METHOD_SET.has(method)) {
      c.header('Allow', ADDON_UI_METHODS.join(', '));
      return c.json(
        { error: { code: 'ADDON_UI_METHOD_NOT_ALLOWED', message: messages.methodNotAllowed(c) } },
        405,
      );
    }

    const rawUrl = new URL(c.req.url);
    const rel = uiRemainder(c.req.path, name);
    if (isUnsafeRemainder(rel)) return badPath(c);

    const base = addon.ui.basePath === '/' ? '' : addon.ui.basePath.replace(/\/+$/, '');
    let target: URL;
    try {
      target = new URL(`${base}/${rel}${rawUrl.search}`, addon.uiBaseUrl);
    } catch {
      return badPath(c);
    }
    const baseOrigin = new URL(addon.uiBaseUrl).origin;
    const underBase =
      base === '' ||
      target.pathname === base ||
      target.pathname.startsWith(`${base}/`);
    if (target.origin !== baseOrigin || !underBase) return badPath(c);

    // Заголовки запроса: allowlist + X-Synth-* + сервисный токен пака.
    const outHeaders = new Headers();
    for (const [key, value] of c.req.raw.headers) {
      if (FORWARDED_REQUEST_HEADERS.has(key.toLowerCase())) outHeaders.set(key, value);
    }
    outHeaders.set('x-synth-proxy', '1');
    const user = c.get('user') as
      | { id?: string; username?: string; roles?: string[] }
      | undefined;
    const userLabel = userHeaderValue(user);
    if (userLabel) outHeaders.set('x-synth-user', userLabel);
    const roles = sanitizeHeaderValue(Array.isArray(user?.roles) ? user.roles.join(',') : '');
    if (roles) outHeaders.set('x-synth-roles', roles);
    // `projectId`/`sessionId` из query — клиентский контекст iframe, не
    // подтверждение доступа: в заголовки и журнал egress не попадают (аддон
    // получает их из query и проверяет сам; доверенный контекст — `synth:context`).
    // `X-Synth-Theme` — подсказка темы (только безопасный charset, иначе
    // заголовок не ставится и запрос проходит).
    const theme = queryHeaderValue(c.req.query('theme'));
    if (theme) outHeaders.set('x-synth-theme', theme);
    // Публичный base-path прокси: серверные аддоны (SSR-шаблоны) строят из
    // него абсолютные URL ресурсов/API под произвольным префиксом.
    outHeaders.set('x-synth-base', `/api/v2/addons/${encodeURIComponent(name)}/ui`);
    if (deps.resolveUiToken) {
      const token = await deps.resolveUiToken(name).catch(() => undefined);
      if (token) outHeaders.set('authorization', `Bearer ${token}`);
    }

    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers: outHeaders,
      signal: c.req.raw.signal,
    };
    if (method !== 'GET' && method !== 'HEAD' && c.req.raw.body !== null) {
      init.body = c.req.raw.body;
      init.duplex = 'half';
    }

    // Единый egress-шов (ADR-099): проверка URL/DNS/CIDR политикой `egress.tools`
    // на каждый запрос (один хоп: `stopOnRedirect`), журнал — scope `addons`
    // с актором и хостом (без projectId/sessionId — см. выше).
    // Транспорт по умолчанию — длинный `egressFetchLong` (стримы/SSE):
    // `init.dispatcher` пиннинга он пробрасывает, поэтому для боевого
    // транспорта включаем `pinTransport`; для тестовой инъекции `fetchImpl` — нет.
    const transport: FetchLike =
      deps.fetchImpl ?? ((input, requestInit) => egressFetchLong(input, requestInit));
    const resolvePolicy = deps.egressPolicy ?? resolveToolsEgressPolicy;
    const policy = await resolvePolicy().catch(() => undefined);
    const actor = typeof user?.id === 'string' && user.id.length > 0 ? user.id : undefined;
    let upstream: Response;
    try {
      upstream = await fetchWithEgressGuard(target.toString(), init as RequestInit, {
        ...(policy ? { policy } : {}),
        scope: 'addons',
        log: currentEgressLog(),
        fetchImpl: transport,
        pinTransport: !deps.fetchImpl,
        stopOnRedirect: true,
        ...(actor ? { actor } : {}),
        ...(deps.resolveHost ? { resolveHost: deps.resolveHost } : {}),
      });
    } catch (err) {
      if (err instanceof EgressBlockedError) return egressBlocked(c);
      return unavailable(c);
    }

    // Заголовки ответа: без hop-by-hop, Set-Cookie, X-Frame-Options; CSP без
    // frame-ancestors; Location — на прокси-префикс.
    const responseHeaders = new Headers();
    const connectionTokens = new Set(
      (upstream.headers.get('connection') ?? '')
        .split(',')
        .map((token) => token.trim().toLowerCase())
        .filter((token) => token.length > 0),
    );
    const proxyPrefix = `/api/v2/addons/${encodeURIComponent(name)}/ui`;
    for (const [key, value] of upstream.headers) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) continue;
      if (lower.startsWith('proxy-')) continue;
      if (connectionTokens.has(lower)) continue;
      if (lower === 'x-frame-options') continue;
      if (lower === 'content-security-policy') continue;
      if (lower === 'location') continue;
      responseHeaders.append(key, value);
    }
    // HTML-документ панели: `Cache-Control: no-cache`, если upstream не запретил
    // кэш сильнее (`no-store`/`private` сохраняем как есть — не ослабляем).
    // Статика аддона отдаёт `ETag`/`Last-Modified` без `Cache-Control` — браузер
    // кэширует `index.html` эвристически и после обновления аддона показывает
    // старую (сломанную) панель до hard reload; `no-cache` заставляет
    // ревалидировать по валидаторам; не-HTML ответы не трогаем.
    const contentType = (upstream.headers.get('content-type') ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    const isHtmlDoc = contentType === 'text/html' || contentType === 'application/xhtml+xml';
    const upstreamCacheControl = (upstream.headers.get('cache-control') ?? '').toLowerCase();
    const upstreamNoCache = /(?:^|[\s,;])(no-store|private)(?:$|[\s,;=])/.test(upstreamCacheControl);
    if (isHtmlDoc && !upstreamNoCache) responseHeaders.set('cache-control', 'no-cache');
    const csp = upstream.headers.get('content-security-policy');
    if (csp) {
      const filtered = stripFrameAncestors(csp);
      if (filtered) responseHeaders.set('content-security-policy', filtered);
    }
    const location = upstream.headers.get('location');
    if (location) {
      const rewritten = rewriteAddonLocation(
        location,
        addon.uiBaseUrl,
        addon.ui.basePath,
        proxyPrefix,
      );
      // Строгий `Location`: не переписывается однозначно → наружу не отдаём.
      if (rewritten === null) return unavailable(c);
      responseHeaders.set('location', rewritten);
    }

    const nullBodyStatus = upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
    return new Response(nullBodyStatus ? null : upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  };

  // CORS-контур sandboxed-iframe (`Origin: null`) — ДО guard'а: preflight
  // отвечает 204 без аутентификации; на прокси-путях глобальный CORS не действует.
  const addonCors = createAddonUiCorsMiddleware();
  for (const path of ['/:name/ui', '/:name/ui/*']) {
    app.use(path, addonCors);
  }

  // Панельный токен для sandboxed-iframe (`Origin: null`, без cookie): только
  // cookie-сессия (`guard`), панельный токен на этом роуте не принимается.
  app.post('/:name/ui-session', guard, uiSessionHandler);

  // ADR-166 §5: каталог UI-панелей активных аддонов — тот же пользовательский guard
  // (`requireAuth`), что у прокси; наружу — без `uiBaseUrl`/манифеста/секретов.
  app.get('/ui-catalog', guard, catalogHandler);

  // Явные методы — перечень маршрутов в переписи доступа (`route-access-census`),
  // `app.all` — HEAD/OPTIONS и остальные методы (405 из обработчика).
  for (const path of ['/:name/ui', '/:name/ui/*']) {
    app.on([...ADDON_UI_EXPLICIT_METHODS], path, proxyGuard, handler);
    app.all(path, proxyGuard, handler);
  }

  return app;
}

/** Зависимости монтирования прокси UI аддонов в приложение (core и backend). */
export interface AddonUiMountDeps {
  /** Реестр установок пакетов (ADR-086 §5): `status`/манифест/`uiBaseUrl`. */
  packs: PackRepository;
  /**
   * Vault-порт секретов инстанса: из него читается сервисный токен пака
   * (`pack-<slug>-<hash>-uiToken`, instance-скоуп, только `active`). Не задан —
   * заголовок `Authorization` не ставится.
   */
  secrets?: VaultSecretRepository;
}

/**
 * PROP-165 §3: монтирует прокси UI-панелей аддонов (`/api/v2/addons/:name/ui/*`)
 * в приложение — один шов для standalone (core) и managed (backend).
 *
 * Контур пользовательский (`requireAuth`): панель открывает любой
 * аутентифицированный пользователь, доступ к `uiBaseUrl`/токену решает запись
 * пака, которой управляет ADMIN. Значение токена наружу не отдаётся;
 * отсутствие секрета или ошибка чтения — без заголовка `Authorization`.
 */
export function mountAddonUiRoutes(
  app: Hono,
  auth: AddonUiRoutesAuth,
  deps: AddonUiMountDeps,
): void {
  app.route(
    '/api/v2/addons',
    createAddonUiRoutes(
      { requireAuth: auth.requireAuth },
      {
        packs: deps.packs,
        resolveUiToken: async (packName) => {
          const secrets = deps.secrets;
          if (!secrets) return undefined;
          try {
            const ref = { scope: 'instance' as const, projectId: null };
            const meta = await secrets.findByName(ref, packSecretVaultName(packName, 'uiToken'));
            if (!meta || meta.state !== 'active') return undefined;
            return await secrets.reveal(ref, meta.id);
          } catch {
            return undefined;
          }
        },
      },
    ),
  );
}
