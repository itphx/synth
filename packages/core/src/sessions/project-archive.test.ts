/**
 * PROP-154 (Ф4): каскад архивации проекта.
 *
 * Тесты закрепляют три правила решения владельца:
 *  1. архив проекта гасит **все** его сессии (иначе «архив проекта» —
 *     полузамороженное состояние: проект read-only, а сессии пишут);
 *  2. разархивация проекта поднимает **только** каскадно погашенные
 *     (`archivedByProject === true`) — ручной архив остаётся архивом;
 *  3. ошибка на одной сессии не прерывает остальные (собирается в `failed`).
 *
 * Часть тестов идёт через живой `SessionManager` на файловом хранилище: маркер
 * живёт в мете как обычное поле, и проверять его надо на настоящей записи, а не
 * на моке (мок не поймал бы потерю поля в сериализации).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@itphx/synth-shared';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from './manager.js';
import {
  archiveProjectSessions,
  unarchiveProjectSessions,
} from './project-archive.js';
import type { ProjectSessionsArchiveDeps } from './project-archive.js';

/** Сессия-заготовка для мок-зависимостей (нужны только id/archivedAt/маркер). */
function fakeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    messages: [],
    pendingMessages: [],
    status: {},
    settings: {},
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    ...overrides,
  } as Session;
}

describe('каскад архивации проекта: чистые зависимости', () => {
  it('archive: архивные не переписываются (ручной архив не присваивается каскаду)', async () => {
    const calls: Array<{ id: string; archivedByProject?: boolean }> = [];
    const deps: ProjectSessionsArchiveDeps = {
      listSessions: async () => [
        fakeSession('active-1'),
        fakeSession('manual', { archivedAt: '2026-02-01T00:00:00.000Z' }),
        fakeSession('active-2'),
      ],
      archiveSession: async (id, options) => {
        calls.push({ id, ...(options ?? {}) });
        return fakeSession(id, { archivedAt: '2026-03-01T00:00:00.000Z' });
      },
      unarchiveSession: async (id) => fakeSession(id),
    };

    const result = await archiveProjectSessions(deps, 'p1');

    expect(result.archived).toEqual(['active-1', 'active-2']);
    expect(result.failed).toEqual([]);
    // Ручной архив в каскад не попал — его маркер остаётся прежним.
    expect(calls.map((c) => c.id)).toEqual(['active-1', 'active-2']);
    expect(calls.every((c) => c.archivedByProject === true)).toBe(true);
  });

  it('archive: сбой одной сессии не прерывает каскад (failed, остальные обработаны)', async () => {
    const archived: string[] = [];
    const deps: ProjectSessionsArchiveDeps = {
      listSessions: async () => [fakeSession('a'), fakeSession('broken'), fakeSession('c')],
      archiveSession: async (id) => {
        if (id === 'broken') throw new Error('диск недоступен');
        archived.push(id);
        return fakeSession(id, { archivedAt: '2026-03-01T00:00:00.000Z' });
      },
      unarchiveSession: async (id) => fakeSession(id),
    };

    const result = await archiveProjectSessions(deps, 'p1');

    expect(archived).toEqual(['a', 'c']);
    expect(result.archived).toEqual(['a', 'c']);
    expect(result.failed).toEqual([{ id: 'broken', error: 'диск недоступен' }]);
  });

  it('unarchive: поднимаются только каскадные (маркер true + архив)', async () => {
    const restored: string[] = [];
    const deps: ProjectSessionsArchiveDeps = {
      listSessions: async () => [
        fakeSession('cascade', { archivedAt: '2026-03-01T00:00:00.000Z', archivedByProject: true }),
        fakeSession('manual', { archivedAt: '2026-02-01T00:00:00.000Z' }),
        fakeSession('active'),
        // Маркер есть, но архив уже снят — трогать нечего (идемпотентность пути).
        fakeSession('already-active', { archivedByProject: true }),
      ],
      archiveSession: async (id) => fakeSession(id),
      unarchiveSession: async (id) => {
        restored.push(id);
        return fakeSession(id);
      },
    };

    const result = await unarchiveProjectSessions(deps, 'p1');

    expect(restored).toEqual(['cascade']);
    expect(result.restored).toEqual(['cascade']);
    expect(result.failed).toEqual([]);
  });

  it('unarchive: сбой одной сессии собирается в failed, остальные поднимаются', async () => {
    const deps: ProjectSessionsArchiveDeps = {
      listSessions: async () => [
        fakeSession('x', { archivedAt: '2026-03-01T00:00:00.000Z', archivedByProject: true }),
        fakeSession('y', { archivedAt: '2026-03-01T00:00:00.000Z', archivedByProject: true }),
      ],
      archiveSession: async (id) => fakeSession(id),
      unarchiveSession: async (id) => {
        if (id === 'x') throw new Error('boom');
        return fakeSession(id);
      },
    };

    const result = await unarchiveProjectSessions(deps, 'p1');

    expect(result.restored).toEqual(['y']);
    expect(result.failed).toEqual([{ id: 'x', error: 'boom' }]);
  });
});

describe('каскад на живом менеджере (файловое хранилище)', () => {
  let tmpDir: string | undefined;

  afterEach(async () => {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  async function makeManager(): Promise<SessionManager> {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-project-archive-'));
    return new SessionManager(new FileStore({ dataDir: tmpDir }));
  }

  it('архив проекта → все сессии архивные; маркер только у каскадных; разархивация возвращает каскадные', async () => {
    const manager = await makeManager();
    const projectId = 'proj-1';
    const active1 = await manager.createSession({ title: 'active-1', userId: 'u', projectId });
    const active2 = await manager.createSession({ title: 'active-2', userId: 'u', projectId });
    const manual = await manager.createSession({ title: 'manual', userId: 'u', projectId });
    // Саб-агентская сессия — часть дерева проекта: каскад её тоже гасит.
    const child = await manager.createSession({
      title: 'child',
      userId: 'u',
      projectId,
      sessionOrigin: 'subagent',
      parentId: active1.id,
    });

    // Ручной архив — до архивации проекта (маркер не выставляется).
    await manager.archiveSession(manual.id);

    const archived = await archiveProjectSessions(manager, projectId);
    expect(archived.failed).toEqual([]);
    expect(archived.archived.sort()).toEqual([active1.id, active2.id, child.id].sort());

    for (const id of [active1.id, active2.id, manual.id, child.id]) {
      const meta = await manager.getSessionMeta(id);
      expect(meta?.archivedAt, id).toBeTruthy();
    }
    // Маркер: только у каскадных. Ручной архив остаётся «не каскадным».
    expect((await manager.getSessionMeta(active1.id))?.archivedByProject).toBe(true);
    expect((await manager.getSessionMeta(active2.id))?.archivedByProject).toBe(true);
    expect((await manager.getSessionMeta(child.id))?.archivedByProject).toBe(true);
    expect((await manager.getSessionMeta(manual.id))?.archivedByProject).toBeUndefined();

    const restored = await unarchiveProjectSessions(manager, projectId);
    expect(restored.failed).toEqual([]);
    expect(restored.restored.sort()).toEqual([active1.id, active2.id, child.id].sort());

    for (const id of [active1.id, active2.id, child.id]) {
      const meta = await manager.getSessionMeta(id);
      expect(meta?.archivedAt, id).toBeUndefined();
      // Маркер снимается вместе с `archivedAt` — состояние, а не история.
      expect(meta?.archivedByProject, id).toBeUndefined();
    }
    // Ручной архив просыпается только руками.
    expect((await manager.getSessionMeta(manual.id))?.archivedAt).toBeTruthy();
  });

  it('повторный каскад идемпотентен: уже архивные не переписываются', async () => {
    const manager = await makeManager();
    const projectId = 'proj-2';
    const session = await manager.createSession({ title: 's', userId: 'u', projectId });

    expect((await archiveProjectSessions(manager, projectId)).archived).toEqual([session.id]);
    const archivedAt = (await manager.getSessionMeta(session.id))?.archivedAt;

    const second = await archiveProjectSessions(manager, projectId);
    expect(second.archived).toEqual([]);
    // Время архивации не перезаписано (мутация в no-op ветке не выполняется).
    expect((await manager.getSessionMeta(session.id))?.archivedAt).toBe(archivedAt);
  });
});
