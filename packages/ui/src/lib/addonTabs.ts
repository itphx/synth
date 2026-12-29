/**
 * ADR-166 §5: единый путь открытия панели аддона в рабочей области.
 *
 * Вкладка `addon-panel` открывается из трёх мест — «Открыть в колонке» в
 * админ-разделе «Аддоны», кнопка на рейке панелей и «Открыть в соседней
 * колонке» в её ПКМ-меню. Id и состав `data` должны совпадать: `openTab`
 * фокусирует уже открытую вкладку и переключает колонку, а не дублирует её.
 *
 * Решение владельца 2026-12-29 (`provides.ui.singleTab`): у аддона одна кнопка
 * на рейке и одна вкладка `addon-<pack>`; панели — точки входа/маршруты внутри
 * неё (`data.addonPanelId`). Уже сохранённые вкладки `addon-<pack>-<panel>`
 * сворачиваются в `addon-<pack>` после загрузки каталога.
 */
import type { AddonUiCatalogEntry, PackUiPanel } from '@/lib/api/packs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'

/** Панель пака — минимум полей, нужный для сборки вкладки. */
export type AddonPanelRef = Pick<PackUiPanel, 'id' | 'title'>

/**
 * Id вкладки панели аддона: `addon-<pack>` для `singleTab`, иначе
 * `addon-<pack>-<panel>`.
 */
export function addonTabId(packName: string, panelId: string, singleTab = false): string {
  return singleTab ? `addon-${packName}` : `addon-${packName}-${panelId}`
}

/** Вкладка панели аддона, без открытия. */
export function addonPanelTab(
  packName: string,
  panel: AddonPanelRef,
  projectId?: string,
  opts?: { singleTab?: boolean },
): CenterTab {
  return {
    id: addonTabId(packName, panel.id, opts?.singleTab === true),
    type: 'addon-panel',
    title: panel.title,
    data: {
      addonPack: packName,
      addonPanelId: panel.id,
      projectId: projectId ?? undefined,
    },
  }
}

export interface OpenAddonPanelOpts {
  singleTab?: boolean
  /** Глубинная ссылка на конкретную панель (из «Аддоны» → «Панели UI»). */
  navigate?: boolean
}

/** Открыть (или сфокусировать) вкладку панели аддона в центре. */
export function openAddonPanel(
  packName: string,
  panel: AddonPanelRef,
  opts: OpenAddonPanelOpts = {},
): void {
  const ui = useUIStore.getState()
  const tab = addonPanelTab(packName, panel, ui.selectedProjectId ?? undefined, {
    singleTab: opts.singleTab,
  })
  if (!opts.singleTab) {
    ui.openTab(tab)
    return
  }
  const exists = ui.centerTabs.some((t) => t.id === tab.id)
  // Нет вкладки — создаём; глубинная ссылка на панель — `openTab` сольёт
  // `data`/`title`, и `AddonPanelTab` пересчитает URL и перезагрузит iframe.
  if (!exists || opts.navigate) {
    ui.openTab(tab)
    return
  }
  // Клик по единственной кнопке рейки: только фокус, раздел внутри аддона
  // не сбрасываем (`data`/iframe не трогаем).
  ui.setActiveCenterTab(tab.id)
}

/**
 * Свернуть сохранённые вкладки паков с `singleTab: true` в одну `addon-<pack>`
 * (идемпотентно; вызывается после загрузки каталога UI-панелей).
 */
export function reconcileSingleAddonTabs(
  catalog: readonly AddonUiCatalogEntry[] | null | undefined,
): void {
  const packNames = (catalog ?? []).filter((p) => p.singleTab === true).map((p) => p.name)
  if (packNames.length === 0) return
  useUIStore.getState().collapseAddonTabs(packNames)
}
