import { useState, useCallback, useRef, useMemo, useEffect } from 'react'
import type { ReactNode } from 'react'
import { useUIStore, OTHER_PROJECTS_COLLAPSE_KEY } from '@/stores/useUIStore'
import { cn } from '@/lib/utils'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore, NO_PROJECT_SCOPE_KEY } from '@/stores/sessionsStore'
import { useSessionsTreeStore } from '@/stores/useSessionsTreeStore'
import { useChatStore } from '@/stores/chatStore'
import { usePermissionStore } from '@/stores/permissionStore'
import { useQuestionStore } from '@/stores/questionStore'
import { useNotificationStore } from '@/stores/notificationStore'
import { useNotification } from '@/hooks/useNotification'
import { useHybridStore, selectIsOffline } from '@/stores/hybridStore'
import { useProcessesStore } from '@/stores/processesStore'
import { useTerminalsStore } from '@/stores/terminalsStore'
import { useTimersStore } from '@/stores/timersStore'
import { countSessionActivity, type SessionActivityCounts } from '@/lib/sessionActivity'
import { sessionBadgeState } from '@/lib/sessionBadgeState'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import type { IconName } from '@/components/icon/Icon'
import { useDevice } from '@/hooks/useDevice'
import { STALE_TURN_SILENCE_MS } from '@/hooks/useStaleTurnGuard'
import { synthApi } from '@/lib/api/synthApi'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { applyHistoryPage, sessionSilenceMs } from '@/stores/transportStore'
import type { EntityOrigin, ProjectData, SessionData } from '@/lib/api/synthApi'
import { resolveIconName, resolveIconColor } from '@/lib/entityIcon'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { formatRelativeTime } from '@/lib/formatDate'
import { TreeContainer, TreeNode, TreeChildren } from '@/components/tree'
import type { TreeNodeBase, TreeAction, ContextMenuEntry } from '@/components/tree'
import { OriginBadge } from '@/components/ui/OriginBadge'
import type { ContextMenuItem } from '@/components/ui/contextMenu'
import { confirm } from '@/lib/confirm'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { PublishProjectDialog } from '@/components/projects/PublishProjectDialog'
import { ForkProjectDialog } from '@/components/projects/ForkProjectDialog'
import { useAutoScroll } from './useAutoScroll'
import { useEnsureTreeLists } from '@/hooks/useEnsureTreeLists'
import { GroupNode } from './GroupNode'
import { compareTreeItems } from '@/lib/sessionTreeSort'
import { isArchived } from '@/lib/archive'
import { sessionChatTab } from '@/lib/chatTabs'
import { effectivePaneAxis, otherPaneSide } from '@/stores/centerTabs'
import { centerPaneOpenItems } from '@/lib/centerPaneMenu'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
// A3: мутации в дереве запрещены при недоступном хранилище.
import { useStorageMutationsBlocked } from '@/stores/storageHealthStore'

// PROP-154 (Ф1): признак архива — единый предикат `isArchived` из
// `@/lib/archive` (тот же, что в правой панели). `archived_at` — серверный
// факт: `null`/отсутствие — сущность активна. Архивная сессия остаётся в
// группе своего проекта (с бейджем «архив»), а архивный проект живёт в секции
// «Архив» — второй разбор архива (отдельный список с сервера) не нужен.

/**
 * Итог сессий проекта для бейджа группы: активные + архивные основные.
 *
 * Архивные сессии живут теми же строками внутри группы, поэтому бейдж без
 * архивного счётчика расходился бы с числом видимых строк. Счёт — серверный
 * (`GET /projects`); старого сервера без поля — `undefined` (фолбэк группы на
 * загруженный список).
 */
function projectSessionTotal(project: ProjectData): number | undefined {
  if (typeof project.main_session_count !== 'number') return undefined
  return project.main_session_count + (project.archived_session_count ?? 0)
}

/** Компактная сводка блокеров переноса из 409 `SESSION_HAS_ATTACHED_STATE`. */
function summarizeAttachedForDialog(details: Record<string, unknown> | null): string {
  if (!details) return ''
  const parts: string[] = []
  if (details.active_turn) parts.push('активный ход')
  const groups = [
    ['processes', 'процессы'],
    ['subagents', 'саб-агенты'],
    ['terminals', 'терминалы'],
    ['timers', 'таймеры'],
    ['alarms', 'будильники'],
    ['schedules', 'расписания'],
    ['worktree', 'worktree'],
  ] as const
  for (const [key, label] of groups) {
    const count = (details[key] as { count?: number } | undefined)?.count
    if (count) parts.push(`${label}: ${count}`)
  }
  return parts.length > 0 ? parts.join(', ') : 'нет'
}

// ---- Projects tab ----

/** Период обновления реестра активных прогонов (значки в дереве), мс. */
const ACTIVITY_RUNS_REFRESH_MS = 30_000
/** Период обновления списка живых терминалов (значки в дереве), мс. */
const ACTIVITY_TERMINALS_REFRESH_MS = 60_000
/** Период обновления списка активных таймеров (значки в дереве), мс. */
const ACTIVITY_TIMERS_REFRESH_MS = 30_000

/**
 * Значки активной фоновой работы в строке сессии.
 *
 * Показывают только то, что идёт **сейчас**: выполняющиеся фоновые процессы
 * и саб-агенты, живые терминалы и активные таймеры/будильники сессии. Цвет —
 * не единственный сигнал: у каждой иконки есть текстовая подпись
 * (`aria-label` + тултип) с числом.
 */
function SessionActivityBadge({ activity }: { activity?: SessionActivityCounts }) {
  const { t } = useI18n()
  if (!activity) return null

  const items: Array<{
    key: keyof SessionActivityCounts
    icon: IconName
    color: string
    labelKey: string
    testId: string
  }> = [
    {
      key: 'processes',
      icon: 'command',
      color: 'text-status-caution',
      labelKey: 'leftPanel.activity.process',
      testId: 'session-activity-processes',
    },
    {
      key: 'subagents',
      icon: 'robot-2',
      color: 'text-primary',
      labelKey: 'leftPanel.activity.subagent',
      testId: 'session-activity-subagents',
    },
    {
      key: 'terminals',
      icon: 'terminal-box',
      color: 'text-status-success',
      labelKey: 'leftPanel.activity.terminal',
      testId: 'session-activity-terminals',
    },
    // PROP-141: активные таймеры и будильники сессии.
    {
      key: 'timers',
      icon: 'time',
      color: 'text-status-info',
      labelKey: 'leftPanel.activity.timer',
      testId: 'session-activity-timers',
    },
    {
      key: 'alarms',
      icon: 'alarm',
      color: 'text-status-warning',
      labelKey: 'leftPanel.activity.alarm',
      testId: 'session-activity-alarms',
    },
  ]

  const visible = items.filter((item) => (activity[item.key] ?? 0) > 0)
  if (visible.length === 0) return null

  return (
    <span className="flex items-center gap-1" data-testid="session-activity">
      {visible.map((item) => {
        const count = activity[item.key] ?? 0
        const label = t(item.labelKey, { count })
        return (
          <Icon
            key={item.key}
            name={item.icon}
            className={cn('h-3 w-3 shrink-0', item.color)}
            role="img"
            aria-label={label}
            title={label}
            data-testid={item.testId}
          />
        )
      })}
    </span>
  )
}

export function ProjectsTab() {
  const { t } = useI18n()
  const { notify } = useNotification()
  const projects = useProjectsStore(s => s.projects)
  const loadProjects = useProjectsStore(s => s.loadProjects)
  const loadMoreProjects = useProjectsStore(s => s.loadMoreProjects)
  const projectsNextOffset = useProjectsStore(s => s.nextOffset)
  const loadingMoreProjects = useProjectsStore(s => s.loadingMore)
  const deleteProject = useProjectsStore(s => s.deleteProject)
  const sessions = useSessionsStore(s => s.sessions)
  const loadSessions = useSessionsStore(s => s.loadSessions)
  // Постраничная догрузка **по группам**: глобальной кнопки «Показать ещё сессии»
  // больше нет — она приносила строки всех проектов, а группа получала только
  // попавшее в страницу (см. `sessionsStore.loadSessionScope`).
  const sessionScopes = useSessionsStore(s => s.scopes)
  const loadSessionScope = useSessionsStore(s => s.loadSessionScope)
  const createSession = useSessionsStore(s => s.createSession)
  const forkSession = useSessionsStore(s => s.forkSession)
  const deleteSession = useSessionsStore(s => s.deleteSession)
  const moveSession = useSessionsStore(s => s.moveSession)
  // Диалог переноса сессии (DnD при 409 и пункт контекстного меню): выбор
  // проекта-цели + согласие на остановку живых ресурсов при блокерах.
  const [moveDialog, setMoveDialog] = useState<{
    sessionId: string
    sessionName: string
    currentProjectId: string | null
    targetProjectId: string | null
    attached: Record<string, unknown> | null
  } | null>(null)
  // Единый путь переноса с видимой обратной связью: тост об успехе, при 409
  // (живые ресурсы) — диалог с блокерами и согласием, при прочих ошибках — тост
  // с причиной. Раньше `moveSession` глотал ошибки и при подключённом
  // транспорте не трогал стор — DnD выглядел как «ничего не происходит».
  const moveSessionWithFeedback = useCallback(
    async (sessionId: string, targetProjectId: string | null, consent?: { stop_running: boolean; cancel_automations: boolean }) => {
      const targetName = targetProjectId
        ? projects.find((p) => p.id === targetProjectId)?.name ?? targetProjectId
        : t('leftPanel.noProject')
      try {
        await moveSession(sessionId, targetProjectId, consent)
        notify({
          text: targetProjectId
            ? t('projectTab.moveSession.moved', { name: targetName })
            : t('projectTab.moveSession.detached'),
          type: 'success',
          category: 'system',
          sessionId: sessionId || undefined,
        })
        // Счётчики групп/списки могли измениться — перечитываем проекты.
        await loadProjects()
        setMoveDialog(null)
        return true
      } catch (err) {
        const code = (err as { code?: unknown }).code
        if (code === 'SESSION_HAS_ATTACHED_STATE') {
          // Блокеры: открываем/обновляем диалог — человек решает, останавливать ли.
          const current = sessions.find((s) => s.id === sessionId)
          setMoveDialog({
            sessionId,
            sessionName: current?.name ?? sessionId,
            currentProjectId: current?.project_id ?? null,
            targetProjectId,
            attached: (err as { details?: Record<string, unknown> }).details ?? null,
          })
          return false
        }
        notify({
          text: t('projectTab.moveSession.error', { message: (err as Error).message }),
          type: 'error',
          category: 'error',
          sessionId: sessionId || undefined,
        })
        return false
      }
    },
    [moveSession, projects, sessions, loadProjects, notify, t],
  )
  const { isTouch, deviceType } = useDevice()
  const collapsedProjects = useUIStore((s) => s.collapsedProjects)
  const toggleProjectCollapse = useUIStore((s) => s.toggleProjectCollapse)
  const selectedProjectId = useUIStore((s) => s.selectedProjectId)
  const selectProject = useUIStore((s) => s.selectProject)
  const openTab = useUIStore((s) => s.openTab)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const moveSide = useUIStore((s) => otherPaneSide(s.centerPanes, s.activePaneId))
  const centerPaneAxis = useUIStore((s) => effectivePaneAxis(s.centerPaneAxis, deviceType))
  const forwardMode = useUIStore((s) => s.forwardMode)
  const selectionMode = useSessionsTreeStore(s => s.selectionMode)
  const selectedIds = useSessionsTreeStore(s => s.selectedIds)
  const toggleSelected = useSessionsTreeStore(s => s.toggleSelected)
  // PROP-154 (Ф2): «Избранное» (pinnedSessions/favoriteProjects) и режим
  // сортировки дерева (treeSortMode) — единый источник в userSettingsStore.
  const pinnedSessions = useUserSettingsStore(s => s.pinnedSessions)
  const favoriteProjects = useUserSettingsStore(s => s.favoriteProjects)
  const treeSortMode = useUserSettingsStore(s => s.treeSortMode)
  const togglePinnedSession = useUserSettingsStore(s => s.togglePinnedSession)
  const toggleFavoriteProject = useUserSettingsStore(s => s.toggleFavoriteProject)
  // PROP-154 (Ф1): мутации архива — read-only действия в контекстном меню
  // дерева; архивный состав приходит тем же списком сессий (`include_archived`).
  const archiveSession = useSessionsStore(s => s.archiveSession)
  const unarchiveSession = useSessionsStore(s => s.unarchiveSession)
  // Per-user настройки («Избранное»/режим сортировки): грузим при маунте панели
  // (без этого после перезагрузки дерево оставалось без «Избранного»).
  const loadUserSettings = useUserSettingsStore(s => s.load)
  const archiveProject = useProjectsStore(s => s.archiveProject)
  const unarchiveProject = useProjectsStore(s => s.unarchiveProject)
  // A3: недоступное хранилище — мутации в дереве (архив, завершение, избранное,
  // переименование, удаление, создание сессии) бессмысленны: сервер ответит
  // `503`, а запись в файловый фоллбек «потеряется» для БД. Пункты меню не прячем
  // по одному — весь блок мутаций заменяется одним неактивным пунктом с причиной
  // (тот же приём, что у сессии архивного проекта: человек видит, **почему**
  // пункта нет, а не «пропавшую» кнопку).
  const storageBlocked = useStorageMutationsBlocked()
  const storageBlockedItem: ContextMenuEntry = {
    label: t('storage.blocked.treeAction'),
    icon: 'error-warning' as const,
    disabled: true,
    onClick: () => {},
  }
  const turnBySession = useChatStore((s) => s.turnBySession)
  const queueBySession = useChatStore((s) => s.queueBySession)
  // Запросы подтверждения прав (`permission.asked`): ждём действия пользователя.
  const requestsBySession = usePermissionStore((s) => s.requestsBySession)
  // Открытые вопросы агента (`question`/`user_question.*`) — тоже «требуется
  // действие человека» и вход модели бейджа.
  const questionsBySession = useQuestionStore((s) => s.bySession)
  const sessionUnread = useNotificationStore((s) => s.sessionUnread)
  const clearSessionUnread = useNotificationStore((s) => s.clearSessionUnread)
  // Локальные метки «просмотрено» (вход модели бейджа): ключ увиденного исхода
  // совпал с текущим — человек его уже видел, красить нечего. Карта персистится
  // (переживает reload) — см. `notificationStore.ts`.
  const ackedTurnBySession = useNotificationStore((s) => s.ackedTurnBySession)
  // Фоновая активность сессий: значки в дереве (процессы, саб-агенты,
  // терминалы, таймеры/будильники). Реестры подгружаются уже при монтировании
  // панели — значки видны до открытия панели «Процессы»/«Автоматизация».
  const loadActiveRuns = useProcessesStore((s) => s.loadActive)
  const loadTerminals = useTerminalsStore((s) => s.load)
  const loadActiveTimers = useTimersStore((s) => s.loadActive)
  const runsById = useProcessesStore((s) => s.byId)
  const terminalsById = useTerminalsStore((s) => s.terminalsById)
  const timersById = useTimersStore((s) => s.byId)
  const isOffline = useHybridStore(selectIsOffline)
  const hybridEnabled = useHybridStore((s) => s.enabled)
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set())
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const pendingDeleteRef = useRef<Set<string>>(new Set())
  const [forwardTarget, setForwardTarget] = useState<{ sessionId: string; sessionName: string } | null>(null)
  const [summarizeChecked, setSummarizeChecked] = useState(false)
  // Гибрид: перенос проектов между мирами — проект, для которого открыт диалог.
  const [publishTarget, setPublishTarget] = useState<ProjectData | null>(null)
  const [forkTarget, setForkTarget] = useState<ProjectData | null>(null)
  // PROP-154 (Ф2): «Избранное» развёрнуто по умолчанию, «Архив» — свёрнут.
  const [favoritesCollapsed, setFavoritesCollapsed] = useState(false)
  const [archiveCollapsed, setArchiveCollapsed] = useState(true)
  /**
   * Свёрнутость группы проекта внутри секции — ключ `${section}:${project.id}`.
   *
   * Своё состояние, а не `collapsedProjects` UI-стора: свёрнутость группы в
   * дереве и в секции — разные вещи (один и тот же проект виден в двух местах).
   * По умолчанию «Избранное» раскрыто, «Архив» свёрнут (решение владельца).
   */
  const [sectionCollapsed, setSectionCollapsed] = useState<Record<string, boolean>>({})

  // Switch to Projects tab when forward mode activates
  useEffect(() => {
    if (forwardMode.active) {
      useUIStore.getState().setLeftPanelTab('projects')
    }
  }, [forwardMode.active])

  // Списки дерева грузятся один раз на панель, а не на каждое переключение
  // вкладки (вкладка монтируется заново — см. `useEnsureTreeLists`).
  useEnsureTreeLists()

  /**
   * PROP-154: per-user настройки (булавки/звёзды и режим сортировки) грузятся
   * при маунте панели — они нужны первому же рендеру дерева. Отдельного списка
   * архива больше нет: архивные сессии приходят вместе с активными.
   */
  useEffect(() => {
    void loadUserSettings()
  }, [loadUserSettings])

  /**
   * PROP-154 (Ф2): закреплённые сессии и избранные проекты вне первой страницы
   * списков (`limit=100`) — догружаются одним запросом по списку настроек.
   *
   * Эффект срабатывает и при загрузке настроек на маунте, и на `user_settings.updated`
   * из другого клиента, и после toggle. Цикла нет: `loadPinnedSessions` меняет
   * `sessions`, а `loadFavoriteProjects` — `projects`, но не `pinnedSessions`/`favoriteProjects`.
   */
  const loadPinnedSessions = useSessionsStore(s => s.loadPinnedSessions)
  useEffect(() => {
    if (pinnedSessions.length === 0) return
    void loadPinnedSessions()
  }, [pinnedSessions, loadPinnedSessions])
  const loadFavoriteProjects = useProjectsStore(s => s.loadFavoriteProjects)
  useEffect(() => {
    if (favoriteProjects.length === 0) return
    void loadFavoriteProjects()
  }, [favoriteProjects, loadFavoriteProjects])

  /**
   * Группа «Без проекта»: одна адресная страница (`project_id=none`) при маунте
   * панели.
   *
   * Нужна для честного бейджа этой группы: у неё нет сводки проекта, а
   * глобальная первая страница содержит лишь часть её сессий (`main_total`
   * страницы). Страница дешёвая, а мёрж идёт по `id` — дублей нет.
   *
   * Гоняем **один раз на жизнь стора**: запись scope уже есть — повторного
   * запроса при перемонтировании панели (переключение вкладок) нет.
   */
  useEffect(() => {
    if (useSessionsStore.getState().scopes[NO_PROJECT_SCOPE_KEY]) return
    void loadSessionScope(NO_PROJECT_SCOPE_KEY)
  }, [loadSessionScope])

  /**
   * Фоновая активность: активные прогоны, живые терминалы и активные
   * таймеры/будильники.
   *
   * Подгружаются при монтировании панели и обновляются таймерами (прогоны и
   * таймеры — раз в 30 с, терминалы — раз в 60 с). Live-события
   * `terminal.*`/`process.*`/`child.*`/`timer.*` обновляют сторы сами — значки
   * появляются сразу.
   */
  useEffect(() => {
    void loadActiveRuns()
    void loadTerminals()
    void loadActiveTimers()
    const runsTimer = setInterval(() => {
      void loadActiveRuns()
    }, ACTIVITY_RUNS_REFRESH_MS)
    const terminalsTimer = setInterval(() => {
      void loadTerminals()
    }, ACTIVITY_TERMINALS_REFRESH_MS)
    const timersTimer = setInterval(() => {
      void loadActiveTimers()
    }, ACTIVITY_TIMERS_REFRESH_MS)
    return () => {
      clearInterval(runsTimer)
      clearInterval(terminalsTimer)
      clearInterval(timersTimer)
    }
  }, [loadActiveRuns, loadTerminals, loadActiveTimers])

  /** Счётчики активной фоновой работы по сессиям. */
  const sessionActivity = useMemo(
    () =>
      countSessionActivity(
        Object.values(runsById),
        Object.values(terminalsById),
        Object.values(timersById),
      ),
    [runsById, terminalsById, timersById],
  )

  /**
   * Выделение не должно «висеть» после удаления проекта: если выделенного
   * проекта больше нет в списке — снимаем выделение (иначе панели остались
   * бы в проектном контексте удалённого проекта).
   */
  useEffect(() => {
    const selected = useUIStore.getState().selectedProjectId
    if (!selected) return
    if (projects.some((p) => p.id === selected)) return
    // Список ещё грузится — выделение сбрасывать рано (проект мог просто
    // не попасть в первую страницу до перезагрузки списка).
    if (useProjectsStore.getState().loading) return
    useUIStore.getState().selectProject(null)
  }, [projects])

  /**
   * Клик по строке проекта — выделение проекта (повторный клик снимает).
   * В bulk-режиме и в режиме пересылки клик по проекту ничего не меняет.
   */
  const handleProjectClick = useCallback((projectId: string) => {
    if (selectionMode) return
    if (forwardMode.active) return
    selectProject(useUIStore.getState().selectedProjectId === projectId ? null : projectId)
  }, [forwardMode.active, selectProject, selectionMode])

  useEffect(() => {
    if (projects.length === 0) return
    const validIds = new Set(projects.map((p) => p.id))
    validIds.add('__none__')
    // Ключ-обёртка «Другие проекты» (variant C, Files/Git) — не проектный id, но
    // должен переживать очистку, иначе сворачивание обёртки теряется.
    validIds.add(OTHER_PROJECTS_COLLAPSE_KEY)
    const next = new Set([...collapsedProjects].filter((id) => validIds.has(id)))
    if (next.size !== collapsedProjects.size) {
      useUIStore.setState({ collapsedProjects: next })
    }
  }, [projects])

  const sessionsByProject = useMemo(() => {
    const map: Record<string, SessionData[]> = {}
    // Закреплённые сессии (`pinnedSessions`) — выше всех остальных и в порядке
    // списка «Избранного»: закрепление руками задаёт приоритет, который режим
    // сортировки не отменяет. Остальные — общий компаратор `compareTreeItems`
    // (режим — `treeSortMode` из userSettingsStore). Архивные сессии — в общей
    // сортировке: отдельного блока и «в конец» нет — они просто строки группы.
    const pinnedIndex = (id: string) => {
      const idx = pinnedSessions.indexOf(id)
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx
    }
    const sortFn = (a: SessionData, b: SessionData) => {
      const aPin = pinnedIndex(a.id)
      const bPin = pinnedIndex(b.id)
      if (aPin !== bPin) return aPin - bPin
      return compareTreeItems(treeSortMode, a, b)
    }
    const seen = new Set<string>()
    map['__none__'] = []
    for (const s of sessions) {
      if (seen.has(s.id)) continue
      seen.add(s.id)
      const pid = s.project_id || '__none__'
      if (!map[pid]) map[pid] = []
      map[pid].push(s)
    }
    for (const pid of Object.keys(map)) map[pid].sort(sortFn)
    return map
  }, [sessions, treeSortMode, pinnedSessions])

  const childrenByParentId = useMemo(() => {
    const map: Record<string, SessionData[]> = {}
    for (const s of sessions) {
      if (s.parent_id && s.session_origin === 'subagent') {
        if (!map[s.parent_id]) map[s.parent_id] = []
        map[s.parent_id].push(s)
      }
    }
    return map
  }, [sessions])

  const toggleSessionExpand = useCallback((sessionId: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }, [])

  const sortedProjects = useMemo(() => {
    // PROP-154 (Ф2): тот же компаратор для списка проектов (в `added`
    // избранные проекты — в порядке списка favoriteProjects, остальные по
    // updated_at DESC; `alpha` — по имени; `updated` — по updated_at DESC).
    // PROP-154 (Ф1): в основном дереве — только активные: `loadProjects`
    // запрашивает `include_archived` (сервер по умолчанию архивные скрывает),
    // а раскладку по секциям делает дерево.
    return projects
      .filter((p) => !isArchived(p))
      .sort((a, b) => compareTreeItems(treeSortMode, a, b, favoriteProjects))
  }, [projects, treeSortMode, favoriteProjects])

  const sessionTabOpenSet = useMemo(() => {
    const set = new Set<string>()
    for (const tab of (centerTabs ?? [])) {
      if (tab.type === 'chat' && tab.data?.sessionId) set.add(tab.data.sessionId)
    }
    return set
  }, [centerTabs])

  /**
   * Живость локального хода сессии.
   *
   * Статус `streaming` у записи хода — необходимое, но **не достаточное**
   * условие: терминальное событие может не дойти или не примениться
   * (несовпадение `turnId`/`stream_id`, разрыв транспорта), и запись навсегда
   * остаётся `streaming`. Второе условие — свежесть: тишина **хода**
   * (`sessionSilenceMs` — от последнего события хода или от старта хода; события
   * фоновой работы — `process.*`, `child.*`, `terminal.*`, `timer.*`,
   * `fs.changed` — её **не** сбрасывают) не больше порога сторожа
   * `STALE_TURN_SILENCE_MS`.
   *
   * Зачем здесь, а не только в стороже: сторож закрывает ход раз в 30 с и
   * только после сетевой сверки, а точка в дереве всё это время мигала бы.
   * Тишина — достаточный повод перестать мигать: точки не будет вовсе (мигание
   * = только живая работа), а имя сессии красит модель по серверному
   * `last_turn`.
   *
   * «Молчащий» ход самым скорым тиком сторожа будет закрыт — оба механизма
   * согласованы по одному и тому же порогу.
   */
  const isLiveStreaming = (sessionId: string): boolean => {
    if (turnBySession[sessionId]?.status !== 'streaming') return false
    return sessionSilenceMs(sessionId) <= STALE_TURN_SILENCE_MS
  }

  /**
   * Состояние бейджа сессии: тон названия, точка статуса и ключ подписи.
   *
   * Единственный источник правил — чистая модель `sessionBadgeState`
   * (`lib/sessionBadgeState.ts`): приоритеты (подтверждение → вопрос →
   * остановка (Stop/stall) → ошибка → работа → завершение → «активность
   * прекратилась» → очередь) живут там, а не в дереве. Здесь только сборка
   * входа: DTO сессии + живые счётчики клиента + локальная метка «просмотрено».
   *
   * Счётчик подтверждений в DTO (`pending_approvals`) модель читает сама из
   * `session` — отдельная карта над ним больше не нужна (после перезагрузки
   * страницы живого стора нет, и метку даёт именно DTO).
   */
  const getSessionBadge = (session: SessionData) =>
    sessionBadgeState({
      session,
      live: {
        // ADR-118 §1: единственный живой признак «идёт генерация» — активный ход
        // **и** он не молчит. Статус хода сам по себе — не доказательство: при
        // зависшем ходе (терминальное событие не дошло/не применилось) он
        // остаётся `streaming` навсегда. Отсюда баг: серверный `activity: busy`
        // плюс живой (по сторам) ход держат мигание бесконечно. Тишина больше
        // порога — ход не подтверждён: точки нет (мигание = только живая
        // работа), а сам ход закроет сторож (`useStaleTurnGuard`).
        streaming: isLiveStreaming(session.id),
        queuePending: queueBySession[session.id]?.pendingCount || 0,
        queueStalled: queueBySession[session.id]?.isStalled === true,
        approvalRequests: requestsBySession[session.id]?.length ?? 0,
        hasOpenQuestion: (questionsBySession[session.id] ?? []).some(
          (q) => q.status === 'pending',
        ),
      },
      ackedTurnKey: ackedTurnBySession[session.id] ?? null,
      // Серверная метка «просмотрено» (новый сервер; `null`/отсутствие —
      // старый сервер): при совпавшем ключе снимает цвет названия у всех
      // клиентов, локальная метка — фолбэк.
      serverViewedTurnKey: session.status?.viewed_turn_key ?? null,
    })

  const scrollTarget = useMemo(() => {
    if (!activeCenterTabId?.startsWith('chat-')) return null
    return `session:${activeCenterTabId.replace('chat-', '')}`
  }, [activeCenterTabId])

  useAutoScroll(scrollTarget)

  useEffect(() => {
    if (!activeCenterTabId?.startsWith('chat-')) return
    const sessionId = activeCenterTabId.replace('chat-', '')
    const session = sessions.find((s) => s.id === sessionId)
    if (!session) return
    const pid = session.project_id || '__none__'
    const { collapsedProjects: cp, toggleProjectCollapse: tpc } = useUIStore.getState()
    if (cp.has(pid)) {
      // Use getState() to avoid re-render cascade — the toggle is purely visual
      tpc(pid)
    }
  }, [activeCenterTabId])

  // Инлайн-переименование проекта (быстрый путь, как у сессий): коммит по Enter
  // или галочке, отмена по Esc/крестику.
  const commitProjectRename = async () => {
    const id = renamingProjectId
    const name = renameValue.trim()
    if (id && name) {
      await useProjectsStore.getState().updateProject(id, { name })
      await loadProjects()
    }
    setRenamingProjectId(null)
    setRenameValue('')
  }

  const cancelProjectRename = () => {
    setRenamingProjectId(null)
    setRenameValue('')
  }

  /**
   * Отметка «сессия завершена» (PROP-154 Ф3).
   *
   * Завершить можно только сессию с закрытым ToDo-списком: на неполный список
   * сервер отвечает `409 SESSION_NOT_COMPLETABLE`, и это не «ошибка сети» —
   * правило объясняется человеку отдельным тостом.
   */
  const toggleCompleted = async (session: SessionData, completed: boolean) => {
    const result = await useSessionsStore.getState().completeSession(session.id, completed)
    if (result.ok) return
    notify({
      text: result.code === 'SESSION_NOT_COMPLETABLE'
        ? t('leftPanel.completeSessionBlocked')
        : t('leftPanel.completeSessionFailed', { error: result.error ?? '' }),
      type: 'error',
      category: 'error',
    })
  }

  /**
   * PROP-154: id архивных проектов — вход для строк сессий.
   *
   * Нужен, чтобы отличить «архивную сессию живого проекта» (разархивировать
   * можно) от сессии архивного проекта (только вместе с проектом). Набор — из
   * того же списка `projects`: отдельного запроса и второй копии данных нет.
   * Сессия без проекта (`project_id: null`) в набор не попадает никогда — у неё
   * поведение прежнее.
   */
  const archivedProjectIds = useMemo(
    () => new Set(projects.filter(isArchived).map((p) => p.id)),
    [projects],
  )

  const renderSessionNode = (session: SessionData, depth: number, hasChildren: boolean, isExpanded: boolean, onToggle: () => void): TreeNodeBase => {
    const isSubagent = session.session_origin === 'subagent'
    // Архивность и отметка «завершена» — по самой сессии, а не по секции:
    // одна и та же строка рендерится и в дереве, и в группе секции.
    const archived = isArchived(session)
    const completed = typeof session.completed_at === 'string' && session.completed_at !== ''
    const badge = getSessionBadge(session)
    const isForwardSource = forwardMode.active && session.id === forwardMode.sourceSessionId
    const isForwardTarget = forwardMode.active && !isForwardSource
    // Offline-деградация: remote-сессии недоступны — приглушаем и помечаем тултипом.
    const isOfflineRemote = isOffline && session.origin === 'remote'
    const isTabOpen = sessionTabOpenSet.has(session.id)
    const isActive = activeCenterTabId === `chat-${session.id}`
    // PROP-154 (Ф2): булавка «Избранное» в строке — toggle через стор сразу,
    // без подтверждения (оптимистично + PUT на сервер, refetch при ошибке).
    // Видна всегда — только у закреплённой: у остальных иконка появляется по
    // hover (или по тапу на мобиле).
    const pinned = pinnedSessions.includes(session.id)
    const pinAction: TreeAction = {
      id: 'toggle-pinned',
      icon: 'pushpin',
      title: t('leftPanel.favorites'),
      className: pinned ? 'text-primary' : undefined,
      alwaysVisible: pinned,
      onClick: () => void togglePinnedSession(session.id),
    }
    // PROP-154 (Ф3): отметка «сессия завершена» — по hover, как остальные
    // действия строки. Исключение — уже завершённая сессия: галочка видна всегда
    // (как булавка «Избранного»), иначе состояние «завершена» читалось бы только
    // по наведению мыши, а на телефоне — никак. Снятие отметки возвращает
    // hover-поведение.
    const completedAction: TreeAction = {
      id: 'toggle-completed',
      icon: 'check',
      title: completed ? t('leftPanel.uncompleteSession') : t('leftPanel.completeSession'),
      className: completed ? 'text-status-success' : undefined,
      alwaysVisible: completed,
      onClick: () => void toggleCompleted(session, !completed),
    }
    // PROP-154 (Ф1): у архивной строки контекстное меню — только «Разархивировать»
    // (других мутаций у архивной сессии нет). Права режет сервер — пункт всегда.
    //
    // Исключение — сессия **архивного** проекта: разархивация доступна только на
    // уровне проекта. Вернуть сессию в работу, пока сам проект заморожен, нельзя —
    // получилась бы «активная сессия в замороженном проекте» (сервер отвечает
    // `409 PROJECT_ARCHIVED`). Поэтому вместо действия — неактивная подсказка:
    // человек видит, почему пункта нет, а не «пропавшую» кнопку.
    const projectArchived = archived && !!session.project_id && archivedProjectIds.has(session.project_id)
    const archiveItems: ContextMenuEntry[] = archived
      ? (projectArchived
        ? [{ label: t('leftPanel.projectArchived'), icon: 'inbox', disabled: true, onClick: () => {} }]
        : [{ label: t('leftPanel.unarchive'), icon: 'inbox', onClick: () => void unarchiveSession(session.id) }])
      : [
        { label: t('leftPanel.archiveSession'), icon: 'inbox', onClick: () => void archiveSession(session.id) },
        // Рядом с архивацией — отметка завершения; подпись — по фактическому
        // состоянию, чтобы пункт не обещал одно и то же дважды.
        {
          label: completed ? t('leftPanel.uncompleteSession') : t('leftPanel.completeSession'),
          icon: 'check',
          onClick: () => void toggleCompleted(session, !completed),
        },
      ]
    return {
      id: `session:${session.id}`,
      label: session.name || session.id,
      depth,
      icon: resolveIconName(session.icon) ?? (isSubagent ? 'cpu' : 'chat-new'),
      // Кастомный цвет иконки — только у «открытой» сессии (активный таб или открытый
      // в фоне). У закрытой — undefined, чтобы работал класс TreeNode (серая иконка).
      iconColor: (isTabOpen || isActive) ? resolveIconColor(session.color) : undefined,
      subtitle: formatRelativeTime(session.updated_at),
      badge: (
        <>
          <OriginBadge origin={session.origin} />
          <SessionActivityBadge activity={sessionActivity.get(session.id)} />
        </>
      ),
      isSelected: selectedIds.has(session.id),
      isTabOpen,
      isActive,
      selectionMode,
      status: badge.dot ?? undefined,
      // Тон названия и ключ подписи — из той же модели (один источник правды
      // с точкой): `error`/`success` смысл несут только цветом + `title`.
      labelTone: badge.labelTone,
      labelAriaKey: badge.ariaKey,
      unreadCount: sessionUnread[session.id] || 0,
      hasChildren: hasChildren || undefined,
      isExpanded: hasChildren ? isExpanded : undefined,
      onToggle: hasChildren ? onToggle : undefined,
      isRenaming: renamingId === session.id,
      renameValue: renamingId === session.id ? renameValue : '',
      onRenameStart: () => { setRenamingId(session.id); setRenameValue(session.name || session.id) },
      onRenameChange: setRenameValue,
      onRenameCommit: async () => {
        if (renameValue.trim() && renamingId) {
          await useSessionsStore.getState().renameSession(renamingId, renameValue.trim())
          await loadSessions()
          useUIStore.getState().updateTabTitle(`chat-${renamingId}`, renameValue.trim())
        }
        setRenamingId(null)
        setRenameValue('')
      },
      onRenameCancel: () => { setRenamingId(null); setRenameValue('') },
      draggable: !selectionMode && !isTouch && !archived,
      onDragStart: isTouch ? undefined : (e) => { e.dataTransfer.setData('text/plain', session.id); e.dataTransfer.effectAllowed = 'move' },
      className: cn(
        isForwardSource && 'opacity-40 pointer-events-none',
        isForwardTarget && 'cursor-pointer hover:bg-primary/10',
        isOfflineRemote && 'opacity-60',
      ),
      title: isOfflineRemote ? t('hybrid.unavailableNode') : undefined,
      // A3: при недоступном хранилище действия строки (булавка/галочка) — мутации,
      // их нет; причина видна в контекстном меню (неактивный пункт).
      actions: archived || storageBlocked ? [] : [pinAction, completedAction],
      contextItems: storageBlocked
        ? [storageBlockedItem]
        : archived ? archiveItems : [
        { label: t('leftPanel.rename'), icon: 'pencil-ai', onClick: () => { setRenamingId(session.id); setRenameValue(session.name || session.id) } },
        ...centerPaneOpenItems(t, centerPaneAxis, moveSide, () => useUIStore.getState().openInOtherPane(sessionChatTab(session), { axis: centerPaneAxis }), () => useUIStore.getState().openInOtherPane(sessionChatTab(session), { axis: 'column' })),
        // Перегенерация авто-названия: сервер генерирует заголовок по диалогу
        // и возвращает DTO сессии — заголовок обновляем из ответа.
        { label: t('leftPanel.regenerateTitle'), icon: 'refresh', onClick: async () => {
          await useSessionsStore.getState().regenerateSessionTitle(session.id)
          await loadSessions()
        }},
        { label: t('leftPanel.editSession'), icon: 'settings-3', onClick: () => useEntityEditStore.getState().openEntityEdit({
          kind: 'session',
          id: session.id,
          name: session.name || session.id,
          icon: session.icon ?? null,
          color: session.color ?? null,
        }) },
        { label: t('leftPanel.forkSession'), icon: 'git-branch', onClick: async () => {
          const result = await forkSession(session.id)
          if (result) {
            openTab({ id: `chat-${result.id}`, type: 'chat', title: result.name || result.id, data: { sessionId: result.id, projectId: result.project_id || undefined } })
          }
        }},
        { label: t('leftPanel.moveSessionToProject'), icon: 'arrow-left-right', onClick: () => {
          setMoveDialog({
            sessionId: session.id,
            sessionName: session.name || session.id,
            currentProjectId: session.project_id ?? null,
            targetProjectId: session.project_id ?? null,
            attached: null,
          })
        }},
        ...archiveItems,
        { label: t('leftPanel.clearSession'), icon: 'close', onClick: () => {
          void (async () => {
            const ok = await confirm({
              title: t('leftPanel.clearSession'),
              message: t('leftPanel.confirmClearSession'),
              variant: 'warning',
            })
            if (!ok) return
            await synthApi.clearSession(session.id)
            useChatStore.getState().clearSession(session.id)
            const result = await synthApi.getSessionMessages(session.id, { limit: MESSAGES_PAGE_LIMIT })
            // История очищена: снимок авторитетен, пагинация сбрасывается.
            applyHistoryPage(session.id, result)
          })()
        }},
        'separator' as const,
        { label: t('leftPanel.delete'), icon: 'delete-bin', onClick: () => {
          void (async () => {
            const ok = await confirm({
              title: t('leftPanel.delete'),
              message: t('leftPanel.confirmDeleteSession'),
              variant: 'danger',
            })
            if (!ok) return
            pendingDeleteRef.current.add(session.id)
            try {
              useUIStore.getState().closeTab(`chat-${session.id}`)
              await deleteSession(session.id)
            } finally {
              pendingDeleteRef.current.delete(session.id)
            }
          })()
        }, destructive: true },
      ],
      onClick: () => {
        if (forwardMode.active && !isForwardSource) {
          setForwardTarget({ sessionId: session.id, sessionName: session.name || session.id })
          return
        }
        if (isForwardSource) return
        if (selectionMode) { toggleSelected(session.id); return }
        if (pendingDeleteRef.current.has(session.id)) return
        clearSessionUnread(session.id)
        // Переход в сессионный контекст снимает выделение проекта.
        selectProject(null)
        openTab({ ...sessionChatTab(session), preview: true })
      },
      onDoubleClick: () => {
        // Двойной клик открывает сессию сразу постоянной вкладкой.
        if (forwardMode.active || selectionMode) return
        if (pendingDeleteRef.current.has(session.id)) return
        clearSessionUnread(session.id)
        selectProject(null)
        openTab(sessionChatTab(session))
      },
    }
  }

  // Список проектов и список сессий пагинированы (ADR-089): дерево показывает
  // первые страницы обоих списков и кнопки «Показать ещё». Архивные записи
  // приходят теми же списками (`include_archived`) — отдельных источников нет.
  const hasItems = projects.length > 0 || sessions.length > 0

  // Сервер доступен (гибрид включён и не offline) — доступно создание на сервере.
  const hybridOnline = hybridEnabled && !isOffline

  // Гибрид: создание сессии из узла дерева. Каждый мир знает только свои проекты,
  // поэтому «свой» мир создаёт сессию ВНУТРИ проекта узла, а «чужой» — БЕЗ проекта
  // (в группе «Без проекта»), иначе получится битая связка project_id из другого мира:
  //   локальный проект: local → в проекте, remote → на сервере без проекта;
  //   remote-проект:    remote → в проекте (на сервере), local → локально без проекта;
  //   группа «Без проекта»: local/remote → без проекта в соответствующем мире.
  const handleCreateSession = async (projectId: string | null, projectOrigin: EntityOrigin | undefined, target: EntityOrigin) => {
    const inOwnWorld = (projectOrigin ?? 'local') === target
    const boundProjectId = inOwnWorld ? projectId : null
    // Разворачиваем группу, куда попадёт новая сессия (проект или «Без проекта»).
    const uiState = useUIStore.getState()
    const groupKey = boundProjectId ?? '__none__'
    if (uiState.collapsedProjects.has(groupKey)) uiState.toggleProjectCollapse(groupKey)
    const result = await createSession({
      project_id: boundProjectId,
      origin: target === 'remote' ? 'remote' : undefined,
    })
    if (result) openTab({ id: 'chat-' + result.id, type: 'chat', title: result.name || result.id, data: { sessionId: result.id, projectId: result.project_id || undefined } })
  }

  // Пункты меню создания сессии для узла (проект или «Без проекта»). В гибриде —
  // оба мира (локально/на сервере); вне гибрида/offline для доступных узлов — один
  // пункт «Новая сессия» в мире узла.
  const makeSessionMenuItems = (projectId: string | null, projectOrigin: EntityOrigin | undefined): ContextMenuItem[] => {
    if (!hybridOnline) return []
    return [
      { label: t('hybrid.createSessionLocal'), icon: 'chat-new' as const, onClick: () => void handleCreateSession(projectId, projectOrigin, 'local') },
      { label: t('hybrid.createSessionRemote'), icon: 'server' as const, onClick: () => void handleCreateSession(projectId, projectOrigin, 'remote') },
    ]
  }

  // Действие «+» для узла: в гибриде раскрывает меню выбора мира; вне гибрида и в
  // offline создаёт сразу в мире узла. Для remote-узла в offline действия нет —
  // remote-создание недоступно (502), а «локально из remote-проекта» запутывает
  // (узел и так помечен «недоступен»).
  const makeSessionAction = (projectId: string | null, projectOrigin: EntityOrigin | undefined): TreeAction | null => {
    const isRemoteOffline = isOffline && projectOrigin === 'remote'
    if (isRemoteOffline) return null
    const menuItems = makeSessionMenuItems(projectId, projectOrigin)
    const ownTarget = projectOrigin ?? 'local'
    if (menuItems.length > 0) {
      return { id: 'new-session', icon: 'add' as const, title: t('leftPanel.newSession'), menuItems }
    }
    return {
      id: 'new-session',
      icon: 'add' as const,
      title: t('leftPanel.newSession'),
      onClick: () => void handleCreateSession(projectId, projectOrigin, ownTarget),
    }
  }

  // Пункты контекстного меню узла проекта (…): в гибриде — выбор мира, иначе —
  // «Новая сессия» в мире проекта. В offline у remote-проекта создание скрыто.
  const makeProjectCreateItems = (projectId: string | null, projectOrigin: EntityOrigin | undefined): ContextMenuItem[] => {
    const isRemoteOffline = isOffline && projectOrigin === 'remote'
    if (isRemoteOffline) return []
    // A3: создание сессии — запись; при недоступном хранилище пункта нет.
    if (storageBlocked) return []
    const menuItems = makeSessionMenuItems(projectId, projectOrigin)
    if (menuItems.length > 0) return menuItems
    const ownTarget = projectOrigin ?? 'local'
    return [{ label: t('leftPanel.newSession'), icon: 'add' as const, onClick: () => void handleCreateSession(projectId, projectOrigin, ownTarget) }]
  }

  const noneSessionAction = makeSessionAction(null, undefined)


  // PROP-154 (Ф1/Ф2): строка проекта — контекстное меню (у активного
  // «Архивировать», у архивного только «Разархивировать»; права режет сервер —
  // пункт показываем всегда) + звезда «Избранное» (toggle через стор сразу,
  // без подтверждения; у избранного звезда видна всегда, у остальных — по hover).
  const projectRowItems = (project: ProjectData, archived: boolean): { contextItems: ContextMenuEntry[]; actions: TreeAction[] } => {
    // A3: мутации проекта (архив/удаление/переименование/избранное/создание сессии
    // в нём) — записи; при недоступном хранилище остаётся только причина.
    if (storageBlocked) return { contextItems: [storageBlockedItem], actions: [] }
    const favorited = favoriteProjects.includes(project.id)
    const starAction: TreeAction = {
      id: 'toggle-favorite',
      icon: favorited ? 'star-fill' : 'star',
      title: t('leftPanel.favorites'),
      // Жёлтый — токен `--status-attention` (текстовый), не палитра Tailwind.
      className: favorited ? 'text-status-attention' : undefined,
      alwaysVisible: favorited,
      onClick: () => void toggleFavoriteProject(project.id),
    }
    if (archived) {
      return {
        contextItems: [{ label: t('leftPanel.unarchive'), icon: 'inbox', onClick: () => void unarchiveProject(project.id) }],
        actions: [],
      }
    }
    const transferItem: ContextMenuEntry | null = hybridOnline && project.origin === 'local'
      ? { label: t('hybrid.publishProject'), icon: 'upload' as const, onClick: () => setPublishTarget(project) }
      : hybridOnline && project.origin === 'remote'
        ? { label: t('hybrid.cloneProject'), icon: 'download' as const, onClick: () => setForkTarget(project) }
        : null
    const createItems = makeProjectCreateItems(project.id, project.origin)
    const contextItems: ContextMenuEntry[] = [
      { label: t('leftPanel.rename'), icon: 'pencil-ai' as const, onClick: () => { setRenamingProjectId(project.id); setRenameValue(project.name) } },
      { label: t('leftPanel.editProject'), icon: 'settings-3' as const, onClick: () => useEntityEditStore.getState().openEntityEdit({
        kind: 'project',
        id: project.id,
        name: project.name,
        description: project.description ?? '',
        icon: project.icon ?? null,
        color: project.color ?? null,
      }) },
    ]
    if (transferItem) contextItems.push('separator' as const, transferItem)
    if (createItems.length > 0) contextItems.push('separator' as const, ...createItems)
    contextItems.push(
      'separator' as const,
      { label: t('leftPanel.archiveProject'), icon: 'inbox', onClick: () => void archiveProject(project.id) },
      { label: t('leftPanel.delete'), icon: 'delete-bin' as const, onClick: () => {
        void (async () => {
          const ok = await confirm({
            title: t('leftPanel.delete'),
            message: t('leftPanel.confirmDelete'),
            variant: 'danger',
          })
          if (!ok) return
          await deleteProject(project.id)
        })()
      }, destructive: true },
    )
    return { contextItems, actions: [starAction] }
  }

  // Секции «Избранное»/«Архив» — только проекты (решение владельца): сессии
  // живут внутри групп своих проектов, отдельных плоских списков сессий в
  // секциях нет. Поэтому секция рисует те же группы (`GroupNode`), что и дерево.
  const favoritesProjects = useMemo(
    () => projects
      .filter((p) => favoriteProjects.includes(p.id) && !isArchived(p))
      .sort((a, b) => compareTreeItems(treeSortMode, a, b, favoriteProjects)),
    [projects, favoriteProjects, treeSortMode],
  )
  const archivedProjects = useMemo(
    () => projects.filter(isArchived).sort((a, b) => compareTreeItems(treeSortMode, a, b)),
    [projects, treeSortMode],
  )

  /**
   * Заголовок секции («Избранное»/«Архив») + её содержимое.
   *
   * Заголовок — обычная строка дерева со стрелкой, содержимое — группы проектов.
   * Не `GroupNode`: у секции нет «своих» сессий, и его `TreeChildren` рисовал бы
   * заглушку «нет сессий» прямо под заголовком. Счётчик секции — число
   * проектов, а не сессий.
   */
  const renderSection = (section: {
    id: string
    label: string
    icon: IconName
    iconColor?: string
    isCollapsed: boolean
    onToggle: () => void
    count: number
    children: ReactNode
  }) => (
    <>
      <TreeNode
        id={`group:${section.id}`}
        label={section.label}
        icon={section.icon}
        iconColor={section.iconColor}
        iconSize="md"
        hasChildren
        isExpanded={!section.isCollapsed}
        onToggle={section.onToggle}
        count={section.count}
      />
      {!section.isCollapsed && (
        <TreeChildren totalCount={section.count}>{section.children}</TreeChildren>
      )}
    </>
  )

  /**
   * Строка проекта внутри секции — раскрываемая группа со своими сессиями.
   *
   * От группы дерева отличается тем, что не принимает перенос сессии
   * (`droppable={false}`: у секции нет проекта, переносить в неё нечего) и
   * своим состоянием свёрнутости (один и тот же проект виден и в дереве).
   *
   * Догрузка сессий — **та же**, что в дереве (`scopeNextOffset`/`scopeLoading`/
   * `onLoadScopePage` по `project.id`): без этих пропов группа считала страницы
   * исчерпанными и упиралась в число уже загруженных строк (симптом: «ещё 5» и
   * никакого «все 84» у проекта с 84 сессиями в «Избранном»). Строки приходят в
   * общий `sessionsByProject[project.id]` — секция и дерево показывают один и
   * тот же состав, без второй копии данных.
   */
  const renderSectionProject = (project: ProjectData, section: 'favorites' | 'archive') => {
    const archived = section === 'archive'
    const key = `${section}:${project.id}`
    // «Избранное» — раскрыто, «Архив» — свёрнуто (решение владельца).
    const isCollapsed = sectionCollapsed[key] ?? archived
    const { contextItems, actions } = projectRowItems(project, archived)
    return (
      <GroupNode
        key={key}
        id={key}
        label={project.name}
        icon={resolveIconName(project.icon) ?? 'folder-3'}
        iconColor={resolveIconColor(project.color)}
        isCollapsed={isCollapsed}
        onToggle={() => setSectionCollapsed((prev) => ({ ...prev, [key]: !isCollapsed }))}
        sessions={sessionsByProject[project.id] || []}
        mainCount={projectSessionTotal(project)}
        // Адресная догрузка работает и в секциях: страницы — только этого
        // проекта (`GET /sessions?project_id=`), архивные в них входят
        // (`include_archived=true` в сторе), поэтому «Архив» ведёт себя так же.
        scopeNextOffset={sessionScopes[project.id]?.nextOffset}
        scopeLoading={sessionScopes[project.id]?.loading ?? false}
        onLoadScopePage={() => loadSessionScope(project.id)}
        renderSessionNode={renderSessionNode}
        childrenByParentId={childrenByParentId}
        expandedSessions={expandedSessions}
        toggleSessionExpand={toggleSessionExpand}
        projectId={project.id}
        onCreateSession={() => {}}
        projectActions={actions}
        projectContextItems={contextItems}
        droppable={false}
        onDropSession={() => {}}
        isActive={selectedProjectId === project.id}
        onClick={() => handleProjectClick(project.id)}
        origin={project.origin}
        visibility={project.visibility}
        offline={isOffline}
        badge={archived ? (
          <span
            className="inline-flex items-center rounded border border-sidebar-border bg-surface-subtle px-1 text-[0.6rem] text-muted-foreground"
            title={t('leftPanel.archive')}
            data-testid="project-archive-badge"
          >
            {t('leftPanel.archiveBadge')}
          </span>
        ) : undefined}
        isTouch={isTouch}
        t={t}
      />
    )
  }

  if (!hasItems) {
    return (
      <TreeContainer>
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
          <Icon name="folder-3" className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('leftPanel.empty')}</p>
        </div>
      </TreeContainer>
    )
  }

  return (
    <TreeContainer>
      {moveDialog && (
        <Dialog open onOpenChange={(open) => { if (!open) setMoveDialog(null) }}>
          <DialogContent className="max-w-sm p-4 gap-3" showCloseButton={true}>
            <h3 className="text-sm font-semibold">
              {t('projectTab.moveSession.title', { name: moveDialog.sessionName })}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t('projectTab.moveSession.hint')}
            </p>
            {moveDialog.attached && (
              <div className="rounded-md border border-border/60 bg-surface-inset px-3 py-2 text-xs">
                <div className="font-medium text-status-caution">{t('projectTab.moveSession.attachedTitle')}</div>
                <div className="mt-1 text-muted-foreground">{summarizeAttachedForDialog(moveDialog.attached)}</div>
                <div className="mt-1.5 text-muted-foreground/80">
                  {t('projectTab.moveSession.attachedHint')}
                </div>
              </div>
            )}
            <label className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">{t('projectTab.moveSession.selectLabel')}</span>
              <select
                value={moveDialog.targetProjectId ?? ''}
                onChange={(e) => setMoveDialog((prev) => prev ? { ...prev, targetProjectId: e.target.value || null } : null)}
                className="w-full rounded-md bg-input border border-border px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              >
                <option value="">{t('projectTab.moveSession.noProject')}</option>
                {/* PROP-154: архивный проект — read-only, целью переноса не предлагается. */}
                {projects.filter((p) => !isArchived(p)).map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setMoveDialog(null)}
                className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-interactive-hover transition-colors"
              >
                {t('projectTab.moveSession.cancel')}
              </button>
              <button
                type="button"
                disabled={moveDialog.targetProjectId === moveDialog.currentProjectId}
                onClick={() => {
                  void moveSessionWithFeedback(
                    moveDialog.sessionId,
                    moveDialog.targetProjectId,
                    moveDialog.attached ? { stop_running: true, cancel_automations: true } : undefined,
                  )
                }}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 transition-opacity disabled:opacity-50"
              >
                {moveDialog.attached
                  ? t('projectTab.moveSession.moveWithConsent')
                  : t('projectTab.moveSession.move')}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}

      {publishTarget && (
        <PublishProjectDialog
          open={!!publishTarget}
          onOpenChange={(open) => { if (!open) setPublishTarget(null) }}
          project={publishTarget}
          remoteProjects={projects.filter((p) => p.origin === 'remote')}
        />
      )}

      {forkTarget && (
        <ForkProjectDialog
          open={!!forkTarget}
          onOpenChange={(open) => { if (!open) setForkTarget(null) }}
          project={forkTarget}
          localProjects={projects.filter((p) => p.origin !== 'remote')}
        />
      )}

      {forwardTarget && (
        <Dialog open={!!forwardTarget} onOpenChange={(open) => { if (!open) { setForwardTarget(null); setSummarizeChecked(false) } }}>
          <DialogContent className="max-w-sm p-4 gap-3" showCloseButton={true}>
            <h3 className="text-sm font-semibold">
              Куда вставить{forwardMode.mode === 'merge' ? ' ссылку' : ' сообщения'}?
            </h3>
            <p className="text-xs text-muted-foreground">Сессия: {forwardTarget.sessionName}</p>
            {forwardMode.mode === 'merge' && (
              <label className="flex items-center gap-2 text-sm cursor-pointer px-3 py-1">
                <input type="checkbox" checked={summarizeChecked} onChange={e => setSummarizeChecked(e.target.checked)} />
                Суммаризировать
              </label>
            )}
            <div className="flex flex-col gap-1.5">
              <button
                onClick={() => {
                  useUIStore.getState().forwardConfirmAction?.(forwardTarget.sessionId, 'before', summarizeChecked)
                  setForwardTarget(null)
                  setSummarizeChecked(false)
                }}
                className="w-full text-left px-3 py-2 rounded text-sm hover:bg-accent"
              >
                Вставить в начало
              </button>
              <button
                onClick={() => {
                  useUIStore.getState().forwardConfirmAction?.(forwardTarget.sessionId, 'after', summarizeChecked)
                  setForwardTarget(null)
                  setSummarizeChecked(false)
                }}
                className="w-full text-left px-3 py-2 rounded text-sm hover:bg-accent"
              >
                Вставить в конец
              </button>
              <button
                onClick={() => setForwardTarget(null)}
                className="w-full text-left px-3 py-2 rounded text-sm hover:bg-accent"
              >
                Выбрать другую сессию
              </button>
              <div className="border-t my-1" />
              <button
                onClick={() => {
                  useUIStore.getState().cancelForwardMode()
                  setForwardTarget(null)
                  setSummarizeChecked(false)
                }}
                className="w-full text-left px-3 py-2 rounded text-sm text-destructive hover:bg-destructive/10"
              >
                Отменить
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}

      {/* PROP-154 (Ф2): «Избранное» — первый элемент дерева (выше «Без проекта»/проектов).
        Секция — ТОЛЬКО избранные проекты: сессии живут в группах своих проектов
        (закреплённые — первыми строками группы), отдельных списков сессий нет. */}
      {favoritesProjects.length > 0 &&
        renderSection({
          id: 'favorites',
          label: t('leftPanel.favorites'),
          icon: 'star',
          // Жёлтая звезда секции — токен темы, а не палитра Tailwind.
          iconColor: 'var(--status-attention)',
          isCollapsed: favoritesCollapsed,
          onToggle: () => setFavoritesCollapsed(v => !v),
          count: favoritesProjects.length,
          children: favoritesProjects.map((project) => renderSectionProject(project, 'favorites')),
        })}

      <GroupNode
        id="__none__"
        label={t('leftPanel.noProject')}
        icon="chat-new"
        isCollapsed={collapsedProjects.has('__none__')}
        onToggle={() => toggleProjectCollapse('__none__')}
        sessions={sessionsByProject['__none__'] || []}
        // Сводки проекта у этой группы нет — счёт основных сессий (бейдж) берётся
        // из адресной страницы `project_id=none` (`main_total`), а не из глобального
        // списка, где её строки размазаны по страницам.
        mainCount={sessionScopes[NO_PROJECT_SCOPE_KEY]?.mainTotal ?? undefined}
        scopeNextOffset={sessionScopes[NO_PROJECT_SCOPE_KEY]?.nextOffset}
        scopeLoading={sessionScopes[NO_PROJECT_SCOPE_KEY]?.loading ?? false}
        onLoadScopePage={() => loadSessionScope(NO_PROJECT_SCOPE_KEY)}
        renderSessionNode={renderSessionNode}
        childrenByParentId={childrenByParentId}
        expandedSessions={expandedSessions}
        toggleSessionExpand={toggleSessionExpand}
        projectId={null}
        onCreateSession={() => void handleCreateSession(null, undefined, 'local')}
        projectActions={noneSessionAction ? [noneSessionAction] : undefined}
        onDropSession={(sessionId) => void moveSessionWithFeedback(sessionId, null)}
        isTouch={isTouch}
        t={t}
      />

      {sortedProjects.map((project) => {
        const isCollapsed = collapsedProjects.has(project.id)
        const sessionAction = makeSessionAction(project.id, project.origin)
        const { contextItems: projectContextItems, actions: starAction } = projectRowItems(project, false)
        // В offline remote-проект недоступен — «+» скрываем, создание сессии не предлагаем.
        const projectActions = sessionAction ? [sessionAction, ...starAction] : starAction
        return (
          <GroupNode
            key={project.id}
            id={project.id}
            label={project.name}
            icon={resolveIconName(project.icon) ?? 'folder-3'}
            iconColor={resolveIconColor(project.color)}
            isCollapsed={isCollapsed}
            onToggle={() => toggleProjectCollapse(project.id)}
            sessions={sessionsByProject[project.id] || []}
            // Счёт группы = активные + архивные основные: архивные сессии видны
            // теми же строками группы, иначе бейдж расходился бы с ними.
            mainCount={projectSessionTotal(project)}
            // Догрузка адресная — только этот проект (`GET /sessions?project_id=`),
            // соседние группы не меняются.
            scopeNextOffset={sessionScopes[project.id]?.nextOffset}
            scopeLoading={sessionScopes[project.id]?.loading ?? false}
            onLoadScopePage={() => loadSessionScope(project.id)}
            renderSessionNode={renderSessionNode}
            childrenByParentId={childrenByParentId}
            expandedSessions={expandedSessions}
            toggleSessionExpand={toggleSessionExpand}
            projectId={project.id}
            origin={project.origin}
            visibility={project.visibility}
            offline={isOffline}
            isActive={selectedProjectId === project.id}
            onClick={() => handleProjectClick(project.id)}
            onCreateSession={() => void handleCreateSession(project.id, project.origin, project.origin ?? 'local')}
            projectActions={projectActions}
            onDropSession={(sessionId) => void moveSessionWithFeedback(sessionId, project.id)}
            projectContextItems={projectContextItems}
            isRenaming={renamingProjectId === project.id}
            renameValue={renamingProjectId === project.id ? renameValue : ''}
            onRenameChange={setRenameValue}
            onRenameCommit={() => void commitProjectRename()}
            onRenameCancel={cancelProjectRename}
            isTouch={isTouch}
            t={t}
          />
        )
      })}

      {/*
        Пагинация списка проектов: первая страница загружена целиком, дальше —
        по кнопке. Раскрытые проекты и выбранная сессия при этом сохраняются:
        страница дописывается в стор, а не перезагружается.
      */}
      {projectsNextOffset !== null && (
        <div className="px-2 py-1">
          <button
            type="button"
            data-testid="load-more-projects"
            onClick={() => { void loadMoreProjects() }}
            disabled={loadingMoreProjects}
            className="w-full text-left rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-60"
          >
            {loadingMoreProjects ? t('leftPanel.loadingMoreProjects') : t('leftPanel.loadMoreProjects')}
          </button>
        </div>
      )}

      {/*
        PROP-154 (Ф1): «Архив» — в самом низу дерева, свёрнут по умолчанию.
        Только архивные проекты — раскрываемыми группами со своими сессиями:
        у архивных строк контекстное меню только «Разархивировать» (права режет
        сервер — пункт показываем всегда), а архивные сессии живого проекта
        видны в его группе с бейджем «архив». */}
      {archivedProjects.length > 0 &&
        renderSection({
          id: 'archive',
          label: t('leftPanel.archive'),
          icon: 'inbox',
          isCollapsed: archiveCollapsed,
          onToggle: () => setArchiveCollapsed(v => !v),
          count: archivedProjects.length,
          children: archivedProjects.map((project) => renderSectionProject(project, 'archive')),
        })}
    </TreeContainer>
  )
}
