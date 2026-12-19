import React from 'react'
import type { SessionSubagentStats } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { formatCostMap, formatTokens } from '@/lib/formatStats'
import type { LiveSubagentSessionUsage, UsageData } from '@/stores/chatStore'
import { PanelBlock } from '@/components/panels/PanelSection'
import { StatCell } from '@/components/panels/stats/StatsBits'
import { METRIC_COLORS, dash } from '@/components/panels/stats/statsUtils'

export interface SessionStatsSectionProps {
  sessionInput: number
  sessionOutput: number
  sessionCacheRead: number | undefined
  sessionCacheWrite: number | undefined
  sessionReasoning: number | undefined
  sessionHitPct: number
  sessionCostMap: Record<string, number>
  hasSessionSubagents: boolean
  sessionSub: SessionSubagentStats | undefined
  hasLiveSubagents: boolean
  liveSubUsage: UsageData | undefined
  liveSubagent: LiveSubagentSessionUsage | undefined
}

/** ADR-070 §2.6: секция «Сессия» — накопительные суммы сессии (с сабагентами и live-дельтой). */
export const SessionStatsSection: React.FC<SessionStatsSectionProps> = ({
  sessionInput,
  sessionOutput,
  sessionCacheRead,
  sessionCacheWrite,
  sessionReasoning,
  sessionHitPct,
  sessionCostMap,
  hasSessionSubagents,
  sessionSub,
  hasLiveSubagents,
  liveSubUsage,
  liveSubagent,
}) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  // Стоимость — валюта из карты (`cost_by_currency`); при отсутствии
  // положительных значений — «—», а не фальшивый `~ 0 $` (как в «Последнем
  // ответе» при отсутствии `cost_usd`).
  const costLabel = formatCostMap(sessionCostMap)

  return (
    <PanelBlock title={t('rightPanel.stats.session')}>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <StatCell icon="arrow-down" color={METRIC_COLORS.input} label={t('rightPanel.stats.inputTokens')} value={fmt(sessionInput)} />
        <StatCell icon="arrow-up" color={METRIC_COLORS.output} label={t('rightPanel.stats.outputTokens')} value={fmt(sessionOutput)} />
        <StatCell icon="database-2" color={METRIC_COLORS.cacheRead} label={t('rightPanel.stats.cacheReadTokens')} value={dash(sessionCacheRead, fmt)} />
        <StatCell icon="server" color={METRIC_COLORS.cacheWrite} label={t('rightPanel.stats.cacheWriteTokens')} value={dash(sessionCacheWrite, fmt)} />
        <div className="col-span-2">
          <StatCell icon="brain" color={METRIC_COLORS.reasoning} label={t('rightPanel.stats.reasoningTokens')} value={dash(sessionReasoning, fmt)} />
        </div>
        <div className="col-span-2">
          <StatCell
            icon="line-chart"
            color={METRIC_COLORS.cacheHit}
            label={t('rightPanel.stats.cacheHitRate')}
            value={`${sessionHitPct}%`}
          />
        </div>
        <div className="col-span-2">
          <StatCell icon="bar-chart-2" color={METRIC_COLORS.cost} label={t('rightPanel.stats.cost')} value={costLabel || '\u2014'} />
        </div>
        {hasSessionSubagents && (
          <div className="col-span-2 text-[0.6875rem] text-muted-foreground">
            {t('rightPanel.stats.subagentsIncluded')}:{' '}
            {formatTokens(sessionSub!.input_tokens)} {t('chat.messageStats.in')} ·{' '}
            {formatTokens(sessionSub!.output_tokens)} {t('chat.messageStats.out')}
          </div>
        )}
        {hasLiveSubagents && (
          <div
            data-testid="stats-session-live-subagents"
            className="col-span-2 flex flex-wrap items-center gap-x-1.5 text-[0.6875rem] text-muted-foreground tabular-nums"
          >
            <span className="inline-flex items-center gap-1 text-primary">
              <span className="size-1.5 rounded-full bg-primary animate-pulse" />
              {t('rightPanel.stats.subagentsTitle')}:
            </span>
            <span>{formatTokens(liveSubUsage!.input_tokens)} {t('chat.messageStats.in')}</span>
            <span aria-hidden="true">·</span>
            <span>{formatTokens(liveSubUsage!.output_tokens)} {t('chat.messageStats.out')}</span>
            {liveSubagent!.costUsd !== undefined && (
              <>
                <span aria-hidden="true">·</span>
                <span>{formatCostMap(liveSubagent!.costByCurrency, liveSubagent!.costUsd)}</span>
              </>
            )}
          </div>
        )}
      </div>
    </PanelBlock>
  )
}
