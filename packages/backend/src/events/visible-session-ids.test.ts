/**
 * Снимок подписок хаба: какие сессии видит пользователь (ADR-089/ADR-140).
 *
 * Инвариант 27 требует, чтобы мутация доходила до клиента событием, а событие
 * адресуется **каналу сессии**. Значит снимок подписок обязан включать
 * архивные сессии: клиент, подключившийся ПОСЛЕ архивации (в том числе
 * каскадной — архив проекта гасит все его сессии), иначе не подписан на их
 * каналы и пропускает `project.updated`/`session.updated` (дерево остаётся
 * устаревшим до перезагрузки).
 *
 * Тест падал бы без `{ includeArchived: true }`: фейк менеджера повторяет
 * контракт порта — по умолчанию архивные отфильтрованы.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Project, Session } from '@itphx/synth-shared';
import { listVisibleSessions } from './visible-session-ids.js';

/** Сессия минимальной формы: для снимка подписок нужен только id и архивность. */
function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    userId: 'u1',
    ownerId: 'u1',
    projectId: 'p1',
    messages: [],
    pendingMessages: [],
    settings: {},
    stickyNotes: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  } as unknown as Session;
}

/** Менеджер, повторяющий фильтрацию порта (архивные скрыты, если не просили). */
function makeSessionManager(all: Session[]) {
  return {
    listSessions: vi.fn(
      async (
        filter?: { userId?: string; projectIds?: string[] },
        options?: { includeArchived?: boolean },
      ) => {
        let result = all;
        if (filter?.projectIds) result = result.filter((s) => s.projectId && filter.projectIds!.includes(s.projectId));
        if (!options?.includeArchived) result = result.filter((s) => !s.archivedAt);
        return result;
      },
    ),
  };
}

const project = { id: 'p1', ownerId: 'u1', members: {}, name: 'p1' } as unknown as Project;

describe('listVisibleSessions: архивные сессии в снимке подписок', () => {
  it('архивная сессия видимого проекта попадает в подписки (иначе события её канала теряются)', async () => {
    const active = session('s-active');
    const archived = session('s-archived', { archivedAt: '2026-01-02T00:00:00.000Z' });
    const manager = makeSessionManager([active, archived]);
    const projectStore = { list: async () => [project] } as never;

    const sessions = await listVisibleSessions(manager as never, projectStore, { userId: 'u1' });

    expect(sessions.map((s: Session) => s.id).sort()).toEqual(['s-active', 's-archived']);
    // Форма вызова: флаг доходит до порта (без него менеджер отфильтрует архивные).
    expect(manager.listSessions).toHaveBeenCalledWith(
      { userId: 'u1', projectIds: ['p1'] },
      { includeArchived: true },
    );
  });

  it('без userId — пустой снимок (fail-closed), менеджер не дёргается', async () => {
    const manager = makeSessionManager([session('s1')]);
    const sessions = await listVisibleSessions(manager as never, { list: async () => [] } as never, { userId: '' });
    expect(sessions).toEqual([]);
    expect(manager.listSessions).not.toHaveBeenCalled();
  });
});
