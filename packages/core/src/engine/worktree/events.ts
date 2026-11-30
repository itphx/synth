/**
 * Публикация события `worktree.updated` (ADR-114 §6, `docs/WORKTREES.md` §6).
 *
 * Событие идёт в **существующую** шину сессий (ADR-024) — новых транспортных
 * каналов не заводим. Канал у события — **каждой сессии проекта**: инвентарь
 * worktree — ресурс проекта, а не одной сессии, поэтому подписчики других
 * сессий того же проекта тоже должны увидеть изменение.
 *
 * Payload — `{ project_id, worktree_id?, action }` (`WorktreeUpdatedPayload`):
 * `action` позволяет UI отличить создание от удаления/привязки, не читая
 * инвентарь; `worktree_id` — конкретная запись (нет — для prune/sweep).
 *
 * Дополнительно публикуется `fs.changed { scope: 'all' }`: создание/удаление
 * worktree меняет структуру каталогов на диске, поэтому дерево Files и
 * открытые редакторы должны перечитать рабочее дерево (ADR-089/ADR-024).
 *
 * Направление зависимостей — как у соседних модулей: хелпер знает только
 * **шину** и **источник сессий** (структурный интерфейс), а не `SessionManager`
 * целиком. Так его можно вызвать из deps, из HTTP-роутов и из тестов.
 */
import type { Session, WorktreeUpdatedPayload } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';

/**
 * Предел числа сессий, которым публикуется событие.
 *
 * Событие — сигнал «перечитай инвентарь», а не поток данных: 200 каналов
 * достаточно для любого реального проекта, а перебор не даёт заблокировать
 * публикацию на проекте с тысячами сессий.
 */
export const WORKTREE_EVENT_MAX_SESSIONS = 200;

/**
 * Источник сессий проекта — структурно совместим с `SessionManager`
 * (`listSessions({ projectId }, { includeArchived: true })`).
 *
 * Второй параметр объявлен намеренно: без него нельзя попросить архивные
 * сессии, а канал события — **каждая** сессия проекта (см. `publishWorktreeUpdated`).
 */
export interface WorktreeEventSessionSource {
  listSessions(
    filter?: { projectId?: string; userId?: string },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]>;
}

/** Зависимости публикации события worktree. */
export interface WorktreeEventDeps {
  /** Шина событий сессий (ADR-009). */
  eventBus: EventBus;
  /** Источник сессий проекта (обычно `SessionManager`). */
  sessionStore: WorktreeEventSessionSource;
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
 * Опубликовать `worktree.updated` в каналы сессий проекта + `fs.changed`.
 *
 * Проект без сессий — молча ничего (нечего инвалидировать: подписчиков нет).
 * Ошибка чтения сессий не должна ломать операцию worktree: событие — побочный
 * сигнал, поэтому ошибка глушится (операция уже выполнена успешно).
 */
export async function publishWorktreeUpdated(
  deps: WorktreeEventDeps,
  input: WorktreeUpdatedInput,
): Promise<void> {
  let sessions: Session[];
  try {
    // `includeArchived: true` — канал события это **каждая** сессия проекта,
    // включая архивные: инвентарь worktree читается и у архивного проекта
    // (инвариант 37), а он — ресурс проекта, не одной сессии (ADR-114 §6),
    // поэтому подписчики архивной сессии должны увидеть изменение так же, как
    // активной (инвариант 27). Без флага менеджер скрывал архивные сессии из
    // списка по умолчанию, и канал молчал до перезагрузки страницы.
    sessions = await deps.sessionStore.listSessions(
      { projectId: input.projectId },
      { includeArchived: true },
    );
  } catch {
    return;
  }
  const payload: WorktreeUpdatedPayload = {
    project_id: input.projectId,
    ...(input.worktreeId !== undefined ? { worktree_id: input.worktreeId } : {}),
    action: input.action,
  };
  for (const session of sessions.slice(0, WORKTREE_EVENT_MAX_SESSIONS)) {
    deps.eventBus.publish(session.id, 'worktree.updated', payload);
    // Инвалидация дерева Files: структура каталогов изменилась.
    deps.eventBus.publish(session.id, 'fs.changed', { scope: 'all' });
  }
}
