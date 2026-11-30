/**
 * A2 «Живой обрыв связи с БД»: обработчик `'error'` пула `pg`.
 *
 * `pg.Pool` — `EventEmitter`: ошибка **простаивающего** клиента эмитится на пул,
 * а без слушателя это uncaught exception, то есть крэш процесса (документация
 * `pg`). Поэтому слушатель ставится всегда: ошибка уходит в лог и в колбэк
 * потребителя (`onConnectionError`), наружу не бросается.
 *
 * Проверяется без реального соединения: пул создаётся лениво при первом
 * `getPool()`, но `listen`/`query` не вызываются — соединение не открывается.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPostgresConnection } from './pool.js';

/** Конфиг без сети: DSN не задан, адреса заведомо нерабочие, пул не используется. */
const baseConfig = {
  host: '127.0.0.1',
  port: 1,
  database: 'nonexistent',
  user: 'nonexistent',
  password: 'nonexistent',
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PostgresConnection — обработчик ошибок пула (A2)', () => {
  it('у пула есть слушатель error, а обработчик уведомляет потребителя', async () => {
    const onConnectionError = vi.fn();
    const conn = createPostgresConnection({ ...baseConfig, onConnectionError });
    const pool = await conn.getPool();
    try {
      expect(pool.listenerCount('error')).toBeGreaterThan(0);

      const err = Object.assign(new Error('terminating connection due to administrator command'), {
        code: '57P01',
      });
      // Без слушателя этот emit бросил бы (uncaught) — контракт: не бросает.
      expect(() => pool.emit('error', err)).not.toThrow();
      expect(onConnectionError).toHaveBeenCalledTimes(1);
      expect(onConnectionError.mock.calls[0]?.[0]).toBe(err);
    } finally {
      await conn.end();
    }
  });

  it('без потребителя ошибка только логируется (процесс не падает)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conn = createPostgresConnection({ ...baseConfig });
    const pool = await conn.getPool();
    try {
      expect(() => pool.emit('error', new Error('connection reset by peer'))).not.toThrow();
      expect(warn).toHaveBeenCalled();
      const logged = warn.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).toContain('ошибка соединения пула');
    } finally {
      await conn.end();
    }
  });

  it('исключение потребителя не ломает обработку события', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const conn = createPostgresConnection({
      ...baseConfig,
      onConnectionError: () => {
        throw new Error('consumer boom');
      },
    });
    const pool = await conn.getPool();
    try {
      expect(() => pool.emit('error', new Error('boom'))).not.toThrow();
    } finally {
      await conn.end();
    }
  });
});
