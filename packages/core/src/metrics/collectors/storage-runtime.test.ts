/**
 * A2 «Живой обрыв связи с БД»: метрики состояния связи (ADR-094, инвариант 25).
 *
 * Контракт имён и лейблов:
 * - `synth_storage_state{state}` — gauge, 1 у текущего состояния и 0 у второго;
 * - `synth_storage_connection_failures_total` — counter переходов
 *   `ok → disconnected`;
 * - `synth_storage_last_ok_age_seconds` — gauge «сколько секунд с последней
 *   успешной связи», пересчитывается на скрейпе.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MetricsRegistry } from '../registry.js';
import {
  attachStorageRuntimeMetrics,
  STORAGE_CONNECTION_FAILURES_METRIC,
  STORAGE_LAST_OK_AGE_METRIC,
  STORAGE_STATE_METRIC,
} from './storage-runtime.js';
import {
  markConnected,
  markDisconnected,
  resetStorageRuntimeStateForTests,
} from '../../storage/storage-runtime-state.js';

/** Значение серии по точному префиксу строки (`name{...} value`). */
function valueOf(text: string, prefix: string): number | undefined {
  const line = text.split('\n').find((l) => l.startsWith(`${prefix} `));
  if (!line) return undefined;
  return Number(line.slice(prefix.length + 1));
}

describe('attachStorageRuntimeMetrics', () => {
  beforeEach(() => {
    resetStorageRuntimeStateForTests();
  });

  afterEach(() => {
    resetStorageRuntimeStateForTests();
  });

  it('gauge state: 1 у текущего состояния, 0 у второго', () => {
    const registry = new MetricsRegistry();
    const stop = attachStorageRuntimeMetrics(registry);
    try {
      markConnected();
      let text = registry.render().text;
      expect(valueOf(text, `${STORAGE_STATE_METRIC}{state="ok"}`)).toBe(1);
      expect(valueOf(text, `${STORAGE_STATE_METRIC}{state="disconnected"}`)).toBe(0);

      markDisconnected('ECONNRESET');
      text = registry.render().text;
      expect(valueOf(text, `${STORAGE_STATE_METRIC}{state="ok"}`)).toBe(0);
      expect(valueOf(text, `${STORAGE_STATE_METRIC}{state="disconnected"}`)).toBe(1);
    } finally {
      stop();
    }
  });

  it('counter растёт только на переход ok → disconnected', () => {
    const registry = new MetricsRegistry();
    const stop = attachStorageRuntimeMetrics(registry);
    try {
      markDisconnected('ETIMEDOUT');
      markDisconnected('ETIMEDOUT'); // та же авария — без нового события
      markConnected();
      markDisconnected('ECONNREFUSED');

      const text = registry.render().text;
      expect(valueOf(text, STORAGE_CONNECTION_FAILURES_METRIC)).toBe(2);
    } finally {
      stop();
    }
  });

  it('last_ok_age_seconds считается от последней успешной связи', () => {
    const registry = new MetricsRegistry();
    // Модульное состояние фиксирует `lastOkAt` реальными часами, поэтому база
    // теста — текущее время, а «прошло» задаётся сдвигом инъектированных часов.
    const base = Date.now();
    let nowMs = base;
    const stop = attachStorageRuntimeMetrics(registry, { now: () => nowMs });
    try {
      markConnected();
      nowMs = base + 45_000;
      // Gauge пересчитывается на скрейпе (addCollector) — рендер после сдвига часов.
      const text = registry.render().text;
      const age = valueOf(text, STORAGE_LAST_OK_AGE_METRIC);
      expect(age).toBeGreaterThanOrEqual(44);
      expect(age).toBeLessThanOrEqual(47);
    } finally {
      stop();
    }
  });

  it('после остановки подписка и коллектор сняты: новых значений нет', () => {
    const registry = new MetricsRegistry();
    const stop = attachStorageRuntimeMetrics(registry);
    markDisconnected('ECONNRESET');
    stop();
    markConnected();
    const text = registry.render().text;
    // Collector снят — gauge не пересчитывается, но серия осталась в реестре.
    expect(valueOf(text, `${STORAGE_STATE_METRIC}{state="disconnected"}`)).toBe(1);
    expect(valueOf(text, STORAGE_CONNECTION_FAILURES_METRIC)).toBe(1);
  });
});
