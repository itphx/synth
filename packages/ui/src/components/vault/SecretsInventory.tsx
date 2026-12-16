import { useEffect, useMemo, useState } from 'react'
import {
  VAULT_SECRET_KINDS,
  VAULT_SECRET_STATES,
  type VaultSecretMeta,
  type VaultSecretScope,
} from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import {
  EMPTY_INVENTORY_FILTERS,
  isAutoCapturedSecret,
  matchesInventoryFilters,
  summarizeInventory,
  type InventoryFilters,
  type InventoryKindFilter,
  type InventoryScopeFilter,
  type InventoryStateFilter,
} from '@/lib/vault/inventory'
import {
  EMPTY_INVENTORY_DATA,
  loadSecretsInventory,
  type SecretsInventoryData,
} from '@/lib/vault/inventoryData'
// Смыслы и цвета состояний — общий модуль с карточкой (ADR-151): не расходятся.
import { resolveSecretState, STATE_BADGE_CLASSES, STATE_LABEL_KEYS } from '@/lib/vault/secretState'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { Icon } from '@/components/icon/Icon'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { Button } from '@/components/ui/button'

/** Класс выпадающего списка фильтра — как у выбора вида в форме секрета. */
const FILTER_SELECT_CLASS =
  'w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring'


export interface SecretsInventoryProps {
  /**
   * Метаданные инстанс-скоупа (уже прочитаны разделом «Секреты»; `null` — ещё
   * нет). По ним считается сводка и строится список записей.
   */
  instanceItems: VaultSecretMeta[] | null
  /** Право читать `GET /maintenance/doctor` (только `ADMIN`). */
  canReadDoctor: boolean
  /** Инвалидация после мутаций (`secretsStore.revision`) — перечитать инвентарь. */
  revision: number
  testIdPrefix: string
  /**
   * Есть ли ещё страницы инстанс-списка (`pageMeta.nextOffset !== null`).
   * Список записей инвентаря листается китовым футером — чтобы не резать его
   * молча первой страницей `GET /secrets` (default 100).
   */
  instanceHasMore?: boolean
  /** Догрузка следующей страницы инстанс-списка (кит пагинации). */
  onLoadMoreInstance?: () => Promise<void>
}

/**
 * PROP-145 (фаза 5e): блок «Инвентарь» раздела «Секреты».
 *
 * Показывает **все** виды секретов, а не только заведённые вручную:
 * - клиентские фильтры по виду/скоупу/состоянию (ADR-151) и «только авто» (по
 *   уже загруженным метаданным — серверную фильтрацию не дублируем);
 * - сводку: всего, по скоупам, авто-записей, ожидающих значения и разбивку по видам;
 * - список записей обоих скоупов (имя, состояние, вид, скоуп, `id`);
 * - предупреждение doctor `secrets-inventory` (`warn`) с перечнем «должны
 *   переехать» и подсказкой `synth doctor --fix`.
 *
 * Ссылок потребителей здесь нет: «Используется в» показывает карточка
 * конкретного секрета (`SecretCard`, `GET /secrets/:id/refs`) — там ссылка стоит
 * рядом с записью, к которой относится, и не отрывается от неё отдельным блоком.
 *
 * **Значений секретов здесь нет ни в одном виде** — ни в разметке, ни в
 * подписях: только имена, виды, скоупы и `id` (публичный идентификатор записи).
 *
 * Деградация — норма: источник, недоступный роли или упавший, не роняет блок;
 * он показывает доступное и перечисляет, что прочитать не удалось.
 */
export function SecretsInventory({
  instanceItems,
  canReadDoctor,
  revision,
  testIdPrefix,
  instanceHasMore,
  onLoadMoreInstance,
}: SecretsInventoryProps) {
  const { t } = useI18n()

  const [filters, setFilters] = useState<InventoryFilters>(EMPTY_INVENTORY_FILTERS)
  const [data, setData] = useState<SecretsInventoryData>(EMPTY_INVENTORY_DATA)
  const [loading, setLoading] = useState(true)

  // Чтение инвентаря: проектные записи + предупреждение doctor.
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

  /** Страницы инстанс-списка на сервере ещё есть и их чем догрузить. */
  const hasMorePages = instanceHasMore === true && onLoadMoreInstance !== undefined
  /**
   * Кит пагинации списка записей.
   *
   * Фильтры инвентаря (вид/скоуп/состояние/«только авто») клиентские, поэтому
   * пока страницы инстанса не исчерпаны, итог отфильтрованного списка
   * неизвестен — `null` (кит рисует «все» без числа). Исчерпаны — все записи
   * обоих скоупов уже загружены, и итог равен длине отфильтрованного списка.
   */
  const pagination = usePanelPagination({
    total: hasMorePages ? null : visibleItems.length,
    loaded: visibleItems.length,
    hasMorePages,
    loadPage: onLoadMoreInstance,
    resetKey: `${revision}|${filters.kind}|${filters.scope}|${filters.state}|${filters.autoOnly}`,
  })

  const filtersActive =
    filters.kind !== 'all' || filters.scope !== 'all' || filters.state !== 'all' || filters.autoOnly

  const scopeLabel = (scope: VaultSecretScope, projectId: string | null): string => {
    if (scope === 'instance') return t('secrets.filter.scope.instance')
    const name = projectId ? data.projectNames[projectId] : ''
    return name
      ? t('secrets.inventory.projectScope', { name })
      : t('secrets.filter.scope.project')
  }

  return (
    <div className="space-y-3 min-w-0" data-testid={testIdPrefix}>
      {/* Фильтры — клиентские, по уже прочитанным метаданным. */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 min-w-0" data-testid={`${testIdPrefix}-filters`}>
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

        {/* ADR-151: состояние записи — третий клиентский фильтр (счётчик в сводке рядом). */}
        <label className="block space-y-1 min-w-0">
          <span className="block text-xs font-medium text-foreground">{t('secrets.filter.state')}</span>
          <select
            value={filters.state}
            onChange={(e) => setFilters((prev) => ({ ...prev, state: e.target.value as InventoryStateFilter }))}
            aria-label={t('secrets.filter.state')}
            data-testid={`${testIdPrefix}-filter-state`}
            className={FILTER_SELECT_CLASS}
          >
            <option value="all">{t('secrets.filter.stateAll')}</option>
            {VAULT_SECRET_STATES.map((state) => (
              <option key={state} value={state}>
                {t(`secrets.state.${state}`)}
              </option>
            ))}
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
        {/* ADR-151: сколько записей ждёт значения — их нельзя использовать. */}
        {summary.pending > 0 && (
          <p
            className="text-[0.6875rem] text-status-caution min-w-0 break-words"
            data-testid={`${testIdPrefix}-pending-summary`}
          >
            {t('secrets.inventory.pendingSummary', { count: summary.pending })}
          </p>
        )}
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
          {visibleItems.slice(0, pagination.shown).map((item) => (
            <li
              key={item.id}
              data-testid={`${testIdPrefix}-item-${item.name}`}
              className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[0.6875rem]"
            >
              <span className="min-w-0 break-words text-foreground">{item.name}</span>
              {/* ADR-151: состояние — компактно в строке записи (смысл в тексте). */}
              <span
                className={`shrink-0 rounded px-1.5 text-[0.625rem] ${STATE_BADGE_CLASSES[resolveSecretState(item.state)]}`}
                title={t(STATE_LABEL_KEYS[resolveSecretState(item.state)])}
                data-state={item.state}
                data-testid={`${testIdPrefix}-item-${item.name}-state`}
              >
                {t(STATE_LABEL_KEYS[resolveSecretState(item.state)])}
              </span>
              <span className="shrink-0 rounded bg-primary/15 px-1.5 text-[0.625rem] text-primary">
                {t(`secrets.kind.${item.kind}`)}
              </span>
              <span className="min-w-0 break-words text-muted-foreground">
                {scopeLabel(item.scope, item.projectId)}
              </span>
              {/* ADR-151: id записи (`sec_…`) — публичный идентификатор: по нему
                  секрет ссылается в API/тулах (`secretId`). Компактно, в строке
                  записи; значения рядом нет и не может быть. */}
              {item.id && (
                <span
                  className="min-w-0 break-all font-mono text-[0.6875rem] text-muted-foreground/80"
                  title={t('secrets.meta.id')}
                  data-testid={`secrets-inventory-id-${item.id}`}
                >
                  {item.id}
                </span>
              )}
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

      <PanelListFooter pagination={pagination} testId={testIdPrefix} />
    </div>
  )
}
