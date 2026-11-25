import { useEffect } from 'react'
import type { ProjectData } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { useSecretsStore } from '@/stores/secretsStore'
import { SecretsList } from './SecretsList'

export interface SecretsProjectsProps {
  /**
   * `tabs` — режим вкладки «Проекты»: выбор проекта и его секреты.
   * `flat` — пользователь без вкладок: плоский список «проект → секреты»
   * (решение владельца по дизайну UI, PROP-145).
   */
  mode: 'tabs' | 'flat'
  projects: ProjectData[]
  projectsLoading: boolean
  /** Выбранный/предвыбранный проект (кнопка «Секреты проекта» в панели проекта). */
  selectedProjectId: string | null
  onSelectProject?: (projectId: string) => void
  /** Право мутаций в проекте (`EDITOR`/`OWNER`, `LEAD`/`ADMIN`, standalone). */
  canWrite: (project: ProjectData) => boolean
  testIdPrefix: string
}

/**
 * PROP-145: секреты проектов.
 *
 * Сервер отдаёт секреты **строго в скоупе проекта** (`scope=project&project_id=…`)
 * и проверяет право чтения проекта на границе — клиент лишь перечисляет
 * доступные пользователю проекты (`projectsStore`), без своих фильтров.
 */
export function SecretsProjects({
  mode,
  projects,
  projectsLoading,
  selectedProjectId,
  onSelectProject,
  canWrite,
  testIdPrefix,
}: SecretsProjectsProps) {
  const { t } = useI18n()

  if (projectsLoading && projects.length === 0) {
    return <div className="py-3 text-center text-xs text-muted-foreground">{t('common.loading')}</div>
  }

  if (projects.length === 0) {
    return (
      <div
        className="py-4 text-center text-xs text-muted-foreground"
        data-testid={`${testIdPrefix}-no-projects`}
      >
        {t('secrets.projects.noProjects')}
      </div>
    )
  }

  if (mode === 'flat') {
    // Предвыбранный проект — первым: модалка открыта из его панели.
    const ordered = [
      ...projects.filter((p) => p.id === selectedProjectId),
      ...projects.filter((p) => p.id !== selectedProjectId),
    ]
    return (
      <div className="space-y-3 min-w-0" data-testid={`${testIdPrefix}-flat`}>
        {ordered.map((project) => (
          <ProjectSecrets
            key={project.id}
            project={project}
            canWrite={canWrite(project)}
            testIdPrefix={`${testIdPrefix}-${project.id}`}
            withTitle
          />
        ))}
      </div>
    )
  }

  const selected = projects.find((p) => p.id === selectedProjectId) ?? projects[0] ?? null
  return (
    <div className="space-y-3 min-w-0" data-testid={`${testIdPrefix}-tabs`}>
      <label className="block space-y-1 min-w-0">
        <span className="block text-xs font-medium text-foreground">
          {t('secrets.projects.select')}
        </span>
        <select
          value={selected?.id ?? ''}
          onChange={(e) => onSelectProject?.(e.target.value)}
          aria-label={t('secrets.projects.select')}
          data-testid={`${testIdPrefix}-select`}
          className="w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        >
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <ProjectSecrets
          project={selected}
          canWrite={canWrite(selected)}
          testIdPrefix={`${testIdPrefix}-${selected.id}`}
        />
      )}
    </div>
  )
}

/** Секреты одного проекта: чтение через стор, мутации — при праве записи. */
function ProjectSecrets({
  project,
  canWrite,
  testIdPrefix,
  withTitle = false,
}: {
  project: ProjectData
  canWrite: boolean
  testIdPrefix: string
  withTitle?: boolean
}) {
  const items = useSecretsStore((s) => s.items[project.id] ?? null)
  const loading = useSecretsStore((s) => s.loading[project.id] ?? false)
  const error = useSecretsStore((s) => s.error[project.id] ?? null)
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  const revision = useSecretsStore((s) => s.revision)

  useEffect(() => {
    // `revision` — инвалидация после мутаций (ротация/удаление в соседней
    // карточке): список перечитывается, а не «залипает».
    void fetchSecrets({ scope: 'project', projectId: project.id })
  }, [project.id, revision, fetchSecrets])

  return (
    <div className="space-y-1.5 min-w-0">
      {withTitle && (
        <h4 className="min-w-0 break-words text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {project.name}
        </h4>
      )}
      <SecretsList
        scope={{ scope: 'project', projectId: project.id }}
        items={items}
        loading={loading}
        error={error}
        canWrite={canWrite}
        testIdPrefix={testIdPrefix}
      />
    </div>
  )
}
