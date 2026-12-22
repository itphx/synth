/**
 * Standalone-правило доступа к сессии (`createSessionAccessPredicate` без
 * `canAccess`): «своя» сессия (`owner === userId`) доступна самому пользователю
 * — в гибриде локальный core получает то `local` (локальный вход), то UUID
 * серверного пользователя (вход на сервер), и данные бывают привязаны к обоим.
 * Плюс легаси-правила: владелец `local`/без владельца и UUID профиля `local`.
 */
import { describe, it, expect } from 'vitest';
import type { Session } from '@itphx/synth-shared';
import { createSessionAccessPredicate } from './session-access-guard.js';

const c = {} as never;

function session(ownerId: string | undefined, userId?: string): Session {
  return { id: 's1', ownerId, userId } as unknown as Session;
}

describe('createSessionAccessPredicate (standalone default)', () => {
  it('owner === userId (серверная личность в гибриде) → доступ', async () => {
    const predicate = createSessionAccessPredicate();
    const uuid = 'd414fefa-f0ee-470b-9b9f-c50017557d3e';
    expect(await predicate(session(uuid), c, uuid, 'read')).toBe(true);
    expect(await predicate(session(uuid), c, uuid, 'write')).toBe(true);
  });

  it('владелец local / без владельца → доступ (легаси)', async () => {
    const predicate = createSessionAccessPredicate();
    expect(await predicate(session('local'), c, 'local', 'read')).toBe(true);
    expect(await predicate(session(undefined), c, 'local', 'read')).toBe(true);
  });

  it('чужой владелец без участия проекта → отказ', async () => {
    const predicate = createSessionAccessPredicate();
    expect(await predicate(session('someone-else'), c, 'local', 'read')).toBe(false);
  });

  it('участие в проекте (resolveCanAccessExtra) — отдельный шов', async () => {
    const predicate = createSessionAccessPredicate({
      resolveCanAccessExtra: async (_s, _c, userId, access) => access === 'read' && userId === 'viewer-1',
    });
    expect(await predicate(session('someone-else'), c, 'viewer-1', 'read')).toBe(true);
    expect(await predicate(session('someone-else'), c, 'viewer-1', 'write')).toBe(false);
  });
});
