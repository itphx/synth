/**
 * Снимок лёгкого списка в `SessionManager` — single-flight + короткий TTL.
 *
 * Один экран/ход делает несколько листинговых вызовов подряд (`listSessions` →
 * `listActiveSessions`/`getChildren`/recovery), и каждый ранее читал метаданные
 * заново. Снимок слипает их, но обязан сбрасываться на любой мутации менеджера:
 * «запись → список» всегда видит новое состояние. Кэш — только для списков:
 * `getSession`/`getSessionMeta` читают хранилище каждый раз.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';

describe('SessionManager — снимок лёгкого списка', () => {
  let tmpDir: string;
  let store: FileStore;
  let manager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-list-snapshot-'));
    store = new FileStore({ dataDir: tmpDir });
    manager = new SessionManager(store);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('5 параллельных listSessions → один поход в хранилище', async () => {
    await manager.createSession({ title: 'a' });
    await manager.createSession({ title: 'b' });
    const spy = vi.spyOn(store, 'listLight');

    const results = await Promise.all([
      manager.listSessions(),
      manager.listSessions(),
      manager.listSessions(),
      manager.listSessions(),
      manager.listSessions(),
    ]);

    expect(spy).toHaveBeenCalledTimes(1);
    // Каждый вызов получил свой массив (снимок наружу не отдаётся по ссылке).
    expect(new Set(results.map((list) => list.length))).toEqual(new Set([2]));
    expect(results[0]).not.toBe(results[1]);
    expect(results[0]!.map((s) => s.id).sort()).toEqual(results[1]!.map((s) => s.id).sort());
  });

  it('createSession/deleteSession/mutateMeta инвалидируют снимок', async () => {
    const spy = vi.spyOn(store, 'listLight');

    await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(1);

    const created = await manager.createSession({ title: 'новая' });
    const afterCreate = await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(afterCreate.map((s) => s.id)).toContain(created.id);

    await manager.mutateMeta(created.id, (meta) => {
      meta.title = 'переименована';
    });
    const afterMutate = await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(afterMutate.find((s) => s.id === created.id)?.title).toBe('переименована');

    await manager.deleteSession(created.id);
    const afterDelete = await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(4);
    expect(afterDelete.map((s) => s.id)).not.toContain(created.id);
  });

  it('архивация/разархивация сессии видны списку сразу', async () => {
    const session = await manager.createSession({ title: 'архивная' });
    const spy = vi.spyOn(store, 'listLight');

    expect((await manager.listSessions()).map((s) => s.id)).toEqual([session.id]);

    await manager.archiveSession(session.id);
    // Архив скрыт по умолчанию, но снимок уже сброшен мутацией.
    expect(await manager.listSessions()).toEqual([]);
    expect((await manager.listSessions(undefined, { includeArchived: true })).map((s) => s.id))
      .toEqual([session.id]);

    await manager.unarchiveSession(session.id);
    expect((await manager.listSessions()).map((s) => s.id)).toEqual([session.id]);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('includeArchived не входит в ключ снимка (архив фильтруется после)', async () => {
    await manager.createSession({ title: 'активная' });
    const archived = await manager.createSession({ title: 'в архиве' });
    await manager.archiveSession(archived.id);

    const spy = vi.spyOn(store, 'listLight');
    const withArchived = await manager.listSessions(undefined, { includeArchived: true });
    const active = await manager.listSessions();

    expect(withArchived).toHaveLength(2);
    expect(active.map((s) => s.id)).not.toContain(archived.id);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('проектный фильтр и «все сессии» живут в разных снимках', async () => {
    await manager.createSession({ title: 'в проекте', projectId: 'p-1' });
    await manager.createSession({ title: 'без проекта' });
    const spy = vi.spyOn(store, 'listLight');

    expect((await manager.listSessions({ projectId: 'p-1' })).map((s) => s.title)).toEqual([
      'в проекте',
    ]);
    expect(await manager.listSessions({ projectId: 'p-1' })).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);

    expect(await manager.listSessions()).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('по истечении TTL снимок перечитывается', async () => {
    await manager.createSession({ title: 'ttl' });
    const spy = vi.spyOn(store, 'listLight');
    const start = new Date('2026-01-01T00:00:00.000Z').getTime();

    vi.useFakeTimers();
    vi.setSystemTime(start);
    await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 500);
    await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 1001);
    await manager.listSessions();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('getSession/getSessionMeta не кэшируются', async () => {
    const session = await manager.createSession({ title: 'читаемая' });
    const loadSpy = vi.spyOn(store, 'load');
    const metaSpy = vi.spyOn(store, 'loadMeta');

    await manager.getSession(session.id);
    await manager.getSession(session.id);
    await manager.getSessionMeta(session.id);
    await manager.getSessionMeta(session.id);

    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(metaSpy).toHaveBeenCalledTimes(2);
  });
});
