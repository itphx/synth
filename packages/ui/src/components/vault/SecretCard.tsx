import { useMemo, useState } from 'react'
// ВАЖНО: рантайм-значение берём из подпути `types`, а не из барреля пакета.
// Баррель `@itphx/synth-shared` реэкспортирует `./config` (а тот — `defaults.ts`
// с `os.cpus()` при инициализации): в браузерном бандле это валило модалку
// настроек (`(0, Q.cpus) is not a function`).
import { VAULT_AUTO_CAPTURE_CREATED_BY, type VaultSecretMeta } from '@itphx/synth-shared/types'
import type { SecretPatchInput, VaultSecretRef } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { useNotification } from '@/hooks/useNotification'
import {
  buildKindSpec,
  buildSecretValue,
  hasSecretErrors,
  secretFormValues,
  validateSecretValue,
  type SecretFormValues,
  type SecretValuePayload,
} from '@/lib/vault/secretValidation'
import { buildSecretRefLines, secretRefLineValue } from '@/lib/vault/secretRefs'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { secretsErrorMessage } from '@/stores/secretsStore'
import { SecretForm } from './SecretForm'
import { SecretValueFields } from './SecretValueFields'

export interface SecretCardProps {
  /** Метаданные записи — значения в них нет (только `mask`, PROP-145). */
  secret: VaultSecretMeta
  /** Ссылки потребителей (`GET /secrets/:id/refs`); непустые блокируют удаление. */
  refs: VaultSecretRef[]
  /** Право мутаций скоупа (instance — ADMIN; project — право редактирования). */
  canWrite: boolean
  onPatch: (patch: SecretPatchInput) => Promise<void> | void
  /** Замена значения (`value` + отдельный refresh-токен OAuth). */
  onRotate: (payload: SecretValuePayload) => Promise<void> | void
  onDelete: () => Promise<void> | void
  /** Префикс `data-testid` (разные скоупы на одном экране). */
  testIdPrefix?: string
}

/**
 * PROP-145: карточка секрета.
 *
 * Показывает **только метаданные**: имя, `id` (`sec_…`, публичный идентификатор
 * для ссылок в API/тулах), вид, маску, срок, `rotated_at`, `last_used_at` и
 * создателя. Значение не выводится никогда — даже сразу после создания или
 * ротации (write-only): в DOM попадает лишь `mask`.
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
  const { notify } = useNotification()
  const [editing, setEditing] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [rotateValues, setRotateValues] = useState<SecretFormValues>(() => secretFormValues(secret))
  /** Пользователь уже правил поле ротации — можно показывать ошибки. */
  const [rotateDirty, setRotateDirty] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /**
   * Счётчик успешных замен значения (PROP-145, шаг 2c): сбрасывает «показать
   * значение» у полей ротации — раскрытое значение не остаётся после сохранения.
   */
  const [revealGeneration, setRevealGeneration] = useState(0)

  const inUse = refs.length > 0
  /**
   * Строки «Используется в» — по группам потребителей (MCP, провайдер, ключ,
   * вебхук, метрики, плагин, прокси, сессии). Разбор терпимый: неизвестный вид и
   * ответ старого сервера (только `mcp`) не роняют карточку.
   */
  const refLines = useMemo(() => buildSecretRefLines(refs), [refs])
  /**
   * PROP-145 (фаза 4b): запись создана **авто-захватом** обфускации, а не
   * человеком. Помечаем бейджем и подсказкой: такую запись можно спокойно
   * удалить или закрепить (TTL-чистка) — она не результат ручного ввода.
   */
  const isAuto = secret.createdBy === VAULT_AUTO_CAPTURE_CREATED_BY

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
    const kindSpec = buildKindSpec(values)
    const patch: SecretPatchInput = {
      name: values.name,
      // Описание — метаданные (PROP-145, шаг 2c): пустая строка удаляет описание.
      description: values.description.trim(),
      ...(kindSpec !== undefined ? { kind_spec: kindSpec } : {}),
      ...(values.expiresAt.trim() ? { expires_at: values.expiresAt.trim() } : {}),
    }
    void run(async () => {
      await onPatch(patch)
      setEditing(false)
    })
  }

  /** Ошибки полей значения ротации — та же валидация, что при создании. */
  const rotateErrors = validateSecretValue(rotateValues)
  const rotateInvalid = hasSecretErrors(rotateErrors)

  const handleRotate = () => {
    if (rotateInvalid) return
    const payload = buildSecretValue(rotateValues)
    void run(async () => {
      await onRotate({
        value: payload.value,
        ...(payload.refreshValue !== undefined ? { refreshValue: payload.refreshValue } : {}),
      })
      // Значение держим в состоянии формы, а не в DOM после успеха: сбрасываем.
      setRotateValues(secretFormValues(secret))
      setRotateDirty(false)
      setRotating(false)
      // Поля снова под маской (PROP-145, шаг 2c).
      setRevealGeneration((value) => value + 1)
    })
  }

  const handleDelete = () => {
    void run(async () => {
      await onDelete()
      setConfirmDelete(false)
    })
  }

  /** Подпись кнопки копирования: действие + подпись поля, без значения секрета. */
  const copyIdLabel = `${t('common.copy')}: ${t('secrets.meta.id')}`

  /**
   * `id` (`sec_…`) — публичный идентификатор записи: копируем только его и
   * только по явному действию человека. Значение секрета не читается вовсе
   * (его нет в метаданных, PROP-145), поэтому в буфер попасть не может.
   */
  const copyId = () => {
    void navigator.clipboard
      .writeText(secret.id)
      .then(() => {
        notify({ text: t('secrets.meta.idCopied'), type: 'success', category: 'system' })
      })
      // Буфер обмена недоступен (нет разрешения/не secure context) — карточка
      // остаётся рабочей, id виден и переписывается вручную.
      .catch(() => undefined)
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
          {/* PROP-145 (фаза 4b): авто-захват — значение нашла обфускация. */}
          {isAuto && (
            <span
              className="shrink-0 rounded bg-status-warning/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-status-warning"
              title={t('secrets.autoHint')}
              data-testid={`${testIdPrefix}-${secret.name}-auto`}
            >
              {t('secrets.autoBadge')}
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

      {/* Описание записи (PROP-145, шаг 2c) — под именем, если оно задано. */}
      {secret.description && (
        <p
          className="min-w-0 break-words text-[0.6875rem] text-muted-foreground"
          data-testid={`${testIdPrefix}-${secret.name}-description`}
        >
          {secret.description}
        </p>
      )}

      {/* Публичный идентификатор записи (ADR-151): по нему секрет привязывают
          к потребителю (`secretId` реестра MCP и аргументов тулов), поэтому он
          виден и копируется прямо с карточки. Значение рядом не показываем —
          только маска ниже. Нет `id` (старый ответ) — блока нет. */}
      {secret.id && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className="text-[0.6875rem] text-muted-foreground">{t('secrets.meta.id')}:</span>
          <span
            className="min-w-0 break-all font-mono text-[0.6875rem] text-foreground"
            data-testid={`${testIdPrefix}-${secret.name}-id`}
          >
            {secret.id}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="size-5 shrink-0"
            onClick={copyId}
            title={copyIdLabel}
            aria-label={copyIdLabel}
            data-testid={`${testIdPrefix}-${secret.name}-id-copy`}
          >
            <Icon name="copy" className="size-3" />
          </Button>
        </div>
      )}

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

      {/* Подсказка авто-секрета (PROP-145, фаза 4b): откуда запись и её судьба. */}
      {isAuto && (
        <p
          className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words"
          data-testid={`${testIdPrefix}-${secret.name}-auto-hint`}
        >
          {t('secrets.autoHint')}
        </p>
      )}

      {/* «Используется в»: потребители по группам (MCP, провайдер, ключ, …). */}
      <div
        className="space-y-0.5 min-w-0"
        data-testid={`${testIdPrefix}-${secret.name}-refs`}
      >
        <span className="block text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground/70">
          {t('secrets.refs.title')}
        </span>
        {inUse ? (
          <ul className="flex min-w-0 flex-col gap-0.5">
            {refLines.map((line) => (
              <li
                key={line.kind}
                data-testid={`${testIdPrefix}-${secret.name}-refs-${line.kind}`}
                className="min-w-0 break-words text-[0.6875rem] text-foreground"
              >
                {t(`secrets.refs.kind.${line.kind}`)}: {secretRefLineValue(line)}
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
          {/* Та же типовая форма значения, что при создании (PROP-145). */}
          <SecretValueFields
            kind={secret.kind}
            values={rotateValues}
            errors={rotateDirty ? rotateErrors : undefined}
            disabled={busy}
            withHints={false}
            revealResetKey={String(revealGeneration)}
            onChange={(patch) => {
              setRotateValues((prev) => ({ ...prev, ...patch }))
              setRotateDirty(true)
            }}
            testIdPrefix={`${testIdPrefix}-${secret.name}-rotate`}
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="outline-muted"
              onClick={() => {
                setRotating(false)
                setRotateValues(secretFormValues(secret))
                setRotateDirty(false)
              }}
              disabled={busy}
              data-testid={`${testIdPrefix}-${secret.name}-rotate-cancel`}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={handleRotate}
              disabled={busy || rotateInvalid}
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
