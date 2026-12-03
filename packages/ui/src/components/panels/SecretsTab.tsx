import { useEffect } from 'react'
import { useI18n } from '@/lib/i18n'
import { useActiveProject } from '@/hooks/useActiveProject'
import { canEditProjectContent } from '@/lib/projectAccess'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { Icon } from '@/components/icon/Icon'
import { SecretsList } from '@/components/vault/SecretsList'
import { PanelSection } from './PanelSection'
import { PanelTab } from './PanelTab'
import { SessionSecretsSection } from './SessionSecretsSection'

/** Instance-скоуп: список и мутации относятся к записям уровня инстанса. */
const INSTANCE_SCOPE = { scope: 'instance', projectId: null } as const

/**
 * Роли, которым сервер разрешает чтение инстанс-скоупа
 * (`packages/core/src/server/routes/secrets.ts`). Мутации — только `ADMIN`.
 */
const INSTANCE_READ_ROLES = new Set(['ADMIN', 'LEAD', 'AUDITOR'])

/**
 * PROP-145: вкладка «Секреты» правой панели — три блока-карточки в порядке
 * «Сессия → Проект → Инстанс» (решение владельца).
 *
 * Скоупы разные, и права у них разные:
 * - **сессия** — карта обфускации сессии (ADR-036): блок виден всем, содержимое
 *   решает сервер (маски — владелец/ADMIN/AUDITOR, значения — владелец/ADMIN);
 * - **проект** — секреты проекта текущего контекста (сессия → её проект,
 *   выделенный проект): чтение — участник проекта, мутации — право
 *   редактирования содержимого (инвариант 21), поэтому у `VIEWER` и `AUDITOR`
 *   кнопок нет;
 * - **инстанс** — полный список записей уровня инстанса: чтение — сквозные роли
 *   vault (`ADMIN`/`LEAD`/`AUDITOR`), мутации — только `ADMIN`.
 *
 * Значение секрета не появляется ни в одном блоке: в списках только маска
 * (`SecretsList`, write-only PROP-145), а карта сессии раскрывает лишь
 * legacy-записи и только по явному «Показать значения».
 */
export function SecretsTab() {
  const { t } = useI18n()
  const { projectId, sessionId } = useActiveProject()

  const user = useAuthStore((s) => s.user)
  const deployment = useAuthStore((s) => s.deployment)
  const project = useProjectsStore((s) =>
    projectId ? (s.projects.find((p) => p.id === projectId) ?? null) : null,
  )

  const items = useSecretsStore((s) => (projectId ? (s.items[projectId] ?? null) : null))
  const loading = useSecretsStore((s) => (projectId ? (s.loading[projectId] ?? false) : false))
  const error = useSecretsStore((s) => (projectId ? (s.error[projectId] ?? null) : null))
  const instanceItems = useSecretsStore((s) => s.items[SECRETS_INSTANCE_KEY] ?? null)
  const instanceLoading = useSecretsStore((s) => s.loading[SECRETS_INSTANCE_KEY] ?? false)
  const instanceError = useSecretsStore((s) => s.error[SECRETS_INSTANCE_KEY] ?? null)
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  // `revision` — инвалидация после мутаций: списки перечитываются, а не «залипают».
  const revision = useSecretsStore((s) => s.revision)

  const roles = user?.roles ?? []
  const canReadInstance = roles.some((role) => INSTANCE_READ_ROLES.has(role))
  const isAdmin = roles.includes('ADMIN')

  useEffect(() => {
    if (!projectId) return
    void fetchSecrets({ scope: 'project', projectId })
  }, [projectId, revision, fetchSecrets])

  // Инстанс-скоуп читаем только при праве чтения: иначе сервер ответил бы 403 и
  // блок показал бы ошибку вместо того, чтобы просто не рисоваться.
  useEffect(() => {
    if (!canReadInstance) return
    void fetchSecrets(INSTANCE_SCOPE)
  }, [canReadInstance, revision, fetchSecrets])

  // Право записи — то же, что у сервера: owner/EDITOR/LEAD/ADMIN (инвариант 21).
  const canWrite = canEditProjectContent(project, user, {
    standalone: deployment === 'standalone',
  })

  return (
    <PanelTab>
      <div className="space-y-2 min-w-0" data-testid="secrets-panel">
        <PanelSection title={t('secrets.session.title')} testId="secrets-panel-session">
          <SessionSecretsSection sessionId={sessionId} />
        </PanelSection>

        <PanelSection
          title={
            project
              ? t('secrets.panel.projectTitle', { name: project.name })
              : t('secrets.panel.title')
          }
          testId="secrets-panel-project"
          titleTestId="secrets-panel-title"
        >
          {projectId ? (
            <>
              <p className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
                {t('secrets.writeOnly')}
              </p>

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
            </>
          ) : (
            // Сессия без проекта: проектного скоупа нет — подсказываем, где
            // инстанс-записи. Блок сессии при этом работает: у него своя сессия.
            <div
              className="flex flex-col items-center gap-2 py-6 text-center text-muted-foreground"
              data-testid="secrets-panel-no-project"
            >
              <Icon name="shield-keyhole" className="size-6 opacity-40" />
              <p className="text-xs min-w-0 break-words">{t('secrets.panel.noProject')}</p>
              <p className="text-[0.6875rem] min-w-0 break-words">
                {t('secrets.panel.instanceHint')}
              </p>
            </div>
          )}
        </PanelSection>

        {canReadInstance && (
          <PanelSection title={t('secrets.panel.instanceTitle')} testId="secrets-panel-instance">
            <SecretsList
              scope={INSTANCE_SCOPE}
              items={instanceItems}
              loading={instanceLoading}
              error={instanceError}
              canWrite={isAdmin}
              emptyText={t('secrets.panel.instanceEmpty')}
              testIdPrefix="secrets-panel-instance"
            />
            <p className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words">
              {t('secrets.panel.instanceHint')}
            </p>
          </PanelSection>
        )}
      </div>
    </PanelTab>
  )
}
