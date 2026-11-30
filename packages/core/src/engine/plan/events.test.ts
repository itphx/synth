/**
 * `plan.updated` идёт в канал **каждой** сессии проекта, включая архивную
 * (ADR-118 §4, PROP-054, инвариант 27).
 *
 * Дефект (тот же класс, что у `project.updated`): перечисление каналов шло через
 * `sessionManager.listSessions({ projectId })` — фильтр по умолчанию скрывает
 * архивные сессии. План архивного проекта **читается** (инвариант 37) и правится
 * (доска — не содержимое воркспейса), поэтому подписчики архивной сессии
 * оставались с устаревшей доской до перезагрузки страницы.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BusEvent } from '@itphx/synth-shared';
import { publishPlanUpdated } from './events.js';
import { EventBus } from '../../events/bus.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';

interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

describe('publishPlanUpdated: архивные сессии проекта получают событие', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let received: ChannelEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-plan-events-'));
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

  function channelsWith(projectId: string, version: number): string[] {
    return received
      .filter((e) => e.event.type === 'plan.updated'
        && e.event.data.project_id === projectId
        && e.event.data.version === version)
      .map((e) => e.channel)
      .sort();
  }

  it('активная и архивная сессии проекта — обе в списке адресатов', async () => {
    const active = await sessionManager.createSession({ title: 'активная', projectId: 'p1' });
    const archived = await sessionManager.createSession({ title: 'архивная', projectId: 'p1' });
    await sessionManager.archiveSession(archived.id);
    subscribe([active.id, archived.id]);

    await publishPlanUpdated({ eventBus, sessionManager }, 'p1', 7);

    expect(channelsWith('p1', 7)).toEqual([active.id, archived.id].sort());
  });

  it('только архивная сессия в проекте — событие всё равно уходит', async () => {
    const archived = await sessionManager.createSession({ title: 'архивная', projectId: 'p2' });
    await sessionManager.archiveSession(archived.id);
    subscribe([archived.id]);

    await publishPlanUpdated({ eventBus, sessionManager }, 'p2', 3);

    expect(channelsWith('p2', 3)).toEqual([archived.id]);
  });

  it('чужие каналы не затрагиваются: сессия другого проекта событие не получает', async () => {
    const mine = await sessionManager.createSession({ title: 'моя', projectId: 'p3' });
    const foreign = await sessionManager.createSession({ title: 'чужая', projectId: 'p4' });
    subscribe([mine.id, foreign.id]);

    await publishPlanUpdated({ eventBus, sessionManager }, 'p3', 1);

    expect(channelsWith('p3', 1)).toEqual([mine.id]);
    expect(received.filter((e) => e.channel === foreign.id)).toHaveLength(0);
  });
});
