import { useEffect, useMemo, useState } from 'react'
import { VAULT_SECRET_DESCRIPTION_MAX, VAULT_SECRET_KINDS } from '@itphx/synth-shared/types'
import type { VaultSecretKind, VaultSecretMeta } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import {
  SECRET_VALIDATION_MESSAGE_KEYS,
  fromDateTimeLocalValue,
  hasSecretErrors,
  secretFormValues,
  secretValidationParams,
  toDateTimeLocalValue,
  validateSecretForm,
  type SecretFieldKey,
  type SecretFormValues,
  type SecretTouchedKey,
} from '@/lib/vault/secretValidation'
import { Button } from '@/components/ui/button'
import { PanelField, PanelInput, PanelSelect } from '@/components/ui/PanelControls'
import { TextArea } from '@/components/ui/settings'
import { SecretValueFields } from './SecretValueFields'

export type { SecretFormValues }
export { secretFormValues }

/**
 * Класс сетки парных полей метаданных (PROP-145, шаг 2c): одна сетка и
 * выравнивание по нижней границе, как у пар в `SecretValueFields`.
 */
const PAIR_GRID_CLASS = 'grid grid-cols-1 items-end gap-2 sm:grid-cols-2 min-w-0'

/** Класс ячейки пары: одинаковая высота строки подписи (одна строка лейбла). */
const PAIR_FIELD_CLASS = 'min-w-0 [&>span:first-child]:min-h-5'

export interface SecretFormProps {
  /**
   * `create` — новая запись (поля значения по виду, PROP-145), `edit` — только
   * метаданные: значение меняется отдельной операцией «Ротировать значение».
   */
  mode: 'create' | 'edit'
  /** Исходная запись для `edit` (значения в ней нет — только маска). */
  secret?: VaultSecretMeta | null
  saving?: boolean
  error?: string | null
  onSubmit: (values: SecretFormValues) => void
  onCancel: () => void
  testIdPrefix?: string
}

/**
 * PROP-145: форма секрета — создание (поля **по видам**) и метаданные.
 *
 * Вид определяет набор полей значения (`SecretValueFields`): токен — значение +
 * заголовок/префикс; `basic` — логин и пароль; `pem`/`keypair` — многострочные
 * PEM; `dsn` — строка подключения; `oauth2` — провайдер, scopes, access/refresh
 * токены; `hash` — значение с честной подписью о необратимости; `text` —
 * многострочный документ под маской; `kv` — список строк «ключ + значение»
 * (ADR-151: собирается в JSON-значение на сервере, не руками в тексте).
 *
 * Описание (PROP-145, шаг 2c) — необязательные метаданные: `textarea` в две
 * строки со счётчиком до `VAULT_SECRET_DESCRIPTION_MAX`; по нему (вместе с
 * именем) работает поиск в списке.
 *
 * Валидация — `lib/vault/secretValidation` (та же, что у формы ротации):
 * ошибка показывается под полем после первого изменения поля, кнопка создания
 * блокируется, пока форма невалидна. Значение секрета write-only: в подписях,
 * тостах и логах его нет — только машинные коды и i18n-тексты.
 */
export function SecretForm({
  mode,
  secret,
  saving = false,
  error = null,
  onSubmit,
  onCancel,
  testIdPrefix = 'secret-form',
}: SecretFormProps) {
  const { t } = useI18n()
  const [values, setValues] = useState<SecretFormValues>(() => secretFormValues(secret))
  const [touched, setTouched] = useState<Set<SecretTouchedKey>>(() => new Set())
  /**
   * Счётчик отправок: сбрасывает «показать значение» у полей под маской
   * (PROP-145, шаг 2c) — после отправки формы значение снова скрыто.
   */
  const [revealGeneration, setRevealGeneration] = useState(0)

  // Форма переиспользуется между записями (правка другой карточки) — черновик
  // обязан следовать за исходной записью, иначе поля показывали бы прошлый секрет.
  useEffect(() => {
    setValues(secretFormValues(secret))
    setTouched(new Set())
  }, [secret])

  const errors = useMemo(() => validateSecretForm(values, mode), [values, mode])
  const invalid = hasSecretErrors(errors)

  const change = (patch: Partial<SecretFormValues>) => {
    setValues((prev) => ({ ...prev, ...patch }))
    setTouched((prev) => {
      const next = new Set(prev)
      for (const key of Object.keys(patch)) next.add(key as SecretTouchedKey)
      return next
    })
  }

  /**
   * Подпись ошибки под полем: только для «тронутого» поля, без значения.
   * Строки `kv` показывают свои ошибки после правки **любой** строки (ключ
   * `rows`): человеку виден весь список, и ждать правки именно этой строки —
   * значит скрывать причину недоступной кнопки.
   */
  const errorText = (key: SecretFieldKey): string | undefined => {
    const code = errors[key]
    if (!code) return undefined
    const isKvField = key.startsWith('kv')
    if (!touched.has(key) && !(isKvField && touched.has('rows'))) return undefined
    return t(SECRET_VALIDATION_MESSAGE_KEYS[code], secretValidationParams(code))
  }

  // Подсказка на заблокированной кнопке: почему создать нельзя.
  const firstError = Object.values(errors).find((code) => code !== undefined)

  const handleSubmit = () => {
    if (invalid) return
    // Раскрытые значения не остаются на экране после отправки (PROP-145).
    setRevealGeneration((value) => value + 1)
    onSubmit({ ...values, name: values.name.trim() })
  }

  const isOauth = values.kind === 'oauth2'
  const descriptionLength = values.description.trim().length
  /**
   * Подсказка по виду записи (PROP-145, фаза 5e; ADR-151 — `text`/`kv`): у
   * `keypair`/`hash` есть особенности хранения, а у видов-документов — формат
   * значения и лимиты. Выводится под выбором вида.
   */
  const kindHintKey =
    values.kind === 'keypair'
      ? 'secrets.form.keypairHint'
      : values.kind === 'hash'
        ? 'secrets.form.hashNotice'
        : values.kind === 'text' || values.kind === 'kv'
          ? `secrets.form.kindHint.${values.kind}`
          : undefined
  const kindHint = kindHintKey ? t(kindHintKey) : undefined

  return (
    <div
      className="space-y-3 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0"
      data-testid={testIdPrefix}
    >
      <p className="text-sm font-medium text-foreground">
        {mode === 'create' ? t('secrets.form.createTitle') : t('secrets.form.editTitle')}
      </p>

      {error && (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-error`}
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
        >
          {error}
        </div>
      )}

      <PanelField label={t('secrets.form.name')}>
        <PanelInput
          value={values.name}
          onChange={(e) => change({ name: e.target.value })}
          placeholder={t('secrets.form.namePlaceholder')}
          required
          aria-invalid={!!errorText('name') || undefined}
          data-testid={`${testIdPrefix}-name`}
        />
        {errorText('name') && (
          <span className="block text-xs text-destructive">{errorText('name')}</span>
        )}
      </PanelField>

      {/* Описание (PROP-145, шаг 2c): необязательные метаданные, до 500 символов. */}
      <div className="space-y-1 min-w-0">
        <TextArea
          label={t('secrets.form.description')}
          rows={2}
          value={values.description}
          onChange={(e) => change({ description: e.target.value })}
          error={errorText('description')}
          placeholder={t('secrets.form.descriptionPlaceholder')}
          description={t('secrets.form.descriptionHint')}
          data-testid={`${testIdPrefix}-description`}
        />
        <p
          className={cn(
            'text-right text-[0.625rem]',
            descriptionLength > VAULT_SECRET_DESCRIPTION_MAX
              ? 'text-destructive'
              : 'text-muted-foreground',
          )}
          data-testid={`${testIdPrefix}-description-counter`}
        >
          {t('secrets.form.descriptionCounter', {
            count: descriptionLength,
            max: VAULT_SECRET_DESCRIPTION_MAX,
          })}
        </p>
      </div>

      {mode === 'create' && (
        <>
          <PanelField label={t('secrets.form.kind')}>
            <PanelSelect
              value={values.kind}
              onChange={(e) => change({ kind: e.target.value as VaultSecretKind })}
              aria-label={t('secrets.form.kind')}
              data-testid={`${testIdPrefix}-kind`}
            >
              {VAULT_SECRET_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`secrets.kind.${kind}`)}
                </option>
              ))}
            </PanelSelect>
          </PanelField>

          {kindHint && (
            <p
              className="text-[0.6875rem] text-muted-foreground min-w-0 break-words"
              data-testid={`${testIdPrefix}-kind-hint`}
            >
              {kindHint}
            </p>
          )}

          {/* Поля значения — по виду записи (PROP-145). */}
          <SecretValueFields
            kind={values.kind}
            values={values}
            errors={errors}
            disabled={saving}
            revealResetKey={String(revealGeneration)}
            onChange={change}
            testIdPrefix={testIdPrefix}
          />
        </>
      )}

      {/* Правка: только метаданные — значение меняется ротацией. Для `text`/`kv`
          (ADR-151) это единственный режим смены имени/описания/срока: самого
          значения в метаданных нет, оно вводится заново в «Ротировать». */}
      {mode === 'edit' && values.kind === 'token' && (
        <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-token`}>
          <PanelField label={t('secrets.form.header')} className={PAIR_FIELD_CLASS}>
            <PanelInput
              // Дефолт — подсказкой в поле, а не «(по умолчанию …)» в подписи.
              placeholder="Authorization"
              value={values.header}
              onChange={(e) => change({ header: e.target.value })}
              className={cn('font-mono', errorText('header') && 'border-destructive')}
              data-testid={`${testIdPrefix}-header`}
            />
            <span className="block text-xs text-muted-foreground break-words">
              {t('secrets.form.headerHint')}
            </span>
            {errorText('header') && (
              <span className="block text-xs text-destructive">{errorText('header')}</span>
            )}
          </PanelField>
          <PanelField label={t('secrets.form.prefix')} className={PAIR_FIELD_CLASS}>
            <PanelInput
              placeholder="Bearer "
              value={values.prefix}
              onChange={(e) => change({ prefix: e.target.value })}
              className="font-mono"
              data-testid={`${testIdPrefix}-prefix`}
            />
            <span className="block text-xs text-muted-foreground break-words">
              {t('secrets.form.prefixHint')}
            </span>
          </PanelField>
        </div>
      )}

      {mode === 'edit' && values.kind === 'oauth2' && (
        <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-oauth2-meta`}>
          <PanelField label={t('secrets.form.provider')} className={PAIR_FIELD_CLASS}>
            <PanelInput
              value={values.provider}
              onChange={(e) => change({ provider: e.target.value })}
              className={cn('font-mono', errorText('provider') && 'border-destructive')}
              data-testid={`${testIdPrefix}-provider`}
            />
            <span className="block text-xs text-muted-foreground break-words">
              {t('secrets.form.providerHint')}
            </span>
            {errorText('provider') && (
              <span className="block text-xs text-destructive">{errorText('provider')}</span>
            )}
          </PanelField>
          <PanelField label={t('secrets.form.scopes')} className={PAIR_FIELD_CLASS}>
            <PanelInput
              value={values.scopes}
              onChange={(e) => change({ scopes: e.target.value })}
              className="font-mono"
              data-testid={`${testIdPrefix}-scopes`}
            />
            <span className="block text-xs text-muted-foreground break-words">
              {t('secrets.form.scopesHint')}
            </span>
          </PanelField>
        </div>
      )}

      {mode === 'edit' && values.kind === 'keypair' && (
        <TextArea
          label={t('secrets.form.publicKey')}
          rows={6}
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          value={values.publicKey}
          onChange={(e) => change({ publicKey: e.target.value })}
          error={errorText('publicKey')}
          description={t('secrets.form.publicKeyHint')}
          mono
          data-testid={`${testIdPrefix}-public-key`}
        />
      )}

      <PanelField label={isOauth ? t('secrets.form.oauthExpiresAt') : t('secrets.form.expiresAt')}>
        <PanelInput
          type={isOauth ? 'datetime-local' : 'text'}
          value={isOauth ? toDateTimeLocalValue(values.expiresAt) : values.expiresAt}
          onChange={(e) =>
            change({
              expiresAt: isOauth ? fromDateTimeLocalValue(e.target.value) : e.target.value,
            })
          }
          placeholder={isOauth ? undefined : '2027-01-01'}
          className="font-mono"
          data-testid={`${testIdPrefix}-expires`}
        />
        <span className="block text-xs text-muted-foreground break-words">
          {isOauth
            ? t('secrets.form.oauthExpiresAtHint')
            : t('secrets.form.expiresAtHint')}
        </span>
      </PanelField>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="outline-muted"
          onClick={onCancel}
          disabled={saving}
          data-testid={`${testIdPrefix}-cancel`}
        >
          {t('common.cancel')}
        </Button>
        <Button
          variant="primary"
          onClick={handleSubmit}
          // Невалидная форма не отправляется: кнопка блокируется (PROP-145).
          disabled={saving || invalid}
          title={
            invalid && firstError
              ? t(SECRET_VALIDATION_MESSAGE_KEYS[firstError], secretValidationParams(firstError))
              : undefined
          }
          className={cn(saving && 'cursor-progress')}
          data-testid={`${testIdPrefix}-submit`}
        >
          {saving
            ? t('common.saving')
            : mode === 'create'
              ? t('secrets.form.submit')
              : t('secrets.form.save')}
        </Button>
      </div>
    </div>
  )
}
