import React, { useCallback, useEffect, useRef, useState } from 'react'
import { TreeNode, TreeChildren } from '@/components/tree'
import type { TreeNodeBase, TreeAction, ContextMenuEntry } from '@/components/tree'
import { OriginBadge } from '@/components/ui/OriginBadge'
import { ProjectAccessBadge } from '@/components/ui/ProjectAccessBadge'
import { useProjectsStore } from '@/stores/projectsStore'
import { cn } from '@/lib/utils'
import type { EntityOrigin, ProjectVisibility } from '@/lib/api/synthApi'
import type { useI18n } from '@/lib/i18n'
import { MAX_VISIBLE_SESSIONS, SESSIONS_SHOW_MORE_CHUNK, SESSIONS_SCOPE_MAX_PAGES } from './constants'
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
  mainCount, scopeNextOffset, scopeLoading, onLoadScopePage,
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
   * (`main_session_count` сводки проекта, у группы «Без проекта» — `main_total`
   * страницы `project_id=none`). От него берётся бейдж группы и итог
   * пагинации; не задан (старый сервер / статические секции) — фолбэк на
   * загруженные корневые строки.
   */
  mainCount?: number
  /**
   * Курсор следующей страницы **своей** группы (`null` — страниц больше нет,
   * `undefined` — страница группы ещё не грузилась).
   *
   * Догрузка адресная: клик по «Показать ещё» тянет страницы только этого
   * проекта, а не глобальную `GET /sessions?offset=…` (та приносила строки всех
   * проектов — росли все группы, а текущая получала только попавшее в страницу).
   */
  scopeNextOffset?: number | null
  /** Идёт загрузка страницы этой группы (подпись кнопок — «Загрузка…», `disabled`). */
  scopeLoading?: boolean
  /** Догрузить следующую страницу этой группы (`loadSessionScope(projectId)`). */
  onLoadScopePage?: () => Promise<void> | void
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
  // «Показать ещё» добавляет +N (по факту доставки), «Показать все» открывает
  // всё, «Свернуть» возвращает к MAX_VISIBLE_SESSIONS.
  // Саб-агенты в счёт пагинации не входят: они живут под родителями (раскрытие
  // строки) и не являются самостоятельными строками группы.
  const [shown, setShown] = useState<number | 'all'>(MAX_VISIBLE_SESSIONS)
  // Ожидание своей порции: клик может тянуть страницы своего проекта с сервера.
  const [loadingOwn, setLoadingOwn] = useState(false)
  const visibleSessions = shown === 'all' ? rootSessions : rootSessions.slice(0, shown)
  // Бейдж — серверный счёт основных сессий (фолбэк — загруженные строки).
  const totalMain = Math.max(rootSessions.length, mainCount ?? 0)
  /**
   * Страниц группы больше не будет: либо сервер сказал `next_offset: null`, либо
   * догрузку нечем сделать (статическая секция без scope). Тогда обещать больше
   * загруженного нельзя — иначе подпись кнопки расходится с числом добавляемых строк.
   */
  const pagesExhausted = scopeNextOffset === null || !onLoadScopePage
  // Итог для пагинации: либо серверный счёт, либо — если страниц больше нет —
  // то, что реально загружено.
  const reachableTotal = pagesExhausted ? rootSessions.length : totalMain
  const remaining = Math.max(reachableTotal - visibleSessions.length, 0)
  const unloaded = Math.max(reachableTotal - rootSessions.length, 0)
  /** Уже загруженные, но скрытые строки — без них можно только дождаться страницы. */
  const loadedHidden = Math.max(rootSessions.length - visibleSessions.length, 0)
  const expandedOnce = shown === 'all' || shown > MAX_VISIBLE_SESSIONS
  const canCollapse = remaining === 0 && visibleSessions.length > MAX_VISIBLE_SESSIONS
  /**
   * Сколько строк добавит клик по «Показать ещё» — ровно то же число стоит в
   * подписи. Пока есть страницы — порция `SESSIONS_SHOW_MORE_CHUNK` (остаток
   * меньше — остаток); страниц нет — только загруженные скрытые строки.
   */
  const showMoreCount = pagesExhausted
    ? Math.min(SESSIONS_SHOW_MORE_CHUNK, remaining, loadedHidden)
    : Math.min(SESSIONS_SHOW_MORE_CHUNK, remaining)
  /**
   * Вторая кнопка («Показать все») — когда остаток не влезает в одну порцию
   * **или** на сервере есть ещё незагруженные сессии, **или** человек уже
   * развернул больше первой порции (тогда «всё сразу» — следующий очевидный шаг).
   */
  const canShowAll = remaining > 0 && (remaining > SESSIONS_SHOW_MORE_CHUNK || unloaded > 0 || expandedOnce)
  // Ожидание: своё (догрузка порции) или чужое (та же группа в другой секции).
  const busy = scopeLoading === true || loadingOwn

  /**
   * Автодогрузка своей страницы **раскрытой** группой.
   *
   * Зачем: дерево строит группы из **глобальной** первой страницы
   * (`GET /sessions?limit=100`), а сессии старого проекта лежат дальше по списку.
   * Группа такого проекта выглядела пустой — только футер «Показать ещё N», ни
   * одной строки, пока человек не нажмёт кнопку. Раскрытая группа сама тянет
   * **свою** адресную страницу (`loadSessionScope(projectId)`), и первые строки
   * появляются сразу.
   *
   * Почему один раз: `scopeNextOffset` — признак «страница группы уже грузилась»
   * (`undefined` — ни разу, число — загружена и есть следующая, `null` — страниц
   * больше нет). После первого запроса условие перестаёт выполняться само, так
   * что повторных запросов нет; ref-гард страхует от гонки — эффект может
   * перезапуститься раньше, чем стор обновит курсор.
   *
   * Почему только раскрытая: свёрнутая группа ничего не показывает — грузить ей
   * страницу незачем, запрос уйдёт при раскрытии.
   */
  const autoScopeLoadedRef = useRef(false)
  /**
   * Сброс ref-гарда: `scopeNextOffset === undefined` — курсор группы
   * инвалидирован (список сессий заменился целиком — `sessionsStore.loadSessions`
   * сбрасывает `scopes`). Без сброса автодогрузка не повторилась бы и группа
   * осталась бы пустой без кнопок.
   */
  useEffect(() => {
    if (scopeNextOffset === undefined) autoScopeLoadedRef.current = false
  }, [scopeNextOffset])
  // Колбэк — в ref: в `ProjectsTab` он создаётся инлайном на каждый рендер, и
  // зависимость от него перезапускала бы эффект без нужды.
  const onLoadScopePageRef = useRef(onLoadScopePage)
  onLoadScopePageRef.current = onLoadScopePage

  useEffect(() => {
    if (isCollapsed) return
    if (!onLoadScopePageRef.current) return
    // Страница группы уже грузилась (число — есть следующая, `null` — нет).
    if (scopeNextOffset !== undefined) return
    if (busy) return
    // Первая порция уже набрана — догружать нечего.
    if (rootSessions.length >= MAX_VISIBLE_SESSIONS) return
    // Серверный счёт говорит, что строк не больше загруженного.
    if (mainCount !== undefined && mainCount <= rootSessions.length) return
    if (autoScopeLoadedRef.current) return
    autoScopeLoadedRef.current = true
    void onLoadScopePageRef.current()
  }, [isCollapsed, busy, scopeNextOffset, rootSessions.length, mainCount])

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
   * Свежие значения пропов для циклов догрузки.
   *
   * Цикл ждёт страницы в `await` — замыкание держало бы старое число строк.
   * Ссылки обновляются на каждом рендере (новые данные приходят пропом из стора), поэтому
   * после `await` цикл видит фактически загруженное.
   */
  const rootCountRef = useRef(rootSessions.length)
  rootCountRef.current = rootSessions.length
  const nextOffsetRef = useRef(scopeNextOffset)
  nextOffsetRef.current = scopeNextOffset

  /** Потолок итераций догрузки — защита от вечного цикла на кривом курсоре. */
  const MAX_SCOPE_PAGES = SESSIONS_SCOPE_MAX_PAGES

  /**
   * Догрузить страницы **своей** группы, пока строк не станет не меньше `target`
   * (или пока страницы не кончатся). Возвращает число фактически загруженных
   * корневых строк — по нему считается видимая порция.
   *
   * Признак прогресса — **курсор**, а не число строк: первая страница группы может
   * целиком состоять из уже загруженных глобальной первой страницей строк (они
   * смержатся по id), но за ней есть ещё страницы. Не сдвинулся курсор — выходим
   * (защита от вечного цикла).
   */
  const loadOwnPages = useCallback(async (target: number): Promise<number> => {
    if (!onLoadScopePage) return rootCountRef.current
    for (let page = 0; page < MAX_SCOPE_PAGES; page += 1) {
      if (rootCountRef.current >= target) break
      const before = nextOffsetRef.current
      if (before === null) break
      await onLoadScopePage()
      const after = nextOffsetRef.current
      if (after === null || after === before) break
    }
    return rootCountRef.current
  }, [onLoadScopePage])

  /**
   * «Показать ещё N»: добавляет ровно N строк (столько же в подписи).
   *
   * Сначала догружает страницы своей группы, если загруженного не хватает на
   * порцию — иначе кнопка обещала бы строки, которых на клиенте нет (симптом
   * бага: «Показать ещё 11» добавляла 4 строки и трогала другие проекты).
   * Если догрузить не удалось, подпись на следующем рендере честно уменьшится.
   */
  const handleShowMore = useCallback(async () => {
    if (busy) return
    const chunk = showMoreCount
    if (chunk <= 0) return
    setLoadingOwn(true)
    try {
      if (shown === 'all') return
      const loaded = await loadOwnPages(shown + chunk)
      setShown(Math.min(shown + chunk, Math.max(loaded, shown)))
    } finally {
      setLoadingOwn(false)
    }
  }, [busy, loadOwnPages, showMoreCount, shown])

  /** «Показать все (TOTAL)»: догружаем все страницы своей группы и раскрываем группу целиком. */
  const handleShowAll = useCallback(async () => {
    if (busy) return
    setLoadingOwn(true)
    try {
      await loadOwnPages(totalMain)
      setShown('all')
    } finally {
      setLoadingOwn(false)
    }
  }, [busy, loadOwnPages, totalMain])

  const paginationRowClass =
    'text-left rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-60'

  // Своя пагинация группы: `TreeChildren` вызывается **без** maxVisible/
  // expanded/onShowMore/onCollapse, поэтому его кнопки не рисуются — весь ряд
  // кнопок живёт в футере. Раскладка (решение владельца): серая подпись
  // «Показать» и сразу за ней компактные кнопки — без разнесения по краям,
  // чтобы ряд читался как одна фраза «Показать ещё N / все TOTAL».
  const footer = remaining > 0 || canCollapse ? (
    <div className="flex items-center gap-2">
      {showMoreCount > 0 ? (
        <>
          <span className="text-xs text-muted-foreground">{t('leftPanel.showLabel')}</span>
          <button
            type="button"
            data-testid="group-show-more"
            onClick={() => void handleShowMore()}
            disabled={busy}
            className={paginationRowClass}
          >
            {busy
              ? t('leftPanel.loadingSessions')
              : t('leftPanel.showMoreShort', { count: String(showMoreCount) })}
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
      {showMoreCount > 0 && canShowAll && (
        <button
          type="button"
          data-testid="group-show-all"
          onClick={() => void handleShowAll()}
          disabled={busy}
          className={cn(paginationRowClass, 'shrink-0 opacity-80')}
        >
          {busy
            ? t('leftPanel.loadingSessions')
            : t('leftPanel.showAllShort', { count: String(reachableTotal) })}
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
    // Бейдж группы = итог пагинации (серверный счёт основных сессий).
    count: totalMain,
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
