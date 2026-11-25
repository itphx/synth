import { useEffect, useState } from 'react'
import type { VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { secretsErrorMessage, secretsScopeKey, useSecretsStore } from '@/stores/secretsStore'
import { SecretCard } from './SecretCard'
import { SecretForm, type SecretFormValues } from './SecretForm'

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
  const revision = useSecretsStore((s) => s.revision)

  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // Ссылки потребителей: нужны и для показа, и для блокировки удаления.
  // Перечитываются при смене состава списка и после мутаций (`revision`).
  const ids = (items ?? []).map((item) => item.id).join(',')
  useEffect(() => {
    if (!ids) return
    for (const id of ids.split(',')) void fetchRefs(scope, id)
    // `scope` — объект; ключевые поля сравниваем строкой (устойчиво к ререндеру).
  }, [ids, scopeKey, revision, fetchRefs])

  const handleCreate = (values: SecretFormValues) => {
    const input: SecretCreateInput = {
      name: values.name,
      scope: scope.scope,
      // `instance` с `project_id` сервер отвергает (`SCOPE_MISMATCH`) — не шлём.
      ...(scope.scope === 'project' ? { project_id: scope.projectId ?? '' } : {}),
      kind: values.kind,
      value: values.value,
      ...(values.kind === 'token'
        ? { kind_spec: { header: values.header, prefix: values.prefix } }
        : {}),
      ...(values.expiresAt.trim() ? { expires_at: values.expiresAt.trim() } : {}),
    }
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

  const handleRotate = async (item: VaultSecretMeta, value: string) => {
    await rotateSecret(scope, item.id, value)
    notify({ text: t('secrets.rotated'), type: 'success', category: 'system' })
  }

  const handleDelete = async (item: VaultSecretMeta) => {
    await deleteSecret(scope, item.id)
    notify({ text: t('secrets.deleted'), type: 'success', category: 'system' })
  }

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

      {items !== null && items.length === 0 && !creating && (
        <div
          className="flex flex-col items-center gap-1 py-4 text-center text-muted-foreground"
          data-testid={`${testIdPrefix}-empty`}
        >
          <Icon name="shield-keyhole" className="size-6 opacity-40" />
          <p className="text-xs">{emptyText ?? t('secrets.empty')}</p>
        </div>
      )}

      {items !== null && items.length > 0 && (
        <div className="space-y-2 min-w-0" data-testid={`${testIdPrefix}-items`}>
          {items.map((item) => (
            <SecretCard
              key={item.id}
              secret={item}
              refs={refs[item.id] ?? []}
              canWrite={canWrite}
              onPatch={(patch) => handlePatch(item, patch)}
              onRotate={(value) => handleRotate(item, value)}
              onDelete={() => handleDelete(item)}
              testIdPrefix={testIdPrefix}
            />
          ))}
        </div>
      )}
    </div>
  )
}
