import { createContext, useContext } from 'react'

/**
 * PROP-165: ступенчатая компактность композера в колонке центра.
 *
 * - `normal` — обычный десктопный вид;
 * - `narrow` — колонка узкая: переключатель режима (План/Действия/YOLO) без
 *   подписей, композер почти во всю ширину колонки, тулбар в один ряд;
 * - `compact` — колонка ещё уже: селекторы (модель, размышления, агент) тоже
 *   переключаются в мобильный режим (компактные триггеры, bottom-sheet).
 *
 * Значение задаёт `CenterWorkspace` для каждой колонки отдельно (ширина
 * колонки, а не окна); вне колонок — `normal`.
 */
export type PaneDensity = 'normal' | 'narrow' | 'compact'

export const PaneDensityContext = createContext<PaneDensity>('normal')

export function usePaneDensity(): PaneDensity {
  return useContext(PaneDensityContext)
}

/** Узкая колонка (≥1): переключатель режима компактный. */
export function usePaneNarrow(): boolean {
  return usePaneDensity() !== 'normal'
}

/** Очень узкая колонка (2): селекторы тоже компактные. */
export function usePaneCompact(): boolean {
  return usePaneDensity() === 'compact'
}
