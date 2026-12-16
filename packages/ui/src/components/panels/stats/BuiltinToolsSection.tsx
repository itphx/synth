import React, { useState } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import type { PromptInfoResponse } from '@/lib/api/synthApi'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle } from '@/components/panels/stats/StatsBits'
import { tokenEstimate, tokenEstimateTitle, toolAvailabilityLabel } from '@/components/panels/stats/statsUtils'

export interface BuiltinToolsSectionProps {
  promptInfo: PromptInfoResponse | null
}

/**
 * ADR-071 §2.6: встроенные инструменты — имя/capability/доступность/токены/источник.
 * Свёрнуты по умолчанию (как «Состав промпта»); admin-disabled не показываем.
 */
export const BuiltinToolsSection: React.FC<BuiltinToolsSectionProps> = ({ promptInfo }) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [toolsExpanded, setToolsExpanded] = useState(false)
  // ADR-071 §2.6: данные таблиц «Встроенные инструменты» и «MCP».
  const toolsDetail = promptInfo?.toolsDetail ?? []
  // Admin-disabled тулы не уходят в запрос — в таблице состава их не показываем.
  const visibleTools = toolsDetail.filter((tool) => !tool.adminDisabled)
  const toolsPolicy = promptInfo?.manifest.toolsPolicy

  return (
    <PanelBlock title={t('rightPanel.stats.builtinTools')}>
      {toolsDetail.length > 0 ? (
        visibleTools.length > 0 ? (
          <>
            <ExpandToggle expanded={toolsExpanded} onToggle={() => setToolsExpanded((v) => !v)} />
            {toolsExpanded && (
              <div className="overflow-x-auto" data-testid="stats-builtin-tools">
                <table className="w-full text-[0.6875rem]">
                  <thead>
                    <tr className="text-muted-foreground">
                      <th className="px-2 py-0.5 text-left font-medium first:pl-0">{t('rightPanel.stats.colTool')}</th>
                      <th className="px-2 py-0.5 text-left font-medium">{t('rightPanel.stats.colCapability')}</th>
                      <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colAvailable')}</th>
                      <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColTokens')}</th>
                      <th className="px-2 py-0.5 text-center font-medium last:pr-0">{t('rightPanel.stats.colSource')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleTools.map((tool) => (
                      <tr
                        key={tool.name}
                        data-testid={`stats-tool-${tool.name}`}
                        data-source={tool.source}
                        className={cn('border-t border-border/30', !tool.available && 'text-muted-foreground/60')}
                      >
                        <td className="px-2 py-0.5 text-left max-w-[8rem] truncate first:pl-0" title={tool.name}>{tool.name}</td>
                        <td className="px-2 py-0.5 text-left max-w-[8rem] truncate" title={tool.capabilities.join(', ')}>
                          {tool.capabilities.join(', ') || '\u2014'}
                        </td>
                        <td className="px-2 py-0.5 text-center">{toolAvailabilityLabel(tool, toolsPolicy, t)}</td>
                        <td
                          className="px-2 py-0.5 text-center tabular-nums"
                          title={tokenEstimateTitle(tool.estTokens, tool.ratio, tool.chars, t)}
                        >
                          {tokenEstimate(tool.estTokens, tool.ratio, fmt)}
                        </td>
                        <td className="px-2 py-0.5 text-center last:pr-0">
                          <span data-testid={`stats-tool-source-${tool.source}`}>
                            {t(`rightPanel.stats.toolSource.${tool.source}`)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <div className="text-xs text-muted-foreground italic">{t('rightPanel.stats.noData')}</div>
        )
      ) : (
        <div className="text-xs text-muted-foreground italic">{t('rightPanel.stats.noData')}</div>
      )}
    </PanelBlock>
  )
}
