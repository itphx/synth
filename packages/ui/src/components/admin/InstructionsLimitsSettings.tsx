import { useCallback, useEffect, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useNotification } from '@/hooks/useNotification'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import {
  NumberField,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings'
import {
  INSTRUCTIONS_LIMITS_BOUNDS,
  deleteInstructionsLimits,
  fetchInstructionsLimits,
  putInstructionsLimits,
  type InstructionsLimits,
  type InstructionsLimitsSettings,
  type InstructionsLimitsSource,
} from '@/lib/api/instructionsLimits'

/** Бейдж состояния — общий вид с соседними блоками «Управления контекстом». */
const BADGE = 'rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

/** Цвет бейджа источника настройки. */
const SOURCE_BADGE_CLASS: Record<InstructionsLimitsSource, string> = {
  runtime: 'bg-primary/15 text-primary',
  config: 'bg-muted text-muted-foreground',
  default: 'bg-muted text-muted-foreground',
}

type LimitKey = keyof InstructionsLimits

interface LimitFieldConfig {
  key: LimitKey
  labelKey: string
  hintKey: string
  testId: string
}

const LIMIT_FIELDS: readonly LimitFieldConfig[] = [
  {
    key: 'maxChars',
    labelKey: 'settings.instructionsLimits.field.maxChars',
    hintKey: 'settings.instructionsLimits.field.maxChars.hint',
    testId: 'instructions-limits-max-chars',
  },
  {
    key: 'lazyMaxChars',
    labelKey: 'settings.instructionsLimits.field.lazyMaxChars',
    hintKey: 'settings.instructionsLimits.field.lazyMaxChars.hint',
    testId: 'instructions-limits-lazy-max-chars',
  },
  {
    key: 'totalMaxChars',
    labelKey: 'settings.instructionsLimits.field.totalMaxChars',
    hintKey: 'settings.instructionsLimits.field.totalMaxChars.hint',
    testId: 'instructions-limits-total-max-chars',
  },
]

/** Разбор числового поля: число либо ключ ошибки (границы — общие с API). */
function parseLimitInput(
  key: LimitKey,
  raw: string,
): { value: number } | { min: number; max: number } {
  const trimmed = raw.trim()
  const bounds = INSTRUCTIONS_LIMITS_BOUNDS[key]
  const value = Number(trimmed)
  if (
    !trimmed ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    return bounds
  }
  return { value }
}

/**
 * ADR-072: блок «Проектные инструкции» в админ-разделе «Управление контекстом».
 *
 * Настройка уровня инстанса (`GET/PUT/DELETE /api/v2/settings/instructions`):
 * `context.instructions.maxChars` (корневой файл), `lazyMaxChars` (подкаталоги)
 * и `totalMaxChars` (порог предупреждения над композером).
 * Паттерн сохранения — как у соседних блоков: числа сохраняются по завершении
 * ввода (`blur`/Enter), валидация до PUT, при ошибке — откат к последнему
 * серверному значению. Мутации — ADMIN (guard сервера).
 */
export function InstructionsLimitsSettings() {
  const { t } = useI18n()
  const { notify } = useNotification()

  const [info, setInfo] = useState<InstructionsLimitsSettings | null>(null)
  const [values, setValues] = useState<InstructionsLimits | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** Имя сохраняемого поля (или `reset`) — держит контролы в состоянии «занято». */
  const [saving, setSaving] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  /** Черновики числовых полей: коммит по blur/Enter, а не на каждое нажатие. */
  const [drafts, setDrafts] = useState<Partial<Record<LimitKey, string>>>({})
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<LimitKey, string>>>({})

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const next = await fetchInstructionsLimits()
      setInfo(next)
      setValues(next.limits)
      setDrafts({})
      setFieldErrors({})
    } catch (err) {
      setLoadError(
        err instanceof Error && err.message
          ? err.message
          : t('settings.instructionsLimits.loadError'),
      )
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  const source: InstructionsLimitsSource = info?.source ?? 'default'
  const canReset = source === 'runtime'
  const busy = saving !== null

  const commit = useCallback(
    async (patch: Partial<InstructionsLimits>) => {
      if (!values || busy) return
      const previous = values
      setSaving(Object.keys(patch)[0] ?? 'save')
      setActionError(null)
      setFieldErrors({})
      setValues({ ...values, ...patch })
      try {
        const updated = await putInstructionsLimits(patch)
        setInfo(updated)
        setValues(updated.limits)
        setDrafts({})
        notify({
          text: t('settings.instructionsLimits.saved'),
          type: 'success',
          category: 'system',
        })
      } catch (err) {
        // Сервер отклонил значение — возвращаемся к последнему известному состоянию.
        setValues(previous)
        setDrafts({})
        setActionError(
          t('settings.instructionsLimits.saveError', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
        )
      } finally {
        setSaving(null)
      }
    },
    [busy, notify, t, values],
  )

  const handleReset = useCallback(async () => {
    if (busy) return
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('settings.instructionsLimits.resetConfirm'),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    setSaving('reset')
    setActionError(null)
    try {
      const updated = await deleteInstructionsLimits()
      setInfo(updated)
      setValues(updated.limits)
      setDrafts({})
      setFieldErrors({})
      notify({
        text: t('settings.instructionsLimits.resetDone'),
        type: 'success',
        category: 'system',
      })
    } catch (err) {
      setActionError(
        t('settings.instructionsLimits.resetError', {
          error: err instanceof Error ? err.message : t('common.error'),
        }),
      )
    } finally {
      setSaving(null)
    }
  }, [busy, notify, t])

  const handleNumberBlur = useCallback(
    (key: LimitKey) => {
      if (!values || busy) return
      const raw = drafts[key]
      if (raw === undefined) return
      const parsed = parseLimitInput(key, raw)
      if ('min' in parsed) {
        setFieldErrors((prev) => ({
          ...prev,
          [key]: t('settings.instructionsLimits.field.range', {
            min: parsed.min,
            max: parsed.max,
          }),
        }))
        return
      }
      setFieldErrors((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      if (parsed.value === values[key]) {
        setDrafts((prev) => {
          const next = { ...prev }
          delete next[key]
          return next
        })
        return
      }
      void commit({ [key]: parsed.value } as Partial<InstructionsLimits>)
    },
    [busy, commit, drafts, t, values],
  )

  return (
    <SettingsSection
      id="context-instructions"
      title={t('settings.instructionsLimits.title')}
      description={t('settings.instructionsLimits.description')}
      tooltip={t('settings.help.contextManagement.section.context-instructions')}
    >
      {loadError && (
        <div
          role="alert"
          data-testid="instructions-limits-load-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0"
        >
          <span className="min-w-0 break-words">{loadError}</span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void load()}
            disabled={loading}
            data-testid="instructions-limits-retry"
          >
            <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
            {t('settings.instructionsLimits.retry')}
          </Button>
        </div>
      )}

      {loading && !info && (
        <div
          className="py-3 text-center text-xs text-muted-foreground"
          data-testid="instructions-limits-loading"
        >
          {t('common.loading')}
        </div>
      )}

      {info && values && (
        <>
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span
              data-testid="instructions-limits-source-badge"
              className={cn(BADGE, SOURCE_BADGE_CLASS[source])}
            >
              {t(`settings.instructionsLimits.source.${source}`)}
            </span>
            {saving && (
              <span
                data-testid="instructions-limits-saving"
                className="text-[0.625rem] text-muted-foreground"
              >
                {t('settings.instructionsLimits.saving')}
              </span>
            )}
          </div>

          <p
            className="text-xs text-muted-foreground min-w-0 break-words"
            data-testid="instructions-limits-hint"
          >
            {t('settings.instructionsLimits.hint')}
          </p>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 min-w-0">
            {LIMIT_FIELDS.map((field) => (
              <NumberField
                key={field.key}
                id={`instructions-limits-${field.key}`}
                label={t(field.labelKey)}
                description={t(field.hintKey)}
                value={drafts[field.key] ?? String(values[field.key])}
                onChange={(event) => {
                  const next = event.target.value
                  setDrafts((prev) => ({ ...prev, [field.key]: next }))
                  setFieldErrors((prev) => {
                    if (!(field.key in prev)) return prev
                    const copy = { ...prev }
                    delete copy[field.key]
                    return copy
                  })
                }}
                onBlur={() => handleNumberBlur(field.key)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') handleNumberBlur(field.key)
                }}
                min={INSTRUCTIONS_LIMITS_BOUNDS[field.key].min}
                max={INSTRUCTIONS_LIMITS_BOUNDS[field.key].max}
                step={1}
                error={fieldErrors[field.key]}
                disabled={busy}
                data-testid={field.testId}
              />
            ))}
          </div>

          {actionError && (
            <p
              role="alert"
              data-testid="instructions-limits-action-error"
              className="text-xs text-destructive break-words"
            >
              {actionError}
            </p>
          )}

          {canReset && (
            <SettingsRow
              label={t('settings.instructionsLimits.reset')}
              description={t('settings.instructionsLimits.resetHint')}
              control={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleReset()}
                  disabled={busy}
                  data-testid="instructions-limits-reset"
                >
                  <Icon
                    name="refresh"
                    className={cn('size-3.5', saving === 'reset' && 'animate-spin')}
                  />
                  {t('settings.instructionsLimits.reset')}
                </Button>
              }
            />
          )}
        </>
      )}
    </SettingsSection>
  )
}
