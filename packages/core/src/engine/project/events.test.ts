/**
 * `project.updated` (kind `log`/`invariants`) идёт в канал **каждой** сессии
 * проекта, включая архивную (ADR-118 §4, инвариант 27).
 *
 * Дефект: перечисление каналов шло через `sessionManager.listSessions({ projectId })`
 * — фильтр по умолчанию скрывает архивные сессии. Для архивного проекта
 * (читаемого, инвариант 37) и для сессии, погашенной вручную при живом проекте,
 * список не содержал канал адресата → другие клиенты узнавали о правке журнала
 * и инвариантов только после перезагрузки.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BusEvent } from '@itphx/synth-shared';
import { publishProjectUpdated } from './events.js';
import { EventBus } from '../../events/bus.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';

interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

describe('publishProjectUpdated: архивные сессии проекта получают событие', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let received: ChannelEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-project-events-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    eventBus = new EventBus();
    received = [];
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function subscribe(sessionIds: string[]): void {
    for (const sessionId of sessionIds) {
      eventBus.subscribe(sessionId, (event) => {
        received.push({ channel: sessionId, event });
      });
    }
  }

  function channelsWith(kind: string, projectId: string): string[] {
    return received
      .filter((e) => e.event.type === 'project.updated'
        && e.event.data.project_id === projectId
        && e.event.data.kind === kind)
      .map((e) => e.channel)
      .sort();
  }

  it('активная и архивная сессии проекта — обе в списке адресатов (kind=log)', async () => {
    const active = await sessionManager.createSession({ title: 'активная', projectId: 'p1' });
    const archived = await sessionManager.createSession({ title: 'архивная', projectId: 'p1' });
    await sessionManager.archiveSession(archived.id);
    subscribe([active.id, archived.id]);

    await publishProjectUpdated({ eventBus, sessionManager }, 'p1', 'log');

    expect(channelsWith('log', 'p1')).toEqual([active.id, archived.id].sort());
  });

  it('kind=invariants: архивная сессия тоже получает событие', async () => {
    const archived = await sessionManager.createSession({ title: 'архивная', projectId: 'p2' });
    await sessionManager.archiveSession(archived.id);
    subscribe([archived.id]);

    await publishProjectUpdated({ eventBus, sessionManager }, 'p2', 'invariants');

    expect(channelsWith('invariants', 'p2')).toEqual([archived.id]);
  });

  it('чужие каналы не затрагиваются: сессия другого проекта событие не получает', async () => {
    const mine = await sessionManager.createSession({ title: 'моя', projectId: 'p3' });
    const foreign = await sessionManager.createSession({ title: 'чужая', projectId: 'p4' });
    subscribe([mine.id, foreign.id]);

    await publishProjectUpdated({ eventBus, sessionManager }, 'p3', 'log');

    expect(channelsWith('log', 'p3')).toEqual([mine.id]);
    expect(received.filter((e) => e.channel === foreign.id)).toHaveLength(0);
  });
});
