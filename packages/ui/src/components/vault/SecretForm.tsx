import { useEffect, useState } from 'react'
import { DEFAULT_TOKEN_HEADER, DEFAULT_TOKEN_PREFIX, VAULT_SECRET_KINDS } from '@itphx/synth-shared/types'
import type { VaultSecretKind, VaultSecretMeta } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { TextField } from '@/components/ui/settings'

/** Значения формы секрета (в API уходят после нормализации в вызывающем коде). */
export interface SecretFormValues {
  name: string
  kind: VaultSecretKind
  /** Значение секрета — **только** при создании (write-only, PROP-145). */
  value: string
  /** Заголовок передачи токена (`kind: 'token'`). */
  header: string
  /** Префикс значения заголовка (`kind: 'token'`). */
  prefix: string
  /** Срок действия (ISO-8601; пусто — бессрочно). */
  expiresAt: string
}

export interface SecretFormProps {
  /**
   * `create` — новая запись (значение вводится), `edit` — только метаданные:
   * значение меняется отдельной операцией «Ротировать значение» (PROP-145).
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

/** Значения формы из записи: `kindSpec` даёт заголовок/префикс токена. */
export function secretFormValues(secret?: VaultSecretMeta | null): SecretFormValues {
  return {
    name: secret?.name ?? '',
    kind: secret?.kind ?? 'token',
    value: '',
    header: secret?.kindSpec?.header ?? DEFAULT_TOKEN_HEADER,
    prefix: secret?.kindSpec?.prefix ?? DEFAULT_TOKEN_PREFIX,
    expiresAt: secret?.expiresAt ?? '',
  }
}

/**
 * PROP-145: форма секрета (создание и метаданные).
 *
 * Значение — `type="password"` без автозаполнения и без подсказок браузера:
 * поле write-only, после сохранения показывается только маска. Для
 * `kind: 'hash'` подпись честно сообщает, что значение необратимо.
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
  const [nameError, setNameError] = useState<string | null>(null)
  const [valueError, setValueError] = useState<string | null>(null)

  // Форма переиспользуется между записями (правка другой карточки) — черновик
  // обязан следовать за исходной записью, иначе поля показывали бы прошлый секрет.
  useEffect(() => {
    setValues(secretFormValues(secret))
    setNameError(null)
    setValueError(null)
  }, [secret])

  const update = <K extends keyof SecretFormValues>(key: K, value: SecretFormValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }))
  }

  const isToken = values.kind === 'token'
  const isHash = values.kind === 'hash'

  const handleSubmit = () => {
    const name = values.name.trim()
    const value = values.value
    if (!name) {
      setNameError(t('secrets.form.nameRequired'))
      return
    }
    if (mode === 'create' && !value) {
      setValueError(t('secrets.form.valueRequired'))
      return
    }
    setNameError(null)
    setValueError(null)
    onSubmit({ ...values, name })
  }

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
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}

      <TextField
        label={t('secrets.form.name')}
        value={values.name}
        onChange={(e) => {
          update('name', e.target.value)
          if (nameError) setNameError(null)
        }}
        error={nameError ?? undefined}
        placeholder={t('secrets.form.namePlaceholder')}
        required
        data-testid={`${testIdPrefix}-name`}
      />

      {mode === 'create' && (
        <>
          <label className="block space-y-1 min-w-0">
            <span className="block text-xs font-medium text-foreground">{t('secrets.form.kind')}</span>
            <select
              value={values.kind}
              onChange={(e) => update('kind', e.target.value as VaultSecretKind)}
              aria-label={t('secrets.form.kind')}
              data-testid={`${testIdPrefix}-kind`}
              className="w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            >
              {VAULT_SECRET_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`secrets.kind.${kind}`)}
                </option>
              ))}
            </select>
          </label>

          <TextField
            label={t('secrets.form.value')}
            type="password"
            autoComplete="new-password"
            value={values.value}
            onChange={(e) => {
              update('value', e.target.value)
              if (valueError) setValueError(null)
            }}
            error={valueError ?? undefined}
            description={isHash ? t('secrets.form.hashHint') : t('secrets.form.valueHint')}
            required
            mono
            data-testid={`${testIdPrefix}-value`}
          />
        </>
      )}

      {isToken && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 min-w-0">
          <TextField
            label={t('secrets.form.header')}
            value={values.header}
            onChange={(e) => update('header', e.target.value)}
            placeholder={DEFAULT_TOKEN_HEADER}
            description={t('secrets.form.headerHint')}
            mono
            data-testid={`${testIdPrefix}-header`}
          />
          <TextField
            label={t('secrets.form.prefix')}
            value={values.prefix}
            onChange={(e) => update('prefix', e.target.value)}
            placeholder={DEFAULT_TOKEN_PREFIX}
            description={t('secrets.form.prefixHint')}
            mono
            data-testid={`${testIdPrefix}-prefix`}
          />
        </div>
      )}

      <TextField
        label={t('secrets.form.expiresAt')}
        value={values.expiresAt}
        onChange={(e) => update('expiresAt', e.target.value)}
        placeholder="2027-01-01"
        description={t('secrets.form.expiresAtHint')}
        mono
        data-testid={`${testIdPrefix}-expires`}
      />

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
          disabled={saving}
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
