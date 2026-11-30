/**
 * A2 «Живой обрыв связи с БД»: метрики состояния связи с хранилищем (ADR-094).
 *
 * Метрики (имена и лейблы — контракт, инвариант 25 `AGENTS.md`):
 * - `synth_storage_state{state}` — gauge: `1` у текущего состояния и `0` у
 *   второго (`state` ∈ `ok`|`disconnected`); значение снимается на скрейпе;
 * - `synth_storage_connection_failures_total` — counter переходов
 *   `ok → disconnected` (сколько раз связь рвалась за жизнь процесса);
 * - `synth_storage_last_ok_age_seconds` — gauge: сколько секунд прошло с
 *   последней успешной связи; `NaN` невозможен — при отсутствии отметки
 *   значение не выставляется (серии нет).
 *
 * Идентификаторов сессий, путей и DSN в лейблах нет (инвариант 25).
 * Коллекторы — по образцу `metrics/collectors/storage.ts`: `addCollector`
 * пересчитывает gauge на рендере, подписка на состояние инкрементит counter.
 */
import type { MetricsRegistry } from '../registry.js';
import {
  getStorageRuntimeState,
  subscribeStorageRuntimeState,
  type StorageRuntimeStateSnapshot,
} from '../../storage/storage-runtime-state.js';

/** Контрактные значения лейбла `state` метрики `synth_storage_state`. */
export const STORAGE_STATE_VALUES = ['ok', 'disconnected'] as const;

/** Имена метрик (контракт, ADR-094). */
export const STORAGE_STATE_METRIC = 'synth_storage_state';
export const STORAGE_CONNECTION_FAILURES_METRIC = 'synth_storage_connection_failures_total';
export const STORAGE_LAST_OK_AGE_METRIC = 'synth_storage_last_ok_age_seconds';

export interface StorageRuntimeMetricsOptions {
  /** Источник снимка (по умолчанию — модульное состояние, тесты инъектируют своё). */
  getState?: () => StorageRuntimeStateSnapshot;
  /** Часы в мс (тестовый шов). */
  now?: () => number;
}

/**
 * Подключить метрики состояния связи. Возвращает функцию остановки
 * (снимает коллектор и подписку).
 */
export function attachStorageRuntimeMetrics(
  registry: MetricsRegistry,
  options: StorageRuntimeMetricsOptions = {},
): () => void {
  const getState = options.getState ?? getStorageRuntimeState;
  const now = options.now ?? (() => Date.now());

  const stateGauge = registry.gauge(
    STORAGE_STATE_METRIC,
    'Storage connection state of the running instance (1 for the current state, 0 for the other).',
    ['state'],
  );
  const failures = registry.counter(
    STORAGE_CONNECTION_FAILURES_METRIC,
    'Total number of storage connection losses (ok -> disconnected transitions).',
  );
  const lastOkAge = registry.gauge(
    STORAGE_LAST_OK_AGE_METRIC,
    'Seconds since the last successful storage connection.',
  );

  /** Пересчёт gauge: вызывается перед каждым рендером (`/metrics`). */
  const refresh = (): void => {
    const snapshot = getState();
    for (const value of STORAGE_STATE_VALUES) {
      stateGauge.set({ state: value }, snapshot.state === value ? 1 : 0);
    }
    if (snapshot.lastOkAt) {
      const parsed = Date.parse(snapshot.lastOkAt);
      if (Number.isFinite(parsed)) {
        lastOkAge.set(Math.max(0, (now() - parsed) / 1000));
      }
    }
  };

  refresh();
  const stopCollector = registry.addCollector(refresh);
  const unsubscribe = subscribeStorageRuntimeState((snapshot) => {
    if (snapshot.state === 'disconnected') failures.inc();
    refresh();
  });

  return () => {
    unsubscribe();
    stopCollector();
  };
}
