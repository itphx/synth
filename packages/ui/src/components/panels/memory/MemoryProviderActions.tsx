import React, { useState } from 'react'
import { synthApi, type MemoryProviderDataClearResult } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { Section, codeOf, errorMessageOf, statusOf } from './shared'

/** Цель очистки данных провайдера: проект либо инстанс (ADMIN). */
type ClearTarget = 'project' | 'instance'

/**
 * ADR-160: действия провайдера — «Отключить» (`project.memory.provider = null`)
 * и «Очистить данные» (`DELETE /memory/providers/:name/data`).
 *
 * - проектная очистка — `?projectId=` (владелец проекта / ADMIN);
 * - инстансная — `?scope=instance` (только ADMIN);
 * - подтверждение — inline (двухшаговая кнопка), без `window.confirm`;
 * - для сессии без проекта проектных действий нет, инстансная очистка — ADMIN.
 */
export const MemoryProviderActions: React.FC<{
  providerName: string
  projectId?: string
  isAdmin: boolean
  onChanged: () => Promise<void> | void
}> = ({ providerName, projectId, isAdmin, onChanged }) => {
  const { t } = useI18n()
  const [busy, setBusy] = useState<'disconnect' | 'clear' | null>(null)
  const [confirm, setConfirm] = useState<ClearTarget | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<MemoryProviderDataClearResult | null>(null)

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
        setError(t('rightPanel.memory.control.forbidden'))
      } else {
        setError(
          t('rightPanel.memory.disabled.error', {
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
        target === 'instance' ? { scope: 'instance' } : { projectId: projectId as string },
      )
      setResult(cleared)
      setConfirm(null)
      await onChanged()
    } catch (err) {
      if (statusOf(err) === 403 || codeOf(err) === 'FORBIDDEN') {
        setError(t('rightPanel.memory.actions.forbidden'))
      } else {
        setError(
          t('rightPanel.memory.actions.clearError', {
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
    <Section title={t('rightPanel.memory.actions.title')}>
      <div className="flex flex-wrap items-center gap-2" data-testid="memory-provider-actions">
        {projectId && (
          <Button
            variant="outline"
            size="sm"
            data-testid="memory-disconnect-project"
            disabled={busy !== null || confirm !== null}
            onClick={() => void handleDisconnect()}
          >
            <Icon name="close" className="size-3.5" />
            {busy === 'disconnect'
              ? t('rightPanel.memory.actions.working')
              : t('rightPanel.memory.actions.disconnect')}
          </Button>
        )}
        {projectId && (
          <Button
            variant="danger"
            size="sm"
            data-testid="memory-clear-project"
            disabled={busy !== null || confirm !== null}
            onClick={() => askClear('project')}
          >
            <Icon name="delete-bin" className="size-3.5" />
            {t('rightPanel.memory.actions.clearProject')}
          </Button>
        )}
        {isAdmin && (
          <Button
            variant="danger"
            size="sm"
            data-testid="memory-clear-instance"
            disabled={busy !== null || confirm !== null}
            onClick={() => askClear('instance')}
          >
            <Icon name="delete-bin" className="size-3.5" />
            {t('rightPanel.memory.actions.clearInstance')}
          </Button>
        )}
      </div>

      {confirm && (
        <div
          data-testid="memory-clear-confirm-block"
          className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-2 min-w-0"
        >
          <p className="text-xs text-foreground break-words">
            {confirm === 'instance'
              ? t('rightPanel.memory.actions.clearConfirmInstance')
              : t('rightPanel.memory.actions.clearConfirmProject')}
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
                ? t('rightPanel.memory.actions.working')
                : t('rightPanel.memory.actions.confirm')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="memory-clear-cancel"
              disabled={busy !== null}
              onClick={() => setConfirm(null)}
            >
              {t('rightPanel.memory.actions.cancel')}
            </Button>
          </div>
        </div>
      )}

      {result && (
        <p
          data-testid="memory-clear-result"
          className="text-[0.6875rem] text-status-success break-words"
        >
          {t('rightPanel.memory.actions.cleared', {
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
    </Section>
  )
}
