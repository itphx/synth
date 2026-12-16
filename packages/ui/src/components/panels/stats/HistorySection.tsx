import React, { useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { PromptInfoResponse } from '@/lib/api/synthApi'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle, StatCell } from '@/components/panels/stats/StatsBits'
import { METRIC_COLORS } from '@/components/panels/stats/statsUtils'

export interface HistorySectionProps {
  promptInfo: PromptInfoResponse
}

/** ADR-070 §2.5: секция «История» — что из истории ушло в промпт (свёрнуто по умолчанию). */
export const HistorySection: React.FC<HistorySectionProps> = ({ promptInfo }) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [historyExpanded, setHistoryExpanded] = useState(false)

  return (
    <PanelBlock title={t('rightPanel.stats.history')}>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        <StatCell
          icon="chat-new"
          color={METRIC_COLORS.input}
          label={t('rightPanel.stats.historyMessages')}
          value={fmt(promptInfo.history.messages.count)}
        />
        <StatCell
          icon="file-text"
          color={METRIC_COLORS.cacheRead}
          label={t('rightPanel.stats.promptColChars')}
          value={fmt(promptInfo.history.messages.chars)}
        />
        <div className="col-span-2">
          <StatCell
            icon="line-chart"
            color={METRIC_COLORS.cacheHit}
            label={t('rightPanel.stats.promptColTokens')}
            value={`~${fmt(promptInfo.history.messages.estTokens)}`}
          />
        </div>
      </div>
      <ExpandToggle expanded={historyExpanded} onToggle={() => setHistoryExpanded((v) => !v)} />
      {historyExpanded && (
        <div className="overflow-x-auto space-y-2">
          <table className="w-full text-[0.6875rem]">
            <thead>
              <tr className="text-muted-foreground">
                <th className="px-2 py-0.5 text-left font-medium">{t('rightPanel.stats.historyColType')}</th>
                <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.historyColCount')}</th>
                <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColChars')}</th>
                <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColTokens')}</th>
              </tr>
            </thead>
            <tbody>
              {promptInfo.history.stateMessages.map((state) => (
                <tr key={state.type} className="border-t border-border/30">
                  <td className="px-2 py-0.5 text-left truncate max-w-[8rem]">{state.type}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums">{fmt(state.count)}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums">{fmt(state.chars)}</td>
                  <td className="px-2 py-0.5 text-center tabular-nums">{fmt(state.estTokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="space-y-0.5 text-[0.6875rem] text-muted-foreground">
            <div className="flex items-center justify-between gap-2">
              <span>{t('rightPanel.stats.historyExcluded')}</span>
              <span className="tabular-nums">
                {t('rightPanel.stats.historyDisabled')} {promptInfo.history.excluded.disabled} ·{' '}
                {t('rightPanel.stats.historyHidden')} {promptInfo.history.excluded.hidden} ·{' '}
                {t('rightPanel.stats.historyInfo')} {promptInfo.history.excluded.info}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>{t('rightPanel.stats.historyAttachments')}</span>
              <span className="tabular-nums">
                {fmt(promptInfo.history.attachments.count)} / {fmt(promptInfo.history.attachments.chars)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>{t('rightPanel.stats.historySecrets')}</span>
              <span className="tabular-nums">{fmt(promptInfo.history.secretPlaceholders)}</span>
            </div>
          </div>
        </div>
      )}
    </PanelBlock>
  )
}
