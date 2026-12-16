import { Fragment, useState, type ReactNode } from 'react'

import type { TodoItem, TodoPriority, TodoStatus } from '@itphx/synth-shared/types'

import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { markdownToPlain } from '@/lib/markdown/plain'
import { Icon } from '@/components/icon/Icon'
import {
  PanelCard,
  type PanelCardAction,
  type PanelCardBadge,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'
import { PanelField, PanelIconButton, PanelSelect, PanelTextarea } from '@/components/ui/PanelControls'
import { PanelEditor } from '@/components/ui/PanelEditor'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { PanelSectionEmpty } from '../PanelSection'
import { PanelListFooter } from '../PanelListFooter'
import { TaskGroup } from './TaskGroup'
import { TaskRow } from './TaskRow'
import { TODO_PRIORITY_LABEL_KEYS, TODO_STATUS_LABEL_KEYS } from './labels'
import type { WorkMoveTarget } from './types'

/** Порядок групп ToDo и их подписи (общий словарь статусов). */
const TODO_STATUS_ORDER: TodoStatus[] = ['pending', 'in_progress', 'completed', 'cancelled']

/** Статусы, которые в панели свёрнуты по умолчанию. */
const TODO_COLLAPSED_BY_DEFAULT: TodoStatus[] = ['completed', 'cancelled']

/** Порядок приоритетов в редакторе пункта. */
const TODO_PRIORITY_ORDER: TodoPriority[] = ['high', 'medium', 'low']

/** Длина plain-заголовка пункта ToDo. */
const TODO_TITLE_LENGTH = 80

/** Тон бейджа статуса пункта в карточке панели. */
const TODO_STATUS_TONE: Record<TodoStatus, PanelCardTone> = {
  pending: 'muted',
  in_progress: 'primary',
  completed: 'success',
  cancelled: 'error',
}

/** Тон бейджа приоритета пункта в карточке панели. */
const TODO_PRIORITY_TONE: Record<TodoPriority, PanelCardTone> = {
  high: 'error',
  medium: 'warning',
  low: 'muted',
}

export interface TodoSummaryProps {
  /** Пункты ToDo сессии. */
  todos: TodoItem[]
  /** Право правки (write-доступ к сессии). */
  canEdit?: boolean
  /** Названия пунктов плана по `planItemId` (связь ADR-039). */
  planItemTitles?: Record<string, string>
  /** Переход к пункту плана проекта. */
  onOpenPlanItem?: (planItemId: string) => void
  /** Создать пункт. */
  onAdd?: (content: string, status: TodoStatus) => void
  /** Изменить пункт (текст/статус/приоритет; `priority: null` — снять приоритет). */
  onUpdate?: (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; priority?: TodoPriority | null },
  ) => void
  /** Удалить пункт. */
  onDelete?: (todoId: string) => void
  /** Очистить выполненные (и отменённые). */
  onClearCompleted?: () => void
  /** Переупорядочивание (модальное окно): сдвиг пункта вверх/вниз. */
  onMoveUp?: (todoId: string) => void
  onMoveDown?: (todoId: string) => void
  /** Маркер для тестов. */
  testId?: string
  /** Пункты — стандартные карточки `PanelCard` (правая панель). */
  cardItems?: boolean
  /**
   * Кнопка «+» и строка заголовка вынесены в шапку секции правой панели:
   * собственную строку заголовка и «+ пункт» не рисуем (остаётся «очистить
   * выполненные», если есть что чистить).
   */
  externalAdd?: boolean
  /** Управляемое состояние формы добавления (когда «+» — в шапке секции). */
  adding?: boolean
  onAddingChange?: (adding: boolean) => void
}

/**
 * Компактный список ToDo сессии для правой панели (PROP-054).
 *
 * Тот же визуальный язык, что у плана (`TaskGroup`/`TaskRow`): группы по
 * статусам, счётчики, свёрнутые «выполнено»/«отменено», «+ пункт» и
 * «очистить выполненные». Связь `planItemId` показывается бейджем с
 * названием пункта плана.
 */
export function TodoSummary({
  todos,
  canEdit = false,
  planItemTitles,
  onOpenPlanItem,
  onAdd,
  onUpdate,
  onDelete,
  onClearCompleted,
  onMoveUp,
  onMoveDown,
  testId = 'todo-summary',
  cardItems = false,
  externalAdd = false,
  adding: addingProp,
  onAddingChange,
}: TodoSummaryProps) {
  const { t, locale } = useI18n()
  const [addingState, setAddingState] = useState(false)
  const adding = addingProp ?? addingState
  const setAdding = (next: boolean) => {
    if (addingProp === undefined) setAddingState(next)
    onAddingChange?.(next)
  }
  const [draft, setDraft] = useState('')
  const [draftStatus, setDraftStatus] = useState<TodoStatus>('pending')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [editStatus, setEditStatus] = useState<TodoStatus>('pending')
  const [editPriority, setEditPriority] = useState<TodoPriority | ''>('')

  const startEdit = (todo: TodoItem) => {
    setEditingId(todo.id)
    setEditDraft(todo.content)
    setEditStatus(todo.status)
    setEditPriority(todo.priority ?? '')
  }

  const items = todos ?? []
  const groups = TODO_STATUS_ORDER.map((status) => ({
    status,
    items: items.filter((todo) => todo.status === status),
  })).filter((group) => group.items.length > 0)

  const moveTargets: WorkMoveTarget[] = TODO_STATUS_ORDER.map((status) => ({
    id: status,
    label: t(TODO_STATUS_LABEL_KEYS[status]),
  }))

  const submitAdd = () => {
    const content = draft.trim()
    setAdding(false)
    setDraft('')
    if (!content) return
    onAdd?.(content, draftStatus)
  }

  const submitEdit = (todoId: string) => {
    const content = editDraft.trim()
    setEditingId(null)
    if (!content) return
    onUpdate?.(todoId, {
      content,
      status: editStatus,
      priority: editPriority === '' ? null : editPriority,
    })
  }

  /** Стандартные поля блока «Подробности» карточки пункта (панель и модалка). */
  const detailFields = (todo: TodoItem): PanelCardField[] => {
    const planTitle = todo.planItemId ? planItemTitles?.[todo.planItemId] : undefined
    const fields: PanelCardField[] = [
      { label: t('work.todo.status'), value: t(TODO_STATUS_LABEL_KEYS[todo.status]) },
      {
        label: t('work.todo.priority'),
        value: todo.priority ? t(TODO_PRIORITY_LABEL_KEYS[todo.priority]) : t('work.todo.priorityNone'),
      },
    ]
    if (todo.createdBy) {
      fields.push({ label: t('work.todo.field.createdBy'), value: todo.createdBy })
    }
    if (todo.createdAt) {
      fields.push({
        label: t('work.todo.field.createdAt'),
        value: formatDateTime(todo.createdAt, locale),
      })
    }
    if (todo.planItemId) {
      fields.push({
        label: t('work.todo.field.planItem'),
        value: planTitle ? `${planTitle} (${todo.planItemId})` : todo.planItemId,
      })
    }
    fields.push({ label: t('work.todo.field.id'), value: todo.id, mono: true })
    return fields
  }

  const hasCompleted = items.some(
    (todo) => todo.status === 'completed' || todo.status === 'cancelled',
  )

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid={testId}>
      {/* Своя строка заголовка — только когда секцию не оборачивает панель
          (`externalAdd`): в правой панели «+» и «Очистить выполненные» живут
          в заголовке `PanelSection`, дублировать их здесь нельзя. */}
      {!externalAdd && (
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="text-[0.625rem] font-medium text-foreground">
            {t('sessionTab.todos.title')}
          </span>
          {canEdit && onClearCompleted && hasCompleted && (
            <PanelIconButton
              compact
              icon="delete-bin"
              label={t('work.todo.clearCompleted')}
              onClick={onClearCompleted}
              testId={`${testId}-clear`}
            />
          )}
        </div>
      )}

      {items.length === 0 && !adding && (
        <PanelSectionEmpty
          icon="todo"
          title={t('sessionTab.todos.empty')}
          hint={t('sessionTab.todos.hint')}
          testId={`${testId}-empty`}
        />
      )}

      {canEdit && onAdd && !externalAdd && !adding && (
        <button
          type="button"
          onClick={() => {
            setAdding(true)
            setDraft('')
            setDraftStatus('pending')
          }}
          data-testid={`${testId}-add`}
          className="self-start rounded-lg border border-border px-2 py-1 text-[0.625rem] font-medium text-foreground transition-colors hover:bg-interactive-hover"
        >
          {t('work.todo.add')}
        </button>
      )}

      {adding && (
        <PanelEditor
          testId={`${testId}-add-form`}
          title={t('work.todo.addAction')}
          onSubmit={submitAdd}
          onCancel={() => {
            setAdding(false)
            setDraft('')
          }}
          submitLabel={t('common.create')}
          saveTestId={`${testId}-add-submit`}
          cancelTestId={`${testId}-add-cancel`}
        >
          <PanelTextarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            placeholder={t('work.todo.placeholder')}
            aria-label={t('work.todo.placeholder')}
            data-testid={`${testId}-add-textarea`}
          />
          <PanelField label={t('work.todo.status')}>
            <PanelSelect
              value={draftStatus}
              onChange={(e) => setDraftStatus(e.target.value as TodoStatus)}
              aria-label={t('work.todo.status')}
              data-testid={`${testId}-add-status`}
            >
              {TODO_STATUS_ORDER.map((status) => (
                <option key={status} value={status}>
                  {t(TODO_STATUS_LABEL_KEYS[status])}
                </option>
              ))}
            </PanelSelect>
          </PanelField>
        </PanelEditor>
      )}

      {groups.map((group) => (
        <TodoGroupSection
          key={group.status}
          title={t(TODO_STATUS_LABEL_KEYS[group.status])}
          items={group.items}
          defaultCollapsed={TODO_COLLAPSED_BY_DEFAULT.includes(group.status)}
          testId={`${testId}-group-${group.status}`}
          renderItems={(visible) =>
          cardItems ? (
            <ul className="space-y-2">
              {visible.map((todo) => {
                const planTitle = todo.planItemId ? planItemTitles?.[todo.planItemId] : undefined
                const itemTestId = `${testId}-item-${todo.id}`
                const badges: PanelCardBadge[] = [
                  {
                    label: t(TODO_STATUS_LABEL_KEYS[todo.status]),
                    tone: TODO_STATUS_TONE[todo.status],
                    testId: `${itemTestId}-status`,
                  },
                ]
                if (todo.priority) {
                  badges.push({
                    label: t(TODO_PRIORITY_LABEL_KEYS[todo.priority]),
                    tone: TODO_PRIORITY_TONE[todo.priority],
                    testId: `${itemTestId}-priority`,
                  })
                }
                const actions: PanelCardAction[] = []
                if (canEdit && onUpdate) {
                  actions.push({
                    key: 'edit',
                    icon: 'edit-2',
                    label: t('work.task.action.edit'),
                    onClick: () => startEdit(todo),
                  })
                }
                if (canEdit && onDelete) {
                  actions.push({
                    key: 'delete',
                    icon: 'trash-2',
                    label: t('work.task.action.delete'),
                    onClick: () => onDelete(todo.id),
                    destructive: true,
                  })
                }
                return (
                  <PanelCard
                    key={todo.id}
                    testId={itemTestId}
                    text={todo.content}
                    textTestId={`${itemTestId}-text`}
                    badges={badges}
                    details={{ fields: detailFields(todo), testId: `${itemTestId}-details` }}
                    actions={actions}
                  >
                    {planTitle && (
                      <button
                        type="button"
                        onClick={() => onOpenPlanItem?.(todo.planItemId!)}
                        title={t('work.todo.planLink', { title: planTitle })}
                        data-testid={`${itemTestId}-plan`}
                        className="w-fit max-w-full truncate rounded bg-primary/10 px-1 py-0.5 text-left text-[0.5625rem] text-primary transition-colors hover:bg-primary/20"
                      >
                        {t('work.todo.planLink', { title: planTitle })}
                      </button>
                    )}
                    {editingId === todo.id && (
                      <TodoEditor
                        testId={itemTestId}
                        todoId={todo.id}
                        draft={editDraft}
                        onDraftChange={setEditDraft}
                        status={editStatus}
                        onStatusChange={setEditStatus}
                        priority={editPriority}
                        onPriorityChange={setEditPriority}
                        onCancel={() => setEditingId(null)}
                        onSave={() => submitEdit(todo.id)}
                      />
                    )}
                  </PanelCard>
                )
              })}
            </ul>
          ) : (
            visible.map((todo) => {
              const planTitle = todo.planItemId ? planItemTitles?.[todo.planItemId] : undefined
              return (
                <Fragment key={todo.id}>
                  <TaskRow
                    title={plainTitle(todo.content)}
                    priority={todo.priority}
                    body={todo.content}
                    showPreview={false}
                    badges={
                      <>
                        {planTitle && (
                          <button
                            type="button"
                            onClick={() => onOpenPlanItem?.(todo.planItemId!)}
                            title={t('work.todo.planLink', { title: planTitle })}
                            data-testid={`${testId}-item-${todo.id}-plan`}
                            className="max-w-[10rem] truncate rounded bg-primary/10 px-1 py-0.5 text-[0.5625rem] text-primary transition-colors hover:bg-primary/20"
                          >
                            {t('work.todo.planLink', { title: planTitle })}
                          </button>
                        )}
                        {(onMoveUp || onMoveDown) && (
                          <span className="flex shrink-0 items-center gap-0.5">
                            {onMoveUp && (
                              <button
                                type="button"
                                onClick={() => onMoveUp(todo.id)}
                                aria-label={t('work.todo.moveUp')}
                                data-testid={`${testId}-item-${todo.id}-up`}
                                className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <Icon name="arrow-up-s" className="size-3" />
                              </button>
                            )}
                            {onMoveDown && (
                              <button
                                type="button"
                                onClick={() => onMoveDown(todo.id)}
                                aria-label={t('work.todo.moveDown')}
                                data-testid={`${testId}-item-${todo.id}-down`}
                                className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <Icon name="arrow-down-s" className="size-3" />
                              </button>
                            )}
                          </span>
                        )}
                      </>
                    }
                    onEdit={canEdit && onUpdate ? () => startEdit(todo) : undefined}
                    details={<TodoDetails fields={detailFields(todo)} />}
                    onMove={undefined}
                    moveTargets={canEdit && onUpdate ? moveTargets : undefined}
                    onMoveTo={
                      canEdit && onUpdate
                        ? (status) => onUpdate(todo.id, { status: status as TodoStatus })
                        : undefined
                    }
                    onDelete={canEdit && onDelete ? () => onDelete(todo.id) : undefined}
                    testId={`${testId}-item-${todo.id}`}
                  />
                  {editingId === todo.id && (
                    <TodoEditor
                      testId={`${testId}-item-${todo.id}`}
                      todoId={todo.id}
                      draft={editDraft}
                      onDraftChange={setEditDraft}
                      status={editStatus}
                      onStatusChange={setEditStatus}
                      priority={editPriority}
                      onPriorityChange={setEditPriority}
                      onCancel={() => setEditingId(null)}
                      onSave={() => submitEdit(todo.id)}
                    />
                  )}
                </Fragment>
              )
            })
          )
          }
        />
      ))}
    </div>
  )
}

/** Содержимое группы ToDo: китовый футер листает пункты группы порцией 20. */
function TodoGroupSection({
  title,
  items,
  defaultCollapsed,
  testId,
  renderItems,
}: {
  title: string
  items: TodoItem[]
  defaultCollapsed: boolean
  testId: string
  renderItems: (visible: TodoItem[]) => ReactNode
}) {
  const pagination = usePanelPagination({ total: items.length, loaded: items.length })
  return (
    <TaskGroup
      title={title}
      count={items.length}
      defaultCollapsed={defaultCollapsed}
      testId={testId}
    >
      {renderItems(items.slice(0, pagination.shown))}
      <PanelListFooter pagination={pagination} testId={testId} />
    </TaskGroup>
  )
}

/** Поля «Подробностей» пункта ToDo (модальное окно: `TaskRow` принимает ReactNode). */
function TodoDetails({ fields }: { fields: PanelCardField[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      {fields.map((field, index) => (
        <span key={`${field.label}-${index}`}>
          {field.label}: <span className={field.mono ? 'font-mono' : undefined}>{field.value}</span>
        </span>
      ))}
    </div>
  )
}

/** Plain-заголовок пункта: первая строка Markdown без разметки. */
function plainTitle(content: string): string {
  const plain = markdownToPlain(content ?? '').replace(/\s+/g, ' ').trim()
  if (plain.length <= TODO_TITLE_LENGTH) return plain
  return `${plain.slice(0, TODO_TITLE_LENGTH - 1)}…`
}

/**
 * Редактор пункта ToDo: текст, статус и приоритет (`''` — без приоритета).
 * Общий для карточки правой панели и модального окна.
 */
function TodoEditor({
  testId,
  todoId,
  draft,
  onDraftChange,
  status,
  onStatusChange,
  priority,
  onPriorityChange,
  onCancel,
  onSave,
}: {
  testId: string
  todoId: string
  draft: string
  onDraftChange: (value: string) => void
  status: TodoStatus
  onStatusChange: (status: TodoStatus) => void
  priority: TodoPriority | ''
  onPriorityChange: (priority: TodoPriority | '') => void
  onCancel: () => void
  onSave: () => void
}) {
  const { t } = useI18n()
  return (
    <PanelEditor
      testId={`${testId}-editor`}
      title={t('work.todo.edit')}
      entityId={todoId}
      onSubmit={onSave}
      onCancel={onCancel}
      saveTestId={`${testId}-submit`}
      cancelTestId={`${testId}-cancel`}
    >
      <PanelTextarea
        autoFocus
        value={draft}
        onChange={(e) => onDraftChange(e.target.value)}
        rows={3}
        aria-label={t('work.todo.edit')}
        data-testid={`${testId}-textarea`}
      />
      <div className="grid grid-cols-2 gap-2 min-w-0">
        <PanelField label={t('work.todo.status')}>
          <PanelSelect
            value={status}
            onChange={(e) => onStatusChange(e.target.value as TodoStatus)}
            aria-label={t('work.todo.status')}
            data-testid={`${testId}-status-select`}
          >
            {TODO_STATUS_ORDER.map((value) => (
              <option key={value} value={value}>
                {t(TODO_STATUS_LABEL_KEYS[value])}
              </option>
            ))}
          </PanelSelect>
        </PanelField>
        <PanelField label={t('work.todo.priority')}>
          <PanelSelect
            value={priority}
            onChange={(e) => onPriorityChange(e.target.value as TodoPriority | '')}
            aria-label={t('work.todo.priority')}
            data-testid={`${testId}-priority-select`}
          >
            <option value="">{t('work.todo.priorityNone')}</option>
            {TODO_PRIORITY_ORDER.map((value) => (
              <option key={value} value={value}>
                {t(TODO_PRIORITY_LABEL_KEYS[value])}
              </option>
            ))}
          </PanelSelect>
        </PanelField>
      </div>
    </PanelEditor>
  )
}
