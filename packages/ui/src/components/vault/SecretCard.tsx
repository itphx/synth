import { useState } from 'react'
import type { VaultSecretMeta } from '@itphx/synth-shared'
import type { SecretPatchInput, VaultSecretRef } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { cn } from '@/lib/utils'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { secretsErrorMessage } from '@/stores/secretsStore'
import { SecretForm, type SecretFormValues } from './SecretForm'

export interface SecretCardProps {
  /** Метаданные записи — значения в них нет (только `mask`, PROP-145). */
  secret: VaultSecretMeta
  /** Ссылки потребителей (`GET /secrets/:id/refs`); непустые блокируют удаление. */
  refs: VaultSecretRef[]
  /** Право мутаций скоупа (instance — ADMIN; project — право редактирования). */
  canWrite: boolean
  onPatch: (patch: SecretPatchInput) => Promise<void> | void
  onRotate: (value: string) => Promise<void> | void
  onDelete: () => Promise<void> | void
  /** Префикс `data-testid` (разные скоупы на одном экране). */
  testIdPrefix?: string
}

/**
 * PROP-145: карточка секрета.
 *
 * Показывает **только метаданные**: имя, вид, маску, срок, `rotated_at`,
 * `last_used_at` и создателя. Значение не выводится никогда — даже сразу после
 * создания или ротации (write-only): в DOM попадает лишь `mask`.
 *
 * Действия (`Метаданные`/`Ротировать`/`Удалить`) видны только при праве записи;
 * удаление используемого секрета заблокировано (ссылку держит потребитель,
 * например MCP-коннектор) — сервер ответил бы `409 SECRET_IN_USE`.
 */
export function SecretCard({
  secret,
  refs,
  canWrite,
  onPatch,
  onRotate,
  onDelete,
  testIdPrefix = 'secret',
}: SecretCardProps) {
  const { t, locale } = useI18n()
  const [editing, setEditing] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [rotateValue, setRotateValue] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const inUse = refs.length > 0

  const run = async (action: () => Promise<void> | void) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(secretsErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const handleEdit = (values: SecretFormValues) => {
    // Значение в PATCH не уходит: его меняет только `rotate` (PROP-145).
    const patch: SecretPatchInput = {
      name: values.name,
      ...(values.kind === 'token'
        ? { kind_spec: { header: values.header, prefix: values.prefix } }
        : {}),
      ...(values.expiresAt.trim() ? { expires_at: values.expiresAt.trim() } : {}),
    }
    void run(async () => {
      await onPatch(patch)
      setEditing(false)
    })
  }

  const handleRotate = () => {
    if (!rotateValue) return
    void run(async () => {
      await onRotate(rotateValue)
      // Значение держим в состоянии формы, а не в DOM после успеха: сбрасываем.
      setRotateValue('')
      setRotating(false)
    })
  }

  const handleDelete = () => {
    void run(async () => {
      await onDelete()
      setConfirmDelete(false)
    })
  }

  return (
    <div
      data-testid={`${testIdPrefix}-${secret.name}`}
      className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-2.5 min-w-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 break-words text-sm font-semibold text-foreground">
            {secret.name}
          </span>
          <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-primary">
            {t(`secrets.kind.${secret.kind}`)}
          </span>
          {secret.hasRefresh && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
              refresh
            </span>
          )}
        </div>
        {canWrite && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setRotating((v) => !v)
                setEditing(false)
                setError(null)
              }}
              disabled={busy}
              title={t('secrets.action.rotate')}
              aria-label={t('secrets.action.rotate')}
              data-testid={`${testIdPrefix}-${secret.name}-rotate`}
            >
              <Icon name="refresh" className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditing((v) => !v)
                setRotating(false)
                setError(null)
              }}
              disabled={busy}
              title={t('secrets.action.edit')}
              aria-label={t('secrets.action.edit')}
              data-testid={`${testIdPrefix}-${secret.name}-edit`}
            >
              <Icon name="edit-2" className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="hover:text-destructive"
              onClick={() => setConfirmDelete(true)}
              disabled={busy || inUse}
              title={inUse ? t('secrets.refs.deleteBlocked') : t('secrets.action.delete')}
              aria-label={inUse ? t('secrets.refs.deleteBlocked') : t('secrets.action.delete')}
              data-testid={`${testIdPrefix}-${secret.name}-delete`}
            >
              <Icon name="delete-bin" className="size-4" />
            </Button>
          </div>
        )}
      </div>

      {/* Маска — единственная форма «значения» в UI (PROP-145). */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[0.6875rem] text-muted-foreground min-w-0">
        <span className="min-w-0 break-all font-mono" data-testid={`${testIdPrefix}-${secret.name}-mask`}>
          {t('secrets.meta.mask')}: {secret.mask}
        </span>
        <span className="min-w-0 break-words">
          {t('secrets.meta.expiresAt')}:{' '}
          {secret.expiresAt ? formatDateTime(secret.expiresAt, locale) : t('secrets.meta.never')}
        </span>
        {secret.rotatedAt && (
          <span className="min-w-0 break-words" data-testid={`${testIdPrefix}-${secret.name}-rotated`}>
            {t('secrets.meta.rotatedAt')}: {formatDateTime(secret.rotatedAt, locale)}
          </span>
        )}
        <span className="min-w-0 break-words">
          {t('secrets.meta.lastUsedAt')}:{' '}
          {secret.lastUsedAt
            ? formatDateTime(secret.lastUsedAt, locale)
            : t('secrets.meta.neverUsed')}
        </span>
        <span className="min-w-0 break-words">
          {t('secrets.meta.createdBy')}: {secret.createdBy ?? '—'}
        </span>
      </div>

      {!secret.revealable && (
        <p className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words">
          {t('secrets.form.hashHint')}
        </p>
      )}

      {/* «Используется в»: ссылки потребителей (на шаге 2b — реестр MCP). */}
      <div
        className="space-y-0.5 min-w-0"
        data-testid={`${testIdPrefix}-${secret.name}-refs`}
      >
        <span className="block text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground/70">
          {t('secrets.refs.title')}
        </span>
        {inUse ? (
          <ul className="flex min-w-0 flex-col gap-0.5">
            {refs.map((ref) => (
              <li
                key={`${ref.kind}:${ref.name}:${ref.scopeId ?? ''}`}
                className="min-w-0 break-words text-[0.6875rem] text-foreground"
              >
                {t(`secrets.refs.kind.${ref.kind}`)}: {ref.name}
                {ref.scopeId ? ` · ${ref.scopeId}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-[0.6875rem] text-muted-foreground">{t('secrets.refs.empty')}</span>
        )}
        {inUse && canWrite && (
          <span
            className="block text-[0.6875rem] text-status-warning"
            data-testid={`${testIdPrefix}-${secret.name}-delete-blocked`}
          >
            {t('secrets.refs.deleteBlocked')}
          </span>
        )}
      </div>

      {error && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-${secret.name}-error`}
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      {rotating && canWrite && (
        <div
          className="space-y-2 rounded-lg border border-border/60 bg-background p-2 min-w-0"
          data-testid={`${testIdPrefix}-${secret.name}-rotate-form`}
        >
          <p className="text-xs font-medium text-foreground">{t('secrets.form.rotateTitle')}</p>
          <p className="text-[0.6875rem] text-muted-foreground">{t('secrets.form.rotateHint')}</p>
          <input
            type="password"
            autoComplete="new-password"
            value={rotateValue}
            onChange={(e) => setRotateValue(e.target.value)}
            aria-label={t('secrets.form.value')}
            placeholder={t('secrets.form.value')}
            data-testid={`${testIdPrefix}-${secret.name}-rotate-value`}
            className={cn(
              'w-full min-w-0 rounded-lg border border-border bg-input px-3 py-1 font-mono text-sm text-foreground',
              'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            )}
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="outline-muted"
              onClick={() => {
                setRotating(false)
                setRotateValue('')
              }}
              disabled={busy}
              data-testid={`${testIdPrefix}-${secret.name}-rotate-cancel`}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={handleRotate}
              disabled={busy || !rotateValue}
              data-testid={`${testIdPrefix}-${secret.name}-rotate-submit`}
            >
              {t('secrets.form.rotateSubmit')}
            </Button>
          </div>
        </div>
      )}

      {editing && canWrite && (
        <SecretForm
          mode="edit"
          secret={secret}
          saving={busy}
          error={null}
          onSubmit={handleEdit}
          onCancel={() => setEditing(false)}
          testIdPrefix={`${testIdPrefix}-${secret.name}-edit-form`}
        />
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('secrets.delete.title')}
        message={t('secrets.delete.message', { name: secret.name })}
        confirmLabel={t('common.delete')}
        variant="danger"
        icon="delete-bin"
        confirmTestId={`${testIdPrefix}-${secret.name}-delete-confirm`}
        onConfirm={handleDelete}
      />
    </div>
  )
}
