// PROP-165: ступенчатая компактность тулбара композера.
//
// Ступени: normal → narrow (переключатель режима без подписей) → compact
// (и селекторы компактные). Ступень выбирается по фактическому замеру тулбара:
// естественная ширина содержимого сравнивается с доступной. Замеры на уже
// посещённых ступенях запоминаются, чтобы опускать ступень только когда на
// нижней ступени содержимое точно помещается (иначе цикл «опустил → не влезло →
// поднял»).

export type ComposerDensity = 'normal' | 'narrow' | 'compact'

/**
 * Запас (px), чтобы ступень переключалась немного раньше предельного значения:
 * иначе на границе тулбар успевает перенестись на вторую строку (доли пикселя
 * субпиксельной раскладки/округлений, скругления и gap).
 */
export const COMPOSER_DENSITY_SAFETY_PX = 12

/** Помещается ли содержимое с учётом запаса. */
export function composerContentFits(contentW: number, availW: number): boolean {
  return contentW + COMPOSER_DENSITY_SAFETY_PX <= availW
}

/**
 * Естественная ширина содержимого тулбара: левая группа + промежуток +
 * действия (сумма ширин детей + промежутки + padding). Не зависит от
 * `justify-between` и переноса строк — в отличие от расстояния между крайними
 * элементами, которое всегда равно доступной ширине.
 */
export function measureToolbarContent(toolbar: HTMLElement): number {
  const left = toolbar.children[0] as HTMLElement | undefined
  const actions = toolbar.children[1] as HTMLElement | undefined
  if (!left || !actions) return 0
  const toolbarGap = parseFloat(getComputedStyle(toolbar).columnGap) || 0
  const actionsStyle = getComputedStyle(actions)
  const actionsGap = parseFloat(actionsStyle.columnGap) || 0
  const actionsPad =
    (parseFloat(actionsStyle.paddingLeft) || 0) + (parseFloat(actionsStyle.paddingRight) || 0)
  const kids = Array.from(actions.children) as HTMLElement[]
  let actionsW = actionsPad
  for (const k of kids) actionsW += k.getBoundingClientRect().width
  actionsW += actionsGap * Math.max(0, kids.length - 1)
  return left.getBoundingClientRect().width + toolbarGap + actionsW
}

/**
 * Следующая ступень по замеру:
 * - содержимое не помещается с запасом — поднимаем ступень;
 * - помещается — опускаем на одну, если на нижней ступени тоже помещается
 *   (замер там уже был) или она ещё не замерялась (пробуем и запоминаем).
 */
export function nextComposerDensity(
  current: ComposerDensity,
  contentW: number,
  availW: number,
  contentByLevel: Partial<Record<ComposerDensity, number>>,
): ComposerDensity {
  if (!composerContentFits(contentW, availW)) {
    return current === 'normal' ? 'narrow' : 'compact'
  }
  const lower: ComposerDensity | null =
    current === 'compact' ? 'narrow' : current === 'narrow' ? 'normal' : null
  if (!lower) return current
  const lowerW = contentByLevel[lower]
  if (lowerW === undefined || composerContentFits(lowerW, availW)) return lower
  return current
}
