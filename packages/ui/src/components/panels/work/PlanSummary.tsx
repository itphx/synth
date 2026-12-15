import { useState } from 'react'

import type { PlanItem, ProjectPlan } from '@itphx/synth-shared/types'

import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { markdownToPlain } from '@/lib/markdown/plain'
import {
  PanelCard,
  type PanelCardAction,
  type PanelCardBadge,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'
import {
  PanelAddButton,
  PanelField,
  PanelIconButton,
  PanelInput,
  PanelSelect,
  PanelTextarea,
} from '@/components/ui/PanelControls'
import { PanelEditor } from '@/components/ui/PanelEditor'
import { PanelSection, PanelSectionEmpty } from '../PanelSection'
import { TaskGroup } from './TaskGroup'
import { TODO_PRIORITY_LABEL_KEYS } from './labels'

/**
 * Сколько пунктов группы показываем в панели до «показать ещё».
 *
 * Полный список — в модальном окне (`WorkModal`, вкладка «Доска»): в панели
 * нет ни вложенного скролла, ни `max-h-*` (PROP-054: «Убрать фиксированный
 * max-h-48»).
 */
export const PLAN_PREVIEW_ITEMS = 5

/** Приоритеты пункта плана в порядке селекта. */
const PLAN_PRIORITY_ORDER: PlanItem['priority'][] = ['high', 'medium', 'low']

/** Тон бейджа приоритета пункта плана. */
const PLAN_PRIORITY_TONE: Record<PlanItem['priority'], PanelCardTone> = {
  high: 'error',
  medium: 'warning',
  low: 'muted',
}

/** Поля формы пункта плана (создание и правка). */
export interface PlanItemDraft {
  title: string
  description?: string
  priority: PlanItem['priority']
  /** Колонка (статус пункта). */
  columnId: string
}

export interface PlanSummaryProps {
  /** План проекта (`null` — плана нет). */
  plan: ProjectPlan | null
  /** Право правки (owner/EDITOR/LEAD/ADMIN). */
  canEdit?: boolean
  /** Создать пункт в колонке. */
  onAddItem?: (input: PlanItemDraft) => void
  /** Изменить пункт (текст/описание/приоритет/колонка). */
  onUpdateItem?: (itemId: string, input: PlanItemDraft) => void
  /** Удалить пункт. */
  onDeleteItem?: (itemId: string) => void
  /** Создать план с дефолтными колонками (пустое состояние). */
  onCreatePlan?: () => void
  /** Открыть полную доску (модальное окно). */
  onOpenBoard?: () => void
  /** Маркер для тестов. */
  testId?: string
}

/** Пункты колонки в порядке `order`. */
function itemsOfColumn(items: PlanItem[], columnId: string): PlanItem[] {
  return items
    .filter((item) => item.columnId === columnId)
    .sort((a, b) => a.order - b.order)
}

/**
 * Компактный план проекта для правой панели (PROP-054).
 *
 * Как и ToDo сессии: плоская `PanelSection` («План проекта») с «+» в шапке,
 * группы по колонкам (`TaskGroup`) только с пунктами (пустые колонки не
 * рисуются), пункты — стандартные карточки `PanelCard` с текстом в 3 строки
 * (`text`), бейджем приоритета и «Подробностями» (поля приоритет/колонка/
 * обновлён/теги/зависимости/id); правка — inline-форма `PanelEditor`
 * (название, описание, колонка, приоритет). Показаны первые
 * {@link PLAN_PREVIEW_ITEMS} пунктов группы, дальше — «показать ещё»; полный
 * список — в модальном окне.
 */
export function PlanSummary({
  plan,
  canEdit = false,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
  onCreatePlan,
  onOpenBoard,
  testId = 'plan-summary',
}: PlanSummaryProps) {
  const { t, locale } = useI18n()
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [addingColumnId, setAddingColumnId] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftDescription, setDraftDescription] = useState('')
  const [draftPriority, setDraftPriority] = useState<PlanItem['priority']>('medium')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [editPriority, setEditPriority] = useState<PlanItem['priority']>('medium')
  const [editColumnId, setEditColumnId] = useState('')

  const columns = [...(plan?.columns ?? [])].sort((a, b) => a.order - b.order)
  const items = plan?.items ?? []

  const startAdd = (columnId: string) => {
    setEditingId(null)
    setAddingColumnId(columnId)
    setDraftTitle('')
    setDraftDescription('')
    setDraftPriority('medium')
  }

  const closeAdd = () => {
    setAddingColumnId(null)
    setDraftTitle('')
    setDraftDescription('')
    setDraftPriority('medium')
  }

  const submitAdd = () => {
    const columnId = addingColumnId ?? columns[0]?.id
    const title = draftTitle.trim()
    const description = draftDescription
    const priority = draftPriority
    closeAdd()
    if (!title || !columnId) return
    onAddItem?.({
      title,
      columnId,
      priority,
      ...(description.trim() ? { description } : {}),
    })
  }

  const startEdit = (item: PlanItem) => {
    setAddingColumnId(null)
    setEditingId(item.id)
    setEditTitle(item.title)
    setEditDescription(item.description ?? '')
    setEditPriority(item.priority)
    setEditColumnId(item.columnId)
  }

  const submitEdit = (itemId: string) => {
    const title = editTitle.trim()
    const description = editDescription
    const priority = editPriority
    const columnId = editColumnId
    setEditingId(null)
    if (!title) return
    onUpdateItem?.(itemId, { title, description, priority, columnId })
  }

  if (!plan || columns.length === 0) {
    return (
      <PanelSection
        title={t('sessionTab.plan.title')}
        testId={`${testId}-section`}
        actions={
          onOpenBoard ? (
            <PanelIconButton
              compact
              icon="layout-masonry"
              label={t('work.modal.tab.board')}
              onClick={onOpenBoard}
              testId={`${testId}-board`}
            />
          ) : undefined
        }
      >
        <PanelSectionEmpty
          icon="layout-masonry"
          title={t('sessionTab.plan.empty')}
          hint={t('sessionTab.plan.hint')}
          testId={`${testId}-empty`}
          action={
            canEdit && onCreatePlan ? (
              <button
                type="button"
                onClick={onCreatePlan}
                data-testid={`${testId}-create`}
                className="rounded-lg border border-border px-2 py-1 text-[0.625rem] font-medium text-foreground transition-colors hover:bg-interactive-hover"
              >
                {t('work.plan.create')}
              </button>
            ) : undefined
          }
        />
      </PanelSection>
    )
  }

  return (
    <PanelSection
      title={t('sessionTab.plan.title')}
      count={String(items.length)}
      testId={`${testId}-section`}
      actions={
        <>
          {onOpenBoard && (
            <PanelIconButton
              compact
              icon="layout-masonry"
              label={t('work.modal.tab.board')}
              onClick={onOpenBoard}
              testId={`${testId}-board`}
            />
          )}
          {canEdit && onAddItem && (
            <PanelAddButton
              label={t('work.plan.newItem')}
              onClick={() =>
                addingColumnId !== null ? closeAdd() : startAdd(columns[0]!.id)
              }
              testId={`${testId}-add`}
            />
          )}
        </>
      }
    >
      {addingColumnId !== null && (
        <PanelEditor
          testId={`${testId}-add-form`}
          title={t('work.plan.newItem')}
          onSubmit={submitAdd}
          onCancel={closeAdd}
          submitLabel={t('common.create')}
          saveTestId={`${testId}-add-submit`}
          cancelTestId={`${testId}-add-cancel`}
        >
          <PanelField label={t('work.board.itemTitle')}>
            <PanelInput
              autoFocus
              type="text"
              value={draftTitle}
              placeholder={t('work.board.itemPlaceholder')}
              onChange={(e) => setDraftTitle(e.target.value)}
              aria-label={t('work.board.itemTitle')}
              data-testid={`${testId}-add-input`}
            />
          </PanelField>
          <PanelField label={t('work.board.itemDescription')}>
            <PanelTextarea
              value={draftDescription}
              onChange={(e) => setDraftDescription(e.target.value)}
              rows={3}
              aria-label={t('work.board.itemDescription')}
              data-testid={`${testId}-add-description`}
            />
          </PanelField>
          <div className="grid grid-cols-2 gap-2 min-w-0">
            <PanelField label={t('work.plan.field.column')}>
              <PanelSelect
                value={addingColumnId}
                onChange={(e) => setAddingColumnId(e.target.value)}
                aria-label={t('work.plan.field.column')}
                data-testid={`${testId}-add-column`}
              >
                {columns.map((column) => (
                  <option key={column.id} value={column.id}>
                    {column.name}
                  </option>
                ))}
              </PanelSelect>
            </PanelField>
            <PanelField label={t('work.plan.field.priority')}>
              <PanelSelect
                value={draftPriority}
                onChange={(e) => setDraftPriority(e.target.value as PlanItem['priority'])}
                aria-label={t('work.plan.field.priority')}
                data-testid={`${testId}-add-priority`}
              >
                {PLAN_PRIORITY_ORDER.map((value) => (
                  <option key={value} value={value}>
                    {t(TODO_PRIORITY_LABEL_KEYS[value])}
                  </option>
                ))}
              </PanelSelect>
            </PanelField>
          </div>
        </PanelEditor>
      )}

      {items.length === 0 && addingColumnId === null ? (
        <PanelSectionEmpty
          icon="layout-masonry"
          title={t('sessionTab.plan.emptyItems')}
          hint={t('sessionTab.plan.emptyItemsHint')}
          testId={`${testId}-empty-items`}
        />
      ) : (
      <div className="flex min-w-0 flex-col gap-2" data-testid={`${testId}-groups`}>
        {columns.map((column) => {
          const columnItems = itemsOfColumn(items, column.id)
          // Как в ToDo: статусы (колонки) без пунктов не рисуем.
          if (columnItems.length === 0) return null
          const expanded = expandedGroups[column.id] === true
          const visible = expanded ? columnItems : columnItems.slice(0, PLAN_PREVIEW_ITEMS)
          const hidden = columnItems.length - visible.length
          return (
            <TaskGroup
              key={column.id}
              title={column.name}
              count={columnItems.length}
              wip={column.wipLimit ? { current: columnItems.length, limit: column.wipLimit } : null}
              testId={`${testId}-group-${column.id}`}
            >
              <ul className="space-y-2">
                {visible.map((item) => {
                  const itemTestId = `${testId}-item-${item.id}`
                  const columnName = columns.find((col) => col.id === item.columnId)?.name
                  const dependsOnCount = (item.dependsOn ?? []).length
                  const badges: PanelCardBadge[] = [
                    {
                      label: t(TODO_PRIORITY_LABEL_KEYS[item.priority]),
                      tone: PLAN_PRIORITY_TONE[item.priority],
                      testId: `${itemTestId}-priority`,
                    },
                  ]
                  const fields: PanelCardField[] = [
                    {
                      label: t('work.plan.field.priority'),
                      value: t(TODO_PRIORITY_LABEL_KEYS[item.priority]),
                    },
                  ]
                  if (columnName) {
                    fields.push({ label: t('work.plan.field.column'), value: columnName })
                  }
                  if (item.createdBy) {
                    fields.push({ label: t('work.plan.field.createdBy'), value: item.createdBy })
                  }
                  if (item.createdAt) {
                    fields.push({
                      label: t('work.plan.field.createdAt'),
                      value: formatDateTime(item.createdAt, locale),
                    })
                  }
                  fields.push({
                    label: t('work.plan.field.updated'),
                    value: formatDateTime(item.updatedAt, locale),
                  })
                  if (item.tags && item.tags.length > 0) {
                    fields.push({
                      label: t('work.plan.field.tags'),
                      value: item.tags.join(', '),
                    })
                  }
                  if (dependsOnCount > 0) {
                    fields.push({
                      label: t('work.plan.field.dependsOn'),
                      value: String(dependsOnCount),
                    })
                  }
                  fields.push({ label: t('work.plan.field.id'), value: item.id, mono: true })

                  const actions: PanelCardAction[] = []
                  if (canEdit && onUpdateItem) {
                    actions.push({
                      key: 'edit',
                      icon: 'edit-2',
                      label: t('work.task.action.edit'),
                      onClick: () => startEdit(item),
                    })
                  }
                  if (canEdit && onDeleteItem) {
                    actions.push({
                      key: 'delete',
                      icon: 'trash-2',
                      label: t('work.task.action.delete'),
                      onClick: () => onDeleteItem(item.id),
                      destructive: true,
                    })
                  }

                  const description = item.description ? markdownToPlain(item.description) : ''

                  return (
                    <PanelCard
                      key={item.id}
                      testId={itemTestId}
                      text={item.title}
                      textTestId={`${itemTestId}-text`}
                      badges={badges}
                      body={
                        description ? (
                          <span className="line-clamp-3 break-words whitespace-pre-line">
                            {description}
                          </span>
                        ) : undefined
                      }
                      details={{ fields, testId: `${itemTestId}-details` }}
                      actions={actions}
                    >
                      {editingId === item.id && (
                        <PanelEditor
                          testId={`${itemTestId}-editor`}
                          title={t('work.plan.editItem')}
                          entityId={item.id}
                          onSubmit={() => submitEdit(item.id)}
                          onCancel={() => setEditingId(null)}
                          saveTestId={`${itemTestId}-submit`}
                          cancelTestId={`${itemTestId}-cancel`}
                        >
                          <PanelField label={t('work.board.itemTitle')}>
                            <PanelInput
                              autoFocus
                              type="text"
                              value={editTitle}
                              placeholder={t('work.board.itemPlaceholder')}
                              onChange={(e) => setEditTitle(e.target.value)}
                              aria-label={t('work.board.itemTitle')}
                              data-testid={`${itemTestId}-title-input`}
                            />
                          </PanelField>
                          <PanelField label={t('work.board.itemDescription')}>
                            <PanelTextarea
                              value={editDescription}
                              onChange={(e) => setEditDescription(e.target.value)}
                              rows={3}
                              aria-label={t('work.board.itemDescription')}
                              data-testid={`${itemTestId}-description`}
                            />
                          </PanelField>
                          <div className="grid grid-cols-2 gap-2 min-w-0">
                            <PanelField label={t('work.plan.field.column')}>
                              <PanelSelect
                                value={editColumnId}
                                onChange={(e) => setEditColumnId(e.target.value)}
                                aria-label={t('work.plan.field.column')}
                                data-testid={`${itemTestId}-column`}
                              >
                                {columns.map((col) => (
                                  <option key={col.id} value={col.id}>
                                    {col.name}
                                  </option>
                                ))}
                              </PanelSelect>
                            </PanelField>
                            <PanelField label={t('work.plan.field.priority')}>
                              <PanelSelect
                                value={editPriority}
                                onChange={(e) =>
                                  setEditPriority(e.target.value as PlanItem['priority'])
                                }
                                aria-label={t('work.plan.field.priority')}
                                data-testid={`${itemTestId}-priority-select`}
                              >
                                {PLAN_PRIORITY_ORDER.map((value) => (
                                  <option key={value} value={value}>
                                    {t(TODO_PRIORITY_LABEL_KEYS[value])}
                                  </option>
                                ))}
                              </PanelSelect>
                            </PanelField>
                          </div>
                        </PanelEditor>
                      )}
                    </PanelCard>
                  )
                })}
              </ul>

              {hidden > 0 && (
                <button
                  type="button"
                  onClick={() => setExpandedGroups((prev) => ({ ...prev, [column.id]: true }))}
                  data-testid={`${testId}-group-${column.id}-more`}
                  className="min-h-6 self-start rounded border border-border px-2 py-1 text-[0.625rem] text-muted-foreground transition-colors hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t('work.plan.showMore', { count: hidden })}
                </button>
              )}

              {expanded && columnItems.length > PLAN_PREVIEW_ITEMS && (
                <button
                  type="button"
                  onClick={() => setExpandedGroups((prev) => ({ ...prev, [column.id]: false }))}
                  data-testid={`${testId}-group-${column.id}-less`}
                  className="min-h-6 self-start rounded border border-border px-2 py-1 text-[0.625rem] text-muted-foreground transition-colors hover:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t('work.plan.showLess')}
                </button>
              )}
            </TaskGroup>
          )
        })}
      </div>
      )}
    </PanelSection>
  )
}
