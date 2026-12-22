/**
 * ADR-099: «длинный» egress-транспорт (`egressFetchLong`) — undici
 * `headersTimeout`/`bodyTimeout` отключены (`0`), глобальный диспетчер — с
 * прежними дефолтами undici. Диспетчер длинного транспорта строится **лениво**
 * (на первом длинном запросе) из тех же доверия/прокси.
 *
 * Проверяем конструкторы undici (Agent / ProxyAgent / Socks5ProxyAgent):
 * оборачиваем реальные классы и записываем опции, делегируя создание.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveProxyConfig } from '@itphx/synth-shared';
import {
  _resetTlsTrustForTests,
  applyGlobalTlsTrust,
  egressFetch,
  egressFetchLong,
  EgressLongSignalRequiredError,
} from './tls.js';
import type { FetchLike } from './tls.js';
import { EgressDispatcher } from './proxy-dispatcher.js';
import { LONG_EGRESS_TIMEOUTS } from './egress-request.js';
import { startFakeProxy, startFakeTarget } from '../test-helpers/fake-proxy.js';
import { startFakeSocks5Proxy } from '../test-helpers/fake-socks5-proxy.js';

const FIX_DIR = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__');
const CERT_PEM = readFileSync(join(FIX_DIR, 'tls-test-selfsigned.pem'), 'utf-8');

type AgentOpts = Record<string, unknown> | undefined;

const rec = vi.hoisted(() => ({
  agents: [] as AgentOpts[],
  proxies: [] as AgentOpts[],
  socks: [] as AgentOpts[],
}));

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const wrap = (Real: unknown, onNew: (args: unknown[]) => void) =>
    function (this: unknown, ...args: unknown[]): unknown {
      onNew(args);
      const Ctor = Real as new (...ctorArgs: unknown[]) => unknown;
      return new Ctor(...args);
    };
  return {
    ...actual,
    Agent: wrap(actual.Agent, (args) => rec.agents.push(args[0] as AgentOpts)),
    ProxyAgent: wrap(actual.ProxyAgent, (args) => rec.proxies.push(args[0] as AgentOpts)),
    Socks5ProxyAgent: wrap(actual.Socks5ProxyAgent, (args) => rec.socks.push(args[1] as AgentOpts)),
  } as unknown as typeof import('undici');
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  _resetTlsTrustForTests();
  rec.agents.length = 0;
  rec.proxies.length = 0;
  rec.socks.length = 0;
});

describe('EgressDispatcher: таймауты undici', () => {
  it('direct: timeouts → Agent с headersTimeout: 0, bodyTimeout: 0', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    const dispatcher = new EgressDispatcher({
      proxy: resolveProxyConfig({ proxy: { fromEnv: false } }, {}),
      timeouts: LONG_EGRESS_TIMEOUTS,
    });
    cleanups.push(() => dispatcher.close());

    const res = await egressFetch(`${target.url}/x`, {}, { dispatcher });
    expect(res.status).toBe(200);
    expect(rec.agents).toHaveLength(1);
    expect(rec.agents[0]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });

  it('direct без timeouts → дефолты undici (поля не переданы)', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    const dispatcher = new EgressDispatcher({
      proxy: resolveProxyConfig({ proxy: { fromEnv: false } }, {}),
    });
    cleanups.push(() => dispatcher.close());

    const res = await egressFetch(`${target.url}/x`, {}, { dispatcher });
    expect(res.status).toBe(200);
    expect(rec.agents).toHaveLength(1);
    expect(rec.agents[0]?.headersTimeout).toBeUndefined();
    expect(rec.agents[0]?.bodyTimeout).toBeUndefined();
  });

  it('прокси: timeouts → ProxyAgent с headersTimeout: 0, bodyTimeout: 0', async () => {
    const proxy = await startFakeProxy({ mode: 'tunnel' });
    const target = await startFakeTarget();
    cleanups.push(() => target.close(), () => proxy.close());
    const dispatcher = new EgressDispatcher({
      proxy: resolveProxyConfig({ proxy: { url: proxy.url, fromEnv: false } }, {}),
      timeouts: LONG_EGRESS_TIMEOUTS,
    });
    cleanups.push(() => dispatcher.close());

    const res = await egressFetch(`${target.url}/x`, {}, { dispatcher });
    expect(res.status).toBe(200);
    expect(rec.proxies).toHaveLength(1);
    expect(rec.proxies[0]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });

  it('прокси без timeouts → ProxyAgent с дефолтами undici', async () => {
    const proxy = await startFakeProxy({ mode: 'tunnel' });
    const target = await startFakeTarget();
    cleanups.push(() => target.close(), () => proxy.close());
    const dispatcher = new EgressDispatcher({
      proxy: resolveProxyConfig({ proxy: { url: proxy.url, fromEnv: false } }, {}),
    });
    cleanups.push(() => dispatcher.close());

    const res = await egressFetch(`${target.url}/x`, {}, { dispatcher });
    expect(res.status).toBe(200);
    expect(rec.proxies).toHaveLength(1);
    expect(rec.proxies[0]?.headersTimeout).toBeUndefined();
    expect(rec.proxies[0]?.bodyTimeout).toBeUndefined();
  });

  it('SOCKS5: timeouts пробрасываются в Socks5ProxyAgent', async () => {
    const socks = await startFakeSocks5Proxy();
    const target = await startFakeTarget();
    cleanups.push(() => target.close(), () => socks.close());
    const dispatcher = new EgressDispatcher({
      proxy: resolveProxyConfig({ proxy: { url: socks.url, fromEnv: false } }, {}),
      timeouts: LONG_EGRESS_TIMEOUTS,
    });
    cleanups.push(() => dispatcher.close());

    const res = await egressFetch(`${target.url}/x`, {}, { dispatcher });
    expect(res.status).toBe(200);
    expect(rec.socks).toHaveLength(1);
    expect(rec.socks[0]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });
});

describe('egressFetchLong: длинный диспетчер', () => {
  it('ленивый: до первого длинного запроса не создаётся; глобальный — с дефолтами', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true }, {});
    expect(rec.agents).toHaveLength(1);
    expect(rec.agents[0]).toMatchObject({ connect: { ca: CERT_PEM } });
    expect(rec.agents[0]?.headersTimeout).toBeUndefined();
    expect(rec.agents[0]?.bodyTimeout).toBeUndefined();

    // Короткий egress-запрос длинный диспетчер не создаёт.
    const short = await egressFetch(`${target.url}/short`, {});
    expect(short.status).toBe(200);
    expect(rec.agents).toHaveLength(1);

    // Первый длинный запрос создаёт длинный Agent (0/0).
    const long = await egressFetchLong(`${target.url}/long`, { signal: AbortSignal.timeout(10_000) });
    expect(long.status).toBe(200);
    expect(rec.agents).toHaveLength(2);
    expect(rec.agents[1]).toMatchObject({
      connect: { ca: CERT_PEM },
      headersTimeout: 0,
      bodyTimeout: 0,
    });

    // Повторный длинный запрос переиспользует тот же диспетчер.
    const again = await egressFetchLong(`${target.url}/long-2`, { signal: AbortSignal.timeout(10_000) });
    expect(again.status).toBe(200);
    expect(rec.agents).toHaveLength(2);
  });

  it('повторный applyGlobalTlsTrust сбрасывает длинный диспетчер', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true }, {});
    await egressFetchLong(`${target.url}/a`, { signal: AbortSignal.timeout(10_000) });
    expect(rec.agents).toHaveLength(2);

    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true }, {});
    expect(rec.agents).toHaveLength(3);
    await egressFetchLong(`${target.url}/b`, { signal: AbortSignal.timeout(10_000) });
    expect(rec.agents).toHaveLength(4);
    expect(rec.agents[3]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });

  it('прокси: глобальный — без timeouts, длинный — ProxyAgent с 0/0', async () => {
    const proxy = await startFakeProxy({ mode: 'tunnel' });
    const target = await startFakeTarget();
    cleanups.push(() => target.close(), () => proxy.close());
    const proxyConfig = resolveProxyConfig({ proxy: { url: proxy.url, fromEnv: false } }, {});
    await applyGlobalTlsTrust({ rejectUnauthorized: true }, { proxy: proxyConfig });

    const short = await egressFetch(`${target.url}/a`, {});
    expect(short.status).toBe(200);
    expect(rec.proxies).toHaveLength(1);
    expect(rec.proxies[0]?.headersTimeout).toBeUndefined();
    expect(rec.proxies[0]?.bodyTimeout).toBeUndefined();

    const long = await egressFetchLong(`${target.url}/b`, { signal: AbortSignal.timeout(10_000) });
    expect(long.status).toBe(200);
    expect(rec.proxies).toHaveLength(2);
    expect(rec.proxies[1]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });

  it('без доверия — фоллбэк на переданный транспорт', async () => {
    const calls: Array<RequestInit | undefined> = [];
    const impl: FetchLike = async (_input, init) => {
      calls.push(init);
      return new Response('ok');
    };
    await egressFetchLong('https://example.test/', undefined, { fetchImpl: impl });
    expect(calls).toHaveLength(1);
    expect((calls[0] as { dispatcher?: unknown } | undefined)?.dispatcher).toBeUndefined();
    expect(rec.agents).toHaveLength(0);
  });

  it('явный fetchImpl имеет приоритет: длинный диспетчер не создаётся', async () => {
    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true }, {});
    expect(rec.agents).toHaveLength(1);
    let called = 0;
    const impl: FetchLike = async () => {
      called += 1;
      return new Response('ok');
    };
    await egressFetchLong('https://example.test/', undefined, { fetchImpl: impl });
    expect(called).toBe(1);
    expect(rec.agents).toHaveLength(1);
  });

  it('инъекция dispatcher в deps без signal работает как прежде (egressFetch)', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    const dispatcher = new EgressDispatcher({
      proxy: resolveProxyConfig({ proxy: { fromEnv: false } }, {}),
    });
    cleanups.push(() => dispatcher.close());

    const res = await egressFetchLong(`${target.url}/x`, {}, { dispatcher });
    expect(res.status).toBe(200);
  });
});

describe('egressFetchLong: обязательный AbortSignal (production-путь)', () => {
  it('без signal и без инъекций — rejected Promise с EgressLongSignalRequiredError', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true }, {});
    expect(rec.agents).toHaveLength(1);

    let caught: unknown;
    try {
      await egressFetchLong(`${target.url}/no-signal`, {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EgressLongSignalRequiredError);
    expect((caught as Error).message).toContain('AbortSignal');
    // Длинный диспетчер не построен — запрос отвергнут до обращения к сети.
    expect(rec.agents).toHaveLength(1);
  });

  it('без signal возвращает rejected Promise (не синхронный throw) и без доверия', async () => {
    const promise = egressFetchLong('https://example.test/', undefined);
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toBeInstanceOf(EgressLongSignalRequiredError);
    expect(rec.agents).toHaveLength(0);
  });

  it('с signal идёт через длинный диспетчер (0/0) как раньше', async () => {
    const target = await startFakeTarget();
    cleanups.push(() => target.close());
    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true }, {});
    const res = await egressFetchLong(`${target.url}/with-signal`, {
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(200);
    expect(rec.agents).toHaveLength(2);
    expect(rec.agents[1]).toMatchObject({ headersTimeout: 0, bodyTimeout: 0 });
  });
});
