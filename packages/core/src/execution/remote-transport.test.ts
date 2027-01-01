/**
 * ADR-099: удалённый порт исполнения ходит **длинным** egress-транспортом.
 *
 * Дефолты undici (`headersTimeout`/`bodyTimeout` = 300 с) рвали `POST /exec`
 * дольше 5 минут (таймаут `execute_shell` до 600 с) и PTY-поток. `remote.ts`
 * передаёт клиенту исполнителя `fetchImpl = egressFetchLong` (undici-таймауты
 * отключены; предел задаёт `AbortSignal` клиента).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig, resolveExecutionConfig } from '@itphx/synth-shared';
import { createRemoteExecutionPortForPool, createRemoteExecutionPortFromConfig } from './remote.js';

const mockLongFetch = vi.hoisted(() => vi.fn());

vi.mock('../security/tls.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../security/tls.js')>();
  return { ...actual, egressFetchLong: mockLongFetch };
});

const TOKEN = ['executor', 'transport', 'token'].join('-');

beforeEach(() => {
  mockLongFetch.mockReset();
  mockLongFetch.mockImplementation(async () =>
    new Response(JSON.stringify({ protocol: 10, toolchain: { sh: '/bin/sh' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
});

/** Эффективная секция `execution` в remote-режиме (как в remote.test.ts). */
function remoteExecution(url: string[], tokenSecret: string) {
  return resolveExecutionConfig(
    {
      ...defaultConfig,
      execution: {
        mode: 'remote',
        remote: {
          url,
          timeoutMs: 30_000,
          concurrency: 2,
          failMode: 'fail',
          tokenSecret,
          pooling: 'instance',
          defaultProfile: 'default',
          browserProfile: 'browser',
          browserProfiles: [],
          browserMcpServer: 'playwright',
          profiles: {},
          fallback: 'instance',
          provider: 'static',
          provisioner: { url: '', tokenSecret: '', timeoutMs: 10_000 },
        },
      },
    },
    {},
  );
}

/** Первый вызов длинного транспорта по `/capabilities`. */
function assertCapabilitiesCall(): void {
  expect(mockLongFetch).toHaveBeenCalledTimes(1);
  const [input, init] = mockLongFetch.mock.calls[0] as [unknown, RequestInit | undefined];
  expect(String(input)).toMatch(/\/capabilities$/);
  expect(init?.method).toBe('GET');
  expect(init?.signal).toBeInstanceOf(AbortSignal);
}

describe('remote execution: длинный egress-транспорт (ADR-099)', () => {
  it('createRemoteExecutionPortFromConfig: клиент получает fetchImpl = egressFetchLong', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'synth-exec-transport-'));
    try {
      const file = join(dir, 'token');
      await writeFile(file, `${TOKEN}\n`, 'utf-8');
      const port = await createRemoteExecutionPortFromConfig(
        remoteExecution(['http://127.0.0.1:59999'], file),
      );
      expect(await port.probe!('sh')).toBe(true);
      assertCapabilitiesCall();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('createRemoteExecutionPortForPool: клиент получает fetchImpl = egressFetchLong', async () => {
    const port = await createRemoteExecutionPortForPool({
      url: 'http://127.0.0.1:59999',
      token: TOKEN,
    });
    expect(await port.probe!('sh')).toBe(true);
    assertCapabilitiesCall();
  });

  it('createRemoteExecutionPortForPool: poolClass=browser доходит до клиента (/mcp/servers)', async () => {
    mockLongFetch.mockImplementation(async (input: unknown) => {
      if (String(input).endsWith('/mcp/servers')) {
        return new Response(
          JSON.stringify([{ name: 'playwright', status: 'up', toolCount: 2 }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ protocol: 10, toolchain: { sh: '/bin/sh' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const port = await createRemoteExecutionPortForPool({
      url: 'http://127.0.0.1:59999',
      token: TOKEN,
      poolClass: 'browser',
    });
    expect(typeof port.poolReadiness).toBe('function');
    await expect(port.poolReadiness!()).resolves.toEqual({ ready: true });
    expect(
      mockLongFetch.mock.calls.some(([input]) => String(input).endsWith('/mcp/servers')),
    ).toBe(true);
  });

  it('createRemoteExecutionPortForPool: poolClass=exec — readiness по /capabilities', async () => {
    const port = await createRemoteExecutionPortForPool({
      url: 'http://127.0.0.1:59999',
      token: TOKEN,
      poolClass: 'exec',
    });
    await expect(port.poolReadiness!()).resolves.toEqual({ ready: true });
    expect(
      mockLongFetch.mock.calls.some(([input]) => String(input).endsWith('/capabilities')),
    ).toBe(true);
  });
});
