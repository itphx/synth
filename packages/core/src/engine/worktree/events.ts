/**
 * Публикация события `worktree.updated` (ADR-114 §6, ADR-162, `docs/WORKTREES.md` §6).
 *
 * Событие идёт в **существующую** шину (ADR-024) — новых транспортных
 * каналов не заводим. Адрес события — канал проекта `project:<projectId>`
 * (ADR-162): одна публикация на мутацию вместо копии в канал каждой сессии
 * проекта (раньше был потолок `*_MAX_SESSIONS`, не решавший задачу — часть
 * сессий не извещалась).
 *
 * Payload — `{ project_id, worktree_id?, action }` (`WorktreeUpdatedPayload`):
 * `action` позволяет UI отличить создание от удаления/привязки, не читая
 * инвентарь; `worktree_id` — конкретная запись (нет — для prune/sweep).
 *
 * Дополнительно публикуется `fs.changed { project_id, scope: 'all' }`:
 * создание/удаление worktree меняет структуру каталогов на диске, поэтому
 * дерево Files и открытые редакторы должны перечитать рабочее дерево.
 */
import type { WorktreeUpdatedPayload } from '@itphx/synth-shared';
import { projectEventChannel } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';

/** Зависимости публикации события worktree. */
export interface WorktreeEventDeps {
  /** Шина событий сессий (ADR-009). */
  eventBus: EventBus;
}

/** Что публикуем: проект, запись (если есть) и характер изменения. */
export interface WorktreeUpdatedInput {
  /** Проект-владелец инвентаря. */
  projectId: string;
  /** Id записи worktree (не задан — изменение по проекту целиком, prune/sweep). */
  worktreeId?: string;
  /** Что произошло: `created`/`removed`/`pruned`/`attached`/`detached`. */
  action: WorktreeUpdatedPayload['action'];
}

/**
 * Опубликовать `worktree.updated` и `fs.changed` в канал проекта (ADR-162).
 *
 * Ровно одна публикация каждого типа на мутацию — без цикла по сессиям.
 */
export async function publishWorktreeUpdated(
  deps: WorktreeEventDeps,
  input: WorktreeUpdatedInput,
): Promise<void> {
  if (!input.projectId) return;
  const channel = projectEventChannel(input.projectId);
  const payload: WorktreeUpdatedPayload = {
    project_id: input.projectId,
    ...(input.worktreeId !== undefined ? { worktree_id: input.worktreeId } : {}),
    action: input.action,
  };
  deps.eventBus.publish(channel, 'worktree.updated', payload);
  // Инвалидация дерева Files: структура каталогов изменилась.
  deps.eventBus.publish(channel, 'fs.changed', {
    project_id: input.projectId,
    scope: 'all',
  });
}
