import { useState } from 'react'

import type { ProjectInvariant } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { MARKDOWN_LIMITS } from '@/lib/markdown/limits'
import { PanelCard, type PanelCardAction, type PanelCardField } from '@/components/ui/PanelCard'
import { PanelSectionEmpty } from '../PanelSection'
import { MarkdownEditor } from './MarkdownEditor'
import { MarkdownText } from './MarkdownText'

export interface InvariantsListProps {
  /** Элементы списка инвариантов проекта. */
  items: ProjectInvariant[]
  /** Право правки (создание/правка/удаление). */
  canEdit?: boolean
  /** Идёт сохранение (кнопки редактора показывают «Сохранение…»). */
  saving?: boolean
  /** Создать элемент (готовый непустой текст). */
  onAdd?: (text: string) => void
  /** Изменить текст элемента. */
  onEdit?: (itemId: string, text: string) => void
  /** Удалить элемент (подтверждение — у вызывающего). */
  onDelete?: (itemId: string) => void
  /** Маркер для тестов. */
  testId?: string
}

/**
 * Список инвариантов проекта в модальном окне (PROP-054).
 *
 * Карточки — стандартный `PanelCard`: текст рендерится через `MarkdownText`
 * (как журнал в режиме `render`), «Подробности» — авторство/время/ID, действия —
 * правка (`MarkdownEditor` с лимитом элемента) и удаление.
 */
export function InvariantsList({
  items,
  canEdit = false,
  saving = false,
  onAdd,
  onEdit,
  onDelete,
  testId = 'invariants-list',
}: InvariantsListProps) {
  const { t, locale } = useI18n()
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')

  const detailFields = (item: ProjectInvariant): PanelCardField[] => [
    { label: t('projectTab.invariants.field.createdBy'), value: item.createdBy || '—' },
    {
      label: t('projectTab.invariants.field.createdAt'),
      value: item.createdAt ? formatDateTime(item.createdAt, locale) : '—',
    },
    { label: t('projectTab.invariants.field.updatedBy'), value: item.updatedBy || '—' },
    {
      label: t('projectTab.invariants.field.updatedAt'),
      value: item.updatedAt ? formatDateTime(item.updatedAt, locale) : '—',
    },
    { label: t('projectTab.invariants.field.id'), value: item.id, mono: true },
  ]

  const submitAdd = () => {
    const text = addDraft.trim()
    if (!text) {
      setAdding(false)
      return
    }
    onAdd?.(text)
    setAdding(false)
    setAddDraft('')
  }

  const submitEdit = (itemId: string) => {
    const text = editDraft.trim()
    setEditingId(null)
    if (!text) return
    onEdit?.(itemId, text)
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid={testId}>
      {canEdit && onAdd && !adding && (
        <button
          type="button"
          onClick={() => {
            setAdding(true)
            setAddDraft('')
          }}
          data-testid={`${testId}-add`}
          className="self-start rounded-lg border border-border px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-interactive-hover"
        >
          {t('work.invariants.add')}
        </button>
      )}

      {adding && (
        <div
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-input p-2"
          data-testid={`${testId}-add-form`}
        >
          <MarkdownEditor
            value={addDraft}
            onChange={setAddDraft}
            onSave={submitAdd}
            onCancel={() => {
              setAdding(false)
              setAddDraft('')
            }}
            saving={saving}
            limit={MARKDOWN_LIMITS.invariantItem}
            label={t('work.invariants.add')}
            testId={`${testId}-add-editor`}
          />
        </div>
      )}

      {items.length === 0 && !adding && (
        <PanelSectionEmpty
          icon="shield"
          title={t('work.invariants.empty')}
          testId={`${testId}-empty`}
        />
      )}

      {items.length > 0 && (
        <ul className="flex min-w-0 flex-col gap-2" data-testid={`${testId}-items`}>
          {items.map((item) => {
            const itemTestId = `${testId}-item-${item.id}`
            const actions: PanelCardAction[] = []
            if (canEdit && onEdit) {
              actions.push({
                key: 'edit',
                icon: 'edit-2',
                label: t('work.invariants.edit'),
                onClick: () => {
                  setAdding(false)
                  setAddDraft('')
                  setEditingId(item.id)
                  setEditDraft(item.text)
                },
              })
            }
            if (canEdit && onDelete) {
              actions.push({
                key: 'delete',
                icon: 'delete-bin',
                label: t('common.delete'),
                onClick: () => onDelete(item.id),
                destructive: true,
              })
            }
            return (
              <PanelCard
                key={item.id}
                testId={itemTestId}
                body={
                  editingId === item.id ? (
                    <MarkdownEditor
                      value={editDraft}
                      onChange={setEditDraft}
                      onSave={() => submitEdit(item.id)}
                      onCancel={() => setEditingId(null)}
                      saving={saving}
                      limit={MARKDOWN_LIMITS.invariantItem}
                      label={t('work.invariants.edit')}
                      testId={`${itemTestId}-editor`}
                    />
                  ) : (
                    <MarkdownText
                      content={item.text}
                      mode="render"
                      className="text-xs text-foreground"
                      testId={`${itemTestId}-text`}
                    />
                  )
                }
                details={{ fields: detailFields(item), testId: `${itemTestId}-details` }}
                actions={actions.length > 0 ? actions : undefined}
              />
            )
          })}
        </ul>
      )}
    </div>
  )
}
