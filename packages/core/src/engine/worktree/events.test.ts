/**
 * Тесты публикации события `worktree.updated` (ADR-114 §6, ADR-162).
 *
 * Событие идёт одним каналом — `project:<projectId>` (ADR-162): ровно одна
 * публикация `worktree.updated` и одна `fs.changed { project_id, scope: 'all' }`
 * на мутацию, без цикла по сессиям проекта.
 */
import { describe, it, expect } from 'vitest';
import { publishWorktreeUpdated } from './events.js';
import type { WorktreeEventDeps } from './events.js';

/** Мок шины: видно, что и в какой канал опубликовано. */
function makeBus() {
  const published: Array<{ channel: string; type: string; data: Record<string, unknown> }> = [];
  const eventBus = {
    publish(channel: string, type: string, data: Record<string, unknown> = {}) {
      published.push({ channel, type, data });
    },
  } as unknown as WorktreeEventDeps['eventBus'];
  return { eventBus, published };
}

describe('publishWorktreeUpdated (ADR-114 §6 × ADR-162)', () => {
  it('публикует worktree.updated и fs.changed в канал проекта (ровно по одному)', async () => {
    const { eventBus, published } = makeBus();

    await publishWorktreeUpdated({ eventBus }, { projectId: 'prj-1', action: 'created' });

    expect(published).toHaveLength(2);
    expect(published.every((p) => p.channel === 'project:prj-1')).toBe(true);
    expect(published.filter((p) => p.type === 'worktree.updated')).toHaveLength(1);
    expect(published.filter((p) => p.type === 'fs.changed')).toHaveLength(1);

    const updated = published.find((p) => p.type === 'worktree.updated')!;
    expect(updated.data).toEqual({ project_id: 'prj-1', action: 'created' });

    const fsChanged = published.find((p) => p.type === 'fs.changed')!;
    expect(fsChanged.data).toEqual({ project_id: 'prj-1', scope: 'all' });
  });

  it('payload несёт id записи и действие (UI отличает создание от привязки)', async () => {
    const { eventBus, published } = makeBus();

    await publishWorktreeUpdated({ eventBus }, {
      projectId: 'prj-1',
      worktreeId: 'wkt_abc',
      action: 'attached',
    });

    const updated = published.find((p) => p.type === 'worktree.updated')!;
    expect(updated.data).toEqual({
      project_id: 'prj-1',
      worktree_id: 'wkt_abc',
      action: 'attached',
    });
  });

  it('пустой projectId — ничего не публикуется', async () => {
    const { eventBus, published } = makeBus();
    await publishWorktreeUpdated({ eventBus }, { projectId: '', action: 'removed' });
    expect(published).toHaveLength(0);
  });
});
