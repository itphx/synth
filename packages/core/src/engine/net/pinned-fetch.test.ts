/**
 * PROP-100 (вариант B): пиннинг проверенного адреса — тесты критериев готовности.
 *
 * Критерии документа (каждый — отдельный test):
 * 1. структурный страж: DNS-резолв на хоп ровно один и он же — источник адреса
 *    соединения (второго резолва вне policy-хука нет);
 * 2. flip-flop: резолвер отдаёт то разрешённый, то запрещённый адрес —
 *    соединение идёт только на проверенный, ловушка на запрещённом не получает
 *    запросов;
 * 3. deny внутри резолвера: адрес из политики → отказ **без** HTTP-запроса
 *    (ошибка политики, а не таймаут) + запись `pinned_denied` в журнал egress;
 * 4. TLS по hostname: сертификат валидируется по имени (`servername`), а не по
 *    IP — подключение к тому же адресу с «чужим» именем падает, с совпадающим
 *    проходит.
 *
 * Тесты герметичны: реального DNS нет (резолвер инжектится), серверы — на
 * loopback-адресах `127.0.0.2` (разрешённый) и `127.0.0.1` (запрещённый ловушкой).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import * as undici from 'undici';
import { DEFAULT_MCP_PRIVATE_CIDRS, resolveProxyConfig } from '@itphx/synth-shared';
import type { EgressPolicy } from '@itphx/synth-shared';
import { EgressBlockedError, fetchWithEgressGuard } from './egress-guard.js';
import type { EgressLogEvent } from './egress-guard.js';
import {
  EgressPinnedDeniedError,
  PINNED_DISPATCHER_TTL_MS,
  _resetPinnedDispatchersForTests,
  createPinnedDispatcher,
  createPinnedFetch,
  createPinnedLookup,
  evaluatePinnedAddress,
  findPinnedDenial,
} from './pinned-fetch.js';
import type { PinnedLookup } from './pinned-fetch.js';
import {
  _resetTlsTrustForTests,
  applyGlobalTlsTrust,
} from '../../security/tls.js';
import { resetEgressProxyState, setEgressProxyConfig } from '../../security/proxy-state.js';
import { closeTestServer } from '../../test-helpers/close-server.js';

/** Разрешённый адрес (loopback-сеть /8, но политика его не запрещает). */
const ALLOWED_IP = '127.0.0.2';
/** Запрещённый адрес — «ловушка»: запросов на него быть не должно. */
const DENIED_IP = '127.0.0.1';

/**
 * Политика теста: запрещён **только** 127.0.0.1/32.
 *
 * Так `ALLOWED_IP` (`127.0.0.2`) разрешён без исключений, а `DENIED_IP` —
 * запрещён: оба адреса локальны, поэтому ловушка и сервер-цель различимы по
 * адресу, а не по доступности сети.
 */
const TEST_POLICY: EgressPolicy = {
  mode: 'deny',
  list: [`${DENIED_IP}/32`],
  exceptions: [],
};

interface LocalServer {
  port: number;
  requests: string[];
  url: (host: string) => string;
  server: Server;
}

/** HTTP-сервер на конкретном адресе (счётчик запросов для проверки ловушки). */
async function startServer(
  address: string,
  handler?: (path: string, res: import('node:http').ServerResponse) => void,
  port = 0,
): Promise<LocalServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    requests.push(path);
    if (handler) {
      handler(path, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(port, address, () => resolve()));
  const bound = (server.address() as AddressInfo).port;
  return {
    port: bound,
    requests,
    url: (host: string): string => `http://${host}:${bound}/`,
    server,
  };
}

/** Резолвер-заглушка: имя → адреса, с учётом счётчика вызовов. */
function resolverOf(map: Record<string, string[]>): {
  resolver: (host: string) => Promise<string[]>;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    resolver: async (host: string): Promise<string[]> => {
      calls.push(host);
      const addresses = map[host];
      if (!addresses) throw new Error(`ENOTFOUND ${host}`);
      return addresses;
    },
  };
}

/** Ошибка из промиса (для проверок типа/причины). */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('ожидалось отклонение промиса, но он завершился успешно');
}

beforeEach(() => {
  _resetPinnedDispatchersForTests();
});

afterEach(() => {
  _resetPinnedDispatchersForTests();
  _resetTlsTrustForTests();
  resetEgressProxyState();
  undici.setGlobalDispatcher(new undici.Agent());
});

describe('PROP-100: createPinnedLookup — сверка адресов в резолвере коннекта', () => {
  /** Прогон lookup и приведение результата к одному виду. */
  async function lookupResult(
    lookup: PinnedLookup,
    host: string,
  ): Promise<{ addresses?: Array<{ address: string; family: number }>; error?: Error }> {
    return await new Promise((resolve) => {
      lookup(host, { all: true }, (error, addressesOrAddress) => {
        if (error) resolve({ error });
        else resolve({ addresses: addressesOrAddress as Array<{ address: string; family: number }> });
      });
    });
  }

  it('возвращает проверенные адреса (все разрешены политикой)', async () => {
    const { resolver } = resolverOf({ 'public.example': ['93.184.216.34', '2606:4700:4700::1111'] });
    const lookup = createPinnedLookup({ resolveHost: resolver, policy: { mode: 'deny', list: [...DEFAULT_MCP_PRIVATE_CIDRS], exceptions: [] } });

    const result = await lookupResult(lookup, 'public.example');

    expect(result.error).toBeUndefined();
    expect(result.addresses).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
  });

  it('адрес из DEFAULT_MCP_PRIVATE_CIDRS → ошибка резолва (EAGAIN), адрес не отдан', async () => {
    const { resolver } = resolverOf({ 'meta.example': ['169.254.169.254'] });
    const lookup = createPinnedLookup({ resolveHost: resolver, policy: { mode: 'deny', list: [...DEFAULT_MCP_PRIVATE_CIDRS], exceptions: [] } });

    const result = await lookupResult(lookup, 'meta.example');

    expect(result.addresses).toBeUndefined();
    expect(result.error).toBeInstanceOf(EgressPinnedDeniedError);
    expect((result.error as EgressPinnedDeniedError).code).toBe('EAGAIN');
    expect((result.error as EgressPinnedDeniedError).matchedRule).toBe('169.254.0.0/16');
  });

  it('multi-A с одним запрещённым адресом → отказ целиком (fail-closed, паритет с guard)', async () => {
    const { resolver } = resolverOf({ 'mixed.example': ['93.184.216.34', DENIED_IP] });
    const lookup = createPinnedLookup({ resolveHost: resolver, policy: TEST_POLICY });

    const result = await lookupResult(lookup, 'mixed.example');

    expect(result.addresses).toBeUndefined();
    expect(findPinnedDenial(result.error)).toBeInstanceOf(EgressPinnedDeniedError);
  });

  it('IPv4-mapped IPv6 нормализуется и тоже запрещается', async () => {
    const { resolver } = resolverOf({ 'mapped.example': ['::ffff:127.0.0.1'] });
    const lookup = createPinnedLookup({ resolveHost: resolver, policy: TEST_POLICY });

    const result = await lookupResult(lookup, 'mapped.example');

    expect(result.addresses).toBeUndefined();
    expect(findPinnedDenial(result.error)?.matchedRule).toBe(`${DENIED_IP}/32`);
  });

  it('пустой резолв / ошибка резолвера → отказ (fail-closed)', async () => {
    const empty = createPinnedLookup({ resolveHost: async () => [], policy: TEST_POLICY });
    expect(findPinnedDenial((await lookupResult(empty, 'empty.example')).error)).toBeInstanceOf(
      EgressPinnedDeniedError,
    );

    const failing = createPinnedLookup({
      resolveHost: async () => {
        throw new Error('EAI_AGAIN');
      },
      policy: TEST_POLICY,
    });
    expect(findPinnedDenial((await lookupResult(failing, 'fail.example')).error)?.code).toBe('EAGAIN');
  });

  it('allow без адресных правил ничего не разрешает (паритет с evaluateMcpNetworkAccess)', async () => {
    const { resolver, calls } = resolverOf({ 'host.example': [ALLOWED_IP] });
    const lookup = createPinnedLookup({
      resolveHost: resolver,
      policy: { mode: 'allow', list: ['*.example'], exceptions: [] },
    });

    const result = await lookupResult(lookup, 'host.example');

    // Хостнейм-правило не адрес: адрес проверить нечем — в allow это запрет.
    expect(findPinnedDenial(result.error)).toBeInstanceOf(EgressPinnedDeniedError);
    expect(calls).toEqual(['host.example']);
  });

  it('deny без адресных правил ничего не запрещает (паритет: имена проверяет guard)', async () => {
    const { resolver } = resolverOf({ 'host.example': [ALLOWED_IP] });
    const lookup = createPinnedLookup({
      resolveHost: resolver,
      policy: { mode: 'deny', list: ['*.example'], exceptions: [] },
    });

    const result = await lookupResult(lookup, 'host.example');

    expect(result.error).toBeUndefined();
    expect(result.addresses).toEqual([{ address: ALLOWED_IP, family: 4 }]);
  });

  it('evaluatePinnedAddress: deny/allow/exceptions/мусор', () => {
    expect(evaluatePinnedAddress(ALLOWED_IP, TEST_POLICY)).toEqual({ allowed: true });
    expect(evaluatePinnedAddress(DENIED_IP, TEST_POLICY)).toEqual({
      allowed: false,
      matchedRule: `${DENIED_IP}/32`,
    });
    expect(evaluatePinnedAddress(ALLOWED_IP, { mode: 'allow', list: [`${ALLOWED_IP}/32`], exceptions: [] }))
      .toEqual({ allowed: true, matchedRule: `${ALLOWED_IP}/32` });
    expect(evaluatePinnedAddress(DENIED_IP, { mode: 'allow', list: [`${ALLOWED_IP}/32`], exceptions: [] }).allowed)
      .toBe(false);
    // Исключение разрешает запрещённый адрес, но не отменяет политику для соседей.
    expect(evaluatePinnedAddress(DENIED_IP, { ...TEST_POLICY, exceptions: [`${DENIED_IP}/32`] }).allowed).toBe(true);
    expect(evaluatePinnedAddress('не-адрес', TEST_POLICY)).toEqual({ allowed: false, matchedRule: 'invalid-address' });
  });
});

describe('PROP-100, критерий 1: один резолв на хоп, он же источник адреса соединения', () => {
  it('fetchWithEgressGuard: резолвер вызван ровно один раз, соединение идёт по его ответу', async () => {
    const target = await startServer(ALLOWED_IP);
    // Имя не существует в реальном DNS: запрос может пройти только если
    // транспорт соединился ровно по адресу, который вернул инъецированный резолвер.
    const { resolver, calls } = resolverOf({ 'pinned.example': [ALLOWED_IP] });

    try {
      const response = await fetchWithEgressGuard(
        target.url('pinned.example'),
        {},
        { policy: TEST_POLICY, resolveHost: resolver },
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
      expect(target.requests).toHaveLength(1);
      // Главное утверждение критерия: один вызов на хоп (второго резолва нет).
      expect(calls).toEqual(['pinned.example']);
    } finally {
      await closeTestServer(target.server);
    }
  });

  it('два хопа (редирект) — по одному резолву на каждый, ни одного лишнего', async () => {
    const target = await startServer(ALLOWED_IP, (path, res) => {
      if (path === '/redirect') {
        res.writeHead(302, { location: '/final' }).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    });
    const { resolver, calls } = resolverOf({ 'hop.example': [ALLOWED_IP] });

    try {
      const response = await fetchWithEgressGuard(
        `http://hop.example:${target.port}/redirect`,
        {},
        { policy: TEST_POLICY, resolveHost: resolver, maxHops: 2 },
      );

      expect(response.status).toBe(200);
      expect(target.requests).toEqual(['/redirect', '/final']);
      // Два хопа — два резолва (по одному на хоп): второго резолва на хоп нет.
      expect(calls).toEqual(['hop.example', 'hop.example']);
    } finally {
      await closeTestServer(target.server);
    }
  });
});

describe('PROP-100, критерий 2: flip-flop DNS — соединение только с проверенным адресом', () => {
  it('резолвер чередует адреса: запрос уходит на разрешённый, ловушка молчит', async () => {
    const allowed = await startServer(ALLOWED_IP);
    // Ловушка на том же порту, но на запрещённом адресе: если бы транспорт
    // соединился по ответу второго резолва, запрос пришёл бы сюда.
    const trap = await startServer(DENIED_IP, undefined, allowed.port);

    const answers: string[][] = [[ALLOWED_IP], [DENIED_IP], [ALLOWED_IP]];
    let call = 0;
    const resolver = async (): Promise<string[]> => answers[Math.min(call++, answers.length - 1)]!;

    try {
      const first = await fetchWithEgressGuard(
        `http://flip-1.example:${allowed.port}/`,
        {},
        { policy: TEST_POLICY, resolveHost: resolver },
      );
      expect(first.status).toBe(200);
      expect(allowed.requests).toHaveLength(1);
      expect(trap.requests).toHaveLength(0);

      // Второй хост → новое соединение → резолвер отдаёт запрещённый адрес.
      const denied = await rejection(
        fetchWithEgressGuard(
          `http://flip-2.example:${allowed.port}/`,
          {},
          { policy: TEST_POLICY, resolveHost: resolver },
        ),
      );
      expect(denied).toBeInstanceOf(EgressBlockedError);
      expect((denied as EgressBlockedError).matchedRule).toBe(`${DENIED_IP}/32`);
      expect(allowed.requests).toHaveLength(1);
      expect(trap.requests).toHaveLength(0);

      // Третья попытка снова получает разрешённый адрес — соединение проходит.
      const third = await fetchWithEgressGuard(
        `http://flip-3.example:${allowed.port}/`,
        {},
        { policy: TEST_POLICY, resolveHost: resolver },
      );
      expect(third.status).toBe(200);
      expect(allowed.requests).toHaveLength(2);
      expect(trap.requests).toHaveLength(0);
    } finally {
      await closeTestServer(trap.server);
      await closeTestServer(allowed.server);
    }
  });

  it('смена ответа не помогает: один запрещённый адрес в multi-A ответе рушит соединение', async () => {
    const allowed = await startServer(ALLOWED_IP);
    const { resolver } = resolverOf({ 'flip.example': [ALLOWED_IP, DENIED_IP] });

    try {
      const error = await rejection(
        fetchWithEgressGuard(`http://flip.example:${allowed.port}/`, {}, { policy: TEST_POLICY, resolveHost: resolver }),
      );
      expect(error).toBeInstanceOf(EgressBlockedError);
      expect(allowed.requests).toHaveLength(0);
    } finally {
      await closeTestServer(allowed.server);
    }
  });
});

describe('PROP-100, критерий 3: deny внутри резолвера — отказ без HTTP-запроса', () => {
  it('запрещённый адрес → EgressBlockedError (не таймаут), ловушка не получает запрос, журнал pinned_denied', async () => {
    const trap = await startServer(DENIED_IP);
    const { resolver } = resolverOf({ 'blocked.example': [DENIED_IP] });
    const log = vi.fn<(event: EgressLogEvent) => void>();

    try {
      const started = Date.now();
      const error = await rejection(
        fetchWithEgressGuard(
          trap.url('blocked.example'),
          {},
          { policy: TEST_POLICY, resolveHost: resolver, scope: 'web_fetch', log },
        ),
      );

      expect(error).toBeInstanceOf(EgressBlockedError);
      expect((error as EgressBlockedError).matchedRule).toBe(`${DENIED_IP}/32`);
      expect((error as Error).message).toMatch(/запрещён сетевой политикой/);
      expect((error as Error).message).toMatch(/при подключении/);
      // Отказ политики, а не таймаут: ответ мгновенный.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(trap.requests).toHaveLength(0);

      // Наблюдаемость: причина `pinned_denied` и сработавшее правило — в журнале.
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toMatchObject({
        scope: 'web_fetch',
        status: 'blocked',
        reason: 'pinned_denied',
        matchedRule: `${DENIED_IP}/32`,
      });
    } finally {
      await closeTestServer(trap.server);
    }
  });

  it('прямой вызов диспетчера: соединения нет, ошибка — EAGAIN с причиной', async () => {
    const trap = await startServer(DENIED_IP);
    const { resolver } = resolverOf({ 'blocked.example': [DENIED_IP] });

    try {
      const dispatcher = await createPinnedDispatcher({
        policy: TEST_POLICY,
        resolveHost: resolver,
        host: 'blocked.example',
      });
      const error = await rejection(
        undici.fetch(trap.url('blocked.example'), { dispatcher: dispatcher as never }),
      );

      expect(findPinnedDenial(error)).toBeInstanceOf(EgressPinnedDeniedError);
      expect(trap.requests).toHaveLength(0);
    } finally {
      await closeTestServer(trap.server);
    }
  });
});

describe('PROP-100, критерий 4: TLS валидируется по hostname, а не по IP', () => {
  const FIX_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'security', '__fixtures__');
  const CERT_PEM = readFileSync(join(FIX_DIR, 'tls-test-selfsigned.pem'), 'utf-8');
  const KEY_PEM = readFileSync(join(FIX_DIR, 'tls-test-selfsigned.key'), 'utf-8');
  /** Сертификат фикстуры выпущен на `localhost` (SAN: DNS:localhost, IP:127.0.0.1). */
  const TLS_POLICY: EgressPolicy = {
    mode: 'deny',
    list: [`${DENIED_IP}/32`],
    // `localhost` — локальное имя: разрешаем hostname-исключением.
    exceptions: ['localhost'],
  };

  it('имя из сертификата проходит, чужое имя при том же адресе — нет', async () => {
    const server = createHttpsServer({ cert: CERT_PEM, key: KEY_PEM }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('tls-ok');
    });
    await new Promise<void>((resolve) => server.listen(0, ALLOWED_IP, () => resolve()));
    const { port } = server.address() as AddressInfo;
    // Доверие процесса = CA фикстуры: без этого самоподписанный серт не пройдёт.
    await applyGlobalTlsTrust({ ca: CERT_PEM, rejectUnauthorized: true });
    const resolver = async (): Promise<string[]> => [ALLOWED_IP];

    try {
      // `servername` = localhost → сертификат совпадает по имени.
      const ok = await fetchWithEgressGuard(
        `https://localhost:${port}/`,
        {},
        { policy: TLS_POLICY, resolveHost: resolver },
      );
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe('tls-ok');

      // Тот же адрес, но имя не из сертификата → TLS-ошибка имени (не IP):
      // значит проверка идёт по hostname (`servername`), как и требует инвариант.
      const mismatch = await rejection(
        fetchWithEgressGuard(
          `https://mismatched.example:${port}/`,
          {},
          { policy: TLS_POLICY, resolveHost: resolver },
        ),
      );
      const cause = (mismatch as { cause?: { code?: string } }).cause;
      expect(cause?.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
      expect(findPinnedDenial(mismatch)).toBeUndefined();
    } finally {
      await closeTestServer(server);
    }
  });
});

describe('PROP-100: кэш диспетчеров и маршрут прокси', () => {
  it('диспетчер кэшируется по host+политике и пересоздаётся после TTL', async () => {
    const { resolver } = resolverOf({});
    let now = 1_000;
    const options = {
      policy: TEST_POLICY,
      resolveHost: resolver,
      host: 'cache.example',
      now: (): number => now,
    };

    const first = await createPinnedDispatcher(options);
    const second = await createPinnedDispatcher(options);
    expect(second).toBe(first);

    now += PINNED_DISPATCHER_TTL_MS + 1;
    const third = await createPinnedDispatcher(options);
    expect(third).not.toBe(first);
  });

  it('при прокси пиннинг не применяется: адрес резолвит прокси', async () => {
    const { resolver, calls } = resolverOf({ 'proxied.example': [DENIED_IP] });
    const dispatcher = await createPinnedDispatcher({
      policy: TEST_POLICY,
      resolveHost: resolver,
      host: 'proxied.example',
      proxyUrl: 'http://proxy.corp:3128',
    });

    // Прокси-диспетчер не резолвит адрес сам — запрещённый адрес не мешает.
    expect(dispatcher).toBeDefined();
    expect(calls).toHaveLength(0);
  });

  it('createPinnedFetch: direct пиннится, прокси-хост — нет', async () => {
    const target = await startServer(ALLOWED_IP);
    const { resolver, calls } = resolverOf({ 'mcp.example': [ALLOWED_IP] });

    try {
      const pinned = createPinnedFetch({
        resolvePolicy: async () => TEST_POLICY,
        resolveHost: resolver,
      });
      const response = await pinned(target.url('mcp.example'));
      expect(response.status).toBe(200);
      expect(calls).toEqual(['mcp.example']);
      expect(target.requests).toHaveLength(1);
    } finally {
      await closeTestServer(target.server);
    }
  });

  it('createPinnedFetch: при прокси адрес резолвит прокси (пиннинг не применяется)', async () => {
    // Прокси включён: `shouldProxyUrl` → true, пиннинг не включается. Проверяем
    // это по вызовам: транспорт — обычный (`globalThis.fetch`), а резолвер
    // пиннинга не позван (в противном случае был бы отказ pinned_denied по 127.0.0.1).
    setEgressProxyConfig(
      resolveProxyConfig({ proxy: { url: 'http://proxy.corp:3128', fromEnv: false } }, {}),
    );
    const fetchMock = vi.fn(async () => new Response('proxied', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { resolver, calls } = resolverOf({ 'proxied.example': [DENIED_IP] });
    const pinned = createPinnedFetch({
      resolvePolicy: async () => TEST_POLICY,
      resolveHost: resolver,
    });

    try {
      const response = await pinned('http://proxied.example/');
      expect(await response.text()).toBe('proxied');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
