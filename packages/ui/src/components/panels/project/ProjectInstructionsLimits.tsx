// Проектные лимиты инструкций (AGENTS.md) — блок вкладки «Проект».
//
// Настройка уровня проекта (`GET/PUT/DELETE /api/v2/projects/:id/instructions`):
// `maxChars` (корневой файл) и `lazyMaxChars` (подкаталоги). Значения перекрывают
// инстансные (`settings/instructions`); пустое проектное значение означает
// «действует инстанс» — поэтому сброс идёт через `DELETE`, а не через `0`.
//
// Паттерн сохранения — как у соседних блоков панели: числа коммитятся по
// завершении ввода (`blur`/Enter), валидация до PUT, при ошибке — откат к
// последнему серверному значению. Право записи — владелец/LEAD/ADMIN
// (`canManage`); без него блок показывает значения read-only.

import { useCallback, useEffect, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useNotification } from '@/hooks/useNotification'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { PanelInput } from '@/components/ui/PanelControls'
import { PANEL_BADGE, PANEL_TONE_CLASS, type PanelCardTone } from '@/components/ui/PanelCard'
import {
  PROJECT_INSTRUCTIONS_LIMITS_BOUNDS,
  deleteProjectInstructions,
  fetchProjectInstructions,
  putProjectInstructions,
  type ProjectInstructionsLimits,
  type ProjectInstructionsSettings,
  type ProjectInstructionsSource,
} from '@/lib/api/projectInstructions'

/** Цвет бейджа источника: проектный/runtime — акцент, остальное — нейтрально. */
const SOURCE_TONE: Record<ProjectInstructionsSource, PanelCardTone> = {
  project: 'primary',
  runtime: 'primary',
  config: 'muted',
  default: 'muted',
}

type LimitKey = keyof ProjectInstructionsLimits

interface LimitFieldConfig {
  key: LimitKey
  labelKey: string
  hintKey: string
  testId: string
}

const LIMIT_FIELDS: readonly LimitFieldConfig[] = [
  {
    key: 'maxChars',
    labelKey: 'projectTab.instructionsLimits.maxChars',
    hintKey: 'projectTab.instructionsLimits.maxChars.hint',
    testId: 'project-instructions-max-chars',
  },
  {
    key: 'lazyMaxChars',
    labelKey: 'projectTab.instructionsLimits.lazyMaxChars',
    hintKey: 'projectTab.instructionsLimits.lazyMaxChars.hint',
    testId: 'project-instructions-lazy-max-chars',
  },
]

/** Разбор числового поля: число либо границы (для текста ошибки). */
function parseLimitInput(
  key: LimitKey,
  raw: string,
): { value: number } | { min: number; max: number } {
  const trimmed = raw.trim()
  const bounds = PROJECT_INSTRUCTIONS_LIMITS_BOUNDS[key]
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

export interface ProjectInstructionsLimitsProps {
  projectId: string
  /** Право менять лимиты (владелец/LEAD/ADMIN — как у соседних блоков). */
  canManage: boolean
  sessionId?: string
}

/**
 * Блок «Проектные инструкции» вкладки «Проект»: два лимита, источник и сброс.
 *
 * Источник (`project`/`runtime`/`config`/`default`) показывает, чьё значение
 * действует сейчас: проектное, инстансное из интерфейса, из конфигурации или
 * дефолт. Кнопка сброса есть только когда есть что сбрасывать (`project`).
 */
export function ProjectInstructionsLimits({
  projectId,
  canManage,
  sessionId,
}: ProjectInstructionsLimitsProps) {
  const { t, locale } = useI18n()
  const { notify } = useNotification()

  const [info, setInfo] = useState<ProjectInstructionsSettings | null>(null)
  const [values, setValues] = useState<ProjectInstructionsLimits | null>(null)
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
      const next = await fetchProjectInstructions(projectId)
      setInfo(next)
      setValues(next.limits)
      setDrafts({})
      setFieldErrors({})
    } catch (err) {
      setLoadError(
        err instanceof Error && err.message
          ? err.message
          : t('projectTab.instructionsLimits.loadError'),
      )
    } finally {
      setLoading(false)
    }
  }, [projectId, t])

  useEffect(() => {
    void load()
  }, [load])

  const source: ProjectInstructionsSource = info?.source ?? 'default'
  const canReset = source === 'project'
  const busy = saving !== null

  const commit = useCallback(
    async (patch: Partial<Record<LimitKey, number>>) => {
      // PROP-154: без права управления (в т.ч. архивный проект) в PUT не уходим.
      if (!canManage || !values || busy) return
      const previous = values
      setSaving(Object.keys(patch)[0] ?? 'save')
      setActionError(null)
      setFieldErrors({})
      setValues({ ...values, ...patch })
      try {
        const updated = await putProjectInstructions(projectId, patch)
        setInfo(updated)
        setValues(updated.limits)
        setDrafts({})
        notify({
          text: t('projectTab.instructionsLimits.saved'),
          type: 'success',
          category: 'system',
          sessionId,
        })
      } catch (err) {
        // Сервер отклонил значение — возвращаемся к последнему известному состоянию.
        setValues(previous)
        setDrafts({})
        setActionError(
          t('projectTab.instructionsLimits.saveError', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
        )
      } finally {
        setSaving(null)
      }
    },
    [busy, canManage, notify, projectId, sessionId, t, values],
  )

  const handleReset = useCallback(async () => {
    if (!canManage || busy) return
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('projectTab.instructionsLimits.resetConfirm'),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    setSaving('reset')
    setActionError(null)
    try {
      const updated = await deleteProjectInstructions(projectId)
      setInfo(updated)
      setValues(updated.limits)
      setDrafts({})
      setFieldErrors({})
      notify({
        text: t('projectTab.instructionsLimits.resetDone'),
        type: 'success',
        category: 'system',
        sessionId,
      })
    } catch (err) {
      setActionError(
        t('projectTab.instructionsLimits.resetError', {
          error: err instanceof Error ? err.message : t('common.error'),
        }),
      )
    } finally {
      setSaving(null)
    }
  }, [busy, canManage, notify, projectId, sessionId, t])

  const handleNumberBlur = useCallback(
    (key: LimitKey) => {
      if (!canManage || !values || busy) return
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
      void commit({ [key]: parsed.value })
    },
    [busy, canManage, commit, drafts, t, values],
  )

  if (loadError) {
    return (
      <div
        role="alert"
        data-testid="project-instructions-load-error"
        className="flex min-w-0 flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
      >
        <span className="min-w-0 break-words">{loadError}</span>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={() => void load()}
          disabled={loading}
          data-testid="project-instructions-retry"
        >
          <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
          {t('projectTab.instructionsLimits.retry')}
        </Button>
      </div>
    )
  }

  if (loading && !info) {
    return (
      <div
        className="py-2 text-center text-xs text-muted-foreground"
        data-testid="project-instructions-loading"
      >
        {t('common.loading')}
      </div>
    )
  }

  if (!info || !values) return null

  const badge = (
    <span
      data-testid="project-instructions-source-badge"
      className={cn(PANEL_BADGE, PANEL_TONE_CLASS[SOURCE_TONE[source]])}
    >
      {t(`projectTab.instructionsLimits.source.${source}`)}
    </span>
  )

  if (!canManage) {
    // Read-only вид: значения видны (человек понимает, почему инструкции
    // обрезаны), но контролов нет — менять лимиты может владелец/LEAD/ADMIN.
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="project-instructions-limits">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">{badge}</div>
        {LIMIT_FIELDS.map((field) => (
          <div
            key={field.key}
            className="flex min-w-0 items-baseline justify-between gap-2 text-xs"
          >
            <span className="shrink-0 text-muted-foreground">{t(field.labelKey)}</span>
            <span className="min-w-0 text-right tabular-nums text-foreground">
              {values[field.key].toLocaleString(locale)}
            </span>
          </div>
        ))}
        <div
          className="text-[0.625rem] text-muted-foreground/70"
          data-testid="project-instructions-readonly"
        >
          {t('projectTab.instructionsLimits.readOnly')}
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="project-instructions-limits">
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        {badge}
        {saving && (
          <span
            data-testid="project-instructions-saving"
            className="text-[0.625rem] text-muted-foreground"
          >
            {t('projectTab.instructionsLimits.saving')}
          </span>
        )}
      </div>

      <p className="text-[0.625rem] text-muted-foreground/70 min-w-0 break-words">
        {t('projectTab.instructionsLimits.description')}
      </p>

      {LIMIT_FIELDS.map((field) => (
        <div key={field.key} className="flex min-w-0 flex-col gap-1">
          {/* Подпись слева — поле справа; ширина поля как у эталона вкладки «Контекст» (w-20). */}
          <div className="flex min-w-0 items-center justify-between gap-2">
            <label
              className="text-xs text-muted-foreground min-w-0 break-words"
              htmlFor={`project-instructions-${field.key}`}
            >
              {t(field.labelKey)}
            </label>
            <PanelInput
              id={`project-instructions-${field.key}`}
              type="number"
              inputMode="numeric"
              min={PROJECT_INSTRUCTIONS_LIMITS_BOUNDS[field.key].min}
              max={PROJECT_INSTRUCTIONS_LIMITS_BOUNDS[field.key].max}
              step={1}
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
              disabled={busy}
              aria-label={t(field.labelKey)}
              data-testid={field.testId}
              className="w-20 shrink-0 text-right"
            />
          </div>
          <span className="text-[0.625rem] text-muted-foreground/60 min-w-0 break-words">
            {t(field.hintKey)}
          </span>
          {fieldErrors[field.key] && (
            <span className="text-[0.625rem] text-destructive min-w-0 break-words">
              {fieldErrors[field.key]}
            </span>
          )}
        </div>
      ))}

      {actionError && (
        <p
          role="alert"
          data-testid="project-instructions-action-error"
          className="text-xs text-destructive break-words"
        >
          {actionError}
        </p>
      )}

      {canReset && (
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 text-[0.625rem] text-muted-foreground/70 break-words">
            {t('projectTab.instructionsLimits.resetHint')}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void handleReset()}
            disabled={busy}
            data-testid="project-instructions-reset"
          >
            <Icon name="refresh" className={cn('size-3.5', saving === 'reset' && 'animate-spin')} />
            {t('projectTab.instructionsLimits.reset')}
          </Button>
        </div>
      )}
    </div>
  )
}
