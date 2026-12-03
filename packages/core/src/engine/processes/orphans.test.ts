/**
 * Осиротевшие фоновые шелл-процессы (PROP-097 × ADR-150).
 *
 * Реестр при старте переводит `running` → `orphaned`, но сам процесс остаётся
 * жить в ОС. `killOrphanProcesses` гасит его по `pid` — с проверкой
 * идентичности, потому что PID переиспользуется:
 * - живой наш процесс → SIGTERM, затем SIGKILL, если не умер;
 * - мёртвый → `skipped`;
 * - чужой PID (переиспользован) → `skipped` и **kill не вызван**;
 * - `/proc` недоступен (не Linux) → `skipped` + warn один раз;
 * - `kind !== 'process'` / `status !== 'orphaned'` → запись не трогаем;
 * - ошибка `kill` → `failed`, не бросаем.
 */
import { describe, it, expect, vi } from 'vitest';
import type { BackgroundRunRecord } from '@itphx/synth-shared';
import { killOrphanProcesses, createDefaultIsOurs, ORPHAN_KILL_GRACE_MS } from './orphans.js';

/** Запись осиротевшего фонового процесса. */
function makeRecord(overrides: Partial<BackgroundRunRecord> = {}): BackgroundRunRecord {
  const now = new Date().toISOString();
  return {
    id: 'bgr_1',
    kind: 'process',
    status: 'orphaned',
    sessionId: 's1',
    command: 'sleep 300',
    cwd: '/tmp',
    pid: 4242,
    startedAt: now,
    updatedAt: now,
    ...overrides,
  } as BackgroundRunRecord;
}

describe('killOrphanProcesses: добивание осиротевших процессов', () => {
  it('живой наш процесс: SIGTERM, затем SIGKILL, если не умер', async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    // Процесс игнорирует SIGTERM — жив на всех проверках.
    const result = await killOrphanProcesses([makeRecord()], {
      isAlive: () => true,
      isOurs: () => true,
      kill: (pid, signal) => { signals.push({ pid, signal }); },
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 1, skipped: 0, failed: 0 });
    expect(signals).toEqual([
      { pid: 4242, signal: 'SIGTERM' },
      { pid: 4242, signal: 'SIGKILL' },
    ]);
  });

  it('процесс умер по SIGTERM — SIGKILL не посылается', async () => {
    const signals: NodeJS.Signals[] = [];
    let alive = true;
    const result = await killOrphanProcesses([makeRecord()], {
      isAlive: () => alive,
      isOurs: () => true,
      kill: (_pid, signal) => {
        signals.push(signal);
        if (signal === 'SIGTERM') alive = false;
      },
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 1, skipped: 0, failed: 0 });
    expect(signals).toEqual(['SIGTERM']);
  });

  it('пауза между SIGTERM и SIGKILL — штатная (2 с)', async () => {
    const sleeps: number[] = [];
    await killOrphanProcesses([makeRecord()], {
      isAlive: () => true,
      isOurs: () => true,
      kill: () => {},
      sleep: async (ms) => { sleeps.push(ms); },
      warn: () => {},
    });

    expect(sleeps).toEqual([ORPHAN_KILL_GRACE_MS]);
  });

  it('мёртвый процесс — skipped, сигналов нет', async () => {
    const kill = vi.fn();
    const result = await killOrphanProcesses([makeRecord()], {
      isAlive: () => false,
      isOurs: () => true,
      kill,
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 0, skipped: 1, failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it('чужой PID (переиспользован) — skipped, kill НЕ вызван', async () => {
    const kill = vi.fn();
    const result = await killOrphanProcesses([makeRecord()], {
      isAlive: () => true,
      // Идентичность не сошлась: номер принадлежит другому процессу.
      isOurs: () => false,
      kill,
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 0, skipped: 1, failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it('не наш вид/статус записи — не трогаем (в счётчики не попадает)', async () => {
    const kill = vi.fn();
    const isAlive = vi.fn(() => true);
    const result = await killOrphanProcesses(
      [
        makeRecord({ id: 'bgr_sub', kind: 'subagent', childSessionId: 'c1' }),
        makeRecord({ id: 'bgr_run', status: 'running' }),
        makeRecord({ id: 'bgr_done', status: 'completed' }),
        makeRecord({ id: 'bgr_nopid', pid: undefined }),
      ],
      { isAlive, isOurs: () => true, kill, sleep: async () => {}, warn: () => {} },
    );

    expect(result).toEqual({ killed: 0, skipped: 0, failed: 0 });
    expect(kill).not.toHaveBeenCalled();
    expect(isAlive).not.toHaveBeenCalled();
  });

  it('ошибка kill (EPERM) — failed, не бросаем', async () => {
    const result = await killOrphanProcesses([makeRecord()], {
      isAlive: () => true,
      isOurs: () => true,
      kill: () => {
        const err = new Error('operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      },
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 0, skipped: 0, failed: 1 });
  });

  it('ESRCH при SIGTERM — процесс уже нет: skipped', async () => {
    const result = await killOrphanProcesses([makeRecord()], {
      isAlive: () => true,
      isOurs: () => true,
      kill: () => {
        const err = new Error('no such process') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      },
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 0, skipped: 1, failed: 0 });
  });

  it('несколько записей — счётчики суммируются', async () => {
    const result = await killOrphanProcesses(
      [
        makeRecord({ id: 'bgr_a', pid: 100 }),
        makeRecord({ id: 'bgr_b', pid: 200 }),
        makeRecord({ id: 'bgr_c', pid: 300 }),
      ],
      {
        isAlive: (pid) => pid !== 200, // 200 уже мёртв
        isOurs: (pid) => pid !== 300, // 300 — чужой PID
        kill: () => {},
        sleep: async () => {},
        warn: () => {},
      },
    );

    expect(result).toEqual({ killed: 1, skipped: 2, failed: 0 });
  });

  it('пустой список — нули', async () => {
    expect(await killOrphanProcesses([])).toEqual({ killed: 0, skipped: 0, failed: 0 });
  });
});

describe('killOrphanProcesses: идентичность PID по умолчанию (/proc)', () => {
  it('несуществующий PID — skipped (isAlive по умолчанию ложно)', async () => {
    // PID 2^31-1 заведомо не существует: `process.kill(pid, 0)` → ESRCH.
    const kill = vi.fn();
    const result = await killOrphanProcesses([makeRecord({ pid: 2_147_483_647 })], {
      kill,
      sleep: async () => {},
      warn: () => {},
    });

    expect(result).toEqual({ killed: 0, skipped: 1, failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it('свой собственный PID с чужой командой — skipped (идентичность не сошлась)', async () => {
    // Процесс жив (это мы), но `cmdline` не содержит записанной команды —
    // значит номер переиспользован: убивать нельзя.
    const kill = vi.fn();
    const result = await killOrphanProcesses(
      [makeRecord({ pid: process.pid, command: 'definitely-not-our-command-xyz' })],
      { kill, sleep: async () => {}, warn: () => {} },
    );

    expect(result).toEqual({ killed: 0, skipped: 1, failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it('свой PID с верной командой, но временем старта из будущего — skipped', async () => {
    // Команда совпадает (node), но `startedAt` в будущем: процесс стартовал
    // раньше записи реестра → PID переиспользован.
    const kill = vi.fn();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const result = await killOrphanProcesses(
      [makeRecord({ pid: process.pid, command: `${process.execPath} --test`, startedAt: future })],
      { kill, sleep: async () => {}, warn: () => {} },
    );

    expect(result).toEqual({ killed: 0, skipped: 1, failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });
});

/**
 * Идентичность по умолчанию проверяется через фабрику с подменённым чтением
 * `/proc`: на не-Linux `/proc` нет, а поведение fail-safe надо проверить.
 */
describe('createDefaultIsOurs: идентичность PID по /proc', () => {
  /** `/proc` недоступен (не Linux): не убиваем и предупреждаем один раз. */
  it('/proc недоступен — false и warn ровно один раз', () => {
    const warn = vi.fn();
    const isOurs = createDefaultIsOurs(warn, () => null);
    const record = { command: 'sleep 300', startedAt: new Date().toISOString() };

    expect(isOurs(4242, record)).toBe(false);
    expect(isOurs(4243, record)).toBe(false);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('/proc');
  });

  it('команда совпадает и время старта не раньше записи — true', () => {
    // btime = 1 700 000 000 c; starttime = 100 тиков → старт на 1 с позже btime.
    const bootSec = 1_700_000_000;
    const startTicks = 100;
    const procStartMs = bootSec * 1000 + (startTicks * 1000) / 100;
    const readProc = (path: string): string | null => {
      if (path === '/proc/stat') return `cpu 1 2 3\nbtime ${bootSec}\n`;
      if (path === '/proc/4242/cmdline') return 'sleep\x00300\x00';
      if (path === '/proc/4242/stat') {
        // Поле 2 (`comm`) с пробелом и скобкой — разбор идёт после последней `)`.
        const rest = ['S', '1', '4242', '4242', '0', '-1', '4194304'];
        while (rest.length < 19) rest.push('0');
        rest.push(String(startTicks));
        return `4242 (sleep (x)) ${rest.join(' ')}`;
      }
      return null;
    };
    const isOurs = createDefaultIsOurs(() => {}, readProc);

    // Запись реестра — на 2 с позже старта процесса (в пределах допуска 5 с).
    const recorded = new Date(procStartMs + 2_000).toISOString();
    expect(isOurs(4242, { command: 'sleep 300', startedAt: recorded })).toBe(true);
  });

  it('команда не совпадает — false (PID переиспользован)', () => {
    const readProc = (path: string): string | null => {
      if (path === '/proc/stat') return 'btime 1700000000\n';
      if (path === '/proc/4242/cmdline') return 'nginx\x00-g\x00daemon\x00';
      return null;
    };
    const isOurs = createDefaultIsOurs(() => {}, readProc);

    expect(isOurs(4242, { command: 'sleep 300', startedAt: new Date().toISOString() })).toBe(false);
  });

  it('процесс стартовал задолго до записи реестра — false (PID переиспользован)', () => {
    const bootSec = 1_700_000_000;
    const readProc = (path: string): string | null => {
      if (path === '/proc/stat') return `btime ${bootSec}\n`;
      if (path === '/proc/4242/cmdline') return 'sleep\x00300\x00';
      if (path === '/proc/4242/stat') {
        const rest = ['S', '1', '4242', '4242', '0', '-1', '4194304'];
        while (rest.length < 19) rest.push('0');
        rest.push('100'); // старт через 1 с после btime
        return `4242 (sleep) ${rest.join(' ')}`;
      }
      return null;
    };
    const isOurs = createDefaultIsOurs(() => {}, readProc);

    // Запись реестра — на час позже старта процесса: это уже другой процесс.
    const recorded = new Date(bootSec * 1000 + 3_600_000).toISOString();
    expect(isOurs(4242, { command: 'sleep 300', startedAt: recorded })).toBe(false);
  });

  it('пустая команда в записи — false (сверять нечем)', () => {
    const readProc = (path: string): string | null =>
      path === '/proc/stat' ? 'btime 1700000000\n' : 'sleep\x00300\x00';
    const isOurs = createDefaultIsOurs(() => {}, readProc);

    expect(isOurs(4242, { command: undefined, startedAt: new Date().toISOString() })).toBe(false);
  });
});
