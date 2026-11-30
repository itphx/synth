/**
 * A2 «Живой обрыв связи с БД»: состояние связи с хранилищем.
 *
 * Проверяется контракт шва (`storage/storage-runtime-state.ts`):
 * - переходы `ok → disconnected → ok` и метки `since`/`lastOkAt`;
 * - дедуп: повторные отметки во время той же аварии не порождают уведомлений
 *   (иначе плашка UI мигала бы на каждом упавшем запросе);
 * - распознавание ошибок «связь» (errno, SQLSTATE `08*`/`57P0*`, доменный класс
 *   драйвера) и отличие от логических ошибок БД;
 * - описание причины без кредов/DSN.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeStorageError,
  getStorageRuntimeState,
  isStorageConnectionError,
  isStorageDisconnected,
  markConnected,
  markDisconnected,
  resetStorageRuntimeStateForTests,
  subscribeStorageRuntimeState,
  toStorageStateEventData,
} from './storage-runtime-state.js';

/**
 * Доменная ошибка драйвера в его форме (`PostgresConnectionError`): core не
 * импортирует `@itphx/synth-storage-postgres` даже в тестах (пакет —
 * `peerDependency`, а не зависимость), поэтому форму повторяем здесь — именно
 * на неё опирается структурный детект.
 */
class PostgresConnectionError extends Error {
  readonly code = 'STORAGE_POSTGRES_CONNECTION';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PostgresConnectionError';
  }
}

/** Ошибка в форме `pg`/Node с кодом (`ECONNRESET`, SQLSTATE и т.п.). */
function errorWithCode(code: string, message = 'boom'): Error {
  return Object.assign(new Error(message), { code });
}

beforeEach(() => {
  resetStorageRuntimeStateForTests();
});

describe('storage-runtime-state: переходы и метки', () => {
  it('начальное состояние — ok без since/reason, lastOkAt пуст', () => {
    const state = getStorageRuntimeState();
    expect(state.state).toBe('ok');
    expect(state.since).toBeUndefined();
    expect(state.reason).toBeUndefined();
    expect(state.lastOkAt).toBeUndefined();
    expect(isStorageDisconnected()).toBe(false);
  });

  it('markDisconnected: disconnected + since + reason, lastOkAt не двигается', () => {
    markDisconnected('ECONNRESET: connection reset by peer');
    const state = getStorageRuntimeState();
    expect(state.state).toBe('disconnected');
    expect(state.since).toBeTruthy();
    expect(Number.isNaN(Date.parse(String(state.since)))).toBe(false);
    expect(state.reason).toBe('ECONNRESET: connection reset by peer');
    expect(state.lastOkAt).toBeUndefined();
    expect(isStorageDisconnected()).toBe(true);
  });

  it('markConnected: ok, since/reason снимаются, lastOkAt проставляется', () => {
    markDisconnected('ECONNREFUSED 127.0.0.1:5432');
    markConnected();
    const state = getStorageRuntimeState();
    expect(state.state).toBe('ok');
    expect(state.since).toBeUndefined();
    expect(state.reason).toBeUndefined();
    expect(state.lastOkAt).toBeTruthy();
  });

  it('повторный markConnected в состоянии ok сдвигает только lastOkAt', () => {
    markConnected();
    const first = getStorageRuntimeState().lastOkAt;
    markConnected();
    const second = getStorageRuntimeState().lastOkAt;
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(getStorageRuntimeState().state).toBe('ok');
  });
});

describe('storage-runtime-state: дедуп уведомлений', () => {
  it('ok → disconnected → ok: ровно два уведомления, снимок совпадает с get()', () => {
    const seen: string[] = [];
    const unsubscribe = subscribeStorageRuntimeState((snapshot) => {
      seen.push(snapshot.state);
      expect(snapshot).toEqual(getStorageRuntimeState());
    });
    markDisconnected('ETIMEDOUT');
    markConnected();
    unsubscribe();
    expect(seen).toEqual(['disconnected', 'ok']);
  });

  it('повторный markDisconnected во время той же аварии не публикует событие', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeStorageRuntimeState(listener);
    markDisconnected('ECONNRESET');
    const since = getStorageRuntimeState().since;
    markDisconnected('ECONNRESET: повтор');
    markDisconnected('EPIPE');
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    // since не сдвигается — авария одна и та же (длительность считается верно).
    expect(getStorageRuntimeState().since).toBe(since);
    // причина обновляется: последняя ошибка информативнее первой.
    expect(getStorageRuntimeState().reason).toBe('EPIPE');
  });

  it('повторный markConnected в состоянии ok событий не порождает', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeStorageRuntimeState(listener);
    markConnected();
    markConnected();
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });

  it('падение подписчика не ломает остальных', () => {
    const second = vi.fn();
    const unsubscribeFirst = subscribeStorageRuntimeState(() => {
      throw new Error('подписчик упал');
    });
    const unsubscribeSecond = subscribeStorageRuntimeState(second);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => markDisconnected('ECONNRESET')).not.toThrow();
    unsubscribeFirst();
    unsubscribeSecond();
    warn.mockRestore();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('отписка прекращает уведомления', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeStorageRuntimeState(listener);
    unsubscribe();
    markDisconnected('ECONNRESET');
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('isStorageConnectionError: класс ошибки «связь»', () => {
  it('доменная ошибка драйвера PostgresConnectionError → true', () => {
    expect(isStorageConnectionError(new PostgresConnectionError('connection lost'))).toBe(true);
  });

  it('доменная ошибка по коду (объект без прототипа класса) → true', () => {
    expect(
      isStorageConnectionError(Object.assign(new Error('x'), { code: 'STORAGE_POSTGRES_CONNECTION' })),
    ).toBe(true);
  });

  it('сетевые errno → true', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']) {
      expect(isStorageConnectionError(errorWithCode(code)), code).toBe(true);
    }
  });

  it('SQLSTATE класса 08 и 57P01-03 → true', () => {
    for (const code of ['08000', '08006', '08003', '57P01', '57P02', '57P03']) {
      expect(isStorageConnectionError(errorWithCode(code)), code).toBe(true);
    }
  });

  it('SQLSTATE внутри cause → true (драйвер оборачивает исходную ошибку)', () => {
    const wrapped = new Error('query failed', { cause: errorWithCode('57P01', 'terminating connection') });
    expect(isStorageConnectionError(wrapped)).toBe(true);
  });

  it('логические/SQL-ошибки и отсутствие кода → false', () => {
    expect(isStorageConnectionError(errorWithCode('23505'))).toBe(false);
    expect(isStorageConnectionError(errorWithCode('42P01'))).toBe(false);
    expect(isStorageConnectionError(Object.assign(new Error('x'), { code: 'STORAGE_POSTGRES_QUERY' }))).toBe(false);
    expect(isStorageConnectionError(new Error('нет кода'))).toBe(false);
    expect(isStorageConnectionError(undefined)).toBe(false);
    expect(isStorageConnectionError('строка')).toBe(false);
  });
});

describe('describeStorageError: причина без секретов', () => {
  it('добавляет код из cause и сохраняет текст', () => {
    const err = new PostgresConnectionError('Connection terminated unexpectedly', {
      cause: errorWithCode('57P01'),
    });
    const reason = describeStorageError(err);
    expect(reason).toContain('57P01');
    expect(reason).toContain('Connection terminated unexpectedly');
  });

  it('пустой текст → понятная подстановка', () => {
    expect(describeStorageError(new Error('   '))).toBe('связь с БД потеряна');
  });

  it('длинный текст обрезается (кадр события не пухнет)', () => {
    const reason = describeStorageError(new Error('x'.repeat(2000)));
    expect(reason.length).toBeLessThanOrEqual(500);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('код не дублируется, если он уже в тексте сообщения', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    expect(describeStorageError(err)).toBe('connect ECONNREFUSED 127.0.0.1:5432');
  });
});

describe('toStorageStateEventData: payload события', () => {
  it('в ok — только state (+lastOkAt, если был)', () => {
    markConnected();
    const data = toStorageStateEventData(getStorageRuntimeState());
    expect(data.state).toBe('ok');
    expect(data.reason).toBeUndefined();
    expect(data.since).toBeUndefined();
    expect(data.lastOkAt).toBeTruthy();
  });

  it('в disconnected — state/reason/since', () => {
    markDisconnected('ECONNRESET');
    const data = toStorageStateEventData(getStorageRuntimeState());
    expect(data.state).toBe('disconnected');
    expect(data.reason).toBe('ECONNRESET');
    expect(data.since).toBeTruthy();
  });
});
