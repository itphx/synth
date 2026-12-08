import type { AuthConfig, User } from '@itphx/synth-shared';
import { isServiceKeySecret } from '@itphx/synth-core';
import type { ServiceKeyCredential } from '@itphx/synth-core';
import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { t } from '../lib/i18n.js';
import { createLazyOidcClient, oidcUserToUser } from './oidc.js';
import { apiKeyEquals, resolveApiKeyRoles } from './api-key.js';

const SESSION_COOKIE = 'user_session';

/**
 * Флаг `Secure` cookie сессии: по умолчанию `true`; локальная http-разработка
 * отключает его явным `SYNTH_COOKIE_INSECURE=true` (небезопасно вне localhost).
 */
export function isSessionCookieSecure(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SYNTH_COOKIE_INSECURE !== 'true';
}

/**
 * ADR-052 (этап I): резолвер service-key (`synth_svc_…`) → синтетический
 * пользователь (RBAC) + контекст (`scopes`/`allowedProjects`/лимит).
 * `null` — секрет неизвестен/отозван/истёк либо резолвер не настроен.
 */
export type ServiceKeyResolver = (
  rawSecret: string,
) => Promise<{ user: User; credential: ServiceKeyCredential } | null>;

/** Конфиг backend-auth: `AuthConfig` + service-key (ADR-052). */
export interface AuthMiddlewareConfig extends AuthConfig {
  resolveServiceKey?: ServiceKeyResolver;
  /**
   * Живой TTL cookie-сессии (минуты): runtime-настройка `auth.sessionMaxAgeMinutes`
   * — приоритет env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` > runtime
   * (`settings.json`/PG) > config.yaml > 1440. Геттер читается на каждую выдачу
   * cookie и на каждое создание серверной сессии, поэтому правка из админки
   * (`PUT /api/v2/settings/auth`) применяется без рестарта.
   *
   * Не задан — используется статическое `sessionMaxAgeMinutes` из конфига
   * (поле `AuthConfig`; база остаётся совместимой). Невалидное значение геттера
   * игнорируется в пользу конфига — fail-closed: cookie не может стать бессрочной.
   */
  getSessionMaxAgeMinutes?: () => number;
  /**
   * Инъекция часов, `epoch ms` (по умолчанию `Date.now`).
   *
   * Тестовый шов B1: срок серверной cookie-сессии (`user_session`) проверяется
   * как `now - iat` против **текущего** TTL — детерминированно, без ожидания
   * реального времени. В проде не задаётся.
   */
  now?: () => number;
}

/**
 * Запись серверной сессии в памяти процесса.
 *
 * `expiresAt` — абсолютный срок, зафиксированный при выдаче (`Max-Age` cookie);
 * `iat` — время выдачи (B1): по нему срок пересчитывается от **текущего** TTL,
 * поэтому сокращение `auth.sessionMaxAgeMinutes` действует и на уже созданные
 * сессии (паритет со standalone, где `iat` лежит в самой cookie).
 */
interface ServerSession {
  user: User;
  expiresAt: number;
  iat: number;
  /**
   * Refresh-токен IdP, полученный при входе (ROPC/code-flow). Живёт **только в
   * памяти** записи сессии и нужен ровно для одного: best-effort отзыва на IdP
   * при `POST /auth/logout` (`OidcClient.revokeRefreshToken`). Наружу не
   * отдаётся ни одним DTO (инвариант 13).
   */
  refreshToken?: string;
}

// In-memory хранилище сессий (для debug mode)
const sessions = new Map<string, ServerSession>();

// Очистка истёкших сессий каждые 5 минут.
//
// Истечение TTL — **не** выход пользователя: сетевого revoke refresh-токена тут
// намеренно нет (могло бы быть десятки запросов к IdP на каждом тике, а IdP
// может быть недоступен). Отзыв делает только явный `POST /auth/logout`; по
// истечении TTL токен умирает на стороне IdP сам (offline/regular session
// timeouts Keycloak — `ssoSessionIdleTimeout`/`offlineSessionIdleTimeout`).
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) {
      sessions.delete(id);
    }
  }
}, 300_000);

function extractBearerToken(h: string | undefined): string | null {
  if (!h) return null;
  if (h.startsWith('Bearer ')) return h.slice(7);
  return null;
}

export function createAuthMiddleware(config: AuthMiddlewareConfig) {
  /** Часы процесса (инъектируемые — для тестов срока сессии, B1). */
  const now = config.now ?? Date.now;
  // Ленивый OIDC-клиент (мемоизация, безопасно при отсутствии oidc — null)
  const getOidcClient = createLazyOidcClient(config.oidc);

  /**
   * Эффективный TTL cookie-сессии (минуты) на текущий вызов.
   *
   * Источник — живой геттер (`auth.sessionMaxAgeMinutes`: env > runtime >
   * config.yaml > 1440); без него — статическое значение конфига. Невалидное
   * значение геттера — фоллбек на конфиг (cookie не должна стать бессрочной).
   */
  const sessionMaxAgeMinutes = (): number => {
    const live = config.getSessionMaxAgeMinutes?.();
    return typeof live === 'number' && Number.isFinite(live) && live >= 1
      ? Math.floor(live)
      : config.sessionMaxAgeMinutes;
  };

  // Cookie сессии — `Secure` по умолчанию; отключается только явным opt-out
  // для локальной http-разработки (`SYNTH_COOKIE_INSECURE=true`).
  const cookieSecure = isSessionCookieSecure();
  if (!cookieSecure) {
    console.warn(
      '[auth] SYNTH_COOKIE_INSECURE=true — cookie сессии устанавливается без флага Secure '
      + '(допустимо только для локальной http-разработки)',
    );
  }

  /**
   * ADR-052: машинная аутентификация по service-key. Распознаётся по префиксу
   * секрета `synth_svc_`; резолвер асинхронный (стор + touch `lastUsedAt`),
   * поэтому ветка живёт в middleware, а не в синхронном `getCurrentUser`.
   */
  const resolveServiceKey = async (
    c: { req: { header(name: string): string | undefined } },
  ): Promise<{ user: User; credential: ServiceKeyCredential } | null> => {
    if (!config.resolveServiceKey) return null;
    const token = extractBearerToken(c.req.header('Authorization'));
    if (!token || !isServiceKeySecret(token)) return null;
    return config.resolveServiceKey(token);
  };

  // Определить пользователя из запроса
  const getCurrentUser = async (c: { req: { header(name: string): string | undefined } }): Promise<User | null> => {
    // 0. ADR-052: service-key — синтетический пользователь ключа.
    const serviceAuth = await resolveServiceKey(c);
    if (serviceAuth) return serviceAuth.user;

    // 1. Cookie-сессия
    const sessionId = typeof getCookie === 'function'
      ? getCookie(c as Parameters<typeof getCookie>[0], SESSION_COOKIE)
      : undefined;
    if (sessionId) {
      const session = sessions.get(sessionId);
      if (session) {
        const ts = now();
        // B1: срок = и абсолютный `expiresAt` (выданный Max-Age), и возраст от
        // `iat` против **текущего** TTL: сократили TTL в админке — сессия
        // истекает сразу, увеличили — она всё равно не продлевается.
        const ageExceeded = ts - session.iat > sessionMaxAgeMinutes() * 60_000;
        if (session.expiresAt > ts && !ageExceeded) return session.user;
      }
    }

    // 2. Debug mode — test_users
    if (config.debugMode) {
      const apiKey = extractBearerToken(c.req.header('Authorization'));
      if (apiKey) {
        const testUser = config.testUsers?.find((u) => u.apiKey === apiKey);
        if (testUser) {
          return {
            id: testUser.username,
            username: testUser.username,
            roles: testUser.roles,
            preferredLanguage: 'ru',
            createdAt: '',
            teamRole: testUser.roles[0] || 'USER',
            notes: '',
            interviewCompleted: false,
            isTestUser: true,
          };
        }
      }
    }

    // 3. OIDC JWT
    if (config.oidc?.enabled) {
      const token = extractBearerToken(c.req.header('Authorization'));
      if (token) {
        const client = getOidcClient();
        if (client) {
          try {
            const oidcUser = await client.verifyToken(token);
            // ADR-140: группы пользователя — снимок claim'а IdP (allowlist);
            // `oidcUserToUser` переносит их в `User` только при непустом списке.
            return oidcUserToUser(oidcUser);
          } catch {
            // Некорректный/истёкший JWT — пользователь не аутентифицирован
            return null;
          }
        }
      }
    }

    // 4. API Key mode (продакшен без OIDC)
    if (!config.debugMode && !config.oidc?.enabled && config.apiKey) {
      const apiKey = extractBearerToken(c.req.header('Authorization'));
      // Постоянное по времени сравнение (аудит F5): неверный/пустой ключ → не
      // аутентифицирован; роли — из явной настройки, по умолчанию USER.
      if (apiKeyEquals(apiKey, config.apiKey)) {
        const roles = resolveApiKeyRoles(config.apiKeyRoles);
        return {
          id: 'api',
          username: 'api',
          roles,
          preferredLanguage: 'ru',
          createdAt: '',
          teamRole: roles[0] ?? 'USER',
          notes: '',
          interviewCompleted: false,
        };
      }
    }

    return null;
  };

  // Middleware: прикрепить пользователя к контексту (без ошибки)
  const attachUser = createMiddleware(async (c, next) => {
    // ADR-052: service-key несёт и пользователя, и контекст (scopes/проекция).
    const serviceAuth = await resolveServiceKey(c);
    if (serviceAuth) {
      c.set('user', serviceAuth.user);
      c.set('serviceKey', serviceAuth.credential);
      await next();
      return;
    }
    const user = await getCurrentUser(c);
    if (user) c.set('user', user);
    await next();
  });

  // Middleware: требовать аутентификации
  const requireAuth = createMiddleware(async (c, next) => {
    // attachUser уже мог установить пользователя (в т.ч. service-key).
    if (c.get('user')) {
      await next();
      return;
    }
    const serviceAuth = await resolveServiceKey(c);
    if (serviceAuth) {
      c.set('user', serviceAuth.user);
      c.set('serviceKey', serviceAuth.credential);
      await next();
      return;
    }
    const user = await getCurrentUser(c);
    if (!user) {
      return c.json({ error: { code: 'UNAUTHORIZED', message: t('auth.unauthorized', undefined, c) } }, 401);
    }
    c.set('user', user);
    await next();
  });

  /**
   * Семантика HTTP для ролевых guard'ов (`requireAdmin`/`requirePermission`):
   * нет аутентификации → `401 UNAUTHORIZED`; аутентифицирован, но роли не хватает
   * → `403 FORBIDDEN`. Возвращает готовый 401-ответ, если пользователя в контексте
   * нет (иначе `null`). Раньше оба случая склеивались в 403, и анонимный запрос к
   * ADMIN-роуту получал 403 вместо 401.
   */
  const ensureAuthenticated = (c: Context): Response | null => {
    if (c.get('user')) return null;
    return c.json({ error: { code: 'UNAUTHORIZED', message: t('auth.unauthorized', undefined, c) } }, 401);
  };

  // Middleware: требовать роль ADMIN
  const requireAdmin = createMiddleware(async (c, next) => {
    const unauthenticated = ensureAuthenticated(c);
    if (unauthenticated) return unauthenticated;
    const user = c.get('user') as User;
    if (!user.roles.includes('ADMIN')) {
      return c.json({ error: { code: 'FORBIDDEN', message: t('auth.forbidden', undefined, c) } }, 403);
    }
    await next();
  });

  /**
   * Проверка любой из глобальных ролей без прерывания запроса (для условий,
   * зависящих от тела/данных: project MCP — owner проекта или LEAD/ADMIN).
   * Имена ролей централизованы здесь, в роутерах не хардкодятся.
   */
  const hasRole = (c: { get(key: 'user'): unknown }, ...roles: string[]): boolean => {
    const user = c.get('user') as User | undefined;
    return !!user && roles.some((r) => user.roles.includes(r));
  };

  /**
   * Проверка роли ADMIN без прерывания запроса — для условий, зависящих от тела
   * (например, `stdio`-MCP только admin, HTTP — любой пользователь). Делегирует
   * `hasRole`, чтобы имя роли `ADMIN` было в одном месте.
   */
  const isAdmin = (c: { get(key: 'user'): unknown }): boolean => hasRole(c, 'ADMIN');

  // Middleware: требовать одну из указанных ролей (например, ADMIN/AUDITOR)
  const requirePermission = (...roles: string[]) => createMiddleware(async (c, next) => {
    const unauthenticated = ensureAuthenticated(c);
    if (unauthenticated) return unauthenticated;
    const user = c.get('user') as User;
    if (!roles.some((r) => user.roles.includes(r))) {
      return c.json({ error: { code: 'FORBIDDEN', message: t('auth.forbidden', undefined, c) } }, 403);
    }
    await next();
  });

  // Создать cookie-сессию. `opts.refreshToken` — токен IdP для best-effort
  // отзыва при выходе (см. `ServerSession.refreshToken`); не задан — отзывать
  // нечего (api-key/спа-логин без IdP).
  const createSession = (user: User, opts: { refreshToken?: string } = {}): string => {
    const sessionId = crypto.randomUUID();
    const issuedAt = now();
    sessions.set(sessionId, {
      user,
      expiresAt: issuedAt + sessionMaxAgeMinutes() * 60_000,
      iat: issuedAt,
      ...(opts.refreshToken ? { refreshToken: opts.refreshToken } : {}),
    });
    return sessionId;
  };

  /**
   * Refresh-токен записи сессии — **только для отзыва при выходе**.
   *
   * Отдельный узкий аксессор, чтобы токен не уходил в DTO: значение читает
   * только `POST /auth/logout`.
   */
  const getSessionRefreshToken = (sessionId: string): string | undefined =>
    sessions.get(sessionId)?.refreshToken;

  // Удалить сессию
  const deleteSessionCookie = (c: Parameters<typeof deleteCookie>[0], sessionId: string): void => {
    sessions.delete(sessionId);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
  };

  // Установить cookie сессии в ответе
  const setSessionCookie = (c: Parameters<typeof setCookie>[0], sessionId: string): void => {
    setCookie(c, SESSION_COOKIE, sessionId, {
      path: '/',
      httpOnly: true,
      secure: cookieSecure,
      sameSite: 'Lax',
      maxAge: sessionMaxAgeMinutes() * 60,
    });
  };

  return {
    getCurrentUser,
    attachUser,
    requireAuth,
    requireAdmin,
    requirePermission,
    isAdmin,
    hasRole,
    createSession,
    getSessionRefreshToken,
    setSessionCookie,
    deleteSessionCookie,
  };
}

/**
 * B1: пришла ли cookie-сессия backend (`user_session`).
 *
 * Долгоживущие каналы (WS/SSE) переаутентифицируют **только** её: Bearer
 * api-key/service-key срока жизни не имеет и закрытию по TTL не подлежит.
 */
export function hasSessionCookie(cookieHeader: string | undefined): boolean {
  if (typeof cookieHeader !== 'string') return false;
  return new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=`).test(cookieHeader);
}

export type AuthKit = ReturnType<typeof createAuthMiddleware>;
