// Открытие вкладки центра (вынесено из `centerTabsActions`, чтобы не расти в бюджете размера).

import { isCoarsePointer } from '@/lib/device'
import type { OpenTabOptions } from '@/lib/fileTabs'
import { useFilesStore } from './filesStore'
import {
  activePreviewTabId,
  insertNewTabInPane,
  isPreviewTab,
  normalizeCenterPanes,
  removeTabFromPanes,
  withoutPreview,
  type CenterPane,
  type CenterPanesSnapshot,
  type CenterTab,
} from './centerTabs'
import type { CenterTabsSliceState } from './centerTabsActions'

/** Нормализованный снимок секций вкладок. */
export function snapshotState(state: CenterTabsSliceState): CenterPanesSnapshot {
  return normalizeCenterPanes(
    state.centerPanes,
    state.centerTabs,
    state.activeCenterTabId,
    state.activePaneId,
  )
}

/** Собрать следующее состояние колонок с нормализацией инвариантов. */
export function applyPanes(
  tabs: CenterTab[],
  panes: CenterPane[],
  activePaneId: string | null,
  activeTabId: string | null,
  extra?: Partial<CenterTabsSliceState>,
): Partial<CenterTabsSliceState> {
  const next = normalizeCenterPanes(panes, tabs, activeTabId, activePaneId)
  // Одна секция — ось всегда `row` (вертикальный сплит без второй секции не живёт).
  const axisReset = next.centerPanes.length < 2 ? { centerPaneAxis: 'row' as const } : null
  return { centerTabs: tabs, ...extra, ...next, ...axisReset }
}

/** Убрать черновик файловой вкладки (editor/viewer с projectId и filePath). */
export function clearTabDraft(tab: CenterTab | undefined): void {
  if (
    (tab?.type === 'file-editor' || tab?.type === 'file-viewer') &&
    tab.data.projectId &&
    tab.data.filePath
  ) {
    // Ключ черновика session-вкладки — `sessionId` (тот же scope, что у редактора).
    useFilesStore.getState().clearDraft(tab.data.sessionId ?? tab.data.projectId, tab.data.filePath)
  }
}

/** Убрать вкладку из списка с очисткой черновика файловой вкладки. */
export function removeTab(tabs: CenterTab[], tabId: string): CenterTab[] {
  const tab = tabs.find((t) => t.id === tabId)
  if (!tab) return tabs
  clearTabDraft(tab)
  return tabs.filter((t) => t.id !== tabId)
}

/** Открыть вкладку: существующая — фокус/слияние данных; новая — вставка в активную секцию. */
export function openTabIntoState(
  state: CenterTabsSliceState,
  tab: CenterTab,
  options?: OpenTabOptions,
): Partial<CenterTabsSliceState> {
  const norm = snapshotState(state)
  // На тач-устройствах preview не применяется — вкладка сразу постоянная.
  const incomingPreview = !isCoarsePointer() && tab.pinned !== true && tab.preview === true
  // Переход в сессионный контекст снимает выделение проекта.
  const selectedProjectId =
    tab.type === 'chat' && tab.data?.sessionId ? null : state.selectedProjectId
  // Закреплённая панель навигацией не закрывается: она док, а не оверлей.
  const mobileLeftOpen = state.mobileLeftPinned ? state.mobileLeftOpen : false
  const existingIdx = state.centerTabs.findIndex((t) => t.id === tab.id)
  let centerTabs: CenterTab[]
  let panes = norm.centerPanes
  let activePaneId = norm.activePaneId
  if (existingIdx >= 0) {
    centerTabs = [...state.centerTabs]
    const existing = centerTabs[existingIdx]!
    // Данные сливаются: повторное открытие файла с `viewMode: 'diff'`
    // переключает режим открытой вкладки, но не теряет остальные ключи.
    // Новая вкладка не понижает постоянную/закреплённую до временной.
    const nextPreview = isPreviewTab(existing) && incomingPreview
    let nextTab: CenterTab = {
      ...existing,
      title: tab.title,
      data: { ...existing.data, ...tab.data },
    }
    if (!nextPreview && nextTab.preview !== undefined) {
      nextTab = withoutPreview(nextTab)
    }
    centerTabs[existingIdx] = nextTab
    // Фокус на существующую вкладку: её колонка становится активной.
    const pane = panes.find((p) => p.tabIds.includes(tab.id))
    if (pane) {
      // Переход на другую вкладку секции закрывает прежнюю активную preview.
      const prevPreviewId = activePreviewTabId(panes, pane.id, centerTabs, tab.id)
      if (prevPreviewId) {
        centerTabs = removeTab(centerTabs, prevPreviewId)
        panes = removeTabFromPanes(panes, prevPreviewId)
      }
      activePaneId = pane.id
      panes = panes.map((p) => (p.id === pane.id ? { ...p, activeTabId: tab.id } : p))
    }
  } else {
    const nextTab: CenterTab = incomingPreview
      ? { ...tab, preview: true }
      : tab.preview !== undefined
        ? withoutPreview(tab)
        : tab
    // Якорь вставки — активная вкладка активной секции на момент вызова.
    const activePane = panes.find((p) => p.id === activePaneId)
    const afterTabId =
      options?.insertAfterActive === true ? (activePane?.activeTabId ?? undefined) : undefined
    const inserted = insertNewTabInPane(
      [...state.centerTabs, nextTab],
      panes,
      activePaneId,
      nextTab,
      incomingPreview,
      afterTabId ? { afterTabId } : undefined,
    )
    if (inserted.closedTab) clearTabDraft(inserted.closedTab)
    centerTabs = inserted.centerTabs
    panes = inserted.panes
  }
  return applyPanes(centerTabs, panes, activePaneId, tab.id, {
    mobileLeftOpen,
    selectedProjectId,
  })
}
