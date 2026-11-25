import { useState } from 'react'
import type { VaultSecretMeta, VaultSecretScope } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { buildSecretCreateInput, type SecretFormValues } from '@/lib/vault/secretValidation'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { secretsErrorMessage, useSecretsStore } from '@/stores/secretsStore'
import { SecretForm } from './SecretForm'

export interface InlineSecretCreateProps {
  /** Скоуп создания — как у места, откуда создаётся запись (`instance`/`project`). */
  scope: VaultSecretScope
  /** Проект скоупа `project` (для `instance` — `null`). */
  projectId: string | null
  /** Запись создана: потребитель подставляет её (авто-выбор в селекторе). */
  onCreated: (meta: VaultSecretMeta) => void
  testIdPrefix?: string
}

/**
 * PROP-145: инлайн-создание секрета — форма разворачивается на месте, без
 * модального окна (решение владельца по дизайну UI).
 *
 * Используется формой MCP-коннектора: там секрет нужен «в моменте», а окно
 * уводило бы пользователя из несохранённой формы. Скоуп задаёт вызывающий
 * (у записи реестра он свой), значение — write-only: в подписях, тостах и
 * состоянии остаётся только метаданные (`mask`).
 */
export function InlineSecretCreate({
  scope,
  projectId,
  onCreated,
  testIdPrefix = 'secret-inline-create',
}: InlineSecretCreateProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const createSecret = useSecretsStore((s) => s.createSecret)

  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const close = () => {
    setOpen(false)
    setError(null)
  }

  const handleCreate = (values: SecretFormValues) => {
    setSaving(true)
    setError(null)
    void createSecret(buildSecretCreateInput(scope, projectId, values))
      .then((meta) => {
        setOpen(false)
        // Тост без значения: материал не попадает ни в уведомления, ни в лог.
        notify({ text: t('secrets.created'), type: 'success', category: 'system' })
        onCreated(meta)
      })
      .catch((err) => setError(secretsErrorMessage(err)))
      .finally(() => setSaving(false))
  }

  return (
    <div className="space-y-2 min-w-0" data-testid={testIdPrefix}>
      {!open && (
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => {
              setOpen(true)
              setError(null)
            }}
            data-testid="mcp-auth-create-secret"
          >
            <Icon name="add" className="size-3.5" />
            {t('mcp.auth.createSecret')}
          </Button>
          <span
            className="min-w-0 break-words text-[0.6875rem] text-muted-foreground"
            data-testid={`${testIdPrefix}-scope`}
          >
            {t('mcp.auth.createSecretScope', { scope: t(`mcp.auth.scope.${scope}`) })}
          </span>
        </div>
      )}

      {open && (
        <SecretForm
          mode="create"
          saving={saving}
          error={error}
          onSubmit={handleCreate}
          onCancel={close}
          testIdPrefix={`${testIdPrefix}-form`}
        />
      )}
    </div>
  )
}
