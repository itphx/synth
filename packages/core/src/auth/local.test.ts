import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalAuth } from './local.js';
import type { ContextLike } from './local.js';
import { GlobalRole } from '@itphx/synth-shared';
import { ServiceApiKeyStore } from '../storage/service-api-key-store.js';

const API_KEY = 'test-key';
const COOKIE_NAME = 'synth_session';

/** Собирает заголовки ответа, как Hono `c.header(name, value)`. */
function makeContext(cookieHeader?: string): { c: ContextLike; headers: Map<string, string> } {
  const headers = new Map<string, string>();
  return {
    headers,
    c: {
      req: {
        header: (name: string) => (name === 'Cookie' ? cookieHeader : undefined),
      },
      header: (name: string, value: string) => {
        headers.set(name, value);
      },
    },
  };
}

function extractCookieValue(setCookie: string | undefined): string | null {
  if (!setCookie) return null;
  const match = setCookie.match(new RegExp(`${COOKIE_NAME}=([^;]+)`));
  return match?.[1] ?? null;
}

/**
 * Подписать произвольный payload так же, как сервер (для проверки отказа от
 * cookie старого формата v1/v2).
 */
function signRaw(payload: string, secret: string): string {
  const p = Buffer.from(payload, 'utf8').toString('base64url');
  return `${p}.${createHmac('sha256', secret).update(p).digest('hex')}`;
}

/** payload cookie без проверки подписи (base64url(JSON) до первой точки). */
function decodeCookiePayload(cookieValue: string): Record<string, unknown> | null {
  try {
    const raw = cookieValue.split('.')[0]!;
    return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

describe('createLocalAuth (server-личность, cookie v3)', () => {
  const SERVER_USER = { id: 'u-1', username: 'lucky', email: 'lucky@itphx.ru', roles: ['ADMIN', 'USER'] };

  it('setServerUserCookie → getCurrentUser возвращает серверного юзера с ролями', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setServerUserCookie(c, SERVER_USER);

    const setCookie = headers.get('Set-Cookie');
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toMatch(/Max-Age=\d+/);

    const cookieValue = extractCookieValue(setCookie)!;
    const user = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c);
    expect(user?.username).toBe('lucky');
    expect(user?.roles).toEqual(['ADMIN', 'USER']);
    expect(user?.id).toBe('u-1');
    expect(user?.email).toBe('lucky@itphx.ru');
  });

  it('server-cookie не отдаёт локального юзера, а local-cookie (v3) — локального', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });

    // v3 server cookie
    const srv = makeContext();
    auth.setServerUserCookie(srv.c, SERVER_USER);
    const serverCookie = extractCookieValue(srv.headers.get('Set-Cookie'))!;
    const fromServer = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${serverCookie}`).c);
    expect(fromServer?.username).toBe('lucky');
    expect(fromServer?.isLocal).toBe(false);

    // v3 local cookie (kind:'local')
    const loc = makeContext();
    auth.setSessionCookie(loc.c);
    const localCookie = extractCookieValue(loc.headers.get('Set-Cookie'))!;
    const fromLocal = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${localCookie}`).c);
    expect(fromLocal?.username).toBe('local');
    expect(fromLocal?.roles).toEqual(['ADMIN']);
  });

  it('server-cookie с испорченной подписью отклоняется', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setServerUserCookie(c, SERVER_USER);
    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;

    const broken = cookieValue.slice(0, -1) + (cookieValue.endsWith('0') ? '1' : '0');
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${broken}`).c)).toBeNull();
  });

  it('server-cookie, подписанный для другого ключа, отклоняется', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const other = createLocalAuth({ apiKey: 'other-key' });
    const { c, headers } = makeContext();
    other.setServerUserCookie(c, SERVER_USER);
    const foreignCookie = extractCookieValue(headers.get('Set-Cookie'))!;

    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${foreignCookie}`).c)).toBeNull();
  });

  it('clearSessionCookie стирает и server-cookie (Max-Age=0)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.clearSessionCookie(c);
    expect(headers.get('Set-Cookie')).toContain('Max-Age=0');
  });

  // ADR-140 Ф2: снимок групп переживает cookie v3 (payload подписан целиком).
  it('ADR-140 Ф2: server-cookie с группами → группы читаются обратно', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setServerUserCookie(c, { ...SERVER_USER, groups: ['team-a', 'team-b'] });

    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;
    const user = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c);

    expect(user?.groups).toEqual(['team-a', 'team-b']);
  });

  it('ADR-140 Ф2: server-cookie без групп → поле groups отсутствует', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setServerUserCookie(c, SERVER_USER);

    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;
    const user = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c);

    expect(user).not.toBeNull();
    expect(user?.groups).toBeUndefined();
  });

  it('ADR-140 Ф2: пустой список групп в cookie → «групп нет» (fail-closed)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setServerUserCookie(c, { ...SERVER_USER, groups: [] });

    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;
    const user = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c);

    expect(user?.groups).toBeUndefined();
  });
});

describe('createLocalAuth (cookie-сессия)', () => {
  it('getCurrentUser: авторизация по Bearer-заголовку работает как раньше', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const user = auth.getCurrentUser({
      req: { header: () => `Bearer ${API_KEY}` },
    });
    expect(user?.username).toBe('local');
    expect(auth.getCurrentUser({ req: { header: () => 'Bearer wrong' } })).toBeNull();
    expect(auth.getCurrentUser({ req: { header: () => undefined } })).toBeNull();
  });

  it('setSessionCookie ставит synth_session с подписью и параметрами', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);

    const setCookie = headers.get('Set-Cookie');
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain(`${COOKIE_NAME}=`);
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toMatch(/Max-Age=\d+/);
    expect(extractCookieValue(setCookie)).not.toBeNull();
  });

  it('getCurrentUser: авторизация по валидному cookie проходит', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);
    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;

    const user = auth.getCurrentUser(makeContext(`other=1; ${COOKIE_NAME}=${cookieValue}`).c);
    expect(user?.username).toBe('local');
  });

  it('getCurrentUser: cookie с испорченной подписью отклоняется', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);
    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;

    // Портим последний символ подписи
    const broken = cookieValue.slice(0, -1) + (cookieValue.endsWith('0') ? '1' : '0');
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${broken}`).c)).toBeNull();
  });

  it('getCurrentUser: cookie, подписанный для другого ключа, отклоняется', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const other = createLocalAuth({ apiKey: 'other-key' });
    const { c, headers } = makeContext();
    other.setSessionCookie(c);
    const foreignCookie = extractCookieValue(headers.get('Set-Cookie'))!;

    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${foreignCookie}`).c)).toBeNull();
  });

  it('getCurrentUser: отсутствие cookie и Bearer → null', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    expect(auth.getCurrentUser(makeContext().c)).toBeNull();
  });

  it('clearSessionCookie стирает cookie (Max-Age=0)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.clearSessionCookie(c);

    const setCookie = headers.get('Set-Cookie');
    expect(setCookie).toContain(`${COOKIE_NAME}=`);
    expect(setCookie).toContain('Max-Age=0');
  });

  it('requireAuth: пропускает с валидным cookie и отдаёт 401 без него', async () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const app = new Hono();
    app.use('*', auth.requireAuth);
    app.get('/x', (c) => c.json({ ok: true }));

    // Без авторизации — 401
    const unauth = await app.request('http://localhost/x');
    expect(unauth.status).toBe(401);

    // С валидным cookie — 200 и user в контексте
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);
    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;
    const authed = await app.request('http://localhost/x', {
      headers: { Cookie: `${COOKIE_NAME}=${cookieValue}` },
    });
    expect(authed.status).toBe(200);
  });

  it('spa-login ставит cookie, после чего requireAuth проходит (интеграция роутов)', async () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const app = new Hono();
    app.post('/auth/spa-login', async (c) => {
      const body = await c.req.json();
      if (body.api_key !== API_KEY) return c.json({ error: 'bad' }, 401);
      auth.setSessionCookie(c);
      return c.json({ user: { id: 'local' } });
    });
    app.use('/api/*', auth.requireAuth);
    app.get('/api/v2/projects', (c) => c.json({ projects: [] }));

    const login = await app.request('http://localhost/auth/spa-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: API_KEY }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get('Set-Cookie');
    expect(setCookie).toContain(`${COOKIE_NAME}=`);

    const cookieValue = extractCookieValue(setCookie!)!;
    const projects = await app.request('http://localhost/api/v2/projects', {
      headers: { Cookie: `${COOKIE_NAME}=${cookieValue}` },
    });
    expect(projects.status).toBe(200);
  });
});

describe('createLocalAuth (service-key, ADR-052)', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-svc-auth-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  function makeAuthedApp(auth: ReturnType<typeof createLocalAuth>) {
    const app = new Hono();
    app.use('/api/*', auth.requireAuth);
    app.get('/api/v2/whoami', (c) => c.json({
      user: c.get('user' as never),
      serviceKey: c.get('serviceKey' as never) ?? null,
    }));
    return app;
  }

  it('валидный service-key → 200, синтетический пользователь и credential в контексте', async () => {
    const store = new ServiceApiKeyStore({ dataDir });
    const created = await store.create(
      { label: 'gateway', scopes: ['events:ingest'], roles: [GlobalRole.LEAD], allowedProjects: ['p1'] },
      'owner-1',
    );
    const auth = createLocalAuth({
      apiKey: API_KEY,
      resolveServiceKey: async (raw) => {
        const resolved = await store.resolveBySecret(raw);
        if (!resolved) return null;
        const key = resolved.key;
        return {
          user: {
            id: `service:${key.id}`,
            username: key.label,
            roles: [...key.roles],
            preferredLanguage: 'ru',
            createdAt: key.createdAt,
            teamRole: key.roles[0] ?? 'USER',
            notes: '',
            interviewCompleted: false,
            isLocal: false,
          },
          credential: resolved.credential,
        };
      },
    });

    const app = makeAuthedApp(auth);
    const res = await app.request('http://localhost/api/v2/whoami', {
      headers: { Authorization: `Bearer ${created.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { user: { id: string; roles: string[] }; serviceKey: { keyId: string; scopes: string[]; allowedProjects?: string[] } };
    expect(body.user.id).toBe(`service:${created.id}`);
    expect(body.user.roles).toEqual(['LEAD']);
    expect(body.serviceKey.keyId).toBe(created.id);
    expect(body.serviceKey.scopes).toEqual(['events:ingest']);
    expect(body.serviceKey.allowedProjects).toEqual(['p1']);
  });

  it('неизвестный service-key → 401; резолвер не задан → 401', async () => {
    const store = new ServiceApiKeyStore({ dataDir });
    const auth = createLocalAuth({
      apiKey: API_KEY,
      resolveServiceKey: async (raw) => {
        const resolved = await store.resolveBySecret(raw);
        if (!resolved) return null;
        return {
          user: {
            id: `service:${resolved.key.id}`,
            username: resolved.key.label,
            roles: [...resolved.key.roles],
            preferredLanguage: 'ru',
            createdAt: resolved.key.createdAt,
            teamRole: 'USER',
            notes: '',
            interviewCompleted: false,
            isLocal: false,
          },
          credential: resolved.credential,
        };
      },
    });
    const app = makeAuthedApp(auth);
    expect((await app.request('http://localhost/api/v2/whoami', {
      headers: { Authorization: 'Bearer synth_svc_unknown' },
    })).status).toBe(401);

    // Без резолвера service-key не проходит, обычный ключ — работает.
    const plain = createLocalAuth({ apiKey: API_KEY });
    const plainApp = makeAuthedApp(plain);
    expect((await plainApp.request('http://localhost/api/v2/whoami', {
      headers: { Authorization: 'Bearer synth_svc_unknown' },
    })).status).toBe(401);
    expect((await plainApp.request('http://localhost/api/v2/whoami', {
      headers: { Authorization: `Bearer ${API_KEY}` },
    })).status).toBe(200);
  });
});

describe('createLocalAuth (TTL cookie-сессии, auth.sessionMaxAgeMinutes)', () => {
  /** Достать `Max-Age` из заголовка `Set-Cookie`. */
  function maxAgeOf(setCookie: string | undefined): number {
    const match = setCookie?.match(/Max-Age=(\d+)/);
    expect(match, `нет Max-Age в "${setCookie}"`).not.toBeNull();
    return Number(match![1]);
  }

  it('по умолчанию Max-Age = 24 ч (86400 с)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);
    expect(maxAgeOf(headers.get('Set-Cookie'))).toBe(86400);
  });

  it('TTL из геттера попадает в Set-Cookie (обе личности)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: () => 3600 });
    const session = makeContext();
    auth.setSessionCookie(session.c);
    expect(maxAgeOf(session.headers.get('Set-Cookie'))).toBe(3600);

    const server = makeContext();
    auth.setServerUserCookie(server.c, { id: 'u-1', username: 'lucky', roles: ['ADMIN'] });
    expect(maxAgeOf(server.headers.get('Set-Cookie'))).toBe(3600);
  });

  it('изменение геттера применяется к следующему вызову (живая настройка)', () => {
    let ttl = 1800;
    const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: () => ttl });

    const first = makeContext();
    auth.setSessionCookie(first.c);
    expect(maxAgeOf(first.headers.get('Set-Cookie'))).toBe(1800);

    // Runtime-правка `auth.sessionMaxAgeMinutes` (Admin → 90 мин).
    ttl = 90 * 60;
    const second = makeContext();
    auth.setSessionCookie(second.c);
    expect(maxAgeOf(second.headers.get('Set-Cookie'))).toBe(5400);
  });

  it('статическое число TTL тоже принимается', () => {
    const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: 7200 });
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);
    expect(maxAgeOf(headers.get('Set-Cookie'))).toBe(7200);
  });

  it('невалидный TTL от геттера — фоллбек на 24 ч (cookie не бессрочная)', () => {
    for (const bad of [0, -60, Number.NaN, Number.POSITIVE_INFINITY]) {
      const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: () => bad });
      const { c, headers } = makeContext();
      auth.setSessionCookie(c);
      expect(maxAgeOf(headers.get('Set-Cookie')), `bad=${bad}`).toBe(86400);
    }
  });
});

/**
 * B1: cookie-сессия несёт `iat` (секунды epoch), и сервер проверяет возраст
 * против **текущего** TTL. Уже выданные сессии живут не «вечно»: сократили TTL
 * — они истекают сразу (решение владельца 2026-11-29); v1/v2 не принимаются.
 */
describe('createLocalAuth: cookie v3 (iat) — срок жизни и отказ от старых форматов', () => {
  const BASE_MS = Date.UTC(2026, 10, 29, 12, 0, 0);

  /** Управляемые часы теста (epoch ms) — без ожидания реального времени. */
  function makeClock(startMs: number) {
    let nowMs = startMs;
    return {
      now: () => nowMs,
      advanceSeconds: (seconds: number) => { nowMs += seconds * 1000; },
    };
  }

  /** Выдать cookie и вернуть её значение (без атрибутов). */
  function issue(auth: ReturnType<typeof createLocalAuth>): string {
    const { c, headers } = makeContext();
    auth.setSessionCookie(c);
    return extractCookieValue(headers.get('Set-Cookie'))!;
  }

  it('v3 roundtrip: payload {v:3, kind:"local", iat} и cookie принимается', () => {
    const clock = makeClock(BASE_MS);
    const auth = createLocalAuth({ apiKey: API_KEY, now: clock.now });
    const cookieValue = issue(auth);

    const payload = decodeCookiePayload(cookieValue)!;
    expect(payload.v).toBe(3);
    expect(payload.kind).toBe('local');
    expect(payload.iat).toBe(Math.floor(BASE_MS / 1000));
    expect(payload.user).toBeUndefined();

    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c)?.username).toBe('local');
  });

  it('server-cookie v3 тоже несёт iat и user (гибридная личность)', () => {
    const clock = makeClock(BASE_MS);
    const auth = createLocalAuth({ apiKey: API_KEY, now: clock.now });
    const { c, headers } = makeContext();
    auth.setServerUserCookie(c, { id: 'u-1', username: 'lucky', roles: ['ADMIN'] });
    const cookieValue = extractCookieValue(headers.get('Set-Cookie'))!;

    const payload = decodeCookiePayload(cookieValue)!;
    expect(payload).toMatchObject({ v: 3, kind: 'server', iat: Math.floor(BASE_MS / 1000) });
    expect((payload.user as { username?: string }).username).toBe('lucky');
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c)?.username).toBe('lucky');
  });

  it('истёкший iat (сдвинули часы за TTL) → getCurrentUser null и 401 от requireAuth', async () => {
    const clock = makeClock(BASE_MS);
    const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: 3600, now: clock.now });
    const cookieValue = issue(auth);
    const context = (): ReturnType<typeof makeContext> => makeContext(`${COOKIE_NAME}=${cookieValue}`);

    expect(auth.getCurrentUser(context().c)).not.toBeNull();

    clock.advanceSeconds(3601);
    expect(auth.getCurrentUser(context().c)).toBeNull();

    const app = new Hono();
    app.use('*', auth.requireAuth);
    app.get('/x', (c) => c.json({ ok: true }));
    const res = await app.request('http://localhost/x', {
      headers: { Cookie: `${COOKIE_NAME}=${cookieValue}` },
    });
    expect(res.status).toBe(401);
  });

  it('ровно на границе TTL (age == TTL) cookie ещё принимается', () => {
    const clock = makeClock(BASE_MS);
    const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: 60, now: clock.now });
    const cookieValue = issue(auth);

    clock.advanceSeconds(60);
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c)).not.toBeNull();

    clock.advanceSeconds(1);
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c)).toBeNull();
  });

  it('сократили TTL → ранее выданная cookie истекла сразу', () => {
    let ttl = 24 * 3600;
    const clock = makeClock(BASE_MS);
    const auth = createLocalAuth({ apiKey: API_KEY, sessionMaxAgeSeconds: () => ttl, now: clock.now });
    const cookieValue = issue(auth);
    const context = (): ReturnType<typeof makeContext> => makeContext(`${COOKIE_NAME}=${cookieValue}`);

    clock.advanceSeconds(40 * 60); // 40 минут
    expect(auth.getCurrentUser(context().c)).not.toBeNull(); // 24 ч — жива

    // Админка: TTL 30 минут — сессия, выданная 40 минут назад, сразу истекает.
    ttl = 30 * 60;
    expect(auth.getCurrentUser(context().c)).toBeNull();
  });

  it('v1 (подписанный apiKey) отклоняется — формат без срока выдачи', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const legacy = signRaw(API_KEY, API_KEY);
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${legacy}`).c)).toBeNull();
  });

  it('v2 ({v:2, kind, user} без iat) отклоняется', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const v2 = signRaw(JSON.stringify({
      v: 2,
      kind: 'server',
      user: { id: 'u-1', username: 'lucky', roles: ['ADMIN'] },
    }), API_KEY);
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${v2}`).c)).toBeNull();
  });

  it('v3 без iat (подписан корректно, но поле отсутствует) отклоняется', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const noIat = signRaw(JSON.stringify({ v: 3, kind: 'local' }), API_KEY);
    expect(auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${noIat}`).c)).toBeNull();
  });

  it('iat в будущем: допуск 60 с, дальше — отказ (clock skew)', () => {
    // Cookie выдана часами, убежавшими вперёд на 30 с — допустимо.
    const ahead = createLocalAuth({ apiKey: API_KEY, now: () => BASE_MS + 30_000 });
    const aheadCookie = issue(ahead);

    // Сервер с «правильными» часами.
    const verifier = createLocalAuth({ apiKey: API_KEY, now: () => BASE_MS });
    expect(verifier.getCurrentUser(makeContext(`${COOKIE_NAME}=${aheadCookie}`).c)).not.toBeNull();

    // Сдвиг 120 с — уже не перекос часов: отклоняем.
    const farAhead = createLocalAuth({ apiKey: API_KEY, now: () => BASE_MS + 120_000 });
    const farCookie = issue(farAhead);
    expect(verifier.getCurrentUser(makeContext(`${COOKIE_NAME}=${farCookie}`).c)).toBeNull();
  });
});

/**
 * Флаг `Secure` cookie-сессии standalone.
 *
 * До фикса cookie `synth_session` выдавалась БЕЗ `Secure` вообще — по http-схеме
 * она могла уйти открытым текстом, если инстанс опубликован наружу без прокси.
 * Теперь: автоопределение по запросу (https/`X-Forwarded-Proto`) плюс явное
 * управление `auth.cookieSecure`/`SYNTH_COOKIE_SECURE` с приоритетом над авто.
 */
describe('createLocalAuth (флаг Secure cookie-сессии)', () => {
  const SERVER_USER = { id: 'u-1', username: 'lucky', roles: ['ADMIN'] };

  /** Контекст с URL/заголовками — для проверки автоопределения https. */
  function makeRequestContext(opts: { url?: string; forwardedProto?: string } = {}): {
    c: ContextLike;
    headers: Map<string, string>;
  } {
    const headers = new Map<string, string>();
    return {
      headers,
      c: {
        req: {
          header: (name: string) => {
            if (name.toLowerCase() === 'x-forwarded-proto') return opts.forwardedProto;
            return undefined;
          },
          ...(opts.url ? { url: opts.url } : {}),
        },
        header: (name: string, value: string) => {
          headers.set(name, value);
        },
      },
    };
  }

  it('https-запрос → Set-Cookie содержит Secure (local и server cookie)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });

    const local = makeRequestContext({ url: 'https://synth.example.test/auth/spa-login' });
    auth.setSessionCookie(local.c);
    expect(local.headers.get('Set-Cookie')).toContain('Secure');

    const server = makeRequestContext({ url: 'https://synth.example.test/auth/login' });
    auth.setServerUserCookie(server.c, SERVER_USER);
    expect(server.headers.get('Set-Cookie')).toContain('Secure');
  });

  it('http-запрос → Secure нет (иначе локальный вход по http сломался бы)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const http = makeRequestContext({ url: 'http://127.0.0.1:4300/auth/spa-login' });
    auth.setSessionCookie(http.c);
    const setCookie = http.headers.get('Set-Cookie')!;
    expect(setCookie).not.toContain('Secure');
    // Остальные атрибуты на месте — регресса по B1 нет.
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
  });

  it('за TLS-прокси (X-Forwarded-Proto: https) → Secure ставится', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    // До Node схема уже http — решает заголовок прокси.
    const proxied = makeRequestContext({
      url: 'http://core:4300/auth/login',
      forwardedProto: 'https',
    });
    auth.setServerUserCookie(proxied.c, SERVER_USER);
    expect(proxied.headers.get('Set-Cookie')).toContain('Secure');

    // Несколько значений (цепочка прокси) — берётся первое.
    const chain = makeRequestContext({
      url: 'http://core:4300/auth/login',
      forwardedProto: 'https, http',
    });
    auth.setSessionCookie(chain.c);
    expect(chain.headers.get('Set-Cookie')).toContain('Secure');

    // `http` в заголовке — флага нет.
    const plain = makeRequestContext({ url: 'http://core:4300/auth/login', forwardedProto: 'http' });
    auth.setSessionCookie(plain.c);
    expect(plain.headers.get('Set-Cookie')).not.toContain('Secure');
  });

  it('X-Forwarded-Proto не МОЖЕТ снять Secure с https-запроса (заголовок клиент-контролируем)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    // Схема запроса авторитетнее заголовка: подделанный `http` не ослабляет cookie.
    const httpsSpoofed = makeRequestContext({
      url: 'https://synth.example.test/auth/login',
      forwardedProto: 'http',
    });
    auth.setSessionCookie(httpsSpoofed.c);
    expect(httpsSpoofed.headers.get('Set-Cookie')).toContain('Secure');

    const serverSpoofed = makeRequestContext({
      url: 'https://synth.example.test/auth/login',
      forwardedProto: 'http, https',
    });
    auth.setServerUserCookie(serverSpoofed.c, SERVER_USER);
    expect(serverSpoofed.headers.get('Set-Cookie')).toContain('Secure');
  });

  it('явный true (config/env) приоритетнее автоопределения: http → есть', () => {
    const auth = createLocalAuth({ apiKey: API_KEY, cookieSecure: true });
    const http = makeRequestContext({ url: 'http://127.0.0.1:4300/auth/login' });
    auth.setSessionCookie(http.c);
    expect(http.headers.get('Set-Cookie')).toContain('Secure');
  });

  it('явный false приоритетнее автоопределения: https → нет + однократный warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const auth = createLocalAuth({ apiKey: API_KEY, cookieSecure: false });
      const https = makeRequestContext({ url: 'https://synth.example.test/auth/login' });
      auth.setServerUserCookie(https.c, SERVER_USER);
      expect(https.headers.get('Set-Cookie')).not.toContain('Secure');

      const warnings = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('без флага Secure'));
      expect(warnings).toHaveLength(1);
      // В предупреждении нет ни значения cookie, ни адреса (инвариант 13).
      expect(warnings[0]).not.toContain('synth_session=');
    } finally {
      warn.mockRestore();
    }
  });

  it('геттер cookieSecure читается на каждую выдачу (runtime-настройка)', () => {
    let secure: boolean | undefined = undefined;
    const auth = createLocalAuth({ apiKey: API_KEY, cookieSecure: () => secure });

    const http = makeRequestContext({ url: 'http://127.0.0.1:4300/auth/login' });
    auth.setSessionCookie(http.c);
    expect(http.headers.get('Set-Cookie')).not.toContain('Secure');

    secure = true;
    const http2 = makeRequestContext({ url: 'http://127.0.0.1:4300/auth/login' });
    auth.setSessionCookie(http2.c);
    expect(http2.headers.get('Set-Cookie')).toContain('Secure');
  });

  it('clearSessionCookie повторяет флаг выдачи (иначе браузер не удалит запись)', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const ctx = makeRequestContext({ url: 'https://synth.example.test/auth/logout' });
    auth.clearSessionCookie(ctx.c);
    const setCookie = ctx.headers.get('Set-Cookie')!;
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('Max-Age=0');
  });

  it('cookie с Secure читается на http-запросе: сервер флаг не проверяет', () => {
    const auth = createLocalAuth({ apiKey: API_KEY });
    const issued = makeRequestContext({ url: 'https://synth.example.test/auth/login' });
    auth.setServerUserCookie(issued.c, SERVER_USER);
    const cookieValue = extractCookieValue(issued.headers.get('Set-Cookie'))!;

    // Отправляем ту же cookie «по http» — валидация сессии от флага не зависит
    // (Secure — инструкция браузеру, а не серверное условие).
    const user = auth.getCurrentUser(makeContext(`${COOKIE_NAME}=${cookieValue}`).c);
    expect(user?.username).toBe('lucky');
  });
});
