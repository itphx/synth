import { useMemo, useCallback, useEffect, useState, useRef } from 'react'
import { cn } from '@/lib/utils'
import { Icon } from '../icon/Icon'
import { useI18n } from '@/lib/i18n'
import { useUIStore } from '../../stores/useUIStore'
import { useWorkModalStore } from '@/stores/workModalStore'
import { useProjectsStore } from '../../stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useNotification } from '@/hooks/useNotification'
import { useAuthStore } from '@/stores/authStore'
import {
  CONTEXT_LEVEL_CLASSES,
  useContextWindowUsage,
} from '@/hooks/useContextWindowUsage'
import { QuickSettingsPopup } from '../auth/QuickSettingsPopup'
import { AnalyticsButton } from './AnalyticsButton'
import { NotificationPopup } from './NotificationPopup'
import { GlobalTransportIndicator } from './GlobalTransportIndicator'
import { HybridStatusIndicator } from './HybridStatusIndicator'
import { PwaInstallButton } from './PwaInstallButton'
import { WorkModal, type WorkTab } from '../panels/work/WorkModal'
import { canEditProjectContent } from '@/lib/projectAccess'
import { canEditSessionContent } from '@/lib/sessionAccess'
import { useDevice } from '@/hooks/useDevice'
import { resolveIconName, resolveIconColor } from '@/lib/entityIcon'
import { useWorktreesStore, findWorktree } from '@/stores/worktreesStore'

interface HeaderProps {
  onSettingsClick: () => void
}

/**
 * Имя каталога из абсолютного пути — фолбэк для индикатора worktree,
 * когда записи ещё нет в инвентаре проекта (список не загружен).
 */
function pathBasename(path: string): string {
  const parts = path.replace(/[/\\]+$/, '').split(/[/\\]/)
  return parts[parts.length - 1] || path
}

export const Header = ({ onSettingsClick }: HeaderProps) => {
  const { t } = useI18n()
  const { notify } = useNotification()
  const leftPanel = useUIStore((s) => s.leftPanel)
  const rightPanel = useUIStore((s) => s.rightPanel)
  const toggleLeftPanel = useUIStore((s) => s.toggleLeftPanel)
  const toggleRightPanel = useUIStore((s) => s.toggleRightPanel)
  const setSettingsDialogOpen = useUIStore((s) => s.setSettingsDialogOpen)
  const setLogsDialogOpen = useUIStore((s) => s.setLogsDialogOpen)
  const setAnalyticsDialogOpen = useUIStore((s) => s.setAnalyticsDialogOpen)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const closeTab = useUIStore((s) => s.closeTab)
  const mobileLeftOpen = useUIStore((s) => s.mobileLeftOpen)
  const mobileRightOpen = useUIStore((s) => s.mobileRightOpen)
  const setMobileLeftOpen = useUIStore((s) => s.setMobileLeftOpen)
  const setMobileRightOpen = useUIStore((s) => s.setMobileRightOpen)
  const setRightPanelTab = useUIStore((s) => s.setRightPanelTab)
  const user = useAuthStore((s) => s.user)
  const deployment = useAuthStore((s) => s.deployment)
  const { deviceType } = useDevice()
  const isMobile = deviceType !== 'desktop'
  const projects = useProjectsStore((s) => s.projects)

  const activeTab = centerTabs.find((tab) => tab.id === activeCenterTabId)

  const headerProject = useMemo(
    () => (activeTab?.data.projectId ? projects.find((p) => p.id === activeTab.data.projectId) : undefined),
    [activeTab, projects],
  )
  const headerTitle = headerProject?.name || 'Synth'
  const headerIcon = resolveIconName(headerProject?.icon) ?? (headerProject ? 'folder-3' : undefined)
  const headerIconColor = resolveIconColor(headerProject?.color)

  const isChatTab = activeTab?.type === 'chat'
  const isFileViewer = activeTab?.type === 'file-viewer'
  const isFileEditor = activeTab?.type === 'file-editor'
  const isCommitDetail = activeTab?.type === 'commit-detail'
  // Кнопки файловой вкладки живут в панели самой вкладки; в шапке — только
  // имя проекта и путь файла относительно workspace.
  const fileTabPath =
    (isFileViewer || isFileEditor) ? activeTab?.data.filePath : undefined

  // Процент контекстного окна — из общего хука (тот же, что в правой панели).
  const sessionId = activeTab?.data?.sessionId
  const sessions = useSessionsStore((s) => s.sessions)
  const activeSession = sessionId ? sessions.find((s) => s.id === sessionId) : undefined

  // PROP-054 / ADR-130: рабочая область из шапки — доступна для чат-вкладки.
  const [workOpen, setWorkOpen] = useState(false)
  // ADR-166 §3: запрос открытия рабочего окна из рейки панелей («Канбан»).
  // Новый `nonce` в запросе пересоздаёт окно (сброс внутренней вкладки на
  // `board`, даже если пользователь переключался внутри окна).
  const workModalRequest = useWorkModalStore((s) => s.request)
  const [workInitialTab, setWorkInitialTab] = useState<WorkTab>('board')
  const [workModalKey, setWorkModalKey] = useState(0)
  // Уже обработанный запрос не переигрывается при перемонтировании Header
  // (смена зоны устройства) — реагируем только на новый `nonce`.
  const lastWorkRequestNonce = useRef(useWorkModalStore.getState().request?.nonce ?? 0)
  useEffect(() => {
    if (!workModalRequest) return
    if (workModalRequest.nonce <= lastWorkRequestNonce.current) return
    lastWorkRequestNonce.current = workModalRequest.nonce
    setWorkInitialTab(workModalRequest.tab)
    setWorkModalKey((key) => key + 1)
    setWorkOpen(true)
  }, [workModalRequest])
  const workProjectId = activeSession?.project_id ?? null
  const workProject = workProjectId ? projects.find((p) => p.id === workProjectId) : undefined
  const canEditWork = canEditProjectContent(workProject, user, {
    standalone: deployment === 'standalone',
  })
  const canEditWorkTodos = canEditSessionContent(activeSession, user, workProject, {
    standalone: deployment === 'standalone',
  })

  const {
    inputTokens: contextInputTokens,
    windowTokens: contextWindowTokens,
    percent: windowPercent,
    isEstimated: contextEstimated,
    level: contextLevel,
  } = useContextWindowUsage(sessionId)
  const contextLevelClasses = CONTEXT_LEVEL_CLASSES[contextLevel]
  // `≈` — окно модели не задано, используется оценка (фоллбэк 200k).
  const contextTitle = `${contextInputTokens.toLocaleString()} / ${contextEstimated ? '≈' : ''}${contextWindowTokens.toLocaleString()} (${windowPercent}%)`

  // ADR-114 §9: индикатор привязки сессии к worktree. Имя — из инвентаря
  // проекта (по `worktree_id`), фолбэк — имя каталога на диске.
  const worktreesByProject = useWorktreesStore((s) => s.byProject)
  const sessionWorktree = activeSession?.worktree ?? null
  const worktreeName = useMemo(() => {
    if (!sessionWorktree) return null
    const record = findWorktree({ byProject: worktreesByProject }, sessionWorktree.worktree_id)
    return record?.name ?? pathBasename(sessionWorktree.directory)
  }, [sessionWorktree, worktreesByProject])

  const handleWorktreeClick = useCallback(() => {
    setRightPanelTab('project')
    if (isMobile) setMobileRightOpen(true)
  }, [setRightPanelTab, setMobileRightOpen, isMobile])

  const handleCommitCopy = useCallback(() => {
    if (activeTab?.data.commitHash) {
      navigator.clipboard.writeText(activeTab.data.commitHash)
      notify({ text: t('commit.copied'), type: 'info', category: 'connection' })
    }
  }, [activeTab, t, notify])

  const handleCommitClose = useCallback(() => {
    if (activeTab) closeTab(activeTab.id)
  }, [activeTab, closeTab])

  const workModal = (
    <WorkModal
      key={workModalKey}
      open={workOpen}
      onOpenChange={setWorkOpen}
      projectId={workProjectId}
      sessionId={sessionId ?? null}
      initialTab={workInitialTab}
      canEdit={canEditWork}
      canEditTodos={canEditWorkTodos}
      testId="header-work-modal"
    />
  )

  if (isMobile) {
    const canSeeLogs = !!user?.roles?.some((r) => r === 'ADMIN' || r === 'AUDITOR')
    const iconBtn = 'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground'
    return (
      <>
        <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border/70 bg-background px-2">
        <button
          onClick={() => setMobileLeftOpen(!mobileLeftOpen)}
          className={iconBtn}
          title={t('header.showLeftPanel')}
          aria-label={t('header.showLeftPanel')}
        >
          <Icon name="layout-left" className="h-5 w-5" />
        </button>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold text-foreground">
          {headerIcon && (
            <Icon name={headerIcon} className="size-4 shrink-0" style={headerIconColor ? { color: headerIconColor } : undefined} />
          )}
          <span className="truncate">{headerTitle}</span>
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          <GlobalTransportIndicator />
          {deviceType === 'tablet' && <HybridStatusIndicator />}
          {worktreeName && sessionWorktree && (
            <button
              onClick={handleWorktreeClick}
              className="flex h-9 max-w-[9rem] items-center gap-1 rounded-lg px-1.5 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
              title={t('worktrees.header.badgeTitle')}
              aria-label={t('worktrees.header.badge', { name: worktreeName, branch: sessionWorktree.branch })}
              data-testid="header-worktree-indicator"
            >
              <Icon name="git-branch" className="size-4 shrink-0" />
              <span className="truncate text-[0.625rem]">
                {t('worktrees.header.badge', { name: worktreeName, branch: sessionWorktree.branch })}
              </span>
            </button>
          )}
          <NotificationPopup />
          <AnalyticsButton />
          <PwaInstallButton />
          <QuickSettingsPopup
            onSettingsClick={onSettingsClick}
            onAnalyticsClick={() => setAnalyticsDialogOpen(true)}
          />
          {deviceType === 'tablet' && canSeeLogs && (
            <button
              onClick={() => setLogsDialogOpen(true)}
              className={iconBtn}
              title={t('header.logs')}
              aria-label={t('header.logs')}
            >
              <Icon name="file-list" className="h-5 w-5" />
            </button>
          )}
          {deviceType === 'tablet' && (
            <button
              onClick={() => setSettingsDialogOpen(true)}
              className={iconBtn}
              title={t('header.settings')}
              aria-label={t('header.settings')}
            >
              <Icon name="settings-3" className="h-5 w-5" />
            </button>
          )}
          <button
            onClick={() => setMobileRightOpen(!mobileRightOpen)}
            className={iconBtn}
            title={t('header.showRightPanel')}
            aria-label={t('header.showRightPanel')}
          >
            <Icon name="layout-right" className="h-5 w-5" />
          </button>
        </div>
        </header>
        {workModal}
      </>
    )
  }

  return (
    <>
      <header className="flex h-9 items-center justify-between px-3 bg-background">
      <div className="flex items-center gap-3 min-w-0">
        {!leftPanel.isOpen && (
          <button
            onClick={toggleLeftPanel}
            className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
            title={t('header.showLeftPanel')}
          >
            <Icon name="layout-left" className="h-5 w-5" />
          </button>
        )}

        <span className="flex items-center gap-1.5 font-semibold text-foreground shrink-0">
          {headerIcon && (
            <Icon name={headerIcon} className="size-4 shrink-0" style={headerIconColor ? { color: headerIconColor } : undefined} />
          )}
          {headerTitle}
        </span>

        {/* Chat context — always visible */}
        {isChatTab && (
          <div className="flex items-center gap-1 ml-1">
            <div
              className="flex items-center gap-1"
              title={contextTitle}
              data-testid="header-context"
              data-level={contextLevel}
            >
              <div className="h-1.5 w-12 rounded-full bg-foreground/10 overflow-hidden">
                <div
                  className={cn('h-1.5 rounded-full transition-all', contextLevelClasses.bar)}
                  style={{ width: `${windowPercent}%` }}
                />
              </div>
              <span className={cn('text-[0.625rem] tabular-nums device-hide-label', contextLevelClasses.text)}>
                {windowPercent}%
              </span>
            </div>
          </div>
        )}

        {/* Путь файловой вкладки: действия — в панели самой вкладки. */}
        {fileTabPath && (
          <span
            className="ml-1 max-w-[16.25rem] truncate font-mono text-xs text-muted-foreground"
            data-testid="header-file-path"
            title={fileTabPath}
          >
            {fileTabPath}
          </span>
        )}

        {/* Commit detail toolbar */}
        {isCommitDetail && activeTab && (
          <div className="flex items-center gap-1 ml-1">
            <code className="text-[0.625rem] font-mono text-muted-foreground bg-interactive rounded px-1.5 py-px">
              {activeTab.data.commitHash?.slice(0, 7)}
            </code>
            <button
              onClick={handleCommitCopy}
              className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
              title={t('commit.copy')}
            >
              <Icon name="file-copy" className="size-3.5" />
            </button>
            <button
              onClick={handleCommitClose}
              className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
              title={t('common.close')}
            >
              <Icon name="x" className="size-3.5" />
            </button>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <GlobalTransportIndicator />
        <HybridStatusIndicator />
        {worktreeName && sessionWorktree && (
          <button
            onClick={handleWorktreeClick}
            className="flex max-w-[14rem] items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
            title={t('worktrees.header.badgeTitle')}
            aria-label={t('worktrees.header.badge', { name: worktreeName, branch: sessionWorktree.branch })}
            data-testid="header-worktree-indicator"
          >
            <Icon name="git-branch" className="size-3.5 shrink-0" />
            <span className="truncate text-[0.625rem]">
              {t('worktrees.header.badge', { name: worktreeName, branch: sessionWorktree.branch })}
            </span>
          </button>
        )}
        <NotificationPopup />
        <AnalyticsButton />
        <QuickSettingsPopup
          onSettingsClick={onSettingsClick}
          onAnalyticsClick={() => setAnalyticsDialogOpen(true)}
        />

        {(user?.roles?.includes('ADMIN') || user?.roles?.includes('AUDITOR')) && (
          <button
            onClick={() => setLogsDialogOpen(true)}
            className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
            title={t('header.logs')}
          >
            <Icon name="file-list" className="h-5 w-5" />
          </button>
        )}

        <button
          onClick={() => setSettingsDialogOpen(true)}
          className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
          title={t('header.settings')}
        >
          <Icon name="settings-3" className="h-5 w-5" />
        </button>

        {!rightPanel.isOpen && (
          <button
            onClick={toggleRightPanel}
            className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
            title={t('header.showRightPanel')}
          >
            <Icon name="layout-right" className="h-5 w-5" />
          </button>
        )}
      </div>
      </header>
      {workModal}
    </>
  )
}
