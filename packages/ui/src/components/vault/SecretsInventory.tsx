import { useEffect, useMemo, useState } from 'react'
import {
  VAULT_SECRET_KINDS,
  type VaultSecretMeta,
  type VaultSecretScope,
} from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import {
  EMPTY_INVENTORY_FILTERS,
  SECRET_CONSUMER_KINDS,
  buildConsumerGroups,
  isAutoCapturedSecret,
  matchesInventoryFilters,
  summarizeInventory,
  type InventoryFilters,
  type InventoryKindFilter,
  type InventoryScopeFilter,
  type SecretConsumerGroup,
  type SecretConsumerKind,
  type SecretConsumerRow,
} from '@/lib/vault/inventory'
import {
  EMPTY_INVENTORY_DATA,
  loadSecretsInventory,
  type SecretsInventoryData,
} from '@/lib/vault/inventoryData'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'

/** Класс выпадающего списка фильтра — как у выбора вида в форме секрета. */
const FILTER_SELECT_CLASS =
  'w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring'

export interface SecretsInventoryProps {
  /**
   * Метаданные инстанс-скоупа (уже прочитаны разделом «Секреты»; `null` — ещё
   * нет). По ним считаются пометки «материал в vault» и сводка.
   */
  instanceItems: VaultSecretMeta[] | null
  /** Право читать `GET /maintenance/doctor` (только `ADMIN`). */
  canReadDoctor: boolean
  /** Инвалидация после мутаций (`secretsStore.revision`) — перечитать инвентарь. */
  revision: number
  testIdPrefix: string
}

/**
 * PROP-145 (фаза 5e): блок «Инвентарь» раздела «Секреты».
 *
 * Показывает **все** виды секретов, а не только заведённые вручную:
 * - клиентские фильтры по виду/скоупу и «только авто» (по уже загруженным
 *   метаданным — серверную фильтрацию не дублируем);
 * - сводку: всего, по скоупам, авто-записей и разбивку по видам;
 * - строки-ссылки «где используется»: MCP-серверы (ссылки `auth`/`envSecrets`),
 *   SSH-ключи, провайдеры с ключом в vault, webhooks, метрики/плагин;
 * - предупреждение doctor `secrets-inventory` (`warn`) с перечнем «должны
 *   переехать» и подсказкой `synth doctor --fix`.
 *
 * **Значений секретов здесь нет ни в одном виде** — ни в разметке, ни в
 * подписях: только имена, виды, скоупы и факт покрытия vault.
 *
 * Деградация — норма: источник, недоступный роли или упавший, не роняет блок;
 * он показывает доступное и перечисляет, что прочитать не удалось.
 */
export function SecretsInventory({
  instanceItems,
  canReadDoctor,
  revision,
  testIdPrefix,
}: SecretsInventoryProps) {
  const { t } = useI18n()

  const [filters, setFilters] = useState<InventoryFilters>(EMPTY_INVENTORY_FILTERS)
  const [data, setData] = useState<SecretsInventoryData>(EMPTY_INVENTORY_DATA)
  const [loading, setLoading] = useState(true)

  // Чтение инвентаря: проектные записи + потребители + предупреждение doctor.
  // Загрузка не бросает (`loadSecretsInventory` глотает отказы источников), а
  // отменённый эффект не пишет состояние — иначе поздний ответ перебил бы новый.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void loadSecretsInventory({ canReadDoctor }).then((loaded) => {
      if (cancelled) return
      setData(loaded)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [revision, canReadDoctor])

  const allItems = useMemo(
    () => [...(instanceItems ?? []), ...data.projectItems],
    [instanceItems, data.projectItems],
  )

  const summary = useMemo(() => summarizeInventory(allItems), [allItems])

  const visibleItems = useMemo(
    () => allItems.filter((item) => matchesInventoryFilters(item, filters)),
    [allItems, filters],
  )

  // Пометки «материал в vault»: имена записей — инстанс-скоуп (SSH-ключи,
  // подписки webhooks, ключи провайдеров и токены инстанса), id — оба скоупа
  // (MCP-ссылка адресует запись по id, в том числе проектную).
  const vaultNames = useMemo(
    () =>
      new Set(
        (instanceItems ?? [])
          .filter((item) => item.scope === 'instance')
          .map((item) => item.name),
      ),
    [instanceItems],
  )
  const vaultSecretIds = useMemo(() => new Set(allItems.map((item) => item.id)), [allItems])

  const consumerGroups = useMemo(
    () =>
      buildConsumerGroups({
        vaultNames,
        vaultSecretIds,
        ...(data.sources.sshKeys !== undefined ? { sshKeys: data.sources.sshKeys } : {}),
        ...(data.sources.providers !== undefined ? { providers: data.sources.providers } : {}),
        ...(data.sources.mcp !== undefined ? { mcp: data.sources.mcp } : {}),
        ...(data.sources.webhooks !== undefined ? { webhooks: data.sources.webhooks } : {}),
        ...(data.sources.metricsToken !== undefined
          ? { metricsToken: data.sources.metricsToken }
          : {}),
      }),
    [vaultNames, vaultSecretIds, data.sources],
  )

  /** Источники, которые прочитать не удалось (роль/ошибка) — блок деградирует. */
  const unavailable = useMemo(() => {
    const missing: SecretConsumerKind[] = []
    if (data.sources.mcp === undefined) missing.push('mcp')
    if (data.sources.sshKeys === undefined) missing.push('sshKey')
    if (data.sources.providers === undefined) missing.push('provider')
    if (data.sources.webhooks === undefined) missing.push('webhook')
    return missing
  }, [data.sources])

  const filtersActive =
    filters.kind !== 'all' || filters.scope !== 'all' || filters.autoOnly

  const scopeLabel = (scope: VaultSecretScope, projectId: string | null): string => {
    if (scope === 'instance') return t('secrets.filter.scope.instance')
    const name = projectId ? data.projectNames[projectId] : ''
    return name
      ? t('secrets.inventory.projectScope', { name })
      : t('secrets.filter.scope.project')
  }

  const tagLabel = (row: SecretConsumerRow): string => {
    const parts: string[] = []
    if (row.tags && row.tags.length > 0) parts.push(row.tags.join(' · '))
    if (row.envRefs !== undefined && row.envRefs > 0) {
      parts.push(t('secrets.inventory.envRefs', { count: row.envRefs }))
    }
    if (row.tokenSource !== undefined) {
      parts.push(
        t('secrets.inventory.tokenSourceLabel', {
          source: t(`secrets.inventory.tokenSource.${row.tokenSource}`),
        }),
      )
    }
    return parts.join(' · ')
  }

  const renderGroup = (group: SecretConsumerGroup) => (
    <div
      className="space-y-1 min-w-0"
      data-testid={`${testIdPrefix}-consumer-${group.kind}`}
      key={group.kind}
    >
      <p className="text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground/70">
        {t(`secrets.inventory.consumer.${group.kind}`)} ({group.rows.length})
      </p>
      <ul className="flex min-w-0 flex-col gap-0.5">
        {group.rows.map((row) => {
          const detail = tagLabel(row)
          return (
            <li
              key={row.id}
              data-testid={`${testIdPrefix}-consumer-${group.kind}-${row.id}`}
              className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[0.6875rem]"
            >
              <span className="min-w-0 break-words text-foreground">{row.name}</span>
              {detail && <span className="min-w-0 break-words text-muted-foreground">{detail}</span>}
              <span
                className={
                  row.inVault
                    ? 'shrink-0 rounded bg-status-success/15 px-1.5 text-[0.625rem] text-status-success'
                    : 'shrink-0 rounded bg-status-warning/15 px-1.5 text-[0.625rem] text-status-warning'
                }
                data-testid={`${testIdPrefix}-consumer-${group.kind}-${row.id}-vault`}
              >
                {row.inVault ? t('secrets.inventory.inVault') : t('secrets.inventory.notInVault')}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )

  return (
    <div className="space-y-3 min-w-0" data-testid={testIdPrefix}>
      {/* Фильтры — клиентские, по уже прочитанным метаданным. */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 min-w-0" data-testid={`${testIdPrefix}-filters`}>
        <label className="block space-y-1 min-w-0">
          <span className="block text-xs font-medium text-foreground">{t('secrets.filter.kind')}</span>
          <select
            value={filters.kind}
            onChange={(e) => setFilters((prev) => ({ ...prev, kind: e.target.value as InventoryKindFilter }))}
            aria-label={t('secrets.filter.kind')}
            data-testid={`${testIdPrefix}-filter-kind`}
            className={FILTER_SELECT_CLASS}
          >
            <option value="all">{t('secrets.filter.kindAll')}</option>
            {VAULT_SECRET_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {t(`secrets.kind.${kind}`)}
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1 min-w-0">
          <span className="block text-xs font-medium text-foreground">{t('secrets.filter.scope')}</span>
          <select
            value={filters.scope}
            onChange={(e) => setFilters((prev) => ({ ...prev, scope: e.target.value as InventoryScopeFilter }))}
            aria-label={t('secrets.filter.scope')}
            data-testid={`${testIdPrefix}-filter-scope`}
            className={FILTER_SELECT_CLASS}
          >
            <option value="all">{t('secrets.filter.scopeAll')}</option>
            <option value="instance">{t('secrets.filter.scope.instance')}</option>
            <option value="project">{t('secrets.filter.scope.project')}</option>
          </select>
        </label>

        <div className="flex flex-col justify-end gap-1 min-w-0">
          <label className="flex items-center gap-1.5 min-w-0 text-xs text-foreground">
            <input
              type="checkbox"
              checked={filters.autoOnly}
              onChange={(e) => setFilters((prev) => ({ ...prev, autoOnly: e.target.checked }))}
              data-testid={`${testIdPrefix}-filter-auto`}
              className="size-3.5 shrink-0 accent-primary"
            />
            <span className="min-w-0 break-words">{t('secrets.filter.auto')}</span>
          </label>
          {filtersActive && (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={() => setFilters(EMPTY_INVENTORY_FILTERS)}
              data-testid={`${testIdPrefix}-filter-reset`}
            >
              <Icon name="close" className="size-3.5" />
              {t('secrets.filter.reset')}
            </Button>
          )}
        </div>
      </div>

      {/* Сводка: всего, по скоупам, авто и разбивка по видам. */}
      <div className="space-y-1 min-w-0" data-testid={`${testIdPrefix}-summary`}>
        <p className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
          {t('secrets.inventory.summary', {
            total: summary.total,
            instance: summary.instance,
            project: summary.project,
            auto: summary.auto,
          })}
        </p>
        {summary.byKind.length > 0 && (
          <ul className="flex min-w-0 flex-wrap gap-1" data-testid={`${testIdPrefix}-kinds`}>
            {summary.byKind.map((entry) => (
              <li
                key={entry.kind}
                data-testid={`${testIdPrefix}-kind-${entry.kind}`}
                className="rounded bg-primary/10 px-1.5 py-0.5 text-[0.625rem] text-primary"
              >
                {t(`secrets.kind.${entry.kind}`)} · {entry.count}
              </li>
            ))}
          </ul>
        )}
        {data.projectsTotal > data.projectsScanned && (
          <p
            className="text-[0.625rem] text-muted-foreground/80 min-w-0 break-words"
            data-testid={`${testIdPrefix}-projects-limited`}
          >
            {t('secrets.inventory.projectsLimited', {
              shown: data.projectsScanned,
              total: data.projectsTotal,
            })}
          </p>
        )}
      </div>

      {/* Предупреждение doctor: `warn` → часть секретов ещё живёт в файлах. */}
      {data.doctorWarn && (
        <div
          role="status"
          data-testid={`${testIdPrefix}-doctor-warn`}
          className="space-y-1 rounded-lg bg-status-warning/10 p-2 text-xs text-status-warning min-w-0"
        >
          <p className="font-medium">{t('secrets.inventory.doctorWarnTitle')}</p>
          {data.doctorWarn.detail && (
            <p className="min-w-0 break-words" data-testid={`${testIdPrefix}-doctor-warn-detail`}>
              {data.doctorWarn.detail}
            </p>
          )}
          <p className="min-w-0 break-words">{t('secrets.inventory.doctorWarnFix')}</p>
        </div>
      )}

      {/* Список записей под фильтрами — только метаданные (без значений). */}
      {loading && allItems.length === 0 && (
        <div className="py-2 text-center text-xs text-muted-foreground">{t('common.loading')}</div>
      )}

      {instanceItems === null && !loading && (
        <p
          className="text-[0.6875rem] text-muted-foreground min-w-0 break-words"
          data-testid={`${testIdPrefix}-instance-unavailable`}
        >
          {t('secrets.inventory.instanceUnavailable')}
        </p>
      )}

      {allItems.length === 0 && !loading && instanceItems !== null && (
        <p
          className="text-xs text-muted-foreground min-w-0 break-words"
          data-testid={`${testIdPrefix}-empty`}
        >
          {t('secrets.inventory.empty')}
        </p>
      )}

      {allItems.length > 0 && visibleItems.length === 0 && (
        <p
          className="text-xs text-muted-foreground min-w-0 break-words"
          data-testid={`${testIdPrefix}-filter-empty`}
        >
          {t('secrets.inventory.filterEmpty')}
        </p>
      )}

      {visibleItems.length > 0 && (
        <ul className="space-y-0.5 min-w-0" data-testid={`${testIdPrefix}-items`}>
          {visibleItems.map((item) => (
            <li
              key={item.id}
              data-testid={`${testIdPrefix}-item-${item.name}`}
              className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[0.6875rem]"
            >
              <span className="min-w-0 break-words text-foreground">{item.name}</span>
              <span className="shrink-0 rounded bg-primary/15 px-1.5 text-[0.625rem] text-primary">
                {t(`secrets.kind.${item.kind}`)}
              </span>
              <span className="min-w-0 break-words text-muted-foreground">
                {scopeLabel(item.scope, item.projectId)}
              </span>
              {isAutoCapturedSecret(item) && (
                <span
                  className="shrink-0 rounded bg-status-warning/15 px-1.5 text-[0.625rem] text-status-warning"
                  title={t('secrets.autoHint')}
                  data-testid={`${testIdPrefix}-item-${item.name}-auto`}
                >
                  {t('secrets.autoBadge')}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {/* «Где используется»: строки-ссылки на связанные ресурсы, без значений. */}
      <div className="space-y-1.5 min-w-0" data-testid={`${testIdPrefix}-consumers`}>
        <p className="text-sm font-medium text-foreground">{t('secrets.inventory.consumersTitle')}</p>
        <p className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
          {t('secrets.inventory.consumersHint')}
        </p>

        {consumerGroups.length === 0 && (
          <p
            className="text-[0.6875rem] text-muted-foreground min-w-0 break-words"
            data-testid={`${testIdPrefix}-consumers-empty`}
          >
            {t('secrets.inventory.consumersEmpty')}
          </p>
        )}

        {SECRET_CONSUMER_KINDS.map((kind) => {
          const group = consumerGroups.find((entry) => entry.kind === kind)
          return group ? renderGroup(group) : null
        })}

        {unavailable.length > 0 && (
          <p
            className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words"
            data-testid={`${testIdPrefix}-consumers-unavailable`}
          >
            {t('secrets.inventory.consumersUnavailable', {
              sources: unavailable
                .map((kind) => t(`secrets.inventory.consumer.${kind}`))
                .join(', '),
            })}
          </p>
        )}
      </div>
    </div>
  )
}
