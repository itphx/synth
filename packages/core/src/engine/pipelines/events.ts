/**
 * Публикация события `pipeline.updated` — **сущность пайплайна проекта
 * изменилась** (ADR-101 авторство × ADR-118 §4 × ADR-162, инвариант 27).
 *
 * ## Зачем единый шов
 *
 * Пайплайн проекта мутируют два контура: HTTP-роуты
 * (`server/routes/pipeline-project-routes.ts`) и встроенные тулы агента
 * (`engine/tools/pipeline-authoring.ts`, `engine/tools/pipeline-templates.ts`).
 * Если событие публикует только один путь, второй «молчит», и список
 * пайплайнов в левой панели показывает устаревший состав до перезагрузки
 * страницы. Поэтому публикация — здесь, один помощник на все пути.
 *
 * ## Контракт (ADR-162)
 *
 * - канал — **канал проекта** `project:<projectId>` (ADR-162): одна публикация
 *   на мутацию вместо копии в канал каждой сессии проекта (потолок
 *   `*_MAX_SESSIONS` снят — он терял часть сессий);
 * - прогоны сюда не относятся: `pipeline.run.*` — отдельные события
 *   инстансного канала (`engine/pipelines/engine.ts`, ADR-101 §2.12.3);
 * - payload минимальный — `{ pipelineId, projectId, action }`
 *   (`PipelineUpdatedEventData`): черновик спецификации, `vars` и граф узлов
 *   в событие не попадают;
 * - публикация — **только после успешной записи**: ошибки валидации, 404 и 409
 *   событие не порождают;
 * - хук **необязателен**: без шины помощник молча ничего не делает.
 */
import type { PipelineChangeAction, PipelineUpdatedEventData } from '@itphx/synth-shared';
import { projectEventChannel } from '@itphx/synth-shared';

/**
 * Минимальный контракт шины: достаточно публикации в канал.
 * `EventBus` (`events/bus.ts`) подходит структурно.
 */
export interface PipelineEventPublisherLike {
  publish(channel: string, type: 'pipeline.updated', data?: Record<string, unknown>): void;
}

/** Зависимости публикации события пайплайна (не заданы — событие не публикуется). */
export interface PipelineEventDeps {
  /** Шина событий сессий (ADR-009). */
  eventBus?: PipelineEventPublisherLike;
}

/** Что публикуем: проект-владелец, пайплайн и характер изменения. */
export interface PipelineUpdatedInput {
  /** Проект-владелец пайплайна. */
  projectId: string;
  /** Пайплайн, которого коснулась мутация. */
  pipelineId: string;
  /** Что произошло: `save`/`publish`/`delete`/`instantiate`. */
  action: PipelineChangeAction;
}

/**
 * Опубликовать `pipeline.updated` в канал проекта (ADR-162).
 *
 * Ошибка публикации не должна ломать операцию авторства: событие — побочный
 * сигнал, а мутация уже выполнена и подтверждена ответом.
 */
export async function publishPipelineUpdated(
  deps: PipelineEventDeps,
  input: PipelineUpdatedInput,
): Promise<void> {
  const { eventBus } = deps;
  if (!eventBus || !input.projectId || !input.pipelineId) return;

  const payload: PipelineUpdatedEventData = {
    pipelineId: input.pipelineId,
    projectId: input.projectId,
    action: input.action,
  };
  try {
    eventBus.publish(projectEventChannel(input.projectId), 'pipeline.updated', payload);
  } catch (err) {
    console.warn('[pipelines] не удалось опубликовать pipeline.updated:', err);
  }
}
