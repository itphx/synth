// chatStickToBottom: чистые правила «приклеен к низу» для ленты чата (ADR-118 §5).
//
// Почему отдельный модуль. Дробные размеры — норма, а не край: масштаб UI
// (`--chat-scale`/`--ui-scale`, 0.75…1.5) даёт нецелые `scrollHeight`,
// `clientHeight` и `scrollTop`, и сравнение «внизу?» с нулём/единицей врёт на
// 1–2px. Из-за этого включалась маска снизу (затенение) при фактически
// прокрученной вниз ленте, а автоскролл не доводил ленту до низа: `scrollTop`
// упирался в максимум, но проверка `scrollHeight - scrollTop - clientHeight`
// продолжала видеть «зазор».
//
// Поэтому допуски здесь — **именованные константы**, а «довести до низа» и
// «пересчитать затенение» — отдельные функции: ими пользуются и обработчик
// `scroll`, и `ResizeObserver` контента, и восстановление позиции. Правила
// проверяются обычным тестом (jsdom, без React) — `chatStickToBottom.test.ts`.

/**
 * Допуск сравнения позиции прокрутки (px): зазор меньше — считаем «вплотную».
 *
 * 2px покрывает дробные размеры масштаба UI (у элементов 0.75…1.5 размеры
 * приходят нецелыми, браузер отдаёт `scrollTop` с точностью до device-pixel) и
 * при этом заметно меньше высоты строки текста — «настоящий» отрыв человека от
 * низа порог не маскирует.
 */
export const SCROLL_EDGE_EPSILON = 2

/**
 * Допуск сверки **после** программной установки `scrollTop` (px).
 *
 * Браузер хранит `scrollTop` с точностью до device-pixel и клипует по своему
 * максимуму, поэтому присваивание «идеального» значения иногда оставляет
 * доли пикселя: расхождение больше этого допуска — доводим ещё раз.
 */
export const SCROLL_SNAP_EPSILON = 0.5

/** Метрики прокрутки контейнера (`HTMLElement` подходит структурно). */
export interface ScrollMetrics {
  scrollHeight: number
  clientHeight: number
  scrollTop: number
}

/** Признак затенения краёв ленты (`data-scroll-shadow`), `null` — не нужно. */
export type ScrollShadow = 'top-bottom' | 'top' | 'bottom' | null

/**
 * Фактический максимум прокрутки контейнера.
 *
 * Именно `scrollHeight - clientHeight`, а не `scrollHeight`: присваивание
 * `scrollTop = scrollHeight` браузер клипует сам, но при дробных размерах между
 * клипом и нашим «идеалом» остаётся зазор — и лента не доходит до низа.
 */
export function scrollMax(el: ScrollMetrics): number {
  return Math.max(0, el.scrollHeight - el.clientHeight)
}

/** Зазор до низа (px): `0` — вплотную, `> 0` — недокручено. */
export function scrollGap(el: ScrollMetrics): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight
}

/** Лента **фактически** внизу (с допуском на дробные пиксели). */
export function isAtScrollBottom(el: ScrollMetrics, epsilon = SCROLL_EDGE_EPSILON): boolean {
  return scrollGap(el) <= epsilon
}

/**
 * Довести прокрутку до фактического максимума — с обязательной сверкой после
 * установки (клип по дробной высоте/device-pixel).
 */
export function snapToBottom(el: HTMLElement): void {
  const max = scrollMax(el)
  el.scrollTop = max
  if (max - el.scrollTop > SCROLL_SNAP_EPSILON) el.scrollTop = max
}

/**
 * Переставить `data-scroll-shadow` по фактическим краям контейнера и вернуть
 * вычисленное значение (для проверок/диагностики).
 *
 * Два независимых признака (как у терминала, `lib/terminalScroll.ts`):
 * сверху контент есть, когда вьюпорт уехал от начала; снизу — когда до низа
 * осталось больше допуска. Маска при зазоре ≤ {@link SCROLL_EDGE_EPSILON} не
 * включается: иначе она «мигала» на каждом шаге инструмента.
 */
export function applyScrollShadow(el: HTMLElement, epsilon = SCROLL_EDGE_EPSILON): ScrollShadow {
  const hasTop = el.scrollTop > epsilon
  const hasBottom = scrollGap(el) > epsilon
  const shadow: ScrollShadow = hasTop
    ? hasBottom
      ? 'top-bottom'
      : 'top'
    : hasBottom
      ? 'bottom'
      : null
  if (shadow) el.setAttribute('data-scroll-shadow', shadow)
  else el.removeAttribute('data-scroll-shadow')
  return shadow
}
