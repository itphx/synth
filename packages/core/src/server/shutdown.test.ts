/**
 * Graceful shutdown: дренаж HTTP/WS, ожидание остановки ходов и общий дедлайн.
 *
 * `main.ts` — CLI и напрямую не тестируется, поэтому вся логика остановки
 * живёт в `server/shutdown.ts` и проверяется здесь:
 * - `closeServers` — порядок «WS → idle → HTTP», таймаут и принудительное
 *   закрытие соединений;
 * - `waitForStreamsStop` — опрос маркера `currentStream` и список залипших;
 * - `runShutdownSteps` — общий дедлайн, ошибка шага не прерывает
 *   последовательность и не меняет код выхода;
 * - `resolveShutdownTimeoutMs` — бюджет из env с fail-safe на мусор.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  closeServers,
  waitForStreamsStop,
  runShutdownSteps,
  resolveShutdownTimeoutMs,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type CloseableServer,
  type CloseableWss,
} from './shutdown.js';

/** Фейковый HTTP-сервер: пишет порядок вызовов, закрывается по флагу. */
function makeServer(opts: { closes?: boolean; order?: string[] } = {}): CloseableServer & {
  closeAllCalls: number;
  closeIdleCalls: number;
} {
  const order = opts.order ?? [];
  const fake = {
    closeAllCalls: 0,
    closeIdleCalls: 0,
    close(cb?: (err?: Error) => void): void {
      order.push('server.close');
      if (opts.closes === false) return; // in-flight запрос не доигран
      cb?.();
    },
    closeIdleConnections(): void {
      fake.closeIdleCalls++;
      order.push('server.closeIdleConnections');
    },
    closeAllConnections(): void {
      fake.closeAllCalls++;
      order.push('server.closeAllConnections');
    },
  };
  return fake;
}

/** Фейковый WS-сервер: закрывается сразу, клиенты — с записью вызова. */
function makeWss(opts: { order?: string[]; clients?: unknown[] } = {}): CloseableWss & {
  clientCloses: number;
} {
  const order = opts.order ?? [];
  const fake = {
    clientCloses: 0,
    clients: opts.clients ?? [],
    close(cb?: (err?: Error) => void): void {
      order.push('wss.close');
      cb?.();
    },
  };
  return fake;
}

describe('closeServers: дренаж HTTP/WS', () => {
  it('закрывается сразу: closed, без принудительного закрытия соединений', async () => {
    const order: string[] = [];
    const server = makeServer({ order });
    const wss = makeWss({ order });
    const warn = vi.fn();

    const result = await closeServers(server, wss, { timeoutMs: 1_000, warn });

    expect(result).toEqual({ closed: true, timedOut: false });
    expect(server.closeAllCalls).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('wss.close вызван ДО server.close (иначе дренаж упирается в WS-клиентов)', async () => {
    const order: string[] = [];
    const server = makeServer({ order });
    const wss = makeWss({ order });

    await closeServers(server, wss, { timeoutMs: 1_000, warn: () => {} });

    expect(order.indexOf('wss.close')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('server.close')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('wss.close')).toBeLessThan(order.indexOf('server.close'));
    // Простаивающие keep-alive соединения закрываются до `server.close`.
    expect(order.indexOf('server.closeIdleConnections')).toBeLessThan(
      order.indexOf('server.close'),
    );
  });

  it('живым WS-клиентам посылается штатное закрытие (1001)', async () => {
    const closes: Array<{ code?: number; reason?: string }> = [];
    const client = {
      close: (code?: number, reason?: string) => { closes.push({ code, reason }); },
    };
    const server = makeServer();
    const wss = makeWss({ clients: [client] });

    await closeServers(server, wss, { timeoutMs: 1_000, warn: () => {} });

    expect(closes).toEqual([{ code: 1001, reason: 'shutdown' }]);
  });

  it('не закрывается: timedOut, closeAllConnections вызван, есть warn', async () => {
    const server = makeServer({ closes: false });
    const wss = makeWss();
    const warn = vi.fn();

    const result = await closeServers(server, wss, { timeoutMs: 20, warn });

    expect(result).toEqual({ closed: false, timedOut: true });
    expect(server.closeAllCalls).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('принудительно');
  });

  it('ошибка закрытия сервера не бросает: warn и закрытие продолжается', async () => {
    const warn = vi.fn();
    const server: CloseableServer = {
      close: (cb?: (err?: Error) => void) => cb?.(new Error('boom')),
    };
    const wss: CloseableWss = { close: (cb?: (err?: Error) => void) => cb?.() };

    const result = await closeServers(server, wss, { timeoutMs: 1_000, warn });

    expect(result).toEqual({ closed: true, timedOut: false });
    expect(warn.mock.calls.some((call) => String(call[0]).includes('boom'))).toBe(true);
  });
});

describe('waitForStreamsStop: ожидание снятия маркера currentStream', () => {
  it('маркер снимается на втором опросе — сессия не залипшая', async () => {
    let polls = 0;
    const stuck = await waitForStreamsStop(['s1'], {
      timeoutMs: 1_000,
      intervalMs: 1,
      sleep: async () => {},
      getMeta: async () => {
        polls++;
        return polls >= 2 ? { currentStream: undefined } : { currentStream: { streamId: 'x' } };
      },
    });

    expect(stuck).toEqual([]);
    expect(polls).toBe(2);
  });

  it('маркер не снимается — сессия возвращается как залипшая по таймауту', async () => {
    const stuck = await waitForStreamsStop(['s1', 's2'], {
      timeoutMs: 30,
      intervalMs: 5,
      getMeta: async (sessionId) =>
        sessionId === 's1' ? { currentStream: { streamId: 'x' } } : { currentStream: undefined },
    });

    expect(stuck).toEqual(['s1']);
  });

  it('сессия удалена (null) — считается остановленной', async () => {
    const stuck = await waitForStreamsStop(['gone'], {
      timeoutMs: 1_000,
      intervalMs: 1,
      sleep: async () => {},
      getMeta: async () => null,
    });

    expect(stuck).toEqual([]);
  });

  it('ошибка чтения меты — сессия остаётся в списке (восстановление идемпотентно)', async () => {
    const stuck = await waitForStreamsStop(['broken'], {
      timeoutMs: 20,
      intervalMs: 5,
      getMeta: async () => { throw new Error('storage down'); },
    });

    expect(stuck).toEqual(['broken']);
  });

  it('пустой список — сразу пусто, без опросов', async () => {
    const getMeta = vi.fn();
    const stuck = await waitForStreamsStop([], { getMeta });

    expect(stuck).toEqual([]);
    expect(getMeta).not.toHaveBeenCalled();
  });
});

describe('runShutdownSteps: общий дедлайн последовательности', () => {
  it('все шаги прошли — completed, без потерь', async () => {
    const done: string[] = [];
    const result = await runShutdownSteps(
      [
        { name: 'a', run: () => { done.push('a'); } },
        { name: 'b', run: async () => { done.push('b'); } },
      ],
      { timeoutMs: 1_000, warn: () => {} },
    );

    expect(result).toEqual({ completed: ['a', 'b'], failed: [], timedOut: [] });
    expect(done).toEqual(['a', 'b']);
  });

  it('шаг завис — выход по дедлайну, warn со списком, остальные не выполняются', async () => {
    const done: string[] = [];
    const warn = vi.fn();
    const result = await runShutdownSteps(
      [
        { name: 'ok', run: () => { done.push('ok'); } },
        { name: 'hang', run: () => new Promise<void>(() => {}) },
        { name: 'never', run: () => { done.push('never'); } },
      ],
      { timeoutMs: 30, warn },
    );

    expect(result.completed).toEqual(['ok']);
    expect(result.timedOut).toEqual(['hang', 'never']);
    expect(done).toEqual(['ok']);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toContain('hang');
    expect(message).toContain('never');
  });

  it('ошибка шага не прерывает последовательность и не меняет код выхода', async () => {
    const done: string[] = [];
    const warn = vi.fn();
    const result = await runShutdownSteps(
      [
        { name: 'boom', run: () => { throw new Error('БД недоступна'); } },
        { name: 'next', run: () => { done.push('next'); } },
      ],
      { timeoutMs: 1_000, warn },
    );

    expect(result.failed).toEqual(['boom']);
    expect(result.completed).toEqual(['next']);
    expect(done).toEqual(['next']);
    expect(String(warn.mock.calls[0]![0])).toContain('БД недоступна');
  });

  it('собственный таймаут шага: шаг пропускается, последовательность идёт дальше', async () => {
    const done: string[] = [];
    const warn = vi.fn();
    const result = await runShutdownSteps(
      [
        { name: 'leader', timeoutMs: 20, run: () => new Promise<void>(() => {}) },
        { name: 'http', run: () => { done.push('http'); } },
      ],
      { timeoutMs: 5_000, warn },
    );

    expect(result.timedOut).toEqual(['leader']);
    expect(result.completed).toEqual(['http']);
    expect(done).toEqual(['http']);
    expect(String(warn.mock.calls[0]![0])).toContain('leader');
  });
});

describe('resolveShutdownTimeoutMs: бюджет из env', () => {
  it('env не задан — дефолт', () => {
    expect(resolveShutdownTimeoutMs({})).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
  });

  it('env задан — значение из env', () => {
    expect(resolveShutdownTimeoutMs({ SYNTH_SHUTDOWN_TIMEOUT_MS: '2500' })).toBe(2_500);
  });

  it('мусор/ноль/отрицательное — дефолт (fail-safe)', () => {
    expect(resolveShutdownTimeoutMs({ SYNTH_SHUTDOWN_TIMEOUT_MS: 'abc' })).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
    );
    expect(resolveShutdownTimeoutMs({ SYNTH_SHUTDOWN_TIMEOUT_MS: '0' })).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
    );
    expect(resolveShutdownTimeoutMs({ SYNTH_SHUTDOWN_TIMEOUT_MS: '-100' })).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
    );
  });
});
