// «Лимиты и бюджеты» — лимиты расхода по пользователю/проекту за календарный
// период (день/месяц UTC).
//
// Устройство — по образцу «Ограничений запросов» (`RequestLimitsSettings`):
// `GET/PUT/DELETE /api/v2/settings/budgets`, черновик формы, источник
// (`source`), env-фиксация (`envLocked` блокирует поля) и общий ряд действий.
// Отличие — набор правил вместо одного числа, поэтому здесь две части:
// дефолты (по типу владельца) и переопределения (по id), плюс read-only панель
// текущего расхода (`BudgetUsagePanel`).
//
// Семантика (её же объясняют подсказки в форме): лимит — в одной валюте, расход
// в другой валюте не смешивается; `soft` — текущий ход доигрывается, `hard` —
// новые запросы отклоняются (`429 BUDGET_EXHAUSTED`); `ADMIN`/`LEAD` по
// умолчанию вне лимита.

import { useCallback, useEffect, useMemo, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useNotification } from '@/hooks/useNotification'
import { useUsersDirectory } from '@/hooks/useUsersDirectory'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { SettingsActions, SettingsPanel, SettingsSection } from '@/components/ui/settings'
import { budgetsApi, type BudgetsSettings, type BudgetsSource } from '@/lib/api/budgets'
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { BudgetOverridesSection } from './BudgetOverridesSection'
import { BudgetRuleEditor } from './BudgetRuleEditor'
import { BudgetUsagePanel } from './BudgetUsagePanel'
import type { BudgetIdOption } from './BudgetIdField'
import {
  budgetsDraftDirty,
  fromBudgetsDraft,
  toBudgetsDraft,
  validateRuleDraft,
  type BudgetsDraft,
  type BudgetRuleDraft,
} from './budget-draft'

const BADGE = 'rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

const SOURCE_BADGE_CLASS: Record<BudgetsSource, string> = {
  env: 'bg-status-warning/15 text-status-warning',
  runtime: 'bg-primary/15 text-primary',
  config: 'bg-muted text-muted-foreground',
  default: 'bg-muted text-muted-foreground',
}

const statusOf = (err: unknown): number | undefined =>
  typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined

/** Пустой черновик набора: дефолтов нет, переопределений нет. */
function emptyDraft(): BudgetsDraft {
  return toBudgetsDraft({})
}

/**
 * Раздел «Лимиты и бюджеты» (ADMIN): дефолтные правила, переопределения по
 * пользователям/проектам и снимок текущего расхода. Мутации — ADMIN (guard
 * сервера); панель расхода читается независимо от блокировки формы.
 */
export function BudgetSettings() {
  const { t } = useI18n()
  const { notify } = useNotification()

  const [info, setInfo] = useState<BudgetsSettings | null>(null)
  const [draft, setDraft] = useState<BudgetsDraft>(emptyDraft)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [envConflict, setEnvConflict] = useState(false)

  // Каталоги для выбора id владельцев. Пользователей спрашиваем только при
  // объявленной фиче `features.users` (в standalone эндпоинта нет); проекты —
  // из общего стора, он же питает дерево.
  const features = useInstanceCapabilitiesStore((s) => s.capabilities?.features)
  const directory = useUsersDirectory(features?.users === true, { limit: 200 })
  const projects = useProjectsStore((s) => s.projects)

  useEffect(() => {
    void useProjectsStore.getState().loadProjects()
  }, [])

  const userItems = useMemo<BudgetIdOption[]>(
    () =>
      directory.users.map((user) => ({
        value: user.id,
        label: user.display_name || user.username,
      })),
    [directory.users],
  )
  const projectItems = useMemo<BudgetIdOption[]>(
    () => projects.map((project) => ({ value: project.id, label: project.name })),
    [projects],
  )

  const apply = useCallback((next: BudgetsSettings) => {
    setInfo(next)
    setDraft(toBudgetsDraft(next.value))
    setEnvConflict(next.envLocked === true || next.source === 'env')
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      apply(await budgetsApi.getBudgets())
    } catch (err) {
      setLoadError(
        err instanceof Error && err.message
          ? err.message
          : t('settings.budgets.loadError'),
      )
    } finally {
      setLoading(false)
    }
  }, [apply, t])

  useEffect(() => {
    void load()
  }, [load])

  const source: BudgetsSource = info?.source ?? 'default'
  const locked = envConflict || info?.envLocked === true || source === 'env'
  const canReset = source === 'runtime' && !locked

  const userErrors = validateRuleDraft(draft.user)
  const projectErrors = validateRuleDraft(draft.project)
  const defaultsValid =
    Object.keys(userErrors).length === 0 && Object.keys(projectErrors).length === 0
  const dirty = info !== null && budgetsDraftDirty(draft, info.value)

  const handleSave = useCallback(async () => {
    if (!info || saving || locked || !dirty || !defaultsValid) return
    setSaving(true)
    setActionError(null)
    try {
      apply(await budgetsApi.saveBudgets(fromBudgetsDraft(draft)))
      notify({ text: t('settings.budgets.saved'), type: 'success', category: 'system' })
    } catch (err) {
      if (statusOf(err) === 409) {
        setEnvConflict(true)
        setActionError(t('settings.budgets.conflict'))
      } else {
        setActionError(
          t('settings.budgets.saveError', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
        )
      }
    } finally {
      setSaving(false)
    }
  }, [apply, defaultsValid, dirty, draft, info, locked, notify, saving, t])

  const handleReset = useCallback(async () => {
    if (saving || locked) return
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('settings.confirm.resetMessage', { name: t('settings.category.budgets') }),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    setSaving(true)
    setActionError(null)
    try {
      apply(await budgetsApi.resetBudgets())
      notify({ text: t('settings.budgets.resetDone'), type: 'success', category: 'system' })
    } catch (err) {
      setActionError(
        t('settings.budgets.resetError', {
          error: err instanceof Error ? err.message : t('common.error'),
        }),
      )
    } finally {
      setSaving(false)
    }
  }, [apply, locked, notify, saving, t])

  /** Правка одного дефолта (пользователь/проект). */
  const patchDefault = (scope: 'user' | 'project', rule: BudgetRuleDraft) => {
    setDraft((prev) => ({ ...prev, [scope]: rule }))
  }

  return (
    <SettingsPanel
      title={t('settings.category.budgets')}
      description={t('settings.budgets.description')}
      meta={
        info ? (
          <div className="flex flex-wrap items-center gap-1.5 min-w-0" data-testid="budgets-badges">
            <span
              data-testid="budgets-source-badge"
              className={cn(BADGE, SOURCE_BADGE_CLASS[source])}
            >
              {t(`settings.budgets.source.${source}`)}
            </span>
            {dirty && (
              <span
                data-testid="budgets-unsaved-badge"
                className={cn(BADGE, 'bg-status-warning/15 text-status-warning')}
              >
                {t('settings.budgets.unsaved')}
              </span>
            )}
          </div>
        ) : undefined
      }
    >
      {loadError && (
        <div
          role="alert"
          data-testid="budgets-load-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0"
        >
          <span className="min-w-0 break-words">{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
            {t('settings.budgets.retry')}
          </Button>
        </div>
      )}

      {loading && !info && (
        <div className="py-3 text-center text-xs text-muted-foreground" data-testid="budgets-loading">
          {t('common.loading')}
        </div>
      )}

      {info && (
        <>
          {locked && (
            <div
              role="status"
              data-testid="budgets-env-banner"
              className="flex items-start gap-2 rounded-lg bg-status-warning/10 p-3 text-xs text-status-warning min-w-0"
            >
              <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{t('settings.budgets.envBanner')}</span>
            </div>
          )}

          <SettingsSection
            id="budgets-default-user"
            title={t('settings.budgets.defaults.user.title')}
            description={t('settings.budgets.defaults.user.description')}
            tooltip={t('settings.help.budgets.defaults')}
          >
            <BudgetRuleEditor
              value={draft.user}
              onChange={(rule) => patchDefault('user', rule)}
              disabled={locked || saving}
              errors={userErrors}
              testIdPrefix="budgets-default-user"
            />
          </SettingsSection>

          <SettingsSection
            id="budgets-default-project"
            title={t('settings.budgets.defaults.project.title')}
            description={t('settings.budgets.defaults.project.description')}
          >
            <BudgetRuleEditor
              value={draft.project}
              onChange={(rule) => patchDefault('project', rule)}
              disabled={locked || saving}
              errors={projectErrors}
              testIdPrefix="budgets-default-project"
            />
          </SettingsSection>

          <BudgetOverridesSection
            sectionId="budgets-users"
            title={t('settings.budgets.overrides.users.title')}
            description={t('settings.budgets.overrides.users.description')}
            entries={draft.users}
            onChange={(users) => setDraft((prev) => ({ ...prev, users }))}
            disabled={locked || saving}
            items={userItems}
            idLabel={t('settings.budgets.overrides.userId')}
            testIdPrefix="budgets-users"
          />

          <BudgetOverridesSection
            sectionId="budgets-projects"
            title={t('settings.budgets.overrides.projects.title')}
            description={t('settings.budgets.overrides.projects.description')}
            entries={draft.projects}
            onChange={(projectsNext) => setDraft((prev) => ({ ...prev, projects: projectsNext }))}
            disabled={locked || saving}
            items={projectItems}
            idLabel={t('settings.budgets.overrides.projectId')}
            testIdPrefix="budgets-projects"
          />

          {actionError && (
            <div
              role="alert"
              data-testid="budgets-action-error"
              className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0 break-words"
            >
              {actionError}
            </div>
          )}

          <SettingsActions
            onSave={() => void handleSave()}
            onReset={canReset ? () => void handleReset() : undefined}
            saveDisabled={!dirty || locked || saving || !defaultsValid}
            resetDisabled={saving}
            resetLabel={t('settings.budgets.reset')}
            saveTestId="budgets-save"
            resetTestId="budgets-reset"
          />
        </>
      )}

      {/* Снимок расхода — read-only и не зависит от блокировки формы. */}
      <BudgetUsagePanel userItems={userItems} projectItems={projectItems} />
    </SettingsPanel>
  )
}
