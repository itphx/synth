/**
 * ADR-162: проектное событие публикуется **один раз** в канал проекта
 * `project:<id>` (не копией в канал каждой сессии проекта).
 */
import { describe, it, expect } from 'vitest';
import type { BusEvent } from '@itphx/synth-shared';
import { projectEventChannel } from '@itphx/synth-shared';
import { publishProjectChanged, publishProjectFsChanged, publishProjectUpdated } from './events.js';
import { EventBus } from '../../events/bus.js';

interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

function collect(eventBus: EventBus, channels: string[]): ChannelEvent[] {
  const received: ChannelEvent[] = [];
  for (const channel of channels) {
    eventBus.subscribe(channel, (event) => {
      received.push({ channel, event });
    });
  }
  return received;
}

describe('publishProjectUpdated (ADR-162)', () => {
  it('публикует ровно одно project.updated в канал проекта с минимальным payload', async () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p1'), 'session-a', 'session-b']);

    await publishProjectUpdated({ eventBus }, 'p1', 'log');

    expect(received).toHaveLength(1);
    expect(received[0]!.channel).toBe('project:p1');
    expect(received[0]!.event.type).toBe('project.updated');
    expect(received[0]!.event.data).toEqual({ project_id: 'p1', kind: 'log' });
    // Сессионные каналы не затрагиваются.
    expect(received.some((e) => e.channel !== 'project:p1')).toBe(false);
  });

  it('kind=invariants: тот же канал проекта', async () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p2')]);
    await publishProjectUpdated({ eventBus }, 'p2', 'invariants');
    expect(received).toHaveLength(1);
    expect(received[0]!.event.data).toEqual({ project_id: 'p2', kind: 'invariants' });
  });

  it('без шины/проекта — no-op', async () => {
    await expect(publishProjectUpdated({}, 'p1', 'log')).resolves.toBeUndefined();
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p1')]);
    await publishProjectUpdated({ eventBus }, '', 'log');
    expect(received).toHaveLength(0);
  });
});

describe('publishProjectChanged (ADR-162)', () => {
  it('project.updated с kind в канал проекта', () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p1'), 's1']);
    publishProjectChanged(eventBus, 'p1', 'archive');
    expect(received).toHaveLength(1);
    expect(received[0]!.channel).toBe('project:p1');
    expect(received[0]!.event.type).toBe('project.updated');
    expect(received[0]!.event.data).toEqual({ project_id: 'p1', kind: 'archive' });
  });

  it('deleted → project.deleted в канал проекта', () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p1')]);
    publishProjectChanged(eventBus, 'p1', 'deleted');
    expect(received).toHaveLength(1);
    expect(received[0]!.event.type).toBe('project.deleted');
    expect(received[0]!.event.data).toEqual({ project_id: 'p1', kind: 'deleted' });
  });

  it('без шины — no-op', () => {
    expect(() => publishProjectChanged(undefined, 'p1', 'updated')).not.toThrow();
  });
});

describe('publishProjectFsChanged (ADR-162)', () => {
  it('публикует fs.changed в канал проекта с полями payload и source:"http"', () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p1'), 's1']);
    publishProjectFsChanged(eventBus, 'p1', {
      scope: 'file',
      paths: ['a.txt'],
      op: 'write',
    });
    expect(received).toHaveLength(1);
    expect(received[0]!.channel).toBe('project:p1');
    expect(received[0]!.event.type).toBe('fs.changed');
    expect(received[0]!.event.data).toEqual({
      project_id: 'p1',
      scope: 'file',
      paths: ['a.txt'],
      op: 'write',
      source: 'http',
    });
  });

  it('move-изменение несёт from/to', () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, [projectEventChannel('p1')]);
    publishProjectFsChanged(eventBus, 'p1', { scope: 'file', op: 'move', from: 'a', to: 'b' });
    expect(received[0]!.event.data).toEqual({
      project_id: 'p1',
      scope: 'file',
      op: 'move',
      from: 'a',
      to: 'b',
      source: 'http',
    });
  });

  it('сессия без проекта: fs.changed в канал сессии с session_id и project_id:null', () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, ['s-noproj', projectEventChannel('p1')]);
    publishProjectFsChanged(eventBus, null, {
      scope: 'file',
      paths: ['a.txt'],
      op: 'write',
      sessionId: 's-noproj',
    });
    expect(received).toHaveLength(1);
    expect(received[0]!.channel).toBe('s-noproj');
    expect(received[0]!.event.type).toBe('fs.changed');
    expect(received[0]!.event.data).toEqual({
      project_id: null,
      session_id: 's-noproj',
      scope: 'file',
      paths: ['a.txt'],
      op: 'write',
      source: 'http',
    });
  });

  it('без проекта и без sessionId — адресовать некому (no-op)', () => {
    const eventBus = new EventBus();
    const received = collect(eventBus, ['s1', projectEventChannel('p1')]);
    publishProjectFsChanged(eventBus, null, { scope: 'all' });
    expect(received).toHaveLength(0);
  });
});
