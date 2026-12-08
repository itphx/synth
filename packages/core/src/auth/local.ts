import { createHmac, timingSafeEqual } from 'node:crypto';
import type { User } from '@itphx/synth-shared';
import { createMiddleware } from 'hono/factory';
import { isServiceKeySecret } from '../storage/service-api-key-store.js';
import type { ServiceKeyCredential } from '../storage/service-api-key-store.js';

// Cookie-сессия standalone: JSON-payload v3 с временем выдачи (HMAC-SHA256)
const SESSION_COOKIE = 'synth_session';

/**
 * Версия формата cookie-сессии (B1): `v: 3` — единственная принимаемая.
 *
 * v1 (подписанный apiKey) и v2 (`{v:2, …}` без `iat`) **не содержали время
 * выдачи**, поэтому уже выданная «вечная» сессия не истекала даже после
 * сокращения `auth.sessionMaxAgeMinutes`. Старые cookie отклоняются — это
 * осознанный одноразовый перелогин (решение владельца 2026-11-29).
 */
const SESSION_COOKIE_VERSION = 3;

/**
 * Допуск на расхождение часов: `iat` «в будущем» принимается не дальше 60 с.
 *
 * Больший сдвиг — не перекос клиентских часов, а подделанное/перекошенное
 * значение: cookie отклоняется (`getCurrentUser` → `null`). Малый положительный
 * сдвиг допускается, иначе клиент с чуть убежавшими часами выкидывало бы из
 * сессии без причины.
 */
const CLOCK_SKEW_TOLERANCE_SECONDS = 60;

/**
 * Дефолт TTL cookie-сессии — 24 часа (как дефолт сессий backend).
 *
 * Живое значение приходит из runtime-настройки `auth.sessionMaxAgeMinutes`
 * (`LocalAuthConfig.sessionMaxAgeSeconds`); константа — фоллбек, когда
 * настройка не задана (и защита от невалидного значения геттера).
 */
const SESSION_MAX_AGE = 60 * 60 * 24;

/**
 * Однократное предупреждение об отвергнутой cookie старого формата (v1/v2):
 * после деплоя B1 все браузерные сессии истекают один раз — пользователь
 * должен войти заново. Повторные запросы в лог не пишем (иначе шум на каждую
 * вкладку/запрос до перелогина).
 */
let legacySessionCookieWarned = false;

/**
 * Однократное предупреждение об **осознанном** отказе от флага `Secure`
 * cookie-сессии (`auth.cookieSecure: false` / `SYNTH_COOKIE_SECURE=false`).
 * Без значений и адресов: только факт и напоминание, что допустимо лишь для
 * локальной http-разработки (паритет с `SYNTH_COOKIE_INSECURE` у managed).
 */
let insecureCookieWarned = false;

function warnInsecureCookieDisabled(): void {
  if (insecureCookieWarned) return;
  insecureCookieWarned = true;
  console.warn(
    '[auth] cookie-сессия выдаётся без флага Secure (auth.cookieSecure=false) — '
      + 'допустимо только для локальной http-разработки',
  );
}

function warnLegacySessionCookie(): void {
  if (legacySessionCookieWarned) return;
  legacySessionCookieWarned = true;
  console.warn(
    '[auth] cookie-сессия старого формата (v1/v2) отклонена — войдите заново',
  );
}

function extractBearerToken(h: string | undefined): string | null {
  if (!h) return null;
  if (h.startsWith('Bearer ')) return h.slice(7);
  return null;
}

/**
 * Подписанный payload cookie: `base64url(payload).hex(hmacSha256(base64url(payload), secret))`.
 * Payload — JSON формата v3 (`SessionCookiePayloadV3`) либо, у старых cookie,
 * apiKey/JSON без `iat` (такие отклоняются).
 */
function signPayload(payload: string, secret: string): string {
  const p = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(p).digest('hex');
  return `${p}.${sig}`;
}

/** Верифицирует подпись и возвращает декодированный payload, либо null. */
function verifySignedPayload(value: string, secret: string): string | null {
  const idx = value.lastIndexOf('.');
  if (idx <= 0 || idx === value.length - 1) return null;
  const payload = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    return Buffer.from(payload, 'base64url').toString('utf8');
  } catch {
    return null;
  }
}

/** Достаёт значение cookie из заголовка `Cookie`. */
function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match?.[1] ?? null;
}

function buildCookie(value: string, maxAge: number, secure = false): string {
  const parts = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly'];
  // Флаг `Secure` — только когда запрос пришёл по https либо оператор задал
  // его явно (`auth.cookieSecure`/`SYNTH_COOKIE_SECURE`). На http без явного
  // значения флага нет — иначе локальный вход по `http://127.0.0.1:4300`
  // сломался бы: браузер не сохраняет `Secure`-cookie на http-схеме.
  if (secure) parts.push('Secure');
  parts.push('SameSite=Lax', `Max-Age=${maxAge}`);
  return parts.join('; ');
}

/**
 * Пришёл ли запрос по https — для автоопределения флага `Secure` cookie.
 *
 * Два источника, в порядке приоритета:
 * 1. `X-Forwarded-Proto` (инстанс за TLS-терминирующим прокси — до Node схема
 *    уже http, и без заголовка cookie потерял бы `Secure`);
 * 2. собственно URL запроса (`https:` — прямое TLS-соединение).
 *
 * Заголовок клиент-контролируем, но подделка даёт только самоповреждение: клиент
 * получит `Secure`-cookie, которую сам же и не отправит по http — никакого
 * повышения прав это не даёт (сервер флаг не читает и не проверяет).
 */
function isHttpsRequest(c: ContextLike): boolean {
  // Порядок источников — от недоверенного к доверенному: **схема самого
  // запроса** (её задаёт транспорт/сокет) решает первой, заголовок прокси —
  // только фоллбек. Иначе `X-Forwarded-Proto: http` на https-запросе **снимал**
  // бы `Secure` (аудит финальной дельты 0.13.11: заголовок клиент-контролируем,
  // ослаблять защиту он не должен; усилить — может).
  const url = c.req.url;
  if (typeof url === 'string' && url.toLowerCase().startsWith('https:')) return true;
  const forwarded = c.req.header('X-Forwarded-Proto');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim().toLowerCase();
    if (first) return first === 'https';
  }
  return false;
}

export interface LocalAuthConfig {
  apiKey: string;
  /**
   * Время жизни cookie-сессии в секундах — число или **геттер** (живая
   * runtime-настройка `auth.sessionMaxAgeMinutes`, читается на каждую выдачу
   * cookie, поэтому правка из админки применяется без рестарта). Не задан —
   * 24 ч (`SESSION_MAX_AGE`). Невалидное значение геттера (не число, ≤ 0, NaN)
   * игнорируется в пользу дефолта — fail-closed: cookie не может стать
   * бессрочной из-за ошибки настройки.
   */
  sessionMaxAgeSeconds?: number | (() => number);
  /**
   * Флаг `Secure` cookie-сессии — число ли нет, а **три состояния**:
   *
   * - `undefined` (не задано) — автоопределение по запросу: https (напрямую или
   *   через прокси с `X-Forwarded-Proto: https`) → `Secure` ставится, http →
   *   не ставится (иначе локальный `http://127.0.0.1:4300` потерял бы вход);
   * - `true` — принудительно; `false` — осознанный opt-out (однократный warn).
   *
   * Приоритет источников: env `SYNTH_COOKIE_SECURE` > config.yaml
   * `auth.cookieSecure` (резолвер `resolveCookieSecure`) складывается в это поле
   * у вызывающего, и лишь затем — автоопределение по запросу.
   * Допускается **геттер** — как у `sessionMaxAgeSeconds`: значение читается на
   * каждую выдачу cookie, поэтому смена настройки не требует рестарта.
   */
  cookieSecure?: boolean | (() => boolean | undefined);
  /**
   * Инъекция часов, `epoch ms` (по умолчанию `Date.now`).
   *
   * Нужен детерминированным тестам срока жизни cookie-сессии (B1): `now - iat`
   * против **текущего** TTL проверяется без ожидания реального времени. В проде
   * не задаётся.
   */
  now?: () => number;
  /**
   * ADR-052 (этап I): резолвер service-key (`synth_svc_…`) → синтетический
   * пользователь + контекст (roles/scopes/allowedProjects). Не задан — приём
   * по service-key недоступен. Интерактивные креды (api-key/cookie) не
   * затрагиваются.
   */
  resolveServiceKey?: (
    rawSecret: string,
  ) => Promise<{ user: User; credential: ServiceKeyCredential } | null>;
}

/**
 * Серверный пользователь (гибридная личность): хранится в cookie v3
 * и возвращается API-роутами /auth. Подмножество User из @itphx/synth-shared.
 */
export interface ServerUserPayload {
  id: string;
  username: string;
  email?: string;
  roles: string[];
  /**
   * ADR-140 Ф2: снимок групп пользователя (из `GET /auth/status` удалённого
   * backend). Непустой список → группы; пусто/нет поля → групп нет (fail-closed).
   */
  groups?: string[];
}

/**
 * Формат cookie-сессии v3 (B1): та же HMAC-подпись, но в payload есть `iat` —
 * момент выдачи, **секунды** epoch.
 *
 * `user` есть только у `kind:'server'` (гибридная личность): локальный
 * standalone-пользователь — константа `local`.
 */
export interface SessionCookiePayloadV3 {
  v: 3;
  kind: 'server' | 'local';
  user?: ServerUserPayload;
  /** Время выдачи cookie, секунды epoch. */
  iat: number;
}

/**
 * Разобрать payload подписанной cookie. `null` — старый формат (v1 — не JSON,
 * v2 — без `iat`), повреждённый JSON или неизвестная версия.
 */
function parseSessionPayload(payload: string): SessionCookiePayloadV3 | null {
  // v1: подписанный apiKey — не JSON. Старый формат не принимается (B1).
  if (!payload.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(payload) as Partial<SessionCookiePayloadV3> & { v?: unknown };
    if (parsed?.v !== SESSION_COOKIE_VERSION) return null;
    if (parsed.kind !== 'server' && parsed.kind !== 'local') return null;
    const iat = parsed.iat;
    if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0) return null;
    // `kind:'server'` без личности не имеет смысла (fail-closed).
    if (parsed.kind === 'server' && !parsed.user?.username) return null;
    return {
      v: SESSION_COOKIE_VERSION,
      kind: parsed.kind,
      ...(parsed.user ? { user: parsed.user } : {}),
      iat: Math.floor(iat),
    };
  } catch {
    // повреждённый JSON — cookie отклоняем
    return null;
  }
}

/**
 * Есть ли в заголовке `Cookie` cookie-сессия standalone (`synth_session`).
 *
 * Долгоживущие каналы (WS/SSE) переаутентифицируют **только** cookie-сессию:
 * Bearer api-key/service-key срока жизни не имеет и закрытию по TTL не подлежит.
 */
export function hasSessionCookieHeader(cookieHeader: string | undefined): boolean {
  return readCookie(cookieHeader, SESSION_COOKIE) !== null;
}

/** Собрать полного локального User из серверных данных (cookie v2 / авто-логин). */
export function serverUserToUser(u: ServerUserPayload): User {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    roles: u.roles,
    // ADR-140 Ф2: группы — пассивный снимок на момент логина (на права влияет
    // только `resolveProjectAccess`); пустой список = групп нет (fail-closed).
    groups: u.groups && u.groups.length > 0 ? u.groups : undefined,
    preferredLanguage: 'ru',
    createdAt: new Date().toISOString(),
    teamRole: u.roles[0] || 'USER',
    notes: '',
    interviewCompleted: false,
    isLocal: false,
  };
}

export interface AuthKit {
  getCurrentUser(c: ContextLike): User | null;
  requireAuth: ReturnType<typeof createMiddleware>;
}

/**
 * Local-auth с cookie-сессией (SPA после spa-login).
 * Отдельный интерфейс, чтобы не ломать структурную совместимость базового
 * `AuthKit` с backend-реализацией (backend передаёт свой AuthKit в core-роуты).
 */
export interface LocalAuthKit extends AuthKit {
  /** Установить cookie-сессию локального владельца (v3, `kind:'local'`) в ответе. */
  setSessionCookie(c: ContextLike): void;
  /** Установить cookie с серверной личностью (v3, `kind:'server'`) в ответе. */
  setServerUserCookie(c: ContextLike, user: ServerUserPayload): void;
  /** Очистить cookie-сессию (истёкший срок). */
  clearSessionCookie(c: ContextLike): void;
}

export interface ContextLike {
  req: {
    header(name: string): string | undefined;
    /**
     * URL запроса (Hono `c.req.url`) — нужен для автоопределения https при
     * выдаче cookie с флагом `Secure`. Синтетические контексты в коде и
     * тестах могут его не давать (тогда решает `X-Forwarded-Proto` либо
     * считается http).
     */
    url?: string;
  };
  /** Опциональная запись заголовка ответа (Hono `c.header`); не требуется для чтения. */
  header?(name: string, value: string): void;
}

export function createLocalAuth(config: LocalAuthConfig): LocalAuthKit {
  /** Часы процесса (инъектируемые — для тестов срока сессии). */
  const clock = config.now ?? Date.now;
  /** Текущее время в секундах epoch (единица `iat`). */
  const nowSeconds = (): number => Math.floor(clock() / 1000);

  /**
   * TTL cookie в секундах на текущий вызов: живой геттер (runtime-настройка)
   * или статическое число; невалидное — дефолт 24 ч.
   */
  const sessionMaxAge = (): number => {
    const configured =
      typeof config.sessionMaxAgeSeconds === 'function'
        ? config.sessionMaxAgeSeconds()
        : config.sessionMaxAgeSeconds;
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= 1
      ? Math.floor(configured)
      : SESSION_MAX_AGE;
  };

  /**
   * Флаг `Secure` для конкретной выдачи cookie.
   *
   * Явное значение настройки (`true`/`false`) приоритетнее автоопределения по
   * запросу; `false` — осознанный opt-out, о котором предупреждаем **один раз**
   * (без значений и адресов — в логе только факт).
   */
  const isCookieSecureFor = (c: ContextLike): boolean => {
    const configured =
      typeof config.cookieSecure === 'function' ? config.cookieSecure() : config.cookieSecure;
    if (configured === true) return true;
    if (configured === false) {
      warnInsecureCookieDisabled();
      return false;
    }
    return isHttpsRequest(c);
  };

  const localUser: User = {
    id: 'local',
    username: 'local',
    roles: ['ADMIN'],
    preferredLanguage: 'ru',
    createdAt: new Date().toISOString(),
    teamRole: 'ADMIN',
    notes: '',
    interviewCompleted: false,
  };

  const getCurrentUser = (c: ContextLike): User | null => {
    // 1. Authorization: Bearer <api-key>
    const token = extractBearerToken(c.req.header('Authorization'));
    if (token === config.apiKey) {
      return localUser;
    }

    // 2. Cookie synth_session (формат v3)
    const cookieValue = readCookie(c.req.header('Cookie'), SESSION_COOKIE);
    if (cookieValue) {
      const payload = verifySignedPayload(cookieValue, config.apiKey);
      if (payload !== null) {
        const session = parseSessionPayload(payload);
        if (!session) {
          // v1 (подписанный apiKey) / v2 (без `iat`) / повреждённый payload
          warnLegacySessionCookie();
          return null;
        }

        // B1: срок жизни — `now - iat` против **текущего** TTL (`Max-Age` при
        // выдаче не авторитетен). Сократили TTL в админке — уже выданная
        // cookie истекает сразу: это ожидаемое поведение, а не регресс.
        const ageSeconds = nowSeconds() - session.iat;
        if (ageSeconds < -CLOCK_SKEW_TOLERANCE_SECONDS) return null; // `iat` из будущего
        if (ageSeconds > sessionMaxAge()) return null;

        if (session.kind === 'server') {
          return serverUserToUser(session.user!);
        }
        return localUser;
      }
    }

    return null;
  };

  /** Собрать payload v3: `iat` проставляется текущими часами в момент выдачи. */
  const serializeSession = (fields: { kind: 'local' | 'server'; user?: ServerUserPayload }): string =>
    JSON.stringify({
      v: SESSION_COOKIE_VERSION,
      kind: fields.kind,
      ...(fields.user ? { user: fields.user } : {}),
      iat: nowSeconds(),
    } satisfies SessionCookiePayloadV3);

  const setSessionCookie = (c: ContextLike): void => {
    if (!c.header) return;
    const payload = serializeSession({ kind: 'local' });
    c.header(
      'Set-Cookie',
      buildCookie(signPayload(payload, config.apiKey), sessionMaxAge(), isCookieSecureFor(c)),
    );
  };

  const setServerUserCookie = (c: ContextLike, user: ServerUserPayload): void => {
    if (!c.header) return;
    const payload = serializeSession({ kind: 'server', user });
    c.header(
      'Set-Cookie',
      buildCookie(signPayload(payload, config.apiKey), sessionMaxAge(), isCookieSecureFor(c)),
    );
  };

  const clearSessionCookie = (c: ContextLike): void => {
    if (!c.header) return;
    // Флаг тот же, что при выдаче: иначе браузер не считает cookie той же
    // записью и удаление может не примениться (secure/non-secure — разные
    // ключи cookie-jar'а).
    c.header('Set-Cookie', buildCookie('', 0, isCookieSecureFor(c)));
  };

  const requireAuth = createMiddleware(async (c, next) => {
    // ADR-052 (этап I): service-key — машинный доступ со scopes/проектной
    // проекцией. Распознаётся по префиксу секрета `synth_svc_`; резолвер
    // асинхронный, поэтому ветка живёт в middleware, а не в sync `getCurrentUser`.
    const token = extractBearerToken(c.req.header('Authorization'));
    if (token && isServiceKeySecret(token)) {
      const resolved = config.resolveServiceKey ? await config.resolveServiceKey(token) : null;
      if (!resolved) {
        return c.json({ error: { code: 'UNAUTHORIZED', message: 'Неверный service-key' } }, 401);
      }
      c.set('user', resolved.user);
      c.set('serviceKey', resolved.credential);
      await next();
      return;
    }

    const user = getCurrentUser(c);
    if (!user) {
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'Требуется аутентификация' } }, 401);
    }
    c.set('user', user);
    await next();
  });

  return {
    getCurrentUser,
    requireAuth,
    setSessionCookie,
    setServerUserCookie,
    clearSessionCookie,
  };
}
