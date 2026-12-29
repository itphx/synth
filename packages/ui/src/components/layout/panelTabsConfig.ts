// ADR-166 §5: состав системных вкладок обеих панелей — общий модуль без
// циклов. Его читают левая/правая панели (`PanelTabs` на мобильном) и рейки
// панелей (`PanelRail` на десктопе): список вкладок и порядок не меняются.

import type { IconName } from '@/components/icon/Icon'

export interface PanelTabItem {
  id: string
  icon: IconName
  labelKey: string
}

/** Системные вкладки левой панели (ADR-071, ADR-101). */
export const LEFT_TABS: readonly PanelTabItem[] = [
  { id: 'projects', icon: 'folder-3', labelKey: 'leftPanel.tab.projects' },
  { id: 'files', icon: 'file-text', labelKey: 'leftPanel.tab.files' },
  { id: 'git', icon: 'git-branch', labelKey: 'leftPanel.tab.git' },
  // ADR-101 (Э7): пайплайны проекта (дерево проект → пайплайн).
  { id: 'pipelines', icon: 'links-line', labelKey: 'leftPanel.tab.pipelines' },
]

/** Системные вкладки правой панели — 9 вкладок (ADR-071, PROP-141, PROP-096/097, PROP-145). */
export const RIGHT_TABS: readonly PanelTabItem[] = [
  { id: 'params', icon: 'chat-ai-4-line', labelKey: 'rightPanel.tab.session' },
  { id: 'project', icon: 'folder-3', labelKey: 'rightPanel.tab.project' },
  { id: 'context', icon: 'file-text', labelKey: 'rightPanel.tab.context' },
  { id: 'stats', icon: 'bar-chart-2', labelKey: 'rightPanel.tab.stats' },
  { id: 'memory', icon: 'brain', labelKey: 'rightPanel.tab.memory' },
  { id: 'references', icon: 'link', labelKey: 'rightPanel.tab.references' },
  // PROP-141 (этап 7b): «Автоматизация» — расписания, таймеры и будильники.
  { id: 'automation', icon: 'calendar-schedule', labelKey: 'rightPanel.tab.automation' },
  // PROP-096/097: единый реестр фоновых процессов и фоновых саб-агентов.
  { id: 'processes', icon: 'terminal-box', labelKey: 'rightPanel.tab.processes' },
  // PROP-145: секреты — три блока (сессия, проект, инстанс), значения write-only.
  { id: 'secrets', icon: 'shield-keyhole', labelKey: 'rightPanel.tab.secrets' },
]

/**
 * Сессионные вкладки правой панели — те, что живут в контексте сессии.
 *
 * В режиме выделенного проекта (`selectedProjectId`) сессии нет: вкладки
 * остаются в списке, но становятся недоступны («Нужна сессия»). Проектные
 * вкладки («Проект», «Автоматизация», «Процессы») доступны всегда.
 */
export const SESSION_SCOPED_TABS = new Set<string>([
  'params',
  'context',
  'stats',
  'memory',
  'references',
])

/**
 * ADR-166 §5: labelKey активной вкладки панели по её id — имя открытой вкладки
 * в шапке панели (на десктопе переключатель в рейке иконок, название иначе не
 * видно). Неизвестный id — `undefined` (шапка без имени).
 */
export function panelTabLabelKey(
  side: 'left' | 'right',
  tabId: string,
): string | undefined {
  const tabs = side === 'left' ? LEFT_TABS : RIGHT_TABS
  return tabs.find((tab) => tab.id === tabId)?.labelKey
}
