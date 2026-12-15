import { useState, type ChangeEvent, type CSSProperties } from 'react'
import type { VaultSecretKind } from '@itphx/synth-shared'
import { VAULT_SECRET_VALUE_MAX } from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import {
  SECRET_VALIDATION_MESSAGE_KEYS,
  normalizeKvRows,
  secretValidationParams,
  type SecretFieldKey,
  type SecretFormValues,
  type SecretKvRow,
  type SecretValidationErrors,
} from '@/lib/vault/secretValidation'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { PanelField, PanelInput } from '@/components/ui/PanelControls'
import { TextArea } from '@/components/ui/settings'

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
const PAIR_FIELD_CLASS = 'min-w-0 [&>span:first-child]:min-h-5'

/**
 * Маска **многострочного** значения (ADR-151: `text` и значения строк `kv`).
 *
 * `type="password"` у `textarea` не существует, а `-webkit-text-security` в
 * Firefox молча игнорируется (значение оказалось бы открытым текстом). Поэтому
 * глифы не рисуются вообще: текст прозрачный, вместо него — размытие тенью
 * (`text-shadow` работает во всех движках). Значение остаётся в поле ввода: в
 * разметку, `title`/`aria-label` и тосты оно не попадает никогда.
 */
const MASKED_VALUE_STYLE: CSSProperties = {
  color: 'transparent',
  textShadow: '0 0 6px var(--color-foreground)',
}

/**
 * Строк в значении (для счётчика `text`): пустое — ноль строк, иначе число
 * переводов строк плюс первая.
 */
function countLines(value: string): number {
  return value === '' ? 0 : value.split('\n').length
}

/**
 * «Показать/скрыть» на всю форму (ADR-151): у `kv` строк много, а состояние
 * раскрытия одно — иначе «показать» пришлось бы нажимать на каждой строке.
 * Смена контекста (другой вид записи, новая отправка) снова скрывает значение.
 */
function useRevealState(revealResetKey: string): [boolean, () => void] {
  const [revealed, setRevealed] = useState(false)
  const [resetKey, setResetKey] = useState(revealResetKey)
  // Сброс — прямо в рендере («adjust state during render»), без мигания кадра.
  if (resetKey !== revealResetKey) {
    setResetKey(revealResetKey)
    setRevealed(false)
  }
  return [revealed, () => setRevealed((value) => !value)]
}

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
  label,
  description,
  error,
  mono,
  value,
  onChange,
  required,
  disabled,
  revealResetKey = '',
  containerClassName,
  testId,
}: {
  label: string
  description?: string
  error?: string
  mono?: boolean
  value: string
  onChange: (event: ChangeEvent<HTMLInputElement>) => void
  required?: boolean
  disabled?: boolean
  /** Сброс «показать» (см. `SecretValueFieldsProps.revealResetKey`). */
  revealResetKey?: string
  containerClassName?: string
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
  const revealLabel = revealed ? t('secrets.form.hideValue') : t('secrets.form.showValue')

  return (
    <PanelField label={label} className={cn('min-w-0', containerClassName)}>
      <div className="relative min-w-0">
        <PanelInput
          type={revealed ? 'text' : 'password'}
          autoComplete="off"
          spellCheck={false}
          // Менеджер паролей не должен предлагать сохранение значения секрета.
          data-1p-ignore
          value={value}
          onChange={onChange}
          required={required}
          disabled={disabled}
          className={cn(
            mono && 'font-mono',
            error && 'border-destructive',
            'pr-10',
          )}
          data-testid={testId}
        />
        <div className="absolute inset-y-0 right-1 flex items-center">
          {/* Кнопка «показать/скрыть» — **внутри** поля справа: когда поле пустое
              или с ошибкой, она не смещается под ним (PROP-145). */}
          <Button
            variant="ghost"
            size="sm"
            className="size-7 p-0"
            onClick={() => setRevealed((value) => !value)}
            aria-pressed={revealed}
            aria-label={revealLabel}
            title={revealLabel}
            disabled={disabled}
            data-testid={`${testId}-toggle`}
          >
            <Icon name={revealed ? 'eye-off' : 'eye'} className="size-4" />
          </Button>
        </div>
      </div>
      {description && (
        <span className="block text-xs text-muted-foreground break-words">{description}</span>
      )}
      {error && <span className="block text-xs text-destructive">{error}</span>}
    </PanelField>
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
 *
 * Виды-документы (ADR-151): `text` — одна многострочная `textarea` под маской,
 * `kv` — список строк «ключ + значение» (ключ открыт, значение под маской),
 * с кнопками добавления/удаления строк и общим на форму «показать значение».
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
    return code ? t(SECRET_VALIDATION_MESSAGE_KEYS[code], secretValidationParams(code)) : undefined
  }

  // Сброс раскрытия: вид записи (смена вида) и внешний ключ (новая отправка).
  const revealKey = `${kind}:${revealResetKey ?? ''}`
  /** Общее на форму «показать значение» (многострочные виды: `text`, `kv`). */
  const [revealed, toggleReveal] = useRevealState(revealKey)
  const revealLabel = revealed ? t('secrets.form.hideValue') : t('secrets.form.showValue')

  /** Строка `kv` по индексу: список показывается через `normalizeKvRows`. */
  const setRow = (index: number, patch: Partial<SecretKvRow>) => {
    const next = normalizeKvRows(values.rows)
    next[index] = { ...next[index]!, ...patch }
    onChange({ rows: next })
  }

  const addRow = () => {
    onChange({ rows: [...normalizeKvRows(values.rows), { key: '', value: '' }] })
  }

  const removeRow = (index: number) => {
    onChange({ rows: normalizeKvRows(values.rows).filter((_, i) => i !== index) })
  }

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
            <PanelField label={t('secrets.form.header')} className={PAIR_FIELD_CLASS}>
              <PanelInput
                type="text"
                autoComplete="off"
                spellCheck={false}
                // Дефолт показываем подсказкой внутри поля (PROP-145, шаг 2c):
                // подпись не должна содержать «(по умолчанию …)».
                placeholder="Authorization"
                value={values.header}
                onChange={(e) => onChange({ header: e.target.value })}
                required
                disabled={disabled}
                className={cn('font-mono', errorOf('header') && 'border-destructive')}
                data-testid={`${testIdPrefix}-header`}
              />
              {withHints && (
                <span className="block text-xs text-muted-foreground break-words">
                  {t('secrets.form.headerHint')}
                </span>
              )}
              {errorOf('header') && (
                <span className="block text-xs text-destructive">{errorOf('header')}</span>
              )}
            </PanelField>
            <PanelField label={t('secrets.form.prefix')} className={PAIR_FIELD_CLASS}>
              <PanelInput
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="Bearer "
                value={values.prefix}
                onChange={(e) => onChange({ prefix: e.target.value })}
                disabled={disabled}
                className="font-mono"
                data-testid={`${testIdPrefix}-prefix`}
              />
              {withHints && (
                <span className="block text-xs text-muted-foreground break-words">
                  {t('secrets.form.prefixHint')}
                </span>
              )}
            </PanelField>
          </div>
        </>
      )

    case 'basic':
      // `basic` — два поля: логин и пароль; пароль под маской с кнопкой
      // «показать/скрыть» (PROP-145, шаг 2c), значение в разметку не попадает.
      return (
        <div className={PAIR_GRID_CLASS} data-testid={`${testIdPrefix}-pair-basic`}>
          <PanelField label={t('secrets.form.login')} className={PAIR_FIELD_CLASS}>
            <PanelInput
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={values.login}
              onChange={(e) => onChange({ login: e.target.value })}
              required
              disabled={disabled}
              className={cn('font-mono', errorOf('login') && 'border-destructive')}
              data-testid={`${testIdPrefix}-login`}
            />
            {withHints && (
              <span className="block text-xs text-muted-foreground break-words">
                {t('secrets.form.loginHint')}
              </span>
            )}
            {errorOf('login') && (
              <span className="block text-xs text-destructive">{errorOf('login')}</span>
            )}
          </PanelField>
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
            <PanelField label={t('secrets.form.provider')} className={PAIR_FIELD_CLASS}>
              <PanelInput
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={values.provider}
                onChange={(e) => onChange({ provider: e.target.value })}
                required
                disabled={disabled}
                className={cn('font-mono', errorOf('provider') && 'border-destructive')}
                data-testid={`${testIdPrefix}-provider`}
              />
              {withHints && (
                <span className="block text-xs text-muted-foreground break-words">
                  {t('secrets.form.providerHint')}
                </span>
              )}
              {errorOf('provider') && (
                <span className="block text-xs text-destructive">{errorOf('provider')}</span>
              )}
            </PanelField>
            <PanelField label={t('secrets.form.scopes')} className={PAIR_FIELD_CLASS}>
              <PanelInput
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={values.scopes}
                onChange={(e) => onChange({ scopes: e.target.value })}
                disabled={disabled}
                className="font-mono"
                data-testid={`${testIdPrefix}-scopes`}
              />
              {withHints && (
                <span className="block text-xs text-muted-foreground break-words">
                  {t('secrets.form.scopesHint')}
                </span>
              )}
            </PanelField>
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

    case 'text':
      // ADR-151: `text` — произвольный многострочный документ. Маска та же, что
      // у `password`-полей, но через прозрачный текст + размытие (у `textarea`
      // нет `type`), а «показать/скрыть» — одна кнопка под полем: абсолютная
      // кнопка внутри многострочного поля смещалась бы от числа строк и ошибки.
      return (
        <div className="space-y-1 min-w-0" data-testid={`${testIdPrefix}-text`}>
          <TextArea
            label={t('secrets.form.value')}
            rows={6}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            value={values.value}
            onChange={(e) => onChange({ value: e.target.value })}
            error={errorOf('value')}
            description={withHints ? t('secrets.form.textHint') : undefined}
            required
            mono
            disabled={disabled}
            style={revealed ? undefined : MASKED_VALUE_STYLE}
            data-testid={`${testIdPrefix}-value`}
          />
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            {/* Счётчик длины и строк: без него лимит `VAULT_SECRET_VALUE_MAX`
                был бы невидим до отказа сервера. Содержимого в нём нет. */}
            <span
              className="min-w-0 break-words text-[0.625rem] text-muted-foreground"
              data-testid={`${testIdPrefix}-value-counter`}
            >
              {t('secrets.form.textSize', {
                chars: values.value.length,
                max: VAULT_SECRET_VALUE_MAX,
                lines: countLines(values.value),
              })}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 gap-1"
              onClick={toggleReveal}
              aria-pressed={revealed}
              aria-label={revealLabel}
              title={revealLabel}
              disabled={disabled}
              data-testid={`${testIdPrefix}-value-toggle`}
            >
              <Icon name={revealed ? 'eye-off' : 'eye'} className="size-4" />
              {revealLabel}
            </Button>
          </div>
        </div>
      )

    case 'kv': {
      // ADR-151: `kv` — список строк «ключ + значение», а не JSON руками: имена
      // ключей видны, значения — под маской, дубликаты/невалидные имена ловятся
      // до отправки (сервер отверг бы такое `400 VALIDATION_ERROR`).
      const rows = normalizeKvRows(values.rows)
      const listError = errorOf('kv')
      return (
        <div className="space-y-2 min-w-0" data-testid={`${testIdPrefix}-kv`}>
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <span className="min-w-0 text-xs font-medium text-foreground">
              {t('secrets.form.kvTitle')}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 gap-1"
              onClick={toggleReveal}
              aria-pressed={revealed}
              aria-label={revealLabel}
              title={revealLabel}
              disabled={disabled}
              data-testid={`${testIdPrefix}-kv-reveal`}
            >
              <Icon name={revealed ? 'eye-off' : 'eye'} className="size-4" />
              {revealLabel}
            </Button>
          </div>

          {rows.map((row, index) => (
            <div
              key={index}
              // Ключ узкий, значение широкое, кнопка удаления — по нижней границе
              // поля, чтобы не съезжать при подсказке/ошибке.
              className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] min-w-0"
              data-testid={`${testIdPrefix}-kv-row-${index}`}
            >
              <PanelField label={t('secrets.form.kvKey')} className={PAIR_FIELD_CLASS}>
                <PanelInput
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  // Менеджер паролей не должен подставлять сюда сохранённые логины.
                  data-1p-ignore
                  value={row.key}
                  onChange={(e) => setRow(index, { key: e.target.value })}
                  required
                  disabled={disabled}
                  className={cn('font-mono', errorOf(`kv${index}.key`) && 'border-destructive')}
                  data-testid={`${testIdPrefix}-kv-row-${index}-key`}
                />
                {errorOf(`kv${index}.key`) && (
                  <span className="block text-xs text-destructive">
                    {errorOf(`kv${index}.key`)}
                  </span>
                )}
              </PanelField>
              <TextArea
                label={t('secrets.form.kvValue')}
                rows={2}
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore
                value={row.value}
                onChange={(e) => setRow(index, { value: e.target.value })}
                error={errorOf(`kv${index}.value`)}
                required
                mono
                disabled={disabled}
                containerClassName={PAIR_FIELD_CLASS}
                style={revealed ? undefined : MASKED_VALUE_STYLE}
                data-testid={`${testIdPrefix}-kv-row-${index}-value`}
              />
              <Button
                variant="ghost"
                size="sm"
                className="size-7 shrink-0 p-0"
                onClick={() => removeRow(index)}
                aria-label={t('secrets.form.kvRemove')}
                title={t('secrets.form.kvRemove')}
                disabled={disabled}
                data-testid={`${testIdPrefix}-kv-remove-${index}`}
              >
                <Icon name="delete-bin" className="size-4" />
              </Button>
            </div>
          ))}

          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Button
              variant="outline"
              size="sm"
              className="shrink-0 gap-1"
              onClick={addRow}
              disabled={disabled}
              data-testid={`${testIdPrefix}-kv-add`}
            >
              <Icon name="add" className="size-3.5" />
              {t('secrets.form.kvAdd')}
            </Button>
            {/* Агрегатная ошибка списка (число ключей, размер JSON) — под списком. */}
            {listError && (
              <span
                className="min-w-0 break-words text-[0.6875rem] text-destructive"
                data-testid={`${testIdPrefix}-kv-error`}
              >
                {listError}
              </span>
            )}
          </div>
        </div>
      )
    }

    default:
      return null
  }
}
