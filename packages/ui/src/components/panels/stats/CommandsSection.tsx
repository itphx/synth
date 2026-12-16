import React, { useState } from 'react'
import { useI18n } from '@/lib/i18n'
import type { CommandInvokedEvent, SkillInvokedEvent } from '@/stores/skillsStore'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle } from '@/components/panels/stats/StatsBits'

export interface CommandsSectionProps {
  skillInvocationCounts: Record<string, number>
  commandInvocationCounts: Record<string, number>
  lastSkillInvocation: SkillInvokedEvent | null
  lastCommandInvocation: CommandInvokedEvent | null
}

/** ADR-126 §12/§9.3: счётчики вызовов команд и скиллов из событий. */
export const CommandsSection: React.FC<CommandsSectionProps> = ({
  skillInvocationCounts,
  commandInvocationCounts,
  lastSkillInvocation,
  lastCommandInvocation,
}) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [commandsExpanded, setCommandsExpanded] = useState(false)
  // ADR-126 §12: счётчики вызовов команд/скиллов из стора.
  const commandCounterRows = Object.entries(commandInvocationCounts).sort((a, b) => b[1] - a[1])
  const skillCounterRows = Object.entries(skillInvocationCounts).sort((a, b) => b[1] - a[1])
  const hasInvocations = commandCounterRows.length > 0
    || skillCounterRows.length > 0
    || lastCommandInvocation !== null
    || lastSkillInvocation !== null

  return (
    <PanelBlock title={t('rightPanel.stats.commands')}>
      {hasInvocations ? (
        <>
          <ExpandToggle expanded={commandsExpanded} onToggle={() => setCommandsExpanded((v) => !v)} />
          {commandsExpanded && (
            <div className="space-y-2" data-testid="stats-invocations">
              {lastCommandInvocation && (
                <div className="text-xs" data-testid="stats-last-command">
                  {t('rightPanel.stats.lastCommand')}:{' '}
                  <span className="font-mono">/{lastCommandInvocation.command}</span>
                  {lastCommandInvocation.actor ? ` · ${lastCommandInvocation.actor}` : ''}
                </div>
              )}
              {lastSkillInvocation && (
                <div className="text-xs" data-testid="stats-last-skill">
                  {t('rightPanel.stats.lastSkill')}:{' '}
                  <span className="font-mono">{lastSkillInvocation.name}</span>
                  {lastSkillInvocation.source ? ` · ${lastSkillInvocation.source}` : ''}
                </div>
              )}
              {commandCounterRows.length > 0 && (
                <div data-testid="stats-command-invocations">
                  <div className="text-[0.625rem] uppercase tracking-wide text-muted-foreground">
                    {t('rightPanel.stats.commandsCounters')}
                  </div>
                  <ul className="mt-0.5 space-y-0.5">
                    {commandCounterRows.map(([name, count]) => (
                      <li key={name} className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono truncate">/{name}</span>
                        <span className="tabular-nums text-muted-foreground">{fmt(count)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {skillCounterRows.length > 0 && (
                <div data-testid="stats-skill-invocations">
                  <div className="text-[0.625rem] uppercase tracking-wide text-muted-foreground">
                    {t('rightPanel.stats.skillsCounters')}
                  </div>
                  <ul className="mt-0.5 space-y-0.5">
                    {skillCounterRows.map(([name, count]) => (
                      <li key={name} className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono truncate">{name}</span>
                        <span className="tabular-nums text-muted-foreground">{fmt(count)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="text-xs text-muted-foreground italic">{t('rightPanel.stats.noInvocations')}</div>
      )}
    </PanelBlock>
  )
}
