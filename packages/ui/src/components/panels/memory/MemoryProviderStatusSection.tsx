import React, { useEffect, useState } from 'react'
import { synthApi, type MemoryProviderInfo, type SessionMemoryResponse } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { PANEL_BADGE, PANEL_TONE_CLASS, type PanelCardTone } from '@/components/ui/PanelCard'
import { PanelField, PanelSelect } from '@/components/ui/PanelControls'
import { useUIStore } from '@/stores/useUIStore'
import { PanelBlock } from '../PanelSection'
import { Row, codeOf, errorMessageOf, statusOf } from './shared'

/** Тон бейджа готовности памяти. */
const READINESS_TONE: Record<string, PanelCardTone> = {
  ready: 'success',
  degraded: 'warning',
  unavailable: 'error',
}

/**
 * ADR-160: секция «Статус» вкладки «Память» — готовность, активность, проект
 * и метаданные активного провайдера (из реестра `GET /memory/providers`) плюс
 * управление провайдером памяти проекта: селектор + «Включить»/«Выключить»/
 * «Сменить провайдера» (`updateProject({ memory: { provider } })`).
 *
 * Смена/выключение провайдера **не удаляет данные**: факты и индексы остаются.
 * Удаление данных — только в администрировании («Настройки → Память»).
 *
 * Для сессии без проекта (`!hasProject`) и удалённой (`isRemote`) управление
 * скрыто: проектных действий нет, остаются строки статуса и уведомления.
 */
export const MemoryProviderStatusSection: React.FC<{
  data: SessionMemoryResponse
  providerMeta?: MemoryProviderInfo
  /** Активные провайдеры памяти инстанса (`GET /memory/providers`). */
  providers: MemoryProviderInfo[]
  hasProject: boolean
  isRemote?: boolean
  /** Перечитать срез сессии и секции вкладки после мутации. */
  onChanged: () => Promise<void> | void
  /** Имена из `project.memory.provider`, которых нет среди активных. */
  providersMissing?: string[]
}> = ({
  data,
  providerMeta,
  providers,
  hasProject,
  isRemote = false,
  onChanged,
  providersMissing = [],
}) => {
  const { t } = useI18n()
  const setSettingsPage = useUIStore((s) => s.setSettingsPage)
  const setSettingsDialogOpen = useUIStore((s) => s.setSettingsDialogOpen)

  const readiness = data.readiness ?? 'unavailable'
  const providerActive = data.provider?.active === true
  const providerName = data.provider?.name ?? null
  const projectId = data.scope?.projectId
  const projectProvider = data.projectMemory?.provider ?? null

  // Селект: явный провайдер проекта; если память проекта не активна — первого
  // активного провайдера (чтобы «Включить» было доступно сразу); иначе пусто
  // («по умолчанию инстанса»).
  const defaultSelected =
    projectProvider ?? (providerActive ? '' : (providers[0]?.name ?? ''))
  const [selected, setSelected] = useState<string>(defaultSelected)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setSelected(defaultSelected)
  }, [defaultSelected])

  const canManage = hasProject && !isRemote && !!projectId

  // Провайдер проекта, которого нет среди активных: опция селекта с пометкой
  // и предупреждение со ссылкой в настройки «Плагины».
  const unlistedProjectProvider =
    projectProvider && !providers.some((provider) => provider.name === projectProvider)
      ? projectProvider
      : null
  const missingProvider =
    unlistedProjectProvider ??
    (data.provider?.missing ? (providerName ?? providersMissing[0] ?? null) : null)

  const openPluginsSettings = (): void => {
    setSettingsPage('plugins')
    setSettingsDialogOpen(true)
  }

  const applyProvider = async (next: string | null): Promise<void> => {
    if (!projectId || saving) return
    setSaving(true)
    setError(null)
    try {
      await synthApi.updateProject(projectId, { memory: { provider: next } })
      await onChanged()
    } catch (err) {
      setError(
        statusOf(err) === 403 || codeOf(err) === 'FORBIDDEN'
          ? t('rightPanel.memory.control.forbidden')
          : t('rightPanel.memory.control.providerError', {
              error: errorMessageOf(err, t('common.error')),
            }),
      )
    } finally {
      setSaving(false)
    }
  }

  /** Включить память проекта с выбранным провайдером. */
  const handleEnable = async (): Promise<void> => {
    if (!selected || saving) return
    const ok = await confirm({
      title: t('rightPanel.memory.control.confirmEnable.title'),
      message: t('rightPanel.memory.control.confirmEnable.message', { provider: selected }),
      confirmLabel: t('rightPanel.memory.control.enable'),
      icon: 'brain',
    })
    if (!ok) return
    await applyProvider(selected)
  }

  /** Выключить память проекта (сброс выбора — действует дефолт инстанса). */
  const handleDisable = async (): Promise<void> => {
    if (!projectProvider || saving) return
    const ok = await confirm({
      title: t('rightPanel.memory.control.confirmDisable.title'),
      message: t('rightPanel.memory.control.confirmDisable.message'),
      confirmLabel: t('rightPanel.memory.control.disable'),
      variant: 'warning',
      icon: 'brain',
    })
    if (!ok) return
    await applyProvider(null)
  }

  /** Сменить провайдера памяти проекта. */
  const handleChange = async (): Promise<void> => {
    if (!projectProvider || !selected || selected === projectProvider || saving) return
    const ok = await confirm({
      title: t('rightPanel.memory.control.confirmChange.title'),
      message: t('rightPanel.memory.control.confirmChange.message', { provider: selected }),
      confirmLabel: t('rightPanel.memory.control.changeProvider'),
      icon: 'brain',
    })
    if (!ok) return
    await applyProvider(selected)
  }

  return (
    <PanelBlock title={t('rightPanel.memory.status')}>
      <div className="flex flex-wrap items-center gap-1.5" data-testid="memory-badges">
        <span
          data-testid="memory-readiness-badge"
          className={cn(PANEL_BADGE, PANEL_TONE_CLASS[READINESS_TONE[readiness] ?? 'muted'])}
        >
          {t(`rightPanel.memory.readiness.${readiness}`)}
        </span>
        <span
          data-testid="memory-provider-badge"
          className={cn(
            PANEL_BADGE,
            providerActive ? PANEL_TONE_CLASS.success : PANEL_TONE_CLASS.muted,
          )}
        >
          {providerActive
            ? t('rightPanel.memory.provider.active')
            : t('rightPanel.memory.provider.inactive')}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-x-3 gap-y-1 text-xs">
        <Row
          label={t('rightPanel.memory.project')}
          value={projectId ?? t('rightPanel.memory.noProject')}
          mono
        />
        {providerName && (
          <Row
            label={t('rightPanel.memory.disabled.provider')}
            value={providerName}
            mono
          />
        )}
      </div>
      {(providerMeta?.title || providerMeta?.description) && (
        <p className="text-[0.6875rem] text-muted-foreground break-words">
          {providerMeta.title && <span className="text-foreground">{providerMeta.title}. </span>}
          {providerMeta.description}
        </p>
      )}

      {missingProvider && (
        <div
          role="alert"
          data-testid="memory-provider-missing"
          className="space-y-2 rounded-lg bg-status-warning/10 p-2 text-xs text-status-warning break-words"
        >
          <div>{t('rightPanel.memory.disabled.missing', { provider: missingProvider })}</div>
          <Button
            variant="outline"
            size="sm"
            data-testid="memory-provider-missing-open-settings"
            onClick={openPluginsSettings}
          >
            <Icon name="plug" className="size-3.5" />
            {t('rightPanel.memory.disabled.openSettings')}
          </Button>
        </div>
      )}

      {canManage && (
        <div className="space-y-2" data-testid="memory-provider-control">
          {!providerActive && (
            <div className="space-y-1" data-testid="memory-project-disabled">
              <div className="text-xs text-foreground break-words">
                {t('rightPanel.memory.disabled.title')}
              </div>
              <p className="text-[0.6875rem] text-muted-foreground break-words">
                {t('rightPanel.memory.disabled.hint')}
              </p>
            </div>
          )}

          <PanelField label={t('rightPanel.memory.control.providerLabel')}>
            <PanelSelect
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              aria-label={t('rightPanel.memory.control.providerLabel')}
              data-testid="memory-provider-select"
            >
              <option value="">{t('rightPanel.memory.control.providerDefault')}</option>
              {providers.map((provider) => (
                <option key={provider.name} value={provider.name}>
                  {provider.title || provider.name}
                </option>
              ))}
              {unlistedProjectProvider && (
                <option value={unlistedProjectProvider}>
                  {`${unlistedProjectProvider} — ${t('rightPanel.memory.control.providerMissing')}`}
                </option>
              )}
            </PanelSelect>
          </PanelField>

          {error && (
            <div
              role="alert"
              aria-live="polite"
              data-testid="memory-provider-error"
              className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
            >
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="primary"
              size="sm"
              data-testid="memory-provider-enable"
              disabled={providerActive || !selected || saving}
              onClick={() => void handleEnable()}
            >
              <Icon name="plug" className="size-3.5" />
              {t('rightPanel.memory.control.enable')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="memory-provider-disable"
              disabled={!projectProvider || saving}
              onClick={() => void handleDisable()}
            >
              {t('rightPanel.memory.control.disable')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              data-testid="memory-provider-change"
              disabled={!projectProvider || !selected || selected === projectProvider || saving}
              onClick={() => void handleChange()}
            >
              {t('rightPanel.memory.control.changeProvider')}
            </Button>
          </div>
        </div>
      )}
    </PanelBlock>
  )
}
