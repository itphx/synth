/**
 * Подпись модели для человека: видимое имя и техническое имя.
 *
 * `ModelConfig.name` — **идентификатор модели у провайдера**: он уходит на
 * провод (в тело LLM-запроса) и меняться не может. «Имя для человека» —
 * отдельное поле `displayName` (`ModelConfig.displayName`): переименовать
 * модель в интерфейсе, не меняя провод, иначе невозможно.
 *
 * Правило одно на весь UI (композер, селекторы настроек, статистика, шапка
 * реплики): показываем `displayName`, если он задан, иначе `name`; техническое
 * имя — в подсказке, и только когда оно отличается от видимого (иначе тултип
 * дублировал бы подпись).
 */

/** Минимум, нужный для подписи: техническое имя и необязательное видимое. */
export interface ModelLabelSource {
  name: string
  displayName?: string | null
}

/** Видимое имя модели: `displayName` (обрезанный), иначе техническое `name`. */
export function modelVisibleName(model: ModelLabelSource | null | undefined): string {
  if (!model) return ''
  const display = (model.displayName ?? '').trim()
  return display !== '' ? display : model.name
}

/** Техническое имя модели (идентификатор у провайдера) — как есть. */
export function modelTechnicalName(model: ModelLabelSource | null | undefined): string {
  return model?.name ?? ''
}

/**
 * Задано ли видимое имя, отличное от технического.
 *
 * Только в этом случае в подсказке появляется строка с техническим именем:
 * если `displayName` пуст или совпадает с `name`, дублировать нечего.
 */
export function modelHasDistinctDisplayName(model: ModelLabelSource | null | undefined): boolean {
  if (!model) return false
  const display = (model.displayName ?? '').trim()
  return display !== '' && display !== model.name
}
