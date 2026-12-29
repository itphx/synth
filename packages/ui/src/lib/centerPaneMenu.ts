// Пункты меню «открыть вкладку в рабочей области» (деревья сессий/файлов,
// рейка аддонов): направленный перенос в соседнюю секцию и «Открыть внизу».
//
// Подпись/иконка направленного пункта зависят от оси раскладки: при `row` —
// влево/вправо, при `column` — выше/ниже. Иконки — только из реестра `Icon`.

import type { ContextMenuEntry } from '@/components/ui/contextMenu'
import type { IconName } from '@/components/icon/icons'
import type { CenterPaneAxis, PaneSide } from '@/stores/centerTabs'
import type { I18nKey } from '@/lib/i18n'

/** Функция перевода (совместима с `useI18n().t`). */
export type PaneTranslate = (key: I18nKey) => string

export interface PaneMoveItem {
  labelKey: string
  icon: IconName
}

/** Подпись и иконка пункта «Переместить в секцию …» с учётом оси раскладки. */
export function paneMoveItem(axis: CenterPaneAxis, side: PaneSide): PaneMoveItem {
  if (axis === 'column') {
    // При стопке: первая секция — верхняя, вторая — нижняя.
    return side === 'right'
      ? { labelKey: 'center.moveToPaneDown', icon: 'arrow-down' }
      : { labelKey: 'center.moveToPaneUp', icon: 'arrow-up' }
  }
  return side === 'right'
    ? { labelKey: 'center.moveToPaneRight', icon: 'contract-right-line' }
    : { labelKey: 'center.moveToPaneLeft', icon: 'contract-left-line' }
}

/** Два пункта: перенос в соседнюю секцию и открытие внизу (вертикальный сплит). */
export function centerPaneOpenItems(
  t: PaneTranslate,
  axis: CenterPaneAxis,
  side: PaneSide,
  onOpenOther: () => void,
  onOpenBelow: () => void,
): ContextMenuEntry[] {
  const move = paneMoveItem(axis, side)
  return [
    { label: t(move.labelKey), icon: move.icon, onClick: onOpenOther },
    { label: t('center.openBelow'), icon: 'layout-column-fill', onClick: onOpenBelow },
  ]
}
