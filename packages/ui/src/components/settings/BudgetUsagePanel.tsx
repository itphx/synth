// Панель «Сейчас израсходовано» — снимок расхода за текущий календарный период
// (день/месяц UTC) по выбранному пользователю и/или проекту.
//
// Семантика контракта, которую панель обязана показать честно:
//  - лимит задан в **одной** валюте; расход в другой валюте с ним не смешивается
//    (`costByCurrency`), поэтому «остаток» считается только в валюте лимита, а
//    прочие валюты идут отдельной строкой;
//  - автоопроса нет — расход читается по кнопке «Обновить» (это диагностика,
//    а не живой индикатор; лишние запросы к серверу на каждую секунду не нужны).

import { useCallback, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { formatMoney } from '@/lib/currency'
import { formatTokens } from '@/lib/formatStats'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { SettingsSection } from '@/components/ui/settings'
import { synthApi, type BudgetExceeded, type BudgetUsage, type BudgetUsageEntry } from '@/lib/api/synthApi'
import { BudgetIdField, type BudgetIdOption } from './BudgetIdField'

const BADGE = 'rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

/** Тон статуса исчерпания: в норме — нейтрально, мягкий — предупреждение, жёсткий — отказ. */
const EXCEEDED_CLASS: Record<BudgetExceeded, string> = {
  none: 'bg-muted text-muted-foreground',
  soft: 'bg-status-warning/15 text-status-warning',
  hard: 'bg-destructive/15 text-destructive',
}

export interface BudgetUsagePanelProps {
  /** Пункты каталога пользователей (пусто — только ручной ввод id). */
  userItems?: ReadonlyArray<BudgetIdOption>
  /** Пункты каталога проектов (пусто — только ручной ввод id). */
  projectItems?: ReadonlyArray<BudgetIdOption>
  /** Предзаполненный пользователь (например, из открытого раздела). */
  initialUserId?: string
  initialProjectId?: string
}

/**
 * Остаток по денежному лимиту в его валюте.
 *
 * `undefined` — денежного лимита нет. Расход в валюте лимита берётся из
 * `costByCurrency`; значения в других валютах в остаток не попадают.
 */
export function budgetRemaining(entry: BudgetUsageEntry): number | undefined {
  const limit = entry.limitCost
  if (!limit) return undefined
  const used = entry.costByCurrency[limit.currency] ?? 0
  return limit.amount - used
}

/** Валюты расхода, не совпадающие с валютой лимита (не смешиваются с остатком). */
export function foreignCurrencies(entry: BudgetUsageEntry): Array<[string, number]> {
  const limitCurrency = entry.limitCost?.currency
  return Object.entries(entry.costByCurrency).filter(([currency]) => currency !== limitCurrency)
}

/** Карточка расхода одного владельца: статус, валюты, токены, остаток. */
function UsageCard({
  entry,
  title,
  testId,
}: {
  entry: BudgetUsageEntry
  title: string
  testId: string
}) {
  const { t, locale } = useI18n()
  const limit = entry.limitCost
  const remaining = budgetRemaining(entry)
  const others = foreignCurrencies(entry)
  const costEntries = Object.entries(entry.costByCurrency)

  return (
    <div
      className="rounded-lg border border-border/60 bg-background p-3 space-y-2 min-w-0"
      data-testid={testId}
      data-exceeded={entry.exceeded}
    >
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <span className="text-sm font-medium text-foreground min-w-0 break-words">{title}</span>
        <span className={cn(BADGE, 'bg-muted text-muted-foreground')}>
          {t(`settings.budgets.usage.period.${entry.period}`)}
        </span>
        <span
          className={cn(BADGE, EXCEEDED_CLASS[entry.exceeded])}
          data-testid={`${testId}-exceeded`}
        >
          {t(`settings.budgets.usage.exceeded.${entry.exceeded}`)}
        </span>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs min-w-0">
        <dt className="text-muted-foreground">{t('settings.budgets.usage.cost')}</dt>
        <dd className="min-w-0 break-words text-foreground" data-testid={`${testId}-cost`}>
          {costEntries.length === 0
            ? t('settings.budgets.usage.noSpend')
            : costEntries.map(([currency, value]) => formatMoney(value, currency, { locale })).join(' · ')}
        </dd>

        <dt className="text-muted-foreground">{t('settings.budgets.usage.tokens')}</dt>
        <dd className="min-w-0 break-words text-foreground" data-testid={`${testId}-tokens`}>
          {formatTokens(entry.tokens)}
          {entry.limitTokens !== undefined && (
            <span className="text-muted-foreground">
              {' / '}
              {formatTokens(entry.limitTokens)}
            </span>
          )}
        </dd>

        <dt className="text-muted-foreground">{t('settings.budgets.usage.limit')}</dt>
        <dd className="min-w-0 break-words text-foreground" data-testid={`${testId}-limit`}>
          {limit ? formatMoney(limit.amount, limit.currency, { locale }) : t('settings.budgets.usage.noLimit')}
        </dd>

        <dt className="text-muted-foreground">{t('settings.budgets.usage.remaining')}</dt>
        {/* Остаток — только в валюте лимита: расход в другой валюте его не меняет. */}
        <dd
          className={cn(
            'min-w-0 break-words',
            remaining === undefined
              ? 'text-muted-foreground'
              : remaining < 0
                ? 'text-destructive'
                : 'text-foreground',
          )}
          data-testid={`${testId}-remaining`}
        >
          {remaining === undefined || !limit
            ? t('settings.budgets.usage.noLimit')
            : formatMoney(remaining, limit.currency, { locale })}
        </dd>

        {others.length > 0 && (
          <>
            <dt className="text-muted-foreground">{t('settings.budgets.usage.otherCurrencies')}</dt>
            <dd className="min-w-0 break-words text-muted-foreground" data-testid={`${testId}-other`}>
              {others.map(([currency, value]) => formatMoney(value, currency, { locale })).join(' · ')}
            </dd>
          </>
        )}
      </dl>
    </div>
  )
}

/** Панель текущего расхода: выбор владельцев и снимок по кнопке «Обновить». */
export function BudgetUsagePanel({
  userItems,
  projectItems,
  initialUserId = '',
  initialProjectId = '',
}: BudgetUsagePanelProps) {
  const { t } = useI18n()
  const [userId, setUserId] = useState(initialUserId)
  const [projectId, setProjectId] = useState(initialProjectId)
  const [usage, setUsage] = useState<BudgetUsage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Что именно показано: подписи карточек не должны «уезжать» при правке полей. */
  const [shown, setShown] = useState<{ userId: string; projectId: string }>({ userId: '', projectId: '' })

  const uid = userId.trim()
  const pid = projectId.trim()
  const canRefresh = !loading && (uid !== '' || pid !== '')

  const refresh = useCallback(async () => {
    const nextUserId = userId.trim()
    const nextProjectId = projectId.trim()
    if (nextUserId === '' && nextProjectId === '') {
      setUsage(null)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const next = await synthApi.getBudgetUsage({
        ...(nextUserId ? { userId: nextUserId } : {}),
        ...(nextProjectId ? { projectId: nextProjectId } : {}),
      })
      setUsage(next)
      setShown({ userId: nextUserId, projectId: nextProjectId })
    } catch {
      setError(t('settings.budgets.usage.loadError'))
    } finally {
      setLoading(false)
    }
  }, [projectId, t, userId])

  const labelFor = (id: string, items: ReadonlyArray<BudgetIdOption> | undefined) =>
    items?.find((item) => item.value === id)?.label ?? id

  const hasUsage = usage !== null && (usage.user !== null || usage.project !== null)

  return (
    <SettingsSection
      id="budgets-usage"
      title={t('settings.budgets.usage.title')}
      description={t('settings.budgets.usage.description')}
      tooltip={t('settings.help.budgets.usage')}
    >
      <div className="grid gap-3 sm:grid-cols-2 min-w-0">
        <BudgetIdField
          label={t('settings.budgets.usage.user')}
          value={userId}
          onChange={setUserId}
          items={userItems}
          testId="budgets-usage-user-id"
        />
        <BudgetIdField
          label={t('settings.budgets.usage.project')}
          value={projectId}
          onChange={setProjectId}
          items={projectItems}
          testId="budgets-usage-project-id"
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void refresh()}
          disabled={!canRefresh}
          aria-busy={loading}
          data-testid="budgets-usage-refresh"
        >
          <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
          {t('settings.budgets.usage.refresh')}
        </Button>
        {loading && (
          <span className="text-xs text-muted-foreground" role="status">
            {t('common.loading')}
          </span>
        )}
      </div>

      {error && (
        <div
          role="alert"
          data-testid="budgets-usage-error"
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0 break-words"
        >
          {error}
        </div>
      )}

      <div aria-busy={loading} className="space-y-2 min-w-0">
        {usage !== null && !hasUsage && (
          <p className="text-xs text-muted-foreground min-w-0" data-testid="budgets-usage-empty">
            {t('settings.budgets.usage.noData')}
          </p>
        )}
        {usage && hasUsage && (
          <div className="grid gap-3 sm:grid-cols-2 min-w-0">
            {usage.user && (
              <UsageCard
                entry={usage.user}
                title={labelFor(shown.userId, userItems)}
                testId="budgets-usage-user-card"
              />
            )}
            {usage.project && (
              <UsageCard
                entry={usage.project}
                title={labelFor(shown.projectId, projectItems)}
                testId="budgets-usage-project-card"
              />
            )}
          </div>
        )}
      </div>
    </SettingsSection>
  )
}
