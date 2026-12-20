/**
 * Ленивый порт на динамический пул (PROP-135, Ф4b-1).
 *
 * Проверяется поведение прокси-порта:
 *
 * - `ensure` вызывается **один раз** на ключ (адрес пула запрашивается лениво);
 * - `execute`/`spawnBackground`/`probe`/`capabilitySummary` делегируют реальному
 *   порту после разрешения пула;
 * - ошибка `ensure` **не кэшируется**: следующий вызов повторяет попытку;
 * - FS делегирует; реального порта без `fs` → `ExecutionFsUnavailableError`;
 * - порт удалённый (`isRemote`), `executorMcp` не выставляется;
 * - после активности (`execute` — успех и ошибка, успешный `spawnBackground`)
 *   провайдер получает `touch`; это fire-and-forget (результат и латентность
 *   не зависят от него), провайдер без `touch` — no-op.
 */

import { describe, it, expect, vi } from 'vitest';
import { createPooledExecutionPort } from './pooled-port.js';
import { ExecutionPoolProviderError, StaticExecutionPoolProvider } from './pool-provider.js';
import type { ExecutionPoolKey, ExecutionPoolRef } from './pool-provider.js';
import {
  ExecutionFsUnavailableError,
  type ExecutionPort,
  type PtyHandle,
} from './ports/index.js';

const KEY: ExecutionPoolKey = {
  scope: 'project',
  id: 'prj_1',
  class: 'exec',
  profile: 'default',
};

/** Порт-заглушка: считает вызовы и отдаёт заранее заданные ответы. */
function fakePort(overrides: Partial<ExecutionPort> = {}): ExecutionPort & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    execute: async () => {
      calls.push('execute');
      return { stdout: 'ok', stderr: '', exitCode: 0, truncated: false, durationMs: 1 };
    },
    ...overrides,
  } as ExecutionPort & { calls: string[] };
}

describe('PROP-135 Ф4b-1: ленивый порт на пул', () => {
  it('порт удалённый, MCP-дескриптор не выставляется', () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => fakePort(),
    });
    expect(port.isRemote).toBe(true);
    expect(port.executorMcp).toBeUndefined();
  });

  it('ensure вызывается один раз на ключ; execute делегирует реальному порту', async () => {
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
      url: 'http://pool:8080',
      token: 'pool-token',
    }));
    const inner = fakePort();
    const createPort = vi.fn(async () => inner);
    const port = createPooledExecutionPort({ key: KEY, provider: { ensure }, createPort });

    // До первого вызова пул не запрашивался (ленивость).
    expect(ensure).not.toHaveBeenCalled();

    const result = await port.execute({
      command: { kind: 'shell', command: 'echo hi' },
    });
    expect(result.stdout).toBe('ok');
    expect(inner.calls).toContain('execute');

    await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    // Один ensure на ключ — порт собран один раз.
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(createPort).toHaveBeenCalledTimes(1);
  });

  it('ошибка ensure → сброс кэша, следующий вызов повторяет ensure', async () => {
    let attempt = 0;
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
      attempt += 1;
      if (attempt === 1) throw new Error('pool unavailable');
      return { url: 'http://pool:8080' };
    });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure },
      createPort: async () => fakePort(),
    });

    await expect(
      port.execute({ command: { kind: 'shell', command: 'echo hi' } }),
    ).rejects.toThrow(/pool unavailable/);
    expect(ensure).toHaveBeenCalledTimes(1);

    // Второй вызов повторяет ensure (кэш сброшен) и проходит.
    const result = await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    expect(result.stdout).toBe('ok');
    expect(ensure).toHaveBeenCalledTimes(2);
  });

  it('probe и capabilitySummary делегируют реальному порту', async () => {
    const inner = fakePort({
      probe: async () => true,
      capabilitySummary: async () => ({
        available: true,
        missing: 0,
        total: 1,
        unreachable: 0,
      }),
    });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => inner,
    });

    expect(await port.probe?.('git')).toBe(true);
    expect(await port.capabilitySummary?.('git')).toEqual({
      available: true,
      missing: 0,
      total: 1,
      unreachable: 0,
    });
  });

  it('spawnBackground без поддержки на реальном порте → ExecutionError с кодом EBACKGROUND', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => fakePort(),
    });
    const error = await port
      .spawnBackground?.({ command: { kind: 'shell', command: 'sleep 1' } })
      .catch((err: unknown) => err);
    expect((error as { code?: unknown }).code).toBe('EBACKGROUND');
  });

  it('fs делегирует реальному порту', async () => {
    const inner = fakePort({
      fs: {
        realpath: async (path: string) => `/real${path}`,
        stat: async () => ({ kind: 'file' as const, size: 3, mtimeMs: 1 }),
        readdir: async () => [],
        readText: async () => ({ lines: ['a'], totalLines: 1, truncated: false, bytes: 1 }),
        sniff: async () => ({ binary: false }),
        readBytes: async () => ({ dataBase64: 'AAA=', size: 3 }),
        writeFile: async () => {},
        mkdir: async () => {},
        remove: async () => {},
        readRawText: async () => ({ text: 'abc', size: 3 }),
        rename: async () => {},
        download: async () => Buffer.from('abc'),
        upload: async () => {},
        hash: async () => 'a'.repeat(64),
      },
    });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => inner,
    });

    expect(await port.fs?.realpath('/a')).toBe('/real/a');
    expect(await port.fs?.hash('/a')).toBe('a'.repeat(64));
  });

  it('реальный порт без fs → ExecutionFsUnavailableError (fail-closed)', async () => {
    vi.useFakeTimers();
    try {
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
        createPort: async () => fakePort(),
      });
      const first = expect(port.fs!.realpath('/a')).rejects.toBeInstanceOf(ExecutionFsUnavailableError);
      await vi.advanceTimersByTimeAsync(30000);
      await first;

      const second = expect(port.fs!.readText('/a')).rejects.toBeInstanceOf(ExecutionFsUnavailableError);
      await vi.advanceTimersByTimeAsync(30000);
      await second;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PROP-135: touch — сообщение provisioner\'у об активности пула', () => {
  /** Провайдер с учётом `touch`. */
  function touchProvider(): {
    provider: {
      ensure: (key: ExecutionPoolKey) => Promise<ExecutionPoolRef>;
      touch: (key: ExecutionPoolKey) => Promise<void>;
    };
    ensure: ReturnType<typeof vi.fn>;
    touch: ReturnType<typeof vi.fn>;
  } {
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
      url: 'http://pool:8080',
    }));
    const touch = vi.fn(async (_key: ExecutionPoolKey): Promise<void> => {});
    return { provider: { ensure, touch }, ensure, touch };
  }

  it('execute (успех) → touch один раз с ключом пула', async () => {
    const { provider, touch } = touchProvider();
    const port = createPooledExecutionPort({
      key: KEY,
      provider,
      createPort: async () => fakePort(),
    });

    expect(touch).not.toHaveBeenCalled();
    await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    // Fire-and-forget: даём микрозадаче промиса `touch` выполниться.
    await Promise.resolve();

    expect(touch).toHaveBeenCalledTimes(1);
    expect(touch).toHaveBeenCalledWith(KEY);
  });

  it('execute (ошибка команды) → touch один раз (активность была)', async () => {
    const { provider, touch } = touchProvider();
    const inner = fakePort({
      execute: async () => {
        throw new Error('command failed');
      },
    });
    const port = createPooledExecutionPort({ key: KEY, provider, createPort: async () => inner });

    await expect(
      port.execute({ command: { kind: 'shell', command: 'false' } }),
    ).rejects.toThrow(/command failed/);
    await Promise.resolve();

    expect(touch).toHaveBeenCalledTimes(1);
  });

  it('spawnBackground (успех) → touch один раз', async () => {
    const { provider, touch } = touchProvider();
    const retime = () => {};
    const inner = fakePort({
      spawnBackground: async () => ({
        processId: 'proc_1',
        output: (async function* () {})(),
        exited: Promise.resolve({ exitCode: 0, signal: null, durationMs: 1 }),
        stop: () => {},
        retime,
      }),
    });
    const port = createPooledExecutionPort({ key: KEY, provider, createPort: async () => inner });

    const process = await port.spawnBackground?.({
      command: { kind: 'shell', command: 'sleep 1' },
    });
    await Promise.resolve();

    expect(process?.processId).toBe('proc_1');
    // Хэндл возвращается **без обёртки**: `retime` (деталь в фон) сохраняется
    // тем же, что у внутреннего порта.
    expect(process?.retime).toBe(retime);
    expect(touch).toHaveBeenCalledTimes(1);
  });

  it('spawnBackground без поддержки → touch не вызывается (активности не было)', async () => {
    const { provider, touch } = touchProvider();
    const port = createPooledExecutionPort({
      key: KEY,
      provider,
      createPort: async () => fakePort(),
    });

    await expect(
      port.spawnBackground?.({ command: { kind: 'shell', command: 'sleep 1' } }),
    ).rejects.toThrow(/background/);
    await Promise.resolve();

    expect(touch).not.toHaveBeenCalled();
  });

  it('touch не влияет на результат и латентность (промис не ждём)', async () => {
    const { provider } = touchProvider();
    // `touch` «завис» — если бы порт его ждал, вызов execute не завершился бы.
    provider.touch = () => new Promise<void>(() => {});

    const port = createPooledExecutionPort({
      key: KEY,
      provider,
      createPort: async () => fakePort(),
    });

    const result = await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    expect(result.stdout).toBe('ok');
  });

  it('ошибка touch не влияет на execute (best-effort)', async () => {
    const { provider } = touchProvider();
    provider.touch = async () => {
      throw new Error('provisioner down');
    };

    const port = createPooledExecutionPort({
      key: KEY,
      provider,
      createPort: async () => fakePort(),
    });

    const result = await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    // Даём отклонённому промису `touch` отработать: необработанных отказов нет.
    await new Promise((resolve) => setImmediate(resolve));
    expect(result.stdout).toBe('ok');
  });

  it('провайдер без touch — no-op (execute работает как раньше)', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => fakePort(),
    });

    const result = await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    expect(result.stdout).toBe('ok');
  });

  it('явный touch() → провайдеру сообщается активность пула (heartbeat)', async () => {
    const { provider, touch } = touchProvider();
    const port = createPooledExecutionPort({
      key: KEY,
      provider,
      createPort: async () => fakePort(),
    });

    expect(touch).not.toHaveBeenCalled();
    await port.touch?.();

    expect(touch).toHaveBeenCalledTimes(1);
    expect(touch).toHaveBeenCalledWith(KEY);
  });

  it('явный touch() у провайдера без touch — no-op', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => fakePort(),
    });

    await expect(port.touch?.()).resolves.toBeUndefined();
  });
});

describe('PROP-135: прогрев пула (connect-ошибки повторяются)', () => {
  const connectError = (): Error => Object.assign(new Error('исполнители не ответили на /capabilities'), { code: 'EUNREACHABLE' });
  const okResult = { stdout: 'ok', stderr: '', exitCode: 0, truncated: false, durationMs: 1 };

  it('повторяет connect-ошибку и затем выполняет команду', async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const inner = fakePort({
        execute: async () => {
          attempts += 1;
          if (attempts < 3) throw connectError();
          return okResult;
        },
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
        createPort: async () => inner,
      });

      const promise = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(promise).resolves.toMatchObject({ stdout: 'ok' });
      expect(attempts).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('не смог — понятная ошибка с профилем и ключом пула', async () => {
    vi.useFakeTimers();
    try {
      const inner = fakePort({ execute: async () => { throw connectError(); } });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
        createPort: async () => inner,
      });

      const promise = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      // Окно прогрева — сумма задержек (1+2+4+5+5+5+5 = 27 с), она же в тексте.
      const assertion = expect(promise).rejects.toThrow(
        /не ответил за 27 с \(пул project:prj_1:exec:default\)/,
      );
      await vi.advanceTimersByTimeAsync(30000);
      await assertion;
      await expect(promise).rejects.toMatchObject({ durationMs: 27000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('не-connect ошибка не повторяется', async () => {
    const inner = fakePort({ execute: async () => { throw new Error('boom'); } });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => inner,
    });
    await expect(port.execute({ command: { kind: 'shell', command: 'echo hi' } })).rejects.toThrow('boom');
  });
});

/* ---------------------------------------------------------------------------
 * Самолечение мёртвого пула: после исчерпания прогрева по connect-ошибкам порт
 * снимает ресурс у провайдера (`release`), сбрасывает кэш адреса и повторяет
 * весь цикл прогрева один раз. Без `release` — прежнее поведение.
 * ------------------------------------------------------------------------ */
describe('PROP-135: самолечение мёртвого пула (release + новый адрес)', () => {
  const connectError = (): Error =>
    Object.assign(new Error('исполнители не ответили на /capabilities'), {
      code: 'EUNREACHABLE',
    });
  const okResult = { stdout: 'ok', stderr: '', exitCode: 0, truncated: false, durationMs: 1 };

  it('connect-ошибка на всех попытках → release, новый адрес и успешная операция', async () => {
    vi.useFakeTimers();
    try {
      // Пока пул не снят, provisioner отдаёт **тот же** (мёртвый) адрес: так
      // ведёт себя реестр, в котором запись осталась `ready`. Только после
      // `release` выдается новый адрес.
      let released = false;
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
        url: released ? 'http://alive:5100' : 'http://dead:5100',
      }));
      const release = vi.fn(async (_key: ExecutionPoolKey): Promise<void> => {
        released = true;
      });
      const created: string[] = [];
      const createPort = vi.fn(async (ref: ExecutionPoolRef): Promise<ExecutionPort> => {
        created.push(ref.url);
        if (ref.url === 'http://dead:5100') {
          // Мёртвый адрес: под вытеснен, исполнитель не отвечает.
          return fakePort({
            execute: async () => {
              throw connectError();
            },
          });
        }
        return fakePort();
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure, release },
        createPort,
      });

      const call = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      // Первый цикл прогрева — 27 с, затем лечение и повторный (успешный) цикл.
      await vi.advanceTimersByTimeAsync(30000);
      await expect(call).resolves.toMatchObject({ stdout: okResult.stdout });

      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(KEY);
      // После лечения адрес запрошен заново: порт собран для **нового** пула
      // (до лечения каждая попытка прогрева пере-резолвила тот же мёртвый адрес).
      expect(created.filter((url) => url === 'http://dead:5100').length).toBeGreaterThan(1);
      expect(created.at(-1)).toBe('http://alive:5100');
    } finally {
      vi.useRealTimers();
    }
  });

  it('после лечения пул снова мёртв — понятная ошибка с пометкой о пересоздании', async () => {
    vi.useFakeTimers();
    try {
      const inner = fakePort({
        execute: async () => {
          throw connectError();
        },
      });
      const release = vi.fn(async (_key: ExecutionPoolKey): Promise<void> => {});
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure: async () => ({ url: 'http://pool:8080' }), release },
        createPort: async () => inner,
      });

      const promise = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      // Два цикла прогрева: 27 с + 27 с.
      const assertion = expect(promise).rejects.toThrow(
        /не ответил за 54 с \(пул project:prj_1:exec:default\)[\s\S]*Пул пересоздан принудительно\./,
      );
      await vi.advanceTimersByTimeAsync(60000);
      await assertion;
      await expect(promise).rejects.toMatchObject({ durationMs: 54000 });
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('мутирующая операция с не-connect ошибкой не повторяется и пул не снимается', async () => {
    const executed: string[] = [];
    const release = vi.fn(async (_key: ExecutionPoolKey): Promise<void> => {});
    const inner = fakePort({
      execute: async () => {
        executed.push('execute');
        // Ошибка самой операции (команда выполнена/упала) — не connect-класс.
        throw new Error('command failed');
      },
    });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }), release },
      createPort: async () => inner,
    });

    await expect(port.execute({ command: { kind: 'shell', command: 'echo hi' } })).rejects.toThrow(
      /command failed/,
    );
    expect(executed).toEqual(['execute']);
    expect(release).not.toHaveBeenCalled();
  });

  it('сетевая ошибка изменяющей FS-операции не лечится (allowNetwork-ветка не меняется)', async () => {
    const writes: string[] = [];
    const release = vi.fn(async (_key: ExecutionPoolKey): Promise<void> => {});
    const inner = fakePort({
      fs: {
        realpath: async (path: string) => path,
        stat: async () => ({ kind: 'file' as const, size: 0, mtimeMs: 0 }),
        readdir: async () => [],
        readText: async () => ({ lines: [], totalLines: 0, truncated: false, bytes: 0 }),
        sniff: async () => ({ binary: false }),
        readBytes: async () => ({ dataBase64: '', size: 0 }),
        writeFile: async (path: string) => {
          writes.push(path);
          throw new Error('fetch failed');
        },
        mkdir: async () => {},
        remove: async () => {},
        readRawText: async () => ({ text: '', size: 0 }),
        rename: async () => {},
        download: async () => Buffer.from(''),
        upload: async () => {},
        hash: async () => 'a'.repeat(64),
      },
    });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }), release },
      createPort: async () => inner,
    });

    await expect(port.fs?.writeFile('/a', 'x')).rejects.toThrow(/fetch failed/);
    expect(writes).toEqual(['/a']);
    expect(release).not.toHaveBeenCalled();
  });

  it('провайдер без release — прежнее поведение и внятная ошибка', async () => {
    vi.useFakeTimers();
    try {
      const inner = fakePort({
        execute: async () => {
          throw connectError();
        },
      });
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
        url: 'http://pool:8080',
      }));
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => inner,
      });

      const promise = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      const assertion = expect(promise).rejects.toThrow(
        /не ответил за 27 с \(пул project:prj_1:exec:default\)/,
      );
      await vi.advanceTimersByTimeAsync(30000);
      await assertion;
      const err = (await promise.catch((e: unknown) => e)) as Error & { durationMs?: number };
      // Лечения не было — пометки о пересоздании нет, окно прогрева прежнее (27 с).
      expect(err.message).not.toContain('пересоздан');
      expect(err.durationMs).toBe(27000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PROP-135: пере-резолв пула на каждой попытке (холодный пул)', () => {
  const okResult = { stdout: 'ok', stderr: '', exitCode: 0, truncated: false, durationMs: 1 };
  const unreachable = (): Error =>
    Object.assign(
      new Error('исполнитель пула недоступен: ни один адрес не ответил на /capabilities'),
      { code: 'EUNREACHABLE' },
    );

  /** `ensure` выдаёт A на первом вызове и B — на последующих. */
  function poolSwitching() {
    let issued = 0;
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
      issued += 1;
      return { url: issued === 1 ? 'http://a:5100' : 'http://b:5100' };
    });
    const created: string[] = [];
    const createPort = vi.fn(async (ref: ExecutionPoolRef): Promise<ExecutionPort> => {
      created.push(ref.url);
      if (ref.url === 'http://a:5100') {
        // Адрес A «не ответил»: его клиент держит недоступный инвентарь.
        return fakePort({
          execute: async () => {
            throw unreachable();
          },
          openPty: async () => {
            throw unreachable();
          },
        });
      }
      return fakePort({
        openPty: async () => ({ id: 'pty_b' }) as unknown as PtyHandle,
      });
    });
    return { ensure, created, createPort };
  }

  it('execute: после сброса кэша вызов уходит на B (старый клиент A не залипает)', async () => {
    vi.useFakeTimers();
    try {
      const { ensure, created, createPort } = poolSwitching();
      const port = createPooledExecutionPort({ key: KEY, provider: { ensure }, createPort });

      const call = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(call).resolves.toMatchObject({ stdout: okResult.stdout });

      // Порт собран дважды: после resetPool адрес запрошен заново.
      expect(ensure).toHaveBeenCalledTimes(2);
      expect(created).toEqual(['http://a:5100', 'http://b:5100']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('openPty: после сброса кэша вызов уходит на B и отдаёт её хэндл', async () => {
    vi.useFakeTimers();
    try {
      const { ensure, created, createPort } = poolSwitching();
      const port = createPooledExecutionPort({ key: KEY, provider: { ensure }, createPort });

      const call = port.openPty!({ cwd: '/workspace', cols: 80, rows: 24 });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(call).resolves.toMatchObject({ id: 'pty_b' });

      expect(ensure).toHaveBeenCalledTimes(2);
      expect(created).toEqual(['http://a:5100', 'http://b:5100']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('openPty на порте без метода → EPTY и без повторов', async () => {
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
      url: 'http://pool:8080',
    }));
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure },
      createPort: async () => fakePort(),
    });

    const err = await port
      .openPty!({ cwd: '/workspace', cols: 80, rows: 24 })
      .catch((e: unknown) => e);
    // «Не умеет PTY» — fail-closed и не повторяется (в отличие от смены адреса).
    expect((err as { code?: unknown }).code).toBe('EPTY');
    expect(ensure).toHaveBeenCalledTimes(1);
  });
});

/* ---------------------------------------------------------------------------
 * Холодный старт: `ensure` вне withWarmup повторяется на временных ошибках
 * создания пула (сеть/таймаут/5xx), но не на 4xx и не на ошибках операции.
 * ------------------------------------------------------------------------ */
describe('PROP-135: ретрай ensure при холодном старте', () => {
  const okResult = { stdout: 'ok', stderr: '', exitCode: 0, truncated: false, durationMs: 1 };

  it('500 → повтор и успех после двух сбоев', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        attempt += 1;
        if (attempt <= 2) {
          throw new ExecutionPoolProviderError('request failed (POST /v1/pools): status 500', {
            status: 500,
          });
        }
        return { url: 'http://pool:8080' };
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });

      const call = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      await vi.advanceTimersByTimeAsync(2000 + 5000);
      await expect(call).resolves.toMatchObject({ stdout: okResult.stdout });
      expect(ensure).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('сетевая ошибка без статуса → повтор и успех', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        attempt += 1;
        if (attempt === 1) {
          throw new ExecutionPoolProviderError('request failed (POST /v1/pools)', {
            cause: new Error('fetch failed'),
          });
        }
        return { url: 'http://pool:8080' };
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });

      const call = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      await vi.advanceTimersByTimeAsync(2000);
      await expect(call).resolves.toMatchObject({ stdout: okResult.stdout });
      expect(ensure).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('TimeoutError / AbortError → повтор', async () => {
    vi.useFakeTimers();
    try {
      for (const name of ['TimeoutError', 'AbortError']) {
        let attempt = 0;
        const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
          attempt += 1;
          if (attempt === 1) {
            const err = new Error('aborted');
            err.name = name;
            throw err;
          }
          return { url: 'http://pool:8080' };
        });
        const port = createPooledExecutionPort({
          key: KEY,
          provider: { ensure },
          createPort: async () => fakePort(),
        });
        const call = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
        await vi.advanceTimersByTimeAsync(2000);
        await expect(call).resolves.toMatchObject({ stdout: okResult.stdout });
        expect(ensure).toHaveBeenCalledTimes(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('400/401/404/429 → без повтора (4xx не временный сбой)', async () => {
    for (const status of [400, 401, 404, 429]) {
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        throw new ExecutionPoolProviderError(`request failed: status ${status}`, { status });
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });
      await expect(
        port.execute({ command: { kind: 'shell', command: 'echo hi' } }),
      ).rejects.toThrow(new RegExp(`status ${status}`));
      expect(ensure).toHaveBeenCalledTimes(1);
    }
  });

  it('постоянный 500 → ограниченное число повторов (1 + 3) и ошибка', async () => {
    vi.useFakeTimers();
    try {
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        throw new ExecutionPoolProviderError('request failed: status 500', { status: 500 });
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });
      const outcome = port
        .execute({ command: { kind: 'shell', command: 'echo hi' } })
        .catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(15000);
      const err = await outcome;
      expect(err).toBeInstanceOf(ExecutionPoolProviderError);
      expect(ensure).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('конфигурационная ошибка (профиль без адреса) → ensure вызван один раз, без повторов', async () => {
    vi.useFakeTimers();
    try {
      const staticProvider = new StaticExecutionPoolProvider({});
      const ensure = vi.fn((key: ExecutionPoolKey) => staticProvider.ensure(key));
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });
      const outcome = port
        .execute({ command: { kind: 'shell', command: 'echo hi' } })
        .catch((err: unknown) => err);
      // Без повторов: ошибка всплывает сразу (таймеры двигать не нужно).
      const err = await outcome;
      expect(err).toBeInstanceOf(ExecutionPoolProviderError);
      expect((err as Error).message).toMatch(/has no address for profile/);
      expect((err as ExecutionPoolProviderError).retryable).toBe(false);
      expect(ensure).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('таймаут-ошибка не даёт долгих попыток подряд — не больше 2 попыток', async () => {
    vi.useFakeTimers();
    try {
      const timeoutError = (): ExecutionPoolProviderError => {
        const cause = new Error('The operation was aborted due to timeout');
        cause.name = 'TimeoutError';
        return new ExecutionPoolProviderError(
          'execution pool provider "http" request failed (POST /v1/pools)',
          { cause },
        );
      };
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        throw timeoutError();
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });
      const outcome = port
        .execute({ command: { kind: 'shell', command: 'echo hi' } })
        .catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(10_000);
      const err = await outcome;
      expect(err).toBeInstanceOf(ExecutionPoolProviderError);
      // 1 попытка + один повтор (а не 1 + 3).
      expect(ensure).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('долгая попытка (≥ 10 с) → тоже не больше одного повтора', async () => {
    vi.useFakeTimers();
    try {
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        // «Долгий» запрос: попытка сама занимает 12 с (близко к таймауту).
        await new Promise((resolve) => setTimeout(resolve, 12_000));
        throw new ExecutionPoolProviderError('request failed: status 500', { status: 500 });
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });
      const outcome = port
        .execute({ command: { kind: 'shell', command: 'echo hi' } })
        .catch((err: unknown) => err);
      // 12 с (попытка) + 2 с (пауза) + 12 с (попытка) — дальше ошибка.
      await vi.advanceTimersByTimeAsync(40_000);
      const err = await outcome;
      expect(err).toBeInstanceOf(ExecutionPoolProviderError);
      expect(ensure).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('повтор ensure логируется (номер попытки, ключ пула, причина — без токена)', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let attempt = 0;
      const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => {
        attempt += 1;
        if (attempt === 1) {
          throw new ExecutionPoolProviderError('request failed: status 503', { status: 503 });
        }
        return { url: 'http://pool:8080' };
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure },
        createPort: async () => fakePort(),
      });
      const call = port.execute({ command: { kind: 'shell', command: 'echo hi' } });
      await vi.advanceTimersByTimeAsync(2000);
      await expect(call).resolves.toMatchObject({ stdout: 'ok' });

      const logged = warn.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).toMatch(/ensure pool retry 1\/3/);
      expect(logged).toMatch(/pool=project:prj_1:exec:default/);
      expect(logged).toMatch(/status 503/);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('ошибка самой операции после успешного ensure не повторяет ensure', async () => {
    const ensure = vi.fn(async (_key: ExecutionPoolKey): Promise<ExecutionPoolRef> => ({
      url: 'http://pool:8080',
    }));
    let executed = 0;
    const inner = fakePort({
      execute: async () => {
        executed += 1;
        throw new Error('command failed');
      },
    });
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure },
      createPort: async () => inner,
    });
    await expect(
      port.execute({ command: { kind: 'shell', command: 'echo hi' } }),
    ).rejects.toThrow(/command failed/);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(executed).toBe(1);
  });
});

/* ---------------------------------------------------------------------------
 * Контракт heartbeat пула: `touchIntervalMs` = 1/3 idle-таймаута из лимитов
 * provisioner'а (`GET /v1/capabilities` → `limits`). До получения лимитов —
 * `undefined`; горячий путь не блокируется.
 * ------------------------------------------------------------------------ */
describe('PROP-135: touchIntervalMs из лимитов provisioner\'а', () => {
  const limits = { idleTimeoutMs: 900_000, sessionIdleTimeoutMs: 300_000 };

  it('project-пул: 1/3 idleTimeoutMs, лимиты подтягиваются лениво', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: {
        ensure: async () => ({ url: 'http://pool:8080' }),
        limits: async () => limits,
      },
      createPort: async () => fakePort(),
    });
    expect(port.touchIntervalMs).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(port.touchIntervalMs).toBe(300_000);
  });

  it('session-пул: 1/3 sessionIdleTimeoutMs (после ensure тоже запускает загрузку)', async () => {
    const sessionKey: ExecutionPoolKey = { ...KEY, scope: 'session', id: 'ses_1' };
    const port = createPooledExecutionPort({
      key: sessionKey,
      provider: {
        ensure: async () => ({ url: 'http://pool:8080' }),
        limits: async () => limits,
      },
      createPort: async () => fakePort(),
    });
    await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(port.touchIntervalMs).toBe(100_000);
  });

  it('лимитов нет → touchIntervalMs undefined', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
      createPort: async () => fakePort(),
    });
    await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(port.touchIntervalMs).toBeUndefined();
  });

  it('провайдер вернул undefined → touchIntervalMs undefined', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: {
        ensure: async () => ({ url: 'http://pool:8080' }),
        limits: async () => undefined,
      },
      createPort: async () => fakePort(),
    });
    await port.execute({ command: { kind: 'shell', command: 'echo hi' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(port.touchIntervalMs).toBeUndefined();
  });

  it('кэш провайдера (cachedLimits) доступен синхронно без limits()', () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: {
        ensure: async () => ({ url: 'http://pool:8080' }),
        cachedLimits: () => limits,
      },
      createPort: async () => fakePort(),
    });
    expect(port.touchIntervalMs).toBe(300_000);
  });

  it('openPty: к возврату touchIntervalMs уже задан (лимиты успели получить)', async () => {
    const port = createPooledExecutionPort({
      key: KEY,
      provider: {
        ensure: async () => ({ url: 'http://pool:8080' }),
        limits: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return limits;
        },
      },
      createPort: async () =>
        fakePort({ openPty: async () => ({ id: 'pty_1' }) as unknown as PtyHandle }),
    });
    const handle = await port.openPty!({ cwd: '/workspace', cols: 80, rows: 24 });
    expect(handle).toMatchObject({ id: 'pty_1' });
    expect(port.touchIntervalMs).toBe(300_000);
  });

  it('сбой загрузки лимитов → повтор при следующем обращении (кулдаун)', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const port = createPooledExecutionPort({
        key: KEY,
        provider: {
          ensure: async () => ({ url: 'http://pool:8080' }),
          limits: async () => {
            calls += 1;
            if (calls === 1) throw new Error('provisioner down');
            return limits;
          },
        },
        createPort: async () => fakePort(),
      });
      expect(port.touchIntervalMs).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      // В кулдауне повторного запроса сразу нет.
      expect(port.touchIntervalMs).toBeUndefined();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(port.touchIntervalMs).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      expect(port.touchIntervalMs).toBe(300_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('зависший /v1/capabilities не держит openPty дольше ~3 с', async () => {
    vi.useFakeTimers();
    try {
      const port = createPooledExecutionPort({
        key: KEY,
        provider: {
          ensure: async () => ({ url: 'http://pool:8080' }),
          limits: () => new Promise(() => {}),
        },
        createPort: async () =>
          fakePort({ openPty: async () => ({ id: 'pty_hung' }) as unknown as PtyHandle }),
      });
      let settled = false;
      const call = port
        .openPty!({ cwd: '/workspace', cols: 80, rows: 24 })
        .then((handle) => {
          settled = true;
          return handle;
        });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2_100);
      await expect(call).resolves.toMatchObject({ id: 'pty_hung' });
      expect(port.touchIntervalMs).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PROP-135: readiness — reachable, а не просто total', () => {
  it('первый browserCall ждёт, пока адрес станет reachable', async () => {
    vi.useFakeTimers();
    try {
      let probes = 0;
      const inner = fakePort({
        capabilitySummary: async () => {
          probes += 1;
          return { available: false, missing: 0, total: 1, unreachable: probes < 3 ? 1 : 0 };
        },
        browserCall: async () => ({ content: 'ok', isError: false }),
      });
      const port = createPooledExecutionPort({
        key: KEY,
        provider: { ensure: async () => ({ url: 'http://pool:8080' }) },
        createPort: async () => inner,
      });

      const call = port.browserCall!({ tool: 'browser_navigate', arguments: {} });
      await vi.advanceTimersByTimeAsync(3000);
      await expect(call).resolves.toMatchObject({ content: 'ok' });
      expect(probes).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
