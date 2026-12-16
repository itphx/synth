/**
 * Тесты публикации события `pipeline.updated` — **сущность пайплайна проекта
 * изменилась** (ADR-101 авторство × ADR-118 × ADR-162, инвариант 27).
 *
 * Событие идёт **одной публикацией** в канал проекта `project:<projectId>`
 * (ADR-162) вместо копии в канал каждой сессии проекта. Payload —
 * `{ pipelineId, projectId, action }`: спецификация в событие не попадает.
 */
import { describe, it, expect } from 'vitest';
import { projectEventChannel } from '@itphx/synth-shared';
import { publishPipelineUpdated } from './events.js';
import type { PipelineEventDeps } from './events.js';

/** Мок шины: видно, что и в какой канал опубликовано. */
function makeBus() {
  const published: Array<{ channel: string; type: string; data: Record<string, unknown> }> = [];
  const eventBus = {
    publish(channel: string, type: string, data: Record<string, unknown> = {}) {
      published.push({ channel, type, data });
    },
  } as unknown as PipelineEventDeps['eventBus'];
  return { eventBus, published };
}

describe('publishPipelineUpdated (ADR-101 × ADR-162)', () => {
  it('публикует ровно одно pipeline.updated в канал проекта', async () => {
    const { eventBus, published } = makeBus();

    await publishPipelineUpdated(
      { eventBus },
      { projectId: 'prj-1', pipelineId: 'pl_1', action: 'save' },
    );

    expect(published).toHaveLength(1);
    expect(published[0]!.type).toBe('pipeline.updated');
    expect(published[0]!.channel).toBe(projectEventChannel('prj-1'));
    expect(published[0]!.data).toEqual({
      pipelineId: 'pl_1',
      projectId: 'prj-1',
      action: 'save',
    });
  });

  it('payload не несёт спецификации: только id и вид мутации', async () => {
    const { eventBus, published } = makeBus();
    await publishPipelineUpdated(
      { eventBus },
      { projectId: 'prj-1', pipelineId: 'pl_1', action: 'publish' },
    );

    expect(Object.keys(published[0]?.data ?? {}).sort()).toEqual([
      'action',
      'pipelineId',
      'projectId',
    ]);
  });

  it('без шины/проекта/пайплайна — no-op', async () => {
    const { eventBus, published } = makeBus();
    await expect(
      publishPipelineUpdated({}, { projectId: 'prj-1', pipelineId: 'pl_1', action: 'save' }),
    ).resolves.toBeUndefined();
    await expect(
      publishPipelineUpdated({ eventBus }, { projectId: '', pipelineId: 'pl_1', action: 'save' }),
    ).resolves.toBeUndefined();
    await expect(
      publishPipelineUpdated({ eventBus }, { projectId: 'prj-1', pipelineId: '', action: 'save' }),
    ).resolves.toBeUndefined();
    expect(published).toHaveLength(0);
  });
});
