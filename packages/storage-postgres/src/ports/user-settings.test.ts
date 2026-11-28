/**
 * PROP-154 (Ф2): порт per-user настроек UI (`user_settings`) — проверка **без
 * живой БД** (поведение против живой БД — контрактный suite core).
 *
 * Что доказывается:
 * - `put` — **один** SQL-вызов: upsert + `RETURNING` (прежде был отдельный
 *   `SELECT` после `INSERT` — лишний круг до БД и гонка с параллельной записью
 *   того же пользователя);
 * - маппинг строки `RETURNING` → `UserSettingsRecord` (`updatedAt` из
 *   `updated_at`, пустой документ — `{}`);
 * - `get` отсутствующего пользователя — `null` (пустой документ не создаётся).
 */
import { describe, expect, it } from 'vitest';
import type { PostgresConnection } from '../pool.js';
import type { PortDeps } from './deps.js';
import { PgUserSettingsRepository } from './user-settings.js';

/** Вызов подставного соединения (текст запроса + параметры). */
interface QueryCall {
  text: string;
  params?: unknown[];
}

/**
 * Подставное соединение: `INSERT ... RETURNING` отдаёт подготовленную строку,
 * `SELECT` — то, что задал тест (по умолчанию пусто).
 */
function makeConnection(
  returningRow: unknown | undefined,
  selectRow: unknown | undefined,
): { connection: PostgresConnection; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const query = async (text: string, params?: unknown[]): Promise<unknown[]> => {
    calls.push({ text, params });
    if (text.includes('INSERT INTO user_settings')) return returningRow ? [returningRow] : [];
    if (text.includes('FROM user_settings')) return selectRow ? [selectRow] : [];
    return [];
  };
  const connection = {
    schema: 'public',
    query,
    async withTransaction<T>(fn: (tx: { query: typeof query }) => Promise<T>): Promise<T> {
      return fn({ query });
    },
  } as unknown as PostgresConnection;
  return { connection, calls };
}

/** Зависимости порта: нужен только `connection` (остальное — заглушки). */
function makeDeps(connection: PostgresConnection): PortDeps {
  return {
    connection,
    dataDir: '/tmp/synth-pg-user-settings-test',
    coreSync: {} as PortDeps['coreSync'],
    trackBackground: () => undefined,
  } as PortDeps;
}

describe('PgUserSettingsRepository (PROP-154 Ф2)', () => {
  it('put — один UPSERT с RETURNING (без отдельного SELECT)', async () => {
    const row = {
      user_id: 'u1',
      settings: { pinnedSessions: ['s1'], favoriteProjects: [], treeSortMode: 'alpha' },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T03:04:05.000Z',
    };
    const { connection, calls } = makeConnection(row, undefined);
    const repo = new PgUserSettingsRepository(makeDeps(connection));

    const record = await repo.put('u1', { pinnedSessions: ['s1'] });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain('INSERT INTO user_settings');
    expect(calls[0]!.text).toContain('ON CONFLICT (user_id) DO UPDATE');
    expect(calls[0]!.text).toContain('RETURNING user_id, settings, created_at, updated_at');
    expect(calls[0]!.params?.[0]).toBe('u1');

    // Маппинг: `updatedAt` — из `updated_at`, документ — из `settings`.
    expect(record.userId).toBe('u1');
    expect(record.updatedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(record.settings).toEqual(row.settings);
  });

  it('put: пустой RETURNING — фоллбек на переданный документ (запись не подтверждена)', async () => {
    const { connection } = makeConnection(undefined, undefined);
    const repo = new PgUserSettingsRepository(makeDeps(connection));

    const record = await repo.put('u2', { favoriteProjects: ['p1'] });

    expect(record.userId).toBe('u2');
    expect(record.settings).toEqual({ favoriteProjects: ['p1'] });
    expect(record.updatedAt).toBeTruthy();
  });

  it('get отсутствующего пользователя — null (пустой документ не создаётся)', async () => {
    const { connection, calls } = makeConnection(undefined, undefined);
    const repo = new PgUserSettingsRepository(makeDeps(connection));

    expect(await repo.get('ghost')).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain('FROM user_settings');
  });
});
