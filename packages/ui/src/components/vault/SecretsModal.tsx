import { useEffect, useState } from 'react'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSecretsStore, SECRETS_INSTANCE_KEY } from '@/stores/secretsStore'
import { useI18n } from '@/lib/i18n'
import { canEditProjectContent } from '@/lib/projectAccess'
import { Icon } from '@/components/icon/Icon'
import { Dialog, DialogClose, DialogContent } from '@/components/ui/dialog'
import { Tabs } from '@/components/ui/settings'
import { SecretsList } from './SecretsList'
import { SecretsManagement } from './SecretsManagement'
import { SecretsProjects } from './SecretsProjects'

/** Вкладки модалки «Секреты» (решение владельца по дизайну UI, PROP-145). */
export const SECRETS_TABS = ['instance', 'projects', 'manage'] as const
export type SecretsTabId = (typeof SECRETS_TABS)[number]

export interface SecretsModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Вкладка при открытии (из панели проекта — `projects`). */
  initialTab?: SecretsTabId
  /** Предвыбранный проект (кнопка «Секреты проекта» в панели проекта). */
  initialProjectId?: string | null
  testId?: string
}

/**
 * PROP-145: модальное окно «Секреты» — единый раздел vault.
 *
 * Вкладки видят только сквозные роли vault — `ADMIN` и `AUDITOR`
 * («Инстанс» — `ADMIN` правит, `AUDITOR` читает; «Управление» — сводка и
 * ротация мастер-ключа `ADMIN`). `LEAD` и обычный пользователь получают
 * **плоский список секретов доступных проектов** без вкладок: сервер даёт
 * `LEAD` чтение instance-скоупа, но UI не предлагает его как рабочее место.
 *
 * Значение секрета в UI не появляется ни на одной вкладке: только `mask`
 * (write-only, PROP-145). Права записи: instance — `ADMIN`; project — право
 * редактирования содержимого проекта (`canEditProjectContent`, инвариант 21).
 */
export function SecretsModal({
  open,
  onOpenChange,
  initialTab,
  initialProjectId = null,
  testId = 'secrets-modal',
}: SecretsModalProps) {
  const { t } = useI18n()
  const user = useAuthStore((s) => s.user)
  const deployment = useAuthStore((s) => s.deployment)

  const roles = user?.roles ?? []
  const isAdmin = roles.includes('ADMIN')
  const isAuditor = roles.includes('AUDITOR')
  /** Вкладки — только сквозным ролям vault (`ADMIN`, `AUDITOR`). */
  const withTabs = isAdmin || isAuditor

  const [tab, setTab] = useState<SecretsTabId>(initialTab ?? 'instance')
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(initialProjectId)

  const projects = useProjectsStore((s) => s.projects)
  const projectsLoading = useProjectsStore((s) => s.loading)
  const loadProjects = useProjectsStore((s) => s.loadProjects)

  const instanceItems = useSecretsStore((s) => s.items[SECRETS_INSTANCE_KEY] ?? null)
  const instanceLoading = useSecretsStore((s) => s.loading[SECRETS_INSTANCE_KEY] ?? false)
  const instanceError = useSecretsStore((s) => s.error[SECRETS_INSTANCE_KEY] ?? null)
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  const revision = useSecretsStore((s) => s.revision)

  // Открытие: вкладка и предвыбранный проект приходят от точки входа (панель
  // проекта открывает «Проекты» с выбранным проектом).
  useEffect(() => {
    if (!open) return
    setTab(withTabs ? (initialTab ?? 'instance') : 'projects')
    setSelectedProjectId(initialProjectId)
  }, [open, withTabs, initialTab, initialProjectId])

  // Список проектов: он же источник выбора на вкладке «Проекты» и плоского
  // списка у пользователя без вкладок. Список — сводки с состоянием доступа,
  // чего достаточно для `canEditProjectContent`.
  useEffect(() => {
    if (!open) return
    if (projects.length === 0) void loadProjects()
  }, [open, projects.length, loadProjects])

  // Instance-скоуп читают вкладки «Инстанс» и «Управление» (ADMIN/AUDITOR).
  useEffect(() => {
    if (!open || !withTabs) return
    void fetchSecrets({ scope: 'instance', projectId: null })
  }, [open, withTabs, revision, fetchSecrets])

  const canWriteProject = (project: Parameters<typeof canEditProjectContent>[0]) =>
    canEditProjectContent(project, user, { standalone: deployment === 'standalone' })

  const tabItems = [
    { value: 'instance', label: t('secrets.tab.instance') },
    { value: 'projects', label: t('secrets.tab.projects') },
    { value: 'manage', label: t('secrets.tab.manage') },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="p-0 gap-0 max-w-3xl w-[95vw] h-[85vh] max-h-[85vh] overflow-hidden"
        aria-label={t('secrets.title')}
        data-testid={testId}
      >
        <div className="flex items-center gap-2 border-b border-border px-4 py-3 shrink-0">
          <Icon name="shield-keyhole" className="size-4 text-muted-foreground shrink-0" />
          <span className="min-w-0 truncate text-sm font-medium">{t('secrets.title')}</span>
          <div className="ml-auto shrink-0">
            <DialogClose
              className="inline-flex size-[var(--control-height)] items-center justify-center rounded-lg text-muted-foreground opacity-70 transition-colors hover:bg-interactive-hover hover:text-foreground hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring"
              aria-label={t('common.close')}
            >
              <Icon name="close" className="size-4" />
            </DialogClose>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-3">
          <p className="shrink-0 text-xs text-muted-foreground min-w-0 break-words">
            {t('secrets.writeOnly')}
          </p>

          {withTabs && (
            <div className="shrink-0">
              <Tabs
                items={tabItems}
                value={tab}
                onChange={(value) => setTab(value as SecretsTabId)}
                ariaLabel={t('secrets.title')}
              />
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
            {/* PROP-145: вкладки — ADMIN/AUDITOR; остальным плоский список проектов. */}
            {withTabs && tab === 'instance' && (
              <SecretsList
                scope={{ scope: 'instance', projectId: null }}
                items={instanceItems}
                loading={instanceLoading}
                error={instanceError}
                canWrite={isAdmin}
                testIdPrefix="secrets-instance"
              />
            )}

            {(tab === 'projects' || !withTabs) && (
              <SecretsProjects
                mode={withTabs ? 'tabs' : 'flat'}
                projects={projects}
                projectsLoading={projectsLoading}
                selectedProjectId={selectedProjectId}
                onSelectProject={setSelectedProjectId}
                canWrite={canWriteProject}
                testIdPrefix="secrets-projects"
              />
            )}

            {withTabs && tab === 'manage' && (
              <SecretsManagement
                canRotateMasterKey={isAdmin}
                items={instanceItems}
                testIdPrefix="secrets-manage"
              />
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
