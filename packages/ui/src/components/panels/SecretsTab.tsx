import { useEffect } from 'react'
import { useI18n } from '@/lib/i18n'
import { useActiveProject } from '@/hooks/useActiveProject'
import { canEditProjectContent } from '@/lib/projectAccess'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSecretsStore } from '@/stores/secretsStore'
import { Icon } from '@/components/icon/Icon'
import { SecretsList } from '@/components/vault/SecretsList'
import { PanelTab } from './PanelTab'

/**
 * PROP-145: вкладка «Секреты» правой панели — секреты **проекта текущего
 * контекста** (сессия → её проект, выделенный проект).
 *
 * Скоуп один и задан контекстом: выбор проекта здесь не нужен (панель всегда
 * про активный проект). Instance-секреты живут в Настройках → «Секреты».
 *
 * Права: чтение — участник проекта (fail-closed: нет проекта в сторе — только
 * чтение), мутации — право редактирования содержимого проекта (инвариант 21),
 * поэтому у `VIEWER` и `AUDITOR` кнопок нет. Значение секрета не появляется и
 * здесь: в списке только маска (`SecretsList`, write-only PROP-145).
 */
export function SecretsTab() {
  const { t } = useI18n()
  const { projectId } = useActiveProject()

  const user = useAuthStore((s) => s.user)
  const deployment = useAuthStore((s) => s.deployment)
  const project = useProjectsStore((s) =>
    projectId ? (s.projects.find((p) => p.id === projectId) ?? null) : null,
  )

  const items = useSecretsStore((s) => (projectId ? (s.items[projectId] ?? null) : null))
  const loading = useSecretsStore((s) => (projectId ? (s.loading[projectId] ?? false) : false))
  const error = useSecretsStore((s) => (projectId ? (s.error[projectId] ?? null) : null))
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  // `revision` — инвалидация после мутаций: список перечитывается, а не «залипает».
  const revision = useSecretsStore((s) => s.revision)

  useEffect(() => {
    if (!projectId) return
    void fetchSecrets({ scope: 'project', projectId })
  }, [projectId, revision, fetchSecrets])

  // Право записи — то же, что у сервера: owner/EDITOR/LEAD/ADMIN (инвариант 21).
  const canWrite = canEditProjectContent(project, user, {
    standalone: deployment === 'standalone',
  })

  // Сессия без проекта: проектного скоупа нет — подсказываем, где instance-записи.
  if (!projectId) {
    return (
      <PanelTab>
        <div
          className="flex flex-col items-center gap-2 py-6 text-center text-muted-foreground"
          data-testid="secrets-panel-no-project"
        >
          <Icon name="shield-keyhole" className="size-6 opacity-40" />
          <p className="text-xs min-w-0 break-words">{t('secrets.panel.noProject')}</p>
          <p className="text-[0.6875rem] min-w-0 break-words">{t('secrets.panel.instanceHint')}</p>
        </div>
      </PanelTab>
    )
  }

  return (
    <PanelTab>
      <div className="space-y-2 min-w-0" data-testid="secrets-panel">
        <div className="space-y-0.5 min-w-0">
          <h3
            className="min-w-0 break-words text-xs font-medium text-foreground"
            data-testid="secrets-panel-title"
          >
            {project
              ? t('secrets.panel.projectTitle', { name: project.name })
              : t('secrets.panel.title')}
          </h3>
          <p className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
            {t('secrets.writeOnly')}
          </p>
        </div>

        <SecretsList
          scope={{ scope: 'project', projectId }}
          items={items}
          loading={loading}
          error={error}
          canWrite={canWrite}
          emptyText={t('secrets.panel.projectEmpty')}
          testIdPrefix="secrets-panel"
        />

        {!canWrite && (
          <p
            className="text-[0.6875rem] text-muted-foreground min-w-0 break-words"
            data-testid="secrets-panel-readonly"
          >
            {t('secrets.readonlyNotice')}
          </p>
        )}

        <p className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words">
          {t('secrets.panel.instanceHint')}
        </p>
      </div>
    </PanelTab>
  )
}
