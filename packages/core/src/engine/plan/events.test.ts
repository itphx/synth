/**
 * ADR-162: `plan.updated` публикуется **один раз** в канал проекта
 * `project:<id>` (не копией в канал каждой сессии проекта).
 */
import { describe, it, expect } from 'vitest';
import type { BusEvent } from '@itphx/synth-shared';
import { projectEventChannel } from '@itphx/synth-shared';
import { publishPlanUpdated } from './events.js';
import { EventBus } from '../../events/bus.js';

interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

describe('publishPlanUpdated (ADR-162)', () => {
  it('публикует ровно одно plan.updated в канал проекта с {project_id, version}', async () => {
    const eventBus = new EventBus();
    const received: ChannelEvent[] = [];
    for (const channel of [projectEventChannel('p1'), 'session-a', 'session-b']) {
      eventBus.subscribe(channel, (event) => received.push({ channel, event }));
    }

    await publishPlanUpdated({ eventBus }, 'p1', 7);

    expect(received).toHaveLength(1);
    expect(received[0]!.channel).toBe('project:p1');
    expect(received[0]!.event.type).toBe('plan.updated');
    expect(received[0]!.event.data).toEqual({ project_id: 'p1', version: 7 });
  });

  it('без шины/проекта — no-op', async () => {
    await expect(publishPlanUpdated({}, 'p1', 1)).resolves.toBeUndefined();
    const eventBus = new EventBus();
    const received: ChannelEvent[] = [];
    eventBus.subscribe(projectEventChannel('p1'), (event) => received.push({ channel: 'project:p1', event }));
    await publishPlanUpdated({ eventBus }, '', 1);
    expect(received).toHaveLength(0);
  });
});
