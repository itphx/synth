import type { EffectiveSkillEntry } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { PanelCard, type PanelCardBadge } from '@/components/ui/PanelCard'
import { Toggle } from '@/components/ui/Toggle'
import { PanelSection } from '@/components/panels/PanelSection'

export interface SessionSkillsSectionProps {
  skills: EffectiveSkillEntry[]
  loading: boolean
  isPending: (key: string) => boolean
  /** Точечный toggle скилла в сессии (ADR-126 §11). */
  onToggle: (skill: EffectiveSkillEntry) => void
}

/** Скоуп скиллов сессии (ADR-126 §11): эффективный набор и точечные переключатели. */
export function SessionSkillsSection({ skills, loading, isPending, onToggle }: SessionSkillsSectionProps) {
  const { t } = useI18n()

  return (
    <PanelSection
      title={t('sessionSettings.skills.title')}
      count={String(skills.length)}
      testId="session-skills-section"
    >
      {loading && skills.length === 0 ? null : (
        <div className="flex min-w-0 flex-col gap-2" data-testid="session-skills-list">
          <ul className="space-y-2">
            {skills.map((skill) => {
              const skillTestId = `session-skill-${skill.name}`
              const badges: PanelCardBadge[] = [
                { label: t(`skills.scope.${skill.scope}`), tone: 'muted' },
                { label: t(`skills.level.${skill.level}`), tone: 'muted' },
              ]
              if (!skill.trusted) {
                badges.push({ label: t('skills.untrusted'), tone: 'error' })
              }
              if (!skill.available) {
                badges.push({
                  label: t('skills.unavailable'),
                  tone: 'muted',
                  testId: 'session-skill-badge-unavailable',
                  title:
                    skill.missingCapabilities && skill.missingCapabilities.length > 0
                      ? t('skills.unavailable.hint', {
                          capabilities: skill.missingCapabilities.join(', '),
                        })
                      : undefined,
                })
              }
              return (
                <PanelCard
                  key={skill.name}
                  testId={skillTestId}
                  title={skill.name}
                  badges={badges}
                  aside={
                    <label className="flex items-center gap-1">
                      <Toggle
                        enabled={skill.enabled}
                        onToggle={() => onToggle(skill)}
                        disabled={skill.disabledReason === 'system' || skill.disabledReason === 'project'}
                        pending={isPending(`skill:${skill.name}`)}
                        ariaLabel={skill.enabled ? t('sessionSettings.skills.disable') : t('sessionSettings.skills.enable')}
                      />
                    </label>
                  }
                  details={{
                    testId: `${skillTestId}-details`,
                    content: (
                      <div className="flex flex-col gap-0.5 text-xs">
                        {skill.description && <span>{skill.description}</span>}
                        <span>
                          {skill.disabled
                            ? `${t('sessionSettings.skills.disabled')}${skill.disabledReason ? ` · ${t(`sessionSettings.skills.disabledReason.${skill.disabledReason}`)}` : ''}`
                            : skill.enabled
                              ? t('sessionSettings.skills.enabled')
                              : t('sessionSettings.skills.notEnabled')}
                        </span>
                      </div>
                    ),
                  }}
                />
              )
            })}
          </ul>
        </div>
      )}
    </PanelSection>
  )
}
