// Экшены вкладок центра и колонок рабочей области (PROP-165, этап 1).
//
// Вынесены из `useUIStore` отдельным модулем: стор остаётся в бюджете размера,
// а вся логика колонок/вкладок — чистые функции над снимком состояния.

import { useFilesStore } from './filesStore'
import {
  clampCenterPaneRatio,
  nextPaneId,
  normalizeCenterPaneAxis,
  normalizeCenterPanes,
  reorderPaneTabIds,
  type CenterPane,
  type CenterPaneAxis,
  type CenterPanesSnapshot,
  type CenterTab,
} from './centerTabs'

/** Опции открытия вкладки в другой секции: ось раскладки и место новой секции. */
export interface OpenOtherPaneOpts {
  axis?: CenterPaneAxis
  placement?: 'before' | 'after'
}

export interface CenterTabsSliceState {
  centerTabs: CenterTab[]
  activeCenterTabId: string | null
  centerPanes: CenterPane[]
  activePaneId: string
  centerPaneRatio: number
  centerPaneAxis: CenterPaneAxis
  centerPaneColumnRatio: number
  selectedProjectId: string | null
  mobileLeftOpen: boolean
  mobileLeftPinned: boolean
}

export interface CenterTabsSliceActions {
  openTab: (tab: CenterTab) => void
  updateTabTitle: (tabId: string, newTitle: string) => void
  /**
   * Точечная правка `data` вкладки (например, активный терминал во вкладке
   * сессии: `terminalId`). Данные **сливаются** — переданные ключи
   * перезаписывают прежние, остальные сохраняются.
   */
  updateTabData: (tabId: string, data: Partial<CenterTab['data']>) => void
  setTabEditingState: (tabId: string, editingState: CenterTab['editingState']) => void
  closeTab: (tabId: string) => void
  setActiveCenterTab: (tabId: string) => void
  /** Перестановка вкладок в пределах активной колонки. */
  reorderTabs: (fromIndex: number, toIndex: number) => void
  /** Перестановка вкладок в пределах указанной колонки. */
  reorderPaneTabs: (paneId: string, fromIndex: number, toIndex: number) => void
  /** Создать вторую секцию и перенести в неё вкладку (по умолчанию — активную). */
  splitPane: (tabId?: string, axis?: CenterPaneAxis) => void
  /** «Открыть в соседней секции»: создать вторую (если нет) и перенести вкладку. */
  openTabInOtherPane: (tabId: string) => void
  /**
   * «Открыть в соседней секции» для **вкладки-описания** (дерево сессий/файлов):
   * существующая вкладка переносится/фокусируется (`openTabInOtherPane`), новая —
   * добавляется в неактивную секцию (одна секция → создаётся вторая).
   * `opts.axis` задаёт ось новой/перестроенной раскладки, `opts.placement` —
   * место новой секции (`before` — сверху/первой, по умолчанию `after`).
   */
  openInOtherPane: (tab: CenterTab, opts?: OpenOtherPaneOpts) => void
  /** Перенос вкладки в другую колонку (drag между колонками). */
  moveTabToPane: (tabId: string, targetPaneId: string) => void
  /** Закрыть колонку: её вкладки переносятся в другую (порядок слева направо), активной остаётся вкладка оставшейся колонки. */
  closePane: (paneId: string) => void
  setActivePane: (paneId: string) => void
  setPaneActiveTab: (paneId: string, tabId: string) => void
  setCenterPaneRatio: (ratio: number) => void
  /** Ось раскладки двух секций (`row` — рядом, `column` — стопкой). */
  setCenterPaneAxis: (axis: CenterPaneAxis) => void
  /** Доля верхней секции по вертикали (clamp 0.2…0.8). */
  setCenterPaneColumnRatio: (ratio: number) => void
  /**
   * Свернуть вкладки паков с `provides.ui.singleTab` в одну `addon-<pack>`:
   * сохраняется первая по порядку секций, дубли удаляются, активная
   * перенаправляется на оставленную; идемпотентно.
   */
  collapseAddonTabs: (packNames: string[]) => void
  /** Прозрачно перевести вкладки viewer/editor с путём sourcePath (и потомками) на targetPath. */
  remapFileTabs: (
    sourceProjectId: string,
    sourcePath: string,
    targetProjectId: string,
    targetPath: string,
  ) => void
}

type SetState = (
  partial:
    | Partial<CenterTabsSliceState>
    | ((state: CenterTabsSliceState) => Partial<CenterTabsSliceState>),
) => void
type GetState = () => CenterTabsSliceState & CenterTabsSliceActions

function snapshot(state: CenterTabsSliceState): CenterPanesSnapshot {
  return normalizeCenterPanes(
    state.centerPanes,
    state.centerTabs,
    state.activeCenterTabId,
    state.activePaneId,
  )
}

/** Собрать следующее состояние колонок с нормализацией инвариантов. */
function applyPanes(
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

/** Перенос вкладки в целевую колонку; опустевшая исходная колонка удаляется. */
function moveTab(
  state: CenterTabsSliceState,
  norm: CenterPanesSnapshot,
  tabId: string,
  targetPaneId: string,
): Partial<CenterTabsSliceState> {
  const source = norm.centerPanes.find((p) => p.tabIds.includes(tabId))
  const target = norm.centerPanes.find((p) => p.id === targetPaneId)
  if (!source || !target || source.id === target.id) return {}
  const idx = source.tabIds.indexOf(tabId)
  const rest = source.tabIds.filter((id) => id !== tabId)
  const panes = norm.centerPanes.map((pane) => {
    if (pane.id === target.id) {
      return { ...pane, tabIds: [...pane.tabIds, tabId], activeTabId: tabId }
    }
    if (pane.id === source.id) {
      const activeTabId =
        pane.activeTabId === tabId
          ? (rest[Math.min(idx, rest.length - 1)] ?? null)
          : pane.activeTabId
      return { ...pane, tabIds: rest, activeTabId }
    }
    return pane
  })
  const next = normalizeCenterPanes(panes, state.centerTabs, tabId, target.id)
  return next.centerPanes.length < 2 ? { ...next, centerPaneAxis: 'row' as const } : next
}

/** Перенести уже открытую вкладку в соседнюю секцию с учётом опций оси/порядка. */
function moveExistingTabToOtherPane(
  state: CenterTabsSliceState,
  norm: CenterPanesSnapshot,
  tabId: string,
  opts?: OpenOtherPaneOpts,
): Partial<CenterTabsSliceState> {
  const source = norm.centerPanes.find((p) => p.tabIds.includes(tabId))
  if (!source) return state
  const axis = opts?.axis
  const other = norm.centerPanes.find((p) => p.id !== source.id)
  if (other) {
    const moved = moveTab(state, norm, tabId, other.id)
    // Ось меняем только если после переноса остались две секции.
    const twoLeft = (moved.centerPanes?.length ?? 0) >= 2
    return axis && axis !== state.centerPaneAxis && twoLeft
      ? { ...moved, centerPaneAxis: axis }
      : moved
  }
  const rest = source.tabIds.filter((id) => id !== tabId)
  const newPane: CenterPane = {
    id: nextPaneId(norm.centerPanes),
    tabIds: [tabId],
    activeTabId: tabId,
  }
  let panes: CenterPane[]
  if (rest.length === 0) {
    panes = [newPane]
  } else {
    const kept: CenterPane = {
      ...source,
      tabIds: rest,
      activeTabId: source.activeTabId === tabId ? rest[0]! : source.activeTabId,
    }
    panes = opts?.placement === 'before' ? [newPane, kept] : [kept, newPane]
  }
  return applyPanes(state.centerTabs, panes, newPane.id, tabId, {
    centerPaneAxis: axis ?? 'row',
  })
}

export function createCenterTabsActions(set: SetState, get: GetState): CenterTabsSliceActions {
  return {
    openTab: (tab) =>
      set((state) => {
        const norm = snapshot(state)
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
          centerTabs[existingIdx] = {
            ...existing,
            title: tab.title,
            data: { ...existing.data, ...tab.data },
          }
          // Фокус на существующую вкладку: её колонка становится активной.
          const pane = panes.find((p) => p.tabIds.includes(tab.id))
          if (pane) {
            activePaneId = pane.id
            panes = panes.map((p) => (p.id === pane.id ? { ...p, activeTabId: tab.id } : p))
          }
        } else {
          centerTabs = [...state.centerTabs, tab]
          panes = panes.map((p) =>
            p.id === activePaneId
              ? { ...p, tabIds: [...p.tabIds, tab.id], activeTabId: tab.id }
              : p,
          )
        }
        return applyPanes(centerTabs, panes, activePaneId, tab.id, {
          mobileLeftOpen,
          selectedProjectId,
        })
      }),

    updateTabTitle: (tabId, newTitle) =>
      set((state) => ({
        centerTabs: state.centerTabs.map((t) =>
          t.id === tabId ? { ...t, title: newTitle } : t,
        ),
      })),

    updateTabData: (tabId, data) =>
      set((state) => ({
        centerTabs: state.centerTabs.map((t) =>
          t.id === tabId ? { ...t, data: { ...t.data, ...data } } : t,
        ),
      })),

    setTabEditingState: (tabId, editingState) =>
      set((state) => ({
        centerTabs: state.centerTabs.map((t) =>
          t.id === tabId ? { ...t, editingState } : t,
        ),
      })),

    closeTab: (tabId) => {
      // Закрываем файловую вкладку — убираем её черновик, чтобы он не «залипал».
      const tab = get().centerTabs.find((t) => t.id === tabId)
      if (
        (tab?.type === 'file-editor' || tab?.type === 'file-viewer') &&
        tab.data.projectId &&
        tab.data.filePath
      ) {
        useFilesStore.getState().clearDraft(tab.data.projectId, tab.data.filePath)
      }
      set((state) => {
        const norm = snapshot(state)
        const centerTabs = state.centerTabs.filter((t) => t.id !== tabId)
        const panes = norm.centerPanes.map((pane) => {
          const idx = pane.tabIds.indexOf(tabId)
          if (idx < 0) return pane
          const tabIds = pane.tabIds.filter((id) => id !== tabId)
          let activeTabId = pane.activeTabId
          if (activeTabId === tabId) {
            activeTabId = tabIds.length === 0 ? null : tabIds[Math.min(idx, tabIds.length - 1)]!
          }
          return { ...pane, tabIds, activeTabId }
        })
        const activePane = panes.find((p) => p.id === norm.activePaneId)
        return applyPanes(centerTabs, panes, norm.activePaneId, activePane?.activeTabId ?? null)
      })
    },

    setActiveCenterTab: (tabId) =>
      set((state) => {
        const norm = snapshot(state)
        const tab = state.centerTabs.find((t) => t.id === tabId)
        // Переключение на сессию снимает выделение проекта.
        const selectedProjectId =
          tab?.type === 'chat' && tab.data?.sessionId ? null : state.selectedProjectId
        const pane = norm.centerPanes.find((p) => p.tabIds.includes(tabId))
        if (!pane) {
          return { activeCenterTabId: tabId, selectedProjectId }
        }
        const panes = norm.centerPanes.map((p) =>
          p.id === pane.id ? { ...p, activeTabId: tabId } : p,
        )
        return applyPanes(state.centerTabs, panes, pane.id, tabId, { selectedProjectId })
      }),

    reorderTabs: (fromIndex, toIndex) =>
      set((state) => {
        const norm = snapshot(state)
        const pane = norm.centerPanes.find((p) => p.id === norm.activePaneId)
        if (!pane) return state
        const tabIds = reorderPaneTabIds(pane.tabIds, fromIndex, toIndex)
        if (tabIds === pane.tabIds) return state
        const panes = norm.centerPanes.map((p) => (p.id === pane.id ? { ...p, tabIds } : p))
        return applyPanes(state.centerTabs, panes, norm.activePaneId, norm.activeCenterTabId)
      }),

    reorderPaneTabs: (paneId, fromIndex, toIndex) =>
      set((state) => {
        const norm = snapshot(state)
        const pane = norm.centerPanes.find((p) => p.id === paneId)
        if (!pane) return state
        const tabIds = reorderPaneTabIds(pane.tabIds, fromIndex, toIndex)
        if (tabIds === pane.tabIds) return state
        const panes = norm.centerPanes.map((p) => (p.id === pane.id ? { ...p, tabIds } : p))
        return applyPanes(state.centerTabs, panes, norm.activePaneId, norm.activeCenterTabId)
      }),

    splitPane: (tabId, axis) =>
      set((state) => {
        const norm = snapshot(state)
        if (norm.centerPanes.length >= 2) return state
        const source = norm.centerPanes[0]!
        // Разделить секцию с одной вкладкой нельзя: пустая секция не живёт.
        if (source.tabIds.length < 2) return state
        const targetId = tabId && source.tabIds.includes(tabId) ? tabId : source.activeTabId
        if (!targetId) return state
        const rest = source.tabIds.filter((id) => id !== targetId)
        if (rest.length === 0) return state
        const newPane: CenterPane = {
          id: nextPaneId(norm.centerPanes),
          tabIds: [targetId],
          activeTabId: targetId,
        }
        const sourceActive = source.activeTabId === targetId ? rest[0]! : source.activeTabId
        const panes = [{ ...source, tabIds: rest, activeTabId: sourceActive }, newPane]
        return applyPanes(state.centerTabs, panes, newPane.id, targetId, {
          centerPaneAxis: axis ?? 'row',
        })
      }),

    openTabInOtherPane: (tabId) =>
      set((state) => {
        const norm = snapshot(state)
        const source = norm.centerPanes.find((p) => p.tabIds.includes(tabId))
        if (!source) return state
        const other = norm.centerPanes.find((p) => p.id !== source.id)
        if (other) {
          return moveTab(state, norm, tabId, other.id)
        }
        const rest = source.tabIds.filter((id) => id !== tabId)
        const newPane: CenterPane = {
          id: nextPaneId(norm.centerPanes),
          tabIds: [tabId],
          activeTabId: tabId,
        }
        const panes =
          rest.length > 0
            ? [
                {
                  ...source,
                  tabIds: rest,
                  activeTabId: source.activeTabId === tabId ? rest[0]! : source.activeTabId,
                },
                newPane,
              ]
            : [newPane]
        return applyPanes(state.centerTabs, panes, newPane.id, tabId)
      }),

    openInOtherPane: (tab, opts) => {
      set((state) => {
        const norm = snapshot(state)
        // Уже открытая вкладка — перенос/фокус в соседнюю (как `openTabInOtherPane`),
        // но с учётом запрошенных оси и порядка новой секции.
        if (state.centerTabs.some((t) => t.id === tab.id)) {
          return moveExistingTabToOtherPane(state, norm, tab.id, opts)
        }
        // Семантика перехода — как у `openTab` (сессионный контекст снимает
        // выделение проекта; незакреплённый мобильный дровер закрывается).
        const selectedProjectId =
          tab.type === 'chat' && tab.data?.sessionId ? null : state.selectedProjectId
        const mobileLeftOpen = state.mobileLeftPinned ? state.mobileLeftOpen : false
        const centerTabs = [...state.centerTabs, tab]
        const first = norm.centerPanes[0]!
        // Соседняя секция = неактивная (при двух секциях).
        const other =
          norm.centerPanes.length >= 2
            ? (norm.centerPanes.find((p) => p.id !== norm.activePaneId) ?? null)
            : null
        let panes: CenterPane[]
        let targetPaneId: string
        let axis: CenterPaneAxis | undefined
        if (other) {
          targetPaneId = other.id
          panes = norm.centerPanes.map((pane) =>
            pane.id === other.id
              ? { ...pane, tabIds: [...pane.tabIds, tab.id], activeTabId: tab.id }
              : pane,
          )
          if (opts?.axis && opts.axis !== state.centerPaneAxis) axis = opts.axis
        } else if (first.tabIds.length === 0) {
          // Пустая секция: вторая не нужна — вкладка ложится в первую.
          targetPaneId = first.id
          panes = [{ ...first, tabIds: [tab.id], activeTabId: tab.id }]
        } else {
          // Одна секция: создаётся вторая; первая остаётся нетронутой (пустой
          // она не становится — вкладки у неё уже есть), минимум 2 вкладок
          // в исходной секции, в отличие от `splitPane`, не требуется.
          targetPaneId = nextPaneId(norm.centerPanes)
          const newPane: CenterPane = { id: targetPaneId, tabIds: [tab.id], activeTabId: tab.id }
          panes = opts?.placement === 'before' ? [newPane, first] : [first, newPane]
          axis = opts?.axis ?? 'row'
        }
        return applyPanes(centerTabs, panes, targetPaneId, tab.id, {
          mobileLeftOpen,
          selectedProjectId,
          ...(axis ? { centerPaneAxis: axis } : {}),
        })
      })
    },

    moveTabToPane: (tabId, targetPaneId) =>
      set((state) => moveTab(state, snapshot(state), tabId, targetPaneId)),

    closePane: (paneId) =>
      set((state) => {
        const norm = snapshot(state)
        if (norm.centerPanes.length < 2) return state
        const closing = norm.centerPanes.find((p) => p.id === paneId)
        if (!closing) return state
        const other = norm.centerPanes.find((p) => p.id !== paneId)!
        // Закрывается именно эта колонка: оставшаяся колонка сохраняет свою
        // активную вкладку (иначе кажется, что закрылась соседняя), а вкладки
        // обеих колонок выстраиваются в исходном порядке слева направо.
        const activeTabId = other.activeTabId ?? closing.activeTabId
        const tabIds = norm.centerPanes.flatMap((p) => p.tabIds)
        const merged: CenterPane = { ...other, tabIds, activeTabId }
        return applyPanes(state.centerTabs, [merged], other.id, activeTabId)
      }),

    setActivePane: (paneId) =>
      set((state) => {
        const norm = snapshot(state)
        if (!norm.centerPanes.some((p) => p.id === paneId)) return state
        return normalizeCenterPanes(norm.centerPanes, state.centerTabs, null, paneId)
      }),

    setPaneActiveTab: (paneId, tabId) =>
      set((state) => {
        const norm = snapshot(state)
        const pane = norm.centerPanes.find((p) => p.id === paneId)
        if (!pane || !pane.tabIds.includes(tabId)) return state
        const panes = norm.centerPanes.map((p) =>
          p.id === paneId ? { ...p, activeTabId: tabId } : p,
        )
        const activeTabId = paneId === norm.activePaneId ? tabId : norm.activeCenterTabId
        return applyPanes(state.centerTabs, panes, norm.activePaneId, activeTabId)
      }),

    setCenterPaneRatio: (ratio) => set({ centerPaneRatio: clampCenterPaneRatio(ratio) }),

    setCenterPaneAxis: (axis) => set({ centerPaneAxis: normalizeCenterPaneAxis(axis) }),

    setCenterPaneColumnRatio: (ratio) =>
      set({ centerPaneColumnRatio: clampCenterPaneRatio(ratio) }),

    collapseAddonTabs: (packNames) =>
      set((state) => {
        const names = new Set(packNames.filter((name) => name.length > 0))
        if (names.size === 0) return state
        const norm = snapshot(state)
        // Порядок вкладок: сначала секции (их порядок), затем оставшиеся (сироты).
        const byId = new Map(state.centerTabs.map((tab) => [tab.id, tab]))
        const ordered: CenterTab[] = []
        const seenIds = new Set<string>()
        for (const pane of norm.centerPanes) {
          for (const id of pane.tabIds) {
            const tab = byId.get(id)
            if (!tab || seenIds.has(id)) continue
            seenIds.add(id)
            ordered.push(tab)
          }
        }
        for (const tab of state.centerTabs) {
          if (seenIds.has(tab.id)) continue
          seenIds.add(tab.id)
          ordered.push(tab)
        }
        // Первая вкладка пака — оставляемая; все id вкладок пака → `addon-<pack>`.
        const groups = new Map<string, { tab: CenterTab; canonicalId: string; ids: Set<string> }>()
        const idMap = new Map<string, { canonicalId: string; keptId: string }>()
        for (const tab of ordered) {
          if (tab.type !== 'addon-panel') continue
          const pack = tab.data.addonPack
          if (!pack || !names.has(pack)) continue
          const canonicalId = `addon-${pack}`
          let group = groups.get(pack)
          if (!group) {
            group = { tab, canonicalId, ids: new Set<string>() }
            groups.set(pack, group)
          }
          group.ids.add(tab.id)
          idMap.set(tab.id, { canonicalId, keptId: group.tab.id })
        }
        // Уже свёрнуто (одна вкладка с каноническим id) — ничего не меняем.
        let changed = false
        for (const group of groups.values()) {
          if (group.ids.size > 1 || group.tab.id !== group.canonicalId) {
            changed = true
            break
          }
        }
        if (!changed) return state
        // Вкладки: одна каноническая на пак (на месте первой), дубли убираем.
        const centerTabs: CenterTab[] = []
        for (const tab of state.centerTabs) {
          const mapped = idMap.get(tab.id)
          if (!mapped) {
            centerTabs.push(tab)
            continue
          }
          if (tab.id === mapped.keptId) {
            centerTabs.push(
              tab.id === mapped.canonicalId ? tab : { ...tab, id: mapped.canonicalId },
            )
          }
        }
        // Секции: дубли удаляются, оставленная вкладка получает канонический id.
        const paneOfKept = new Map<string, string>()
        const panes = norm.centerPanes.map((pane) => {
          const tabIds: string[] = []
          for (const id of pane.tabIds) {
            const mapped = idMap.get(id)
            if (!mapped) {
              if (!tabIds.includes(id)) tabIds.push(id)
              continue
            }
            if (id !== mapped.keptId) continue
            if (!tabIds.includes(mapped.canonicalId)) tabIds.push(mapped.canonicalId)
            paneOfKept.set(mapped.canonicalId, pane.id)
          }
          const mappedActive = pane.activeTabId ? idMap.get(pane.activeTabId) : undefined
          const activeTabId = mappedActive ? mappedActive.canonicalId : pane.activeTabId
          return { ...pane, tabIds, activeTabId }
        })
        const activeMapped = state.activeCenterTabId
          ? idMap.get(state.activeCenterTabId)
          : undefined
        const nextActiveTabId = activeMapped ? activeMapped.canonicalId : state.activeCenterTabId
        // Активной была удалённая вкладка — активной секцией становится секция
        // оставленной вкладки (если она ещё существует).
        const nextActivePaneId =
          activeMapped && state.activeCenterTabId !== activeMapped.keptId
            ? (paneOfKept.get(activeMapped.canonicalId) ?? norm.activePaneId)
            : norm.activePaneId
        return applyPanes(centerTabs, panes, nextActivePaneId, nextActiveTabId)
      }),

    remapFileTabs: (sourceProjectId, sourcePath, targetProjectId, targetPath) =>
      set((state) => {
        // 1. Собрать ремап затронутых вкладок viewer/editor.
        const remapped = new Map<string, CenterTab>()
        const newIds = new Set<string>()
        for (const tab of state.centerTabs) {
          if (tab.type !== 'file-viewer' && tab.type !== 'file-editor') continue
          const { projectId, filePath } = tab.data
          if (projectId !== sourceProjectId || !filePath) continue
          const isSelf = filePath === sourcePath
          const isDescendant = filePath.startsWith(`${sourcePath}/`)
          if (!isSelf && !isDescendant) continue
          const rest = filePath.slice(sourcePath.length) // '' или '/...'
          const newFilePath = `${targetPath}${rest}`
          const prefix = tab.type === 'file-editor' ? 'edit' : 'file'
          const newId = `${prefix}-${targetProjectId}/${newFilePath}`
          if (newId === tab.id && projectId === targetProjectId && filePath === newFilePath) continue
          remapped.set(tab.id, {
            ...tab,
            id: newId,
            title: newFilePath.split('/').pop() ?? newFilePath,
            data: { ...tab.data, projectId: targetProjectId, filePath: newFilePath },
          })
          newIds.add(newId)
        }
        if (remapped.size === 0) return state

        // 2. Чужие (не перемапленные) вкладки, чей id занят перемапленной,
        // удаляем — их файл перезаписан/перенесён; приоритет у перемапленной.
        let nextActive = state.activeCenterTabId
        const removedIds = new Set<string>()
        const centerTabs: CenterTab[] = []
        for (const tab of state.centerTabs) {
          const mapped = remapped.get(tab.id)
          if (mapped) {
            centerTabs.push(mapped)
            continue
          }
          if (newIds.has(tab.id)) {
            removedIds.add(tab.id)
            continue
          }
          centerTabs.push(tab)
        }

        // 3. Активная вкладка: перемапленную — перевести на новый id; если
        // активной была удалённая чужая — ею становится перемапленная с тем же id.
        if (state.activeCenterTabId && remapped.has(state.activeCenterTabId)) {
          nextActive = remapped.get(state.activeCenterTabId)!.id
        } else if (nextActive && removedIds.has(nextActive)) {
          for (const mapped of remapped.values()) {
            if (mapped.id === nextActive) {
              nextActive = mapped.id
              break
            }
          }
        }

        if (
          centerTabs.length === state.centerTabs.length &&
          centerTabs.every((tab, i) => tab === state.centerTabs[i])
        ) {
          return state
        }

        // 4. Колонки: обновить id вкладок и активные вкладки колонок.
        const norm = snapshot(state)
        const mapId = (id: string): string | null => {
          const mapped = remapped.get(id)
          if (mapped) return mapped.id
          if (removedIds.has(id)) {
            for (const candidate of remapped.values()) {
              if (candidate.id === id) return candidate.id
            }
            return null
          }
          return id
        }
        const panes = norm.centerPanes.map((pane) => {
          const tabIds: string[] = []
          for (const id of pane.tabIds) {
            const mappedId = mapId(id)
            if (mappedId && !tabIds.includes(mappedId)) tabIds.push(mappedId)
          }
          const mappedActive = pane.activeTabId ? mapId(pane.activeTabId) : null
          const activeTabId =
            mappedActive && tabIds.includes(mappedActive) ? mappedActive : (tabIds[0] ?? null)
          return { ...pane, tabIds, activeTabId }
        })
        const next = normalizeCenterPanes(panes, centerTabs, nextActive, norm.activePaneId)
        return { centerTabs, ...next }
      }),
  }
}
