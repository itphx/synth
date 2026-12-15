import React, { useState } from 'react'
import {
  synthApi,
  type MemoryIndexScope,
  type SessionMemoryIndexItem,
  type SessionMemoryIndexState,
  type SessionMemoryIndexes,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/Toggle'
import { PanelCard, type PanelCardField, type PanelCardTone } from '@/components/ui/PanelCard'
import { PanelSectionEmpty, PanelSectionHeader } from '../PanelSection'
import { FIELD_CLASS, Row, codeOf, errorMessageOf, statusOf } from './shared'

/** Тон бейджа состояния индекса. */
const INDEX_STATE_TONE: Record<SessionMemoryIndexState, PanelCardTone> = {
  building: 'primary',
  ready: 'success',
  stale: 'warning',
  failed: 'error',
}

/** Области видимости индекса, доступные в форме создания. */
const INDEX_SCOPES: MemoryIndexScope[] = ['project', 'instance']

/** Виды источника корпуса, доступные в форме создания. */
const INDEX_SOURCE_KINDS: Array<'files' | 'facts'> = ['files', 'facts']

/** Осмысленное имя индекса по умолчанию для области/источника. */
function defaultIndexName(scope: MemoryIndexScope, projectId: string | undefined): string {
  if (scope === 'instance') return 'instance-facts'
  return projectId ? 'project-memory' : 'project-facts'
}

/**
 * ADR-107 / ADR-160: секция «Индексы» — счётчики скоупа, карточки индексов
 * (`PanelCard`) и создание/пересборка/переключатель `enabled` (ADMIN);
 * общие индексы инстанса не отключаются.
 */
export const MemoryIndexesSection: React.FC<{
  indexes: SessionMemoryIndexes
  factsActive: number
  projectId?: string
  isAdmin: boolean
  onReload: () => Promise<void> | void
}> = ({ indexes, factsActive, projectId, isAdmin, onReload }) => {
  const { t, locale } = useI18n()
  const fmt = (value: number): string => value.toLocaleString(locale)

  const [busy, setBusy] = useState<string | null>(null)
  const [indexError, setIndexError] = useState<string | null>(null)

  // Инлайн-форма создания индекса.
  const [formOpen, setFormOpen] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [sourceKind, setSourceKind] = useState<'files' | 'facts'>('files')
  const [scope, setScope] = useState<MemoryIndexScope>('project')
  const [formError, setFormError] = useState<string | null>(null)

  const indexItems = indexes.items ?? []
  const projectRequired = scope === 'project' || sourceKind === 'files'
  const canCreate = !!projectId || (scope === 'instance' && sourceKind === 'facts')

  /** Текст ошибки мутации: 403 и 409 `MEMORY_INDEX_NOT_TOGGLEABLE` — понятнее общего. */
  const mutationMessage = (err: unknown): string => {
    if (codeOf(err) === 'MEMORY_INDEX_NOT_TOGGLEABLE') {
      return t('rightPanel.memory.control.notToggleable')
    }
    if (statusOf(err) === 403) return t('rightPanel.memory.control.forbidden')
    return t('rightPanel.memory.control.mutationError', {
      error: errorMessageOf(err, t('common.error')),
    })
  }

  const openCreateForm = (): void => {
    const nextScope: MemoryIndexScope = projectId ? 'project' : 'instance'
    const nextSource: 'files' | 'facts' = projectId ? 'files' : 'facts'
    setScope(nextScope)
    setSourceKind(nextSource)
    setNameInput(defaultIndexName(nextScope, projectId))
    setFormError(null)
    setFormOpen(true)
  }

  const closeCreateForm = (): void => {
    setFormOpen(false)
    setFormError(null)
  }

  /** Создание индекса: project+files → с проектом, instance+facts → без проекта. */
  const handleCreateIndex = async (): Promise<void> => {
    if (busy) return
    if (!canCreate) {
      setFormError(t('rightPanel.memory.control.projectRequired'))
      return
    }
    const name = nameInput.trim() || defaultIndexName(scope, projectId)
    setBusy('create')
    setFormError(null)
    setIndexError(null)
    try {
      await synthApi.createMemoryIndex({
        name,
        source: { kind: sourceKind },
        ...(scope === 'instance' ? { scope } : {}),
        ...(projectRequired && projectId ? { projectId } : {}),
      })
      await onReload()
      closeCreateForm()
    } catch (err) {
      setFormError(mutationMessage(err))
    } finally {
      setBusy(null)
    }
  }

  /** Переключатель проектного индекса («включён» в recall). */
  const handleToggleIndex = async (index: SessionMemoryIndexItem): Promise<void> => {
    if (busy || index.scope === 'instance') return
    setBusy(index.id)
    setIndexError(null)
    try {
      await synthApi.setMemoryIndexEnabled(index.id, !index.enabled)
      await onReload()
    } catch (err) {
      setIndexError(mutationMessage(err))
    } finally {
      setBusy(null)
    }
  }

  /** Пересборка индекса (сборка идёт в фоне, затем reload). */
  const handleRebuildIndex = async (index: SessionMemoryIndexItem): Promise<void> => {
    if (busy) return
    setBusy(index.id)
    setIndexError(null)
    try {
      await synthApi.rebuildMemoryIndex(index.id)
      await onReload()
    } catch (err) {
      setIndexError(mutationMessage(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="space-y-2" data-testid="memory-indexes-section">
      <PanelSectionHeader
        title={t('rightPanel.memory.indexes')}
        count={fmt(indexes.total)}
        testId="memory-indexes-section"
      />

      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <Row label={t('rightPanel.memory.scope.factsActive')} value={fmt(factsActive)} />
        <Row label={t('rightPanel.memory.scope.indexesTotal')} value={fmt(indexes.total)} />
        <Row label={t('rightPanel.memory.scope.indexesProject')} value={fmt(indexes.project)} />
        <Row label={t('rightPanel.memory.scope.indexesInstance')} value={fmt(indexes.instance)} />
        <Row label={t('rightPanel.memory.scope.indexesReady')} value={fmt(indexes.ready)} />
        <Row label={t('rightPanel.memory.scope.indexesBuilding')} value={fmt(indexes.building)} />
        <Row label={t('rightPanel.memory.scope.indexesFailed')} value={fmt(indexes.failed)} />
      </div>

      {indexItems.length === 0 ? (
        <PanelSectionEmpty
          icon="database-2"
          title={t('rightPanel.memory.indexes.empty')}
          hint={t('rightPanel.memory.indexes.emptyHint')}
          testId="memory-index-empty"
        />
      ) : (
        <ul className="space-y-2" data-testid="memory-index-list">
          {indexItems.map((index) => {
            const isInstance = index.scope === 'instance'
            const fields: PanelCardField[] = [
              { label: t('rightPanel.memory.indexes.field.id'), value: index.id, mono: true },
              {
                label: t('rightPanel.memory.indexes.field.scope'),
                value: t(
                  isInstance
                    ? 'rightPanel.memory.indexes.scope.instance'
                    : 'rightPanel.memory.indexes.scope.project',
                ),
              },
              {
                label: t('rightPanel.memory.indexes.field.state'),
                value: t(`rightPanel.memory.indexes.state.${index.state}`),
              },
              {
                label: t('rightPanel.memory.indexes.field.recall'),
                value: index.enabled
                  ? t('rightPanel.memory.indexes.enabled')
                  : t('rightPanel.memory.indexes.disabledHint'),
                testId: `memory-index-status-${index.id}`,
              },
            ]
            if (index.projectId) {
              fields.push({
                label: t('rightPanel.memory.indexes.field.project'),
                value: index.projectId,
                mono: true,
              })
            }

            const testId = `memory-index-${index.id}`
            const aside = isInstance ? (
              <span
                data-testid={`memory-index-locked-${index.id}`}
                className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground"
              >
                <Icon name="shield" className="size-3" />
                {t('rightPanel.memory.indexes.instanceLocked')}
              </span>
            ) : isAdmin ? (
              <Toggle
                enabled={index.enabled}
                onToggle={() => void handleToggleIndex(index)}
                ariaLabel={t('rightPanel.memory.indexes.toggle', { name: index.name })}
                pending={busy === index.id}
                disabled={busy !== null}
              />
            ) : undefined

            return (
              <PanelCard
                key={index.id}
                testId={testId}
                dataAttributes={{ 'data-scope': index.scope, 'data-enabled': String(index.enabled) }}
                icon="database-2"
                title={index.name}
                status={{
                  label: t(`rightPanel.memory.indexes.state.${index.state}`),
                  tone: INDEX_STATE_TONE[index.state] ?? 'muted',
                  testId: `memory-index-state-${index.id}`,
                }}
                badges={[
                  {
                    label: t(
                      isInstance
                        ? 'rightPanel.memory.indexes.scope.instance'
                        : 'rightPanel.memory.indexes.scope.project',
                    ),
                    tone: isInstance ? 'primary' : 'muted',
                    testId: `memory-index-scope-${index.id}`,
                  },
                ]}
                aside={aside}
                details={{ fields, testId: `memory-index-details-${index.id}` }}
                actions={
                  isAdmin
                    ? [
                        {
                          key: 'rebuild',
                          icon: 'refresh',
                          label: t('rightPanel.memory.indexes.rebuild'),
                          onClick: () => void handleRebuildIndex(index),
                          disabled: busy !== null,
                          testId: `memory-index-rebuild-${index.id}`,
                        },
                      ]
                    : undefined
                }
              />
            )
          })}
        </ul>
      )}

      {isAdmin && (
        <div className="space-y-2 border-t border-border/60 pt-2">
          {!formOpen && (
            <div className="space-y-1">
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={openCreateForm}
                data-testid="memory-create-index"
              >
                <Icon name="add" className="size-3.5" />
                {t('rightPanel.memory.control.createIndex')}
              </Button>
              {!projectId && (
                <p className="text-[0.6875rem] text-muted-foreground break-words">
                  {t('rightPanel.memory.control.noProjectHint')}
                </p>
              )}
            </div>
          )}

          {formOpen && (
            <div
              className="space-y-2 rounded-md border border-border/60 bg-surface-inset p-2 min-w-0"
              data-testid="memory-create-index-form"
            >
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">
                  {t('rightPanel.memory.control.name')}
                </span>
                <input
                  type="text"
                  value={nameInput}
                  placeholder={t('rightPanel.memory.control.namePlaceholder')}
                  onChange={(event) => setNameInput(event.target.value)}
                  aria-label={t('rightPanel.memory.control.name')}
                  className={FIELD_CLASS}
                  data-testid="memory-create-name"
                />
              </label>

              <div className="grid grid-cols-2 gap-2 min-w-0">
                <label className="block space-y-1 text-xs">
                  <span className="text-muted-foreground">
                    {t('rightPanel.memory.control.source')}
                  </span>
                  <select
                    value={sourceKind}
                    onChange={(event) => setSourceKind(event.target.value as 'files' | 'facts')}
                    aria-label={t('rightPanel.memory.control.source')}
                    className={FIELD_CLASS}
                    data-testid="memory-create-source"
                  >
                    {INDEX_SOURCE_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(`rightPanel.memory.control.source.${kind}`)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1 text-xs">
                  <span className="text-muted-foreground">
                    {t('rightPanel.memory.control.scope')}
                  </span>
                  <select
                    value={scope}
                    onChange={(event) => setScope(event.target.value as MemoryIndexScope)}
                    aria-label={t('rightPanel.memory.control.scope')}
                    className={FIELD_CLASS}
                    data-testid="memory-create-scope"
                  >
                    {INDEX_SCOPES.map((value) => (
                      <option
                        key={value}
                        value={value}
                        disabled={value === 'project' && !projectId}
                      >
                        {t(`rightPanel.memory.control.scope.${value}`)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {/* Предупреждение (не блокирует): общий индекс по файлам
                  раскрывает workspace проекта всем пользователям инстанса. */}
              {scope === 'instance' && sourceKind === 'files' && (
                <p
                  data-testid="memory-create-instance-warning"
                  className="text-[0.6875rem] text-status-warning break-words"
                >
                  {t('rightPanel.memory.control.instanceFilesWarning')}
                </p>
              )}

              {!canCreate && (
                <p
                  data-testid="memory-create-project-hint"
                  className="text-[0.6875rem] text-muted-foreground break-words"
                >
                  {t('rightPanel.memory.control.projectRequired')}
                </p>
              )}

              {formError && (
                <div
                  role="alert"
                  aria-live="polite"
                  data-testid="memory-create-error"
                  className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
                >
                  {formError}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleCreateIndex()}
                  disabled={busy !== null || !canCreate}
                  data-testid="memory-create-submit"
                >
                  <Icon name="check" className="size-3.5" />
                  {t('rightPanel.memory.control.createSubmit')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={closeCreateForm}
                  disabled={busy !== null}
                  data-testid="memory-create-cancel"
                >
                  {t('rightPanel.memory.control.createCancel')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {indexError && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-index-error"
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
        >
          {indexError}
        </div>
      )}
    </section>
  )
}
