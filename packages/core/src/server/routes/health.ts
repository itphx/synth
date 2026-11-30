import { Hono } from 'hono';
import { nowISO, SYNTH_VERSION } from '@itphx/synth-shared';
import { storageHealthFields, type StorageDegradedInfo } from '../storage-degraded.js';
import type { StorageRuntimeStateSnapshot } from '../../storage/storage-runtime-state.js';
import { getProcessStartedAt } from '../restart.js';

/**
 * ADR-094: состояние readiness.
 * - `ready` — приложение инициализировано и обслуживает трафик;
 * - `storage` — `ok` | `degraded` (деградация **не** снимает readiness —
 *   read-only-инстанс остаётся доступным для диагностики, ADR-098);
 * - `checks` — необязательная детализация причин (для диагностики).
 */
export interface ReadinessState {
  ready: boolean;
  storage: 'ok' | 'degraded';
  checks?: Record<string, string>;
}

/** Состояние LLM-шлюза (ADR-036) для диагностики health/ready. */
export type LlmGatewayState = 'enabled' | 'disabled';

/** Предупреждение в теле `/health`/`/ready`, когда шлюз выключен. */
export const LLM_GATEWAY_DISABLED_WARNING = 'llm-gateway-disabled';

export interface HealthRoutesOptions {
  /**
   * ADR-098 (W5): текущее состояние деградации хранилища. Не задано/`null` —
   * `{status:'healthy'}` (прежний контракт). При деградации — `status:'degraded'`
   * + `storage:{…}` (аддитивно к `{status, version, time}`).
   */
  getStorageDegraded?: () => StorageDegradedInfo | null;
  /**
   * A2 «Живой обрыв связи с БД»: снимок состояния связи с хранилищем. Задан —
   * в блоке `storage` появляются аддитивные поля `state`/`since`/`lastOkAt`
   * (`StorageConnectionState`), на которые опирается UI (плашка «связь с БД
   * потеряна»). Не задан — ответ прежний (обратная совместимость).
   */
  getStorageRuntimeState?: () => StorageRuntimeStateSnapshot | null;
  /**
   * A2: backend хранения (`file`/`memory`/`postgres`) — в норме блок `storage`
   * тоже несёт `backend` (его показывает UI-диагностика; дефект D4 приёмки).
   */
  getStorageBackend?: () => string | null;
  /**
   * ADR-094: readiness (`GET /ready`). Не задано — готовность считается
   * наступившей (`ready:true`), `storage` выводится из `getStorageDegraded`.
   * 503 отдаётся **только** при `ready:false` (старт не завершён/fail-closed).
   */
  getReadiness?: () => ReadinessState;
  /**
   * Состояние LLM-шлюза: `disabled` → запросы идут к провайдеру напрямую
   * (нет обфускации секретов, аудита и rate limit). Это **предупреждение**,
   * а не not_ready: HTTP-код не меняется (ADR-094/инвариант 25).
   * Не задано/`null` — поля не выводятся (совместимость контракта).
   */
  getLlmGatewayState?: () => LlmGatewayState | null;
}

export function createHealthRoutes(opts: HealthRoutesOptions = {}): Hono {
  const app = new Hono();

  const gatewayFields = (): Record<string, unknown> => {
    const state = opts.getLlmGatewayState?.() ?? null;
    if (!state) return {};
    return {
      llmGateway: state,
      ...(state === 'disabled' ? { warnings: [LLM_GATEWAY_DISABLED_WARNING] } : {}),
    };
  };

  const health = () => ({
    ...storageHealthFields(
      opts.getStorageDegraded?.() ?? null,
      opts.getStorageRuntimeState?.() ?? null,
      // A2: backend хранения — в норме блок `storage` тоже его несёт (D4).
      opts.getStorageBackend?.() ?? undefined,
    ),
    version: SYNTH_VERSION,
    // Идентификатор сборки (SYNTH_BUILD_ID): commit sha в CI, локально —
    // `git rev-parse --short HEAD` (+`-dirty`). Пусто — неизвестно; PWA
    // сравнивает его с build id бандла и сама обновляет устаревший шелл,
    // даже если semver не менялся (повторный деплой той же версии).
    build: (process.env.SYNTH_BUILD_ID ?? '').trim(),
    // Restart: ISO старта процесса — UI сравнивает до/после рестарта.
    startedAt: getProcessStartedAt(),
    // F4 (аудит S1): диагностика LLM-шлюза — предупреждение, не смена статуса.
    ...gatewayFields(),
    time: nowISO(),
  });

  const readiness = (): { body: Record<string, unknown>; status: 200 | 503 } => {
    const state: ReadinessState = opts.getReadiness?.() ?? {
      ready: true,
      storage: opts.getStorageDegraded?.() ? 'degraded' : 'ok',
    };
    return {
      body: {
        status: state.ready ? 'ready' : 'not_ready',
        storage: state.storage,
        version: SYNTH_VERSION,
        startedAt: getProcessStartedAt(),
        // F4 (аудит S1): readiness не ломается при выключенном шлюзе.
        ...gatewayFields(),
        time: nowISO(),
        ...(state.checks ? { checks: state.checks } : {}),
      },
      status: state.ready ? 200 : 503,
    };
  };

  app.get('/health', (c) => c.json(health()));
  app.get('/api/v2/health', (c) => c.json(health()));
  app.get('/ready', (c) => {
    const result = readiness();
    return c.json(result.body, result.status);
  });

  return app;
}
