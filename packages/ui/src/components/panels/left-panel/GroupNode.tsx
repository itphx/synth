import React, { useCallback, useState } from 'react'
import { TreeNode, TreeChildren } from '@/components/tree'
import type { TreeNodeBase, TreeAction, ContextMenuEntry } from '@/components/tree'
import { OriginBadge } from '@/components/ui/OriginBadge'
import { ProjectAccessBadge } from '@/components/ui/ProjectAccessBadge'
import { useProjectsStore } from '@/stores/projectsStore'
import { cn } from '@/lib/utils'
import type { EntityOrigin, ProjectVisibility } from '@/lib/api/synthApi'
import type { useI18n } from '@/lib/i18n'
import { MAX_VISIBLE_SESSIONS, SESSIONS_SHOW_MORE_CHUNK } from './constants'
import { SessionTreeItem } from './SessionTreeItem'
import { useStorageMutationsBlocked } from '@/stores/storageHealthStore'

/**
 * Минимум полей сессии, который нужен узлу группы: строка дерева и фильтр
 * саб-агентов. Дженерик позволяет прокидывать как сводку из стора
 * (`SessionData`), так и урезанную запись в изолированных тестах компонента.
 */
interface GroupSessionLike {
  id: string
  session_origin?: string | null
}

export function GroupNode<T extends GroupSessionLike>({
  id, label, icon, iconColor, isCollapsed, onToggle,
  sessions, childrenByParentId, renderSessionNode,
  expandedSessions, toggleSessionExpand,
  projectId, onCreateSession, onDropSession,
  projectActions, projectContextItems, t,
  origin, visibility, offline, isTouch,
  isActive, onClick,
  isRenaming, renameValue, onRenameChange, onRenameCommit, onRenameCancel,
  mainCount, onLoadMoreSessions, onLoadAllSessions, loadingAllSessions,
  badge, droppable = true,
}: {
  id: string; label: string; icon: string; iconColor?: string
  isCollapsed: boolean; onToggle: () => void
  sessions: T[]; childrenByParentId: Record<string, T[]>
  renderSessionNode: (session: T, depth: number, hasChildren: boolean, isExpanded: boolean, onToggle: () => void) => TreeNodeBase
  expandedSessions: Set<string>; toggleSessionExpand: (id: string) => void
  projectId: string | null; onCreateSession: () => void; onDropSession: (sid: string) => void
  projectActions?: TreeAction[]; projectContextItems?: ContextMenuEntry[]
  origin?: EntityOrigin
  /** PROP-133: режим доступа к проекту (бейдж в строке дерева). */
  visibility?: ProjectVisibility
  offline?: boolean
  isTouch?: boolean
  t: ReturnType<typeof useI18n>['t']
  /** Проект выделен в дереве (визуал выделения + приоритет контекста). */
  isActive?: boolean
  /** Клик по строке проекта (выделение проекта). */
  onClick?: () => void
  isRenaming?: boolean; renameValue?: string
  onRenameChange?: (v: string) => void
  onRenameCommit?: () => void
  onRenameCancel?: () => void
  /**
   * Число **основных** (не саб-агентских) активных сессий проекта — с сервера
   * (`main_session_count` сводки проекта). От него берётся бейдж группы и итог
   * пагинации; не задан (старый сервер / статические секции) — фолбэк на
   * загруженные корневые строки.
   */
  mainCount?: number
  /** Догрузить следующую страницу списка сессий (ADR-089). */
  onLoadMoreSessions?: () => Promise<void> | void
  /** Догрузить **все** оставшиеся страницы списка сессий («Показать все»). */
  onLoadAllSessions?: () => Promise<void> | void
  /** «Показать все» уже догружает страницы — вторая кнопка встаёт в ожидание. */
  loadingAllSessions?: boolean
  /**
   * Дополнительный бейдж строки группы (например, «архив» у архивного проекта
   * в секции «Архив») — рядом с `OriginBadge`/`ProjectAccessBadge`.
   */
  badge?: React.ReactNode
  /**
   * Принимает ли группа перенос сессии (`false` — секции «Избранное»/«Архив»:
   * переносить сессию в секцию нельзя, у неё нет проекта).
   */
  droppable?: boolean
}) {
  const rootSessions = sessions.filter((s) => s.session_origin !== 'subagent')
  // Порция видимых строк — локальное состояние, а не булев флаг «раскрыто»:
  // «Показать ещё» добавляет +SESSIONS_SHOW_MORE_CHUNK, «Показать все» —
  // открывает всё, «Свернуть» возвращает к MAX_VISIBLE_SESSIONS.
  // Саб-агенты в счёт пагинации не входят: они живут под родителями (раскрытие
  // строки) и не являются самостоятельными строками группы.
  const [shown, setShown] = useState<number | 'all'>(MAX_VISIBLE_SESSIONS)
  // Ожидание своей (не «все») порции: промис может тянуть страницу с сервера.
  const [loadingMore, setLoadingMore] = useState(false)
  const visibleSessions = shown === 'all' ? rootSessions : rootSessions.slice(0, shown)
  // Итог — максимум из загруженного и серверного счёта: сервер знает все
  // основные сессии проекта, клиент — только загруженные страницы.
  const totalMain = Math.max(rootSessions.length, mainCount ?? 0)
  const remaining = Math.max(totalMain - visibleSessions.length, 0)
  const unloaded = Math.max(totalMain - rootSessions.length, 0)
  const expandedOnce = shown === 'all' || shown > MAX_VISIBLE_SESSIONS
  const canCollapse = remaining === 0 && visibleSessions.length > MAX_VISIBLE_SESSIONS
  /**
   * Вторая кнопка («Показать все») — когда остаток не влезает в одну порцию
   * **или** на сервере есть ещё незагруженные сессии, **или** человек уже
   * развернул больше первой порции (тогда «всё сразу» — следующий очевидный шаг).
   */
  const canShowAll = remaining > 0 && (remaining > SESSIONS_SHOW_MORE_CHUNK || unloaded > 0 || expandedOnce)
  const allBusy = loadingAllSessions === true || loadingMore

  // ADR-140 Ф2: состав грантов для бейджа доступа — из проекта в сторе
  // (по группам и по пользователям: подпись бейджа зависит от обеих осей).
  const accessProject = useProjectsStore((s) =>
    projectId ? s.projects.find((p) => p.id === projectId) : undefined,
  )

  // A3: хранилище недоступно — мутации блокированы (единое правило стороны UI).
  const storageBlocked = useStorageMutationsBlocked()

  const actions = projectActions ?? (storageBlocked
    ? [
        {
          id: 'new-session',
          icon: 'add' as const,
          // A3: хранилище недоступно — создание сессии не заработает (сервер ответит 503).
          // Вместо неактивной кнопки без объяснения — тот же `+`, но с причиной в тултипе.
          title: t('storage.blocked.treeAction'),
          onClick: () => {},
        },
      ]
    : [
        { id: 'new-session', icon: 'add' as const, title: t('leftPanel.newSession'), onClick: onCreateSession },
      ])

  // Offline-деградация: remote-проект недоступен — приглушаем и помечаем тултипом.
  const isOfflineNode = offline && origin === 'remote'

  // DnD: подсветка группы при переносе сессии — видимый отклик «бросок принят».
  const [dragOver, setDragOver] = useState(false)
  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (isTouch) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setDragOver(true)
    },
    [isTouch],
  )
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    // Уход с контейнера целиком (не переход на дочерний узел — тот же div).
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
  }, [])
  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      const sid = e.dataTransfer.getData('text/plain')
      if (sid) onDropSession(sid)
    },
    [onDropSession],
  )

  /**
   * «Показать ещё N»: добавляет порцию строк.
   *
   * Если показанных уже не хватает на порцию (список загружен страницами),
   * сначала догружаем следующую страницу — иначе кнопка обещала бы строки,
   * которых на клиенте нет (симптом бага: «Показать ещё 93» добавляла ~16).
   */
  const handleShowMore = useCallback(async () => {
    if (loadingMore) return
    setLoadingMore(true)
    try {
      if (shown !== 'all' && shown + SESSIONS_SHOW_MORE_CHUNK > rootSessions.length) {
        await onLoadMoreSessions?.()
      }
      setShown((prev) => (prev === 'all' ? prev : prev + SESSIONS_SHOW_MORE_CHUNK))
    } finally {
      setLoadingMore(false)
    }
  }, [loadingMore, onLoadMoreSessions, rootSessions.length, shown])

  /** «Показать все (TOTAL)»: догружаем все страницы списка и раскрываем группу целиком. */
  const handleShowAll = useCallback(async () => {
    if (allBusy) return
    setLoadingMore(true)
    try {
      await onLoadAllSessions?.()
      setShown('all')
    } finally {
      setLoadingMore(false)
    }
  }, [allBusy, onLoadAllSessions])

  const paginationRowClass =
    'text-left rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-60'

  // Своя пагинация группы: `TreeChildren` вызывается **без** maxVisible/
  // expanded/onShowMore/onCollapse, поэтому его кнопки не рисуются — весь ряд
  // кнопок живёт в футере. Раскладка (решение владельца): серая подпись
  // «Показать» и сразу за ней компактные кнопки — без разнесения по краям,
  // чтобы ряд читался как одна фраза «Показать ещё N / все TOTAL».
  const footer = remaining > 0 || canCollapse ? (
    <div className="flex items-center gap-2">
      {remaining > 0 ? (
        <>
          <span className="text-xs text-muted-foreground">{t('leftPanel.showLabel')}</span>
          <button
            type="button"
            data-testid="group-show-more"
            onClick={() => void handleShowMore()}
            disabled={loadingMore}
            className={paginationRowClass}
          >
            {t('leftPanel.showMoreShort', { count: String(Math.min(SESSIONS_SHOW_MORE_CHUNK, remaining)) })}
          </button>
        </>
      ) : (
        <button
          type="button"
          data-testid="group-show-fewer"
          onClick={() => setShown(MAX_VISIBLE_SESSIONS)}
          className={paginationRowClass}
        >
          {t('leftPanel.showFewer')}
        </button>
      )}
      {remaining > 0 && canShowAll && (
        <button
          type="button"
          data-testid="group-show-all"
          onClick={() => void handleShowAll()}
          disabled={allBusy}
          className={cn(paginationRowClass, 'shrink-0 opacity-80')}
        >
          {loadingAllSessions
            ? t('leftPanel.loadingMoreSessions')
            : t('leftPanel.showAllShort', { count: String(totalMain) })}
        </button>
      )}
    </div>
  ) : undefined

  // `TreeChildren` рисует пустое состояние по `totalCount === 0`. Пагинацию
  // ведём мы, поэтому передаём число видимых строк — но не ноль, если остались
  // незагруженные: иначе футер с загрузкой был бы недостижим.
  const bodyCount = Math.max(visibleSessions.length, remaining > 0 ? 1 : 0)

  const groupNode: TreeNodeBase = {
    id: `group:${id}`,
    label,
    icon: icon,
    iconColor,
    iconSize: 'md',
    isExpanded: !isCollapsed,
    hasChildren: true,
    onToggle,
    count: mainCount ?? rootSessions.length,
    badge: (
      <>
        <OriginBadge origin={origin} />
        <ProjectAccessBadge
          visibility={visibility}
          groupMembers={accessProject?.group_members}
          members={accessProject?.members}
        />
        {badge}
      </>
    ),
    actions,
    contextItems: projectContextItems,
    isActive,
    onClick,
    isRenaming,
    renameValue,
    onRenameChange,
    onRenameCommit,
    onRenameCancel,
    className: isOfflineNode ? 'opacity-60' : undefined,
    title: isOfflineNode ? t('hybrid.unavailableNode') : undefined,
  }

  return (
    <div
      onDragOver={droppable ? handleDragOver : undefined}
      onDragLeave={droppable ? handleDragLeave : undefined}
      onDrop={droppable ? handleDrop : undefined}
      className={droppable && dragOver ? 'bg-primary/8 rounded-md' : undefined}
    >
      <TreeNode {...groupNode} />
      {!isCollapsed && (
        <TreeChildren
          totalCount={bodyCount}
          emptyText={t('leftPanel.noSessions')}
          footer={footer}
        >
          {visibleSessions.map((s) => (
            <SessionTreeItem
              key={s.id}
              session={s}
              depth={1}
              childrenByParentId={childrenByParentId}
              renderSessionNode={renderSessionNode}
              expandedSessions={expandedSessions}
              onToggleExpand={toggleSessionExpand}
            />
          ))}
        </TreeChildren>
      )}
    </div>
  )
}
