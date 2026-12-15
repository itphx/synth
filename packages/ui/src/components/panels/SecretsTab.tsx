import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  VAULT_SECRET_KINDS,
  type VaultSecretMeta,
} from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { useActiveProject } from '@/hooks/useActiveProject'
import { canEditProjectContent } from '@/lib/projectAccess'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { TextField } from '@/components/ui/settings'
import {
  SecretsList,
  matchesSecretKind,
  matchesSecretQuery,
  type SecretsKindFilter,
} from '@/components/vault/SecretsList'
import { PanelSectionEmpty, PanelSectionHeader } from './PanelSection'
import { PanelTab } from './PanelTab'
import { SessionSecretsSection } from './SessionSecretsSection'

/** Instance-скоуп: список и мутации относятся к записям уровня инстанса. */
const INSTANCE_SCOPE = { scope: 'instance', projectId: null } as const

/**
 * Роли, которым сервер разрешает чтение инстанс-скоупа
 * (`packages/core/src/server/routes/secrets.ts`). Мутации — только `ADMIN`.
 */
const INSTANCE_READ_ROLES = new Set(['ADMIN', 'LEAD', 'AUDITOR'])

/** Фильтр показа разделов вкладки (чипы «Все | Сессия | Проект | Инстанс»). */
type ScopeFilter = 'all' | 'session' | 'project' | 'instance'

/**
 * PROP-145: вкладка «Секреты» правой панели — три блока в порядке
 * «Сессия → Проект → Инстанс» (решение владельца).
 *
 * Сверху — общие фильтры (как в «Процессах»/«Автоматизации»/«Памяти»):
 * чипы раздела, поиск по имени/описанию, вид записи и иконочная кнопка сброса.
 * Они применяются ко всем секциям сразу; счётчики в шапках секций считаются по
 * отфильтрованным записям.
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

  // Фильтры вкладки (общие для всех секций).
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<SecretsKindFilter>('all')
  // Форма создания управляется кнопкой «+» в шапке секции.
  const [projectCreating, setProjectCreating] = useState(false)
  const [instanceCreating, setInstanceCreating] = useState(false)
  const [sessionCount, setSessionCount] = useState(0)
  const onSessionCountChange = useCallback((count: number) => setSessionCount(count), [])

  // Выбранный раздел мог исчезнуть (сменился проект/роль) — возвращаемся к «Все».
  useEffect(() => {
    if (scopeFilter === 'project' && !projectId) setScopeFilter('all')
    if (scopeFilter === 'instance' && !canReadInstance) setScopeFilter('all')
  }, [scopeFilter, projectId, canReadInstance])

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

  const filteredCount = useCallback(
    (list: VaultSecretMeta[] | null) =>
      (list ?? []).filter(
        (item) => matchesSecretQuery(item, query) && matchesSecretKind(item, kind),
      ).length,
    [query, kind],
  )
  const projectCount = useMemo(() => filteredCount(items), [filteredCount, items])
  const instanceCount = useMemo(() => filteredCount(instanceItems), [filteredCount, instanceItems])

  const scopeOptions: Array<{ key: ScopeFilter; label: string }> = [
    { key: 'all', label: t('secrets.filter.scope.all') },
    { key: 'session', label: t('secrets.filter.scope.session') },
    ...(projectId ? [{ key: 'project' as const, label: t('secrets.filter.scope.project') }] : []),
    ...(canReadInstance
      ? [{ key: 'instance' as const, label: t('secrets.filter.scope.instance') }]
      : []),
  ]

  const resetFilters = () => {
    setQuery('')
    setKind('all')
    setScopeFilter('all')
  }

  const showSession = scopeFilter === 'all' || scopeFilter === 'session'
  const showProject = scopeFilter === 'all' || scopeFilter === 'project'
  const showInstance =
    canReadInstance && (scopeFilter === 'all' || scopeFilter === 'instance')

  return (
    <PanelTab>
      <div className="space-y-2 min-w-0" data-testid="secrets-panel">
        {/* Верхние фильтры вкладки: чипы раздела + поиск/вид/сброс. */}
        <div className="space-y-2" data-testid="secrets-filters">
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={t('secrets.filter.scope')}
            data-testid="secrets-scope-filter"
          >
            {scopeOptions.map((option) => (
              <Button
                key={option.key}
                variant={scopeFilter === option.key ? 'primary' : 'outline-muted'}
                size="sm"
                aria-pressed={scopeFilter === option.key}
                onClick={() => setScopeFilter(option.key)}
                data-testid={`secrets-scope-${option.key}`}
              >
                {option.label}
              </Button>
            ))}
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <TextField
              aria-label={t('secrets.search')}
              placeholder={t('secrets.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              data-testid="secrets-search"
              containerClassName="flex-1 min-w-0"
            />
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as SecretsKindFilter)}
              aria-label={t('secrets.filter.kind')}
              data-testid="secrets-kind-filter"
              className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="all">{t('secrets.filter.kindAll')}</option>
              {VAULT_SECRET_KINDS.map((option) => (
                <option key={option} value={option}>
                  {t(`secrets.kind.${option}`)}
                </option>
              ))}
            </select>
            <Button
              variant="outline"
              size="icon"
              className="shrink-0"
              title={t('secrets.filter.reset')}
              aria-label={t('secrets.filter.reset')}
              data-testid="secrets-filters-reset"
              onClick={resetFilters}
            >
              <Icon name="refresh" className="size-3.5" />
            </Button>
          </div>
        </div>

        {showSession && (
          <section className="space-y-2" data-testid="secrets-section-session">
            <PanelSectionHeader
              title={t('secrets.session.title')}
              count={String(sessionCount)}
              testId="secrets-section-session"
            />
            <SessionSecretsSection
              sessionId={sessionId}
              onCountChange={onSessionCountChange}
            />
          </section>
        )}

        {showProject && (
          <section className="space-y-2" data-testid="secrets-section-project">
            <PanelSectionHeader
              title={
                project
                  ? t('secrets.panel.projectTitle', { name: project.name })
                  : t('secrets.panel.title')
              }
              count={String(projectId ? projectCount : 0)}
              testId="secrets-section-project"
              actions={
                projectId && canWrite ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6 shrink-0"
                    onClick={() => setProjectCreating((value) => !value)}
                    title={t('secrets.create')}
                    aria-label={t('secrets.create')}
                    data-testid="secrets-panel-add"
                  >
                    <Icon name="add" className="size-3.5" />
                  </Button>
                ) : undefined
              }
            />
            {projectId ? (
              <>
                <SecretsList
                  scope={{ scope: 'project', projectId }}
                  items={items}
                  loading={loading}
                  error={error}
                  canWrite={canWrite}
                  emptyText={t('secrets.panel.projectEmpty')}
                  emptyHint={t('secrets.panel.projectEmptyHint')}
                  testIdPrefix="secrets-panel"
                  query={query}
                  kind={kind}
                  creating={projectCreating}
                  onCreatingChange={setProjectCreating}
                />

                {!canWrite && (
                  <p
                    className="text-[0.6875rem] text-muted-foreground min-w-0 break-words"
                    data-testid="secrets-panel-readonly"
                  >
                    {t('secrets.readonlyNotice')}
                  </p>
                )}

              </>
            ) : (
              // Сессия без проекта: проектного скоупа нет — подсказываем, где
              // инстанс-записи. Блок сессии при этом работает: у него своя сессия.
              <PanelSectionEmpty
                icon="shield-keyhole"
                title={t('secrets.panel.noProject')}
                hint={t('secrets.panel.instanceHint')}
                testId="secrets-panel-no-project"
              />
            )}
          </section>
        )}

        {showInstance && (
          <section className="space-y-2" data-testid="secrets-section-instance">
            <PanelSectionHeader
              title={t('secrets.panel.instanceTitle')}
              count={String(instanceCount)}
              testId="secrets-section-instance"
              actions={
                isAdmin ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6 shrink-0"
                    onClick={() => setInstanceCreating((value) => !value)}
                    title={t('secrets.create')}
                    aria-label={t('secrets.create')}
                    data-testid="secrets-panel-instance-add"
                  >
                    <Icon name="add" className="size-3.5" />
                  </Button>
                ) : undefined
              }
            />
            <SecretsList
              scope={INSTANCE_SCOPE}
              items={instanceItems}
              loading={instanceLoading}
              error={instanceError}
              canWrite={isAdmin}
              emptyText={t('secrets.panel.instanceEmpty')}
              emptyHint={t('secrets.panel.instanceEmptyHint')}
              testIdPrefix="secrets-panel-instance"
              query={query}
              kind={kind}
              creating={instanceCreating}
              onCreatingChange={setInstanceCreating}
            />
          </section>
        )}
      </div>
    </PanelTab>
  )
}
