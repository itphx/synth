import React from 'react'
import type { MemoryProviderInfo, SessionMemoryResponse } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { BADGE, READINESS_CLASS, Row, Section } from './shared'

/**
 * ADR-160: секция статуса провайдера памяти — готовность, активность, проект
 * и метаданные активного провайдера (из реестра `GET /memory/providers`).
 */
export const MemoryProviderStatusSection: React.FC<{
  data: SessionMemoryResponse
  providerMeta?: MemoryProviderInfo
}> = ({ data, providerMeta }) => {
  const { t } = useI18n()
  const readiness = data.readiness ?? 'unavailable'
  const providerActive = data.provider?.active === true
  const providerName = data.provider?.name ?? null
  const projectId = data.scope?.projectId

  return (
    <Section title={t('rightPanel.memory.status')}>
      <div className="flex flex-wrap items-center gap-1.5" data-testid="memory-badges">
        <span
          data-testid="memory-readiness-badge"
          className={cn(BADGE, READINESS_CLASS[readiness] ?? 'bg-muted text-muted-foreground')}
        >
          {t(`rightPanel.memory.readiness.${readiness}`)}
        </span>
        <span
          data-testid="memory-provider-badge"
          className={cn(
            BADGE,
            providerActive
              ? 'bg-status-success/15 text-status-success'
              : 'bg-muted text-muted-foreground',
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
    </Section>
  )
}
