import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { createAddonUiRoutes, type AddonUiRoutesDeps } from './addon-ui.js';
import { MemoryPackRepository } from '../../storage/memory/content.js';
import type { PackInstallation } from '../../storage/ports/pack-repository.js';
import type { FetchLike } from '../../security/tls.js';
import type { EgressPolicy } from '@itphx/synth-shared';
import type { HostResolver } from '../../engine/mcp/network-policy.js';
import { configureEgressRuntime, resetEgressRuntime } from '../../engine/net/egress-runtime.js';

/**
 * Перехват боевого транспорта `egressFetchLong` (F-3: `pinTransport`):
 * без инъекции `fetchImpl` guard обязан передать пиннинг `init.dispatcher`.
 */
const longTransport = vi.hoisted(() => ({
  calls: [] as Array<{ input: unknown; init: RequestInit | undefined }>,
  responder: (() => new Response('ok', { status: 200 })) as () => Response,
}));

vi.mock('../../security/tls.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../security/tls.js')>();
  return {
    ...actual,
    egressFetchLong: async (input: string | URL | Request, init?: RequestInit) => {
      longTransport.calls.push({ input, init });
      return longTransport.responder();
    },
  };
});

/** Политика «разрешено всё» для тестов обычной прокси-механики. */
const ALLOW_ALL_POLICY: EgressPolicy = { mode: 'deny', list: [], exceptions: [] };

/** Детерминированный DNS-резолвер: любой хост → публичный адрес. */
const PUBLIC_RESOLVER: HostResolver = async () => ['93.184.216.34'];

interface CapturedRequest {
  url: string;
  init: RequestInit;
}

/** Мок auth: guard кладёт пользователя в контекст (как backend requireAuth). */
function createMockAuth(user: { id: string; username?: string; roles: string[] } = {
  id: 'u1',
  username: 'developer',
  roles: ['USER'],
}) {
  return {
    requireAuth: async (c: Context, next: Next) => {
      c.set('user', user);
      await next();
    },
  };
}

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

describe('createAddonUiRoutes — прокси UI-панелей аддонов (PROP-165 §3)', () => {
  let packs: MemoryPackRepository;
  let calls: CapturedRequest[];

  beforeEach(() => {
    packs = new MemoryPackRepository();
    calls = [];
    longTransport.calls = [];
    resetEgressRuntime();
  });

  function stubFetch(
    responder: (url: string, init: RequestInit) => Response | Promise<Response> = () =>
      new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
  ): FetchLike {
    return async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init: init ?? {} });
      return responder(url, init ?? {});
    };
  }

  function createApp(
    opts: {
      fetchImpl?: FetchLike;
      resolveUiToken?: (packName: string) => Promise<string | undefined>;
      user?: { id: string; username?: string; roles: string[] };
      /** `null` — не задавать политику (используется живой резолвер egress-runtime). */
      egressPolicy?: (() => Promise<EgressPolicy>) | null;
      resolveHost?: HostResolver;
    } = {},
  ): Hono {
    const app = new Hono();
    app.route(
      '/api/v2/addons',
      createAddonUiRoutes(
        createMockAuth(opts.user),
        {
          packs,
          fetchImpl: opts.fetchImpl ?? stubFetch(),
          resolveHost: opts.resolveHost ?? PUBLIC_RESOLVER,
          ...(opts.egressPolicy === null
            ? {}
            : { egressPolicy: opts.egressPolicy ?? (async () => ALLOW_ALL_POLICY) }),
          ...(opts.resolveUiToken ? { resolveUiToken: opts.resolveUiToken } : {}),
        },
      ),
    );
    return app;
  }

  it('404 ADDON_UI_NOT_FOUND: нет пака, не active, нет ui.panels, нет uiBaseUrl, битый uiBaseUrl', async () => {
    const app = createApp();
    const cases: PackInstallation[] = [
      // нет записи
      installation({ name: 'absent' }),
      // статус не active
      installation({ name: 'pending-pack', status: 'pending_approval' }),
      // нет provides.ui
      installation({
        name: 'no-ui-pack',
        manifest: { name: 'no-ui-pack', version: '1.0.0', kind: 'addon', description: 'x', provides: {} },
      }),
      // ui объявлен, но панелей нет
      installation({
        name: 'empty-ui-pack',
        manifest: {
          name: 'empty-ui-pack',
          version: '1.0.0',
          kind: 'addon',
          description: 'x',
          provides: { ui: { basePath: '/ui', panels: [] } },
        },
      }),
      // нет uiBaseUrl
      installation({ name: 'no-url-pack', uiBaseUrl: undefined }),
      // uiBaseUrl не http(s)
      installation({ name: 'bad-url-pack', uiBaseUrl: 'ftp://addon.example.test' }),
    ];
    for (const record of cases) {
      if (record.name !== 'absent') await packs.save(record);
      const res = await app.request(`/api/v2/addons/${record.name}/ui`);
      expect(res.status, record.name).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, record.name).toBe('ADDON_UI_NOT_FOUND');
    }
    expect(calls).toHaveLength(0);
  });

  it('путь и query форвардятся с basePath; ответ (статус/тело/заголовок) сохраняется', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch(
        () => new Response('тело ответа', { status: 201, headers: { 'content-type': 'text/plain', 'x-custom': 'v' } }),
      ),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/drafts/42?x=1&y=2');
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('тело ответа');
    expect(res.headers.get('x-custom')).toBe('v');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://addon.example.test/ui/drafts/42?x=1&y=2');
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('basePath «/» и пустой остаток: цель — корень uiBaseUrl + «/»', async () => {
    await packs.save(
      installation({
        manifest: {
          ...MANIFEST_WITH_UI,
          provides: {
            ui: {
              basePath: '/',
              panels: [{ id: 'drafts', title: 'Черновики', path: '/', scope: 'global' }],
            },
          },
        },
      }),
    );
    const app = createApp();
    const res = await app.request('/api/v2/addons/synth-media/ui/');
    expect(res.status).toBe(200);
    expect(calls[0]!.url).toBe('https://addon.example.test/');

    const res2 = await app.request('/api/v2/addons/synth-media/ui');
    expect(res2.status).toBe(200);
    expect(calls[1]!.url).toBe('https://addon.example.test/');

    const res3 = await app.request('/api/v2/addons/synth-media/ui/index.html?theme=dark');
    expect(res3.status).toBe(200);
    expect(calls[2]!.url).toBe('https://addon.example.test/index.html?theme=dark');
  });

  it('заголовки: X-Synth-{Proxy,User,Roles,Theme}, Authorization из resolveUiToken; projectId/sessionId не заголовки; cookie/authorization/origin/referer/host не уходят', async () => {
    await packs.save(installation());
    const app = createApp({
      resolveUiToken: async (name) => (name === 'synth-media' ? 'tok-123' : undefined),
      user: { id: 'u1', username: 'developer', roles: ['USER', 'LEAD'] },
    });
    const res = await app.request(
      '/api/v2/addons/synth-media/ui/page?projectId=p1&sessionId=s1&theme=dark',
      {
        headers: {
          accept: 'text/html',
          'accept-language': 'ru-RU',
          cookie: 'user_session=secret',
          authorization: 'Bearer client-token',
          origin: 'https://synth.example.test',
          referer: 'https://synth.example.test/app',
          host: 'synth.example.test',
          'x-forwarded-for': '10.0.0.1',
        },
      },
    );
    expect(res.status).toBe(200);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get('accept')).toBe('text/html');
    expect(sent.get('accept-language')).toBe('ru-RU');
    expect(sent.get('x-synth-proxy')).toBe('1');
    expect(sent.get('x-synth-base')).toBe('/api/v2/addons/synth-media/ui');
    expect(sent.get('x-synth-user')).toBe('developer');
    expect(sent.get('x-synth-roles')).toBe('USER,LEAD');
    expect(sent.get('x-synth-theme')).toBe('dark');
    // Клиентский контекст из query — не заголовки (непроверяемый контекст):
    // аддон получает его из query и проверяет сам.
    expect(sent.get('x-synth-project')).toBeNull();
    expect(sent.get('x-synth-session')).toBeNull();
    // Query форвардится upstream как есть.
    expect(calls[0]!.url).toBe(
      'https://addon.example.test/ui/page?projectId=p1&sessionId=s1&theme=dark',
    );
    expect(sent.get('authorization')).toBe('Bearer tok-123');
    // Запрещённые заголовки клиента не форвардятся.
    expect(sent.get('cookie')).toBeNull();
    expect(sent.get('origin')).toBeNull();
    expect(sent.get('referer')).toBeNull();
    expect(sent.get('host')).toBeNull();
    expect(sent.get('x-forwarded-for')).toBeNull();
  });

  it('без resolveUiToken (или undefined) заголовок Authorization не ставится', async () => {
    await packs.save(installation());
    const app = createApp({ resolveUiToken: async () => undefined });
    const res = await app.request('/api/v2/addons/synth-media/ui/x', {
      headers: { authorization: 'Bearer client-token' },
    });
    expect(res.status).toBe(200);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get('authorization')).toBeNull();
  });

  it('traversal/инъекция пути → 400 ADDON_UI_BAD_PATH', async () => {
    await packs.save(installation());
    const app = createApp();
    const badPaths = [
      '/api/v2/addons/synth-media/ui/%2e%2e%2fsecret',
      '/api/v2/addons/synth-media/ui/..%2fsecret',
      '/api/v2/addons/synth-media/ui/%252e%252e/secret',
      '/api/v2/addons/synth-media/ui/a%5csecret',
      '/api/v2/addons/synth-media/ui//evil',
      '/api/v2/addons/synth-media/ui/a//b',
      '/api/v2/addons/synth-media/ui/http:%2f%2fevil.example',
      // Многослойное кодирование: 4 уровня и глубже за предел 8 итераций.
      '/api/v2/addons/synth-media/ui/%2525252e%2525252e%2525252fsecret',
      `/api/v2/addons/synth-media/ui/${'%25'.repeat(10)}2e`,
    ];
    for (const path of badPaths) {
      const res = await app.request(path);
      expect(res.status, path).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, path).toBe('ADDON_UI_BAD_PATH');
    }
    expect(calls).toHaveLength(0);
  });

  it('Location переписывается на прокси-префикс (абсолютный и path-absolute под basePath)', async () => {
    await packs.save(installation());
    const locations: Array<[string, string]> = [
      ['https://addon.example.test/ui/drafts?x=1#h', '/api/v2/addons/synth-media/ui/drafts?x=1#h'],
      ['https://addon.example.test/ui', '/api/v2/addons/synth-media/ui/'],
      ['/ui/other', '/api/v2/addons/synth-media/ui/other'],
    ];
    for (const [upstreamLocation, expected] of locations) {
      calls = [];
      const app = createApp({
        fetchImpl: stubFetch(() => new Response(null, { status: 302, headers: { location: upstreamLocation } })),
      });
      const res = await app.request('/api/v2/addons/synth-media/ui/go');
      expect(res.status, upstreamLocation).toBe(302);
      expect(res.headers.get('location'), upstreamLocation).toBe(expected);
      // Сервер редиректы не следит: один хоп, ответ 3xx отдан как есть.
      expect(calls, upstreamLocation).toHaveLength(1);
      expect((calls[0]!.init as RequestInit).redirect, upstreamLocation).toBe('manual');
    }
  });

  it('непереписываемый Location (чужой origin, вне basePath, //host, не-HTTP) → 502 ADDON_UI_UNAVAILABLE', async () => {
    await packs.save(installation());
    const badLocations = [
      'https://evil.example.test/ui/x',
      '/other',
      '//evil.example.test/ui/x',
      'javascript:alert(1)',
      'ftp://addon.example.test/ui/x',
      'relative/path',
    ];
    for (const upstreamLocation of badLocations) {
      calls = [];
      const app = createApp({
        fetchImpl: stubFetch(() => new Response(null, { status: 302, headers: { location: upstreamLocation } })),
      });
      const res = await app.request('/api/v2/addons/synth-media/ui/go');
      expect(res.status, upstreamLocation).toBe(502);
      expect(res.headers.get('location'), upstreamLocation).toBeNull();
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code, upstreamLocation).toBe('ADDON_UI_UNAVAILABLE');
    }
  });

  it('ответ: X-Frame-Options снят, frame-ancestors вырезан из CSP (остальные директивы целы), Set-Cookie и hop-by-hop вырезаны', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch(
        () =>
          new Response('ok', {
            status: 200,
            headers: {
              'content-type': 'text/html',
              'x-frame-options': 'DENY',
              'content-security-policy':
                "default-src 'self'; frame-ancestors 'none'; script-src 'self' blob:",
              'set-cookie': 'sid=1; Path=/',
              connection: 'keep-alive',
              'proxy-authenticate': 'Basic',
              'content-encoding': 'gzip',
            },
          }),
      ),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBeNull();
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('content-security-policy')).toBe("default-src 'self'; script-src 'self' blob:");
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('content-encoding')).toBeNull();
  });

  it('HTML-документ панели: Cache-Control: no-cache ставится, даже если upstream его не прислал', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch(
        () =>
          new Response('<!doctype html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it('HTML-документ панели: Cache-Control upstream перекрывается на no-cache', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch(
        () =>
          new Response('<!doctype html>', {
            status: 200,
            headers: { 'content-type': 'TEXT/HTML', 'cache-control': 'public, max-age=3600' },
          }),
      ),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/index.html');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });

  it('HTML-документ панели: upstream `no-store`/`private` сохраняется как есть (не ослабляется)', async () => {
    await packs.save(installation());
    for (const upstreamCc of ['private, no-store', 'no-store', 'private', 'max-age=0, private']) {
      const app = createApp({
        fetchImpl: stubFetch(
          () =>
            new Response('<!doctype html>', {
              status: 200,
              headers: { 'content-type': 'text/html', 'cache-control': upstreamCc },
            }),
        ),
      });
      const res = await app.request('/api/v2/addons/synth-media/ui/index.html');
      expect(res.status, upstreamCc).toBe(200);
      expect(res.headers.get('cache-control'), upstreamCc).toBe(upstreamCc);
    }
  });

  it('HTML-тип `application/xhtml+xml` тоже получает no-cache; upstream max-age перекрывается', async () => {
    await packs.save(installation());
    const xhtml = createApp({
      fetchImpl: stubFetch(
        () =>
          new Response('<html/>', {
            status: 200,
            headers: { 'content-type': 'application/xhtml+xml; charset=utf-8', 'cache-control': 'max-age=60' },
          }),
      ),
    });
    const res = await xhtml.request('/api/v2/addons/synth-media/ui/index.xhtml');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });

  it('не-HTML ответ (JSON/ассет): Cache-Control не добавляется и upstream-значение сохраняется', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch((url) =>
        url.includes('/data.json')
          ? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('body{}', {
              status: 200,
              headers: { 'content-type': 'text/css', 'cache-control': 'public, max-age=31536000, immutable' },
            }),
      ),
    });
    const json = await app.request('/api/v2/addons/synth-media/ui/data.json');
    expect(json.status).toBe(200);
    expect(json.headers.get('cache-control')).toBeNull();
    const asset = await app.request('/api/v2/addons/synth-media/ui/app.css');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('CSP из нескольких политик (склеенные заголовки через запятую): frame-ancestors вырезан в каждой', async () => {
    await packs.save(installation());
    const headers = new Headers();
    headers.append('content-security-policy', "default-src 'self'; frame-ancestors 'none'; script-src 'self'");
    headers.append('content-security-policy', "img-src *; FRAME-ANCESTORS https://evil.test");
    const app = createApp({
      fetchImpl: stubFetch(() => new Response('ok', { status: 200, headers })),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy');
    expect(csp).toBe("default-src 'self'; script-src 'self', img-src *");
    expect(csp?.toLowerCase()).not.toContain('frame-ancestors');
  });

  it('CSP: политика только с frame-ancestors отбрасывается, остальные политики сохранены', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch(
        () =>
          new Response('ok', {
            status: 200,
            headers: { 'content-security-policy': "frame-ancestors 'none', default-src 'self'; frame-ancestors *" },
          }),
      ),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'self'");
  });

  it('CSP только с frame-ancestors — заголовок удаляется целиком', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: stubFetch(
        () => new Response('ok', { status: 200, headers: { 'content-security-policy': "frame-ancestors 'none'" } }),
      ),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.headers.get('content-security-policy')).toBeNull();
  });

  it('POST-тело передаётся стримом (duplex: half), content-type форвардится', async () => {
    await packs.save(installation());
    let receivedBody = '';
    const app = createApp({
      fetchImpl: stubFetch(async (_url, init) => {
        expect((init as { duplex?: string }).duplex).toBe('half');
        receivedBody = init.body ? await new Response(init.body as ReadableStream).text() : '';
        return new Response('created', { status: 201 });
      }),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/api/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(201);
    expect(receivedBody).toBe('{"a":1}');
    expect(new Headers(calls[0]!.init.headers).get('content-type')).toBe('application/json');
    expect(calls[0]!.init.method).toBe('POST');
  });

  it('не-ASCII/запрещённые значения query не ставятся в заголовки и не дают 500; кириллический username процент-кодируется', async () => {
    await packs.save(installation());
    const app = createApp({ user: { id: 'u1', username: 'Иван', roles: ['USER'] } });
    const res = await app.request(
      `/api/v2/addons/synth-media/ui/page?theme=${encodeURIComponent('☃')}&projectId=${encodeURIComponent('a b')}&sessionId=${'x'.repeat(201)}`,
    );
    expect(res.status).toBe(200);
    const sent = new Headers(calls[0]!.init.headers);
    expect(sent.get('x-synth-theme')).toBeNull();
    expect(sent.get('x-synth-project')).toBeNull();
    expect(sent.get('x-synth-session')).toBeNull();
    expect(sent.get('x-synth-user')).toBe(encodeURIComponent('Иван'));
    expect(sent.get('x-synth-roles')).toBe('USER');
  });

  it('egress-политика блокирует цель → 403 ADDON_UI_EGRESS_BLOCKED без секретов, форвард не выполнен', async () => {
    await packs.save(installation({ uiBaseUrl: 'http://127.0.0.1:8080' }));
    const app = createApp({
      egressPolicy: async () => ({ mode: 'deny', list: ['127.0.0.0/8'], exceptions: [] }),
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/secret?token=super-secret');
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('ADDON_UI_EGRESS_BLOCKED');
    expect(JSON.stringify(body)).not.toContain('super-secret');
    expect(calls).toHaveLength(0);
  });

  it('по умолчанию действует живой резолвер egress.tools: loopback запрещён, разрешённый хост пишет журнал scope addons', async () => {
    // Живой резолвер по умолчанию (без инъекции egressPolicy): встроенная
    // политика denies loopback/private — локальный аддон без исключения → 403.
    const blockedApp = createApp({ egressPolicy: null });
    await packs.save(installation({ uiBaseUrl: 'http://127.0.0.1:8080' }));
    const blocked = await blockedApp.request('/api/v2/addons/synth-media/ui/page');
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe(
      'ADDON_UI_EGRESS_BLOCKED',
    );

    // Живой резолвер возвращает разрешающую политику + журнал: запрос проходит,
    // запись журнала — scope 'addons' с актором и хостом (projectId/sessionId из
    // query в журнал не попадают — это непроверяемый клиентский контекст).
    const events: Array<{
      scope: string;
      host?: string;
      actor?: string;
      sessionId?: string;
      projectId?: string;
    }> = [];
    configureEgressRuntime({
      resolver: { resolveTools: async () => ALLOW_ALL_POLICY },
      log: (event) => { events.push(event); },
    });
    await packs.save(installation());
    const allowedApp = createApp({
      egressPolicy: null,
      user: { id: 'u7', username: 'developer', roles: ['USER'] },
    });
    const allowed = await allowedApp.request(
      '/api/v2/addons/synth-media/ui/page?projectId=p1&sessionId=s1',
    );
    expect(allowed.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      scope: 'addons',
      host: 'addon.example.test',
      actor: 'u7',
    });
    expect(events[0]!.projectId).toBeUndefined();
    expect(events[0]!.sessionId).toBeUndefined();
    // Query при этом доходит до upstream.
    expect(calls[0]!.url).toBe('https://addon.example.test/ui/page?projectId=p1&sessionId=s1');
  });

  it('боевой транспорт: pinTransport включён — guard передаёт пиннинг init.dispatcher в egressFetchLong', async () => {
    await packs.save(installation());
    const app = new Hono();
    app.route(
      '/api/v2/addons',
      createAddonUiRoutes(createMockAuth(), {
        packs,
        resolveHost: PUBLIC_RESOLVER,
        egressPolicy: async () => ALLOW_ALL_POLICY,
      }),
    );
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.status).toBe(200);
    expect(longTransport.calls).toHaveLength(1);
    const init = longTransport.calls[0]!.init as { dispatcher?: unknown };
    expect(init.dispatcher).toBeDefined();
  });

  it('тестовый fetchImpl: pinTransport не включается (диспетчер не создаётся)', async () => {
    await packs.save(installation());
    const app = createApp();
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.status).toBe(200);
    expect(longTransport.calls).toHaveLength(0);
    const init = calls[0]!.init as { dispatcher?: unknown };
    expect(init.dispatcher).toBeUndefined();
  });

  it('сетевая ошибка → 502 ADDON_UI_UNAVAILABLE', async () => {
    await packs.save(installation());
    const app = createApp({
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const res = await app.request('/api/v2/addons/synth-media/ui/page');
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('ADDON_UI_UNAVAILABLE');
  });

  it('метод вне списка → 405 ADDON_UI_METHOD_NOT_ALLOWED; разрешённые методы форвардятся', async () => {
    await packs.save(installation());
    const app = createApp();
    const bad = await app.request('/api/v2/addons/synth-media/ui/page', { method: 'PROPFIND' });
    expect(bad.status).toBe(405);
    const badBody = (await bad.json()) as { error: { code: string } };
    expect(badBody.error.code).toBe('ADDON_UI_METHOD_NOT_ALLOWED');
    expect(calls).toHaveLength(0);

    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      calls = [];
      const res = await app.request('/api/v2/addons/synth-media/ui/page', {
        method,
        ...(method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
          ? {}
          : { body: 'x' }),
      });
      expect(res.status, method).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init.method, method).toBe(method);
    }
  });
});

/**
 * ADR-166 §5: `GET /api/v2/addons/ui-catalog` — узкий read-контур перечня UI-панелей
 * активных паков для любого аутентифицированного (не ADMIN); service-key с
 * непустым `allowedProjects` — fail-closed (`403 PROJECT_FORBIDDEN`).
 */
describe('GET /api/v2/addons/ui-catalog (ADR-166 §5)', () => {
  let packs: MemoryPackRepository;

  beforeEach(() => {
    packs = new MemoryPackRepository();
  });

  interface CatalogUser {
    id: string;
    roles: string[];
    serviceKey?: { id: string; roles: string[]; scopes: string[]; allowedProjects?: string[] };
  }

  function createCatalogApp(
    user: CatalogUser | null = { id: 'u1', roles: ['USER'] },
    deps: Partial<AddonUiRoutesDeps> = {},
  ): Hono {
    const app = new Hono();
    app.route(
      '/api/v2/addons',
      createAddonUiRoutes(
        {
          requireAuth: async (c: Context, next: Next) => {
            if (!user) {
              return c.json({ error: { code: 'UNAUTHORIZED', message: 'Требуется аутентификация' } }, 401);
            }
            c.set('user' as never, { id: user.id, roles: user.roles } as never);
            if (user.serviceKey) c.set('serviceKey' as never, user.serviceKey as never);
            await next();
          },
        },
        { packs, ...deps },
      ),
    );
    return app;
  }

  interface CatalogBody {
    packs: Array<{
      name: string;
      version: string;
      configured: boolean;
      singleTab: boolean;
      panels: Array<{ id: string; title: string; icon?: string; path: string; scope: string }>;
    }>;
  }

  it('аноним → 401', async () => {
    await packs.save(installation());
    const res = await createCatalogApp(null).request('/api/v2/addons/ui-catalog');
    expect(res.status).toBe(401);
  });

  it('аутентифицированный (USER, не ADMIN) → 200: только активные паки с валидными panels, сортировка по name', async () => {
    await packs.save(installation());
    await packs.save(
      installation({
        name: 'alpha-media',
        version: '0.3.0',
        manifest: {
          ...MANIFEST_WITH_UI,
          name: 'alpha-media',
          version: '0.3.0',
          provides: {
            ui: { ...MANIFEST_WITH_UI.provides.ui, singleTab: true },
          },
        },
      }),
    );
    // Неактивный пак — отфильтрован.
    await packs.save(installation({ name: 'pending-pack', status: 'pending_approval' }));
    // Без `provides.ui` — отфильтрован.
    await packs.save(
      installation({
        name: 'no-ui-pack',
        manifest: { name: 'no-ui-pack', version: '1.0.0', kind: 'addon', description: 'x', provides: {} },
      }),
    );
    // `ui` с пустыми panels — отфильтрован.
    await packs.save(
      installation({
        name: 'empty-ui-pack',
        manifest: {
          name: 'empty-ui-pack',
          version: '1.0.0',
          kind: 'addon',
          description: 'x',
          provides: { ui: { basePath: '/ui', panels: [] } },
        },
      }),
    );
    // Битый `provides.ui` — отфильтрован.
    await packs.save(
      installation({
        name: 'broken-ui-pack',
        manifest: {
          name: 'broken-ui-pack',
          version: '1.0.0',
          kind: 'addon',
          description: 'x',
          provides: { ui: { panels: [{ id: 'BAD ID', title: 'x' }] } },
        },
      }),
    );

    const res = await createCatalogApp().request('/api/v2/addons/ui-catalog');
    expect(res.status).toBe(200);
    const body = (await res.json()) as CatalogBody;
    expect(body.packs.map((p) => p.name)).toEqual(['alpha-media', 'synth-media']);
    // Флаг singleTab: true — как в манифесте, по умолчанию false.
    expect(body.packs[0]!.singleTab).toBe(true);
    expect(body.packs[1]).toEqual({
      name: 'synth-media',
      version: '1.0.0',
      configured: true,
      singleTab: false,
      panels: [
        { id: 'drafts', title: 'Черновики', path: '/#/drafts', scope: 'project' },
      ],
    });
  });

  it('configured: false без uiBaseUrl или с невалидным/не-http uiBaseUrl', async () => {
    await packs.save(
      installation({
        name: 'no-url-pack',
        uiBaseUrl: undefined,
        manifest: { ...MANIFEST_WITH_UI, name: 'no-url-pack' },
      }),
    );
    await packs.save(
      installation({
        name: 'ftp-url-pack',
        uiBaseUrl: 'ftp://addon.example.test',
        manifest: { ...MANIFEST_WITH_UI, name: 'ftp-url-pack' },
      }),
    );
    await packs.save(
      installation({
        name: 'ok-url-pack',
        uiBaseUrl: 'http://addon.example.test:8080',
        manifest: { ...MANIFEST_WITH_UI, name: 'ok-url-pack' },
      }),
    );
    const res = await createCatalogApp().request('/api/v2/addons/ui-catalog');
    expect(res.status).toBe(200);
    const body = (await res.json()) as CatalogBody;
    const byName = new Map(body.packs.map((p) => [p.name, p]));
    expect(byName.get('no-url-pack')?.configured).toBe(false);
    expect(byName.get('ftp-url-pack')?.configured).toBe(false);
    expect(byName.get('ok-url-pack')?.configured).toBe(true);
  });

  it('наружу не уходят uiBaseUrl, манифест и секреты — только поля каталога', async () => {
    await packs.save(
      installation({
        uiBaseUrl: 'https://secret-addon-host.example.test',
        manifest: {
          ...MANIFEST_WITH_UI,
          description: 'manifest-secret-token',
          provides: {
            ...MANIFEST_WITH_UI.provides,
            mcp: [{ name: 'mcp-secret-name', auth: { secretName: 'super-secret-name' } }],
          },
        },
      }),
    );
    const res = await createCatalogApp().request('/api/v2/addons/ui-catalog');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('secret-addon-host.example.test');
    expect(text).not.toContain('uiBaseUrl');
    expect(text).not.toContain('manifest-secret-token');
    expect(text).not.toContain('super-secret-name');
    expect(text).not.toContain('basePath');
    const body = JSON.parse(text) as CatalogBody;
    expect(body.packs).toHaveLength(1);
    expect(Object.keys(body.packs[0]!).sort()).toEqual([
      'configured',
      'name',
      'panels',
      'singleTab',
      'version',
    ]);
  });

  it('service-key с непустым allowedProjects → 403 PROJECT_FORBIDDEN (fail-closed); без allowedProjects → 200', async () => {
    await packs.save(installation());
    const restricted = createCatalogApp({
      id: 'service:k1',
      roles: ['ADMIN'],
      serviceKey: { id: 'service:k1', roles: ['ADMIN'], scopes: [], allowedProjects: ['p1'] },
    });
    const denied = await restricted.request('/api/v2/addons/ui-catalog');
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
      'PROJECT_FORBIDDEN',
    );

    const unrestricted = createCatalogApp({
      id: 'service:k2',
      roles: ['ADMIN'],
      serviceKey: { id: 'service:k2', roles: ['ADMIN'], scopes: [] },
    });
    const allowed = await unrestricted.request('/api/v2/addons/ui-catalog');
    expect(allowed.status).toBe(200);
  });

  it('service-key с allowedProjects → 403 PROJECT_FORBIDDEN и на прокси (instance-операция)', async () => {
    await packs.save(installation());
    const deps: Partial<AddonUiRoutesDeps> = { fetchImpl: async () => new Response('ok', { status: 200 }), resolveHost: PUBLIC_RESOLVER, egressPolicy: async () => ALLOW_ALL_POLICY };
    const key = (id: string, allowedProjects?: string[]): CatalogUser => ({
      id: `service:${id}`, roles: ['ADMIN'], serviceKey: { id: `service:${id}`, roles: ['ADMIN'], scopes: [], ...(allowedProjects ? { allowedProjects } : {}) },
    });
    const denied = await createCatalogApp(key('k1', ['p1']), deps).request('/api/v2/addons/synth-media/ui/page');
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('PROJECT_FORBIDDEN');
    expect((await createCatalogApp(key('k2'), deps).request('/api/v2/addons/synth-media/ui/page')).status).toBe(200);
  });
});
