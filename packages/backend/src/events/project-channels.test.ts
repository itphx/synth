/**
 * ADR-162: managed `EventHub` — подписка клиентов на каналы проектов
 * `project:<id>` (только видимые проекты), пересчёт при смене доступа,
 * догон по журналу и доставка all-клиенту через `subscribeAll` без дублей.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus, ProjectStore } from '@itphx/synth-core';
import type { SessionManager as SessionManagerType } from '@itphx/synth-core';
import type { BusEvent } from '@itphx/synth-shared';
import { ProjectRole, projectEventChannel } from '@itphx/synth-shared';
import { EventHub, type EventClient } from './hub.js';

function makeClient(userId = 'u1', allSessions = false) {
  const received: BusEvent[] = [];
  const client: EventClient = {
    userId,
    username: userId,
    ...(allSessions ? { allSessions: true } : {}),
    send: (event: BusEvent) => received.push(event),
  };
  return { client, received };
}

describe('EventHub — каналы проектов (ADR-162)', () => {
  let tmpDir: string;
  let projectStore: ProjectStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-hub-project-channels-'));
    projectStore = new ProjectStore({ dataDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeSessionManager(
    sessions: Array<{ id: string; projectId?: string; userId: string; ownerId: string }> = [],
  ) {
    return {
      listSessions: async (filter?: { userId?: string; projectIds?: string[] }) => {
        if (!filter) return sessions;
        return sessions.filter((s) =>
          filter.projectIds?.includes(s.projectId as string)
          || s.userId === filter.userId
          || s.ownerId === filter.userId,
        );
      },
      getSessionMeta: async (id: string) => sessions.find((s) => s.id === id) ?? null,
    } as unknown as SessionManagerType;
  }

  it('клиент подписан на канал видимого проекта и получает его событие один раз', async () => {
    const project = projectStore.create('Mine', 'u1');
    await projectStore.save(project);
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client, received } = makeClient('u1');
    await hub.registerClient(client);

    eventBus.publish(projectEventChannel(project.id), 'project.updated', {
      project_id: project.id,
      kind: 'log',
    });

    const hits = received.filter((e) => e.sessionId === projectEventChannel(project.id));
    expect(hits).toHaveLength(1);
    expect(hits[0]!.type).toBe('project.updated');
  });

  it('невидимый проект не доставляется', async () => {
    const foreign = projectStore.create('Foreign', 'owner');
    await projectStore.save(foreign);
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client, received } = makeClient('stranger');
    await hub.registerClient(client);

    eventBus.publish(projectEventChannel(foreign.id), 'project.updated', {
      project_id: foreign.id,
      kind: 'log',
    });

    expect(received.some((e) => e.sessionId === projectEventChannel(foreign.id))).toBe(false);
  });

  it('resync после смены доступа: подписка на канал проекта появляется и снимается', async () => {
    const project = projectStore.create('Shared', 'owner');
    await projectStore.save(project);
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client, received } = makeClient('stranger');
    await hub.registerClient(client);

    eventBus.publish(projectEventChannel(project.id), 'project.updated', {
      project_id: project.id,
      kind: 'log',
    });
    expect(received).toHaveLength(0);

    // Доступ открыт «всем пользователям» → пересчёт подписей клиентов.
    project.everyoneRole = ProjectRole.VIEWER;
    await projectStore.save(project);
    await hub.resyncAllClients();

    eventBus.publish(projectEventChannel(project.id), 'plan.updated', {
      project_id: project.id,
      version: 2,
    });
    expect(received.filter((e) => e.sessionId === projectEventChannel(project.id))).toHaveLength(1);

    // Доступ снят → пересчёт убирает подписку.
    project.everyoneRole = null;
    await projectStore.save(project);
    await hub.resyncAllClients();
    received.length = 0;

    eventBus.publish(projectEventChannel(project.id), 'plan.updated', {
      project_id: project.id,
      version: 3,
    });
    expect(received).toHaveLength(0);
  });

  it('replayForClient включает журнал подписанных проектных каналов', async () => {
    const project = projectStore.create('Mine', 'u1');
    await projectStore.save(project);
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client } = makeClient('u1');
    await hub.registerClient(client);

    eventBus.publish(projectEventChannel(project.id), 'project.updated', {
      project_id: project.id,
      kind: 'updated',
    });
    const event = hub.replayForClient(client, 0).find(
      (e) => e.sessionId === projectEventChannel(project.id),
    );
    expect(event).toBeDefined();
    expect(event!.type).toBe('project.updated');
    expect(hub.replayForClient(client, event!.eventSeq!)).toHaveLength(0);
  });

  it('all-клиент (subscribeAll) получает проектное событие без дублей', async () => {
    const project = projectStore.create('Mine', 'u1');
    await projectStore.save(project);
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client, received } = makeClient('u1', true);
    await hub.registerClient(client);

    eventBus.publish(projectEventChannel(project.id), 'project.updated', {
      project_id: project.id,
      kind: 'updated',
    });

    expect(received.filter((e) => e.sessionId === projectEventChannel(project.id))).toHaveLength(1);
    // Отдельной per-channel подписки у all-клиента нет.
    expect(eventBus.subscriberCount(projectEventChannel(project.id))).toBe(0);
  });

  it('subscribeToSession до-подписывает канал проекта сессии (сессия создана после connect)', async () => {
    const project = projectStore.create('Mine', 'u1');
    await projectStore.save(project);
    const eventBus = new EventBus();
    const sessionManager = makeSessionManager([
      { id: 's-new', projectId: project.id, userId: 'u1', ownerId: 'u1' },
    ]);
    const hub = new EventHub(eventBus, sessionManager, projectStore);
    const { client, received } = makeClient('u1');
    await hub.registerClient(client);

    await hub.subscribeToSession('u1', 's-new');

    eventBus.publish(projectEventChannel(project.id), 'project.updated', {
      project_id: project.id,
      kind: 'updated',
    });
    expect(received.some((e) => e.sessionId === projectEventChannel(project.id))).toBe(true);
  });

  it('subscribeToProject подписывает клиентов пользователя (идемпотентно)', async () => {
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client, received } = makeClient('u1');
    await hub.registerClient(client);

    hub.subscribeToProject('u1', 'prj-new');
    hub.subscribeToProject('u1', 'prj-new');

    eventBus.publish(projectEventChannel('prj-new'), 'project.updated', {
      project_id: 'prj-new',
      kind: 'updated',
    });
    expect(received.filter((e) => e.sessionId === projectEventChannel('prj-new'))).toHaveLength(1);
  });

  it('unregisterClient снимает подписку на канал проекта', async () => {
    const project = projectStore.create('Mine', 'u1');
    await projectStore.save(project);
    const eventBus = new EventBus();
    const hub = new EventHub(eventBus, makeSessionManager(), projectStore);
    const { client, received } = makeClient('u1');
    await hub.registerClient(client);
    hub.unregisterClient(client);

    eventBus.publish(projectEventChannel(project.id), 'project.updated', {
      project_id: project.id,
      kind: 'updated',
    });
    expect(received).toHaveLength(0);
  });
});
