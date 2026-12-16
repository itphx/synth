// BackgroundSettings: админ-раздел «Фоновая работа» (единый реестр прогонов).
//
// Runtime-настройки секции `background` (`GET/PUT/DELETE
// /api/v2/settings/background`):
// - мастер-выключатель `enabled` — запрещает фоновую работу целиком;
// - лимиты одновременной работы (`0` — без лимита): саб-агенты, процессы,
//   прогоны;
// - `logMaxBytes` — предел файла лога прогона (`0` — без лимита);
// - `retentionDays` — срок хранения записей реестра (`<= 0` — без ограничения).
//
// Приоритет: env `SYNTH_BACKGROUND_*` > runtime (`settings.json`/PG) >
// config.yaml `background.*` > default. Env-фиксация — **по полю**: `PUT`
// отправляет частичный патч только незафиксированных полей, `409 ENV_LOCKED`
// приходит с `fields` — их подсвечиваем (контролы блокируются).
//
// Применяется сразу (`restartRequired: false`): реестр читает лимиты на
// каждый запуск, pruner'ы — retention на каждом тике.
//
// Третья секция панели — `background-recovery` — это **другая** runtime-секция
// (`recovery`, ADR-149): бюджет автовосстановления прерванных ходов после
// рестарта инстанса (`GET/PUT/DELETE /api/v2/settings/recovery`). У неё свой
// `PUT`/`DELETE` и свой ряд действий, поэтому она живёт отдельным компонентом
// `RecoverySection` (общий `Save` фоновой работы не может отправлять два
// разных запроса). В отличие от секций `background`, значения читаются один раз
// при старте процесса — `restartRequired: true`.

import { useCallback, useEffect, useMemo, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useNotification } from '@/hooks/useNotification'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import {
  NumberField,
  SettingsActions,
  SettingsPanel,
  SettingsSection,
  ToggleField,
  useSettingsDraft,
} from '@/components/ui/settings'
import {
  BACKGROUND_SETTINGS_FIELDS,
  backgroundSettingsApi,
  type BackgroundSettings,
  type BackgroundSettingsField,
  type BackgroundSettingsPatch,
  type BackgroundSettingsSource,
} from '@/lib/api/backgroundSettings'
import {
  RECOVERY_SETTINGS_FIELDS,
  recoverySettingsApi,
  type RecoverySettings,
  type RecoverySettingsField,
  type RecoverySettingsPatch,
  type RecoverySettingsValues,
} from '@/lib/api/settings-recovery'

const BADGE = 'rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

const SOURCE_BADGE_CLASS: Record<BackgroundSettingsSource, string> = {
  env: 'bg-status-warning/15 text-status-warning',
  runtime: 'bg-primary/15 text-primary',
  config: 'bg-muted text-muted-foreground',
  default: 'bg-muted text-muted-foreground',
}

/** Подпись поля — для баннера «зафиксировано через ENV». */
const FIELD_LABEL_KEYS: Record<BackgroundSettingsField, string> = {
  enabled: 'settings.background.enabled.label',
  maxSubagentsPerSession: 'settings.background.maxSubagents.label',
  maxProcessesPerSession: 'settings.background.maxProcesses.label',
  maxRunsPerSession: 'settings.background.maxRuns.label',
  logMaxBytes: 'settings.background.logMaxBytes.label',
  retentionDays: 'settings.background.retention.label',
}

/**
 * Черновик формы: числа — строками (пустое/нечисловое значение должно давать
 * ошибку валидации, а не молчаливую отправку `NaN`).
 */
interface BackgroundDraft {
  enabled: boolean
  maxSubagentsPerSession: string
  maxProcessesPerSession: string
  maxRunsPerSession: string
  logMaxBytes: string
  retentionDays: string
}

/** Ошибки клиентской валидации (по полю). */
type BackgroundErrors = Partial<Record<BackgroundSettingsField, string>>

const draftFromSettings = (settings: {
  enabled: boolean
  maxSubagentsPerSession: number
  maxProcessesPerSession: number
  maxRunsPerSession: number
  logMaxBytes: number
  retentionDays: number
}): BackgroundDraft => ({
  enabled: settings.enabled,
  maxSubagentsPerSession: String(settings.maxSubagentsPerSession),
  maxProcessesPerSession: String(settings.maxProcessesPerSession),
  maxRunsPerSession: String(settings.maxRunsPerSession),
  logMaxBytes: String(settings.logMaxBytes),
  retentionDays: String(settings.retentionDays),
})

const statusOf = (err: unknown): number | undefined =>
  typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined

/** Целое ≥ 0 (лимиты и размер лога). */
const isNonNegativeInt = (raw: string): boolean => /^\d+$/.test(raw.trim())

/** Целое любого знака (`retentionDays`: `<= 0` — без ограничения). */
const isInt = (raw: string): boolean => /^-?\d+$/.test(raw.trim())

/**
 * Поля, зафиксированные env, из ответа 409.
 *
 * Конверт ошибок ядра: `{ error: { code, fields? } }`; `fetchJSON`
 * протаскивает `fields` (а также `details.fields` — на случай старой формы).
 */
const envLockedFieldsFromError = (err: unknown): BackgroundSettingsField[] => {
  const raw = err as
    | {
        fields?: unknown
        details?: { fields?: unknown } | unknown
        error?: { fields?: unknown; details?: { fields?: unknown } | unknown }
      }
    | null
    | undefined
  const candidates: unknown[] = [
    raw?.fields,
    (raw?.details as { fields?: unknown } | undefined)?.fields,
    raw?.error?.fields,
    (raw?.error?.details as { fields?: unknown } | undefined)?.fields,
  ]
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    const fields = candidate.filter((field): field is BackgroundSettingsField =>
      (BACKGROUND_SETTINGS_FIELDS as readonly string[]).includes(field as string),
    )
    if (fields.length > 0) return fields
  }
  return []
}

/** Подпись поля секции `recovery` — для баннера «зафиксировано через ENV». */
const RECOVERY_FIELD_LABEL_KEYS: Record<RecoverySettingsField, string> = {
  autoResume: 'settings.background.recovery.autoResume.label',
  maxAttempts: 'settings.background.recovery.maxAttempts.label',
  'crashLoop.windowMinutes': 'settings.background.recovery.windowMinutes.label',
  'crashLoop.maxRestarts': 'settings.background.recovery.maxRestarts.label',
}

/**
 * Черновик секции `recovery`: числа — строками (пустое/дробное/`0` должно давать
 * ошибку валидации, а не молчаливую отправку `NaN`).
 */
interface RecoveryDraft {
  autoResume: boolean
  maxAttempts: string
  'crashLoop.windowMinutes': string
  'crashLoop.maxRestarts': string
}

const recoveryDraftFromSettings = (settings: RecoverySettingsValues): RecoveryDraft => ({
  autoResume: settings.autoResume,
  maxAttempts: String(settings.maxAttempts),
  'crashLoop.windowMinutes': String(settings.crashLoop.windowMinutes),
  'crashLoop.maxRestarts': String(settings.crashLoop.maxRestarts),
})

/** Целое ≥ 1 — границы схемы секции (`0`/дробное/пусто — ошибка). */
const isPositiveInt = (raw: string): boolean => {
  const trimmed = raw.trim()
  return /^\d+$/.test(trimmed) && Number(trimmed) >= 1
}

/**
 * Поля, зафиксированные env, из ответа `409 ENV_LOCKED`.
 *
 * Конверт ошибок ядра: `{ error: { code, fields? } }`; `fetchJSON`
 * протаскивает `fields` (а также `details.fields` — на случай старой формы).
 */
const recoveryEnvLockedFieldsFromError = (err: unknown): RecoverySettingsField[] => {
  const raw = err as
    | {
        fields?: unknown
        details?: { fields?: unknown } | unknown
        error?: { fields?: unknown; details?: { fields?: unknown } | unknown }
      }
    | null
    | undefined
  const candidates: unknown[] = [
    raw?.fields,
    (raw?.details as { fields?: unknown } | undefined)?.fields,
    raw?.error?.fields,
    (raw?.error?.details as { fields?: unknown } | undefined)?.fields,
  ]
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    const fields = candidate.filter((field): field is RecoverySettingsField =>
      (RECOVERY_SETTINGS_FIELDS as readonly string[]).includes(field as string),
    )
    if (fields.length > 0) return fields
  }
  return []
}

/**
 * Секция «Восстановление после рестарта» (ADR-149) — runtime-секция `recovery`.
 *
 * Своя пара `Save`/`Reset`: у секции отдельный эндпоинт
 * (`/api/v2/settings/recovery`), а её значения применяются только после
 * перезапуска инстанса (`restartRequired: true`) — общий `Save` панели
 * фоновых прогонов сюда не годится.
 */
function RecoverySection() {
  const { t } = useI18n()
  const { notify } = useNotification()

  const [info, setInfo] = useState<RecoverySettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  /** Поля, зафиксированные env по ответу 409 (сервер не вернул список — все). */
  const [conflictFields, setConflictFields] = useState<RecoverySettingsField[] | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setInfo(await recoverySettingsApi.getRecoverySettings())
    } catch (err) {
      setLoadError(
        err instanceof Error && err.message ? err.message : t('settings.background.recovery.loadError'),
      )
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * Поля, зафиксированные env: из снимка (`envLockedFields`) и из ответа 409.
   * Старый снимок без списка полей (`envLocked: true`) фиксирует всё.
   */
  const lockedFields = useMemo<Set<RecoverySettingsField>>(() => {
    const locked = new Set<RecoverySettingsField>()
    for (const field of info?.envLockedFields ?? []) locked.add(field)
    for (const field of conflictFields ?? []) locked.add(field)
    if (info?.envLocked === true && (info.envLockedFields?.length ?? 0) === 0) {
      for (const field of RECOVERY_SETTINGS_FIELDS) locked.add(field)
    }
    return locked
  }, [conflictFields, info])

  const isLocked = useCallback(
    (field: RecoverySettingsField) => lockedFields.has(field),
    [lockedFields],
  )

  const value = useMemo<RecoveryDraft | null>(
    () => (info ? recoveryDraftFromSettings(info) : null),
    [info],
  )
  const defaultValue = useMemo<RecoveryDraft | null>(
    () => (info ? recoveryDraftFromSettings(info.defaults) : null),
    [info],
  )

  /** Единая обработка ошибки сохранения/сброса: 409 — поле зафиксировано env. */
  const reportSaveError = useCallback(
    (err: unknown) => {
      if (statusOf(err) === 409) {
        const fields = recoveryEnvLockedFieldsFromError(err)
        setConflictFields(fields.length > 0 ? fields : [...RECOVERY_SETTINGS_FIELDS])
        setActionError(t('settings.background.recovery.conflict'))
        notify({
          text: t('settings.background.recovery.envLocked'),
          type: 'warning',
          category: 'system',
        })
        return
      }
      setActionError(
        t('settings.background.recovery.saveError', {
          error: err instanceof Error && err.message ? err.message : t('common.error'),
        }),
      )
    },
    [notify, t],
  )

  const draft = useSettingsDraft<RecoveryDraft>({
    value,
    defaultValue,
    onSave: async (next) => {
      // Частичный патч: только незафиксированные env и реально изменённые поля;
      // вложенный `crashLoop` мёржится на сервере по своим полям.
      const patch: RecoverySettingsPatch = {}
      if (!isLocked('autoResume') && next.autoResume !== info?.autoResume) {
        patch.autoResume = next.autoResume
      }
      if (!isLocked('maxAttempts') && Number(next.maxAttempts) !== info?.maxAttempts) {
        patch.maxAttempts = Number(next.maxAttempts)
      }
      const crashLoop: { windowMinutes?: number; maxRestarts?: number } = {}
      if (
        !isLocked('crashLoop.windowMinutes') &&
        Number(next['crashLoop.windowMinutes']) !== info?.crashLoop.windowMinutes
      ) {
        crashLoop.windowMinutes = Number(next['crashLoop.windowMinutes'])
      }
      if (
        !isLocked('crashLoop.maxRestarts') &&
        Number(next['crashLoop.maxRestarts']) !== info?.crashLoop.maxRestarts
      ) {
        crashLoop.maxRestarts = Number(next['crashLoop.maxRestarts'])
      }
      if (Object.keys(crashLoop).length > 0) patch.crashLoop = crashLoop

      // Пустой патч сервер отвергает (`400 VALIDATION_ERROR`): менять нечего
      // (например, введено `03` вместо `3`) — считаем черновик сохранённым.
      if (Object.keys(patch).length === 0) return next

      let saved: RecoverySettings
      try {
        saved = await recoverySettingsApi.updateRecoverySettings(patch)
      } catch (err) {
        // `useSettingsDraft.save()` глотает исключение из `onSave`, поэтому
        // ошибка показывается здесь и пробрасывается: иначе черновик считался
        // бы сохранённым и показался бы успешный тост.
        reportSaveError(err)
        throw err
      }
      setInfo(saved)
      setConflictFields(null)
      return recoveryDraftFromSettings(saved)
    },
  })

  /** Клиентская валидация: невалидное значение — Save недоступен, виден текст. */
  const errors = useMemo<Partial<Record<RecoverySettingsField, string>>>(() => {
    const current = draft.draft
    if (!current) return {}
    const next: Partial<Record<RecoverySettingsField, string>> = {}
    const numericFields = ['maxAttempts', 'crashLoop.windowMinutes', 'crashLoop.maxRestarts'] as const
    for (const field of numericFields) {
      if (!isPositiveInt(current[field])) {
        next[field] = t('settings.background.recovery.field.invalid')
      }
    }
    return next
  }, [draft.draft, t])
  const hasErrors = Object.keys(errors).length > 0

  const handleSave = useCallback(async () => {
    if (draft.saving || hasErrors) return
    setActionError(null)
    const ok = await draft.save()
    if (ok) {
      notify({ text: t('settings.background.recovery.saved'), type: 'success', category: 'system' })
    }
  }, [draft, hasErrors, notify, t])

  const handleReset = useCallback(async () => {
    if (draft.saving) return
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('settings.confirm.resetMessage', { name: t('settings.background.recovery.title') }),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    setActionError(null)
    try {
      const saved = await recoverySettingsApi.resetRecoverySettings()
      setInfo(saved)
      setConflictFields(null)
      notify({ text: t('settings.background.recovery.resetDone'), type: 'success', category: 'system' })
    } catch (err) {
      reportSaveError(err)
    }
  }, [draft.saving, notify, reportSaveError, t])

  const source = info?.source ?? 'default'
  // Сбрасывать есть что, только когда сохранён runtime-патч (`saved`), и есть
  // хотя бы одно незафиксированное env поле (иначе `DELETE` ничего не изменит).
  const canReset = info?.saved != null && lockedFields.size < RECOVERY_SETTINGS_FIELDS.length
  const lockedLabels = RECOVERY_SETTINGS_FIELDS.filter((field) => lockedFields.has(field)).map(
    (field) => t(RECOVERY_FIELD_LABEL_KEYS[field]),
  )

  /** Бейдж поля: ENV для зафиксированного, иначе — источник (кроме `default`). */
  const fieldBadge = (field: RecoverySettingsField) => {
    if (isLocked(field)) {
      return (
        <span
          data-testid={`background-recovery-env-field-${field}`}
          className={cn(BADGE, 'mt-6 shrink-0 bg-status-warning/15 text-status-warning')}
        >
          {t('settings.background.recovery.envFieldBadge')}
        </span>
      )
    }
    const fieldSource = info?.sources[field]
    if (!fieldSource || fieldSource === 'default') return null
    return (
      <span
        data-testid={`background-recovery-source-${field}`}
        className={cn(BADGE, 'mt-6 shrink-0', SOURCE_BADGE_CLASS[fieldSource])}
      >
        {t(`settings.background.source.${fieldSource}`)}
      </span>
    )
  }

  /** Числовое поле секции: общий рендер с бейджем ENV/источника и ошибкой. */
  const numberField = (
    field: Exclude<RecoverySettingsField, 'autoResume'>,
    testId: string,
    labelKey: string,
    descriptionKey: string,
  ) => (
    <div key={field} data-testid={testId} className="flex items-start gap-2 min-w-0">
      <div className="min-w-0 flex-1">
        <NumberField
          id={`background-recovery-${field}`}
          label={t(labelKey)}
          description={t(descriptionKey)}
          value={draft.draft?.[field] ?? ''}
          onChange={(event) =>
            draft.update({ [field]: event.target.value } as Partial<RecoveryDraft>)
          }
          min={1}
          step={1}
          disabled={isLocked(field) || draft.saving}
          error={errors[field]}
        />
      </div>
      {fieldBadge(field)}
    </div>
  )

  return (
    <SettingsSection
      id="background-recovery"
      title={t('settings.background.recovery.title')}
      description={t('settings.background.recovery.description')}
    >
      {loadError && (
        <div
          role="alert"
          data-testid="background-recovery-load-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0"
        >
          <span className="min-w-0 break-words">{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
            {t('settings.background.recovery.retry')}
          </Button>
        </div>
      )}

      {loading && !info && (
        <div
          className="py-3 text-center text-xs text-muted-foreground"
          data-testid="background-recovery-loading"
        >
          {t('common.loading')}
        </div>
      )}

      {info && (
        <>
          <div
            className="flex flex-wrap items-center gap-1.5 min-w-0"
            data-testid="background-recovery-badges"
          >
            <span
              data-testid="background-recovery-source-badge"
              className={cn(BADGE, SOURCE_BADGE_CLASS[source])}
            >
              {t(`settings.background.source.${source}`)}
            </span>
            {info.restartRequired && (
              <span
                data-testid="background-recovery-restart-badge"
                className={cn(BADGE, 'bg-status-info/15 text-status-info')}
              >
                {t('settings.background.recovery.restart.badge')}
              </span>
            )}
            {lockedFields.size > 0 && (
              <span
                data-testid="background-recovery-env-badge"
                className={cn(BADGE, 'bg-status-warning/15 text-status-warning')}
              >
                {t('settings.background.recovery.envBadge')}
              </span>
            )}
          </div>

          {info.restartRequired && (
            <div
              role="status"
              data-testid="background-recovery-restart-banner"
              className="flex items-start gap-2 rounded-lg bg-status-info/10 p-3 text-xs text-status-info min-w-0"
            >
              <Icon name="information" className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {t('settings.background.recovery.restart.banner')}
              </span>
            </div>
          )}

          {lockedFields.size > 0 && (
            <div
              role="status"
              data-testid="background-recovery-env-banner"
              className="flex items-start gap-2 rounded-lg bg-status-warning/10 p-3 text-xs text-status-warning min-w-0"
            >
              <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {t('settings.background.recovery.envBanner')}{' '}
                {t('settings.background.recovery.envFields', {
                  fields: lockedLabels.join(', '),
                })}
              </span>
            </div>
          )}

          <div data-testid="background-recovery-auto-resume" className="flex items-start gap-2 min-w-0">
            <div className="min-w-0 flex-1">
              <ToggleField
                label={t('settings.background.recovery.autoResume.label')}
                description={t('settings.background.recovery.autoResume.description')}
                enabled={draft.draft?.autoResume ?? info.autoResume}
                onToggle={() => {
                  if (isLocked('autoResume')) return
                  draft.update({ autoResume: !(draft.draft?.autoResume ?? info.autoResume) })
                }}
                disabled={isLocked('autoResume') || draft.saving}
                ariaLabel={t('settings.background.recovery.autoResume.label')}
              />
            </div>
            {fieldBadge('autoResume')}
          </div>

          {numberField(
            'maxAttempts',
            'background-recovery-max-attempts',
            'settings.background.recovery.maxAttempts.label',
            'settings.background.recovery.maxAttempts.description',
          )}
          {numberField(
            'crashLoop.windowMinutes',
            'background-recovery-window-minutes',
            'settings.background.recovery.windowMinutes.label',
            'settings.background.recovery.windowMinutes.description',
          )}
          {numberField(
            'crashLoop.maxRestarts',
            'background-recovery-max-restarts',
            'settings.background.recovery.maxRestarts.label',
            'settings.background.recovery.maxRestarts.description',
          )}

          <p
            className="text-xs text-muted-foreground min-w-0"
            data-testid="background-recovery-defaults"
          >
            {t('settings.background.recovery.defaults', {
              autoResume: String(info.defaults.autoResume),
              maxAttempts: String(info.defaults.maxAttempts),
              windowMinutes: String(info.defaults.crashLoop.windowMinutes),
              maxRestarts: String(info.defaults.crashLoop.maxRestarts),
            })}
          </p>

          {actionError && (
            <div
              role="alert"
              data-testid="background-recovery-action-error"
              className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0 break-words"
            >
              {actionError}
            </div>
          )}

          <SettingsActions
            onSave={() => void handleSave()}
            onReset={() => void handleReset()}
            saveDisabled={!draft.dirty || hasErrors || draft.saving}
            resetDisabled={!canReset || draft.saving}
            saving={draft.saving}
            resetLabel={t('settings.background.recovery.reset')}
            saveTestId="background-recovery-save"
            resetTestId="background-recovery-reset"
          />
        </>
      )}
    </SettingsSection>
  )
}

/**
 * Панель «Фоновая работа»: секции `background-runtime`/`background-limits`/
 * `background-retention` (один `PUT` на все поля) + `background-recovery`
 * (своя runtime-секция и свой ряд действий).
 */
export function BackgroundSettings() {
  const { t } = useI18n()
  const { notify } = useNotification()

  const [info, setInfo] = useState<BackgroundSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  /** Поля, зафиксированные env по ответу 409 (сервер не вернул список — все). */
  const [conflictFields, setConflictFields] = useState<BackgroundSettingsField[] | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setInfo(await backgroundSettingsApi.getBackgroundSettings())
    } catch (err) {
      setLoadError(
        err instanceof Error && err.message
          ? err.message
          : t('settings.background.loadError'),
      )
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * Поля, зафиксированные env: из снимка (`envLockedFields`) и из ответа 409.
   * Старый снимок без списка полей (`envLocked: true`) фиксирует всё.
   */
  const lockedFields = useMemo<Set<BackgroundSettingsField>>(() => {
    const locked = new Set<BackgroundSettingsField>()
    for (const field of info?.envLockedFields ?? []) locked.add(field)
    for (const field of conflictFields ?? []) locked.add(field)
    if (info?.envLocked === true && (info.envLockedFields?.length ?? 0) === 0) {
      for (const field of BACKGROUND_SETTINGS_FIELDS) locked.add(field)
    }
    return locked
  }, [conflictFields, info])

  const isLocked = useCallback(
    (field: BackgroundSettingsField) => lockedFields.has(field),
    [lockedFields],
  )

  const value = useMemo<BackgroundDraft | null>(
    () => (info ? draftFromSettings(info) : null),
    [info],
  )
  const defaultValue = useMemo<BackgroundDraft | null>(
    () => (info ? draftFromSettings(info.defaults) : null),
    [info],
  )

  /** Единая обработка ошибки сохранения/сброса: 409 — поле зафиксировано env. */
  const reportSaveError = useCallback(
    (err: unknown) => {
      if (statusOf(err) === 409) {
        const fields = envLockedFieldsFromError(err)
        // Список полей сервер не отдал — фиксируем всё (fail-closed).
        setConflictFields(fields.length > 0 ? fields : [...BACKGROUND_SETTINGS_FIELDS])
        setActionError(t('settings.background.conflict'))
        notify({
          text: t('settings.background.envLocked'),
          type: 'warning',
          category: 'system',
        })
        return
      }
      setActionError(
        t('settings.background.saveError', {
          error: err instanceof Error && err.message ? err.message : t('common.error'),
        }),
      )
    },
    [notify, t],
  )

  const draft = useSettingsDraft<BackgroundDraft>({
    value,
    defaultValue,
    onSave: async (next) => {
      // Частичный патч: только незафиксированные и реально изменённые поля.
      const patch: BackgroundSettingsPatch = {}
      if (!isLocked('enabled') && next.enabled !== info?.enabled) {
        patch.enabled = next.enabled
      }
      const numberPatch = (
        field: Exclude<BackgroundSettingsField, 'enabled'>,
        raw: string,
      ) => {
        if (isLocked(field)) return
        const parsed = Number(raw)
        if (parsed !== info?.[field]) patch[field] = parsed
      }
      numberPatch('maxSubagentsPerSession', next.maxSubagentsPerSession)
      numberPatch('maxProcessesPerSession', next.maxProcessesPerSession)
      numberPatch('maxRunsPerSession', next.maxRunsPerSession)
      numberPatch('logMaxBytes', next.logMaxBytes)
      numberPatch('retentionDays', next.retentionDays)

      let saved: BackgroundSettings
      try {
        saved = await backgroundSettingsApi.updateBackgroundSettings(patch)
      } catch (err) {
        // `useSettingsDraft.save()` глотает исключение из `onSave`, поэтому
        // показываем ошибку здесь и пробрасываем: иначе черновик считался бы
        // сохранённым и показался бы успешный тост.
        reportSaveError(err)
        throw err
      }
      setInfo(saved)
      setConflictFields(null)
      return draftFromSettings(saved)
    },
  })

  /** Клиентская валидация: невалидное значение — Save недоступен, виден текст. */
  const errors = useMemo<BackgroundErrors>(() => {
    const current = draft.draft
    if (!current) return {}
    const next: BackgroundErrors = {}
    const limitFields = [
      'maxSubagentsPerSession',
      'maxProcessesPerSession',
      'maxRunsPerSession',
      'logMaxBytes',
    ] as const
    for (const field of limitFields) {
      if (!isNonNegativeInt(current[field])) {
        next[field] = t('settings.background.field.invalid')
      }
    }
    if (!isInt(current.retentionDays)) {
      next.retentionDays = t('settings.background.field.invalid')
    }
    return next
  }, [draft.draft, t])
  const hasErrors = Object.keys(errors).length > 0

  const handleSave = useCallback(async () => {
    if (draft.saving || hasErrors) return
    setActionError(null)
    const ok = await draft.save()
    if (ok) {
      notify({ text: t('settings.background.saved'), type: 'success', category: 'system' })
    }
  }, [draft, hasErrors, notify, t])

  const handleReset = useCallback(async () => {
    if (draft.saving || lockedFields.size >= BACKGROUND_SETTINGS_FIELDS.length) return
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('settings.confirm.resetMessage', { name: t('settings.category.background') }),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    setActionError(null)
    try {
      const saved = await backgroundSettingsApi.resetBackgroundSettings()
      setInfo(saved)
      setConflictFields(null)
      notify({ text: t('settings.background.resetDone'), type: 'success', category: 'system' })
    } catch (err) {
      reportSaveError(err)
    }
  }, [draft.saving, lockedFields.size, notify, reportSaveError, t])

  const source: BackgroundSettingsSource = info?.source ?? 'default'
  const canReset =
    source === 'runtime' && lockedFields.size < BACKGROUND_SETTINGS_FIELDS.length
  const lockedLabels = BACKGROUND_SETTINGS_FIELDS.filter((field) => lockedFields.has(field)).map(
    (field) => t(FIELD_LABEL_KEYS[field]),
  )

  /** Числовое поле лимитов: общий рендер с бейджем ENV и ошибкой. */
  const limitField = (
    field: Exclude<BackgroundSettingsField, 'enabled'>,
    testId: string,
    labelKey: string,
    descriptionKey: string,
  ) => (
    <div key={field} data-testid={testId} className="flex items-start gap-2 min-w-0">
      <div className="min-w-0 flex-1">
        <NumberField
          id={`background-${field}`}
          label={t(labelKey)}
          description={t(descriptionKey)}
          value={draft.draft?.[field] ?? ''}
          onChange={(event) => draft.update({ [field]: event.target.value } as Partial<BackgroundDraft>)}
          min={field === 'retentionDays' ? undefined : 0}
          step={1}
          disabled={isLocked(field) || draft.saving}
          error={errors[field]}
        />
      </div>
      {isLocked(field) && (
        <span className={cn(BADGE, 'mt-6 shrink-0 bg-status-warning/15 text-status-warning')}>
          {t('settings.background.envFieldBadge')}
        </span>
      )}
    </div>
  )

  return (
    <SettingsPanel
      title={t('settings.category.background')}
      description={t('settings.background.description')}
    >
      {loadError && (
        <div
          role="alert"
          data-testid="background-settings-load-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0"
        >
          <span className="min-w-0 break-words">{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
            {t('settings.background.retry')}
          </Button>
        </div>
      )}

      {loading && !info && (
        <div
          className="py-3 text-center text-xs text-muted-foreground"
          data-testid="background-settings-loading"
        >
          {t('common.loading')}
        </div>
      )}

      {info && (
        <>
          <div className="flex flex-wrap items-center gap-1.5 min-w-0" data-testid="background-settings-badges">
            <span
              data-testid="background-settings-source-badge"
              className={cn(BADGE, SOURCE_BADGE_CLASS[source])}
            >
              {t(`settings.background.source.${source}`)}
            </span>
            {lockedFields.size > 0 && (
              <span
                data-testid="background-settings-env-badge"
                className={cn(BADGE, 'bg-status-warning/15 text-status-warning')}
              >
                {t('settings.background.envBadge')}
              </span>
            )}
          </div>

          {lockedFields.size > 0 && (
            <div
              role="status"
              data-testid="background-settings-env-banner"
              className="flex items-start gap-2 rounded-lg bg-status-warning/10 p-3 text-xs text-status-warning min-w-0"
            >
              <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {t('settings.background.envBanner')}{' '}
                {t('settings.background.envFields', { fields: lockedLabels.join(', ') })}
              </span>
            </div>
          )}

          <SettingsSection
            id="background-runtime"
            title={t('settings.background.runtime.title')}
            description={t('settings.background.runtime.description')}
          >
            <div data-testid="background-settings-enabled-toggle">
              <ToggleField
                label={t('settings.background.enabled.label')}
                description={t('settings.background.enabled.description')}
                enabled={draft.draft?.enabled ?? info.enabled}
                onToggle={() => {
                  if (isLocked('enabled')) return
                  draft.update({ enabled: !(draft.draft?.enabled ?? info.enabled) })
                }}
                disabled={isLocked('enabled') || draft.saving}
                ariaLabel={t('settings.background.enabled.label')}
              />
            </div>
            <p className="text-xs text-muted-foreground min-w-0" data-testid="background-settings-defaults">
              {t('settings.background.defaults', {
                enabled: String(info.defaults.enabled),
                maxRuns: String(info.defaults.maxRunsPerSession),
              })}
            </p>
          </SettingsSection>

          <SettingsSection
            id="background-limits"
            title={t('settings.background.limits.title')}
            description={t('settings.background.limits.description')}
          >
            {limitField(
              'maxSubagentsPerSession',
              'background-settings-max-subagents',
              'settings.background.maxSubagents.label',
              'settings.background.maxSubagents.description',
            )}
            {limitField(
              'maxProcessesPerSession',
              'background-settings-max-processes',
              'settings.background.maxProcesses.label',
              'settings.background.maxProcesses.description',
            )}
            {limitField(
              'maxRunsPerSession',
              'background-settings-max-runs',
              'settings.background.maxRuns.label',
              'settings.background.maxRuns.description',
            )}
          </SettingsSection>

          <SettingsSection
            id="background-retention"
            title={t('settings.background.retention.title')}
            description={t('settings.background.retention.description')}
          >
            {limitField(
              'logMaxBytes',
              'background-settings-log-max-bytes',
              'settings.background.logMaxBytes.label',
              'settings.background.logMaxBytes.description',
            )}
            {limitField(
              'retentionDays',
              'background-settings-retention',
              'settings.background.retention.label',
              'settings.background.retention.fieldDescription',
            )}
          </SettingsSection>

          {actionError && (
            <div
              role="alert"
              data-testid="background-settings-action-error"
              className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0 break-words"
            >
              {actionError}
            </div>
          )}

          <SettingsActions
            onSave={() => void handleSave()}
            onReset={() => void handleReset()}
            saveDisabled={!draft.dirty || hasErrors || draft.saving}
            resetDisabled={!canReset || draft.saving}
            saving={draft.saving}
            resetLabel={t('settings.background.reset')}
            saveTestId="background-settings-save"
            resetTestId="background-settings-reset"
          />
        </>
      )}

      {/* ADR-149: третья секция панели — другая runtime-секция (`recovery`),
          со своим `Save`/`Reset` и своим `restartRequired`. */}
      <RecoverySection />
    </SettingsPanel>
  )
}
