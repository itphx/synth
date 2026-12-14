import React, { useEffect, useState } from 'react'
import { synthApi, type MemoryProviderStats as MemoryProviderStatsDto } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { Row, Section, errorMessageOf } from './shared'

/**
 * ADR-160: статистика провайдера памяти (`GET /memory/providers/:name/stats`).
 * Без `projectId` — агрегаты инстанса, с проектом — видимое в проекте
 * (факты по статусу/аудитории/области и индексы по состояниям).
 */
export const MemoryProviderStatsSection: React.FC<{
  providerName: string
  projectId?: string
  reloadKey?: number
}> = ({ providerName, projectId, reloadKey = 0 }) => {
  const { t, locale } = useI18n()
  const fmt = (value: number): string => value.toLocaleString(locale)
  const [stats, setStats] = useState<MemoryProviderStatsDto | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    synthApi
      .getProviderStats(providerName, projectId)
      .then((result) => {
        if (!cancelled) setStats(result)
      })
      .catch((err) => {
        if (!cancelled) {
          setStats(null)
          setError(
            t('rightPanel.memory.stats.error', {
              error: errorMessageOf(err, t('common.error')),
            }),
          )
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [providerName, projectId, reloadKey, t])

  return (
    <Section title={t('rightPanel.memory.stats.title')}>
      <div data-testid="memory-stats" className="space-y-2">
        {loading && !stats && (
          <div className="text-xs text-muted-foreground">{t('rightPanel.memory.stats.loading')}</div>
        )}
        {error && (
          <div
            role="alert"
            aria-live="polite"
            data-testid="memory-stats-error"
            className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
          >
            {error}
          </div>
        )}
        {stats && (
          <div className="space-y-2 text-xs">
            <div className="grid grid-cols-2 gap-x-3 gap-y-1">
              <Row
                label={t('rightPanel.memory.stats.factsTotal')}
                value={fmt(stats.facts.total)}
              />
              <Row
                label={t('rightPanel.memory.stats.indexesTotal')}
                value={fmt(stats.indexes.total)}
              />
            </div>
            <div className="space-y-1" data-testid="memory-stats-by-status">
              <div className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
                {t('rightPanel.memory.stats.factsStatus')}
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                <Row label="active" value={fmt(stats.facts.byStatus.active ?? 0)} />
                <Row label="candidate" value={fmt(stats.facts.byStatus.candidate ?? 0)} />
                <Row label="superseded" value={fmt(stats.facts.byStatus.superseded ?? 0)} />
                <Row label="retracted" value={fmt(stats.facts.byStatus.retracted ?? 0)} />
              </div>
            </div>
            <div className="space-y-1" data-testid="memory-stats-by-audience">
              <div className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
                {t('rightPanel.memory.stats.byAudience')}
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                <Row
                  label={t('rightPanel.memory.audience.agent')}
                  value={fmt(stats.facts.byAudience.agent ?? 0)}
                />
                <Row
                  label={t('rightPanel.memory.audience.shared')}
                  value={fmt(stats.facts.byAudience.shared ?? 0)}
                />
              </div>
            </div>
            <div className="space-y-1" data-testid="memory-stats-by-scope">
              <div className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
                {t('rightPanel.memory.stats.byScope')}
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                <Row
                  label={t('rightPanel.memory.factScope.project')}
                  value={fmt(stats.facts.byScope.project ?? 0)}
                />
                <Row
                  label={t('rightPanel.memory.factScope.projects')}
                  value={fmt(stats.facts.byScope.projects ?? 0)}
                />
                <Row
                  label={t('rightPanel.memory.factScope.instance')}
                  value={fmt(stats.facts.byScope.instance ?? 0)}
                />
              </div>
            </div>
            <div className="space-y-1" data-testid="memory-stats-indexes">
              <div className="text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
                {t('rightPanel.memory.stats.indexesState')}
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                <Row label="ready" value={fmt(stats.indexes.byState.ready ?? 0)} />
                <Row label="building" value={fmt(stats.indexes.byState.building ?? 0)} />
                <Row label="stale" value={fmt(stats.indexes.byState.stale ?? 0)} />
                <Row label="failed" value={fmt(stats.indexes.byState.failed ?? 0)} />
              </div>
            </div>
          </div>
        )}
      </div>
    </Section>
  )
}
