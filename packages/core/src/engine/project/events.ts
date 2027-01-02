/**
 * Публикация событий проектных данных (ADR-162, инвариант 27, PROP-054).
 *
 * `project.updated` с `kind` — журнал (`log`) и инварианты (`invariants`)
 * изменились: событие публикуется **один раз** в канал проекта
 * `project:<projectId>` (ADR-162). Раньше копия события уходила в канал
 * **каждой** сессии проекта — на проекте с сотнями сессий одна мутация
 * порождала сотни кадров и вешала UI.
 *
 * Прежде `project_log_write`/`project_invariants_write` события не публиковали
 * вовсе — другие клиенты узнавали о правке только при перезагрузке.
 */
import type { EventType } from '@itphx/synth-shared';
import { projectEventChannel } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';

/** Что изменилось в проекте (для `project.updated`). */
export type ProjectUpdateKind = 'log' | 'invariants' | 'updated';

/** Вид изменения проекта (как `ProjectChangeKind` фабрики проектов). */
export type ProjectChangeKindLike = 'updated' | 'deleted' | 'access' | 'archive' | 'unarchive';

/** Зависимости публикации (не заданы — событие не публикуется). */
export interface ProjectEventDeps {
  eventBus?: EventBus;
}

/** Минимальный контракт шины (структурно совместим с `EventBus`). */
export interface ProjectEventPublisherLike {
  publish(channel: string, type: EventType, data?: Record<string, unknown>): void;
}

/** Изменение workspace для `publishProjectFsChanged` (форма HTTP `onFsChanged`). */
export interface ProjectFsChangedInput {
  scope: 'file' | 'all';
  paths?: string[];
  op?: 'write' | 'delete' | 'mkdir' | 'move';
  from?: string;
  to?: string;
  /**
   * Сессия, в рабочем каталоге которой (worktree, ADR-114) произошла мутация:
   * добавляется в payload как `session_id` (UI-диспетчер разбирает его для
   * live-хвоста «Файлы»). Не задан — payload как прежде.
   */
  sessionId?: string;
}

/**
 * Опубликовать `project.updated` один раз в канал проекта (ADR-162).
 *
 * Ошибки не пробрасываются: неудача уведомления не должна ломать уже
 * выполненную мутацию.
 */
export async function publishProjectUpdated(
  deps: ProjectEventDeps,
  projectId: string,
  kind: ProjectUpdateKind,
): Promise<void> {
  const { eventBus } = deps;
  if (!eventBus || !projectId) return;
  try {
    eventBus.publish(projectEventChannel(projectId), 'project.updated', {
      project_id: projectId,
      kind,
    });
  } catch (err) {
    console.warn('[project] не удалось опубликовать project.updated:', err);
  }
}

/**
 * Опубликовать `project.updated`/`project.deleted` в канал проекта (ADR-162).
 *
 * Одна публикация на мутацию вместо цикла по сессиям проекта. `deleted`
 * публикуется **до** удаления — пока канал ещё адресуем.
 */
export function publishProjectChanged(
  eventBus: ProjectEventPublisherLike | undefined,
  projectId: string,
  kind: ProjectChangeKindLike,
): void {
  if (!eventBus || !projectId) return;
  eventBus.publish(
    projectEventChannel(projectId),
    kind === 'deleted' ? 'project.deleted' : 'project.updated',
    { project_id: projectId, kind },
  );
}

/**
 * Опубликовать `fs.changed` от HTTP-мутации workspace (ADR-162). Payload — тот
 * же, что у мутирующих тулов, `source: 'http'`.
 *
 * Адрес зависит от скоупа сущности (ADR-162, ADR-114): проект — канал проекта
 * `project:<id>` (один адрес на все клиенты проекта); сессия без проекта
 * (`projectId === null`) — канал сессии, как публикация движка (`publishFsChange`).
 * Без проекта и без `sessionId` адресовать некому — no-op.
 */
export function publishProjectFsChanged(
  eventBus: ProjectEventPublisherLike | undefined,
  projectId: string | null,
  change: ProjectFsChangedInput,
): void {
  if (!eventBus) return;
  const channel = projectId ? projectEventChannel(projectId) : change.sessionId;
  if (!channel) return;
  eventBus.publish(channel, 'fs.changed', {
    project_id: projectId,
    ...(change.sessionId ? { session_id: change.sessionId } : {}),
    scope: change.scope,
    ...(change.paths ? { paths: change.paths } : {}),
    ...(change.op ? { op: change.op } : {}),
    ...(change.from ? { from: change.from } : {}),
    ...(change.to ? { to: change.to } : {}),
    source: 'http',
  });
}
