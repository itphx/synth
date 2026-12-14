import React, { useEffect, useState } from 'react'
import { synthApi, type MemoryProviderInfo } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { useUIStore } from '@/stores/useUIStore'
import { FIELD_CLASS, Section, codeOf, errorMessageOf, statusOf } from './shared'

/**
 * ADR-160: состояние «провайдеры есть, но в проекте не подключены» (либо
 * выбранный провайдер не установлен — `missing`). Селектор провайдера +
 * «Подключить» (`updateProject({ memory: { provider } })`).
 *
 * Для сессии без проекта проектных действий нет: показываем пояснение о
 * провайдере по умолчанию и ссылку в настройки «Плагины».
 */
export const MemoryProviderDisabledSection: React.FC<{
  providers: MemoryProviderInfo[]
  /** Имя выбранного/дефолтного провайдера, которого нет на инстансе. */
  missing?: string | null
  projectId?: string
  hasProject: boolean
  initialProvider?: string | null
  onConnected: () => Promise<void> | void
}> = ({ providers, missing, projectId, hasProject, initialProvider, onConnected }) => {
  const { t } = useI18n()
  const setSettingsPage = useUIStore((s) => s.setSettingsPage)
  const setSettingsDialogOpen = useUIStore((s) => s.setSettingsDialogOpen)

  const fallbackSelected = (): string => {
    if (initialProvider && providers.some((p) => p.name === initialProvider)) {
      return initialProvider
    }
    return providers[0]?.name ?? ''
  }

  const [selected, setSelected] = useState<string>(fallbackSelected)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Список провайдеров/проект изменились — сбрасываем выбор на валидный.
  useEffect(() => {
    setSelected(fallbackSelected())
  }, [initialProvider, providers.length, projectId])

  const openPluginsSettings = (): void => {
    setSettingsPage('plugins')
    setSettingsDialogOpen(true)
  }

  const handleConnect = async (): Promise<void> => {
    if (!projectId || !selected || saving) return
    setSaving(true)
    setError(null)
    try {
      await synthApi.updateProject(projectId, { memory: { provider: selected } })
      await onConnected()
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
      setSaving(false)
    }
  }

  if (!hasProject) {
    return (
      <Section title={t('rightPanel.memory.status')}>
        <div className="space-y-2" data-testid="memory-project-disabled">
          {missing && (
            <div
              role="alert"
              data-testid="memory-provider-missing"
              className="rounded-lg bg-status-warning/10 p-2 text-xs text-status-warning break-words"
            >
              {t('rightPanel.memory.disabled.missing', { provider: missing })}
            </div>
          )}
          <p
            data-testid="memory-no-project-disabled"
            className="text-xs text-muted-foreground break-words"
          >
            {t('rightPanel.memory.disabled.noDefault')}
          </p>
          <Button
            variant="outline"
            size="sm"
            data-testid="memory-open-plugins-settings"
            onClick={openPluginsSettings}
          >
            <Icon name="plug" className="size-3.5" />
            {t('rightPanel.memory.disabled.openSettings')}
          </Button>
        </div>
      </Section>
    )
  }

  return (
    <Section title={t('rightPanel.memory.control')}>
      <div className="space-y-2" data-testid="memory-project-disabled">
        <div className="text-xs text-foreground break-words">
          {t('rightPanel.memory.disabled.title')}
        </div>
        <p className="text-[0.6875rem] text-muted-foreground break-words">
          {t('rightPanel.memory.disabled.hint')}
        </p>

        {missing && (
          <div
            role="alert"
            data-testid="memory-provider-missing"
            className="rounded-lg bg-status-warning/10 p-2 text-xs text-status-warning break-words"
          >
            {t('rightPanel.memory.disabled.missing', { provider: missing })}
          </div>
        )}

        <label className="block space-y-1 text-xs">
          <span className="text-muted-foreground">
            {t('rightPanel.memory.disabled.provider')}
          </span>
          <select
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
            aria-label={t('rightPanel.memory.disabled.provider')}
            className={FIELD_CLASS}
            data-testid="memory-provider-select"
          >
            {providers.map((provider) => (
              <option key={provider.name} value={provider.name}>
                {provider.title ? `${provider.title} (${provider.name})` : provider.name}
              </option>
            ))}
          </select>
        </label>

        {error && (
          <div
            role="alert"
            aria-live="polite"
            data-testid="memory-project-memory-error"
            className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
          >
            {error}
          </div>
        )}

        <Button
          variant="primary"
          size="sm"
          data-testid="memory-connect-provider"
          disabled={!selected || saving}
          onClick={() => void handleConnect()}
        >
          <Icon name="plug" className="size-3.5" />
          {saving
            ? t('rightPanel.memory.disabled.connecting')
            : t('rightPanel.memory.disabled.connect')}
        </Button>
      </div>
    </Section>
  )
}
