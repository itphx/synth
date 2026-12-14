import { useMemo, useState } from 'react'

import { synthApi, type MemoryProviderDataClearResult } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { Button } from '../ui/button'
import { Icon } from '../icon/Icon'
import { SelectContent, SelectItem } from '../ui/select'
import { InfoField, SelectField, SettingsSection } from '../ui/settings'

/** Цель очистки данных провайдера: проект либо инстанс (ADMIN). */
type ClearTarget = 'project' | 'instance'

/** Значение «проект не выбран» в селекте (пустая строка недопустима). */
const PROJECT_NONE = '__none__'

/** Статус HTTP-ошибки (403 — нет прав). */
const statusOf = (err: unknown): number | undefined =>
  typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined

/** Машиночитаемый код ошибки сервера (ADR-075). */
const codeOf = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown })?.code
  return typeof code === 'string' ? code : undefined
}

/** Текст ошибки для inline-вывода. */
const errorMessageOf = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback

/**
 * ADR-160: действия провайдера памяти — только в админ-настройках «Память».
 *
 * - «Отключить» — `project.memory.provider = null` для выбранного проекта;
 * - «Очистить данные» — `DELETE /memory/providers/:name/data?projectId=`
 *   (владелец проекта / `ADMIN`);
 * - «Очистить данные инстанса» — `?scope=instance` (только `ADMIN`);
 * - подтверждение — inline (двухшаговая кнопка), без `window.confirm`;
 * - права проверяет сервер: `403` → «недостаточно прав», прочее — текст ошибки;
 * - проектные действия доступны только при выбранном проекте.
 */
export function MemoryProviderActions({
  providerName,
  projects,
  onChanged,
}: {
  providerName: string
  projects: ReadonlyArray<{ id: string; name: string }>
  onChanged: () => Promise<void> | void
}) {
  const { t } = useI18n()
  const [projectId, setProjectId] = useState('')
  const [busy, setBusy] = useState<'disconnect' | 'clear' | null>(null)
  const [confirm, setConfirm] = useState<ClearTarget | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<MemoryProviderDataClearResult | null>(null)

  /** Проекты для селекта проектных действий. */
  const projectItems = useMemo(
    () => projects.map((project) => ({ value: project.id, label: project.name })),
    [projects],
  )

  const handleDisconnect = async (): Promise<void> => {
    if (!projectId || busy) return
    setBusy('disconnect')
    setError(null)
    setResult(null)
    try {
      await synthApi.updateProject(projectId, { memory: { provider: null } })
      setConfirm(null)
      await onChanged()
    } catch (err) {
      if (statusOf(err) === 403 || codeOf(err) === 'FORBIDDEN') {
        setError(t('settings.memory.actions.disconnectForbidden'))
      } else {
        setError(
          t('settings.memory.actions.disconnectError', {
            error: errorMessageOf(err, t('common.error')),
          }),
        )
      }
    } finally {
      setBusy(null)
    }
  }

  const handleClear = async (target: ClearTarget): Promise<void> => {
    if (busy) return
    if (target === 'project' && !projectId) return
    setBusy('clear')
    setError(null)
    setResult(null)
    try {
      const cleared = await synthApi.clearProviderData(
        providerName,
        target === 'instance' ? { scope: 'instance' } : { projectId },
      )
      setResult(cleared)
      setConfirm(null)
      await onChanged()
    } catch (err) {
      if (statusOf(err) === 403 || codeOf(err) === 'FORBIDDEN') {
        setError(t('settings.memory.actions.forbidden'))
      } else {
        setError(
          t('settings.memory.actions.clearError', {
            error: errorMessageOf(err, t('common.error')),
          }),
        )
      }
    } finally {
      setBusy(null)
    }
  }

  const askClear = (target: ClearTarget): void => {
    setError(null)
    setResult(null)
    setConfirm(target)
  }

  return (
    <SettingsSection
      id="memory-actions"
      title={t('settings.memory.actions.title')}
      description={t('settings.memory.actions.description')}
      tooltip={t('settings.help.memory.section.memory-actions')}
    >
      <InfoField
        label={t('settings.memory.actions.provider')}
        value={providerName}
        mono
      />

      <SelectField
        label={t('settings.memory.actions.project')}
        description={t('settings.memory.actions.projectHint')}
        value={projectId || PROJECT_NONE}
        onValueChange={(value) => setProjectId(value === PROJECT_NONE ? '' : value)}
        ariaLabel={t('settings.memory.actions.project')}
        triggerTestId="memory-actions-project"
        items={[
          { value: PROJECT_NONE, label: t('settings.memory.actions.projectNone') },
          ...projectItems,
        ]}
      >
        <SelectContent>
          <SelectItem value={PROJECT_NONE}>{t('settings.memory.actions.projectNone')}</SelectItem>
          {projectItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </SelectField>

      <div className="flex flex-wrap items-center gap-2" data-testid="memory-provider-actions">
        <Button
          variant="outline"
          size="sm"
          data-testid="memory-disconnect-project"
          disabled={!projectId || busy !== null || confirm !== null}
          onClick={() => void handleDisconnect()}
        >
          <Icon name="close" className="size-3.5" />
          {busy === 'disconnect'
            ? t('settings.memory.actions.working')
            : t('settings.memory.actions.disconnect')}
        </Button>
        <Button
          variant="danger"
          size="sm"
          data-testid="memory-clear-project"
          disabled={!projectId || busy !== null || confirm !== null}
          onClick={() => askClear('project')}
        >
          <Icon name="delete-bin" className="size-3.5" />
          {t('settings.memory.actions.clearProject')}
        </Button>
        <Button
          variant="danger"
          size="sm"
          data-testid="memory-clear-instance"
          disabled={busy !== null || confirm !== null}
          onClick={() => askClear('instance')}
        >
          <Icon name="delete-bin" className="size-3.5" />
          {t('settings.memory.actions.clearInstance')}
        </Button>
      </div>

      {confirm && (
        <div
          data-testid="memory-clear-confirm-block"
          className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2 min-w-0"
        >
          <p className="text-xs text-foreground break-words">
            {confirm === 'instance'
              ? t('settings.memory.actions.clearConfirmInstance')
              : t('settings.memory.actions.clearConfirmProject')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="danger"
              size="sm"
              data-testid="memory-clear-confirm"
              disabled={busy !== null}
              onClick={() => void handleClear(confirm)}
            >
              {busy === 'clear'
                ? t('settings.memory.actions.working')
                : t('settings.memory.actions.confirm')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="memory-clear-cancel"
              disabled={busy !== null}
              onClick={() => setConfirm(null)}
            >
              {t('settings.memory.actions.cancel')}
            </Button>
          </div>
        </div>
      )}

      {result && (
        <p
          data-testid="memory-clear-result"
          className="text-[0.6875rem] text-status-success break-words"
        >
          {t('settings.memory.actions.cleared', {
            facts: String(result.deletedFacts),
            indexes: String(result.deletedIndexes),
          })}
        </p>
      )}

      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-clear-error"
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
        >
          {error}
        </div>
      )}
    </SettingsSection>
  )
}
