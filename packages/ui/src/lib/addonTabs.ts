/**
 * ADR-166 §3: единый путь открытия панели аддона в рабочей области.
 *
 * Вкладка `addon-panel` открывается из трёх мест — «Открыть в колонке» в
 * админ-разделе «Аддоны», кнопка на рейке панелей и «Открыть в соседней
 * колонке» в её ПКМ-меню. Id и состав `data` должны совпадать: `openTab`
 * фокусирует уже открытую вкладку и переключает колонку, а не дублирует её.
 */
import type { PackUiPanel } from '@/lib/api/packs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'

/** Панель пака — минимум полей, нужный для сборки вкладки. */
export type AddonPanelRef = Pick<PackUiPanel, 'id' | 'title'>

/** Вкладка панели аддона (`id: addon-<pack>-<panel>`), без открытия. */
export function addonPanelTab(
  packName: string,
  panel: AddonPanelRef,
  projectId?: string,
): CenterTab {
  return {
    id: `addon-${packName}-${panel.id}`,
    type: 'addon-panel',
    title: panel.title,
    data: {
      addonPack: packName,
      addonPanelId: panel.id,
      projectId: projectId ?? undefined,
    },
  }
}

/** Открыть (или сфокусировать) вкладку панели аддона в центре. */
export function openAddonPanel(packName: string, panel: AddonPanelRef): void {
  const ui = useUIStore.getState()
  ui.openTab(addonPanelTab(packName, panel, ui.selectedProjectId ?? undefined))
}
