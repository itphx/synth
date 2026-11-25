import { useState } from 'react'
import type { VaultSecretKind } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import {
  SECRET_VALIDATION_MESSAGE_KEYS,
  type SecretFieldKey,
  type SecretFormValues,
  type SecretValidationErrors,
} from '@/lib/vault/secretValidation'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { TextArea, TextField, type TextFieldProps } from '@/components/ui/settings'

/**
 * Класс сетки парных полей (PROP-145, шаг 2c): два поля в одной сетке с
 * выравниванием по нижней границе (`items-end`), чтобы контролы «Заголовок»/
 * «Префикс», «Логин»/«Пароль», «Приватный»/«Публичный ключ», «Access»/
 * «Refresh token» стояли на одной линии даже при подсказках разной длины.
 */
const PAIR_GRID_CLASS = 'grid grid-cols-1 items-end gap-2 sm:grid-cols-2 min-w-0'

/**
 * Класс ячейки пары: одинаковая высота строки подписи (`min-h-5` — одна строка
 * лейбла), поэтому подписи пары занимают ровно одну строку и контролы под ними
 * начинаются на одном уровне.
 */
const PAIR_FIELD_CLASS = 'min-w-0 [&>label]:min-h-5'

export interface SecretValueFieldsProps {
  /** Вид записи: набор полей значения определяется им (PROP-145). */
  kind: VaultSecretKind
  values: SecretFormValues
  /** Ошибки по полям — подпись показывается под соответствующим полем. */
  errors?: SecretValidationErrors
  disabled?: boolean
  /** Подсказки-описания под полями (в форме ротации они избыточны). */
  withHints?: boolean
  /**
   * Ключ сброса «показать значение» (PROP-145, шаг 2c): при его смене поля
   * значения снова под маской. Даётся видом записи (смена вида) и счётчиком
   * отправок формы (успешное сохранение); открытие/закрытие формы сбрасывает
   * состояние само — форма размонтируется.
   */
  revealResetKey?: string
  onChange: (patch: Partial<SecretFormValues>) => void
  testIdPrefix: string
}

/**
 * Поле значения под маской с кнопкой «показать/скрыть» (PROP-145, шаг 2c).
 *
 * Переключает `type` `password ↔ text`; `aria-pressed` отражает состояние.
 * Значение в `title`/`aria-label` не попадает никогда — там только подпись
 * действия, поэтому в разметке нет ни материала, ни его фрагментов. При смене
 * `revealResetKey` (другой вид записи, новая отправка формы) поле снова
 * скрыто: раскрытое значение не «переживает» смену контекста.
 */
function SecretPasswordField({
  revealResetKey = '',
  testId,
  containerClassName,
  className,
  disabled,
  ...props
}: TextFieldProps & {
  /** Сброс «показать» (см. `SecretValueFieldsProps.revealResetKey`). */
  revealResetKey?: string
  /** `data-testid` самого `input` (кнопка — `<testId>-toggle`). */
  testId: string
}) {
  const { t } = useI18n()
  const [revealed, setRevealed] = useState(false)
  const [resetKey, setResetKey] = useState(revealResetKey)
  // Смена контекста (вид записи/новая отправка) — состояние сбрасывается прямо
  // в рендере: «adjust state during render» вместо эффекта (без мигания кадра).
  if (resetKey !== revealResetKey) {
    setResetKey(revealResetKey)
    setRevealed(false)
  }
  const label = revealed ? t('secrets.form.hideValue') : t('secrets.form.showValue')

  return (
    <TextField
      {...props}
      type={revealed ? 'text' : 'password'}
      autoComplete="off"
      spellCheck={false}
      // Менеджер паролей не должен предлагать сохранение значения секрета.
      data-1p-ignore
      disabled={disabled}
      containerClassName={cn('min-w-0', containerClassName)}
      className={className}
      data-testid={testId}
      // Кнопка «показать/скрыть» — **внутри** поля справа: когда поле пустое
      // или с ошибкой, она не смещается под ним (PROP-145).
      rightSlot={
        <Button
          variant="ghost"
          size="sm"
          className="size-7 p-0"
          onClick={() => setRevealed((value) => !value)}
          aria-pressed={revealed}
          aria-label={label}
          title={label}
          disabled={disabled}
          data-testid={`${testId}-toggle`}
        >
          <Icon name={revealed ? 'eye-off' : 'eye'} className="size-4" />
        </Button>
      }
    />
  )
}

/**
 * PROP-145: поля **значения** секрета по видам — одна реализация для создания
 * (`SecretForm`) и ротации (`SecretCard`), чтобы «та же типовая форма» не
 * разъезжалась.
 *
 * Поля значения — `type="password"` (с кнопкой «показать/скрыть», шаг 2c) либо
 * `textarea` (PEM — многострочный текст) с `autoComplete="off"`,
 * `spellCheck={false}` и `data-1p-ignore`: значение не подсказывается
 * браузером/менеджером паролей и не попадает в DOM (React ставит `value`
 * свойством, а не атрибутом). Значение **никогда** не выводится текстом и не
 * уходит в тосты/логи — ни в подписи, ни в `title`/`aria-label` кнопки.
 */
export function SecretValueFields({
  kind,
  values,
  errors,
  disabled = false,
  withHints = true,
  revealResetKey,
  onChange,
  testIdPrefix,
}: SecretValueFieldsProps) {
  const { t } = useI18n()

  /** Подпись ошибки под полем (текст — только по машинному коду, без значения). */
  const errorOf = (key: SecretFieldKey): string | undefined => {
    const code = errors?.[key]
    return code ? t(SECRET_VALIDATION_MESSAGE_KEYS[code]) : undefined
  }

  // Сброс раскрытия: вид записи (смена вида) и внешний ключ (новая отправка).
  const revealKey = `${kind}:${revealResetKey ?? ''}`

  const valueField = (
    <SecretPasswordField
      label={t('secrets.form.value')}
      value={values.value}
      onChange={(e) => onChange({ value: e.target.value })}
      error={errorOf('value')}
      description={withHints ? t('secrets.form.valueHint') : undefined}
      required
      mono
      disabled={disabled}
      revealResetKey={revealKey}
      testId={`${testIdPrefix}-value`}
    />
  )

  switch (kind) {
    case 'token':
      return (
        <>
          {valueField}
          <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-token`}>
            <TextField
              label={t('secrets.form.header')}
              type="text"
              autoComplete="off"
              spellCheck={false}
              // Дефолт показываем подсказкой внутри поля (PROP-145, шаг 2c):
              // подпись не должна содержать «(по умолчанию …)».
              placeholder="Authorization"
              value={values.header}
              onChange={(e) => onChange({ header: e.target.value })}
              error={errorOf('header')}
              description={withHints ? t('secrets.form.headerHint') : undefined}
              required
              mono
              disabled={disabled}
              containerClassName={PAIR_FIELD_CLASS}
              data-testid={`${testIdPrefix}-header`}
            />
            <TextField
              label={t('secrets.form.prefix')}
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="Bearer "
              value={values.prefix}
              onChange={(e) => onChange({ prefix: e.target.value })}
              description={withHints ? t('secrets.form.prefixHint') : undefined}
              mono
              disabled={disabled}
              containerClassName={PAIR_FIELD_CLASS}
              data-testid={`${testIdPrefix}-prefix`}
            />
          </div>
        </>
      )

    case 'basic':
      // `basic` — два поля: логин и пароль; пароль под маской с кнопкой
      // «показать/скрыть» (PROP-145, шаг 2c), значение в разметку не попадает.
      return (
        <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-basic`}>
          <TextField
            label={t('secrets.form.login')}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={values.login}
            onChange={(e) => onChange({ login: e.target.value })}
            error={errorOf('login')}
            description={withHints ? t('secrets.form.loginHint') : undefined}
            required
            mono
            disabled={disabled}
            containerClassName={PAIR_FIELD_CLASS}
            data-testid={`${testIdPrefix}-login`}
          />
          <SecretPasswordField
            label={t('secrets.form.password')}
            value={values.password}
            onChange={(e) => onChange({ password: e.target.value })}
            error={errorOf('password')}
            description={withHints ? t('secrets.form.passwordHint') : undefined}
            required
            mono
            disabled={disabled}
            revealResetKey={revealKey}
            containerClassName={PAIR_FIELD_CLASS}
            testId={`${testIdPrefix}-password`}
          />
        </div>
      )

    case 'pem':
      // PEM — многострочный текст: кнопки «показать» нет (это не однострочное
      // значение под маской, PROP-145).
      return (
        <TextArea
          label={t('secrets.form.pem')}
          rows={6}
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          value={values.value}
          onChange={(e) => onChange({ value: e.target.value })}
          error={errorOf('value')}
          description={withHints ? t('secrets.form.pemHint') : undefined}
          required
          mono
          disabled={disabled}
          data-testid={`${testIdPrefix}-value`}
        />
      )

    case 'keypair':
      return (
        <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-keypair`}>
          <TextArea
            label={t('secrets.form.privateKey')}
            rows={6}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            value={values.value}
            onChange={(e) => onChange({ value: e.target.value })}
            error={errorOf('value')}
            description={withHints ? t('secrets.form.privateKeyHint') : undefined}
            required
            mono
            disabled={disabled}
            containerClassName={PAIR_FIELD_CLASS}
            data-testid={`${testIdPrefix}-value`}
          />
          <TextArea
            label={t('secrets.form.publicKey')}
            rows={6}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            value={values.publicKey}
            onChange={(e) => onChange({ publicKey: e.target.value })}
            error={errorOf('publicKey')}
            description={withHints ? t('secrets.form.publicKeyHint') : undefined}
            mono
            disabled={disabled}
            containerClassName={PAIR_FIELD_CLASS}
            data-testid={`${testIdPrefix}-public-key`}
          />
        </div>
      )

    case 'dsn':
      return (
        <SecretPasswordField
          label={t('secrets.form.dsn')}
          value={values.value}
          onChange={(e) => onChange({ value: e.target.value })}
          error={errorOf('value')}
          description={withHints ? t('secrets.form.dsnHint') : undefined}
          required
          mono
          disabled={disabled}
          revealResetKey={revealKey}
          testId={`${testIdPrefix}-value`}
        />
      )

    case 'oauth2':
      return (
        <>
          <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-oauth2-meta`}>
            <TextField
              label={t('secrets.form.provider')}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={values.provider}
              onChange={(e) => onChange({ provider: e.target.value })}
              error={errorOf('provider')}
              description={withHints ? t('secrets.form.providerHint') : undefined}
              required
              mono
              disabled={disabled}
              containerClassName={PAIR_FIELD_CLASS}
              data-testid={`${testIdPrefix}-provider`}
            />
            <TextField
              label={t('secrets.form.scopes')}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={values.scopes}
              onChange={(e) => onChange({ scopes: e.target.value })}
              error={errorOf('scopes')}
              description={withHints ? t('secrets.form.scopesHint') : undefined}
              mono
              disabled={disabled}
              containerClassName={PAIR_FIELD_CLASS}
              data-testid={`${testIdPrefix}-scopes`}
            />
          </div>
          <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-oauth2-tokens`}>
            <SecretPasswordField
              label={t('secrets.form.accessToken')}
              value={values.value}
              onChange={(e) => onChange({ value: e.target.value })}
              error={errorOf('value')}
              description={withHints ? t('secrets.form.accessTokenHint') : undefined}
              required
              mono
              disabled={disabled}
              revealResetKey={revealKey}
              containerClassName={PAIR_FIELD_CLASS}
              testId={`${testIdPrefix}-value`}
            />
            <SecretPasswordField
              label={t('secrets.form.refreshToken')}
              value={values.refreshToken}
              onChange={(e) => onChange({ refreshToken: e.target.value })}
              description={withHints ? t('secrets.form.refreshTokenHint') : undefined}
              mono
              disabled={disabled}
              revealResetKey={revealKey}
              containerClassName={PAIR_FIELD_CLASS}
              testId={`${testIdPrefix}-refresh-token`}
            />
          </div>
        </>
      )

    case 'hash':
      return (
        <SecretPasswordField
          label={t('secrets.form.value')}
          value={values.value}
          onChange={(e) => onChange({ value: e.target.value })}
          error={errorOf('value')}
          description={t('secrets.form.hashHint')}
          required
          mono
          disabled={disabled}
          revealResetKey={revealKey}
          testId={`${testIdPrefix}-value`}
        />
      )

    default:
      return null
  }
}
