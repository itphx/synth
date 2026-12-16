import { useI18n } from '@/lib/i18n'
import { type ProjectSkillsResponse, type EffectiveSkillEntry } from '@/lib/api/synthApi'
import { Toggle } from '@/components/ui/Toggle'
import { PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelCard, type PanelCardBadge } from '@/components/ui/PanelCard'
import { usePanelTabLoading } from '@/components/panels/PanelTab'

/** ADR-126 §11: проектный скоуп скиллов — «Доступен» и «Включён по умолчанию». */
export function ProjectSkillsBlock({
  skills,
  failed,
  isPending,
  onToggle,
}: {
  skills: ProjectSkillsResponse | null
  failed?: boolean
  isPending: (name: string) => boolean
  onToggle: (name: string, kind: 'enabled' | 'defaultOn') => void
}) {
  const { t } = useI18n()

  // Загрузка skill-скоупа проекта — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(!skills && !failed)

  if (!skills) {
    if (failed) {
      return (
        <div
          className="rounded-lg border border-border bg-surface-inset px-3 py-2"
          data-testid="project-skills-error"
        >
          <div className="text-xs text-destructive">{t('projectTab.skills.loadError')}</div>
        </div>
      )
    }
    return null
  }

  if (skills.skills.length === 0) {
    return (
      <PanelSectionEmpty
        icon="tools"
        title={t('projectTab.skills.empty')}
        testId="project-skills-empty"
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="project-skills-list">
      <ul className="space-y-2">
        {skills.skills.map((skill: EffectiveSkillEntry) => {
          const enabled = skills.enabled.includes(skill.name) || skills.defaultOn.includes(skill.name)
          const defaultOn = skills.defaultOn.includes(skill.name)
          const skillTestId = `project-skill-${skill.name}`
          const badges: PanelCardBadge[] = [
            { label: t(`skills.scope.${skill.scope}`), tone: 'muted' },
          ]
          if (!skill.trusted) {
            badges.push({ label: t('skills.untrusted'), tone: 'error' })
          }
          return (
            <PanelCard
              key={skill.name}
              testId={skillTestId}
              title={skill.name}
              badges={badges}
              aside={
                <>
                  <label className="flex items-center gap-1">
                    <span className="text-[0.625rem] text-muted-foreground">{t('projectTab.skills.available')}</span>
                    <Toggle
                      enabled={enabled}
                      onToggle={() => onToggle(skill.name, 'enabled')}
                      pending={isPending(skill.name)}
                      ariaLabel={`${skill.name}: ${t('projectTab.skills.available')}`}
                    />
                  </label>
                  <label className="flex items-center gap-1">
                    <span className="text-[0.625rem] text-muted-foreground">{t('projectTab.skills.defaultOn')}</span>
                    <Toggle
                      enabled={defaultOn}
                      onToggle={() => onToggle(skill.name, 'defaultOn')}
                      pending={isPending(skill.name)}
                      ariaLabel={`${skill.name}: ${t('projectTab.skills.defaultOn')}`}
                    />
                  </label>
                </>
              }
              details={
                skill.description
                  ? { testId: `${skillTestId}-details`, content: <span className="text-xs">{skill.description}</span> }
                  : undefined
              }
            />
          )
        })}
      </ul>
    </div>
  )
}
