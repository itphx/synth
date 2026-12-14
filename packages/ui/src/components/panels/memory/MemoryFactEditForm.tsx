import React, { useState } from 'react'
import {
  synthApi,
  type MemoryFact,
  type MemoryFactAudience,
  type MemoryFactPatch,
  type MemoryFactScope,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { Button } from '@/components/ui/button'
import { FIELD_CLASS, codeOf, errorMessageOf, statusOf } from './shared'
import { factAudienceOf, factScopeOf } from './fact-utils'

const AUDIENCES: MemoryFactAudience[] = ['shared', 'agent']
const SCOPES: MemoryFactScope[] = ['project', 'projects', 'instance']

/**
 * ADR-160: форма правки видимости факта (`PATCH /memory/facts/:id`) —
 * аудитория, область, список проектов (для `scope: 'projects'`) и теги.
 * Ошибки валидации (400) и прав (403) показываются inline.
 */
export const MemoryFactEditForm: React.FC<{
  fact: MemoryFact
  onClose: () => void
  onSaved: (updated: MemoryFact) => void
}> = ({ fact, onClose, onSaved }) => {
  const { t } = useI18n()
  const [audience, setAudience] = useState<MemoryFactAudience>(factAudienceOf(fact))
  const [scope, setScope] = useState<MemoryFactScope>(factScopeOf(fact))
  const [projectIds, setProjectIds] = useState<string>((fact.projectIds ?? []).join(', '))
  const [tags, setTags] = useState<string>((fact.tags ?? []).join(', '))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const parseList = (raw: string): string[] =>
    raw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)

  const handleSubmit = async (event?: React.FormEvent): Promise<void> => {
    event?.preventDefault()
    if (saving) return
    const projectIdList = parseList(projectIds)
    if (scope === 'projects' && projectIdList.length === 0) {
      setError(t('rightPanel.memory.factEdit.invalidProjectIds'))
      return
    }
    const body: MemoryFactPatch = {
      audience,
      scope,
      ...(scope === 'projects' ? { projectIds: projectIdList } : {}),
      tags: parseList(tags),
    }
    setSaving(true)
    setError(null)
    try {
      const updated = await synthApi.patchMemoryFact(fact.id, body)
      onSaved(updated)
    } catch (err) {
      if (statusOf(err) === 403 || codeOf(err) === 'FORBIDDEN') {
        setError(t('rightPanel.memory.factEdit.forbidden'))
      } else {
        setError(
          t('rightPanel.memory.factEdit.error', {
            error: errorMessageOf(err, t('common.error')),
          }),
        )
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      data-testid="memory-fact-edit-form"
      role="dialog"
      aria-label={t('rightPanel.memory.factEdit.title')}
      className="space-y-2 rounded-md border border-border bg-surface-inset p-2 min-w-0"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {t('rightPanel.memory.factEdit.title')}
        </span>
        <span className="min-w-0 truncate text-[0.6875rem] text-muted-foreground font-mono">
          {fact.id}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 min-w-0">
        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">
            {t('rightPanel.memory.factEdit.audience')}
          </span>
          <select
            value={audience}
            onChange={(event) => setAudience(event.target.value as MemoryFactAudience)}
            aria-label={t('rightPanel.memory.factEdit.audience')}
            className={FIELD_CLASS}
            data-testid="memory-fact-edit-audience"
          >
            {AUDIENCES.map((value) => (
              <option key={value} value={value}>
                {t(`rightPanel.memory.audience.${value}`)}
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">{t('rightPanel.memory.factEdit.scope')}</span>
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value as MemoryFactScope)}
            aria-label={t('rightPanel.memory.factEdit.scope')}
            className={FIELD_CLASS}
            data-testid="memory-fact-edit-scope"
          >
            {SCOPES.map((value) => (
              <option key={value} value={value}>
                {t(`rightPanel.memory.factScope.${value}`)}
              </option>
            ))}
          </select>
        </label>
      </div>

      {scope === 'projects' && (
        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">
            {t('rightPanel.memory.factEdit.projectIds')}
          </span>
          <input
            type="text"
            value={projectIds}
            placeholder={t('rightPanel.memory.factEdit.projectIdsPlaceholder')}
            onChange={(event) => setProjectIds(event.target.value)}
            aria-label={t('rightPanel.memory.factEdit.projectIds')}
            className={FIELD_CLASS}
            data-testid="memory-fact-edit-projectids"
          />
        </label>
      )}

      <label className="block space-y-1 text-xs">
        <span className="text-muted-foreground">{t('rightPanel.memory.factEdit.tags')}</span>
        <input
          type="text"
          value={tags}
          placeholder={t('rightPanel.memory.factEdit.tagsPlaceholder')}
          onChange={(event) => setTags(event.target.value)}
          aria-label={t('rightPanel.memory.factEdit.tags')}
          className={FIELD_CLASS}
          data-testid="memory-fact-edit-tags"
        />
      </label>

      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-fact-edit-error"
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
        >
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          type="submit"
          data-testid="memory-fact-edit-save"
          disabled={saving}
        >
          {saving
            ? t('rightPanel.memory.factEdit.saving')
            : t('rightPanel.memory.factEdit.save')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="memory-fact-edit-cancel"
          disabled={saving}
          onClick={onClose}
        >
          {t('rightPanel.memory.factEdit.cancel')}
        </Button>
      </div>
    </form>
  )
}
