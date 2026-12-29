import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useProjectLogStore } from '@/stores/projectLogStore'
import { formatDateTime } from '@/lib/formatDate'
import { synthApi, type ProjectLogEntryDto } from '@/lib/api/synthApi'
import { PanelAddButton, PanelField, PanelIconButton, PanelTextarea } from '@/components/ui/PanelControls'
import { PanelEditor } from '@/components/ui/PanelEditor'
import { PanelSection, PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { PanelCard, type PanelCardField } from '@/components/ui/PanelCard'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { markdownToPlain } from '@/lib/markdown/plain'
import { MARKDOWN_LIMITS } from '@/lib/markdown/limits'
import { utf8ByteLength } from '@/lib/providerAdvanced'
import { usePanelTabLoading } from '@/components/panels/PanelTab'
import { errorText } from '@/components/panels/project/helpers'

/**
 * PROP-054: журнал проекта — страница журнала (`GET /projects/:id/log`),
 * листается китовым футером пагинации (порция 20, как у остальных списков
 * правой панели), полный журнал с фильтрами — в модальном окне.
 *
 * Журнал вынесен из детали проекта: источник — страница журнала (стор
 * `stores/projectLogStore.ts`), live-обновление — событие `project.updated`
 * с `kind: 'log'`.
 */
export function ProjectJournalPreview({
  projectId,
  canEdit,
  onOpenBoard,
}: {
  projectId: string | null
  /** Право изменять содержимое проекта: создание записи (VIEWER читает). */
  canEdit: boolean
  /** Открыть полный журнал в модальном окне. */
  onOpenBoard: () => void
}) {
  const { t, locale } = useI18n()
  const page = useProjectLogStore((s) => (projectId ? s.byProject[projectId] : undefined))
  const refresh = useProjectLogStore((s) => s.refresh)
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!projectId) return
    void refresh(projectId)
  }, [projectId, refresh])

  // Загрузка журнала — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(!!projectId && !!page?.loading && (page?.entries?.length ?? 0) === 0)

  const entries = page?.entries ?? []
  // Китовая пагинация списка: первая порция, «ещё N» и «все TOTAL» догружают
  // следующие страницы журнала тем же `loadMore` стора.
  const pagination = usePanelPagination({
    total: page?.total ?? entries.length,
    loaded: entries.length,
    hasMorePages: page?.nextOffset !== null && page?.nextOffset !== undefined,
    loadPage: projectId ? () => useProjectLogStore.getState().loadMore(projectId) : undefined,
    resetKey: projectId,
  })

  if (!projectId) {
    return (
      <div className="text-[0.625rem] text-muted-foreground/60" data-testid="project-journal">
        {t('projectTab.log.hint')}
      </div>
    )
  }

  const closeAdd = () => {
    setAdding(false)
    setAddDraft('')
    setError(null)
  }

  const toggleAdd = () => {
    if (adding) {
      closeAdd()
      return
    }
    setAddDraft('')
    setError(null)
    setAdding(true)
  }

  const submitAdd = async () => {
    // PROP-154: без права правки (в т.ч. архивный проект) в API не уходим.
    if (!projectId || saving || !canEdit) return
    const text = addDraft.trim()
    if (!text) {
      closeAdd()
      return
    }
    if (utf8ByteLength(text) > MARKDOWN_LIMITS.journalEntry) {
      setError(t('work.journal.itemLimit', { limit: MARKDOWN_LIMITS.journalEntry }))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await synthApi.createProjectLogEntry(projectId, { text })
      setSaving(false)
      closeAdd()
      await refresh(projectId)
    } catch (err) {
      setSaving(false)
      setError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  /** Поля «Подробностей» записи: у legacy-записи без меты значения — «—». */
  const detailFields = (entry: ProjectLogEntryDto): PanelCardField[] => {
    const fields: PanelCardField[] = [
      { label: t('projectTab.log.field.createdBy'), value: entry.author || '—' },
      {
        label: t('projectTab.log.field.createdAt'),
        value: entry.created_at ? formatDateTime(entry.created_at, locale) : '—',
      },
      { label: t('projectTab.log.field.updatedBy'), value: entry.updated_by || '—' },
      {
        label: t('projectTab.log.field.updatedAt'),
        value: entry.updated_at ? formatDateTime(entry.updated_at, locale) : '—',
      },
    ]
    if (entry.session_id) {
      fields.push({
        label: t('projectTab.log.field.session'),
        value: entry.session_id,
        mono: true,
      })
    }
    fields.push({ label: t('projectTab.log.field.id'), value: entry.id, mono: true })
    return fields
  }

  const visibleEntries = entries.slice(0, pagination.shown)

  return (
    <PanelSection
      title={t('projectTab.log.title')}
      count={page?.total === undefined ? undefined : String(page.total)}
      testId="project-journal-section"
      actions={
        <>
          <PanelIconButton
            compact
            icon="layout-masonry"
            label={t('work.modal.tab.journal')}
            onClick={onOpenBoard}
            testId="project-journal-all"
          />
          {canEdit && (
            <PanelAddButton
              label={t('work.journal.add')}
              onClick={toggleAdd}
              testId="project-journal-add"
            />
          )}
        </>
      }
    >
      {adding && (
        <PanelEditor
          testId="project-journal-add-editor"
          title={t('work.journal.add')}
          onSubmit={() => void submitAdd()}
          onCancel={closeAdd}
          saving={saving}
          error={error}
          errorTestId="project-journal-add-error"
          saveTestId="project-journal-add-submit"
          cancelTestId="project-journal-add-cancel"
        >
          <PanelField label={t('work.journal.placeholder')}>
            <PanelTextarea
              autoFocus
              value={addDraft}
              onChange={(e) => setAddDraft(e.target.value)}
              rows={4}
              aria-label={t('work.journal.add')}
              placeholder={t('work.journal.placeholder')}
              data-testid="project-journal-add-textarea"
            />
          </PanelField>
        </PanelEditor>
      )}
      <div className="flex min-w-0 flex-col gap-2" data-testid="project-journal">
        {!page?.loading && entries.length === 0 && !adding && (
          <PanelSectionEmpty
            icon="newspaper"
            title={t('work.journal.empty')}
            testId="project-journal-empty"
          />
        )}

        {entries.length > 0 && (
          <ul className="space-y-2">
            {visibleEntries.map((entry) => {
              const entryTestId = `project-journal-entry-${entry.id}`
              return (
                <PanelCard
                  key={entry.id}
                  testId={entryTestId}
                  text={markdownToPlain(entry.text)}
                  textTestId={`${entryTestId}-text`}
                  details={{ fields: detailFields(entry), testId: `${entryTestId}-details` }}
                  badges={[
                    {
                      label: entry.author ?? t('work.journal.unknownAuthor'),
                      tone: 'muted',
                      testId: `${entryTestId}-author`,
                    },
                    {
                      label: formatDateTime(entry.created_at, locale),
                      tone: 'muted',
                      testId: `${entryTestId}-date`,
                    },
                  ]}
                />
              )
            })}
          </ul>
        )}

        {/* `project-journal-list`, а не `project-journal`: `project-journal-all` занят
            кнопкой-иконкой в шапке секции (открывает модалку журнала). */}
        <PanelListFooter pagination={pagination} testId="project-journal-list" />
      </div>
    </PanelSection>
  )
}
