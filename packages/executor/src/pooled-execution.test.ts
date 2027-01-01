/**
 * Ленивый (пуловый) порт + реальный клиент исполнителя: единый паттерн
 * операции на пуле (PROP-135).
 *
 * Проверяется **чёрным ящиком** связка `createPooledExecutionPort` (core) →
 * `createRemoteExecutionPort` (клиент) → фейковый HTTP-сервер исполнителя:
 *
 * - браузерный пул «не запущен, потом поднялся»: `503` на `/mcp/call` →
 *   вызов дожидается готовности и возвращает успешный результат;
 * - пул пересоздан: connect-отказ → сброс кэша → `release` + новый `ensure`
 *   → самолечение;
 * - идемпотентность: `browser_click` (`idempotent:false`) при обрыве не
 *   повторяется, connect-отказ повторяется для любого тула;
 * - exec-регрессия: connect-ошибка лечится новым адресом, `400/404/500` от
 *   исполнителя не повторяются;
 * - готовность браузера: статус `idle` → повторные опросы `/mcp/servers`,
 *   `404` старого исполнителя → fallback на `/capabilities`, дедлайн не
 *   блокирует вызов навсегда.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createPooledExecutionPort,
  type ExecutionPoolKey,
  type ExecutionPoolRef,
  type ExecutionPort,
} from '@itphx/synth-core';
import { createRemoteExecutionPort, type ExecutorFetch } from './client.js';

const TOKEN = 'pooled-exec-token-1234567890';
const BROWSER_SERVER = 'playwright-mcp';

const browserKey: ExecutionPoolKey = {
  scope: 'project',
  id: 'prj_qa',
  class: 'browser',
  profile: 'browser',
};

const execKey: ExecutionPoolKey = {
  scope: 'project',
  id: 'prj_qa',
  class: 'exec',
  profile: 'default',
};

interface FakeRequest {
  method: string;
  url: string;
  body: unknown;
}
interface FakeResponse {
  status: number;
  body: unknown;
}

interface FakeExecutor {
  url: string;
  close: () => Promise<void>;
}

/** Фейковый исполнитель: `http.createServer` с JSON-ответами по маршруту. */
async function startExecutor(
  handler: (req: FakeRequest) => FakeResponse | Promise<FakeResponse>,
): Promise<FakeExecutor> {
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      void Promise.resolve(
        handler({ method: req.method ?? 'GET', url: req.url ?? '/', body }),
      ).then((out) => {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out.body));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Ответ с JSON-телом (для подменённого транспорта). */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Клиент browser-пула: транспорт — либо реальный fetch, либо подмена. */
function browserClient(url: string, fetchImpl: ExecutorFetch): ExecutionPort {
  return createRemoteExecutionPort({
    urls: [url],
    token: TOKEN,
    poolClass: 'browser',
    browserMcpServer: BROWSER_SERVER,
    fetchImpl,
  });
}

/** Клиент exec-пула. */
function execClient(url: string, fetchImpl: ExecutorFetch): ExecutionPort {
  return createRemoteExecutionPort({
    urls: [url],
    token: TOKEN,
    poolClass: 'exec',
    fetchImpl,
  });
}

/** Тело запроса к исполнителю (для проверки аргументов вызова). */
type ReqBody = { server?: string; tool?: string; arguments?: Record<string, unknown> };

afterEach(() => {
  vi.useRealTimers();
});

describe('PROP-135: браузерный пул — «не запущен, потом поднялся»', () => {
  it('503 на /mcp/call два раза, затем 200 → вызов дожидается и возвращает успех', async () => {
    let calls = 0;
    let ensures = 0;
    const callBodies: ReqBody[] = [];
    const exec = await startExecutor((req) => {
      if (req.url === '/mcp/servers') {
        return { status: 200, body: [{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }] };
      }
      if (req.url === '/capabilities') {
        return { status: 200, body: { protocol: 10, toolchain: { sh: '/bin/sh' } } };
      }
      if (req.url === '/mcp/call') {
        calls += 1;
        callBodies.push((req.body ?? {}) as ReqBody);
        if (calls <= 2) {
          return {
            status: 503,
            body: { error: { reason: 'internal_error', message: 'MCP-сервер недоступен' } },
          };
        }
        return { status: 200, body: { content: 'ok', isError: false } };
      }
      return { status: 404, body: {} };
    });

    try {
      const port = createPooledExecutionPort({
        key: browserKey,
        provider: {
          ensure: async () => {
            ensures += 1;
            return { url: exec.url, token: TOKEN };
          },
        },
        createPort: async (ref) => browserClient(ref.url, (input, init) => fetch(input, init)),
      });

      const result = await port.browserCall!({
        tool: 'browser_navigate',
        arguments: { url: 'https://example.com' },
        idempotent: true,
      });

      expect(result).toEqual({ content: 'ok', isError: false });
      expect(calls).toBe(3);
      expect(ensures).toBeGreaterThanOrEqual(1);
      expect(callBodies.every((body) => body.server === BROWSER_SERVER)).toBe(true);
      expect(callBodies.every((body) => body.tool === 'browser_navigate')).toBe(true);
    } finally {
      await exec.close();
    }
  }, 20_000);
});

describe('PROP-135: браузерный пул — пересоздание и самолечение', () => {
  it('пул мёртв: connect-отказ → release, новый ensure, успех', async () => {
    vi.useFakeTimers();
    let released = false;
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
      url: released ? 'http://new-browser:5100' : 'http://dead-browser:5100',
    }));
    const release = vi.fn(async (_key: ExecutionPoolKey): Promise<void> => {
      released = true;
    });

    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure, release },
      createPort: async (ref) => {
        if (ref.url !== 'http://new-browser:5100') {
          return browserClient(ref.url, async () => {
            throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:5100'), {
              code: 'ECONNREFUSED',
            });
          });
        }
        return browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
          }
          if (input.endsWith('/mcp/call')) return json({ content: 'ok', isError: false });
          return json({ protocol: 10, toolchain: { sh: '/bin/sh' } });
        });
      },
    });

    const call = port.browserCall!({
      tool: 'browser_navigate',
      arguments: { url: 'https://example.com' },
      idempotent: true,
    });
    await vi.advanceTimersByTimeAsync(120_000);

    await expect(call).resolves.toEqual({ content: 'ok', isError: false });
    expect(release).toHaveBeenCalledTimes(1);
    expect(ensure.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('PROP-135: идемпотентность browser-вызовов', () => {
  it('browser_click при ECONNRESET не повторяется (ошибка наружу)', async () => {
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
          }
          calls += 1;
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        }),
    });

    const err = await port
      .browserCall!({
        tool: 'browser_click',
        arguments: { element: 'Btn', ref: 'e1' },
        idempotent: false,
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: unknown }).code).toBe('ECONNRESET');
    expect((err as Error).message).toContain('ECONNRESET');
    expect(calls).toBe(1);
  });

  it('browser_click при таймауте не повторяется (ошибка наружу)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        createRemoteExecutionPort({
          urls: [ref.url],
          token: TOKEN,
          poolClass: 'browser',
          browserMcpServer: BROWSER_SERVER,
          browserTimeoutMs: 1000,
          fetchImpl: async (input, init) => {
            if (input.endsWith('/mcp/servers')) {
              return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
            }
            calls += 1;
            // Зависший вызов: ответ только по отмене (таймаут клиента).
            return await new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              if (!signal) return;
              const onAbort = (): void => reject(new Error('The operation was aborted'));
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            });
          },
        }),
    });

    const call = port
      .browserCall!({
        tool: 'browser_click',
        arguments: { element: 'Btn', ref: 'e1' },
        idempotent: false,
      })
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = (await call) as { code?: string; message?: string };

    expect(err.code).toBe('ETIMEDOUT');
    expect(err.message).toContain('timed out after 1000 ms');
    expect(calls).toBe(1);
  });

  it('browser_navigate при ECONNRESET повторяется и возвращает успех (idempotent)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
          }
          calls += 1;
          if (calls === 1) {
            throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          }
          return json({ content: 'ok', isError: false });
        }),
    });

    const call = port.browserCall!({
      tool: 'browser_navigate',
      arguments: { url: 'https://example.com' },
      idempotent: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(call).resolves.toEqual({ content: 'ok', isError: false });
    expect(calls).toBe(2);
  });

  it('browser_navigate при таймауте повторяется и возвращает успех (idempotent)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        createRemoteExecutionPort({
          urls: [ref.url],
          token: TOKEN,
          poolClass: 'browser',
          browserMcpServer: BROWSER_SERVER,
          browserTimeoutMs: 1000,
          fetchImpl: async (input, init) => {
            if (input.endsWith('/mcp/servers')) {
              return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
            }
            calls += 1;
            if (calls === 1) {
              return await new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (!signal) return;
                const onAbort = (): void => reject(new Error('The operation was aborted'));
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
              });
            }
            return json({ content: 'ok', isError: false });
          },
        }),
    });

    const call = port.browserCall!({
      tool: 'browser_navigate',
      arguments: { url: 'https://example.com' },
      idempotent: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(call).resolves.toEqual({ content: 'ok', isError: false });
    expect(calls).toBe(2);
  });

  it('browser_navigate при обёртке undici (`fetch failed` → cause ECONNRESET) повторяется и возвращает успех', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
          }
          calls += 1;
          if (calls === 1) {
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
            });
          }
          return json({ content: 'ok', isError: false });
        }),
    });

    const call = port.browserCall!({
      tool: 'browser_navigate',
      arguments: { url: 'https://example.com' },
      idempotent: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(call).resolves.toEqual({ content: 'ok', isError: false });
    expect(calls).toBe(2);
  });

  it('connect-отказ (ECONNREFUSED) повторяется и для browser_click', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            return json([{ name: BROWSER_SERVER, status: 'up', toolCount: 1 }]);
          }
          calls += 1;
          if (calls === 1) {
            throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          }
          return json({ content: 'clicked', isError: false });
        }),
    });

    const call = port.browserCall!({
      tool: 'browser_click',
      arguments: { element: 'Btn', ref: 'e1' },
      idempotent: false,
    });
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(call).resolves.toEqual({ content: 'clicked', isError: false });
    expect(calls).toBe(2);
  });
});

describe('PROP-135: exec-пул — регрессия прогрева', () => {
  it('connect-ошибка холодного пула → новый адрес → успешное исполнение', async () => {
    vi.useFakeTimers();
    let ensures = 0;
    const dead = 'http://dead-exec:5100';
    const live = 'http://live-exec:5100';
    const port = createPooledExecutionPort({
      key: execKey,
      provider: {
        ensure: async () => {
          ensures += 1;
          return { url: ensures === 1 ? dead : live, token: TOKEN };
        },
      },
      createPort: async (ref) =>
        execClient(ref.url, async (input) => {
          if (ref.url === dead) {
            throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          }
          if (input.endsWith('/capabilities')) {
            return json({ protocol: 10, toolchain: { sh: '/bin/sh' } });
          }
          if (input.endsWith('/exec')) {
            return json({
              stdout: 'hello',
              stderr: '',
              exitCode: 0,
              truncated: false,
              durationMs: 1,
            });
          }
          return json({}, 404);
        }),
    });

    const call = port.execute({ command: { kind: 'shell', command: 'echo hello' } });
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(call).resolves.toMatchObject({ stdout: 'hello', exitCode: 0 });
    expect(ensures).toBeGreaterThanOrEqual(2);
  });

  it('400/404/500 от исполнителя не повторяются', async () => {
    for (const status of [400, 404, 500]) {
      let calls = 0;
      const exec = await startExecutor((req) => {
        if (req.url === '/capabilities') {
          return { status: 200, body: { protocol: 10, toolchain: { sh: '/bin/sh' } } };
        }
        if (req.url === '/exec') {
          calls += 1;
          const reason =
            status === 400 ? 'invalid_request' : status === 404 ? 'not_found' : 'internal_error';
          return { status, body: { error: { reason, message: `status ${status}` } } };
        }
        return { status: 404, body: {} };
      });
      try {
        const port = createPooledExecutionPort({
          key: execKey,
          provider: { ensure: async () => ({ url: exec.url, token: TOKEN }) },
          createPort: async (ref) => execClient(ref.url, (input, init) => fetch(input, init)),
        });
        await expect(
          port.execute({ command: { kind: 'shell', command: 'echo hi' } }),
        ).rejects.toThrow();
        expect(calls).toBe(1);
      } finally {
        await exec.close();
      }
    }
  }, 20_000);
});

describe('PROP-135: готовность браузерного пула', () => {
  it('статус idle → повторные опросы /mcp/servers до статуса up', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            polls += 1;
            return json([{ name: BROWSER_SERVER, status: polls < 3 ? 'idle' : 'up', toolCount: 1 }]);
          }
          if (input.endsWith('/capabilities')) {
            return json({ protocol: 10, toolchain: { sh: '/bin/sh' } });
          }
          return json({ content: 'ok', isError: false });
        }),
    });

    const call = port.browserCall!({
      tool: 'browser_navigate',
      arguments: { url: 'https://example.com' },
      idempotent: true,
    });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(call).resolves.toEqual({ content: 'ok', isError: false });
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it('404 на /mcp/servers (старый исполнитель) → fallback на /capabilities', async () => {
    let capabilities = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://old:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) return json({}, 404);
          if (input.endsWith('/capabilities')) {
            capabilities += 1;
            return json({ protocol: 8, toolchain: { sh: '/bin/sh' } });
          }
          return json({ content: 'ok', isError: false });
        }),
    });

    const result = await port.browserCall!({
      tool: 'browser_snapshot',
      arguments: {},
      idempotent: true,
    });

    expect(result).toEqual({ content: 'ok', isError: false });
    expect(capabilities).toBeGreaterThanOrEqual(1);
  });

  it('дедлайн готовности (10 с) не блокирует вызов навсегда при статусе down', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const port = createPooledExecutionPort({
      key: browserKey,
      provider: { ensure: async () => ({ url: 'http://browser:5100', token: TOKEN }) },
      createPort: async (ref) =>
        browserClient(ref.url, async (input) => {
          if (input.endsWith('/mcp/servers')) {
            return json([{ name: BROWSER_SERVER, status: 'down', error: 'краш' }]);
          }
          if (input.endsWith('/mcp/call')) {
            calls += 1;
            return json({ content: 'ok', isError: false });
          }
          return json({ protocol: 10, toolchain: { sh: '/bin/sh' } });
        }),
    });

    const call = port.browserCall!({ tool: 'browser_snapshot', arguments: {} });
    await vi.advanceTimersByTimeAsync(11_000);

    await expect(call).resolves.toEqual({ content: 'ok', isError: false });
    expect(calls).toBe(1);
  });
});
