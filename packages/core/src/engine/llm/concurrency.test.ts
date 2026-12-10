/**
 * Планировщик обращений к провайдерам (п.9): лимит одновременности, FIFO с
 * приоритетом, отмена ожидания, таймаут, ключ `provider:model:num_ctx` и
 * boot-throttle стартов очередей.
 */

import { describe, it, expect } from 'vitest';

import {
  ProviderLoadRegistry,
  ProviderQueueCancelledError,
  providerLoadKey,
  createBootStartGate,
} from './concurrency.js';
import { ProviderBusyError } from '../../providers/exceptions.js';
import { classifyLlmError, isLlmErrorRecoverable } from '../llm-error.js';
import { MetricsRegistry } from '../../metrics/registry.js';
import type { CancellationToken } from '../../providers/base.js';

/** Ждём `ms` (тесты планировщика — реальные таймеры, но короткие). */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Токен отмены (структурно — `CancellationToken` провайдеров). */
function makeToken(): CancellationToken {
  const token: CancellationToken = {
    cancelled: false,
    cancel: () => {
      token.cancelled = true;
    },
  };
  return token;
}

const KEY = { provider: 'ollama', providerType: 'ollama', model: 'llama3', numCtx: 8192 };

describe('ProviderLoadRegistry — лимит и ключ', () => {
  it('лимит соблюдается: второй вызов ждёт освобождения слота', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const first = await registry.acquire(KEY);
    expect(registry.snapshot()[0]?.inFlight).toBe(1);

    let secondAcquired = false;
    const second = registry.acquire(KEY).then((lease) => {
      secondAcquired = true;
      return lease;
    });

    await sleep(10);
    expect(secondAcquired).toBe(false);
    expect(registry.snapshot()[0]?.queueDepth).toBe(1);

    first.release();
    const secondLease = await second;
    expect(secondAcquired).toBe(true);
    expect(registry.snapshot()[0]?.inFlight).toBe(1);
    secondLease.release();
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
  });

  it('явный лимит записи провайдера приоритетнее дефолта по типу', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 } });
    expect(registry.limitFor('ollama', 3)).toBe(3);
    expect(registry.limitFor('ollama')).toBe(1);
    expect(registry.limitFor('openai')).toBe(Number.POSITIVE_INFINITY);

    const a = await registry.acquire(KEY, { limit: 2 });
    const b = await registry.acquire(KEY, { limit: 2 });
    expect(registry.snapshot()[0]?.inFlight).toBe(2);
    a.release();
    b.release();
  });

  it('дефолт по типу `openai` — без ограничения: слоты не ждут', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 } });
    const key = { provider: 'remote-openai', providerType: 'openai', model: 'gpt-4o' };
    const leases = await Promise.all([1, 2, 3, 4, 5].map(() => registry.acquire(key)));
    expect(registry.snapshot()[0]?.inFlight).toBe(5);
    expect(registry.snapshot()[0]?.limit).toBe(Number.POSITIVE_INFINITY);
    for (const lease of leases) lease.release();
  });

  it('`limit` не задан и дефолта нет — без ограничения', async () => {
    const registry = new ProviderLoadRegistry();
    const leases = await Promise.all([1, 2, 3].map(() => registry.acquire(KEY)));
    expect(registry.snapshot()[0]?.inFlight).toBe(3);
    for (const lease of leases) lease.release();
  });

  it('ключ включает num_ctx: разные окна — разные слоты', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 } });
    expect(providerLoadKey(KEY)).toBe('ollama:llama3:8192');
    expect(providerLoadKey({ ...KEY, numCtx: undefined })).toBe('ollama:llama3:-');
    expect(providerLoadKey({ ...KEY, numCtx: 4096 })).toBe('ollama:llama3:4096');

    const wide = await registry.acquire(KEY);
    // Другое окно — другой ключ, слот свободен (иначе локальный раннер
    // перезагружал бы веса туда-обратно).
    const narrow = await registry.acquire({ ...KEY, numCtx: 4096 });
    expect(registry.snapshot()).toHaveLength(2);
    expect(registry.snapshot().map((s) => s.inFlight)).toEqual([1, 1]);
    wide.release();
    narrow.release();
  });

  it('ожидание не занимает слот: FIFO внутри одной очереди', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const order: number[] = [];
    const holder = await registry.acquire(KEY);

    const waiters = [1, 2, 3].map((n) => registry.acquire(KEY).then((lease) => {
      order.push(n);
      lease.release();
    }));

    await sleep(5);
    holder.release();
    await Promise.all(waiters);
    expect(order).toEqual([1, 2, 3]);
  });
});

describe('ProviderLoadRegistry — приоритеты', () => {
  it('интерактивный ход идёт раньше фонового (при той же очереди)', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const order: string[] = [];
    const holder = await registry.acquire(KEY);

    const background = registry.acquire(KEY, { isBackground: true }).then((lease) => {
      order.push('background');
      lease.release();
    });
    // Дать фоновому встать в очередь первым — приоритет важнее порядка прихода.
    await sleep(5);
    const interactive = registry.acquire(KEY).then((lease) => {
      order.push('interactive');
      lease.release();
    });

    await sleep(5);
    expect(registry.snapshot()[0]?.queueDepth).toBe(2);
    expect(registry.snapshot()[0]?.high).toBe(1);
    expect(registry.snapshot()[0]?.low).toBe(1);

    holder.release();
    await Promise.all([background, interactive]);
    expect(order).toEqual(['interactive', 'background']);
  });

  it('внутри приоритета — FIFO', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const order: string[] = [];
    const holder = await registry.acquire(KEY);

    const first = registry.acquire(KEY, { isBackground: true }).then((lease) => {
      order.push('bg-1');
      lease.release();
    });
    await sleep(2);
    const second = registry.acquire(KEY, { isBackground: true }).then((lease) => {
      order.push('bg-2');
      lease.release();
    });

    await sleep(5);
    holder.release();
    await Promise.all([first, second]);
    expect(order).toEqual(['bg-1', 'bg-2']);
  });

  it('явный priority сильнее isBackground', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const order: string[] = [];
    const holder = await registry.acquire(KEY);

    const low = registry.acquire(KEY, { priority: 'low' }).then((lease) => {
      order.push('low');
      lease.release();
    });
    await sleep(3);
    const high = registry.acquire(KEY, { isBackground: true, priority: 'high' }).then((lease) => {
      order.push('high');
      lease.release();
    });

    await sleep(5);
    holder.release();
    await Promise.all([low, high]);
    expect(order).toEqual(['high', 'low']);
  });
});

describe('ProviderLoadRegistry — отмена и таймаут', () => {
  it('отмена в очереди снимает ожидание и не утекает слотом', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const holder = await registry.acquire(KEY);
    const token = makeToken();

    const waiting = registry.acquire(KEY, { token });
    await sleep(5);
    expect(registry.snapshot()[0]?.queueDepth).toBe(1);

    token.cancel();
    await expect(waiting).rejects.toBeInstanceOf(ProviderQueueCancelledError);
    expect(registry.snapshot()[0]?.queueDepth).toBe(0);
    expect(registry.snapshot()[0]?.inFlight).toBe(1);

    // Слот не утёк: после освобождения следующий вызов проходит.
    holder.release();
    const next = await registry.acquire(KEY);
    expect(registry.snapshot()[0]?.inFlight).toBe(1);
    next.release();
  });

  it('уже отменённый токен не занимает слот вовсе', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 } });
    const token = makeToken();
    token.cancel();
    await expect(registry.acquire(KEY, { token })).rejects.toBeInstanceOf(ProviderQueueCancelledError);
    expect(registry.snapshot()).toHaveLength(0);
  });

  it('прерывание (`interrupted`) тоже снимает ожидание', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const holder = await registry.acquire(KEY);
    const token: CancellationToken = { cancelled: false, cancel: () => {}, interrupt: () => { token.interrupted = true; } };
    const waiting = registry.acquire(KEY, { token });
    await sleep(5);
    token.interrupt!();
    await expect(waiting).rejects.toBeInstanceOf(ProviderQueueCancelledError);
    holder.release();
  });

  it('AbortSignal снимает ожидание', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 } });
    const holder = await registry.acquire(KEY);
    const controller = new AbortController();
    const waiting = registry.acquire(KEY, { signal: controller.signal });
    await sleep(2);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(ProviderQueueCancelledError);
    holder.release();
  });

  it('таймаут ожидания → provider_busy, ошибка восстановимая', async () => {
    const registry = new ProviderLoadRegistry({
      defaultLimits: { ollama: 1 },
      waitTimeoutMs: 20,
      pollIntervalMs: 2,
    });
    const holder = await registry.acquire(KEY);

    const waiting = registry.acquire(KEY);
    const error = await waiting.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderBusyError);
    const busy = error as ProviderBusyError;
    expect(busy.code).toBe('provider_busy');
    // Ретраи хода подхватывают ошибку: код/тип восстановимые.
    expect(classifyLlmError(busy.message)).toBe('provider_busy');
    expect(isLlmErrorRecoverable(busy, busy.message, 'provider_busy')).toBe(true);
    expect(isLlmErrorRecoverable(busy)).toBe(true);

    // Слот не утёк: очередь пуста, держатель освобождает.
    expect(registry.snapshot()[0]?.queueDepth).toBe(0);
    holder.release();
  });

  it('per-call таймаут перекрывает конфиг (0 — ждать до отмены)', async () => {
    const registry = new ProviderLoadRegistry({
      defaultLimits: { ollama: 1 },
      waitTimeoutMs: 10,
      pollIntervalMs: 2,
    });
    const holder = await registry.acquire(KEY);
    const token = makeToken();
    // timeoutMs: 0 — ждём сколько нужно, снимаем только отменой.
    const waiting = registry.acquire(KEY, { timeoutMs: 0, token });
    await sleep(30);
    expect(registry.snapshot()[0]?.queueDepth).toBe(1);
    token.cancel();
    await expect(waiting).rejects.toBeInstanceOf(ProviderQueueCancelledError);
    holder.release();
  });
});

describe('ProviderLoadRegistry — release и метрики', () => {
  it('release идемпотентен: двойной вызов не уводит счётчик в минус', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 2 } });
    const lease = await registry.acquire(KEY);
    lease.release();
    lease.release();
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
  });

  it('освобождение в finally при исключении возвращает слот', async () => {
    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 } });
    await expect((async () => {
      const lease = await registry.acquire(KEY);
      try {
        throw new Error('inner provider failed');
      } finally {
        lease.release();
      }
    })()).rejects.toThrow('inner provider failed');
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
    // Слот снова доступен.
    const next = await registry.acquire(KEY);
    next.release();
  });

  it('метрики: in_flight, queue_depth, wait_seconds (лейбл только provider)', async () => {
    const metrics = new MetricsRegistry();
    const registry = new ProviderLoadRegistry({
      defaultLimits: { ollama: 1 },
      pollIntervalMs: 2,
      metrics,
    });
    const holder = await registry.acquire(KEY);
    const waiting = registry.acquire(KEY);
    await sleep(10);
    holder.release();
    const second = await waiting;
    second.release();

    const byName = new Map(metrics.snapshot().map((m) => [m.name, m]));
    const inFlight = byName.get('synth_llm_in_flight');
    const depth = byName.get('synth_llm_queue_depth');
    const wait = byName.get('synth_llm_wait_seconds');
    expect(inFlight?.type).toBe('gauge');
    expect(depth?.type).toBe('gauge');
    expect(wait?.type).toBe('histogram');
    // ADR-094: кардинальность ограничена — только лейбл `provider`.
    expect(inFlight?.labelNames).toEqual(['provider']);
    expect(depth?.labelNames).toEqual(['provider']);
    expect(wait?.labelNames).toEqual(['provider']);
    expect(inFlight?.series[0]?.value).toBe(0);
    expect(wait?.series[0]?.count).toBe(1);
  });
});

describe('createBootStartGate (boot-throttle)', () => {
  it('старты раздаются порциями: не больше лимита в одном тике, стартуют все', async () => {
    // Управляемый тик: тест сам решает, когда «закончился» тик.
    const ticks: Array<() => void> = [];
    const gate = createBootStartGate({
      maxConcurrent: 3,
      tick: () => new Promise<void>((resolve) => ticks.push(resolve)),
    });

    const started: number[] = [];
    const all = Promise.all(Array.from({ length: 9 }, (_, index) => gate.run(async () => {
      started.push(index);
    })));
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    // Первый тик: ровно лимит стартов, остальные ждут своей очереди.
    await flush();
    expect(started).toHaveLength(3);
    expect(gate.waiting).toBe(6);

    ticks.shift()!();
    await flush();
    expect(started).toHaveLength(6);
    expect(gate.waiting).toBe(3);

    ticks.shift()!();
    await flush();
    expect(started).toHaveLength(9);
    expect(gate.waiting).toBe(0);

    await all;
    expect(gate.inFlight).toBe(0);
  });

  it('старт освобождает счётчик и при исключении', async () => {
    const gate = createBootStartGate({ maxConcurrent: 1 });
    await expect(gate.run(async () => {
      throw new Error('start failed');
    })).rejects.toThrow('start failed');
    expect(gate.inFlight).toBe(0);
    await expect(gate.run(async () => 'ok')).resolves.toBe('ok');
  });

  it('лимит 1 — старты идут по одному тику', async () => {
    const ticks: Array<() => void> = [];
    const gate = createBootStartGate({
      maxConcurrent: 1,
      tick: () => new Promise<void>((resolve) => ticks.push(resolve)),
    });
    const started: string[] = [];
    const all = Promise.all(['a', 'b'].map((id) => gate.run(async () => {
      started.push(id);
    })));
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    await flush();
    expect(started).toEqual(['a']);
    ticks.shift()!();
    await flush();
    expect(started).toEqual(['a', 'b']);
    await all;
  });
});
