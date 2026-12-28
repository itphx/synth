import { createContext, useContext } from 'react'

export type ComposerDensity = 'normal' | 'narrow' | 'compact'

/**
 * PROP-165: ступень компактности композера (её задаёт `ChatInput` по замеру
 * тулбара — фактическая ширина содержимого против доступной):
 * - `normal` — обычный вид;
 * - `narrow` — переключатель режима (План/Действия/YOLO) без подписей,
 *   композер почти во всю ширину колонки, тулбар в один ряд;
 * - `compact` — и селекторы (модель, размышления, агент) в мобильном режиме
 *   (компактные триггеры, bottom-sheet).
 */
export const ComposerDensityContext = createContext<ComposerDensity>('normal')

export function useComposerDensity(): ComposerDensity {
  return useContext(ComposerDensityContext)
}

/** Узкая ступень (≥1): переключатель режима компактный. */
export function usePaneNarrow(): boolean {
  return useComposerDensity() !== 'normal'
}

/** Компактная ступень (2): селекторы тоже компактные. */
export function usePaneCompact(): boolean {
  return useComposerDensity() === 'compact'
}
