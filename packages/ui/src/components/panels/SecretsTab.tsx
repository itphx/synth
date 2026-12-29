import { useCallback, useEffect, useMemo, useState } from 'react'
// `flushSync` — чтобы цикл догрузки кита пагинации увидел новую длину списка в
// props (стор обновляется вне React; см. `loadNextProjectPage`).
import { flushSync } from 'react-dom'
import { VAULT_SECRET_KINDS } from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { useActiveProject } from '@/hooks/useActiveProject'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { canEditProjectContent } from '@/lib/projectAccess'
import { isArchived } from '@/lib/archive'
import { ArchiveReadOnlyBanner } from '@/components/ui/ArchiveReadOnlyBanner'
import { useAuthStore } from '@/stores/authStore'
import { useProjectsStore } from '@/stores/projectsStore'
import {
  SECRETS_INSTANCE_KEY,
  useSecretsStore,
  type SecretsPageMeta,
} from '@/stores/secretsStore'
import {
  PanelAddButton,
  PanelChip,
  PanelChipGroup,
  PanelFilterRow,
  PanelFilters,
  PanelIconButton,
  PanelInput,
  PanelSelect,
} from '@/components/ui/PanelControls'
import {
  SecretsList,
  filterSecrets,
  type SecretsKindFilter,
} from '@/components/vault/SecretsList'
import { PanelListFooter } from './PanelListFooter'
import { PanelSection, PanelSectionEmpty } from './PanelSection'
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
  const pageMeta = useSecretsStore((s) => s.pageMeta)
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  const loadMoreSecrets = useSecretsStore((s) => s.loadMoreSecrets)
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
  // PROP-154: архивный проект — проектный скоуп только для чтения; инстансный
  // скоуп архивом проекта не блокируется.
  const archived = isArchived(project)
  const canWriteByRole = canEditProjectContent(project, user, {
    standalone: deployment === 'standalone',
  })
  const canWrite = canWriteByRole && !archived

  /** Кнопка «+» проектного блока: в архиве не открывает форму. */
  const toggleProjectCreating = () => {
    if (!canWrite) return
    setProjectCreating((value) => !value)
  }

  // Фильтры списка (поиск по имени/описанию и вид) — клиентские: список
  // фильтрует через `filterSecrets`, вкладка той же функцией считает длину
  // отфильтрованного (для пагинации и счётчиков). Условия не дублируются.
  const filtersActive = query.trim() !== '' || kind !== 'all'
  const projectFiltered = useMemo(
    () => filterSecrets(items ?? [], query, kind),
    [items, query, kind],
  )
  const instanceFiltered = useMemo(
    () => filterSecrets(instanceItems ?? [], query, kind),
    [instanceItems, query, kind],
  )

  const projectPage: SecretsPageMeta | undefined = projectId ? pageMeta?.[projectId] : undefined
  const instancePage: SecretsPageMeta | undefined = pageMeta?.[SECRETS_INSTANCE_KEY]

  /** Догрузка страницы списка проекта для кита пагинации. */
  const loadNextProjectPage = useCallback(async () => {
    if (!projectId) return
    await loadMoreSecrets({ scope: 'project', projectId })
    // `flushSync` — чтобы `loaded` в props обновился до резолва промиса
    // (цикл догрузки хука читает props, а не состояние изнутри).
    flushSync(() => undefined)
  }, [loadMoreSecrets, projectId])

  /** Догрузка страницы списка инстанса для кита пагинации. */
  const loadNextInstancePage = useCallback(async () => {
    await loadMoreSecrets(INSTANCE_SCOPE)
    flushSync(() => undefined)
  }, [loadMoreSecrets])

  /**
   * Итог для кита пагинации.
   *
   * Фильтр клиентский (сервер умеет только точное `name`/`kind`), поэтому при
   * активном фильтре итог отфильтрованного списка неизвестен — передаём `null`
   * (кит рисует «все» без числа). Когда страницы исчерпаны, длина загруженного
   * и есть итог.
   */
  const paginationTotal = (
    page: SecretsPageMeta | undefined,
    filteredLen: number,
  ): number | null => {
    if (filtersActive) return page && page.nextOffset !== null ? null : filteredLen
    return page ? Math.max(page.total, filteredLen) : filteredLen
  }

  const projectResetKey = `${projectId ?? ''}|${query}|${kind}`
  const instanceResetKey = `${query}|${kind}`

  const projectPagination = usePanelPagination({
    total: paginationTotal(projectPage, projectFiltered.length),
    loaded: projectFiltered.length,
    hasMorePages: projectPage !== undefined && projectPage.nextOffset !== null,
    loadPage: loadNextProjectPage,
    resetKey: projectResetKey,
  })
  const instancePagination = usePanelPagination({
    total: paginationTotal(instancePage, instanceFiltered.length),
    loaded: instanceFiltered.length,
    hasMorePages: instancePage !== undefined && instancePage.nextOffset !== null,
    loadPage: loadNextInstancePage,
    resetKey: instanceResetKey,
  })

  /**
   * Счётчики секций: серверный итог скоупа (без клиентского фильтра); при
   * активном фильтре — длина отфильтрованного загруженного (как было ранее).
   */
  const projectCount = filtersActive
    ? projectFiltered.length
    : Math.max(projectPage?.total ?? 0, projectFiltered.length)
  const instanceCount = filtersActive
    ? instanceFiltered.length
    : Math.max(instancePage?.total ?? 0, instanceFiltered.length)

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
      {archived && showProject && <ArchiveReadOnlyBanner kind="project" />}
      <div className="min-w-0 space-y-4" data-testid="secrets-panel">
        {/* Верхние фильтры вкладки: чипы раздела + поиск/вид/сброс. */}
        <PanelFilters testId="secrets-filters">
          <PanelChipGroup ariaLabel={t('secrets.filter.scope')} testId="secrets-scope-filter">
            {scopeOptions.map((option) => (
              <PanelChip
                key={option.key}
                active={scopeFilter === option.key}
                onClick={() => setScopeFilter(option.key)}
                testId={`secrets-scope-${option.key}`}
              >
                {option.label}
              </PanelChip>
            ))}
          </PanelChipGroup>

          <PanelFilterRow>
            <PanelInput
              aria-label={t('secrets.search')}
              placeholder={t('secrets.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              data-testid="secrets-search"
              className="flex-1"
            />
            <PanelSelect
              value={kind}
              onChange={(e) => setKind(e.target.value as SecretsKindFilter)}
              aria-label={t('secrets.filter.kind')}
              data-testid="secrets-kind-filter"
              className="flex-1"
            >
              <option value="all">{t('secrets.filter.kindAll')}</option>
              {VAULT_SECRET_KINDS.map((option) => (
                <option key={option} value={option}>
                  {t(`secrets.kind.${option}`)}
                </option>
              ))}
            </PanelSelect>
            <PanelIconButton
              icon="refresh"
              label={t('secrets.filter.reset')}
              onClick={resetFilters}
              testId="secrets-filters-reset"
            />
          </PanelFilterRow>
        </PanelFilters>

        {showSession && (
          <PanelSection
            title={t('secrets.session.title')}
            count={String(sessionCount)}
            testId="secrets-section-session"
          >
            <SessionSecretsSection
              sessionId={sessionId}
              onCountChange={onSessionCountChange}
            />
          </PanelSection>
        )}

        {showProject && (
          <PanelSection
            title={
              project
                ? t('secrets.panel.projectTitle', { name: project.name })
                : t('secrets.panel.title')
            }
            count={String(projectId ? projectCount : 0)}
            testId="secrets-section-project"
            actions={
              projectId && canWrite ? (
                <PanelAddButton
                  label={t('secrets.create')}
                  onClick={toggleProjectCreating}
                  testId="secrets-panel-add"
                />
              ) : undefined
            }
          >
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
                  visibleLimit={projectPagination.shown}
                  creating={projectCreating}
                  onCreatingChange={setProjectCreating}
                />

                {!canWriteByRole && (
                  <p
                    className="text-[0.6875rem] text-muted-foreground min-w-0 break-words"
                    data-testid="secrets-panel-readonly"
                  >
                    {t('secrets.readonlyNotice')}
                  </p>
                )}

                <PanelListFooter pagination={projectPagination} testId="secrets-project" />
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
          </PanelSection>
        )}

        {showInstance && (
          <PanelSection
            title={t('secrets.panel.instanceTitle')}
            count={String(instanceCount)}
            testId="secrets-section-instance"
            actions={
              isAdmin ? (
                <PanelAddButton
                  label={t('secrets.create')}
                  onClick={() => setInstanceCreating((value) => !value)}
                  testId="secrets-panel-instance-add"
                />
              ) : undefined
            }
          >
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
              visibleLimit={instancePagination.shown}
              creating={instanceCreating}
              onCreatingChange={setInstanceCreating}
            />
            <PanelListFooter pagination={instancePagination} testId="secrets-instance" />
          </PanelSection>
        )}
      </div>
    </PanelTab>
  )
}
