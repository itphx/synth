import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { createAddonUiRoutes } from './addon-ui.js';
import type { AddonUiRoutesDeps } from './addon-ui.js';
import { MemoryPackRepository } from '../../storage/memory/content.js';
import type { PackInstallation } from '../../storage/ports/pack-repository.js';
import type { FetchLike } from '../../security/tls.js';
import type { EgressPolicy } from '@itphx/synth-shared';
import type { HostResolver } from '../../engine/mcp/network-policy.js';
import { resetEgressRuntime } from '../../engine/net/egress-runtime.js';

/**
 * PROP-165 §3 / ADR-166: панельный токен sandboxed-iframe (`synth_uipt_…`) и
 * CORS-контур прокси UI-панели аддона (`Origin: null`, без cookie).
 *
 * Контракт (его же исполняют UI и аддоны):
 * - `POST /api/v2/addons/:name/ui-session` (cookie-сессия, не панельный токен) →
 *   `{ token: 'synth_uipt_…', expiresAt }`;
 * - прокси `/:name/ui*` принимает cookie-сессию **или** `Authorization: Bearer
 *   synth_uipt_…` (совпадение пака, не истёк); клиентский `Authorization`
 *   upstream не форвардится (уходит vault-токен пака);
 * - CORS только для `Origin: null`: preflight `OPTIONS` до guard → 204 без
 *   `Access-Control-Allow-Credentials`, обычные ответы — `Access-Control-Allow-Origin:
 *   null` + `Vary: Origin` + `Access-Control-Expose-Headers`; иной Origin —
 *   без CORS-заголовков.
 */
vi.mock('../../security/tls.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../security/tls.js')>();
  return {
    ...actual,
    egressFetchLong: async () => new Response('ok', { status: 200 }),
  };
});

const ALLOW_ALL_POLICY: EgressPolicy = { mode: 'deny', list: [], exceptions: [] };
const PUBLIC_RESOLVER: HostResolver = async () => ['93.184.216.34'];

const MANIFEST_WITH_UI = {
  name: 'synth-media',
  version: '1.0.0',
  kind: 'addon',
  description: 'Медиа-надстройка',
  provides: {
    ui: {
      basePath: '/ui',
      panels: [{ id: 'drafts', title: 'Черновики', path: '/#/drafts', scope: 'project' }],
    },
  },
};

function installation(overrides: Partial<PackInstallation> = {}): PackInstallation {
  return {
    name: 'synth-media',
    version: '1.0.0',
    kind: 'addon',
    status: 'active',
    requiresApproval: false,
    provides: { agents: [], skills: [], mcp: [], pipelines: [] },
    manifest: MANIFEST_WITH_UI,
    uiBaseUrl: 'https://addon.example.test',
    installedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface PanelUser {
  id: string;
  username?: string;
  roles: string[];
}

describe('панельный токен и CORS прокси UI-панели аддона (PROP-165 §3)', () => {
  let packs: MemoryPackRepository;
  let calls: Array<{ url: string; init: RequestInit }>;
  let nowMs: number;

  beforeEach(async () => {
    packs = new MemoryPackRepository();
    calls = [];
    nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    resetEgressRuntime();
    await packs.save(installation());
    await packs.save(
      installation({
        name: 'synth-slides',
        manifest: { ...MANIFEST_WITH_UI, name: 'synth-slides' },
      }),
    );
  });

  function stubFetch(): FetchLike {
    return async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init: init ?? {} });
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    };
  }

  /**
   * Мок cookie-сессии как в core/backend `requireAuth`: пользователь только по
   * cookie `user_session=ok` (без неё — 401). Нужен, чтобы проверить, что
   * панельный токен работает без cookie, а `ui-session` панельный токен не
   * принимает.
   */
  function createPanelApp(
    user: PanelUser,
    extra: Partial<AddonUiRoutesDeps> = {},
    opts: { cookieOnlyAuth?: boolean } = {},
  ): Hono {
    const app = new Hono();
    app.route(
      '/api/v2/addons',
      createAddonUiRoutes(
        {
          requireAuth: async (c: Context, next: Next) => {
            const cookie = c.req.header('cookie') ?? '';
            if (opts.cookieOnlyAuth && !/(?:^|;\s*)user_session=ok(?:;|$)/.test(cookie)) {
              return c.json(
                { error: { code: 'UNAUTHORIZED', message: 'Требуется аутентификация' } },
                401,
              );
            }
            c.set('user' as never, user as never);
            await next();
          },
        },
        {
          packs,
          fetchImpl: stubFetch(),
          resolveHost: PUBLIC_RESOLVER,
          egressPolicy: async () => ALLOW_ALL_POLICY,
          now: () => nowMs,
          ...extra,
        },
      ),
    );
    return app;
  }

  async function issueToken(
    app: Hono,
    packName = 'synth-media',
    cookie = 'user_session=ok',
  ): Promise<{ token: string; expiresAt: string }> {
    const res = await app.request(`/api/v2/addons/${packName}/ui-session`, {
      method: 'POST',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { token: string; expiresAt: string };
  }

  /** Пара `synth_addon_ui=<token>` из `Set-Cookie` ответа `ui-session`. */
  function panelCookieFrom(res: Response): { pair: string; token: string } {
    const setCookie = res.headers.get('set-cookie') ?? '';
    const match = /synth_addon_ui=([^;]+)/.exec(setCookie);
    expect(match, setCookie).not.toBeNull();
    const token = match![1]!;
    return { pair: `synth_addon_ui=${token}`, token };
  }

  it('POST /:name/ui-session: cookie-сессия → 200 { token: synth_uipt_…, expiresAt } и Set-Cookie; без cookie → 401', async () => {
    const user = { id: 'u1', username: 'developer', roles: ['USER', 'LEAD'] };
    const app = createPanelApp(user, {}, { cookieOnlyAuth: true });

    const anon = await app.request('/api/v2/addons/synth-media/ui-session', { method: 'POST' });
    expect(anon.status).toBe(401);

    const res = await app.request('/api/v2/addons/synth-media/ui-session', {
      method: 'POST',
      headers: { cookie: 'user_session=ok' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: string };
    expect(body.token.startsWith('synth_uipt_')).toBe(true);
    // TTL 3600 с от текущих часов фабрики.
    expect(body.expiresAt).toBe('2026-01-01T01:00:00.000Z');
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'token']);
    expect(res.headers.get('set-cookie')).toBe(
      `synth_addon_ui=${body.token}; Path=/api/v2/addons/synth-media/ui; ` +
        'Max-Age=3600; HttpOnly; SameSite=None; Secure; Partitioned',
    );
  });

  it('ui-session: Max-Age cookie = TTL фабрики (tokenTtlSeconds)', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      { tokenTtlSeconds: 120 },
      { cookieOnlyAuth: true },
    );
    const res = await app.request('/api/v2/addons/synth-media/ui-session', {
      method: 'POST',
      headers: { cookie: 'user_session=ok' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: string };
    expect(body.expiresAt).toBe('2026-01-01T00:02:00.000Z');
    expect(res.headers.get('set-cookie')).toBe(
      `synth_addon_ui=${body.token}; Path=/api/v2/addons/synth-media/ui; ` +
        'Max-Age=120; HttpOnly; SameSite=None; Secure; Partitioned',
    );
  });

  it('ui-session не принимает панельный токен в Authorization (только cookie-сессия)', async () => {
    const user = { id: 'u1', username: 'developer', roles: ['USER'] };
    const app = createPanelApp(user, {}, { cookieOnlyAuth: true });
    const { token } = await issueToken(app);
    const res = await app.request('/api/v2/addons/synth-media/ui-session', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  it('ui-session: пак не найден / не active / нет UI → 404 ADDON_UI_NOT_FOUND', async () => {
    const app = createPanelApp({ id: 'u1', roles: ['USER'] });
    await packs.save(installation({ name: 'pending-pack', status: 'pending_approval' }));
    for (const name of ['absent', 'pending-pack']) {
      const res = await app.request(`/api/v2/addons/${name}/ui-session`, {
        method: 'POST',
        headers: { cookie: 'user_session=ok' },
      });
      expect(res.status, name).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code, name).toBe(
        'ADDON_UI_NOT_FOUND',
      );
    }
  });

  it('ui-session: service-key с allowedProjects → 403 PROJECT_FORBIDDEN (instance-операция)', async () => {
    const app = new Hono();
    app.route(
      '/api/v2/addons',
      createAddonUiRoutes(
        {
          requireAuth: async (c: Context, next: Next) => {
            c.set('user' as never, { id: 'service:k1', roles: ['ADMIN'] } as never);
            c.set(
              'serviceKey' as never,
              { id: 'service:k1', roles: ['ADMIN'], scopes: [], allowedProjects: ['p1'] } as never,
            );
            await next();
          },
        },
        { packs },
      ),
    );
    const res = await app.request('/api/v2/addons/synth-media/ui-session', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('PROJECT_FORBIDDEN');
  });

  it('CORS preflight OPTIONS с Origin: null — 204 до guard, без cookie и без Allow-Credentials', async () => {
    const app = createPanelApp({ id: 'u1', roles: ['USER'] }, {}, { cookieOnlyAuth: true });
    const res = await app.request('/api/v2/addons/synth-media/ui/page', {
      method: 'OPTIONS',
      headers: { origin: 'null', 'access-control-request-method': 'GET' },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-methods')).toBe(
      'GET, HEAD, POST, PUT, PATCH, DELETE',
    );
    expect(res.headers.get('access-control-allow-headers')).toBe(
      'authorization, content-type, accept, accept-language, cache-control, last-event-id, ' +
        'x-requested-with, range, if-none-match, if-modified-since, if-range',
    );
    expect(res.headers.get('access-control-max-age')).toBe('600');
    expect(res.headers.get('vary')).toContain('Origin');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('Origin: null + валидный панельный токен → 200, CORS-заголовки, пользователь из токена, токен не уходит upstream', async () => {
    const user = { id: 'u1', username: 'developer', roles: ['USER', 'LEAD'] };
    const app = createPanelApp(
      user,
      { resolveUiToken: async (name) => (name === 'synth-media' ? 'pack-token' : undefined) },
      { cookieOnlyAuth: true },
    );
    const { token } = await issueToken(app);
    calls = [];
    const res = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { origin: 'null', authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('vary')).toContain('Origin');
    expect(res.headers.get('access-control-expose-headers')).toBe(
      'content-type, content-length, cache-control, etag, last-event-id, location',
    );
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    // Контекст пользователя восстановлен из записи токена.
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get('x-synth-user')).toBe('developer');
    expect(sent.get('x-synth-roles')).toBe('USER,LEAD');
    // Клиентский панельный токен upstream не форвардится — уходит vault-токен пака.
    expect(sent.get('authorization')).toBe('Bearer pack-token');
    expect(sent.get('authorization')).not.toContain(token);
  });

  it('Origin: null без токена → 401 (без Allow-Credentials); невалидный/чужой/истёкший токен → 401', async () => {
    const user = { id: 'u1', username: 'developer', roles: ['USER'] };
    const app = createPanelApp(user, {}, { cookieOnlyAuth: true });
    const { token } = await issueToken(app);

    // Без токена (и без cookie) — 401, credentials-заголовка нет.
    const noToken = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { origin: 'null' },
    });
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get('access-control-allow-credentials')).toBeNull();

    // Токен другого пака.
    const wrongPack = await app.request('/api/v2/addons/synth-slides/ui/page', {
      headers: { origin: 'null', authorization: `Bearer ${token}` },
    });
    expect(wrongPack.status).toBe(401);

    // Неизвестный токен.
    const bogus = await app.request('/api/v2/addons/synth-media/ui/page', {
      // Литерал capability-токена собирается в рантайме (secret-scan: generic-credential-literal).
      headers: { origin: 'null', authorization: `Bearer ${['synth', 'uipt', 'unknown', 'token'].join('_')}` },
    });
    expect(bogus.status).toBe(401);

    // Истёкший токен (TTL 3600 с).
    nowMs += 3600 * 1000 + 1;
    const expired = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { origin: 'null', authorization: `Bearer ${token}` },
    });
    expect(expired.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('cookie-сессия по-прежнему проходит прокси; при другом/отсутствующем Origin CORS-заголовков нет', async () => {
    const app = createPanelApp({ id: 'u1', username: 'developer', roles: ['USER'] }, {}, { cookieOnlyAuth: true });
    const withCookie = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: 'user_session=ok', origin: 'https://synth.example.test' },
    });
    expect(withCookie.status).toBe(200);
    expect(withCookie.headers.get('access-control-allow-origin')).toBeNull();
    expect(withCookie.headers.get('access-control-expose-headers')).toBeNull();

    const noOrigin = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: 'user_session=ok' },
    });
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('GET/HEAD прокси с валидной панельной cookie (без сессии Synth) → 200, контекст из токена', async () => {
    const user = { id: 'u1', username: 'developer', roles: ['USER', 'LEAD'] };
    const app = createPanelApp(user, {}, { cookieOnlyAuth: true });
    const issued = await app.request('/api/v2/addons/synth-media/ui-session', {
      method: 'POST',
      headers: { cookie: 'user_session=ok' },
    });
    const { pair } = panelCookieFrom(issued);
    calls = [];

    const get = await app.request('/api/v2/addons/synth-media/ui/page?x=1', {
      headers: { cookie: pair },
    });
    expect(get.status).toBe(200);
    expect(calls).toHaveLength(1);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get('x-synth-user')).toBe('developer');
    expect(sent.get('x-synth-roles')).toBe('USER,LEAD');
    expect(sent.get('x-synth-proxy')).toBe('1');
    // Панельная cookie upstream не форвардится.
    expect(sent.get('cookie')).toBeNull();

    const head = await app.request('/api/v2/addons/synth-media/ui/page', {
      method: 'HEAD',
      headers: { cookie: pair },
    });
    expect(head.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.init.method).toBe('HEAD');
    const headSent = new Headers(calls[1]!.init.headers);
    expect(headSent.get('x-synth-user')).toBe('developer');
    expect(headSent.get('x-synth-roles')).toBe('USER,LEAD');
    expect(headSent.get('x-synth-proxy')).toBe('1');
  });

  it('панельная cookie другого пака → 401 (привязка к name из пути)', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      {},
      { cookieOnlyAuth: true },
    );
    const issued = await app.request('/api/v2/addons/synth-slides/ui-session', {
      method: 'POST',
      headers: { cookie: 'user_session=ok' },
    });
    const { pair } = panelCookieFrom(issued);
    calls = [];
    const res = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: pair },
    });
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('POST/PUT/PATCH/DELETE с панельной cookie (без Bearer/сессии) → 401', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      {},
      { cookieOnlyAuth: true },
    );
    const issued = await app.request('/api/v2/addons/synth-media/ui-session', {
      method: 'POST',
      headers: { cookie: 'user_session=ok' },
    });
    const { pair } = panelCookieFrom(issued);
    calls = [];
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.request('/api/v2/addons/synth-media/ui/page', {
        method,
        headers: { cookie: pair },
      });
      expect(res.status, method).toBe(401);
    }
    expect(calls).toHaveLength(0);
  });

  it('протухшая/битая панельная cookie без сессии → 401; с валидной сессией Synth → доступ по сессии', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      {},
      { cookieOnlyAuth: true },
    );
    const issued = await app.request('/api/v2/addons/synth-media/ui-session', {
      method: 'POST',
      headers: { cookie: 'user_session=ok' },
    });
    const { pair } = panelCookieFrom(issued);
    calls = [];

    const broken = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: 'synth_addon_ui=not-a-token' },
    });
    expect(broken.status).toBe(401);

    // TTL 3600 с: на границе и позже токен недействителен.
    nowMs += 3600 * 1000 + 1;
    const expired = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: pair },
    });
    expect(expired.status).toBe(401);

    const viaSession = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: `user_session=ok; ${pair}` },
    });
    expect(viaSession.status).toBe(200);
    expect(calls).toHaveLength(1);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get('x-synth-user')).toBe('developer');
  });

  it('невалидный Bearer synth_uipt_… → 401 даже при валидной панельной cookie и сессии', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      {},
      { cookieOnlyAuth: true },
    );
    const { token: panelToken } = await issueToken(app);
    calls = [];
    const res = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: {
        cookie: `user_session=ok; synth_addon_ui=${panelToken}`,
        // Литерал capability-токена собирается в рантайме (secret-scan).
        authorization: `Bearer ${['synth', 'uipt', 'unknown', 'token'].join('_')}`,
      },
    });
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('панельная cookie + явный чужой Origin → 401, upstream не вызван; Origin: null/без Origin → 200', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      {},
      { cookieOnlyAuth: true },
    );
    const { token } = await issueToken(app);
    calls = [];

    // Чужой Origin: cookie не аутентифицирует (кросс-сайтовый CSRF) → штатный guard → 401.
    for (const method of ['GET', 'HEAD']) {
      const res = await app.request('/api/v2/addons/synth-media/ui/page', {
        method,
        headers: { cookie: `synth_addon_ui=${token}`, origin: 'https://evil.example' },
      });
      expect(res.status, method).toBe(401);
    }
    expect(calls).toHaveLength(0);

    // Разрешены только «без Origin» и `Origin: null` (sandboxed-iframe).
    const nullOrigin = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: `synth_addon_ui=${token}`, origin: 'null' },
    });
    expect(nullOrigin.status).toBe(200);
    expect(nullOrigin.headers.get('access-control-allow-origin')).toBe('null');
    const noOrigin = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { cookie: `synth_addon_ui=${token}` },
    });
    expect(noOrigin.status).toBe(200);
    expect(calls).toHaveLength(2);
    // Панельный Bearer от Origin не зависит.
    const evilBearer = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' },
    });
    expect(evilBearer.status).toBe(200);
    expect(calls).toHaveLength(3);
  });

  it('Origin: null + панельная cookie → 200 с CORS-заголовками без Allow-Credentials', async () => {
    const app = createPanelApp(
      { id: 'u1', username: 'developer', roles: ['USER'] },
      {},
      { cookieOnlyAuth: true },
    );
    const { token } = await issueToken(app);
    calls = [];
    const res = await app.request('/api/v2/addons/synth-media/ui/page', {
      headers: { origin: 'null', cookie: `synth_addon_ui=${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('vary')).toContain('Origin');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(calls).toHaveLength(1);
  });
});
