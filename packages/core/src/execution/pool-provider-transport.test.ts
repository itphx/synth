/**
 * ADR-099: запросы к provisioner'у идут **длинным** egress-транспортом.
 *
 * `POST /v1/pools` ждёт холодного pull образа — на test `startTimeoutMs=300000`
 * и клиентский `provisioner.timeoutMs=360000`, а дефолтный `headersTimeout`
 * undici (300 с) обрывал ожидание раньше provisioner'а. При этом явный
 * тестовый `fetchImpl` провайдера сохраняет приоритет.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExecutionPoolProvider, poolKeyString } from './pool-provider.js';
import type { ResolvedExecutionRemoteConfig } from '@itphx/synth-shared';
import type { FetchLike } from '../security/tls.js';

const mockLongFetch = vi.hoisted(() => vi.fn());
const mockShortFetch = vi.hoisted(() => vi.fn());

vi.mock('../security/egress-request.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../security/egress-request.js')>();
  return { ...actual, egressFetchLong: mockLongFetch, egressFetch: mockShortFetch };
});

let tmpDir = '';
let tokenPath = '';
const TOKEN = 'provisioner-token';

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-pool-transport-'));
  tokenPath = join(tmpDir, 'token');
  await writeFile(tokenPath, `${TOKEN}\n`, 'utf-8');
  mockLongFetch.mockReset();
  mockShortFetch.mockReset();
  mockLongFetch.mockImplementation(async () =>
    new Response(JSON.stringify({ url: 'http://pool-1:8080' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
});

afterEach(async () => {
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

function remoteConfig(timeoutMs = 360_000): ResolvedExecutionRemoteConfig {
  return {
    url: [],
    timeoutMs: 30_000,
    concurrency: 2,
    failMode: 'fail',
    tokenSecret: '',
    pooling: 'instance',
    defaultProfile: 'default',
    browserProfile: 'browser',
    browserProfiles: [],
    browserMcpServer: 'playwright',
    profiles: {},
    fallback: 'instance',
    provider: 'http',
    provisioner: { url: 'http://provisioner:4000', tokenSecret: tokenPath, timeoutMs },
  } as unknown as ResolvedExecutionRemoteConfig;
}

describe('HttpExecutionPoolProvider: длинный транспорт (ADR-099)', () => {
  it('ensure по умолчанию идёт через egressFetchLong (не egressFetch)', async () => {
    const provider = createExecutionPoolProvider(remoteConfig());
    const ref = await provider.ensure({ scope: 'instance', class: 'exec', profile: 'default' });
    expect(ref.url).toBe('http://pool-1:8080');
    expect(mockShortFetch).not.toHaveBeenCalled();
    expect(mockLongFetch).toHaveBeenCalledTimes(1);
    const [input, init] = mockLongFetch.mock.calls[0] as [unknown, RequestInit | undefined];
    expect(String(input)).toBe('http://provisioner:4000/v1/pools');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    // Прочие запросы провайдера (лимиты) — тоже длинным транспортом.
    await provider.limits?.();
    expect(mockShortFetch).not.toHaveBeenCalled();
    expect(mockLongFetch).toHaveBeenCalledTimes(2);
  });

  it('явный тестовый fetchImpl сохраняет приоритет и передаётся в длинный транспорт', async () => {
    const testFetch: FetchLike = vi.fn(async () =>
      new Response(
        JSON.stringify({ url: 'http://pool-1:8080', key: poolKeyString({ scope: 'instance', class: 'exec', profile: 'default' }) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const provider = createExecutionPoolProvider(remoteConfig(), { fetchImpl: testFetch });
    const ref = await provider.ensure({ scope: 'instance', class: 'exec', profile: 'default' });
    expect(ref.url).toBe('http://pool-1:8080');
    expect(mockShortFetch).not.toHaveBeenCalled();
    expect(mockLongFetch).toHaveBeenCalledTimes(1);
    const deps = mockLongFetch.mock.calls[0]?.[2] as { fetchImpl?: FetchLike } | undefined;
    expect(deps?.fetchImpl).toBe(testFetch);
  });
});
