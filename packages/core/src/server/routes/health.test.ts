/**
 * ADR-094: `/ready` отделён от `/health`.
 * - 200, когда приложение инициализировано (в т.ч. при деградированном хранилище);
 * - 503 только при `getReadiness().ready === false` (старт не завершён/fail-closed).
 */
import { describe, it, expect } from 'vitest';
import { createHealthRoutes } from './health.js';
import type { StorageDegradedInfo } from '../storage-degraded.js';

const degraded: StorageDegradedInfo = {
  active: true,
  backend: 'postgres',
  fallbackDir: '/tmp/synth-fallback',
  reason: 'connect ECONNREFUSED',
  since: '2026-10-18T00:00:00.000Z',
};

describe('createHealthRoutes: /ready (ADR-094)', () => {
  it('по умолчанию — 200 ready, storage ok', async () => {
    const res = await createHealthRoutes().request('/ready');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('ready');
    expect(body.storage).toBe('ok');
    expect(body.version).toBeTruthy();
    expect(body.time).toBeTruthy();
    expect(body.startedAt).toBeTruthy();
  });

  it('деградированное хранилище — 200 и storage=degraded (pod не выводится из балансировки)', async () => {
    const app = createHealthRoutes({ getStorageDegraded: () => degraded });
    const res = await app.request('/ready');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('ready');
    expect(body.storage).toBe('degraded');
  });

  it('getReadiness().ready=false → 503 not_ready + checks', async () => {
    const app = createHealthRoutes({
      getReadiness: () => ({ ready: false, storage: 'ok', checks: { migrations: 'pending' } }),
    });
    const res = await app.request('/ready');
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('not_ready');
    expect(body.checks).toEqual({ migrations: 'pending' });
  });

  it('/health не меняет прежний контракт (status/version/time/startedAt)', async () => {
    const res = await createHealthRoutes({ getStorageDegraded: () => degraded }).request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('degraded');
    expect(body.storage).toMatchObject({ degraded: true, backend: 'postgres' });
  });

  it('/health и /api/v2/health отдают build из SYNTH_BUILD_ID (по умолчанию пусто)', async () => {
    const previous = process.env.SYNTH_BUILD_ID;
    try {
      delete process.env.SYNTH_BUILD_ID;
      const without = (await (await createHealthRoutes().request('/health')).json()) as Record<
        string,
        unknown
      >;
      expect(without.build).toBe('');
      expect(without.version).toBeTruthy();

      process.env.SYNTH_BUILD_ID = 'abc1234';
      const withBuild = (await (
        await createHealthRoutes().request('/api/v2/health')
      ).json()) as Record<string, unknown>;
      expect(withBuild.build).toBe('abc1234');
      expect(withBuild.status).toBe('healthy');
      expect(withBuild.time).toBeTruthy();
      expect(typeof withBuild.startedAt).toBe('string');
    } finally {
      if (previous === undefined) delete process.env.SYNTH_BUILD_ID;
      else process.env.SYNTH_BUILD_ID = previous;
    }
  });
});

/**
 * F4 (аудит S1): выключенный LLM-шлюз — предупреждение в `/health` и `/ready`,
 * но readiness (HTTP 200) не ломается (ADR-094/инвариант 25).
 */
describe('createHealthRoutes: состояние LLM-шлюза (F4)', () => {
  it('gateway disabled → 200, llmGateway=disabled, warnings содержит llm-gateway-disabled', async () => {
    const app = createHealthRoutes({ getLlmGatewayState: () => 'disabled' });
    const res = await app.request('/ready');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('ready');
    expect(body.llmGateway).toBe('disabled');
    expect(body.warnings).toEqual(['llm-gateway-disabled']);
  })

  it('gateway disabled → /health и /api/v2/health тоже предупреждают', async () => {
    const app = createHealthRoutes({ getLlmGatewayState: () => 'disabled' });
    for (const path of ['/health', '/api/v2/health']) {
      const body = (await (await app.request(path)).json()) as Record<string, unknown>;
      expect(body.llmGateway).toBe('disabled');
      expect(body.warnings).toEqual(['llm-gateway-disabled']);
    }
  })

  it('gateway enabled → llmGateway=enabled, warnings нет', async () => {
    const app = createHealthRoutes({ getLlmGatewayState: () => 'enabled' });
    const body = (await (await app.request('/ready')).json()) as Record<string, unknown>;
    expect(body.llmGateway).toBe('enabled');
    expect(body.warnings).toBeUndefined();
  })

  it('состояние не задано → поля отсутствуют (обратная совместимость)', async () => {
    const body = (await (await createHealthRoutes().request('/ready')).json()) as Record<
      string,
      unknown
    >;
    expect(body.llmGateway).toBeUndefined();
    expect(body.warnings).toBeUndefined();
  })
})

/**
 * A2 «Живой обрыв связи с БД»: `/health` и `/api/v2/health` отдают аддитивные
 * поля состояния связи (`storage.state`/`since`/`lastOkAt`) — по ним UI решает,
 * показывать ли баннер «связь с БД потеряна».
 */
describe('createHealthRoutes: состояние связи с хранилищем (A2)', () => {
  const disconnected = {
    state: 'disconnected' as const,
    reason: 'ECONNRESET',
    since: '2026-11-30T00:00:00.000Z',
    lastOkAt: '2026-11-29T23:59:00.000Z',
  };

  it('/health и /api/v2/health содержат state/since/lastOkAt', async () => {
    const app = createHealthRoutes({ getStorageRuntimeState: () => disconnected });
    for (const path of ['/health', '/api/v2/health']) {
      const body = (await (await app.request(path)).json()) as Record<string, unknown>;
      expect(body.storage).toMatchObject({
        state: 'disconnected',
        since: disconnected.since,
        lastOkAt: disconnected.lastOkAt,
      });
    }
  });

  it('состояние ok — state:ok и нет since', async () => {
    const app = createHealthRoutes({
      getStorageRuntimeState: () => ({ state: 'ok', lastOkAt: disconnected.lastOkAt }),
    });
    const body = (await (await app.request('/health')).json()) as Record<string, unknown>;
    expect(body.storage).toMatchObject({ state: 'ok', lastOkAt: disconnected.lastOkAt });
    expect((body.storage as Record<string, unknown>).since).toBeUndefined();
  });

  it('состояние не задано — поля отсутствуют (обратная совместимость)', async () => {
    const body = (await (await createHealthRoutes().request('/health')).json()) as Record<
      string,
      unknown
    >;
    const storage = body.storage as Record<string, unknown> | undefined;
    expect(storage?.state).toBeUndefined();
    expect(storage?.since).toBeUndefined();
  });
})
