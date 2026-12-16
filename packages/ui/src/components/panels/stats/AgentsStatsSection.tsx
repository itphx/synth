import React from 'react'
import type { SessionStats } from '@itphx/synth-shared'
import { cn, resolveColor } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import { formatCostMap, formatTokens } from '@/lib/formatStats'
import type { AgentInfo } from '@/lib/api/synthApi'
import type { UsageData } from '@/stores/chatStore'
import { PanelBlock } from '@/components/panels/PanelSection'
import { pct } from '@/components/panels/stats/statsUtils'

export interface AgentsStatsSectionProps {
  sessionStats: SessionStats | null
  agents: AgentInfo[]
  hasLiveStream: boolean
  hasLiveSubagents: boolean
  hasLiveUsage: boolean
  liveStreamAgentRole: string | null
  liveStreamUsage: UsageData | undefined
  liveSubUsage: UsageData | undefined
}

/**
 * ADR-070 §2.6: секция «Агенты» — таблица статистики по ролям агентов
 * (серверные суммы) и live-строка активного хода/сабагентов.
 */
export const AgentsStatsSection: React.FC<AgentsStatsSectionProps> = ({
  sessionStats,
  agents,
  hasLiveStream,
  hasLiveSubagents,
  hasLiveUsage,
  liveStreamAgentRole,
  liveStreamUsage,
  liveSubUsage,
}) => {
  const { t } = useI18n()
  const hasSubagents = !!sessionStats?.agents.some((a) => a.subagent_sessions > 0)

  return (
    <PanelBlock title={t('rightPanel.stats.agentsStats')}>
      {sessionStats && sessionStats.agents.length > 0 && (
      <div className="overflow-x-auto">
        <table className="w-full text-[0.6875rem]">
          <thead>
            <tr className="text-muted-foreground">
              <th className="px-2 py-0.5 text-left font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.agent')}</th>
              <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.messages')}</th>
              <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.inputTokens')}</th>
              <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.outputTokens')}</th>
              <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.colCache')}</th>
              <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.colCacheHit')}</th>
              <th className={cn('px-2 py-0.5 font-medium first:pl-0 last:pr-0', hasSubagents ? 'text-center' : 'text-right')}>{t('rightPanel.stats.cost')}</th>
              {hasSubagents && (
                <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.subagents')}</th>
              )}
              {hasSubagents && (
                <th className="px-2 py-0.5 text-right font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.subagentTokens')}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {sessionStats.agents.map((a) => {
              const agent = agents.find((x) => x.id === a.agent_role)
              const agentName = agent?.display_name || a.agent_role
              const agentColor = resolveColor(agent?.color ?? null)
              return (
                <tr key={a.agent_role} className="border-t border-border/30">
                  <td className="px-2 py-0.5 text-left max-w-[8rem] first:pl-0 last:pr-0">
                    <span
                      className={cn('inline-flex items-center gap-1', !agentColor && 'text-primary')}
                      style={agentColor ? { color: agentColor } : undefined}
                    >
                      <Icon name={agent?.icon || 'user-smile'} className="size-3 shrink-0" />
                      <span className="truncate">{agentName}</span>
                    </span>
                  </td>
                  <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{a.messages}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{formatTokens(a.input_tokens)}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{formatTokens(a.output_tokens)}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{formatTokens(a.cache_read_tokens)}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{pct(a.cache_hit_rate)}</td>
                  <td className={cn('px-2 py-0.5 tabular-nums first:pl-0 last:pr-0', hasSubagents ? 'text-center' : 'text-right')}>{formatCostMap(a.cost_by_currency, a.cost_usd)}</td>
                  {hasSubagents && (
                    <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">
                      {a.subagent_sessions > 0 ? a.subagent_sessions : '\u2014'}
                    </td>
                  )}
                  {hasSubagents && (
                    <td className="px-2 py-0.5 text-right tabular-nums first:pl-0 last:pr-0">
                      {a.subagent_sessions > 0 ? formatTokens(a.subagent_tokens) : '\u2014'}
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      )}
      {(hasLiveStream || hasLiveSubagents) && (
        <div
          data-testid="stats-agents-live"
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 border-t border-border/40 pt-2 text-[0.6875rem] text-muted-foreground tabular-nums"
        >
          <span className="inline-flex items-center gap-1 text-primary">
            <span className="size-1.5 rounded-full bg-primary animate-pulse" />
            {t('rightPanel.stats.live')}
          </span>
          {hasLiveStream && liveStreamAgentRole && (
            <span className="text-foreground">
              {agents.find((x) => x.id === liveStreamAgentRole)?.display_name || liveStreamAgentRole}
            </span>
          )}
          {hasLiveUsage && liveStreamUsage && (
            <span>
              {formatTokens(liveStreamUsage.input_tokens)} {t('chat.messageStats.in')} ·{' '}
              {formatTokens(liveStreamUsage.output_tokens)} {t('chat.messageStats.out')}
            </span>
          )}
          {hasLiveSubagents && (
            <span>
              {t('rightPanel.stats.subagentsTitle')}: {formatTokens(liveSubUsage!.input_tokens)} {t('chat.messageStats.in')} ·{' '}
              {formatTokens(liveSubUsage!.output_tokens)} {t('chat.messageStats.out')}
            </span>
          )}
        </div>
      )}
    </PanelBlock>
  )
}
