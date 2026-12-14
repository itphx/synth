import React, { useState } from 'react'
import {
  synthApi,
  type MemoryIndexScope,
  type SessionMemoryIndexItem,
  type SessionMemoryIndexState,
  type SessionMemoryIndexes,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/Toggle'
import { BADGE, FIELD_CLASS, Row, Section, codeOf, errorMessageOf, statusOf } from './shared'

/** Цвет бейджа состояния индекса. */
const INDEX_STATE_CLASS: Record<SessionMemoryIndexState, string> = {
  building: 'bg-primary/15 text-primary',
  ready: 'bg-status-success/15 text-status-success',
  stale: 'bg-status-warning/15 text-status-warning',
  failed: 'bg-destructive/15 text-destructive',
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
 * ADR-107 / ADR-160: секция «Скоуп» — агрегаты и список индексов памяти,
 * создание/пересборка/переключатель `enabled` (ADMIN), общие индексы инстанса
 * не отключаются.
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
    <Section title={t('rightPanel.memory.scope')}>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <Row label={t('rightPanel.memory.scope.factsActive')} value={fmt(factsActive)} />
        <Row label={t('rightPanel.memory.scope.indexesTotal')} value={fmt(indexes.total)} />
        <Row label={t('rightPanel.memory.scope.indexesProject')} value={fmt(indexes.project)} />
        <Row label={t('rightPanel.memory.scope.indexesInstance')} value={fmt(indexes.instance)} />
        <Row label={t('rightPanel.memory.scope.indexesReady')} value={fmt(indexes.ready)} />
        <Row label={t('rightPanel.memory.scope.indexesBuilding')} value={fmt(indexes.building)} />
        <Row label={t('rightPanel.memory.scope.indexesFailed')} value={fmt(indexes.failed)} />
      </div>

      <div className="space-y-2 border-t border-border/60 pt-2">
        <div className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
          {t('rightPanel.memory.indexes')}
        </div>

        {indexItems.length === 0 ? (
          <p data-testid="memory-index-empty" className="text-xs text-muted-foreground italic">
            {t('rightPanel.memory.indexes.empty')}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="memory-index-list">
            {indexItems.map((index) => {
              const isInstance = index.scope === 'instance'
              const active = isInstance || index.enabled
              return (
                <li
                  key={index.id}
                  data-testid={`memory-index-${index.id}`}
                  data-scope={index.scope}
                  data-enabled={String(index.enabled)}
                  className={cn(
                    'space-y-1 rounded-md border border-border/60 p-2 min-w-0',
                    !active && 'opacity-60',
                  )}
                >
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span
                      className="min-w-0 flex-1 truncate text-xs text-foreground"
                      title={index.name}
                    >
                      {index.name}
                    </span>
                    <span
                      data-testid={`memory-index-scope-${index.id}`}
                      className={cn(
                        BADGE,
                        isInstance
                          ? 'bg-primary/15 text-primary'
                          : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {t(
                        isInstance
                          ? 'rightPanel.memory.indexes.scope.instance'
                          : 'rightPanel.memory.indexes.scope.project',
                      )}
                    </span>
                    <span
                      data-testid={`memory-index-state-${index.id}`}
                      className={cn(
                        BADGE,
                        INDEX_STATE_CLASS[index.state] ?? 'bg-muted text-muted-foreground',
                      )}
                    >
                      {t(`rightPanel.memory.indexes.state.${index.state}`)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    {isInstance ? (
                      <span
                        data-testid={`memory-index-locked-${index.id}`}
                        className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground"
                      >
                        <Icon name="shield" className="size-3" />
                        {t('rightPanel.memory.indexes.instanceLocked')}
                      </span>
                    ) : isAdmin ? (
                      <>
                        <Toggle
                          enabled={index.enabled}
                          onToggle={() => void handleToggleIndex(index)}
                          ariaLabel={t('rightPanel.memory.indexes.toggle', { name: index.name })}
                          pending={busy === index.id}
                          disabled={busy !== null}
                        />
                        <span className="text-[0.6875rem] text-muted-foreground">
                          {index.enabled
                            ? t('rightPanel.memory.indexes.enabled')
                            : t('rightPanel.memory.indexes.disabledHint')}
                        </span>
                      </>
                    ) : (
                      <span
                        data-testid={`memory-index-status-${index.id}`}
                        className="text-[0.6875rem] text-muted-foreground"
                      >
                        {index.enabled
                          ? t('rightPanel.memory.indexes.enabled')
                          : t('rightPanel.memory.indexes.disabledHint')}
                      </span>
                    )}

                    {isAdmin && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="ml-auto"
                        onClick={() => void handleRebuildIndex(index)}
                        disabled={busy !== null}
                        data-testid={`memory-index-rebuild-${index.id}`}
                      >
                        <Icon
                          name="refresh"
                          className={cn('size-3', busy === index.id && 'animate-spin')}
                        />
                        {t('rightPanel.memory.indexes.rebuild')}
                      </Button>
                    )}
                  </div>
                </li>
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
      </div>
    </Section>
  )
}
