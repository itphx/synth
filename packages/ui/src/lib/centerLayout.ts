// Константы раскладки центральной области (PROP-165, этап 1).

/** Минимальная ширина секции центра (px). */
export const CENTER_PANE_MIN_WIDTH = 320
/** Минимальная высота секции центра (px). */
export const CENTER_PANE_MIN_HEIGHT = 180
/** Ширина/толщина разделителя между секциями (px). */
export const CENTER_PANE_HANDLE_WIDTH = 8
/** Порог, ниже которого две секции рядом не помещаются (2×320 + разделитель). */
export const CENTER_TWO_PANE_MIN_WIDTH = CENTER_PANE_MIN_WIDTH * 2 + CENTER_PANE_HANDLE_WIDTH
/** Порог, ниже которого две секции стопкой не помещаются (2×180 + разделитель). */
export const CENTER_TWO_PANE_MIN_HEIGHT = CENTER_PANE_MIN_HEIGHT * 2 + CENTER_PANE_HANDLE_WIDTH
/** Порог свайпа переключения секций на телефоне (px). */
export const CENTER_SWIPE_THRESHOLD = 60

/** Префиксы drop-зон верхней/нижней кромки содержимого секции. */
export const PANE_DROP_EDGE_TOP_PREFIX = 'pane-drop-edge-top:'
export const PANE_DROP_EDGE_BOTTOM_PREFIX = 'pane-drop-edge-bottom:'

/** Разбор id drop-зоны кромки: `{ paneId, placement }` или `null`. */
export function parsePaneDropEdge(overId: string): { paneId: string; placement: 'before' | 'after' } | null {
  if (overId.startsWith(PANE_DROP_EDGE_TOP_PREFIX)) {
    return { paneId: overId.slice(PANE_DROP_EDGE_TOP_PREFIX.length), placement: 'before' }
  }
  if (overId.startsWith(PANE_DROP_EDGE_BOTTOM_PREFIX)) {
    return { paneId: overId.slice(PANE_DROP_EDGE_BOTTOM_PREFIX.length), placement: 'after' }
  }
  return null
}
