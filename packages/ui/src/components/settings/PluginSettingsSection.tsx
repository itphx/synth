import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { PackSettingsField, PackSettingsSchema } from '@itphx/synth-shared'

import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { synthApi } from '@/lib/api/synthApi'
import type { PluginSettingsResponse } from '@/lib/api/synthApi'
import { usePluginsStore } from '@/stores/pluginsStore'
import { Button } from '../ui/button'
import {
  NumberField,
  SelectField,
  TextField,
  ToggleField,
} from '../ui/settings'
import { SelectContent, SelectItem } from '../ui/select'

/**
 * ADR-160 (Ф5, S6): секция настроек плагина — форма, генерируемая из схемы
 * `provides.settings` манифеста (`GET/PUT /api/v2/plugins/:name/settings`).
 *
 * Поля схемы (упрощённая JSON-Schema):
 * - `boolean` → переключатель (`ToggleField`);
 * - `number`/`integer` → числовое поле (`NumberField`, `min`/`max` из схемы);
 * - `string` с `enum` → выпадающий список (`SelectField`);
 * - `string` без `enum` → текстовое поле (`TextField`);
 * - `object` → группа вложенных полей с подзаголовком.
 *
 * Схемы нет — секция не показывает форму (сообщение «схема не объявлена»).
 * Ошибки валидации приходят с сервера (`400 VALIDATION_ERROR` + детали).
 */

/** Обычный объект (не массив, не null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Значения по умолчанию из схемы (`default` поля / вложенные объекты). */
export function buildSchemaDefaults(
  properties: Record<string, PackSettingsField> | undefined,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  if (!properties) return result
  for (const [key, field] of Object.entries(properties)) {
    if (field.default !== undefined) {
      result[key] = field.default
    } else if (field.type === 'object' && field.properties) {
      result[key] = buildSchemaDefaults(field.properties)
    }
  }
  return result
}

/** Глубокое слияние дефолтов схемы с сохранёнными значениями. */
export function mergeSettingsWithDefaults(
  schema: PackSettingsSchema,
  saved: Record<string, unknown>,
): Record<string, unknown> {
  const defaults = buildSchemaDefaults(schema.properties)
  const merge = (
    base: Record<string, unknown>,
    override: Record<string, unknown>,
    properties: Record<string, PackSettingsField> | undefined,
  ): Record<string, unknown> => {
    const result: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(override)) {
      const field = properties?.[key]
      if (field?.type === 'object' && isPlainObject(value)) {
        const baseNested = isPlainObject(result[key]) ? (result[key] as Record<string, unknown>) : {}
        result[key] = merge(baseNested, value, field.properties)
      } else {
        result[key] = value
      }
    }
    return result
  }
  return merge(defaults, saved, schema.properties)
}

/** Убрать `undefined`-значения (неотредактированные поля без дефолта). */
export function cleanSettingsValues(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue
    result[key] = isPlainObject(raw) ? cleanSettingsValues(raw) : raw
  }
  return result
}

interface SettingsFieldsProps {
  properties: Record<string, PackSettingsField>
  values: Record<string, unknown>
  onChange: (key: string, value: unknown) => void
  disabled?: boolean
  /** Префикс `data-testid` для полей (`plugin-setting-<key>`). */
  testIdPrefix?: string
}

/** Рекурсивный рендер полей схемы настроек. */
function SettingsFields({
  properties,
  values,
  onChange,
  disabled = false,
  testIdPrefix = '',
}: SettingsFieldsProps) {
  const prefix = testIdPrefix
  return (
    <>
      {Object.entries(properties).map(([key, field]) => {
        const value = values[key]
        const label = field.title ?? key
        const description = field.description
        const testId = `${prefix}${key}`

        switch (field.type) {
          case 'boolean':
            return (
              <div key={key} data-testid={`plugin-setting-field-${testId}`}>
                <ToggleField
                  label={label}
                  description={description}
                  enabled={Boolean(value)}
                  onToggle={() => onChange(key, !value)}
                  disabled={disabled}
                  ariaLabel={label}
                />
              </div>
            )
          case 'number':
          case 'integer':
            return (
              <div key={key} data-testid={`plugin-setting-field-${testId}`}>
                <NumberField
                  label={label}
                  description={description}
                  value={typeof value === 'number' || typeof value === 'string' ? String(value) : ''}
                  min={field.minimum}
                  max={field.maximum}
                  step={field.type === 'integer' ? 1 : 'any'}
                  disabled={disabled}
                  data-testid={`plugin-setting-${testId}`}
                  onChange={(event) => {
                    const raw = event.target.value
                    if (raw === '') {
                      onChange(key, undefined)
                      return
                    }
                    const parsed = Number(raw)
                    onChange(key, Number.isFinite(parsed) ? parsed : raw)
                  }}
                />
              </div>
            )
          case 'string': {
            const options = field.enum?.filter(
              (item): item is string => typeof item === 'string',
            )
            if (options && options.length > 0) {
              const stringValue = typeof value === 'string' ? value : (options[0] ?? '')
              return (
                <div key={key} data-testid={`plugin-setting-field-${testId}`}>
                  <SelectField
                    label={label}
                    description={description}
                    value={stringValue}
                    onValueChange={(next) => onChange(key, next)}
                    disabled={disabled}
                    triggerTestId={`plugin-setting-${testId}`}
                    items={options.map((option) => ({ label: option, value: option }))}
                  >
                    <SelectContent>
                      {options.map((option) => (
                        <SelectItem key={option} value={option}>
                          {option}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </SelectField>
                </div>
              )
            }
            return (
              <div key={key} data-testid={`plugin-setting-field-${testId}`}>
                <TextField
                  label={label}
                  description={description}
                  value={typeof value === 'string' ? value : ''}
                  disabled={disabled}
                  data-testid={`plugin-setting-${testId}`}
                  onChange={(event) => onChange(key, event.target.value)}
                />
              </div>
            )
          }
          case 'object': {
            const nested = isPlainObject(value) ? value : {}
            return (
              <fieldset
                key={key}
                data-testid={`plugin-setting-group-${testId}`}
                className="space-y-2 rounded-lg border border-border/60 p-2.5 min-w-0"
              >
                <legend className="px-1 text-xs font-medium text-muted-foreground">
                  {label}
                </legend>
                {description && (
                  <p className="text-xs text-muted-foreground break-words">{description}</p>
                )}
                <SettingsFields
                  properties={field.properties ?? {}}
                  values={nested}
                  onChange={(nestedKey, nestedValue) =>
                    onChange(key, { ...nested, [nestedKey]: nestedValue })
                  }
                  disabled={disabled}
                  testIdPrefix={`${testId}.`}
                />
              </fieldset>
            )
          }
        }
      })}
    </>
  )
}

export interface PluginSettingsFormProps {
  /** Схема настроек из манифеста (`provides.settings`). */
  schema: PackSettingsSchema
  /** Сохранённые значения (`settings` из ответа GET). */
  initial: Record<string, unknown>
  /** Сохранить значения (PUT). */
  onSave: (settings: Record<string, unknown>) => void
  saving?: boolean
  /** Ошибка сохранения (текст с сервера). */
  error?: string | null
  /** Признак успешного сохранения (статус «Сохранено»). */
  saved?: boolean
  disabled?: boolean
}

/** Чистая форма настроек плагина (управляется из `PluginSettingsSection`). */
export function PluginSettingsForm({
  schema,
  initial,
  onSave,
  saving = false,
  error = null,
  saved = false,
  disabled = false,
}: PluginSettingsFormProps) {
  const { t } = useI18n()
  const initialKey = useMemo(() => JSON.stringify(initial), [initial])
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    mergeSettingsWithDefaults(schema, initial),
  )

  // Внешнее значение (перечитывание после события или сохранения) — сбросить
  // черновик только при смене серверного снимка.
  const lastInitialKeyRef = useRef(initialKey)
  useEffect(() => {
    if (lastInitialKeyRef.current === initialKey) return
    lastInitialKeyRef.current = initialKey
    setValues(mergeSettingsWithDefaults(schema, initial))
  }, [initialKey, initial, schema])

  const properties = schema.properties ?? {}

  return (
    <div className="space-y-3 min-w-0" data-testid="plugin-settings-form">
      {schema.title && (
        <p className="text-xs text-muted-foreground break-words">
          {schema.title}
          {schema.description ? ` — ${schema.description}` : ''}
        </p>
      )}
      {Object.keys(properties).length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="plugin-settings-empty">
          {t('plugins.pluginSettings.empty')}
        </p>
      ) : (
        <SettingsFields
          properties={properties}
          values={values}
          onChange={(key, value) => setValues((prev) => ({ ...prev, [key]: value }))}
          disabled={disabled || saving}
        />
      )}

      {error && (
        <div
          role="alert"
          data-testid="plugin-settings-error"
          className="rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive break-words"
        >
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <Button
          variant="primary"
          size="sm"
          onClick={() => onSave(cleanSettingsValues(values))}
          disabled={disabled || saving}
          data-testid="plugin-settings-save"
        >
          {saving ? t('plugins.pluginSettings.saving') : t('plugins.pluginSettings.save')}
        </Button>
        {saved && (
          <span
            data-testid="plugin-settings-saved"
            className="text-xs text-status-success"
          >
            {t('plugins.pluginSettings.saved')}
          </span>
        )}
      </div>
    </div>
  )
}

/** Ответ `GET /plugins/:name/settings` с обязательным именем плагина. */
function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

export interface PluginSettingsSectionProps {
  /** Имя плагина. */
  pluginName: string
}

/**
 * Секция «Настройки» карточки плагина: грузит `GET /plugins/:name/settings`,
 * показывает форму по схеме, сохраняет `PUT`.
 */
export function PluginSettingsSection({ pluginName }: PluginSettingsSectionProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const [data, setData] = useState<PluginSettingsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setData(await synthApi.getPluginSettings(pluginName))
    } catch (err) {
      setLoadError(
        t('plugins.pluginSettings.loadError', {
          error: errorText(err, t('common.error')),
        }),
      )
    } finally {
      setLoading(false)
    }
  }, [pluginName, t])

  useEffect(() => {
    void load()
  }, [load])

  // Событие `plugins.updated` (в т. ч. `action: 'settings'` из другого клиента) —
  // форма перечитывает значение без перезагрузки страницы.
  const revision = usePluginsStore((s) => s.revision)
  const loadedRevisionRef = useRef(revision)
  useEffect(() => {
    if (loadedRevisionRef.current === revision) return
    loadedRevisionRef.current = revision
    void load()
  }, [revision, load])

  const handleSave = useCallback(
    async (settings: Record<string, unknown>) => {
      if (saving) return
      setSaving(true)
      setSaveError(null)
      setSaved(false)
      try {
        const response = await synthApi.updatePluginSettings(pluginName, settings)
        setData((prev) => ({
          ...(prev ?? { plugin: pluginName, settings: {} }),
          settings: response.settings,
        }))
        setSaved(true)
        notify({
          text: t('plugins.pluginSettings.saved'),
          type: 'success',
          category: 'system',
        })
      } catch (err) {
        setSaveError(
          t('plugins.pluginSettings.saveError', {
            error: errorText(err, t('common.error')),
          }),
        )
      } finally {
        setSaving(false)
      }
    },
    [notify, pluginName, saving, t],
  )

  return (
    <div
      data-testid={`plugin-settings-section-${pluginName}`}
      className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-2.5 min-w-0"
    >
      <div className="text-xs font-medium text-foreground">
        {t('plugins.pluginSettings.title')}
      </div>

      {loading && !data && (
        <div className="text-xs text-muted-foreground">
          {t('plugins.pluginSettings.loading')}
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          data-testid="plugin-settings-load-error"
          className="rounded-lg bg-destructive/10 p-2.5 text-xs text-destructive break-words"
        >
          {loadError}
        </div>
      )}

      {data && !data.schema && (
        <p className="text-xs text-muted-foreground" data-testid="plugin-settings-no-schema">
          {t('plugins.pluginSettings.noSchema')}
        </p>
      )}

      {data?.schema && (
        <PluginSettingsForm
          schema={data.schema}
          initial={data.settings}
          onSave={(settings) => void handleSave(settings)}
          saving={saving}
          error={saveError}
          saved={saved}
        />
      )}
    </div>
  )
}
