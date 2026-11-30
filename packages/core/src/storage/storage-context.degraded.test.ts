// A1 «Старт без БД» (решение владельца 2026-11-29) — политика слоя хранения:
// - штатный путь: недоступная БД → ожидание с backoff → `StorageUnavailableError`
//   (`STORAGE_UNAVAILABLE`), **никакого** файлового фоллбека;
// - явный режим восстановления (`recovery: true`) → файловый контекст в
//   ОТДЕЛЬНОМ `fallbackDir` + `StorageDegradedInfo.recovery === true`, рантайм-
//   состояние публикуется в ось доступности тулов, guard блокирует мутации;
// - устаревший `storage.degradedMode` игнорируется (однократный warn);
// - fail-closed: ошибки конфигурации/зависимостей/«схема новее» падают сразу;
// - `close()` на живом PG-контексте освобождает пул (гейт `SYNTH_TEST_POSTGRES_DSN`).
//
// `postgres`-tаблица бьёт в заведомо пустой порт (`127.0.0.1:5433`) — соединение
// отклоняется сразу и классифицируется как отказ БД (`PostgresConnectionError`).
// Тест требует собранного драйвера `@itphx/synth-storage-postgres`: его отсутствие
// — ошибка зависимости и по политике ведёт в fail-closed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  createStorageContextAsync,
  getLastStorageStartupReport,
  resetDeprecatedDegradedModeWarning,
  resetStorageStartupReport,
  STORAGE_RECOVERY_REASON,
  StorageUnavailableError,
} from './storage-context.js';
import type { StorageContext } from './storage-context.js';
import { createStorageDegradedGuard } from '../server/storage-degraded.js';
import {
  setStorageDegradedState,
  isStorageDegraded,
  getStorageDegradedState,
} from '../engine/permission/storage-state.js';

/**
 * Драйвер прогревается один раз на модуль — до первого теста.
 *
 * Динамический `import()` внутри `createStorageContextAsync` (код под тестом)
 * иначе грузит модуль-драйвер **в теле теста**: загрузка (трансформация
 * ~30 модулей драйвера + `pg`) под параллельной нагрузкой полного прогона
 * занимает 10–70 с и съедает весь бюджет `testTimeout`. Top-level await не
 * подчиняется `testTimeout`/`hookTimeout` — в этом и смысл прогрева.
 *
 * `.catch()` обязателен: драйвера может не быть (пакет опционален) — тогда
 * импорт не должен ронять файл, а код под тестом обязан классифицировать
 * неудачную загрузку как ошибку зависимости (fail-closed).
 */
const POSTGRES_DRIVER_PACKAGE: string = '@itphx/synth-storage-postgres';
await import(POSTGRES_DRIVER_PACKAGE).catch(() => undefined);

const DSN = process.env.SYNTH_TEST_POSTGRES_DSN;

/** Заведомо недоступный PG (порт ничего не слушает → соединение отклоняется). */
const UNREACHABLE_PG = { host: '127.0.0.1', port: 5433, database: 'synth', user: 'synth' } as const;

/** «Сон» без реального времени: только запоминает запрошенные паузы. */
function fakeSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: (ms: number) => {
      delays.push(ms);
      return Promise.resolve();
    },
  };
}

describe('хранилище: старт без БД — ожидание и отказ (A1)', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-degraded-'));
    setStorageDegradedState(null);
    resetStorageStartupReport();
    resetDeprecatedDegradedModeWarning();
  });

  afterEach(async () => {
    setStorageDegradedState(null);
    resetStorageStartupReport();
    resetDeprecatedDegradedModeWarning();
    vi.restoreAllMocks();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('бюджет 0: одна попытка → StorageUnavailableError (без файлового фоллбека)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sleep, delays } = fakeSleep();

    const err = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { ...UNREACHABLE_PG, startupWaitMs: 0 },
      fallbackDir: join(dataDir, 'fb'),
      sleep,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(StorageUnavailableError);
    const e = err as StorageUnavailableError;
    expect(e.code).toBe('STORAGE_UNAVAILABLE');
    expect(e.name).toBe('StorageUnavailableError');
    // Внятный текст: что случилось, код выхода и что делать.
    expect(e.message).toContain('БД');
    expect(e.message).toContain('69');
    expect(e.message).toContain('synth serve --recovery');
    expect(e.message).toContain('Причина:');
    // Ждать нечего — ни одной паузы; фоллбек не создавался.
    expect(delays).toEqual([]);
    expect(existsSync(join(dataDir, 'fb'))).toBe(false);
    expect(isStorageDegraded()).toBe(false);
    expect(errorSpy).toHaveBeenCalled();

    // Отчёт о старте — для `synth doctor`: одна попытка, без ожидания.
    const report = getLastStorageStartupReport();
    expect(report).toMatchObject({ backend: 'postgres', attempts: 1, waitedMs: 0, budgetMs: 0, ok: false });
  });

  it('бюджет 3000 мс: три попытки, паузы 500 + 1000 (сумма из фейкового sleep)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sleep, delays } = fakeSleep();

    const err = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { ...UNREACHABLE_PG, startupWaitMs: 3_000 },
      sleep,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(StorageUnavailableError);
    // 3 попытки уложились в бюджет: 500 + 1000 = 1500 ≤ 3000, следующий шаг (2000) — уже нет.
    expect(delays).toEqual([500, 1_000]);
    expect(getLastStorageStartupReport()).toMatchObject({
      attempts: 3,
      waitedMs: 1_500,
      budgetMs: 3_000,
      ok: false,
    });
  });

  it('устаревший storage.degradedMode игнорируется: warn один раз, фоллбека нет', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const err = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { ...UNREACHABLE_PG, startupWaitMs: 0 },
      degradedMode: 'fallback-file',
      fallbackDir: join(dataDir, 'fb'),
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect(existsSync(join(dataDir, 'fb'))).toBe(false);
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('storage.degradedMode');
    expect(warned).toContain('устарел');
    expect(warned).toContain('--recovery');
  });

  it('fail-closed: ошибка конфигурации — сразу, без ожидания и без фоллбека', async () => {
    // `postgres` без `dsn`/`host`+`database` — `PostgresStorageConfigError`.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sleep, delays } = fakeSleep();

    const err = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { port: 5433, startupWaitMs: 60_000 },
      fallbackDir: join(dataDir, 'fb'),
      sleep,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).message).toContain('fail-closed');
    // Класс fail-closed не ретраится, даже если бюджет ожидания большой.
    expect(delays).toEqual([]);
    expect(existsSync(join(dataDir, 'fb'))).toBe(false);
    expect(isStorageDegraded()).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('fail-closed: невалидный storage.backend — не уводится на файловый backend', async () => {
    const err = await createStorageContextAsync('bogus' as never, { dataDir }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).message).toContain('bogus');
  });

  it('диагностический schemaMode=skip не входит в recovery и не ждёт БД', async () => {
    // `skip` не трогает схему (пул драйвера ленивый — соединение не открывается),
    // поэтому контекст возвращается как postgres: ни recovery, ни ожидания.
    const { sleep, delays } = fakeSleep();
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { ...UNREACHABLE_PG, startupWaitMs: 60_000 },
      postgresSchemaMode: 'skip',
      sleep,
    });
    expect(ctx.kind).toBe('postgres');
    expect(ctx.degraded).toBeUndefined();
    expect(delays).toEqual([]);
    expect(isStorageDegraded()).toBe(false);
    await ctx.close?.().catch(() => undefined);
  });
});

describe('хранилище: явный режим восстановления (--recovery, A1)', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-recovery-'));
    setStorageDegradedState(null);
    resetStorageStartupReport();
    resetDeprecatedDegradedModeWarning();
  });

  afterEach(async () => {
    setStorageDegradedState(null);
    resetStorageStartupReport();
    vi.restoreAllMocks();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('файловый контекст в fallbackDir + degraded.recovery=true (БД не опрашивается)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fallbackDir = join(dataDir, 'fb');
    const { sleep, delays } = fakeSleep();

    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { ...UNREACHABLE_PG, startupWaitMs: 60_000 },
      recovery: true,
      fallbackDir,
      sleep,
    });

    // Поднялись на файловом backend'е и **не ждали** БД.
    expect(ctx.kind).toBe('file');
    expect(delays).toEqual([]);
    expect(ctx.degraded?.active).toBe(true);
    expect(ctx.degraded?.recovery).toBe(true);
    expect(ctx.degraded?.backend).toBe('postgres');
    expect(ctx.degraded?.fallbackDir).toBe(fallbackDir);
    expect(ctx.degraded?.reason).toBe(STORAGE_RECOVERY_REASON);
    expect(Number.isNaN(Date.parse(ctx.degraded!.since))).toBe(false);
    expect(typeof ctx.degraded?.probe).toBe('function');

    // Явная плашка режима восстановления в логе.
    const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('РЕЖИМ ВОССТАНОВЛЕНИЯ');
    expect(logged).toContain(fallbackDir);

    // Рантайм-состояние опубликовано (ось доступности тулов) с признаком recovery.
    expect(isStorageDegraded()).toBe(true);
    expect(getStorageDegradedState()).toMatchObject({ degraded: true, fallbackDir, recovery: true });

    // Отчёт для doctor: recovery, попыток не было.
    expect(getLastStorageStartupReport()).toMatchObject({ attempts: 0, recovery: true });
  });

  it('без явного fallbackDir — дефолт {dataDir}/fallback (отдельно от dataDir)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: UNREACHABLE_PG,
      recovery: true,
    });
    expect(ctx.degraded?.fallbackDir).toBe(join(dataDir, 'fallback'));
    expect(existsSync(join(dataDir, 'fallback', 'settings.json'))).toBe(false);
  });

  it('после старта в recovery нет доменных записей (ни в fallbackDir, ни в dataDir)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: UNREACHABLE_PG,
      recovery: true,
    });
    const fallbackDir = ctx.degraded!.fallbackDir;

    expect(existsSync(join(fallbackDir, 'sessions'))).toBe(false);
    expect(existsSync(join(fallbackDir, 'projects'))).toBe(false);
    expect(existsSync(join(fallbackDir, 'settings.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'sessions'))).toBe(false);
    expect(existsSync(join(dataDir, 'settings.json'))).toBe(false);
  });

  it('recovery + guard: мутация отклоняется (503 STORAGE_DEGRADED_READONLY)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: UNREACHABLE_PG,
      recovery: true,
    });

    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user' as never, { id: 'admin', roles: ['ADMIN'] } as never);
      await next();
    });
    app.use(
      '*',
      createStorageDegradedGuard({
        getDegraded: () => ctx.degraded ?? null,
        isAdmin: () => true,
      }),
    );
    // «Мутирующий» роут, который писал бы доменные данные, если бы guard пропустил.
    app.post('/api/v2/settings/workspace', async (c) => {
      await ctx.settings.setWorkspace('/ws/should-not-write');
      return c.json({ ok: true });
    });

    const res = await app.request('/api/v2/settings/workspace', { method: 'POST' });
    expect(res.status).toBe(503);
    expect((await res.json() as { error: { code: string } }).error.code).toBe(
      'STORAGE_DEGRADED_READONLY',
    );
    expect(await ctx.settings.getWorkspace()).toBeUndefined();
    expect(existsSync(join(ctx.degraded!.fallbackDir, 'settings.json'))).toBe(false);
  });

  it('recovery: не-администратор получает 503 STORAGE_DEGRADED', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: UNREACHABLE_PG,
      recovery: true,
    });

    const app = new Hono();
    app.use(
      '*',
      createStorageDegradedGuard({ getDegraded: () => ctx.degraded ?? null, isAdmin: () => false }),
    );
    app.get('/api/v2/sessions', (c) => c.json({ ok: true }));

    const res = await app.request('/api/v2/sessions');
    expect(res.status).toBe(503);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('STORAGE_DEGRADED');
  });

  it('recovery: probe проверяет исходный PG-конфиг → {ok:false}', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: UNREACHABLE_PG,
      recovery: true,
    });
    const probe = await ctx.degraded!.probe!();
    expect(probe.ok).toBe(false);
    expect(probe.error).toBeTruthy();
  });

  it('recovery на файловом backend — игнорируется (warn, обычный файловый контекст)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await createStorageContextAsync('file', { dataDir, recovery: true });
    expect(ctx.kind).toBe('file');
    expect(ctx.degraded).toBeUndefined();
    expect(isStorageDegraded()).toBe(false);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('неприменим');
  });
});

// ── Живой PG (гейт env `SYNTH_TEST_POSTGRES_DSN`) ────────────────────────────
// Требует собранного драйвера `@itphx/synth-storage-postgres` + пакета `pg`.
(DSN ? describe : describe.skip)('живой PG: сборка и close()', () => {
  const POSTGRES_DRIVER_PACKAGE: string = '@itphx/synth-storage-postgres';

  interface PostgresDriverModule {
    createPostgresStorage(config: Record<string, unknown>): Promise<StorageContext>;
    createPostgresConnection(config: Record<string, unknown>): {
      dropSchema(schema?: string): Promise<void>;
      query(text: string, params?: unknown[]): Promise<unknown[]>;
      end(): Promise<void>;
    };
  }

  let dataDir: string;
  let schema: string;
  let disposers: Array<() => Promise<void>>;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-degraded-pg-'));
    schema = `synth_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    disposers = [];
    setStorageDegradedState(null);
    resetStorageStartupReport();
  });

  afterEach(async () => {
    const pending = disposers;
    disposers = [];
    await Promise.allSettled(pending.map((d) => d()));
    const driver = (await import(POSTGRES_DRIVER_PACKAGE)) as unknown as PostgresDriverModule;
    await driver
      .createPostgresConnection({ connectionString: DSN, schema })
      .dropSchema(schema)
      .catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('healthy-контекст: запрос до close успешен, после close — падает', async () => {
    const ctx = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { dsn: DSN, schema },
    });
    expect(ctx.kind).toBe('postgres');
    expect(ctx.degraded).toBeUndefined();
    expect(isStorageDegraded()).toBe(false);
    expect(ctx.close).toBeTypeOf('function');
    disposers.push(async () => {
      await ctx.close?.().catch(() => undefined);
    });

    // До close пул живой.
    await expect(ctx.sessions.listForUserScope('u-1', [])).resolves.toBeInstanceOf(Array);

    await ctx.close!();

    // После close пул закрыт — следующий запрос обязан упасть.
    await expect(ctx.sessions.listForUserScope('u-1', [])).rejects.toThrow();
  });

  it('схема отстаёт (schemaMode=assert) → StorageUnavailableError с подсказкой synth migrate', async () => {
    // Схема ещё не создана → `assertSchemaCurrent` → `STORAGE_POSTGRES_SCHEMA_OUTDATED`.
    // Это не «Отказ БД по сети»: ожидание не помогает, старт падает сразу.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sleep, delays } = fakeSleep();

    const err = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { dsn: DSN, schema, startupWaitMs: 60_000 },
      postgresSchemaMode: 'assert',
      sleep,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).message).toContain('synth migrate');
    expect(delays).toEqual([]);
    expect(isStorageDegraded()).toBe(false);
  });

  it('схема новее драйвера → fail-closed (без ожидания и без фоллбека)', async () => {
    const driver = (await import(POSTGRES_DRIVER_PACKAGE)) as unknown as PostgresDriverModule;
    // Создаём схему с миграциями и подкладываем «будущую» версию 999.
    const first = await driver.createPostgresStorage({
      dataDir,
      connectionString: DSN,
      schema,
      schemaMode: 'apply',
    });
    await first.close?.();
    const conn = driver.createPostgresConnection({ connectionString: DSN, schema });
    await conn.query('INSERT INTO synth_schema_migrations (version, id) VALUES (999, $1)', ['future']);
    await conn.end();

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sleep, delays } = fakeSleep();
    const err = await createStorageContextAsync('postgres', {
      dataDir,
      postgres: { dsn: DSN, schema, startupWaitMs: 60_000 },
      fallbackDir: join(dataDir, 'fb-too-new'),
      sleep,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).message).toContain('fail-closed');
    expect(delays).toEqual([]);
    expect(isStorageDegraded()).toBe(false);
    // Фоллбек не создавался — «данные исчезли» не имитируем.
    expect(existsSync(join(dataDir, 'fb-too-new'))).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
  });
});
