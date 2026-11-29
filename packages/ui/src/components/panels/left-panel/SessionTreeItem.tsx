import { useMemo } from 'react'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import { TreeNode } from '@/components/tree'
import type { TreeNodeBase } from '@/components/tree'

/**
 * Минимум полей сессии для строки дерева: `id` (ключ и адрес раскрытия),
 * плюс серверные метки PROP-154 — `completed_at` (галочка «завершена») и
 * `archived_at` (бейдж «архив»). Дженерик — чтобы принимать и сводку из стора
 * (`SessionData`), и урезанную запись в изолированных тестах компонента.
 */
interface SessionTreeItemLike {
  id: string
  completed_at?: string | null
  archived_at?: string | null
}

/** Пустой набор предков — общий, чтобы не аллоцировать его на каждом узле. */
const NO_ANCESTORS: ReadonlySet<string> = new Set<string>()

export function SessionTreeItem<T extends SessionTreeItemLike>({
  session,
  depth,
  childrenByParentId,
  renderSessionNode,
  expandedSessions,
  onToggleExpand,
  ancestorIds,
}: {
  session: T
  depth: number
  childrenByParentId: Record<string, T[]>
  renderSessionNode: (session: T, depth: number, hasChildren: boolean, isExpanded: boolean, onToggle: () => void) => TreeNodeBase
  expandedSessions: Set<string>
  onToggleExpand: (id: string) => void
  /**
   * id текущего узла и всех его предков — страховка от цикла в данных.
   *
   * Глубина вложенности саб-агентов **не ограничена** (раньше обрезалась на
   * `depth < 2`, и саб-агенты третьего уровня терялись вовсе): повторно
   * встреченный id не разворачивается, иначе битые данные (`a → b → a`) дали бы
   * бесконечный рендер. Не задан — предков нет (корень списка).
   */
  ancestorIds?: ReadonlySet<string>
}) {
  const { t } = useI18n()
  const ancestors = ancestorIds ?? NO_ANCESTORS
  // Предки текущего узла = его предки + он сам: так исключаются и циклы, и
  // самоссылка (`parent_id === id`) в одной проверке.
  const childAncestors = useMemo(() => {
    const next = new Set(ancestors)
    next.add(session.id)
    return next
  }, [ancestors, session.id])
  const childSessions = (childrenByParentId[session.id] || []).filter((c) => !childAncestors.has(c.id))
  const hasChildren = childSessions.length > 0
  const isExpanded = expandedSessions.has(session.id)
  const node = renderSessionNode(session, depth, hasChildren, isExpanded, () => onToggleExpand(session.id))

  // PROP-154: зелёная галочка «завершена» (видна всем) и бейдж «архив».
  // Оба — в строке названия (слот `badge` у TreeNode живёт внутри label-строки).
  const completed = typeof session.completed_at === 'string' && session.completed_at !== ''
  const archived = typeof session.archived_at === 'string' && session.archived_at !== ''
  const badge = (
    <>
      {node.badge}
      {completed && (
        <Icon
          name="check"
          className="h-3 w-3 shrink-0 text-status-success"
          // Нейтральная подпись: галочка видна всем, а кто именно поставил
          // отметку — дело плашки в чате (в дереве «Вы отметили…» было бы
          // ложью для чужой сессии).
          title={t('leftPanel.completedBadge')}
          data-testid="session-completed-badge"
        />
      )}
      {archived && (
        <span
          className="inline-flex items-center rounded border border-sidebar-border bg-surface-subtle px-1 text-[0.6rem] text-muted-foreground"
          title={t('leftPanel.archive')}
          data-testid="session-archive-badge"
        >
          {t('leftPanel.archiveBadge')}
        </span>
      )}
    </>
  )

  return (
    <>
      <TreeNode {...node} badge={badge} />
      {hasChildren && isExpanded && (
        <div className="ml-[0.9375rem] border-l border-sidebar-border pl-4">
          {childSessions.map((child) => (
            <SessionTreeItem
              key={child.id}
              session={child}
              depth={depth + 1}
              childrenByParentId={childrenByParentId}
              renderSessionNode={renderSessionNode}
              expandedSessions={expandedSessions}
              onToggleExpand={onToggleExpand}
              ancestorIds={childAncestors}
            />
          ))}
        </div>
      )}
    </>
  )
}
