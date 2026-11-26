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
import { TextField } from '@/components/ui/settings'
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
  testIdPrefix: string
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
 */
export function SecretsList({
  scope,
  items,
  loading,
  error,
  canWrite,
  emptyText,
  testIdPrefix,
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

  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  /** Поиск по имени и описанию (клиентский: список уже прочитан целиком). */
  const [query, setQuery] = useState('')
  /** Фильтр по виду записи (PROP-145, фаза 5e) — рядом с поиском. */
  const [kind, setKind] = useState<SecretsKindFilter>('all')

  // Ссылки потребителей: нужны и для показа, и для блокировки удаления.
  // Перечитываются при смене состава списка и после мутаций (`revision`).
  const ids = (items ?? []).map((item) => item.id).join(',')
  useEffect(() => {
    if (!ids) return
    for (const id of ids.split(',')) void fetchRefs(scope, id)
    // `scope` — объект; ключевые поля сравниваем строкой (устойчиво к ререндеру).
  }, [ids, scopeKey, revision, fetchRefs])

  const handleCreate = (values: SecretFormValues) => {
    // Значение собирается по виду записи (PROP-145): `basic` — `login:password`,
    // `oauth2` — access token + отдельное поле `refresh_value`. Сборка тела одна
    // на все точки создания (`buildSecretCreateInput`).
    const input = buildSecretCreateInput(scope.scope, scope.projectId ?? null, values)
    setSaving(true)
    setFormError(null)
    void createSecret(input)
      .then(() => {
        setCreating(false)
        // Тост без значения: материал не попадает ни в уведомления, ни в лог.
        notify({ text: t('secrets.created'), type: 'success', category: 'system' })
      })
      .catch((err) => setFormError(secretsErrorMessage(err)))
      .finally(() => setSaving(false))
  }

  const handlePatch = async (item: VaultSecretMeta, patch: Parameters<typeof patchSecret>[2]) => {
    await patchSecret(scope, item.id, patch)
    notify({ text: t('secrets.patched'), type: 'success', category: 'system' })
  }

  const handleRotate = async (item: VaultSecretMeta, payload: SecretValuePayload) => {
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
    await revokeSecret(scope, item.id)
    notify({ text: t('secrets.toast.revoked'), type: 'success', category: 'system' })
  }

  /** Возврат в строй: состояние считает сервер (`active`/`expired`/`pending`). */
  const handleRestore = async (item: VaultSecretMeta) => {
    await restoreSecret(scope, item.id)
    notify({ text: t('secrets.toast.restored'), type: 'success', category: 'system' })
  }

  const handleDelete = async (item: VaultSecretMeta) => {
    await deleteSecret(scope, item.id)
    notify({ text: t('secrets.deleted'), type: 'success', category: 'system' })
  }

  const allItems = useMemo(() => items ?? [], [items])
  const visibleItems = useMemo(
    () =>
      allItems.filter(
        (item) => matchesSecretQuery(item, query) && matchesSecretKind(item, kind),
      ),
    [allItems, query, kind],
  )
  const filtersActive = query.trim() !== '' || kind !== 'all'

  return (
    <div className="space-y-2 min-w-0" data-testid={testIdPrefix}>
      {canWrite && (
        <div className="flex justify-end">
          <Button
            variant="outline"
            onClick={() => {
              setCreating((v) => !v)
              setFormError(null)
            }}
            data-testid={`${testIdPrefix}-add`}
          >
            <Icon name={creating ? 'close' : 'add'} className="size-3.5" />
            {creating ? t('common.cancel') : t('secrets.create')}
          </Button>
        </div>
      )}

      {/* Поиск — по имени и описанию (PROP-145, шаг 2с): поле есть всегда,
          когда есть что искать (иначе оно только загромождает пустой блок). */}
      {(allItems.length > 0 || query !== '') && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end min-w-0">
          <TextField
            aria-label={t('secrets.search')}
            placeholder={t('secrets.searchPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            data-testid="secrets-search"
            containerClassName="min-w-0 flex-1"
          />
          {/* Вид записи — второй клиентский фильтр (PROP-145, фаза 5e). */}
          <label className="block shrink-0 space-y-1 min-w-0 sm:w-44">
            <span className="block text-xs font-medium text-foreground">
              {t('secrets.filter.kind')}
            </span>
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as SecretsKindFilter)}
              aria-label={t('secrets.filter.kind')}
              data-testid={`${testIdPrefix}-kind-filter`}
              className="w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              <option value="all">{t('secrets.filter.kindAll')}</option>
              {VAULT_SECRET_KINDS.map((option) => (
                <option key={option} value={option}>
                  {t(`secrets.kind.${option}`)}
                </option>
              ))}
            </select>
          </label>
          {filtersActive && (
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={() => {
                setQuery('')
                setKind('all')
              }}
              data-testid={`${testIdPrefix}-filters-reset`}
            >
              {t('secrets.filter.reset')}
            </Button>
          )}
        </div>
      )}

      {creating && canWrite && (
        <SecretForm
          mode="create"
          saving={saving}
          error={formError}
          onSubmit={handleCreate}
          onCancel={() => {
            setCreating(false)
            setFormError(null)
          }}
          testIdPrefix={`${testIdPrefix}-create-form`}
        />
      )}

      {error && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-error`}
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      {loading && items === null && (
        <div className="py-3 text-center text-xs text-muted-foreground">{t('common.loading')}</div>
      )}

      {items !== null && allItems.length === 0 && !creating && (
        <div
          className="flex flex-col items-center gap-1 py-4 text-center text-muted-foreground"
          data-testid={`${testIdPrefix}-empty`}
        >
          <Icon name="shield-keyhole" className="size-6 opacity-40" />
          <p className="text-xs">{emptyText ?? t('secrets.empty')}</p>
        </div>
      )}

      {/* Ничего не нашлось по запросу — это не «секретов нет». */}
      {items !== null && allItems.length > 0 && visibleItems.length === 0 && (
        <div
          className="py-3 text-center text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-no-matches`}
        >
          {t('secrets.searchEmpty')}
        </div>
      )}

      {items !== null && visibleItems.length > 0 && (
        <div className="space-y-2 min-w-0" data-testid={`${testIdPrefix}-items`}>
          {visibleItems.map((item) => (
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
        </div>
      )}
    </div>
  )
}
