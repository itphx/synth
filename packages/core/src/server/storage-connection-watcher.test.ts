/**
 * A2 «Живой обрыв связи с БД»: фоновая проба восстановления и таймер рестарта.
 *
 * Проверяется решение владельца 2026-11-29 «баннер + рестарт через N секунд»:
 * - `lostConnectionRestartAfterMs = 0` → рестарта нет (только плашка/проба);
 * - малый порог + фейковые таймеры → `requestRestart` вызывается один раз;
 * - восстановление связи (успешная проба или успешный запрос) снимает таймер —
 *   рестарта не будет;
 * - режим `disabled` (`accepted:false`) не приводит к повторным попыткам;
 * - проба идёт с тиком 15 с и не наслаивается сама на себя.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageConnectionWatcher } from './storage-connection-watcher.js';
import {
  getStorageRuntimeState,
  markConnected,
  markDisconnected,
  resetStorageRuntimeStateForTests,
} from '../storage/storage-runtime-state.js';

beforeEach(() => {
  resetStorageRuntimeStateForTests();
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Проба, отвечающая заранее заданной последовательностью результатов. */
function createProbe(results: boolean[]): () => Promise<boolean> {
  let index = 0;
  return async () => {
    const value = results[Math.min(index, results.length - 1)] ?? false;
    index += 1;
    return value;
  };
}

describe('StorageConnectionWatcher: таймер рестарта', () => {
  it('restartAfterMs=0 → рестарта нет даже после долгого простоя', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'supervisor' }));
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 0 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(requestRestart).not.toHaveBeenCalled();
    expect(getStorageRuntimeState().state).toBe('disconnected');
    watcher.stop();
  });

  it('порог истёк, связь не вернулась → requestRestart один раз', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'supervisor' }));
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 2_000, probeIntervalMs: 500 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');

    await vi.advanceTimersByTimeAsync(1_999);
    expect(requestRestart).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(requestRestart).toHaveBeenCalledTimes(1);

    // Рестарт запрошен — повторных вызовов быть не должно.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('восстановление связи до порога снимает таймер рестарта', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'supervisor' }));
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 5_000, probeIntervalMs: 1_000 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');

    await vi.advanceTimersByTimeAsync(3_000);
    expect(getStorageRuntimeState().state).toBe('disconnected');

    // Связь вернулась (например, успешный запрос пользователя).
    markConnected();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(requestRestart).not.toHaveBeenCalled();
    expect(getStorageRuntimeState().state).toBe('ok');
    watcher.stop();
  });

  it('успешная проба переводит состояние в ok и снимает таймер', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'supervisor' }));
    const probeCalls: number[] = [];
    const watcher = new StorageConnectionWatcher(
      {
        probe: async () => {
          probeCalls.push(Date.now());
          return true;
        },
        requestRestart,
      },
      { restartAfterMs: 60_000, probeIntervalMs: 15_000 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');

    expect(probeCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probeCalls).toHaveLength(1);
    expect(getStorageRuntimeState().state).toBe('ok');

    await vi.advanceTimersByTimeAsync(60_000);
    // Проба больше не идёт (состояние ok), рестарта нет.
    expect(probeCalls).toHaveLength(1);
    expect(requestRestart).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('невосстановившаяся проба оставляет disconnected и не сбрасывает таймер', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'supervisor' }));
    const watcher = new StorageConnectionWatcher(
      { probe: async () => { throw new Error('нет связи'); }, requestRestart },
      { restartAfterMs: 30_000, probeIntervalMs: 10_000 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');

    await vi.advanceTimersByTimeAsync(20_000);
    expect(getStorageRuntimeState().state).toBe('disconnected');
    expect(requestRestart).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('режим disabled (accepted:false) → одна попытка, состояние остаётся disconnected', async () => {
    const requestRestart = vi.fn(async () => ({
      accepted: false,
      mode: 'disabled',
      reason: 'SYNTH_RESTART_MODE=disabled',
    }));
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 1_000, probeIntervalMs: 500 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    // Повторных попыток нет: супервизора нет, выход означал бы «сервис умер».
    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(getStorageRuntimeState().state).toBe('disconnected');
    watcher.stop();
  });

  it('ошибка requestRestart не роняет процесс', async () => {
    const requestRestart = vi.fn(async () => {
      throw new Error('нет аудита');
    });
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 1_000 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');
    // Ошибка запроса рестарта пробрасываться наружу не должна (таймер её глотает).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
});

describe('StorageConnectionWatcher: подписка на состояние', () => {
  it('start() при уже потерянной связи сразу заводит таймер', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'process' }));
    markDisconnected('ECONNRESET');
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 1_000 },
    );
    watcher.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it('stop() снимает пробу и таймер', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'process' }));
    const probe = vi.fn(async () => false);
    const watcher = new StorageConnectionWatcher(
      { probe, requestRestart },
      { restartAfterMs: 1_000, probeIntervalMs: 500 },
    );
    watcher.start();
    markDisconnected('ECONNRESET');
    watcher.stop();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(probe).not.toHaveBeenCalled();
    expect(requestRestart).not.toHaveBeenCalled();
  });

  it('две аварии подряд: второй эпизод снова заводит таймер', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'process' }));
    const watcher = new StorageConnectionWatcher(
      { probe: createProbe([false]), requestRestart },
      { restartAfterMs: 1_000 },
    );
    watcher.start();

    markDisconnected('ECONNRESET');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);

    markConnected();
    markDisconnected('ECONNRESET снова');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestRestart).toHaveBeenCalledTimes(2);
    watcher.stop();
  });

  it('без пробы (файловый backend) таймер рестарта всё равно работает', async () => {
    const requestRestart = vi.fn(async () => ({ accepted: true, mode: 'process' }));
    const watcher = new StorageConnectionWatcher({ requestRestart }, { restartAfterMs: 1_000 });
    watcher.start();
    markDisconnected('ECONNRESET');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requestRestart).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
});
