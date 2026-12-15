import React, { useState } from 'react'
import {
  synthApi,
  type MemoryFact,
  type MemoryFactAudience,
  type MemoryFactPatch,
  type MemoryFactScope,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { PanelField, PanelInput, PanelSelect } from '@/components/ui/PanelControls'
import { PanelEditor } from '@/components/ui/PanelEditor'
import { codeOf, errorMessageOf, statusOf } from './shared'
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

  const handleSubmit = async (): Promise<void> => {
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
    <PanelEditor
      testId="memory-fact-edit-form"
      title={t('rightPanel.memory.factEdit.title')}
      entityId={fact.id}
      onSubmit={() => void handleSubmit()}
      onCancel={onClose}
      saving={saving}
      submitLabel={t('rightPanel.memory.factEdit.save')}
      cancelLabel={t('rightPanel.memory.factEdit.cancel')}
      saveTestId="memory-fact-edit-save"
      cancelTestId="memory-fact-edit-cancel"
      error={error}
      errorTestId="memory-fact-edit-error"
    >
      <div className="grid grid-cols-2 gap-2 min-w-0">
        <PanelField label={t('rightPanel.memory.factEdit.audience')}>
          <PanelSelect
            value={audience}
            onChange={(event) => setAudience(event.target.value as MemoryFactAudience)}
            aria-label={t('rightPanel.memory.factEdit.audience')}
            data-testid="memory-fact-edit-audience"
          >
            {AUDIENCES.map((value) => (
              <option key={value} value={value}>
                {t(`rightPanel.memory.audience.${value}`)}
              </option>
            ))}
          </PanelSelect>
        </PanelField>

        <PanelField label={t('rightPanel.memory.factEdit.scope')}>
          <PanelSelect
            value={scope}
            onChange={(event) => setScope(event.target.value as MemoryFactScope)}
            aria-label={t('rightPanel.memory.factEdit.scope')}
            data-testid="memory-fact-edit-scope"
          >
            {SCOPES.map((value) => (
              <option key={value} value={value}>
                {t(`rightPanel.memory.factScope.${value}`)}
              </option>
            ))}
          </PanelSelect>
        </PanelField>
      </div>

      {scope === 'projects' && (
        <PanelField label={t('rightPanel.memory.factEdit.projectIds')}>
          <PanelInput
            type="text"
            value={projectIds}
            placeholder={t('rightPanel.memory.factEdit.projectIdsPlaceholder')}
            onChange={(event) => setProjectIds(event.target.value)}
            aria-label={t('rightPanel.memory.factEdit.projectIds')}
            data-testid="memory-fact-edit-projectids"
          />
        </PanelField>
      )}

      <PanelField label={t('rightPanel.memory.factEdit.tags')}>
        <PanelInput
          type="text"
          value={tags}
          placeholder={t('rightPanel.memory.factEdit.tagsPlaceholder')}
          onChange={(event) => setTags(event.target.value)}
          aria-label={t('rightPanel.memory.factEdit.tags')}
          data-testid="memory-fact-edit-tags"
        />
      </PanelField>
    </PanelEditor>
  )
}
