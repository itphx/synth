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
import {
  resolveSecretState,
  secretStateActions,
  STATE_HINT_KEYS,
  STATE_LABEL_KEYS,
} from '@/lib/vault/secretState'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  PanelCard,
  type PanelCardAction,
  type PanelCardBadge,
  type PanelCardDetails,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'
import { PanelField, PanelIconButton, PanelInput } from '@/components/ui/PanelControls'
import type { VaultSecretState } from '@itphx/synth-shared/types'
import { secretsErrorMessage } from '@/stores/secretsStore'
import { SecretForm } from './SecretForm'
import { SecretValueFields } from './SecretValueFields'

/** Сколько имён ключей `kv` показывать в карточке (остальные — «…»). */
const KV_KEYS_PREVIEW = 6

/** Тон бейджа состояния по смыслу (ADR-151): цвет — дополнение к тексту. */
const STATE_TONE: Record<VaultSecretState, PanelCardTone> = {
  pending: 'caution',
  active: 'success',
  expired: 'warning',
  revoked: 'error',
}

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
  /** Отзыв записи (ADR-151): использование прекращается, материал сохраняется. */
  onRevoke: () => Promise<void> | void
  /** Возврат отозванной записи в строй (состояние пересчитывает сервер). */
  onRestore: () => Promise<void> | void
  /** Префикс `data-testid` (разные скоупы на одном экране). */
  testIdPrefix?: string
}

/**
 * PROP-145: карточка секрета на китовом `PanelCard`.
 *
 * Показывает **только метаданные**: имя, `id` (`sec_…`, публичный идентификатор
 * для ссылок в API/тулах), вид, маску, срок, `rotated_at`, `last_used_at` и
 * создателя. Значение не выводится никогда — даже сразу после создания или
 * ротации (write-only): в DOM попадает лишь `mask`.
 *
 * Каркас — стандартная карточка правой панели (`PanelCard`): шапка с иконкой,
 * именем, бейджем состояния и вида; описание и подсказка состояния в теле;
 * подробности — в сворачиваемом блоке (id с копированием, метаданные, ключи
 * `kv`, авто-подсказка, «Используется в»); действия — иконочные кнопки справа
 * внизу; формы и подтверждения — в `children`.
 *
 * Действия видны только при праве записи и **зависят от состояния** записи
 * (ADR-151): `pending` — «Вписать значение», `active` — «Ротировать»/«Метаданные»/
 * «Отозвать», `revoked` — «Восстановить», `expired` — «Продлить срок» и
 * «Ротировать». Удаление используемого секрета заблокировано (ссылку держит
 * потребитель, например MCP-коннектор) — сервер ответил бы `409 SECRET_IN_USE`.
 */
export function SecretCard({
  secret,
  refs,
  canWrite,
  onPatch,
  onRotate,
  onDelete,
  onRevoke,
  onRestore,
  testIdPrefix = 'secret',
}: SecretCardProps) {
  const { t, locale } = useI18n()
  const { notify } = useNotification()
  const [editing, setEditing] = useState(false)
  /** Открыта ли форма значения: `rotate` — замена, `fill` — вписать `pending`. */
  const [valueForm, setValueForm] = useState<'rotate' | 'fill' | null>(null)
  const [rotateValues, setRotateValues] = useState<SecretFormValues>(() => secretFormValues(secret))
  /** Пользователь уже правил поле ротации — можно показывать ошибки. */
  const [rotateDirty, setRotateDirty] = useState(false)
  /** Открыт ли ввод нового срока (`expired` — «Продлить срок»). */
  const [extending, setExtending] = useState(false)
  const [extendsAt, setExtendsAt] = useState(() => secret.expiresAt ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmRevoke, setConfirmRevoke] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /**
   * Счётчик успешных замен значения (PROP-145, шаг 2c): сбрасывает «показать
   * значение» у полей значения — раскрытое значение не остаётся после сохранения.
   */
  const [revealGeneration, setRevealGeneration] = useState(0)

  /** Состояние записи (ADR-151) и набор допустимых действий для него. */
  const state = resolveSecretState(secret.state)
  const actions = secretStateActions(state)
  const stateLabel = t(STATE_LABEL_KEYS[state])
  const stateHintKey = STATE_HINT_KEYS[state]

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

  /**
   * ADR-151: у `kv` в метаданных есть только **имена** ключей (`kindSpec.keys`),
   * значения не отдаются ни одним ответом. Показываем число и имена; длинный
   * список обрезаем — карточка не должна превращаться в свалку имён. Для
   * `text` выводить нечего: размера в метаданных нет (значение write-only).
   */
  const kvKeys = secret.kind === 'kv' ? (secret.kindSpec?.keys ?? []) : []
  const kvKeysPreview =
    kvKeys.slice(0, KV_KEYS_PREVIEW).join(', ') + (kvKeys.length > KV_KEYS_PREVIEW ? '…' : '')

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

  /** Ошибки полей значения — та же валидация, что при создании. */
  const rotateErrors = validateSecretValue(rotateValues)
  const rotateInvalid = hasSecretErrors(rotateErrors)

  /**
   * Отправка значения: одна форма на два случая — замена (`active`/`expired`) и
   * заполнение `pending`-записи. Оба идут одним маршрутом `POST /:id/rotate`
   * (до него у `pending` материала нет), поэтому и обработчик один.
   */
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
      setValueForm(null)
      // Поля снова под маской (PROP-145, шаг 2c).
      setRevealGeneration((value) => value + 1)
    })
  }

  /** Продление срока: `PATCH` только `expires_at` — состояние пересчитает сервер. */
  const handleExtend = () => {
    const expiresAt = extendsAt.trim()
    // Пустой срок сервер отвергнет (`expires_at` минимум 1 символ) — не шлём.
    if (expiresAt === '') return
    void run(async () => {
      await onPatch({ expires_at: expiresAt })
      setExtending(false)
    })
  }

  const handleRevoke = () => {
    void run(async () => {
      await onRevoke()
      setConfirmRevoke(false)
    })
  }

  const handleRestore = () => {
    void run(async () => {
      await onRestore()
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

  const cardTestId = `${testIdPrefix}-${secret.name}`

  /** Бейджи шапки: вид, refresh и авто-захват (состояние — в `status`). */
  const badges: PanelCardBadge[] = [
    { label: t(`secrets.kind.${secret.kind}`), tone: 'primary' },
  ]
  if (secret.hasRefresh) badges.push({ label: 'refresh', tone: 'muted' })
  if (isAuto) {
    badges.push({
      label: t('secrets.autoBadge'),
      tone: 'warning',
      testId: `${cardTestId}-auto`,
    })
  }

  /** Тело карточки: описание записи и подсказка состояния (ADR-151). */
  const bodyParts = []
  if (secret.description) {
    bodyParts.push(
      <span
        key="description"
        className="min-w-0 break-words"
        data-testid={`${cardTestId}-description`}
      >
        {secret.description}
      </span>,
    )
  }
  if (stateHintKey) {
    bodyParts.push(
      <span
        key="state-hint"
        className={`min-w-0 break-words ${
          state === 'revoked' ? 'text-destructive' : 'text-status-caution'
        }`}
        data-testid={`${cardTestId}-state-hint`}
      >
        {t(stateHintKey)}
      </span>,
    )
  }
  const body =
    bodyParts.length === 0 ? undefined : (
      <span className="flex flex-col gap-0.5 min-w-0">
        {bodyParts.map((part, index) => (
          <span key={index} className="contents">
            {part}
          </span>
        ))}
      </span>
    )

  /** Подробности карточки: строки «лейбл — значение» (сворачиваемый блок). */
  const detailFields: PanelCardField[] = [
    {
      label: t('secrets.form.kind'),
      value: t(`secrets.kind.${secret.kind}`),
      testId: `${cardTestId}-kind`,
    },
    {
      label: t('secrets.meta.mask'),
      value: secret.mask,
      mono: true,
      testId: `${cardTestId}-mask`,
    },
    {
      label: t('secrets.meta.expiresAt'),
      value: secret.expiresAt
        ? formatDateTime(secret.expiresAt, locale)
        : t('secrets.meta.never'),
      testId: `${cardTestId}-expires`,
    },
  ]
  if (secret.rotatedAt) {
    detailFields.push({
      label: t('secrets.meta.rotatedAt'),
      value: formatDateTime(secret.rotatedAt, locale),
      testId: `${cardTestId}-rotated`,
    })
  }
  detailFields.push(
    {
      label: t('secrets.meta.lastUsedAt'),
      value: secret.lastUsedAt
        ? formatDateTime(secret.lastUsedAt, locale)
        : t('secrets.meta.neverUsed'),
      testId: `${cardTestId}-last-used`,
    },
    {
      label: t('secrets.meta.createdBy'),
      value: secret.createdBy ?? '—',
      testId: `${cardTestId}-created-by`,
    },
  )

  /**
   * Содержимое подробностей: id с копированием, подсказка хеша, ключи `kv`,
   * подсказка авто-секрета и блок «Используется в».
   */
  const detailsContent = (
    <div className="mt-1 space-y-1 min-w-0">
      {/* Публичный идентификатор записи (ADR-151): по нему секрет привязывают
          к потребителю (`secretId` реестра MCP и аргументов тулов), поэтому он
          виден и копируется прямо с карточки. Значение рядом не показываем —
          только маска выше. Нет `id` (старый ответ) — блока нет. */}
      {secret.id && (
        <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
          <span className="shrink-0 text-muted-foreground">{t('secrets.meta.id')}:</span>
          <span className="flex min-w-0 items-center justify-end gap-1">
            <span
              className="min-w-0 break-all text-right font-mono text-[0.6875rem] text-foreground"
              data-testid={`${cardTestId}-id`}
            >
              {secret.id}
            </span>
            <PanelIconButton
              icon="copy"
              label={copyIdLabel}
              onClick={copyId}
              testId={`${cardTestId}-id-copy`}
              className="size-5"
            />
          </span>
        </div>
      )}

      {!secret.revealable && (
        <p className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words">
          {t('secrets.form.hashHint')}
        </p>
      )}

      {/* ADR-151: `kv` — число и имена ключей из метаданных, без значений. */}
      {kvKeys.length > 0 && (
        <p
          className="min-w-0 break-words text-[0.6875rem] text-muted-foreground"
          data-testid={`${cardTestId}-kv-keys`}
        >
          {t('secrets.meta.kvKeys', { count: kvKeys.length, keys: kvKeysPreview })}
        </p>
      )}

      {/* Подсказка авто-секрета (PROP-145, фаза 4b): откуда запись и её судьба. */}
      {isAuto && (
        <p
          className="text-[0.6875rem] text-muted-foreground/80 min-w-0 break-words"
          data-testid={`${cardTestId}-auto-hint`}
        >
          {t('secrets.autoHint')}
        </p>
      )}

      {/* «Используется в»: потребители по группам (MCP, провайдер, ключ, …). */}
      <div className="space-y-0.5 min-w-0" data-testid={`${cardTestId}-refs`}>
        <span className="block text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground/70">
          {t('secrets.refs.title')}
        </span>
        {inUse ? (
          <ul className="flex min-w-0 flex-col gap-0.5">
            {refLines.map((line) => (
              <li
                key={line.kind}
                data-testid={`${cardTestId}-refs-${line.kind}`}
                className="min-w-0 break-words text-[0.6875rem] text-foreground"
              >
                {t(`secrets.refs.kind.${line.kind}`)}: {secretRefLineValue(line)}
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-[0.6875rem] text-muted-foreground">{t('secrets.refs.empty')}</span>
        )}
      </div>
    </div>
  )

  const details: PanelCardDetails = {
    testId: `${cardTestId}-details`,
    fields: detailFields,
    content: detailsContent,
  }

  /**
   * ADR-151: действия — строго по состоянию записи: чего сервер не примет
   * (`rotate` без значения, повторный отзыв), того нет и в UI.
   */
  const cardActions: PanelCardAction[] = []
  if (canWrite) {
    if (actions.fillValue) {
      cardActions.push({
        key: 'fill',
        icon: 'key',
        label: t('secrets.action.fillValue'),
        disabled: busy,
        onClick: () => {
          setValueForm((v) => (v === 'fill' ? null : 'fill'))
          setEditing(false)
          setExtending(false)
          setError(null)
        },
      })
    }
    if (actions.rotate) {
      cardActions.push({
        key: 'rotate',
        icon: 'refresh',
        label: t('secrets.action.rotate'),
        disabled: busy,
        onClick: () => {
          setValueForm((v) => (v === 'rotate' ? null : 'rotate'))
          setEditing(false)
          setExtending(false)
          setError(null)
        },
      })
    }
    if (actions.extend) {
      cardActions.push({
        key: 'extend',
        icon: 'calendar-schedule',
        label: t('secrets.action.extend'),
        disabled: busy,
        onClick: () => {
          setExtending((v) => !v)
          setValueForm(null)
          setEditing(false)
          setExtendsAt(secret.expiresAt ?? '')
          setError(null)
        },
      })
    }
    if (actions.restore) {
      cardActions.push({
        key: 'restore',
        icon: 'shield-check',
        label: t('secrets.action.restore'),
        disabled: busy,
        onClick: handleRestore,
      })
    }
    if (actions.edit) {
      cardActions.push({
        key: 'edit',
        icon: 'edit-2',
        label: t('secrets.action.edit'),
        disabled: busy,
        onClick: () => {
          setEditing((v) => !v)
          setValueForm(null)
          setExtending(false)
          setError(null)
        },
      })
    }
    if (actions.revoke) {
      cardActions.push({
        key: 'revoke',
        icon: 'stop',
        label: t('secrets.action.revoke'),
        disabled: busy,
        destructive: true,
        onClick: () => {
          setError(null)
          setConfirmRevoke(true)
        },
      })
    }
    cardActions.push({
      key: 'delete',
      icon: 'delete-bin',
      label: inUse ? t('secrets.refs.deleteBlocked') : t('secrets.action.delete'),
      disabled: busy || inUse,
      destructive: true,
      onClick: () => setConfirmDelete(true),
    })
  }

  return (
    <PanelCard
      testId={cardTestId}
      dataAttributes={{ state }}
      icon="shield-keyhole"
      title={secret.name}
      status={{
        label: stateLabel,
        tone: STATE_TONE[state],
        testId: `${cardTestId}-state`,
      }}
      badges={badges}
      body={body}
      details={details}
      actions={canWrite ? cardActions : undefined}
    >
      {error && (
        <div
          role="alert"
          data-testid={`${cardTestId}-error`}
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
        >
          {error}
        </div>
      )}

      {valueForm !== null && canWrite && (
        <div
          className="space-y-2 rounded-lg border border-border/60 bg-background p-2 min-w-0"
          data-testid={`${cardTestId}-${valueForm}-form`}
        >
          <p className="text-xs font-medium text-foreground">
            {valueForm === 'fill' ? t('secrets.form.fillTitle') : t('secrets.form.rotateTitle')}
          </p>
          <p className="text-[0.6875rem] text-muted-foreground">
            {valueForm === 'fill' ? t('secrets.form.fillHint') : t('secrets.form.rotateHint')}
          </p>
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
            testIdPrefix={`${cardTestId}-${valueForm}`}
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="outline-muted"
              onClick={() => {
                setValueForm(null)
                setRotateValues(secretFormValues(secret))
                setRotateDirty(false)
              }}
              disabled={busy}
              data-testid={`${cardTestId}-${valueForm}-cancel`}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={handleRotate}
              disabled={busy || rotateInvalid}
              data-testid={`${cardTestId}-${valueForm}-submit`}
            >
              {valueForm === 'fill'
                ? t('secrets.form.fillSubmit')
                : t('secrets.form.rotateSubmit')}
            </Button>
          </div>
        </div>
      )}

      {/* Продление срока: единственное лечение `expired` без перевыпуска значения. */}
      {extending && canWrite && (
        <div
          className="space-y-2 rounded-lg border border-border/60 bg-background p-2 min-w-0"
          data-testid={`${cardTestId}-extend-form`}
        >
          <p className="text-xs font-medium text-foreground">{t('secrets.form.extendTitle')}</p>
          <PanelField label={t('secrets.form.expiresAt')}>
            <PanelInput
              value={extendsAt}
              onChange={(e) => setExtendsAt(e.target.value)}
              placeholder="2027-01-01"
              disabled={busy}
              className="font-mono"
              data-testid={`${cardTestId}-extend-input`}
            />
            <span className="block text-xs text-muted-foreground break-words">
              {t('secrets.form.extendHint')}
            </span>
          </PanelField>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline-muted"
              onClick={() => {
                setExtending(false)
                setExtendsAt(secret.expiresAt ?? '')
              }}
              disabled={busy}
              data-testid={`${cardTestId}-extend-cancel`}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={handleExtend}
              disabled={busy || extendsAt.trim() === ''}
              data-testid={`${cardTestId}-extend-submit`}
            >
              {t('secrets.form.extendSubmit')}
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
          testIdPrefix={`${cardTestId}-edit-form`}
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
        confirmTestId={`${cardTestId}-delete-confirm`}
        onConfirm={handleDelete}
      />

      {/* ADR-151: отзыв обратим, но действует сразу — подтверждение говорит об этом. */}
      <ConfirmDialog
        open={confirmRevoke}
        onOpenChange={setConfirmRevoke}
        title={t('secrets.confirm.revokeTitle')}
        message={t('secrets.confirm.revokeMessage', { name: secret.name })}
        confirmLabel={t('secrets.confirm.revokeConfirm')}
        variant="warning"
        icon="stop"
        confirmTestId={`${cardTestId}-revoke-confirm`}
        onConfirm={handleRevoke}
      />
    </PanelCard>
  )
}
