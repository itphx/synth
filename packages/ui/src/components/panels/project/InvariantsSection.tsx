import { useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { synthApi, type ProjectInvariant, type ProjectInvariantsResponse } from '@/lib/api/synthApi'
import { PanelAddButton, PanelField, PanelIconButton, PanelTextarea } from '@/components/ui/PanelControls'
import { PanelEditor } from '@/components/ui/PanelEditor'
import { PanelSection, PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelCard, type PanelCardField } from '@/components/ui/PanelCard'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { markdownToPlain } from '@/lib/markdown/plain'
import { MARKDOWN_LIMITS } from '@/lib/markdown/limits'
import { utf8ByteLength } from '@/lib/providerAdvanced'
import { confirm } from '@/lib/confirm'
import { errorText } from '@/components/panels/project/helpers'

/**
 * PROP-054: инварианты — список карточек `PanelCard` (по одной на элемент)
 * с inline-редактором `PanelEditor` прямо в панели; кнопка окна (полный
 * Markdown-редактор) — в заголовке секции (лимит элемента — 8 КиБ).
 */
export function InvariantsSection({
  projectId,
  items,
  canEdit,
  onOpenBoard,
  onSaved,
}: {
  projectId: string | null
  /** Список инвариантов проекта (источник истины, у legacy — один `legacy`). */
  items: ProjectInvariant[]
  canEdit: boolean
  onOpenBoard: () => void
  /** Новое состояние списка после мутации (ответ API). */
  onSaved: (state: ProjectInvariantsResponse) => void
}) {
  const { t, locale } = useI18n()
  const pagination = usePanelPagination({ total: items.length, loaded: items.length })
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  /** Поля «Подробностей» элемента: у legacy без меты значения — «—». */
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

  const closeEditors = () => {
    setAdding(false)
    setAddDraft('')
    setEditingId(null)
    setEditDraft('')
    setError(null)
  }

  const toggleAdd = () => {
    setActionError(null)
    if (adding) {
      closeEditors()
      return
    }
    setEditingId(null)
    setEditDraft('')
    setError(null)
    setAddDraft('')
    setAdding(true)
  }

  const startEdit = (item: ProjectInvariant) => {
    setActionError(null)
    setAdding(false)
    setAddDraft('')
    setError(null)
    setEditingId(item.id)
    setEditDraft(item.text)
  }

  const checkLimit = (text: string): boolean => {
    if (utf8ByteLength(text) <= MARKDOWN_LIMITS.invariantItem) return true
    setError(t('work.invariants.itemLimit', { limit: MARKDOWN_LIMITS.invariantItem }))
    return false
  }

  const submitAdd = async () => {
    // PROP-154: без права правки (в т.ч. архивный проект) в API не уходим.
    if (!projectId || saving || !canEdit) return
    const text = addDraft.trim()
    if (!text || !checkLimit(text)) return
    setSaving(true)
    setError(null)
    try {
      const state = await synthApi.createProjectInvariant(projectId, text)
      setSaving(false)
      closeEditors()
      onSaved(state)
    } catch (err) {
      setSaving(false)
      setError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  const submitEdit = async (itemId: string) => {
    if (!projectId || saving || !canEdit) return
    const text = editDraft.trim()
    if (!text || !checkLimit(text)) return
    setSaving(true)
    setError(null)
    try {
      const state = await synthApi.updateProjectInvariant(projectId, itemId, text)
      setSaving(false)
      closeEditors()
      onSaved(state)
    } catch (err) {
      setSaving(false)
      setError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  const handleDelete = async (item: ProjectInvariant) => {
    if (!projectId || saving || !canEdit) return
    setActionError(null)
    const ok = await confirm({
      title: t('projectTab.invariants.deleteConfirmTitle'),
      message: t('projectTab.invariants.deleteConfirmMessage'),
      variant: 'danger',
    })
    if (!ok) return
    setSaving(true)
    try {
      const state = await synthApi.deleteProjectInvariant(projectId, item.id)
      setSaving(false)
      if (editingId === item.id) closeEditors()
      onSaved(state)
    } catch (err) {
      setSaving(false)
      setActionError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  return (
    <PanelSection
      title={t('projectTab.invariants.title')}
      count={String(items.length)}
      testId="project-invariants-section"
      actions={
        <>
          <PanelIconButton
            compact
            icon="layout-masonry"
            label={t('work.modal.tab.invariants')}
            onClick={onOpenBoard}
            testId="project-invariants-board"
          />
          {canEdit && (
            <PanelAddButton
              label={t('work.invariants.add')}
              onClick={toggleAdd}
              testId="project-invariants-add"
            />
          )}
        </>
      }
    >
      {actionError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
          data-testid="project-invariants-error"
        >
          {actionError}
        </div>
      )}
      {adding && (
        <PanelEditor
          testId="project-invariants-add-editor"
          title={t('work.invariants.add')}
          onSubmit={() => void submitAdd()}
          onCancel={closeEditors}
          saving={saving}
          error={error}
          errorTestId="project-invariants-add-error"
          saveTestId="project-invariants-add-submit"
          cancelTestId="project-invariants-add-cancel"
        >
          <PanelField label={t('work.invariants.title')}>
            <PanelTextarea
              autoFocus
              value={addDraft}
              onChange={(e) => setAddDraft(e.target.value)}
              rows={8}
              aria-label={t('work.invariants.add')}
              data-testid="project-invariants-add-textarea"
            />
          </PanelField>
        </PanelEditor>
      )}
      {items.length > 0 ? (
        <ul className="space-y-2">
          {items.slice(0, pagination.shown).map((item) => {
            const itemTestId = `project-invariants-item-${item.id}`
            return (
              <PanelCard
                key={item.id}
                testId={itemTestId}
                text={markdownToPlain(item.text)}
                textTestId={`${itemTestId}-text`}
                details={{ fields: detailFields(item), testId: `${itemTestId}-details` }}
                actions={
                  canEdit
                    ? [
                        {
                          key: 'edit',
                          icon: 'edit-2',
                          label: t('work.invariants.edit'),
                          onClick: () => startEdit(item),
                          testId: `${itemTestId}-edit`,
                        },
                        {
                          key: 'delete',
                          icon: 'delete-bin',
                          label: t('common.delete'),
                          onClick: () => void handleDelete(item),
                          destructive: true,
                          testId: `${itemTestId}-delete`,
                        },
                      ]
                    : undefined
                }
              >
                {editingId === item.id && (
                  <PanelEditor
                    testId={`${itemTestId}-editor`}
                    title={t('work.invariants.edit')}
                    entityId={item.id}
                    onSubmit={() => void submitEdit(item.id)}
                    onCancel={closeEditors}
                    saving={saving}
                    error={error}
                    errorTestId={`${itemTestId}-error`}
                    saveTestId={`${itemTestId}-submit`}
                    cancelTestId={`${itemTestId}-cancel`}
                  >
                    <PanelField label={t('work.invariants.title')}>
                      <PanelTextarea
                        autoFocus
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={8}
                        aria-label={t('work.invariants.edit')}
                        data-testid={`${itemTestId}-textarea`}
                      />
                    </PanelField>
                  </PanelEditor>
                )}
              </PanelCard>
            )
          })}
        </ul>
      ) : !adding ? (
        <PanelSectionEmpty
          icon="shield"
          title={t('work.invariants.empty')}
          testId="project-invariants-empty"
        />
      ) : null}
      <PanelListFooter pagination={pagination} testId="project-invariants" />
    </PanelSection>
  )
}
