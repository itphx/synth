import React, { Fragment, useState } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import type { SessionMcpEffectiveResponse } from '@/lib/api/synthApi'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle } from '@/components/panels/stats/StatsBits'
import { mcpAvailabilityLabel, tokenEstimate, tokenEstimateTitle } from '@/components/panels/stats/statsUtils'

export interface McpServersSectionProps {
  mcpEffective: SessionMcpEffectiveResponse | null
}

/**
 * ADR-071 §2.6: MCP — сервер/уровень/статус/доступность/тулы/токены/автор.
 * Показываются все серверы, включая отключённые (disabled + причина).
 * Свёрнуто по умолчанию; при раскрытии — агрегат по серверу и строки тулов.
 */
export const McpServersSection: React.FC<McpServersSectionProps> = ({ mcpEffective }) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [mcpExpanded, setMcpExpanded] = useState(false)
  const mcpServers = mcpEffective?.servers ?? []

  return (
    <PanelBlock title={t('rightPanel.stats.mcpServers')}>
      {mcpServers.length > 0 ? (
        <>
          <ExpandToggle expanded={mcpExpanded} onToggle={() => setMcpExpanded((v) => !v)} />
          {mcpExpanded && (
            <div className="overflow-x-auto" data-testid="stats-mcp-servers">
              <table className="w-full text-[0.6875rem]">
                <thead>
                  <tr className="text-muted-foreground">
                    <th className="px-2 py-0.5 text-left font-medium first:pl-0">{t('rightPanel.stats.colServer')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colLevel')}</th>
                    {/* PROP-125: источник сервера — локальный инстанс или сервер гибрида. */}
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colSource')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colStatus')}</th>
                    <th className="px-2 py-0.5 text-left font-medium">{t('rightPanel.stats.colAvailable')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colTools')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColTokens')}</th>
                    <th className="px-2 py-0.5 text-left font-medium last:pr-0">{t('rightPanel.stats.colAuthor')}</th>
                  </tr>
                </thead>
                <tbody>
                  {mcpServers.map((server) => {
                    const status = server.status
                      ?? (server.enabled ? (server.connected ? 'connected' : 'error') : 'disabled')
                    return (
                      <Fragment key={server.name}>
                        <tr
                          data-testid={`stats-mcp-${server.name}`}
                          className={cn('border-t border-border/30', !server.enabled && 'text-muted-foreground/60')}
                        >
                          <td className="px-2 py-0.5 text-left max-w-[7rem] truncate first:pl-0" title={server.name}>{server.name}</td>
                          <td className="px-2 py-0.5 text-center">{t(`rightPanel.stats.mcpLevel.${server.level}`)}</td>
                          <td className="px-2 py-0.5 text-center">
                            {server.source === 'server'
                              ? t('rightPanel.stats.mcpSource.server')
                              : t('rightPanel.stats.mcpSource.local')}
                          </td>
                          <td className="px-2 py-0.5 text-center">{t(`rightPanel.stats.mcpStatus.${status}`)}</td>
                          <td className="px-2 py-0.5 text-left">{mcpAvailabilityLabel(server, t)}</td>
                          <td
                            className="px-2 py-0.5 text-center tabular-nums"
                            title={server.tools && server.tools.length > 0 ? server.tools.join(', ') : undefined}
                          >
                            {server.tools?.length ?? 0}
                          </td>
                          <td
                            className="px-2 py-0.5 text-center tabular-nums"
                            title={tokenEstimateTitle(server.estTokens, server.ratio, server.chars, t)}
                          >
                            {tokenEstimate(server.estTokens, server.ratio, fmt)}
                          </td>
                          <td className="px-2 py-0.5 text-left max-w-[7rem] truncate last:pr-0">{server.author?.username ?? '\u2014'}</td>
                        </tr>
                        {server.toolDetails?.map((tool) => (
                          <tr
                            key={`${server.name}:${tool.name}`}
                            data-testid={`stats-mcp-tool-${server.name}-${tool.name}`}
                            className={cn('text-muted-foreground/80', tool.adminDisabled && 'line-through opacity-60')}
                          >
                            {/* Строки тула повторяют колонки таблицы: 1–6 (имя…тулы), 7 — токены, 8 — автор. */}
                            <td className="px-2 py-0.5 text-left first:pl-0" colSpan={6}>
                              <span className="pl-3 font-mono truncate inline-block max-w-[10rem]" title={tool.name}>
                                {'\u2514'} {tool.name}
                              </span>
                            </td>
                            <td
                              className="px-2 py-0.5 text-center tabular-nums"
                              title={tokenEstimateTitle(tool.estTokens, tool.ratio, tool.chars, t)}
                            >
                              {tokenEstimate(tool.estTokens, tool.ratio, fmt)}
                            </td>
                            <td className="px-2 py-0.5 last:pr-0" />
                          </tr>
                        ))}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <div className="text-xs text-muted-foreground italic">{t('rightPanel.stats.noData')}</div>
      )}
    </PanelBlock>
  )
}
