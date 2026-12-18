import React, { useState } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import type { PromptInfoResponse } from '@/lib/api/synthApi'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle, StatCell } from '@/components/panels/stats/StatsBits'
import { METRIC_COLORS, promptCacheLabel } from '@/components/panels/stats/statsUtils'
import { TOOLS_PROMPT_WARN_PERCENT, useToolsPromptWarning } from '@/hooks/useToolsPromptWarning'

/** Ключи записей манифеста, относящихся к описаниям инструментов. */
const TOOL_ENTRY_KEYS = new Set(['tools', 'mcp.tools', 'plugin.tools'])

export interface PromptCompositionSectionProps {
  promptInfo: PromptInfoResponse | null
  /** Окно контекста модели сессии (токены) — для предупреждения о доле тулов. */
  windowTokens?: number
  /** Сессия — для атрибуции тоста предупреждения. */
  sessionId?: string
}

/**
 * ADR-070 §2.5: состав системного промпта (read-only). Свёрнут по умолчанию;
 * порядок записей задаёт бэкенд (реальный порядок отправки: тир → order,
 * tools — последним), UI не пересортировывает.
 */
export const PromptCompositionSection: React.FC<PromptCompositionSectionProps> = ({
  promptInfo,
  windowTokens = 0,
  sessionId,
}) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [promptExpanded, setPromptExpanded] = useState(false)
  // ADR-070 §2.5: порядок записей задаёт бэкенд (реальный порядок отправки:
  // тир → order, tools — последним). UI не пересортировывает.
  const promptEntries = promptInfo?.manifest.entries ?? []

  // Сумма токенов описаний инструментов (встроенные + MCP + плагины).
  const toolsTokens = promptEntries
    .filter((entry) => TOOL_ENTRY_KEYS.has(entry.key))
    .reduce((sum, entry) => sum + (entry.estTokens || 0), 0)
  const toolsPercent = windowTokens > 0 ? Math.round((toolsTokens / windowTokens) * 100) : 0
  const showToolsWarning = windowTokens > 0
    && toolsTokens > 0
    && toolsTokens / windowTokens > TOOLS_PROMPT_WARN_PERCENT / 100
  useToolsPromptWarning(sessionId, toolsTokens, windowTokens, !!promptInfo)

  return (
    <PanelBlock title={t('rightPanel.stats.promptComposition')}>
      {promptInfo ? (
        <>
          {showToolsWarning && (
            <div
              role="alert"
              data-testid="tools-prompt-warning"
              className="p-2 rounded-lg bg-status-warning/10 text-status-warning text-xs"
            >
              {t('rightPanel.stats.toolsPromptWarning', { percent: toolsPercent })}
            </div>
          )}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <StatCell
              icon="database-2"
              color={METRIC_COLORS.cacheRead}
              label={t('rightPanel.stats.promptTotal')}
              value={`${fmt(promptInfo.manifest.totalChars)}\n~${fmt(promptInfo.manifest.estTokens)}`}
            />
            <StatCell
              icon="server"
              color={METRIC_COLORS.cacheWrite}
              label={t('rightPanel.stats.promptStaticPrefix')}
              value={fmt(promptInfo.manifest.staticPrefixChars)}
            />
            <div className="col-span-2">
              <StatCell
                icon="line-chart"
                color={METRIC_COLORS.cacheHit}
                label={t('rightPanel.stats.promptCache')}
                value={promptCacheLabel(promptInfo, t, fmt)}
              />
            </div>
          </div>
          <ExpandToggle expanded={promptExpanded} onToggle={() => setPromptExpanded((v) => !v)} />
          {promptExpanded && (
            <div className="overflow-x-auto">
              <table className="w-full text-[0.6875rem]">
                <thead>
                  <tr className="text-muted-foreground">
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColTier')}</th>
                    <th className="px-2 py-0.5 text-left font-medium">{t('rightPanel.stats.promptColKey')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColChars')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColTokens')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColStatus')}</th>
                  </tr>
                </thead>
                <tbody>
                  {promptEntries.map((entry) => {
                    const labelKey = `rightPanel.stats.promptBlock.${entry.key}`
                    const translated = t(labelKey)
                    return (
                      <tr
                        key={entry.key}
                        className={cn(
                          'border-t border-border/30',
                          entry.status !== 'loaded' && 'text-muted-foreground/60',
                        )}
                        title={entry.provenance || undefined}
                      >
                        <td className="px-2 py-0.5 text-center">{t(`rightPanel.stats.promptTier.${entry.tier}`)}</td>
                        <td className="px-2 py-0.5 text-left truncate max-w-[8rem]">
                          {translated === labelKey ? entry.label : translated}
                        </td>
                        <td className="px-2 py-0.5 text-center tabular-nums">{fmt(entry.chars)}</td>
                        <td className="px-2 py-0.5 text-center tabular-nums">{fmt(entry.estTokens)}</td>
                        <td className="px-2 py-0.5 text-center">{t(`rightPanel.stats.promptStatus.${entry.status}`)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <div className="text-xs text-muted-foreground italic">
          {t('rightPanel.stats.noData')}
        </div>
      )}
    </PanelBlock>
  )
}
