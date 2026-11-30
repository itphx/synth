/**
 * A2 «Живой обрыв связи с БД»: событие шины `storage.state`.
 *
 * Проверяется контракт шва `events/storage-events.ts`:
 * - публикация приходит в **инстансный** канал (`publishInstance`), только на
 *   смену состояния (дедуп ниже, в `storage-runtime-state`), payload совпадает
 *   с текущим снимком;
 * - без шины (`bus` не задан) — no-op, падений нет;
 * - отписка прекращает публикации.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { attachStorageStateEvents, publishStorageState } from './storage-events.js';
import {
  getStorageRuntimeState,
  markConnected,
  markDisconnected,
  resetStorageRuntimeStateForTests,
} from '../storage/storage-runtime-state.js';

/** Минимальная шина: собирает инстансные публикации. */
function makeBus() {
  const published: Array<{ type: string; data: Record<string, unknown> }> = [];
  return {
    published,
    publishInstance(type: string, data?: Record<string, unknown>) {
      published.push({ type, data: data ?? {} });
    },
  };
}

describe('storage.state — публикация состояния связи', () => {
  beforeEach(() => {
    resetStorageRuntimeStateForTests();
  });

  afterEach(() => {
    resetStorageRuntimeStateForTests();
  });

  it('ok → disconnected → ok: две публикации с payload снимка', () => {
    const bus = makeBus();
    const detach = attachStorageStateEvents(bus);
    try {
      markDisconnected('ECONNRESET');
      markConnected();

      expect(bus.published).toHaveLength(2);
      expect(bus.published[0]).toMatchObject({
        type: 'storage.state',
        data: { state: 'disconnected', reason: 'ECONNRESET' },
      });
      expect(typeof bus.published[0]?.data.since).toBe('string');
      expect(bus.published[1]).toMatchObject({ type: 'storage.state', data: { state: 'ok' } });
    } finally {
      detach();
    }
  });

  it('повторный markDisconnected той же аварии не публикует событие', () => {
    const bus = makeBus();
    const detach = attachStorageStateEvents(bus);
    try {
      markDisconnected('ETIMEDOUT');
      markDisconnected('ETIMEDOUT');
      expect(bus.published).toHaveLength(1);
    } finally {
      detach();
    }
  });

  it('payload совпадает с getStorageRuntimeState()', () => {
    const bus = makeBus();
    const detach = attachStorageStateEvents(bus);
    try {
      markDisconnected('08P01');
      const snapshot = getStorageRuntimeState();
      expect(bus.published[0]?.data).toMatchObject({
        state: snapshot.state,
        reason: snapshot.reason,
        since: snapshot.since,
      });
    } finally {
      detach();
    }
  });

  it('без шины публикация и подписка — no-op', () => {
    expect(() => publishStorageState(undefined)).not.toThrow();
    const detach = attachStorageStateEvents(null);
    expect(() => markDisconnected('ECONNREFUSED')).not.toThrow();
    detach();
  });

  it('после отписки событий нет', () => {
    const bus = makeBus();
    const detach = attachStorageStateEvents(bus);
    markDisconnected('ECONNRESET');
    detach();
    markConnected();
    expect(bus.published).toHaveLength(1);
  });
});
