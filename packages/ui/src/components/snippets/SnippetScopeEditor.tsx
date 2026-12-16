import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { snippetsApi, type Snippet, type SnippetScope } from '@/lib/api/snippets'
import { useSnippetsStore } from '@/stores/snippetsStore'
import { confirm } from '@/lib/confirm'
import { PanelCard, type PanelCardBadge, type PanelCardField } from '../ui/PanelCard'
import {
  PanelAddButton,
  PanelField,
  PanelInput,
  PanelTextarea,
} from '../ui/PanelControls'
import { PanelEditor } from '../ui/PanelEditor'
import { PanelSection, PanelSectionEmpty } from '../panels/PanelSection'
import { Button } from '../ui/button'
import { TextArea, TextField } from '../ui/settings'

/** i18n-ключи уровня сниппета. */
const SCOPE_LABEL_KEYS: Record<SnippetScope, string> = {
  user: 'snippets.scopeUser',
  project: 'snippets.scopeProject',
  instance: 'snippets.scopeInstance',
}

/**
 * ADR-126 §4: редактор сниппетов одного уровня.
 *
 * Используется тремя точками:
 * - Настройки → «Сниппеты» — `scope:'user'`;
 * - Настройки → админ-раздел «Сниппеты» — `scope:'instance'`;
 * - правая панель → «Проект» — `scope:'project'` (+ `projectId`).
 *
 * `canEdit=false` — только просмотр (VIEWER проекта / не-админ).
 */
export function SnippetScopeEditor({
  scope,
  projectId,
  canEdit,
  variant = 'default',
}: {
  scope: SnippetScope
  projectId?: string
  canEdit: boolean
  /** `panel` — стандартный список правой панели (своя `PanelSection`, «+» в шапке, `PanelEditor` в карточке). */
  variant?: 'default' | 'panel'
}) {
  const { t, locale } = useI18n()
  const [items, setItems] = useState<Snippet[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await snippetsApi.listSnippets({
        scope,
        ...(scope === 'project' && projectId ? { projectId } : {}),
      })
      setItems(response.snippets ?? [])
    } catch {
      setError(t('snippets.error'))
    } finally {
      setLoading(false)
    }
  }, [projectId, scope, t])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * Реестр сниппетов изменился на сервере (событие шины `snippets.updated`,
   * ADR-126 §4): сниппет создан, изменён или удалён в другом клиенте, в соседней
   * вкладке либо тулом из чата.
   *
   * Перечитываем **только список**: выбранная запись и поля формы (имя, описание,
   * текст) — ввод пользователя, они не сбрасываются, иначе чужая мутация
   * стирала бы недописанный сниппет. Первый рендер пропускается (его грузит
   * эффект выше).
   */
  const snippetsRevision = useSnippetsStore((s) => s.revision)
  const loadedSnippetsRevisionRef = useRef(snippetsRevision)
  useEffect(() => {
    if (loadedSnippetsRevisionRef.current === snippetsRevision) return
    loadedSnippetsRevisionRef.current = snippetsRevision
    void load()
  }, [snippetsRevision, load])

  const resetForm = () => {
    setSelected(null)
    setCreating(false)
    setName('')
    setDescription('')
    setBody('')
  }

  const select = (snippet: Snippet) => {
    if (!canEdit) return
    setCreating(false)
    setSelected(snippet.name)
    setName(snippet.name)
    setDescription(snippet.description ?? '')
    setBody(snippet.body)
  }

  const save = async () => {
    const trimmed = name.trim()
    if (!trimmed || !canEdit) return
    if (scope === 'project' && !projectId) {
      setError(t('snippets.projectRequired'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const project = scope === 'project' && projectId ? { projectId } : {}
      if (selected) {
        await snippetsApi.updateSnippet(selected, {
          name: trimmed,
          body,
          description: description.trim() || null,
          scope,
          ...project,
        })
      } else {
        await snippetsApi.createSnippet({
          name: trimmed,
          body,
          description: description.trim() || undefined,
          scope,
          ...project,
        })
      }
      resetForm()
      await load()
    } catch {
      setError(t('snippets.saveError'))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (snippetName: string) => {
    if (!canEdit) return
    if (scope === 'project' && !projectId) return
    const ok = await confirm({
      title: t('snippets.deleteConfirmTitle'),
      message: t('snippets.deleteConfirmMessage', { name: snippetName }),
      variant: 'danger',
    })
    if (!ok) return
    setSaving(true)
    setError(null)
    try {
      await snippetsApi.deleteSnippet(
        snippetName,
        scope === 'project' && projectId ? { projectId } : undefined,
      )
      if (selected === snippetName) resetForm()
      await load()
    } catch {
      setError(t('snippets.deleteError'))
    } finally {
      setSaving(false)
    }
  }

  /** Поля «Подробностей» сниппета: создатель и время создания (когда есть). */
  const snippetDetailFields = (item: Snippet): PanelCardField[] => {
    const fields: PanelCardField[] = []
    if (item.createdBy) {
      fields.push({ label: t('snippets.field.createdBy'), value: item.createdBy })
    }
    if (item.createdAt) {
      fields.push({
        label: t('snippets.field.createdAt'),
        value: formatDateTime(item.createdAt, locale),
      })
    }
    return fields
  }

  const panelFields = (
    <>
      <PanelField label={t('snippets.name')}>
        <PanelInput
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="signoff"
          disabled={saving}
          aria-label={t('snippets.name')}
          data-testid="snippet-name-input"
        />
      </PanelField>
      <PanelField label={t('snippets.descriptionField')}>
        <PanelInput
          type="text"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          disabled={saving}
          aria-label={t('snippets.descriptionField')}
          data-testid="snippet-description-input"
        />
      </PanelField>
      <PanelField label={t('snippets.body')}>
        <PanelTextarea
          value={body}
          onChange={(event) => setBody(event.target.value)}
          rows={5}
          disabled={saving}
          aria-label={t('snippets.body')}
          data-testid="snippet-body-input"
        />
      </PanelField>
    </>
  )

  if (variant === 'panel') {
    return (
      <PanelSection
        title={t('projectTab.snippets.title')}
        count={String(items.length)}
        testId="project-snippets-section"
        actions={
          canEdit ? (
            <PanelAddButton
              label={t('snippets.create')}
              onClick={() => {
                if (creating) resetForm()
                else {
                  resetForm()
                  setCreating(true)
                }
              }}
              testId="project-snippets-add"
            />
          ) : undefined
        }
      >
        {error && (
          <div role="alert" className="p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
            {error}
          </div>
        )}

        {!canEdit && <p className="text-xs text-muted-foreground">{t('snippets.readOnly')}</p>}

        {creating && (
          <PanelEditor
            testId="snippet-create-form"
            title={t('snippets.create')}
            onSubmit={() => void save()}
            onCancel={resetForm}
            submitLabel={t('snippets.create')}
            saving={saving}
          >
            {panelFields}
          </PanelEditor>
        )}

        {loading && <div className="text-sm text-muted-foreground">{t('common.loading')}</div>}
        {!loading && items.length === 0 && (
          <PanelSectionEmpty icon="code-box" title={t('snippets.empty')} testId="snippet-empty" />
        )}
        {!loading && items.length > 0 && (
          <ul className="space-y-2" data-testid="snippet-list">
            {items.map((item) => {
              const snippetTestId = `snippet-${item.name}`
              const badges: PanelCardBadge[] = [
                { label: t(SCOPE_LABEL_KEYS[item.scope]), tone: 'muted' },
              ]
              if (!item.trusted) {
                badges.push({ label: t('snippets.untrusted'), tone: 'warning' })
              }
              const detailFields = snippetDetailFields(item)
              return (
                <PanelCard
                  key={`${item.scope}:${item.name}`}
                  testId={snippetTestId}
                  text={`#${item.name}`}
                  textTestId={`${snippetTestId}-text`}
                  badges={badges}
                  details={{
                    testId: `${snippetTestId}-details`,
                    ...(detailFields.length > 0 ? { fields: detailFields } : {}),
                    content: (
                      <div className="flex flex-col gap-0.5">
                        {item.description && <span>{item.description}</span>}
                        <span className="whitespace-pre-wrap break-words font-mono text-[0.625rem]">
                          {item.body}
                        </span>
                      </div>
                    ),
                  }}
                  actions={
                    canEdit
                      ? [
                          {
                            key: 'edit',
                            icon: 'edit-2',
                            label: t('snippets.edit'),
                            onClick: () => select(item),
                            testId: `${snippetTestId}-edit`,
                          },
                          {
                            key: 'delete',
                            icon: 'trash-2',
                            label: t('snippets.delete'),
                            onClick: () => void remove(item.name),
                            destructive: true,
                            testId: `${snippetTestId}-delete`,
                          },
                        ]
                      : undefined
                  }
                >
                  {selected === item.name && (
                    <PanelEditor
                      testId={`${snippetTestId}-editor`}
                      title={t('snippets.edit')}
                      entityId={`#${item.name}`}
                      onSubmit={() => void save()}
                      onCancel={resetForm}
                      submitLabel={t('snippets.save')}
                      cancelLabel={t('snippets.cancel')}
                      saving={saving}
                    >
                      {panelFields}
                    </PanelEditor>
                  )}
                </PanelCard>
              )
            })}
          </ul>
        )}

        {!loading && items.some((item) => !item.trusted) && (
          <p className="text-[0.625rem] text-status-warning/80">{t('snippets.untrustedHint')}</p>
        )}
      </PanelSection>
    )
  }

  return (
    <div className="space-y-3 min-w-0">
      {error && (
        <div role="alert" className="p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
          {error}
        </div>
      )}

      {canEdit && (
        <div className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <TextField
              label={t('snippets.name')}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="signoff"
              disabled={saving}
            />
            <TextField
              label={t('snippets.descriptionField')}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={saving}
            />
          </div>
          <TextArea
            label={t('snippets.body')}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            rows={6}
            disabled={saving}
          />
          <div className="flex items-center gap-2">
            <Button onClick={() => void save()} disabled={saving || !name.trim()}>
              {selected ? t('snippets.save') : t('snippets.create')}
            </Button>
            {selected && (
              <>
                <Button variant="outline" onClick={resetForm} disabled={saving}>
                  {t('snippets.cancel')}
                </Button>
                <Button variant="outline" onClick={() => void remove(selected)} disabled={saving}>
                  {t('snippets.delete')}
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {!canEdit && <p className="text-xs text-muted-foreground">{t('snippets.readOnly')}</p>}

      {loading && <div className="text-sm text-muted-foreground">{t('common.loading')}</div>}
      {!loading && items.length === 0 && (
        <PanelSectionEmpty
          icon="code-box"
          title={t('snippets.empty')}
          testId="snippet-empty"
        />
      )}
      {!loading && items.length > 0 && (
        <ul className="space-y-2" data-testid="snippet-list">
          {items.map((item) => {
            const snippetTestId = `snippet-${item.name}`
            const badges: PanelCardBadge[] = [
              { label: t(SCOPE_LABEL_KEYS[item.scope]), tone: 'muted' },
            ]
            if (!item.trusted) {
              badges.push({ label: t('snippets.untrusted'), tone: 'warning' })
            }
            const detailFields = snippetDetailFields(item)
            return (
              <PanelCard
                key={`${item.scope}:${item.name}`}
                testId={snippetTestId}
                title={
                  <button
                    type="button"
                    onClick={() => select(item)}
                    title={`#${item.name}`}
                    className="block w-full min-w-0 truncate text-left text-sm font-medium hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    #{item.name}
                  </button>
                }
                badges={badges}
                details={{
                  testId: `${snippetTestId}-details`,
                  ...(detailFields.length > 0 ? { fields: detailFields } : {}),
                  content: (
                    <div className="flex flex-col gap-0.5">
                      {item.description && <span>{item.description}</span>}
                      <span className="whitespace-pre-wrap break-words font-mono text-[0.625rem]">
                        {item.body}
                      </span>
                    </div>
                  ),
                }}
                actions={
                  canEdit
                    ? [
                        {
                          key: 'edit',
                          icon: 'edit-2',
                          label: t('snippets.edit'),
                          onClick: () => select(item),
                          testId: `${snippetTestId}-edit`,
                        },
                        {
                          key: 'delete',
                          icon: 'trash-2',
                          label: t('snippets.delete'),
                          onClick: () => void remove(item.name),
                          destructive: true,
                          testId: `${snippetTestId}-delete`,
                        },
                      ]
                    : undefined
                }
              />
            )
          })}
        </ul>
      )}

      {!loading && items.some((item) => !item.trusted) && (
        <p className="text-[0.625rem] text-status-warning/80">{t('snippets.untrustedHint')}</p>
      )}
    </div>
  )
}
