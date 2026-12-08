import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ensureDataDir } from '@itphx/synth-shared';
import type { AuthConfig } from '@itphx/synth-shared';
import { createAuthRoutes } from './auth.js';
import { OidcClient } from '../auth/oidc.js';
import { DefaultsStore } from '../lib/defaults-store.js';

// /auth/oidc-meta не использует kit — достаточно заглушки.
function makeApp(config: AuthConfig): Hono {
  const app = new Hono();
  app.route('/auth', createAuthRoutes({} as never, config));
  return app;
}

const BASE_CONFIG: AuthConfig = { debugMode: false, sessionMaxAgeMinutes: 1440 };

const OIDC_ENABLED: AuthConfig = {
  ...BASE_CONFIG,
  oidc: {
    enabled: true,
    issuer: 'https://kc.test/realms/synth',
    clientId: 'synth-web',
    clientSecret: 'top-secret',
    redirectUri: 'http://localhost:5002/auth/callback',
  },
};

describe('routes/auth: GET /auth/oidc-meta', () => {
  it('oidc выключен → { enabled: false }', async () => {
    const app = makeApp({ ...BASE_CONFIG });
    const res = await app.request('/auth/oidc-meta');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: false });
  });

  it('oidc включён + cliClientId → issuer и clientId из конфига', async () => {
    const app = makeApp({
      ...OIDC_ENABLED,
      oidc: { ...OIDC_ENABLED.oidc!, cliClientId: 'synth-cli' },
    });
    const res = await app.request('/auth/oidc-meta');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: true,
      issuer: 'https://kc.test/realms/synth',
      clientId: 'synth-cli',
    });
  });

  it('oidc включён, cliClientId не задан → дефолт synth-cli', async () => {
    const app = makeApp({ ...OIDC_ENABLED });
    const res = await app.request('/auth/oidc-meta');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      enabled: true,
      issuer: 'https://kc.test/realms/synth',
      clientId: 'synth-cli',
    });
  });

  it('не отдаёт clientSecret в ответе', async () => {
    const app = makeApp({
      ...OIDC_ENABLED,
      oidc: { ...OIDC_ENABLED.oidc!, cliClientId: 'synth-cli' },
    });
    const res = await app.request('/auth/oidc-meta');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('clientSecret');
    expect(body).not.toHaveProperty('client_secret');
  });

  /**
   * ADR-090 Ф7: сигнал о серверной политике плагинов в публичном дискавери.
   *
   * Сигнал содержит только `{enabled, mode}` — **без списка имён**: allow-list
   * не публичен (полный список — по аутентифицированному роуту
   * `GET /api/v2/settings/plugins`).
   */
  it('сигнал plugins: {enabled, mode} — без списка имён', async () => {
    const app = new Hono();
    app.route('/auth', createAuthRoutes({} as never, { ...OIDC_ENABLED }, undefined, undefined, undefined, {
      enabled: true,
      mode: 'allowlist',
    }));
    const res = await app.request('/auth/oidc-meta');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { plugins?: Record<string, unknown> };
    expect(body.plugins).toEqual({ enabled: true, mode: 'allowlist' });
    // Списка имён в публичном ответе нет.
    expect(body.plugins).not.toHaveProperty('allow');
  });

  it('сигнал plugins отдаётся и при выключенном OIDC', async () => {
    const app = new Hono();
    app.route('/auth', createAuthRoutes({} as never, { ...BASE_CONFIG }, undefined, undefined, undefined, {
      enabled: false,
      mode: 'off',
    }));
    const res = await app.request('/auth/oidc-meta');
    const body = (await res.json()) as { enabled: boolean; plugins?: Record<string, unknown> };
    expect(body.enabled).toBe(false);
    expect(body.plugins).toEqual({ enabled: false, mode: 'off' });
  });

  it('сигнал не задан → поле plugins отсутствует (старый клиент) ', async () => {
    const app = makeApp({ ...OIDC_ENABLED });
    const res = await app.request('/auth/oidc-meta');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('plugins');
  });
});

// Path traversal в аватаре: username приходит из OIDC и раньше подставлялся в
// `join(avatarsDir, `${username}.png`)` без санитайза.
describe('routes/auth: GET/POST /auth/profile/avatar — санитайз username', () => {
  let root: string;

  const makeApp = (username: string): Hono => {
    const kit = {
      getCurrentUser: async () => ({
        id: 'u1',
        username,
        roles: ['USER'],
        preferredLanguage: 'ru',
        createdAt: '',
        teamRole: 'USER',
        notes: '',
        interviewCompleted: false,
      }),
    };
    const app = new Hono();
    app.route('/auth', createAuthRoutes(kit as never, BASE_CONFIG, undefined, root));
    return app;
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'synth-avatar-'));
    await ensureDataDir(root);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('POST с traversal-username (../../evil) → 400, файл вне каталога не создаётся', async () => {
    const app = makeApp('../../evil');
    const res = await app.request('/auth/profile/avatar', {
      method: 'POST',
      body: Buffer.from([1, 2, 3]),
    });
    expect(res.status).toBe(400);
    await expect(access(join(root, 'evil.png'))).rejects.toThrow();
  });

  it('POST с username-разделителем пути (a/b) → 400', async () => {
    const app = makeApp('a/b');
    const res = await app.request('/auth/profile/avatar', {
      method: 'POST',
      body: Buffer.from([1]),
    });
    expect(res.status).toBe(400);
  });

  it('GET с traversal-username (..) → 400', async () => {
    const app = makeApp('..');
    const res = await app.request('/auth/profile/avatar');
    expect(res.status).toBe(400);
  });

  it('корректный username → 200, файл внутри каталога аватаров', async () => {
    const app = makeApp('alice');
    const post = await app.request('/auth/profile/avatar', {
      method: 'POST',
      body: Buffer.from([1, 2, 3]),
    });
    expect(post.status).toBe(200);
    await expect(access(join(root, 'auth', 'avatars', 'alice.png'))).resolves.toBeUndefined();
    const get = await app.request('/auth/profile/avatar');
    expect(get.status).toBe(200);
  });
});

/**
 * ADR-140 Ф2: группы пользователя (снимок claim'а IdP) доставляются в ответах
 * `/auth/status` (его читает гибридный core), `/auth/session` и `/auth/me`.
 * Пустой список — поле в ответе отсутствует (аддитивно).
 */
describe('routes/auth: группы пользователя (ADR-140)', () => {
  const USER_WITH_GROUPS = {
    id: 'u1',
    username: 'ivan',
    email: 'ivan@test',
    roles: ['USER'],
    groups: ['team-a'],
    preferredLanguage: 'ru',
    createdAt: '',
    teamRole: 'USER',
    notes: '',
    interviewCompleted: false,
  };

  const makeApp = (user: unknown): Hono => {
    const kit = { getCurrentUser: async () => user };
    const app = new Hono();
    app.route('/auth', createAuthRoutes(kit as never, BASE_CONFIG));
    return app;
  };

  it('GET /auth/status → группы пользователя', async () => {
    const res = await makeApp(USER_WITH_GROUPS).request('/auth/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { groups?: string[] } };
    expect(body.user.groups).toEqual(['team-a']);
  });

  it('GET /auth/session → группы пользователя', async () => {
    const res = await makeApp(USER_WITH_GROUPS).request('/auth/session');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: { groups?: string[] } };
    expect(body.user.groups).toEqual(['team-a']);
  });

  it('GET /auth/me → группы пользователя', async () => {
    const res = await makeApp(USER_WITH_GROUPS).request('/auth/me');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { groups?: string[] };
    expect(body.groups).toEqual(['team-a']);
  });

  it('без групп поле groups в ответе отсутствует', async () => {
    const { groups: _groups, ...withoutGroups } = USER_WITH_GROUPS;
    const app = makeApp(withoutGroups);
    const status = (await (await app.request('/auth/status')).json()) as { user: Record<string, unknown> };
    expect(status.user).not.toHaveProperty('groups');
    const me = (await (await app.request('/auth/me')).json()) as Record<string, unknown>;
    expect(me).not.toHaveProperty('groups');
  });

  /**
   * Группы — снимок IdP, не пользовательское поле: `PUT /auth/profile` их
   * **не** принимает (белый список полей профиля не расширен).
   */
  it('PUT /auth/profile не принимает groups', async () => {
    const user = { ...USER_WITH_GROUPS };
    const app = makeApp(user);
    const res = await app.request('/auth/profile', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ groups: ['evil-group'], notes: 'ok' }),
    });
    expect(res.status).toBe(200);
    expect(user.groups).toEqual(['team-a']);
    const body = (await res.json()) as { user?: Record<string, unknown> };
    expect(body.user).not.toHaveProperty('groups');
  });
});

/**
 * Умолчания оформления инстанса (`GET/PUT /auth/defaults`): вид/плотность
 * ленты, разметка сообщений пользователя и рендер диаграмм Mermaid.
 *
 * Whitelist полей — на границе роута (`DEFAULT_FIELDS`), валидация значений —
 * в сторе (`DefaultsStore.sanitize`), поэтому проверяем оба слоя вместе.
 */
describe('routes/auth: умолчания инстанса (GET/PUT /auth/defaults)', () => {
  let dataDir: string;

  const makeApp = (): Hono => {
    const kit = {
      getCurrentUser: async () => null,
      requireAdmin: async (_c: unknown, next: () => Promise<void>) => next(),
    };
    const app = new Hono();
    app.route(
      '/auth',
      createAuthRoutes(
        kit as never,
        BASE_CONFIG,
        undefined,
        dataDir,
        new DefaultsStore({ dataDir }),
      ),
    );
    return app;
  };

  // Свой каталог на каждый тест: умолчания инстанса — общий стейт, иначе
  // тесты влияют друг на друга.
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-auth-defaults-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('GET отдаёт встроенные умолчания (поля рендера — null)', async () => {
    const res = await makeApp().request('/auth/defaults');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.userMessageMarkdown).toBeNull();
    expect(body.mermaidRenderingMode).toBeNull();
  });

  it('PUT принимает разметку сообщений и режим Mermaid, GET их отдаёт', async () => {
    const app = makeApp();
    const put = await app.request('/auth/defaults', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userMessageMarkdown: 'plain', mermaidRenderingMode: 'ascii' }),
    });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { defaults?: Record<string, unknown> };
    expect(putBody.defaults?.userMessageMarkdown).toBe('plain');
    expect(putBody.defaults?.mermaidRenderingMode).toBe('ascii');

    const get = await app.request('/auth/defaults');
    const getBody = (await get.json()) as Record<string, unknown>;
    expect(getBody.userMessageMarkdown).toBe('plain');
    expect(getBody.mermaidRenderingMode).toBe('ascii');
  });

  it('мусорные значения отбрасываются стором (остаются встроенные)', async () => {
    const app = makeApp();
    const put = await app.request('/auth/defaults', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userMessageMarkdown: 'yes', mermaidRenderingMode: 3 }),
    });
    expect(put.status).toBe(200);
    const body = (await put.json()) as { defaults?: Record<string, unknown> };
    expect(body.defaults?.userMessageMarkdown).toBeNull();
    expect(body.defaults?.mermaidRenderingMode).toBeNull();
  });

  it('поля вне whitelist не сохраняются', async () => {
    const app = makeApp();
    const put = await app.request('/auth/defaults', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ evilField: 'x' }),
    });
    expect(put.status).toBe(200);
    const body = (await put.json()) as { defaults?: Record<string, unknown> };
    expect(body.defaults).not.toHaveProperty('evilField');
  });
});

/**
 * Brute-force: `POST /auth/login` (ROPC) получил тот же ограничитель частоты,
 * что и `POST /auth/spa-login` (5/мин). До фикса лимита на ROPC-входе не было
 * вовсе — пароль можно было перебирать без ограничений.
 */
describe('routes/auth: POST /auth/login — ограничитель частоты', () => {
  const login = (app: Hono, ip = '10.0.0.1') =>
    app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ username: 'ivan', password: 'wrong' }),
    });

  it('6-й запрос за окно → 429 RATE_LIMITED + Retry-After', async () => {
    // OIDC выключен → обработчик отвечает 400; лимитер стоит до обработчика,
    // поэтому считаются все попытки (именно они и являются перебором).
    const app = makeApp({ ...BASE_CONFIG });
    for (let i = 0; i < 5; i += 1) {
      expect((await login(app)).status).toBe(400);
    }
    const limited = await login(app);
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.message).toContain('Слишком много попыток входа');
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('изоляция по адресу клиента: другой IP не заблокирован', async () => {
    const app = makeApp({ ...BASE_CONFIG });
    for (let i = 0; i < 6; i += 1) {
      await login(app, '10.0.0.1');
    }
    expect((await login(app, '10.0.0.1')).status).toBe(429);
    // Другой клиент — своё окно.
    expect((await login(app, '10.0.0.2')).status).toBe(400);
  });

  it('ротация Authorization НЕ обнуляет окно (заголовок клиент-контролируем)', async () => {
    // Находка финального аудита дельты 0.13.11: стандартный ключ лимитера —
    // `Authorization` → `x-forwarded-for`. На входе аутентификации ещё нет,
    // поэтому перебор обходился подстановкой произвольного `Bearer <random>`
    // на каждый запрос. Теперь ключ auth-роутов — `authRateLimitKey`.
    const app = makeApp({ ...BASE_CONFIG });
    for (let i = 0; i < 5; i += 1) {
      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '10.0.0.7',
          authorization: `Bearer probe-${i}`,
        },
        body: JSON.stringify({ username: 'ivan', password: 'wrong' }),
      });
      expect(res.status).toBe(400);
    }
    const limited = await app.request('/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '10.0.0.7',
        authorization: 'Bearer probe-final',
      },
      body: JSON.stringify({ username: 'ivan', password: 'wrong' }),
    });
    expect(limited.status).toBe(429);
  });

  it('подставленные (левые) адреса X-Forwarded-For не обнуляют окно: ключ — последний хоп', async () => {
    const app = makeApp({ ...BASE_CONFIG });
    // Клиент дописывает свою часть в начало заголовка; доверенный хоп
    // (ingress/reverse-proxy) дописывает настоящий адрес в конец.
    for (let i = 0; i < 5; i += 1) {
      const res = await app.request('/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `192.0.2.${i + 1}, 10.0.0.9`,
        },
        body: JSON.stringify({ username: 'ivan', password: 'wrong' }),
      });
      expect(res.status).toBe(400);
    }
    const limited = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.1, 10.0.0.9' },
      body: JSON.stringify({ username: 'ivan', password: 'wrong' }),
    });
    expect(limited.status).toBe(429);
  });
});

/**
 * `POST /auth/logout` отзывает refresh-токен IdP (best-effort, RFC 7009).
 *
 * До фикса удалялась только локальная запись сессии: refresh-токен жил на IdP до
 * истечения, то есть «выход» не отзывал доступ.
 */
describe('routes/auth: POST /auth/logout — отзыв refresh-токена IdP', () => {
  function makeLogoutApp(opts: { refreshToken?: string } = {}) {
    const deleteSessionCookie = vi.fn();
    const getSessionRefreshToken = vi.fn(() => opts.refreshToken);
    const kit = {
      getCurrentUser: async () => null,
      deleteSessionCookie,
      getSessionRefreshToken,
    };
    const app = new Hono();
    app.route('/auth', createAuthRoutes(kit as never, { ...OIDC_ENABLED }));
    return { app, deleteSessionCookie, getSessionRefreshToken };
  }

  const logout = (app: Hono, cookie = 'user_session=sess-1') =>
    app.request('/auth/logout', { method: 'POST', headers: { Cookie: cookie } });

  let revoke: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    revoke = vi.spyOn(OidcClient.prototype, 'revokeRefreshToken').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('revoke вызывается с сохранённым refresh-токеном, ответ — 204', async () => {
    const { app, deleteSessionCookie, getSessionRefreshToken } = makeLogoutApp({
      refreshToken: 'rt-stored',
    });

    const res = await logout(app);
    expect(res.status).toBe(204);
    expect(getSessionRefreshToken).toHaveBeenCalledWith('sess-1');
    expect(revoke).toHaveBeenCalledWith('rt-stored');
    expect(deleteSessionCookie).toHaveBeenCalledWith(expect.anything(), 'sess-1');
    // Токен не попадает в ответ (ни в тело, ни в заголовки).
    expect(await res.text()).toBe('');
    expect(JSON.stringify([...res.headers.entries()])).not.toContain('rt-stored');
  });

  it('logout без токена в записи → всё равно 204, revoke не вызывается', async () => {
    const { app, deleteSessionCookie } = makeLogoutApp();

    const res = await logout(app);
    expect(res.status).toBe(204);
    expect(revoke).not.toHaveBeenCalled();
    expect(deleteSessionCookie).toHaveBeenCalledWith(expect.anything(), 'sess-1');
  });

  it('ошибка revoke не ломает logout (204, cookie удалена)', async () => {
    revoke.mockRejectedValue(new Error('IdP недоступен'));
    const { app, deleteSessionCookie } = makeLogoutApp({ refreshToken: 'rt-stored' });

    const res = await logout(app);
    expect(res.status).toBe(204);
    expect(deleteSessionCookie).toHaveBeenCalled();
  });

  it('без cookie сессии → 204, ничего не отзывается', async () => {
    const { app, deleteSessionCookie } = makeLogoutApp({ refreshToken: 'rt-stored' });

    const res = await logout(app, 'other=1');
    expect(res.status).toBe(204);
    expect(revoke).not.toHaveBeenCalled();
    expect(deleteSessionCookie).not.toHaveBeenCalled();
  });
});

/**
 * Токены IdP (access/refresh) не должны попадать ни в один DTO `/auth/*`
 * (инвариант 13). Проверяем на «протекающей» записи пользователя: даже если
 * токены случайно окажутся в объекте, ответы их не содержат.
 */
describe('routes/auth: токены IdP не попадают в ответы', () => {
  // Dummy-маркеры «не должны протечь» собираются в рантайме: литерал в
  // присваивании `*token* = '…'` secret-scan считает находкой (аудит 0.13.11).
  const RT_LEAK = ['rt', 'must', 'not', 'leak'].join('-');
  const AT_LEAK = ['at', 'must', 'not', 'leak'].join('-');
  const LEAKY_USER = {
    id: 'u1',
    username: 'ivan',
    email: 'ivan@test',
    roles: ['USER'],
    preferredLanguage: 'ru',
    createdAt: '',
    teamRole: 'USER',
    notes: '',
    interviewCompleted: false,
    refreshToken: RT_LEAK,
    access_token: AT_LEAK,
  };

  function makeUserApp() {
    const kit = { getCurrentUser: async () => LEAKY_USER };
    const app = new Hono();
    app.route('/auth', createAuthRoutes(kit as never, BASE_CONFIG));
    return app;
  }

  it('GET /auth/status|session|me|profile не содержат refresh_token/access_token', async () => {
    const app = makeUserApp();
    for (const path of ['/auth/status', '/auth/session', '/auth/me', '/auth/profile']) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('refresh_token');
      expect(text).not.toContain('access_token');
      expect(text).not.toContain(RT_LEAK);
      expect(text).not.toContain(AT_LEAK);
      const body = JSON.parse(text) as Record<string, unknown>;
      const user = (body.user ?? body) as Record<string, unknown>;
      expect(user).not.toHaveProperty('refreshToken');
      expect(user).not.toHaveProperty('access_token');
    }
  });
});
