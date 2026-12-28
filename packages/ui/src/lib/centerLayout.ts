// Константы раскладки центральной области (PROP-165, этап 1).

/** Минимальная ширина колонки центра (px). */
export const CENTER_PANE_MIN_WIDTH = 320
/** Ширина разделителя между колонками (px). */
export const CENTER_PANE_HANDLE_WIDTH = 8
/** Порог, ниже которого две колонки рядом не помещаются (2×320 + разделитель). */
export const CENTER_TWO_PANE_MIN_WIDTH = CENTER_PANE_MIN_WIDTH * 2 + CENTER_PANE_HANDLE_WIDTH
/** Порог свайпа переключения колонок на телефоне (px). */
export const CENTER_SWIPE_THRESHOLD = 60
