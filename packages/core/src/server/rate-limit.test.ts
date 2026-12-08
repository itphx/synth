import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createRateLimiter, createRateLimitMiddleware, clientAddressKey } from './rate-limit.js';

/**
 * Ограничитель частоты core (`server/rate-limit.ts`).
 *
 * Окно фиксированное и с инъекцией часов — поэтому все сценарии (истечение
 * окна, изоляция ключей) проверяются детерминированно, без ожидания реального
 * времени.
 */
describe('createRateLimiter (фиксированное окно)', () => {
  /** Сдвигаемые часы: `advance` двигает «сейчас» вперёд. */
  function makeClock(start = 1_000_000) {
    let ts = start;
    return {
      now: () => ts,
      advance: (ms: number) => {
        ts += ms;
      },
    };
  }

  function makeApp(options: Parameters<typeof createRateLimitMiddleware>[0]) {
    const app = new Hono();
    app.post('/login', createRateLimitMiddleware(options), (c) => c.json({ ok: true }));
    return app;
  }

  it('N запросов проходят, N+1 → 429 RATE_LIMITED с Retry-After', async () => {
    const clock = makeClock();
    const app = makeApp({ max: 3, windowMs: 60_000, now: clock.now });

    for (let i = 0; i < 3; i += 1) {
      const res = await app.request('/login', { method: 'POST' });
      expect(res.status).toBe(200);
    }

    const limited = await app.request('/login', { method: 'POST' });
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.message).toContain('Превышен лимит');
    // Retry-After — секунды до конца окна (окно только началось → 60).
    expect(limited.headers.get('Retry-After')).toBe('60');
  });

  it('изоляция по ключу: другой клиент не блокируется', async () => {
    const clock = makeClock();
    const app = makeApp({ max: 2, windowMs: 60_000, now: clock.now });

    const call = (ip: string) =>
      app.request('/login', { method: 'POST', headers: { 'x-forwarded-for': ip } });

    expect((await call('10.0.0.1')).status).toBe(200);
    expect((await call('10.0.0.1')).status).toBe(200);
    expect((await call('10.0.0.1')).status).toBe(429);

    // Другой адрес — своё окно, блокировки нет.
    expect((await call('10.0.0.2')).status).toBe(200);
  });

  it('окно истекает: после windowMs запросы снова проходят', async () => {
    const clock = makeClock();
    const app = makeApp({ max: 1, windowMs: 60_000, now: clock.now });

    expect((await app.request('/login', { method: 'POST' })).status).toBe(200);
    expect((await app.request('/login', { method: 'POST' })).status).toBe(429);

    // Окно ещё не истекло — блокировка держится.
    clock.advance(59_000);
    expect((await app.request('/login', { method: 'POST' })).status).toBe(429);

    // Прошла минута — окно новое, попытки снова доступны.
    clock.advance(1_000);
    expect((await app.request('/login', { method: 'POST' })).status).toBe(200);
  });

  it('max: 0 — лимит выключен (счётчик не ведётся)', async () => {
    const clock = makeClock();
    const app = makeApp({ max: 0, windowMs: 60_000, now: clock.now });
    for (let i = 0; i < 20; i += 1) {
      expect((await app.request('/login', { method: 'POST' })).status).toBe(200);
    }
  });

  it('fail-open при отсутствии ключа: пустой ключ не блокируется', async () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: clock.now });
    expect(limiter.check('').allowed).toBe(true);
    expect(limiter.check('').allowed).toBe(true);
    // Непустой ключ — обычная семантика.
    expect(limiter.check('1.2.3.4').allowed).toBe(true);
    expect(limiter.check('1.2.3.4').allowed).toBe(false);
    limiter.stop();
  });

  it('reset(key) сбрасывает одно окно, reset() — все', async () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: clock.now });

    expect(limiter.check('a').allowed).toBe(true);
    expect(limiter.check('a').allowed).toBe(false);

    limiter.reset('a');
    expect(limiter.check('a').allowed).toBe(true);

    expect(limiter.check('b').allowed).toBe(true);
    expect(limiter.check('b').allowed).toBe(false);
    limiter.reset();
    expect(limiter.check('b').allowed).toBe(true);
    limiter.stop();
  });

  it('решение несёт remaining и limit (аддитивные заголовки ответа)', async () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ max: 2, windowMs: 60_000, now: clock.now });
    expect(limiter.check('k')).toMatchObject({ allowed: true, remaining: 1, limit: 2 });
    expect(limiter.check('k')).toMatchObject({ allowed: true, remaining: 0, limit: 2 });
    expect(limiter.check('k')).toMatchObject({ allowed: false, remaining: 0, limit: 2 });
    limiter.stop();
  });
});

/**
 * Ключ лимита: socket-адрес пира приоритетнее `X-Forwarded-For` — заголовок
 * клиент-контролируем, и доверять ему бездумно нельзя (иначе лимитер обходится
 * сменой заголовка на каждом запросе).
 */
describe('clientAddressKey', () => {
  function ctx(opts: {
    peer?: string;
    forwarded?: string;
    env?: Record<string, unknown>;
  }): Parameters<typeof clientAddressKey>[0] {
    return {
      env: opts.env ?? {},
      req: {
        header: (name: string) =>
          name.toLowerCase() === 'x-forwarded-for' ? opts.forwarded : undefined,
      },
    } as unknown as Parameters<typeof clientAddressKey>[0];
  }

  it('socket-адрес пира из env.incoming (Node-адаптер) важнее заголовка', () => {
    const c = ctx({
      env: { incoming: { socket: { remoteAddress: '192.0.2.10' } } },
      forwarded: '10.9.9.9',
    });
    expect(clientAddressKey(c)).toBe('192.0.2.10');
  });

  it('без peer-адреса — первый адрес X-Forwarded-For', () => {
    expect(clientAddressKey(ctx({ forwarded: '10.0.0.7, 10.0.0.8' }))).toBe('10.0.0.7');
  });

  it('ни peer, ни заголовка — общий бакет anonymous', () => {
    expect(clientAddressKey(ctx({}))).toBe('anonymous');
    expect(clientAddressKey(ctx({ forwarded: '   ' }))).toBe('anonymous');
  });
});

/**
 * Поведение middleware вместе с реальным роутом проверяется в
 * `routes/auth.test.ts` (ROPC-вход); здесь — только форма ответа.
 */
describe('createRateLimitMiddleware (форма ответа)', () => {
  it('превышение → 429 RATE_LIMITED + Retry-After, ответ можно переопределить', async () => {
    const app = new Hono();
    const limiter = createRateLimiter({ max: 1, windowMs: 60_000, now: () => 5_000 });
    app.post(
      '/x',
      createRateLimitMiddleware({
        max: 1,
        windowMs: 60_000,
        limiter,
        message: () => 'Слишком часто',
        onLimit: (c, decision) => {
          c.header('Retry-After', String(decision.retryAfterSeconds));
          return c.json({ error: { code: 'RATE_LIMITED', message: 'custom' } }, 429);
        },
      }),
      (c) => c.json({ ok: true }),
    );

    expect((await app.request('/x', { method: 'POST' })).status).toBe(200);
    const limited = await app.request('/x', { method: 'POST' });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: 'RATE_LIMITED', message: 'custom' } });
    expect(limited.headers.get('Retry-After')).toBe('60');
    limiter.stop();
    vi.restoreAllMocks();
  });
});
