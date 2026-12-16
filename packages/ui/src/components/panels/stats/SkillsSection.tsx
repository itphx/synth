import React, { useState } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { DEFAULT_CHARS_PER_TOKEN } from '@/lib/formatStats'
import type { EffectiveSkillEntry, PromptInfoResponse, SessionSkillsResponse } from '@/lib/api/synthApi'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle } from '@/components/panels/stats/StatsBits'
import {
  skillAvailabilityLabel,
  skillEnabledLabel,
  skillSourceLabel,
  skillTokenEstimate,
} from '@/components/panels/stats/statsUtils'

export interface SkillsSectionProps {
  skillsEffective: SessionSkillsResponse | null
  promptInfo: PromptInfoResponse | null
}

/**
 * ADR-126 §11/§9.3: скиллы — имя/scope-уровень/доступность/включение/
 * причина/trust/вклад в каталог/источник. Включая отключённые (disabled + причина).
 */
export const SkillsSection: React.FC<SkillsSectionProps> = ({ skillsEffective, promptInfo }) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [skillsExpanded, setSkillsExpanded] = useState(false)
  // ADR-126 §7: скиллы сессии + блочные размеры каталога из манифеста.
  const skillsList = skillsEffective?.skills ?? []
  const promptEntries = promptInfo?.manifest.entries ?? []
  const skillsCatalogEntries = promptEntries.filter(
    (entry) => entry.key === 'skills.catalog' || entry.key === 'skills.catalog.session',
  )
  const skillsCatalogTokens = skillsCatalogEntries.reduce((sum, entry) => sum + entry.estTokens, 0)
  const manifestRatio = promptInfo?.manifest.ratio

  return (
    <PanelBlock title={t('rightPanel.stats.skills')}>
      {skillsList.length > 0 ? (
        <>
          <ExpandToggle expanded={skillsExpanded} onToggle={() => setSkillsExpanded((v) => !v)} />
          {skillsExpanded && (
            <div className="overflow-x-auto space-y-1" data-testid="stats-skills">
              <table className="w-full text-[0.6875rem]">
                <thead>
                  <tr className="text-muted-foreground">
                    <th className="px-2 py-0.5 text-left font-medium first:pl-0">{t('rightPanel.stats.colSkill')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colLevel')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colAvailable')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colEnabled')}</th>
                    <th className="px-2 py-0.5 text-left font-medium">{t('rightPanel.stats.colUnavailable')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.colTrusted')}</th>
                    <th className="px-2 py-0.5 text-center font-medium">{t('rightPanel.stats.promptColTokens')}</th>
                    <th className="px-2 py-0.5 text-left font-medium last:pr-0">{t('rightPanel.stats.colSource')}</th>
                  </tr>
                </thead>
                <tbody>
                  {skillsList.map((skill: EffectiveSkillEntry) => (
                    <tr
                      key={skill.name}
                      data-testid={`stats-skill-${skill.name}`}
                      className={cn('border-t border-border/30', !skill.enabled && 'text-muted-foreground/60')}
                    >
                      <td className="px-2 py-0.5 text-left max-w-[8rem] truncate first:pl-0" title={skill.name}>{skill.name}</td>
                      <td className="px-2 py-0.5 text-center">
                        {t(`skills.scope.${skill.scope}`)} / {t(`skills.level.${skill.level}`)}
                      </td>
                      <td className="px-2 py-0.5 text-center">{skillAvailabilityLabel(skill, t)}</td>
                      <td className="px-2 py-0.5 text-center">{skillEnabledLabel(skill, t)}</td>
                      <td className="px-2 py-0.5 text-left">{skill.unavailableReason ?? '\u2014'}</td>
                      <td className="px-2 py-0.5 text-center">
                        {skill.trusted ? t('rightPanel.stats.trusted') : t('skills.untrusted')}
                      </td>
                      <td
                        className="px-2 py-0.5 text-center tabular-nums"
                        title={t('rightPanel.stats.skillTokenEstimate', {
                          tokens: Math.ceil((skill.name.length + skill.description.length) / (manifestRatio ?? DEFAULT_CHARS_PER_TOKEN)),
                          chars: skill.name.length + skill.description.length,
                          ratio: manifestRatio ?? DEFAULT_CHARS_PER_TOKEN,
                        })}
                      >
                        {skillTokenEstimate(skill, manifestRatio, fmt)}
                      </td>
                      <td className="px-2 py-0.5 text-left last:pr-0">
                        {skillSourceLabel(skill, t)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {skillsCatalogEntries.length > 0 && (
                <div className="text-[0.625rem] text-muted-foreground/60">
                  {t('rightPanel.stats.skillsCatalogTokens', { tokens: fmt(skillsCatalogTokens) })}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="text-xs text-muted-foreground italic">{t('rightPanel.stats.noData')}</div>
      )}
    </PanelBlock>
  )
}
