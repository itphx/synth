/**
 * Публикация событий проектных данных (ADR-118 §4, инвариант 27, PROP-054).
 *
 * `project.updated` с `kind` — журнал (`log`) и инварианты (`invariants`)
 * изменились: событие идёт в каналы **всех сессий проекта** (инвентарь и
 * тексты — ресурс проекта, а не одной сессии), payload — `{project_id, kind}`.
 *
 * Прежде `project_log_write`/`project_invariants_write` события не публиковали
 * вовсе — другие клиенты узнавали о правке только при перезагрузке.
 */
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';

/** Что изменилось в проекте (для `project.updated`). */
export type ProjectUpdateKind = 'log' | 'invariants' | 'updated';

/** Зависимости публикации (не заданы — событие не публикуется). */
export interface ProjectEventDeps {
  eventBus?: EventBus;
  sessionManager?: SessionManager;
}

/**
 * Опубликовать `project.updated` в каналы всех сессий проекта.
 *
 * Ошибки не пробрасываются: неудача уведомления не должна ломать уже
 * выполненную мутацию.
 */
export async function publishProjectUpdated(
  deps: ProjectEventDeps,
  projectId: string,
  kind: ProjectUpdateKind,
): Promise<void> {
  const { eventBus, sessionManager } = deps;
  if (!eventBus || !sessionManager || !projectId) return;
  try {
    // `includeArchived: true` — событие идёт в канал **каждой** сессии проекта,
    // включая архивные: архивный проект читаем (инвариант 37), а журнал/инварианты
    // меняются и у него, поэтому подписчики архивной сессии должны узнать об
    // изменении так же, как активной (инвариант 27). Без флага менеджер скрывал
    // архивные сессии из списка по умолчанию, и канал молчал.
    const sessions = await sessionManager.listSessions({ projectId }, { includeArchived: true });
    for (const session of sessions) {
      eventBus.publish(session.id, 'project.updated', { project_id: projectId, kind });
    }
  } catch (err) {
    console.warn('[project] не удалось опубликовать project.updated:', err);
  }
}
