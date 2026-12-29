import { useEffect, useMemo, useState } from 'react'
// Рантайм-значения — из подпути `types` (баррель тянет `config/defaults`
// с `os.cpus()` и ломает браузерный бандл — см. `SecretCard.tsx`).
import {
  VAULT_SECRET_KINDS,
  type VaultSecretKind,
  type VaultSecretMeta,
  type VaultSecretScopeRef,
} from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import {
  buildSecretCreateInput,
  type SecretFormValues,
  type SecretValuePayload,
} from '@/lib/vault/secretValidation'
import { useNotification } from '@/hooks/useNotification'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { PanelField, PanelInput, PanelSelect } from '@/components/ui/PanelControls'
import { PanelSectionEmpty } from '@/components/panels/PanelSection'
import { usePanelTabLoading } from '@/components/panels/PanelTab'
import { secretsErrorMessage, secretsScopeKey, useSecretsStore } from '@/stores/secretsStore'
import { SecretCard } from './SecretCard'
import { SecretForm } from './SecretForm'

/**
 * Клиентский фильтр списка (PROP-145, шаг 2c): поиск идёт по **имени и
 * описанию** — так секрет находится по смыслу («для чего он»), а не только по
 * точному имени. Регистр и края не важны; пустой запрос ничего не отсеивает.
 */
export function matchesSecretQuery(secret: VaultSecretMeta, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  if (secret.name.toLowerCase().includes(needle)) return true
  return (secret.description ?? '').toLowerCase().includes(needle)
}

/**
 * Фильтр по виду записи (PROP-145, фаза 5e): `all` — без отсева. Вид —
 * неизменяемый признак записи, поэтому фильтр чисто клиентский и с поиском
 * сочетается: оба условия применяются вместе.
 */
export type SecretsKindFilter = VaultSecretKind | 'all'

/** Проходит ли запись через фильтр по виду (значения не участвуют). */
export function matchesSecretKind(secret: VaultSecretMeta, kind: SecretsKindFilter): boolean {
  return kind === 'all' || secret.kind === kind
}

/**
 * Фильтр списка секретов — **одно место** для поиска и вида.
 *
 * Экспортируется, чтобы вкладка могла посчитать длину отфильтрованного
 * списка (для пагинации), не повторяя условия: сам список фильтрует через ту же
 * функцию. Поиск клиентский (по имени И описанию) — сервер умеет только точное
 * `name`/`kind`.
 */
export function filterSecrets(
  items: VaultSecretMeta[],
  query: string,
  kind: SecretsKindFilter,
): VaultSecretMeta[] {
  return items.filter(
    (item) => matchesSecretQuery(item, query) && matchesSecretKind(item, kind),
  )
}

export interface SecretsListProps {
  /** Адрес скоупа: `instance` либо проект (мутации адресуются им же). */
  scope: VaultSecretScopeRef
  /** Метаданные скоупа (`null` — ещё не читали). */
  items: VaultSecretMeta[] | null
  loading: boolean
  error: string | null
  /** Право мутаций скоупа (instance — ADMIN; project — право редактирования). */
  canWrite: boolean
  /** Текст пустого состояния. */
  emptyText?: string
  /** Подсказка пустого состояния (по умолчанию — нейтральная `secrets.emptyHint`). */
  emptyHint?: string
  testIdPrefix: string
  /**
   * Внешний поиск (вкладка «Секреты»): если задан, список использует его и не
   * рисует собственное поле поиска. Не задан — прежнее локальное поведение
   * (раздел настроек).
   */
  query?: string
  /** Внешний фильтр вида — в паре с `query`. */
  kind?: SecretsKindFilter
  /**
   * Сколько отфильтрованных карточек показывать (порция кита пагинации).
   * Не задано — все; тогда листает сам вызывающий (вкладка «Секреты» рисует
   * футер под списком и передаёт `pagination.shown`).
   */
  visibleLimit?: number
  /**
   * Управляемое состояние формы создания (кнопка «+» в заголовке секции).
   * Если не задано — прежняя внутренняя кнопка «Создать».
   */
  creating?: boolean
  onCreatingChange?: (open: boolean) => void
}

/**
 * PROP-145: список секретов одного скоупа (инстанс либо проект).
 *
 * Значения здесь нет и появиться не может: создание отправляет значение на
 * сервер, а в списке остаётся только маска. Ссылки потребителей читаются
 * пачкой — по ним блокируется удаление используемого секрета.
 *
 * Действия карточки зависят от состояния записи (ADR-151): тосты различают
 * заполнение `pending`-записи, отзыв и возврат в строй — по тому же действию
 * стора, что прислала карточка.
 *
 * Список умеет работать с внешними фильтрами и внешним открытием формы: в
 * правой панели фильтры и кнопка «+» живут в шапке вкладки, а в настройках
 * список остаётся самодостаточным (локальные поиск/вид/«Создать»).
 */
export function SecretsList({
  scope,
  items,
  loading,
  error,
  canWrite,
  emptyText,
  emptyHint,
  testIdPrefix,
  query,
  kind,
  visibleLimit,
  creating,
  onCreatingChange,
}: SecretsListProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const scopeKey = secretsScopeKey(scope)

  const refs = useSecretsStore((s) => s.refs)
  const fetchRefs = useSecretsStore((s) => s.fetchRefs)
  const createSecret = useSecretsStore((s) => s.createSecret)
  const patchSecret = useSecretsStore((s) => s.patchSecret)
  const rotateSecret = useSecretsStore((s) => s.rotateSecret)
  const deleteSecret = useSecretsStore((s) => s.deleteSecret)
  const revokeSecret = useSecretsStore((s) => s.revokeSecret)
  const restoreSecret = useSecretsStore((s) => s.restoreSecret)
  const revision = useSecretsStore((s) => s.revision)

  // Загрузка списка — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(loading && items === null)

  const [localCreating, setLocalCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  /** Локальный поиск по имени и описанию (список уже прочитан целиком). */
  const [localQuery, setLocalQuery] = useState('')
  /** Локальный фильтр по виду записи (PROP-145, фаза 5e) — рядом с поиском. */
  const [localKind, setLocalKind] = useState<SecretsKindFilter>('all')

  /** Внешние фильтры (вкладка) отключают локальные поля поиска/вида/сброса. */
  const filtersExternal = query !== undefined || kind !== undefined
  const effectiveQuery = query ?? localQuery
  const effectiveKind = kind ?? localKind

  /** Управляемое открытие формы (кнопка «+» в шапке) отключает свою кнопку. */
  const creatingControlled = creating !== undefined || onCreatingChange !== undefined
  const isCreating = creating ?? localCreating
  const setCreatingOpen = (open: boolean) => {
    if (!canWrite) return
    onCreatingChange?.(open)
    if (!creatingControlled) setLocalCreating(open)
  }

  // Внешнее закрытие формы (повторный «+»/отмена в шапке) сбрасывает ошибку.
  useEffect(() => {
    if (!isCreating) setFormError(null)
  }, [isCreating])

  // Ссылки потребителей: нужны и для показа, и для блокировки удаления.
  // Перечитываются при смене состава списка и после мутаций (`revision`).
  const ids = (items ?? []).map((item) => item.id).join(',')
  useEffect(() => {
    if (!ids) return
    for (const id of ids.split(',')) void fetchRefs(scope, id)
    // `scope` — объект; ключевые поля сравниваем строкой (устойчиво к ререндеру).
  }, [ids, scopeKey, revision, fetchRefs])

  const handleCreate = (values: SecretFormValues) => {
    // PROP-154: архивный проектный скоуп — мутации запрещены (guard в шве).
    if (!canWrite) return
    // Значение собирается по виду записи (PROP-145): `basic` — `login:password`,
    // `oauth2` — access token + отдельное поле `refresh_value`. Сборка тела одна
    // на все точки создания (`buildSecretCreateInput`).
    const input = buildSecretCreateInput(scope.scope, scope.projectId ?? null, values)
    setSaving(true)
    setFormError(null)
    void createSecret(input)
      .then(() => {
        setCreatingOpen(false)
        // Тост без значения: материал не попадает ни в уведомления, ни в лог.
        notify({ text: t('secrets.created'), type: 'success', category: 'system' })
      })
      .catch((err) => setFormError(secretsErrorMessage(err)))
      .finally(() => setSaving(false))
  }

  const handlePatch = async (item: VaultSecretMeta, patch: Parameters<typeof patchSecret>[2]) => {
    if (!canWrite) return
    await patchSecret(scope, item.id, patch)
    notify({ text: t('secrets.patched'), type: 'success', category: 'system' })
  }

  const handleRotate = async (item: VaultSecretMeta, payload: SecretValuePayload) => {
    if (!canWrite) return
    await rotateSecret(scope, item.id, payload.value, payload.refreshValue)
    // ADR-151: у `pending`-записи та же операция не «заменяет», а задаёт значение.
    notify({
      text: item.state === 'pending' ? t('secrets.toast.filled') : t('secrets.rotated'),
      type: 'success',
      category: 'system',
    })
  }

  /** Отзыв (ADR-151): обратимая остановка использования — запись остаётся. */
  const handleRevoke = async (item: VaultSecretMeta) => {
    if (!canWrite) return
    await revokeSecret(scope, item.id)
    notify({ text: t('secrets.toast.revoked'), type: 'success', category: 'system' })
  }

  /** Возврат в строй: состояние считает сервер (`active`/`expired`/`pending`). */
  const handleRestore = async (item: VaultSecretMeta) => {
    if (!canWrite) return
    await restoreSecret(scope, item.id)
    notify({ text: t('secrets.toast.restored'), type: 'success', category: 'system' })
  }

  const handleDelete = async (item: VaultSecretMeta) => {
    if (!canWrite) return
    await deleteSecret(scope, item.id)
    notify({ text: t('secrets.deleted'), type: 'success', category: 'system' })
  }

  const allItems = useMemo(() => items ?? [], [items])
  const visibleItems = useMemo(
    () => filterSecrets(allItems, effectiveQuery, effectiveKind),
    [allItems, effectiveQuery, effectiveKind],
  )
  /** Видимая порция (без `visibleLimit` — весь отфильтрованный список). */
  const shownItems =
    visibleLimit === undefined ? visibleItems : visibleItems.slice(0, visibleLimit)
  const filtersActive = effectiveQuery.trim() !== '' || effectiveKind !== 'all'

  return (
    <div className="space-y-2 min-w-0" data-testid={testIdPrefix}>
      {!creatingControlled && canWrite && (
        <div className="flex justify-end">
          <Button
            variant="outline"
            onClick={() => {
              setCreatingOpen(!isCreating)
              setFormError(null)
            }}
            data-testid={`${testIdPrefix}-add`}
          >
            <Icon name={isCreating ? 'close' : 'add'} className="size-3.5" />
            {isCreating ? t('common.cancel') : t('secrets.create')}
          </Button>
        </div>
      )}

      {/* Поиск — по имени и описанию (PROP-145, шаг 2с): поле есть всегда,
          когда есть что искать (иначе оно только загромождает пустой блок).
          С внешними фильтрами (вкладка) поля живут сверху, в шапке вкладки. */}
      {!filtersExternal && (allItems.length > 0 || localQuery !== '') && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end min-w-0">
          <PanelInput
            aria-label={t('secrets.search')}
            placeholder={t('secrets.searchPlaceholder')}
            value={localQuery}
            onChange={(e) => setLocalQuery(e.target.value)}
            data-testid="secrets-search"
            className="min-w-0 flex-1"
          />
          {/* Вид записи — второй клиентский фильтр (PROP-145, фаза 5e). */}
          <PanelField label={t('secrets.filter.kind')} className="shrink-0 min-w-0 sm:w-44">
            <PanelSelect
              value={localKind}
              onChange={(e) => setLocalKind(e.target.value as SecretsKindFilter)}
              aria-label={t('secrets.filter.kind')}
              data-testid={`${testIdPrefix}-kind-filter`}
            >
              <option value="all">{t('secrets.filter.kindAll')}</option>
              {VAULT_SECRET_KINDS.map((option) => (
                <option key={option} value={option}>
                  {t(`secrets.kind.${option}`)}
                </option>
              ))}
            </PanelSelect>
          </PanelField>
          {filtersActive && (
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={() => {
                setLocalQuery('')
                setLocalKind('all')
              }}
              data-testid={`${testIdPrefix}-filters-reset`}
            >
              {t('secrets.filter.reset')}
            </Button>
          )}
        </div>
      )}

      {isCreating && canWrite && (
        <SecretForm
          mode="create"
          saving={saving}
          error={formError}
          onSubmit={handleCreate}
          onCancel={() => {
            setCreatingOpen(false)
            setFormError(null)
          }}
          testIdPrefix={`${testIdPrefix}-create-form`}
        />
      )}

      {error && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-error`}
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
        >
          {error}
        </div>
      )}

      {items !== null && allItems.length === 0 && !isCreating && (
        <PanelSectionEmpty
          icon="shield-keyhole"
          title={emptyText ?? t('secrets.empty')}
          hint={emptyHint ?? t('secrets.emptyHint')}
          testId={`${testIdPrefix}-empty`}
        />
      )}

      {/* Ничего не нашлось по запросу — это не «секретов нет». */}
      {items !== null && allItems.length > 0 && visibleItems.length === 0 && (
        <PanelSectionEmpty
          icon="shield-keyhole"
          title={t('secrets.searchEmpty')}
          hint={t('secrets.searchEmptyHint')}
          testId={`${testIdPrefix}-no-matches`}
        />
      )}

      {items !== null && visibleItems.length > 0 && (
        <ul className="space-y-2 min-w-0" data-testid={`${testIdPrefix}-items`}>
          {shownItems.map((item) => (
            <SecretCard
              key={item.id}
              secret={item}
              refs={refs[item.id] ?? []}
              canWrite={canWrite}
              onPatch={(patch) => handlePatch(item, patch)}
              onRotate={(payload) => handleRotate(item, payload)}
              onDelete={() => handleDelete(item)}
              onRevoke={() => handleRevoke(item)}
              onRestore={() => handleRestore(item)}
              testIdPrefix={testIdPrefix}
            />
          ))}
        </ul>
      )}
    </div>
  )
}
