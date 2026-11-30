// A1 «Старт без БД»: политика ожидания БД на старте.
//
// Проверяется **чистая** функция `createStorageWithStartupWait` — она принимает
// `create` и `sleep`, поэтому здесь нет ни реальной БД, ни реального времени:
// число попыток и сумма пауз считаются по фейковому `sleep`.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  computeStorageStartupAttempts,
  createStorageWithStartupWait,
  getLastStorageStartupReport,
  resetStorageStartupReport,
  storageStartupBackoffMs,
  STORAGE_STARTUP_BACKOFF_MS,
  StorageUnavailableError,
} from './storage-context.js';
import type { StorageContext } from './storage-context.js';

/** Ошибка драйвера «сбой соединения» (то, что реально приходит при недоступной БД). */
class FakePostgresConnectionError extends Error {
  readonly code = 'STORAGE_POSTGRES_CONNECTION';
  constructor(message = 'connect ECONNREFUSED 127.0.0.1:5433') {
    super(message);
    this.name = 'PostgresConnectionError';
  }
}

/** Ошибка драйвера «сбой SQL» с SQLSTATE в причине (auth-отказ сервера). */
function fakeQueryError(sqlState: string): Error {
  const cause = Object.assign(new Error(`SQLSTATE ${sqlState}`), { code: sqlState });
  const err = new Error(`ошибка запроса: ${sqlState}`);
  (err as Error & { code?: string }).code = 'STORAGE_POSTGRES_QUERY';
  (err as Error & { cause?: unknown }).cause = cause;
  return err;
}

/** Минимальный «контекст» — политике достаточно вернуть хоть что-то. */
function fakeContext(kind: StorageContext['kind'] = 'postgres'): StorageContext {
  return { kind } as StorageContext;
}

describe('backoff и число попыток ожидания БД (A1)', () => {
  it('ряд backoff — 500 → 1000 → 2000 → 4000 → 8000 и потолок 8 с', () => {
    expect(STORAGE_STARTUP_BACKOFF_MS).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
    expect([1, 2, 3, 4, 5, 6, 10].map(storageStartupBackoffMs)).toEqual([
      500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000,
    ]);
  });

  it('бюджет 0 (и отрицательный/NaN) — ровно одна попытка', () => {
    expect(computeStorageStartupAttempts(0)).toBe(1);
    expect(computeStorageStartupAttempts(-1)).toBe(1);
    expect(computeStorageStartupAttempts(Number.NaN)).toBe(1);
  });

  it('дефолтный бюджет 60 с покрывает 11 попыток (пауз на 55.5 с)', () => {
    // 500+1000+2000+4000+8000*6 = 55500 ≤ 60000; ещё одна пауза 8000 — уже нет.
    expect(computeStorageStartupAttempts(60_000)).toBe(11);
  });

  it('маленький бюджет: 3000 мс — 3 попытки, 1000 мс — 2', () => {
    expect(computeStorageStartupAttempts(3_000)).toBe(3);
    expect(computeStorageStartupAttempts(1_000)).toBe(2);
    expect(computeStorageStartupAttempts(499)).toBe(1);
    expect(computeStorageStartupAttempts(500)).toBe(2);
  });
});

describe('createStorageWithStartupWait (A1)', () => {
  beforeEach(() => {
    resetStorageStartupReport();
  });

  it('бюджет 0: одна попытка, без пауз, StorageUnavailableError', async () => {
    const delays: number[] = [];
    let calls = 0;

    const err = await createStorageWithStartupWait({
      backend: 'postgres',
      budgetMs: 0,
      create: async () => {
        calls += 1;
        throw new FakePostgresConnectionError();
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
      log: () => {},
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(calls).toBe(1);
    expect(delays).toEqual([]);
    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).code).toBe('STORAGE_UNAVAILABLE');
    expect(getLastStorageStartupReport()).toMatchObject({
      attempts: 1,
      waitedMs: 0,
      budgetMs: 0,
      ok: false,
    });
  });

  it('бюджет 3000: три попытки, паузы 500 + 1000 (суммарно 1500)', async () => {
    const delays: number[] = [];
    let calls = 0;
    const lines: string[] = [];

    const err = await createStorageWithStartupWait({
      backend: 'postgres',
      budgetMs: 3_000,
      create: async () => {
        calls += 1;
        throw new FakePostgresConnectionError();
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
      log: (line) => lines.push(line),
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(calls).toBe(3);
    expect(delays).toEqual([500, 1_000]);
    expect(err).toBeInstanceOf(StorageUnavailableError);
    // Итоговая строка — «БД недоступна после 1.5 с (3 попытки)».
    expect(lines.join('\n')).toContain('БД недоступна после 1.5 с (3 попытки)');
    // Построчно на каждую неудачную попытку — «попытка N/M — причина».
    expect(lines.filter((l) => l.includes('попытка 1/3 —'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('попытка 2/3 —'))).toHaveLength(1);
    expect(getLastStorageStartupReport()).toMatchObject({ attempts: 3, waitedMs: 1_500, ok: false });
  });

  it('сломалось дважды, потом ок: контекст возвращён с третьей попытки', async () => {
    const delays: number[] = [];
    let calls = 0;
    const lines: string[] = [];
    const context = fakeContext();

    const result = await createStorageWithStartupWait({
      backend: 'postgres',
      budgetMs: 60_000,
      create: async () => {
        calls += 1;
        if (calls < 3) throw new FakePostgresConnectionError();
        return context;
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
      log: (line) => lines.push(line),
    });

    expect(result).toBe(context);
    expect(calls).toBe(3);
    expect(delays).toEqual([500, 1_000]);
    expect(lines.join('\n')).toContain('БД доступна с попытки 3 (ожидание 1.5 с)');
    expect(getLastStorageStartupReport()).toMatchObject({
      attempts: 3,
      waitedMs: 1_500,
      budgetMs: 60_000,
      ok: true,
    });
  });

  it('auth-ошибка сервера (28P01 в cause) ретраится', async () => {
    let calls = 0;
    const delays: number[] = [];
    const context = fakeContext();

    const result = await createStorageWithStartupWait({
      backend: 'postgres',
      budgetMs: 3_000,
      create: async () => {
        calls += 1;
        if (calls === 1) throw fakeQueryError('28P01');
        return context;
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
      log: () => {},
    });

    expect(result).toBe(context);
    expect(calls).toBe(2);
    expect(delays).toEqual([500]);
  });

  it('прочий SQL-сбой (не деградационный класс) не ретраится — падение сразу', async () => {
    let calls = 0;
    const delays: number[] = [];

    const err = await createStorageWithStartupWait({
      backend: 'postgres',
      budgetMs: 60_000,
      create: async () => {
        calls += 1;
        throw fakeQueryError('42P01'); // undefined_table
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
      log: () => {},
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(calls).toBe(1);
    expect(delays).toEqual([]);
    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).message).toContain('Ожидание БД не применяется');
  });

  it('fail-closed (config/dependency) не ретраится даже с большим бюджетом', async () => {
    let calls = 0;
    const delays: number[] = [];
    const failClosed = Object.assign(new Error('нет способа подключения'), {
      code: 'STORAGE_POSTGRES_CONFIG_INVALID',
      name: 'PostgresStorageConfigError',
    });

    const err = await createStorageWithStartupWait({
      backend: 'postgres',
      budgetMs: 60_000,
      create: async () => {
        calls += 1;
        throw failClosed;
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
      log: () => {},
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(calls).toBe(1);
    expect(delays).toEqual([]);
    expect((err as StorageUnavailableError).message).toContain('fail-closed');
  });
});
