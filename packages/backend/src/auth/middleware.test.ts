import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Hono } from 'hono';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { GlobalRole } from '@itphx/synth-shared';
import type { AuthConfig, User } from '@itphx/synth-shared';
import { isSessionCookieSecure, createAuthMiddleware } from './middleware.js';
import { closeTestServer } from '../test-helpers/close-server.js';

// Cookie сессии: `Secure` по умолчанию; отключается только явным opt-out
// `SYNTH_COOKIE_INSECURE=true` (локальная http-разработка).
describe('isSessionCookieSecure', () => {
  it('по умолчанию (пустое окружение) → true', () => {
    expect(isSessionCookieSecure({})).toBe(true);
  });

  it('NODE_ENV=production → true', () => {
    expect(isSessionCookieSecure({ NODE_ENV: 'production' })).toBe(true);
  });

  it('NODE_ENV=development без opt-out → true (Secure по умолчанию)', () => {
    expect(isSessionCookieSecure({ NODE_ENV: 'development' })).toBe(true);
  });

  it('SYNTH_COOKIE_INSECURE=true → false (явный opt-out)', () => {
    expect(isSessionCookieSecure({ SYNTH_COOKIE_INSECURE: 'true' })).toBe(false);
  });

  it('SYNTH_COOKIE_INSECURE=false/иное значение → true', () => {
    expect(isSessionCookieSecure({ SYNTH_COOKIE_INSECURE: 'false' })).toBe(true);
    expect(isSessionCookieSecure({ SYNTH_COOKIE_INSECURE: '1' })).toBe(true);
  });
});

// Ролевые guard'ы: семантика HTTP — нет аутентификации → 401 UNAUTHORIZED,
// аутентифицирован без роли → 403 FORBIDDEN. Проверяем на реальном
// `createAuthMiddleware` (debug-ключи) поверх `attachUser`, как в приложении.
describe('requireAdmin / requirePermission — 401 vs 403', () => {
  const auth = createAuthMiddleware({
    debugMode: true,
    sessionMaxAgeMinutes: 60,
    testUsers: [
      { username: 'admin', apiKey: 'admin-key-123', roles: ['ADMIN'], displayName: 'Admin' },
      { username: 'developer', apiKey: 'user-key-456', roles: ['USER'], displayName: 'Developer' },
      { username: 'lead', apiKey: 'lead-key-789', roles: ['LEAD'], displayName: 'Lead' },
      { username: 'auditor', apiKey: 'auditor-key-012', roles: ['AUDITOR'], displayName: 'Auditor' },
    ],
  });

  const app = new Hono();
  app.use('*', auth.attachUser);
  app.get('/admin', auth.requireAdmin, (c) => c.json({ ok: true }));
  app.get('/permission', auth.requirePermission('ADMIN', 'AUDITOR'), (c) => c.json({ ok: true }));

  const call = (path: string, token?: string): Promise<Response> =>
    Promise.resolve(app.request(path, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }));

  describe('requireAdmin', () => {
    it('без пользователя → 401 UNAUTHORIZED', async () => {
      const res = await call('/admin');
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    });

    it('пользователь без роли ADMIN → 403 FORBIDDEN', async () => {
      const res = await call('/admin', 'user-key-456');
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    });

    it('ADMIN → проходит', async () => {
      const res = await call('/admin', 'admin-key-123');
      expect(res.status).toBe(200);
    });
  });

  describe('requirePermission(ADMIN, AUDITOR)', () => {
    it('без пользователя → 401 UNAUTHORIZED', async () => {
      const res = await call('/permission');
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    });

    it('роль LEAD (не в списке) → 403 FORBIDDEN', async () => {
      const res = await call('/permission', 'lead-key-789');
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    });

    it('роль AUDITOR → проходит', async () => {
      const res = await call('/permission', 'auditor-key-012');
      expect(res.status).toBe(200);
    });
  });
});

// Аудит F5: единый API-ключ (`auth.apiKey`) вне debug/OIDC.
// - неверный ключ (любой длины) → 401 UNAUTHORIZED, без падений;
// - верный ключ → пользователь `api`;
// - роли — только явной настройкой `apiKeyRoles`, по умолчанию USER (не ADMIN).
describe('API Key mode (аудит F5)', () => {
  const API_KEY = 'instance-secret-key';

  const makeApp = (over: Partial<AuthConfig> = {}): Hono => {
    const auth = createAuthMiddleware({
      debugMode: false,
      sessionMaxAgeMinutes: 60,
      apiKey: API_KEY,
      ...over,
    });
    const app = new Hono();
    app.use('*', auth.attachUser);
    app.get('/me', auth.requireAuth, (c) => c.json(c.get('user' as never) as User));
    app.get('/admin', auth.requireAdmin, (c) => c.json({ ok: true }));
    return app;
  };

  const call = (app: Hono, path: string, token?: string): Promise<Response> =>
    Promise.resolve(app.request(path, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }));

  it('верный ключ → пользователь api с ролью USER по умолчанию', async () => {
    const res = await call(makeApp(), '/me', API_KEY);
    expect(res.status).toBe(200);
    const user = (await res.json()) as User;
    expect(user.id).toBe('api');
    expect(user.username).toBe('api');
    expect(user.roles).toEqual([GlobalRole.USER]);
    expect(user.teamRole).toBe(GlobalRole.USER);
  });

  it('по умолчанию api-key НЕ получает ADMIN', async () => {
    const res = await call(makeApp(), '/admin', API_KEY);
    expect(res.status).toBe(403);
  });

  it('неверный ключ одинаковой длины → 401', async () => {
    const res = await call(makeApp(), '/me', 'instance-secret-keY');
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
  });

  it('неверный ключ другой длины → 401 (без падения)', async () => {
    const short = await call(makeApp(), '/me', 'short');
    expect(short.status).toBe(401);
    const long = await call(makeApp(), '/me', `${API_KEY}-extra-longer`);
    expect(long.status).toBe(401);
  });

  it('без заголовка Authorization → 401', async () => {
    const res = await call(makeApp(), '/me');
    expect(res.status).toBe(401);
  });

  it('явная настройка apiKeyRoles: ADMIN,USER → роль и доступ к ADMIN-роуту', async () => {
    const app = makeApp({ apiKeyRoles: [GlobalRole.ADMIN, GlobalRole.USER] });
    const me = await call(app, '/me', API_KEY);
    const user = (await me.json()) as User;
    expect(user.roles).toEqual([GlobalRole.ADMIN, GlobalRole.USER]);
    expect(user.teamRole).toBe(GlobalRole.ADMIN);
    expect((await call(app, '/admin', API_KEY)).status).toBe(200);
  });

  it('явная настройка apiKeyRoles: только USER → ADMIN-роут закрыт', async () => {
    const app = makeApp({ apiKeyRoles: [GlobalRole.USER] });
    expect((await call(app, '/admin', API_KEY)).status).toBe(403);
  });

  it('debug-режим сохраняет роли тестовых пользователей (admin-key-123 → ADMIN)', async () => {
    const auth = createAuthMiddleware({
      debugMode: true,
      sessionMaxAgeMinutes: 60,
      apiKey: API_KEY,
      testUsers: [{ username: 'admin', apiKey: 'admin-key-123', roles: ['ADMIN'], displayName: 'Admin' }],
    });
    const app = new Hono();
    app.use('*', auth.attachUser);
    app.get('/me', auth.requireAuth, (c) => c.json(c.get('user' as never) as User));
    const res = await call(app, '/me', 'admin-key-123');
    const user = (await res.json()) as User;
    expect(user.roles).toEqual(['ADMIN']);
    expect(user.isTestUser).toBe(true);
  });
});

/**
 * ADR-140 Ф2: OIDC-bearer ветка middleware собирает `User` с группами
 * (снимок claim'а IdP, allowlist). Проверяется на живом OIDC-провайдере
 * (discovery + JWKS) — цепочка jose целиком.
 */
describe('OIDC bearer — группы пользователя (ADR-140)', () => {
  let server: Server;
  let issuer: string;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  const CLIENT_ID = 'synth-web';

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const publicJwk = await exportJWK(pair.publicKey);
    const jwks = { keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] };

    server = createServer((req, res) => {
      if (req.url?.startsWith('/.well-known/openid-configuration')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        }));
        return;
      }
      if (req.url === '/jwks') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(jwks));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    issuer = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await closeTestServer(server);
  });

  const mint = (claims: Record<string, unknown>): Promise<string> =>
    new SignJWT({ preferred_username: 'ivan', realm_access: { roles: ['user'] }, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(issuer)
      .setAudience(CLIENT_ID)
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

  const makeApp = (allow: string[], allowedAzp?: string[]): Hono => {
    const auth = createAuthMiddleware({
      debugMode: false,
      sessionMaxAgeMinutes: 60,
      oidc: {
        enabled: true,
        issuer,
        clientId: CLIENT_ID,
        clientSecret: 'secret',
        redirectUri: 'http://localhost:5002/auth/callback',
        groups: { claim: 'groups', allow },
        ...(allowedAzp ? { allowedAzp } : {}),
      },
    });
    const app = new Hono();
    app.use('*', auth.attachUser);
    app.get('/me', auth.requireAuth, (c) => c.json(c.get('user' as never) as User));
    return app;
  };

  it('группы из claim попадают в User', async () => {
    const token = await mint({ groups: ['team-a', 'team-c'] });
    const res = await makeApp(['team-a']).request('/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const user = (await res.json()) as User;
    expect(user.groups).toEqual(['team-a']);
  });

  it('группы вне allowlist отбрасываются', async () => {
    const token = await mint({ groups: ['team-c'] });
    const res = await makeApp(['team-a']).request('/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const user = (await res.json()) as User;
    expect(user.groups).toBeUndefined();
  });

  it('пустой allowlist → групп нет (fail-closed)', async () => {
    const token = await mint({ groups: ['team-a'] });
    const res = await makeApp([]).request('/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const user = (await res.json()) as User;
    expect(user.groups).toBeUndefined();
  });

  /**
   * Аудит раунда 4 §7: отказ по `azp` приходит штатным путём middleware —
   * неаутентифицированный пользователь → `401` (не `500`).
   */
  describe('azp-allowlist (аудит раунда 4 §7)', () => {
    /** Подписать токен с произвольным `aud` (сценарий access_token: `aud=account`). */
    const mintAud = (aud: string, claims: Record<string, unknown>): Promise<string> =>
      new SignJWT({ preferred_username: 'ivan', realm_access: { roles: ['user'] }, ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(issuer)
        .setAudience(aud)
        .setSubject('user-1')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);

    it('чужой azp при aud=account → 401, а не 500', async () => {
      const token = await mintAud('account', { azp: 'other-client' });
      const res = await makeApp([], ['synth-ui', 'synth-cli']).request('/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(401);
    });

    it('azp из allowlist → пользователь аутентифицирован (200)', async () => {
      const token = await mintAud('account', { azp: 'synth-ui' });
      const res = await makeApp([], ['synth-ui', 'synth-cli']).request('/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as User).username).toBe('ivan');
    });

    it('allowlist не задан → чужой azp проходит (поведение прежнее)', async () => {
      const token = await mintAud('account', { azp: 'other-client' });
      const res = await makeApp([]).request('/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
    });
  });
});

// TTL cookie-сессии (`auth.sessionMaxAgeMinutes`): живой геттер, который отдаёт
// резолвер env > runtime > config > default. Правка из админки применяется к
// следующим логинам без рестарта.
describe('TTL сессии: живой геттер getSessionMaxAgeMinutes', () => {
  const API_KEY = 'ttl-key';

  /** Полный `User` для `createSession` (тип требует обязательных полей). */
  const sessionUser: User = {
    id: 'api',
    username: 'api',
    roles: [],
    preferredLanguage: 'ru',
    createdAt: new Date().toISOString(),
    teamRole: 'USER',
    notes: '',
    interviewCompleted: false,
  };

  const makeApp = (getter?: () => number): Hono => {
    const auth = createAuthMiddleware({
      debugMode: false,
      sessionMaxAgeMinutes: 60,
      apiKey: API_KEY,
      ...(getter ? { getSessionMaxAgeMinutes: getter } : {}),
    });
    const app = new Hono();
    app.use('*', auth.attachUser);
    app.get('/login', (c) => {
      const sessionId = auth.createSession(sessionUser);
      auth.setSessionCookie(c, sessionId);
      return c.json({ ok: true });
    });
    return app;
  };

  /** `Max-Age` из заголовка `Set-Cookie` (секунды). */
  const maxAgeOf = (res: Response): number => {
    const header = res.headers.get('set-cookie') ?? '';
    const match = header.match(/Max-Age=(\d+)/i);
    expect(match, `нет Max-Age в "${header}"`).not.toBeNull();
    return Number(match![1]);
  };

  it('без геттера — статическое значение конфига', async () => {
    const res = await makeApp().request('http://localhost/login');
    expect(maxAgeOf(res)).toBe(3600);
  });

  it('значение геттера попадает в cookie', async () => {
    const res = await makeApp(() => 90).request('http://localhost/login');
    expect(maxAgeOf(res)).toBe(90 * 60);
  });

  it('изменение геттера применяется к следующему логину', async () => {
    let ttl = 60;
    const app = makeApp(() => ttl);
    expect(maxAgeOf(await app.request('http://localhost/login'))).toBe(3600);

    ttl = 15;
    expect(maxAgeOf(await app.request('http://localhost/login'))).toBe(900);
  });

  it('невалидное значение геттера — фоллбек на конфиг (cookie не бессрочная)', async () => {
    for (const bad of [0, -30, Number.NaN]) {
      const app = makeApp(() => bad);
      expect(maxAgeOf(await app.request('http://localhost/login')), `bad=${bad}`).toBe(3600);
    }
  });
});

/**
 * B1: серверная сессия (`user_session`) хранит `iat` — время выдачи.
 * Срок проверяется как `now - iat` против **текущего** TTL, поэтому сокращение
 * `auth.sessionMaxAgeMinutes` действует и на уже созданные сессии
 * (паритет со standalone, где `iat` лежит в cookie).
 */
describe('B1: срок серверной сессии (iat) и сокращение TTL', () => {
  const sessionUser: User = {
    id: 'api',
    username: 'api',
    roles: [],
    preferredLanguage: 'ru',
    createdAt: new Date().toISOString(),
    teamRole: 'USER',
    notes: '',
    interviewCompleted: false,
  };

  const BASE_MS = Date.UTC(2026, 10, 29, 12, 0, 0);

  /** Приложение с управляемыми часами и живым TTL (минуты). */
  function makeApp(state: { nowMs: number; ttlMinutes: number }) {
    const auth = createAuthMiddleware({
      debugMode: false,
      sessionMaxAgeMinutes: 60,
      apiKey: 'b1-key',
      getSessionMaxAgeMinutes: () => state.ttlMinutes,
      now: () => state.nowMs,
    });
    const app = new Hono();
    app.use('*', auth.attachUser);
    app.get('/me', (c) => {
      const user = c.get('user' as never) as User | undefined;
      return user ? c.json({ id: user.id }) : c.json({ error: 'unauthorized' }, 401);
    });
    return { app, auth };
  }

  it('сократили TTL → ранее созданная сессия истекла сразу', async () => {
    const state = { nowMs: BASE_MS, ttlMinutes: 60 };
    const { app, auth } = makeApp(state);
    const sessionId = auth.createSession(sessionUser);
    const call = async (): Promise<Response> => app.request('http://localhost/me', {
      headers: { Cookie: `user_session=${sessionId}` },
    });

    expect((await call()).status).toBe(200);

    // Прошло 40 минут — при TTL 60 минут сессия жива.
    state.nowMs = BASE_MS + 40 * 60_000;
    expect((await call()).status).toBe(200);

    // Админка сократила TTL до 30 минут — сессия, выданная 40 минут назад, истекла.
    state.ttlMinutes = 30;
    expect((await call()).status).toBe(401);
  });

  it('рост TTL не продлевает уже созданную сессию (абсолютный expiresAt)', async () => {
    const state = { nowMs: BASE_MS, ttlMinutes: 30 };
    const { app, auth } = makeApp(state);
    const sessionId = auth.createSession(sessionUser);
    const call = async (): Promise<Response> => app.request('http://localhost/me', {
      headers: { Cookie: `user_session=${sessionId}` },
    });

    expect((await call()).status).toBe(200);
    state.nowMs = BASE_MS + 31 * 60_000;
    state.ttlMinutes = 600;
    expect((await call()).status).toBe(401);
  });

  it('истёкшая серверная сессия (expiresAt) → 401', async () => {
    const state = { nowMs: BASE_MS, ttlMinutes: 60 };
    const { app, auth } = makeApp(state);
    const sessionId = auth.createSession(sessionUser);
    state.nowMs = BASE_MS + 61 * 60_000;
    const res = await app.request('http://localhost/me', {
      headers: { Cookie: `user_session=${sessionId}` },
    });
    expect(res.status).toBe(401);
  });
});

/**
 * Refresh-токен IdP хранится в записи сессии и отдаётся узкому аксессору
 * (`getSessionRefreshToken`) — только для best-effort отзыва при выходе.
 *
 * Через `getCurrentUser` (то есть во все API-ответы) он не попадает: сессия
 * возвращает лишь `user`.
 */
describe('createAuthMiddleware: refresh-токен записи сессии', () => {
  const user: User = {
    id: 'u1',
    username: 'ivan',
    roles: ['USER'],
    preferredLanguage: 'ru',
    createdAt: '',
    teamRole: 'USER',
    notes: '',
    interviewCompleted: false,
  };

  const makeAuth = () => createAuthMiddleware({ debugMode: false, sessionMaxAgeMinutes: 60 });

  it('createSession с refreshToken → аксессор возвращает его', () => {
    const auth = makeAuth();
    const id = auth.createSession(user, { refreshToken: 'rt-1' });
    expect(auth.getSessionRefreshToken(id)).toBe('rt-1');
  });

  it('без refreshToken (api-key/спа-логин) → undefined', () => {
    const auth = makeAuth();
    const id = auth.createSession(user);
    expect(auth.getSessionRefreshToken(id)).toBeUndefined();
  });

  it('неизвестная сессия → undefined (после удаления токена тоже нет)', async () => {
    const auth = makeAuth();
    const id = auth.createSession(user, { refreshToken: 'rt-2' });
    expect(auth.getSessionRefreshToken('unknown')).toBeUndefined();

    // Удаление записи (logout) убирает и токен из памяти.
    const app = new Hono();
    app.post('/logout', (c) => {
      auth.deleteSessionCookie(c, id);
      return c.body(null, 204);
    });
    const res = await app.request('/logout', { method: 'POST' });
    expect(res.status).toBe(204);
    expect(auth.getSessionRefreshToken(id)).toBeUndefined();
  });

  it('getCurrentUser отдаёт пользователя без токенов', async () => {
    const auth = makeAuth();
    const id = auth.createSession(user, { refreshToken: 'rt-3' });
    const app = new Hono();
    app.get('/me', async (c) => c.json({ user: await auth.getCurrentUser(c) }));

    const res = await app.request('/me', { headers: { Cookie: `user_session=${id}` } });
    const body = (await res.json()) as { user: Record<string, unknown> };
    expect(body.user.username).toBe('ivan');
    expect(body.user).not.toHaveProperty('refreshToken');
    expect(JSON.stringify(body)).not.toContain('rt-3');
  });
});
