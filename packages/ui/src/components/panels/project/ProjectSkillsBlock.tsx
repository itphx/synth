import { useI18n } from '@/lib/i18n'
import { type ProjectSkillsResponse, type EffectiveSkillEntry } from '@/lib/api/synthApi'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { IconToggle } from '@/components/ui/Toggle'
import { PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelCard, type PanelCardBadge } from '@/components/ui/PanelCard'
import { usePanelTabLoading } from '@/components/panels/PanelTab'
import { PanelListFooter } from '@/components/panels/PanelListFooter'

/** ADR-126 §11: проектный скоуп скиллов — «Доступен» и «Включён по умолчанию». */
export function ProjectSkillsBlock({
  skills,
  failed,
  isPending,
  onToggle,
  readOnly = false,
}: {
  skills: ProjectSkillsResponse | null
  failed?: boolean
  isPending: (name: string) => boolean
  onToggle: (name: string, kind: 'enabled' | 'defaultOn') => void
  /** PROP-154: архивный проект — read-only: тумблеры скоупа заблокированы. */
  readOnly?: boolean
}) {
  const { t } = useI18n()
  const skillList = skills?.skills ?? []
  const pagination = usePanelPagination({ total: skillList.length, loaded: skillList.length })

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
        {skillList.slice(0, pagination.shown).map((skill: EffectiveSkillEntry) => {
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
                  <IconToggle
                    enabled={enabled}
                    onToggle={() => onToggle(skill.name, 'enabled')}
                    onIcon="checkbox-circle"
                    offIcon="checkbox-blank-circle"
                    pending={isPending(skill.name)}
                    disabled={readOnly}
                    ariaLabel={`${skill.name}: ${t('projectTab.skills.available')}`}
                    title={t('projectTab.skills.available')}
                  />
                  <IconToggle
                    enabled={defaultOn}
                    onToggle={() => onToggle(skill.name, 'defaultOn')}
                    onIcon="star"
                    offIcon="star-off"
                    pending={isPending(skill.name)}
                    disabled={readOnly}
                    ariaLabel={`${skill.name}: ${t('projectTab.skills.defaultOn')}`}
                    title={t('projectTab.skills.defaultOn')}
                  />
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
      <PanelListFooter pagination={pagination} testId="project-skills" />
    </div>
  )
}
