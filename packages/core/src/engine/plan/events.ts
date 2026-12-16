/**
 * Публикация событий плана проекта (ADR-118 §4, ADR-162, PROP-054).
 *
 * `plan.updated` — план изменился: событие публикуется **один раз** в канал
 * проекта `project:<projectId>` (ADR-162), payload — `{project_id, version}`.
 * Раньше копия уходила в канал каждой сессии проекта (на сотнях сессий —
 * сотни кадров на одну мутацию, подвисание UI).
 *
 * Публикация — **после** успешного сохранения (мутатор вернул записанный
 * проект): событие о несостоявшейся правке было бы ложью.
 */
import { projectEventChannel } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';

/** Зависимости публикации (не заданы — событие не публикуется). */
export interface PlanEventDeps {
  eventBus?: EventBus;
}

/**
 * Опубликовать `plan.updated` в канал проекта.
 *
 * Ошибки публикации **не** пробрасываются: неудача уведомления не должна
 * ломать уже выполненную мутацию.
 */
export async function publishPlanUpdated(
  deps: PlanEventDeps,
  projectId: string,
  version: number,
): Promise<void> {
  const { eventBus } = deps;
  if (!eventBus || !projectId) return;
  try {
    eventBus.publish(projectEventChannel(projectId), 'plan.updated', {
      project_id: projectId,
      version,
    });
  } catch (err) {
    console.warn('[plan] не удалось опубликовать plan.updated:', err);
  }
}
