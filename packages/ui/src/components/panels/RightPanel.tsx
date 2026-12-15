import React, { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useUIStore } from '@/stores/useUIStore'
import { useI18n } from '@/lib/i18n'
import { useAdaptiveIcons } from '@/hooks/useAdaptiveIcons'
import { cn } from '@/lib/utils'
import { ContextTab } from './ContextTab'
import { ReferencesTab } from './ReferencesTab'
import { PanelTab } from './PanelTab'
import { PanelTabs, type PanelTabItem } from './PanelTabs'
import { PanelTabActiveProvider } from './panelTabActive'

export { PanelTabActiveProvider, usePanelTabActive } from './panelTabActive'

/**
 * Тяжёлые вкладки правой панели грузятся лениво (`import()`): их код не входит
 * в entry-чанк и подтягивается при первом открытии вкладки (кэш отдаёт чанк
 * мгновенно при повторных переключениях). Лёгкие вкладки (контекст по умолчанию,
 * ссылки) остаются синхронными.
 */
const StatsTab = lazy(() => import('./StatsTab').then((m) => ({ default: m.StatsTab })))
const MemoryTab = lazy(() => import('./MemoryTab').then((m) => ({ default: m.MemoryTab })))
const SessionSettingsTab = lazy(() =>
  import('./SessionSettingsTab').then((m) => ({ default: m.SessionSettingsTab })),
)
const ProjectTab = lazy(() => import('./ProjectTab').then((m) => ({ default: m.ProjectTab })))
const AutomationTab = lazy(
  () => import('./automation/AutomationTab').then((m) => ({ default: m.AutomationTab })),
)
const ProcessesTab = lazy(() => import('./ProcessesTab').then((m) => ({ default: m.ProcessesTab })))
// PROP-145: секреты (vault + карта обфускации сессии) — отдельный ленивый чанк:
// код vault (`components/vault/*`, валидация значения) не входит в entry правой
// панели.
const SecretsTab = lazy(() => import('./SecretsTab').then((m) => ({ default: m.SecretsTab })))

/** Заглушка на время загрузки ленивой вкладки — пустое тело + отложенная полоса. */
function TabLoadingFallback() {
  return <PanelTab loading />
}

/**
 * Прогрев ленивых чанков вкладок в простое: первое открытие вкладки не ждёт
 * сеть. Тот же `import()` переиспользует уже созданный чанк.
 */
const WARM_TAB_IMPORTS: Array<() => Promise<unknown>> = [
  () => import('./StatsTab'),
  () => import('./MemoryTab'),
  () => import('./SessionSettingsTab'),
  () => import('./ProjectTab'),
  () => import('./automation/AutomationTab'),
  () => import('./ProcessesTab'),
  () => import('./SecretsTab'),
]

// ADR-071: верхний ряд правой панели — «Сессия», «Проект», «Контекст», «Статистика».
export const RIGHT_TABS = [
  { id: 'params', icon: 'settings-3' as const, labelKey: 'rightPanel.tab.session' },
  { id: 'project', icon: 'folder-3' as const, labelKey: 'rightPanel.tab.project' },
  { id: 'context', icon: 'file-text' as const, labelKey: 'rightPanel.tab.context' },
  { id: 'stats', icon: 'bar-chart-2' as const, labelKey: 'rightPanel.tab.stats' },
  { id: 'memory', icon: 'brain' as const, labelKey: 'rightPanel.tab.memory' },
  { id: 'references', icon: 'link' as const, labelKey: 'rightPanel.tab.references' },
  // PROP-141 (этап 7b): «Автоматизация» — расписания, таймеры и будильники.
  { id: 'automation', icon: 'calendar-schedule' as const, labelKey: 'rightPanel.tab.automation' },
  // PROP-096/097: единый реестр фоновых процессов и фоновых саб-агентов.
  { id: 'processes', icon: 'terminal-box' as const, labelKey: 'rightPanel.tab.processes' },
  // PROP-145: секреты — три блока (сессия, проект, инстанс), значения write-only.
  { id: 'secrets', icon: 'shield-keyhole' as const, labelKey: 'rightPanel.tab.secrets' },
] as const

/**
 * Сессионные вкладки правой панели — те, что живут в контексте сессии.
 *
 * В режиме выделенного проекта (`selectedProjectId`) сессии нет: вкладки
 * остаются в списке, но становятся недоступны («Нужна сессия»). Проектные
 * вкладки («Проект», «Автоматизация», «Процессы») доступны всегда.
 */
const SESSION_SCOPED_TABS = new Set<string>(['params', 'context', 'stats', 'memory', 'references'])

export const RightPanel: React.FC = () => {
  const { t } = useI18n()
  const rightPanelTab = useUIStore(s => s.rightPanelTab)
  const setRightPanelTab = useUIStore(s => s.setRightPanelTab)
  const centerTabs = useUIStore(s => s.centerTabs)
  const activeCenterTabId = useUIStore(s => s.activeCenterTabId)
  const selectedProjectId = useUIStore(s => s.selectedProjectId)
  const activeTab = centerTabs.find((t) => t.id === activeCenterTabId)
  const sessionId = activeTab?.data?.sessionId

  const tabs = RIGHT_TABS

  // Режим выделенного проекта: сессии нет — сессионные вкладки недоступны.
  const projectScope = !!selectedProjectId

  // Миграция сохранённого состояния: у пользователей в localStorage остался id
  // удалённой вкладки «Обфускация» — карта обфускации теперь блок вкладки «Секреты».
  useEffect(() => {
    if (rightPanelTab === 'obfuscation') {
      setRightPanelTab('secrets')
    }
  }, [rightPanelTab, setRightPanelTab])

  // Нормализация: активная сессионная вкладка в режиме выделенного проекта
  // недоступна — переключаем на проектную.
  useEffect(() => {
    if (!projectScope) return
    if (SESSION_SCOPED_TABS.has(rightPanelTab)) {
      setRightPanelTab('project')
    }
  }, [projectScope, rightPanelTab, setRightPanelTab])

  // Посещённые вкладки остаются смонтированными (скрываются, а не размонтируются):
  // переключение не теряет состояние вкладки и не монтирует её повторно.
  const [visited, setVisited] = useState<Set<string>>(() => new Set([rightPanelTab]))
  useEffect(() => {
    setVisited((prev) => {
      if (prev.has(rightPanelTab)) return prev
      const next = new Set(prev)
      next.add(rightPanelTab)
      return next
    })
  }, [rightPanelTab])

  // Прогрев ленивых чанков вкладок в простое (как у модалок в App.tsx).
  useEffect(() => {
    const warm = () => {
      for (const load of WARM_TAB_IMPORTS) void load()
    }
    const idle = window.requestIdleCallback?.bind(window)
    if (!idle) {
      const timer = window.setTimeout(warm, 3000)
      return () => window.clearTimeout(timer)
    }
    const handle = idle(warm, { timeout: 8000 })
    return () => window.cancelIdleCallback?.(handle)
  }, [])

  const firstRow = tabs.slice(0, 4)
  const secondRow = tabs.slice(4)

  const containerRef = useRef<HTMLDivElement>(null)
  const iconsOnly = useAdaptiveIcons(containerRef)

  // В режиме выделенного проекта сессионные вкладки остаются в списке, но
  // недоступны — подсказка объясняет, чего не хватает.
  const isTabDisabled = (tab: PanelTabItem) =>
    projectScope && SESSION_SCOPED_TABS.has(tab.id)
  const titleFor = (tab: PanelTabItem, disabled: boolean) =>
    disabled ? t('rightPanel.tab.requiresSession') : t(tab.labelKey)

  /** Содержимое вкладки по её id. */
  const renderTab = (id: string): React.ReactNode => {
    switch (id) {
      case 'stats':
        return <StatsTab />
      case 'memory':
        return <MemoryTab />
      case 'params':
        return <SessionSettingsTab />
      case 'project':
        return <ProjectTab />
      case 'context':
        return <ContextTab />
      case 'references':
        return sessionId ? (
          <ReferencesTab sessionId={sessionId} />
        ) : (
          <PanelTab>
            <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
              {t('reference.empty')}
            </div>
          </PanelTab>
        )
      case 'secrets':
        return <SecretsTab />
      case 'automation':
        return <AutomationTab />
      case 'processes':
        return <ProcessesTab />
      default:
        return null
    }
  }

  // Непосещённые и недоступные вкладки не рендерятся.
  const mountedTabs = tabs.filter((tab) => visited.has(tab.id) && !isTabDisabled(tab))

  return (
    <div className="flex h-full flex-col">
      <div ref={containerRef} className="flex flex-col gap-1 shrink-0 px-2 py-1">
        <PanelTabs
          tabs={firstRow}
          activeId={rightPanelTab}
          onSelect={setRightPanelTab}
          iconsOnly={iconsOnly}
          isDisabled={isTabDisabled}
          titleFor={titleFor}
        />
        <PanelTabs
          tabs={secondRow}
          activeId={rightPanelTab}
          onSelect={setRightPanelTab}
          iconsOnly={iconsOnly}
          isDisabled={isTabDisabled}
          titleFor={titleFor}
        />
      </div>
      <div className="flex-1 min-h-0">
        {mountedTabs.map((tab) => {
          const isActive = rightPanelTab === tab.id
          return (
            <div
              key={tab.id}
              hidden={!isActive}
              className={cn('h-full', !isActive && 'hidden')}
              data-testid={`right-tab-pane-${tab.id}`}
              data-active={isActive ? 'true' : 'false'}
            >
              <PanelTabActiveProvider active={isActive}>
                {/* У каждой вкладки свой Suspense: загрузка новой ленивой вкладки
                    не подменяет фоллбеком уже показанную. */}
                <Suspense fallback={<TabLoadingFallback />}>{renderTab(tab.id)}</Suspense>
              </PanelTabActiveProvider>
            </div>
          )
        })}
      </div>
    </div>
  )
}
