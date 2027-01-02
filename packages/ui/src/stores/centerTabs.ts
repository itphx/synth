// Модель вкладок центра и колонок рабочей области (PROP-165, этап 1).
//
// `centerTabs` — глобальный набор вкладок (источник истины для `CenterTab`),
// `centerPanes` — 1–2 колонки, каждая хранит порядок своих вкладок и активную.
// `activeCenterTabId` остаётся производным: активная вкладка активной колонки
// (на него завязаны Header, правая панель, левая панель, транспорт и т.д.).

import type { FileViewMode } from '@/lib/fileTabs'
import type { DeviceType } from '@/lib/device'

export type CenterTabType =
  | 'chat'
  | 'file-viewer'
  | 'file-editor'
  | 'commit-detail'
  | 'pipeline'
  | 'pipeline-run'
  // PROP-132: вкладка терминала (интерактивная shell-сессия).
  | 'terminal'
  // Экран «Вывод процесса» (per-run: лог фонового прогона).
  | 'process-log'
  // ADR-076 (этап 1): diff рабочего дерева (файл / сводный / индекс).
  | 'git-diff'
  // PROP-165 §3: UI-панель аддона (iframe под прокси Synth + postMessage-мост).
  | 'addon-panel'

export interface CenterTab {
  id: string
  type: CenterTabType
  title: string
  data: {
    sessionId?: string
    filePath?: string
    projectId?: string
    commitHash?: string
    repoPath?: string
    /** ADR-101: id пайплайна проекта (вкладка «Пайплайн»). */
    pipelineId?: string
    /** ADR-101: id прогона пайплайна (вкладка «Прогон»). */
    runId?: string
    /** PROP-132: id терминала (вкладка «Терминал»). */
    terminalId?: string
    /** id фонового прогона (вкладка «Вывод процесса»). */
    processRunId?: string
    /** ADR-111 §detach: id **блокирующего** прогона (вкладка live-лога). */
    blockingRunId?: string
    /** Заголовок блокирующего прогона (когда записи уже нет в снимке). */
    blockingRunTitle?: string
    /** ADR-076 (этап 1): путь файла относительно корня репозитория (`git-diff`). */
    gitPath?: string
    /** ADR-076 (этап 1): diff индекса (staged) вместо рабочего дерева. */
    gitStaged?: boolean
    /**
     * Режим файловой вкладки (`file-viewer`): просмотр, исходник или
     * изменения. Источник истины — данные вкладки, поэтому «открыть в diff»
     * из дерева/панели Git переключает уже открытую вкладку.
     */
    viewMode?: FileViewMode
    /** PROP-165 §3: имя пакета аддона (вкладка `addon-panel`). */
    addonPack?: string
    /** PROP-165 §3: id панели в `provides.ui.panels[]` манифеста пакета. */
    addonPanelId?: string
  }
  editingState?: 'idle' | 'dirty' | 'saving' | 'saved' | 'error'
  /**
   * Закреплённая вкладка: идёт в начале полосы своей секции, защищена от
   * массовых операций закрытия (UI) и не может быть временной (`preview`).
   */
  pinned?: boolean
  /**
   * Временная (preview) вкладка: новая временная в той же секции заменяет её,
   * закрывается при переходе на другую вкладку секции и становится постоянной
   * при изменении файла, перетаскивании, закреплении и т.п.
   */
  preview?: boolean
}

/** Закреплена ли вкладка (`pinned: true`). */
export function isPinnedTab(tab: CenterTab | undefined | null): boolean {
  return tab?.pinned === true
}

/** Временная ли вкладка: закреплённая вкладка временной быть не может. */
export function isPreviewTab(tab: CenterTab | undefined | null): boolean {
  return tab?.preview === true && tab.pinned !== true
}

/**
 * Стабильно переставить закреплённые вкладки вперёд: относительный порядок
 * внутри групп «закреплённые» и «незакреплённые» сохраняется.
 */
export function partitionPinnedTabIds(tabIds: string[], tabs: CenterTab[]): string[] {
  const pinnedIds = new Set<string>()
  for (const tab of tabs) {
    if (isPinnedTab(tab)) pinnedIds.add(tab.id)
  }
  const pinned: string[] = []
  const rest: string[] = []
  for (const id of tabIds) {
    if (pinnedIds.has(id)) pinned.push(id)
    else rest.push(id)
  }
  return pinned.length === 0 ? rest : [...pinned, ...rest]
}

/** Секция рабочей области: порядок вкладок и активная вкладка секции. */
export interface CenterPane {
  id: string
  tabIds: string[]
  activeTabId: string | null
}

/** Ось раскладки двух секций: рядом (`row`, слева→справа) или стопкой (`column`, сверху→вниз). */
export type CenterPaneAxis = 'row' | 'column'

export const CENTER_PANE_1 = 'pane-1'
export const CENTER_PANE_2 = 'pane-2'
export const MAX_CENTER_PANES = 2
export const CENTER_PANE_RATIO_MIN = 0.2
export const CENTER_PANE_RATIO_MAX = 0.8
export const DEFAULT_CENTER_PANE_RATIO = 0.5
export const DEFAULT_CENTER_PANE_AXIS: CenterPaneAxis = 'row'
export const DEFAULT_CENTER_PANE_COLUMN_RATIO = DEFAULT_CENTER_PANE_RATIO

/** Доля первой колонки: clamp 0.2…0.8, нечисловое значение — дефолт 0.5. */
export function clampCenterPaneRatio(ratio: unknown): number {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
    return DEFAULT_CENTER_PANE_RATIO
  }
  return Math.min(CENTER_PANE_RATIO_MAX, Math.max(CENTER_PANE_RATIO_MIN, ratio))
}

/** Ось раскладки: только `row`/`column`, остальное — дефолт `row`. */
export function normalizeCenterPaneAxis(axis: unknown): CenterPaneAxis {
  return axis === 'column' ? 'column' : DEFAULT_CENTER_PANE_AXIS
}

/**
 * Мобильный режим раскладки секций: телефон и планшет (`deviceType !== 'desktop'`,
 * < 1200 px). На мобильном секции — только стопкой (решение владельца 2026-12-31).
 */
export function isMobileLayout(deviceType: DeviceType): boolean {
  return deviceType !== 'desktop'
}

/**
 * Эффективная ось раскладки двух секций: на десктопе — сохранённая в сторе,
 * на мобильном — всегда `column` (стопка). Сохранённое значение не перезаписываем —
 * на мобильном оно просто не применяется.
 */
export function effectivePaneAxis(axis: CenterPaneAxis, deviceType: DeviceType): CenterPaneAxis {
  return isMobileLayout(deviceType) ? 'column' : normalizeCenterPaneAxis(axis)
}

export function createDefaultCenterPane(): CenterPane {
  return { id: CENTER_PANE_1, tabIds: [], activeTabId: null }
}

export interface CenterPanesSnapshot {
  centerPanes: CenterPane[]
  activePaneId: string
  activeCenterTabId: string | null
}

/**
 * Привести колонки к инварианту относительно набора вкладок:
 * - колонок 1–2, id уникальны;
 * - в `tabIds` только существующие вкладки, без дублей между колонками;
 * - вкладки, не попавшие ни в одну колонку, дописываются в первую;
 * - `activeTabId` — только из своей колонки (для активной колонки приоритет у
 *   `activeCenterTabId`, если он в ней есть);
 * - пустая колонка не живёт (кроме единственной — она может быть пустой);
 * - `activePaneId` — существующая колонка;
 * - `activeCenterTabId` = активная вкладка активной колонки.
 */
export function normalizeCenterPanes(
  panes: CenterPane[] | undefined,
  tabs: CenterTab[],
  activeCenterTabId: string | null,
  preferredActivePaneId?: string | null,
): CenterPanesSnapshot {
  const validIds = new Set(tabs.map((t) => t.id))
  const seen = new Set<string>()
  const source = Array.isArray(panes) ? panes : []
  let list: CenterPane[] = []
  for (const raw of source) {
    if (list.length >= MAX_CENTER_PANES) break
    if (!raw || typeof raw.id !== 'string' || raw.id === '') continue
    if (list.some((p) => p.id === raw.id)) continue
    const ids: string[] = []
    for (const id of Array.isArray(raw.tabIds) ? raw.tabIds : []) {
      if (typeof id !== 'string' || !validIds.has(id) || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    list.push({ id: raw.id, tabIds: ids, activeTabId: null })
  }
  if (list.length === 0) {
    list = [createDefaultCenterPane()]
  }
  const orphans = tabs.filter((t) => !seen.has(t.id)).map((t) => t.id)
  if (orphans.length > 0) {
    list[0]!.tabIds.push(...orphans)
  }

  // Закреплённые вкладки всегда идут впереди незакреплённых (стабильно).
  for (const pane of list) {
    pane.tabIds = partitionPinnedTabIds(pane.tabIds, tabs)
  }

  let activePaneId =
    preferredActivePaneId && list.some((p) => p.id === preferredActivePaneId)
      ? preferredActivePaneId
      : list[0]!.id

  for (const pane of list) {
    const raw = source.find((p) => p && p.id === pane.id)
    const saved = raw?.activeTabId
    if (pane.id === activePaneId && activeCenterTabId && pane.tabIds.includes(activeCenterTabId)) {
      pane.activeTabId = activeCenterTabId
    } else if (saved && pane.tabIds.includes(saved)) {
      pane.activeTabId = saved
    } else {
      pane.activeTabId = pane.tabIds[0] ?? null
    }
  }

  const nonEmpty = list.filter((p) => p.tabIds.length > 0)
  if (nonEmpty.length > 0) {
    list = nonEmpty
  } else {
    list = [{ id: list[0]!.id, tabIds: [], activeTabId: null }]
  }
  if (!list.some((p) => p.id === activePaneId)) {
    activePaneId = list[0]!.id
  }
  const activePane = list.find((p) => p.id === activePaneId)!
  return {
    centerPanes: list,
    activePaneId,
    activeCenterTabId: activePane.activeTabId,
  }
}

/** Свободный id для новой колонки (`pane-1` / `pane-2` / `pane-N`). */
export function nextPaneId(panes: CenterPane[]): string {
  if (!panes.some((p) => p.id === CENTER_PANE_1)) return CENTER_PANE_1
  if (!panes.some((p) => p.id === CENTER_PANE_2)) return CENTER_PANE_2
  let n = panes.length + 1
  while (panes.some((p) => p.id === `pane-${n}`)) n += 1
  return `pane-${n}`
}

/** Сторона света колонок: `left` — первая колонка, `right` — вторая. */
export type PaneSide = 'left' | 'right'

/**
 * Куда попадёт вкладка при «Переместить в колонку …»: в соседнюю (неактивную)
 * колонку при двух колонках; при одной — во вторую (справа), которая будет
 * создана.
 */
export function otherPaneSide(panes: CenterPane[], activePaneId: string): PaneSide {
  if (!Array.isArray(panes) || panes.length < 2) return 'right'
  return panes[0]?.id === activePaneId ? 'right' : 'left'
}

/** Вкладка без признака `preview` (постоянная). */
export function withoutPreview(tab: CenterTab): CenterTab {
  if (tab.preview === undefined) return tab
  const { preview: _preview, ...rest } = tab
  return rest
}

/** Вкладка без признака `pinned` (незакреплённая). */
export function withoutPinned(tab: CenterTab): CenterTab {
  if (tab.pinned === undefined) return tab
  const { pinned: _pinned, ...rest } = tab
  return rest
}

/** Применить флаг `pinned`: закреплённая вкладка не может быть временной. */
export function applyPinnedFlag(tab: CenterTab, pinned: boolean): CenterTab {
  if (pinned) {
    if (tab.pinned === true && tab.preview === undefined) return tab
    return { ...withoutPreview(tab), pinned: true }
  }
  return tab.pinned === undefined ? tab : withoutPinned(tab)
}

/** Убрать id вкладки из секций: активная вкладка секции — соседняя или null */
export function removeTabFromPanes(panes: CenterPane[], tabId: string): CenterPane[] {
  return panes.map((pane) => {
    const idx = pane.tabIds.indexOf(tabId)
    if (idx < 0) return pane
    const tabIds = pane.tabIds.filter((id) => id !== tabId)
    let activeTabId = pane.activeTabId
    if (activeTabId === tabId) {
      activeTabId = tabIds.length === 0 ? null : tabIds[Math.min(idx, tabIds.length - 1)]!
    }
    return { ...pane, tabIds, activeTabId }
  })
}

/** id активной временной (preview) вкладки секции, отличной от `excludeId` */
export function activePreviewTabId(
  panes: CenterPane[],
  paneId: string,
  tabs: CenterTab[],
  excludeId?: string,
): string | null {
  const activeId = panes.find((p) => p.id === paneId)?.activeTabId
  if (!activeId || activeId === excludeId) return null
  return isPreviewTab(tabs.find((t) => t.id === activeId)) ? activeId : null
}

export interface InsertTabInPaneResult {
  centerTabs: CenterTab[]
  panes: CenterPane[]
  /** Закрытая прежняя активная preview-вкладка (нужна для cleanup черновика). */
  closedTab?: CenterTab
}

export interface InsertTabInPaneOptions {
  /** Вставить новую вкладку сразу после этой (если она есть в секции). */
  afterTabId?: string
}

/**
 * Добавить новую вкладку в секцию и активировать её: прежняя активная preview
 * закрывается; новая preview встаёт на её позицию (replace), иначе — сразу
 * после `opts.afterTabId` (если он есть в секции) или в конец.
 * `tabs` уже содержит новую вкладку.
 */
export function insertNewTabInPane(
  tabs: CenterTab[],
  panes: CenterPane[],
  paneId: string,
  tab: CenterTab,
  incomingPreview: boolean,
  opts?: InsertTabInPaneOptions,
): InsertTabInPaneResult {
  const pane = panes.find((p) => p.id === paneId)
  if (!pane) return { centerTabs: tabs, panes }
  const prevPreviewId = activePreviewTabId(panes, paneId, tabs, tab.id)
  if (!prevPreviewId) {
    const anchorIdx = opts?.afterTabId ? pane.tabIds.indexOf(opts.afterTabId) : -1
    const tabIds =
      anchorIdx >= 0
        ? [...pane.tabIds.slice(0, anchorIdx + 1), tab.id, ...pane.tabIds.slice(anchorIdx + 1)]
        : [...pane.tabIds, tab.id]
    return {
      centerTabs: tabs,
      panes: panes.map((p) => (p.id === paneId ? { ...p, tabIds, activeTabId: tab.id } : p)),
    }
  }
  const prevIndex = pane.tabIds.indexOf(prevPreviewId)
  const closedTab = tabs.find((t) => t.id === prevPreviewId)
  const centerTabs = tabs.filter((t) => t.id !== prevPreviewId)
  if (incomingPreview) {
    return {
      centerTabs,
      closedTab,
      panes: panes.map((p) => {
        if (p.id !== paneId) return p
        const tabIds = [...p.tabIds]
        tabIds[prevIndex] = tab.id
        return { ...p, tabIds, activeTabId: tab.id }
      }),
    }
  }
  return {
    centerTabs,
    closedTab,
    panes: removeTabFromPanes(panes, prevPreviewId).map((p) =>
      p.id === paneId ? { ...p, tabIds: [...p.tabIds, tab.id], activeTabId: tab.id } : p,
    ),
  }
}

/** Переставить вкладку внутри колонки; невалидные индексы — без изменений. */
export function reorderPaneTabIds(tabIds: string[], fromIndex: number, toIndex: number): string[] {
  if (
    fromIndex < 0 ||
    fromIndex >= tabIds.length ||
    toIndex < 0 ||
    toIndex >= tabIds.length ||
    fromIndex === toIndex
  ) {
    return tabIds
  }
  const next = [...tabIds]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved!)
  return next
}

/**
 * Перестановка вкладки без смешивания групп «закреплённые» и «незакреплённые»:
 * индекс назначения прижимается к границе своей группы. Ожидает порядок после
 * `normalizeCenterPanes` (закреплённые впереди); порядок внутри группы сохраняется.
 */
export function reorderPaneTabIdsInGroup(
  tabIds: string[],
  tabs: CenterTab[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (fromIndex < 0 || fromIndex >= tabIds.length || toIndex < 0 || toIndex >= tabIds.length) {
    return tabIds
  }
  if (fromIndex === toIndex) return tabIds
  const pinnedIds = new Set<string>()
  for (const tab of tabs) {
    if (isPinnedTab(tab)) pinnedIds.add(tab.id)
  }
  const firstUnpinned = tabIds.findIndex((id) => !pinnedIds.has(id))
  let start = 0
  let end = tabIds.length
  if (pinnedIds.has(tabIds[fromIndex]!)) {
    if (firstUnpinned >= 0) end = firstUnpinned
  } else if (firstUnpinned >= 0) {
    start = firstUnpinned
  }
  if (end <= start) return tabIds
  const clamped = Math.min(Math.max(toIndex, start), end - 1)
  return reorderPaneTabIds(tabIds, fromIndex, clamped)
}
