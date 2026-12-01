import { useCallback, useEffect, useRef, useState } from 'react'
import { SYNTH_VERSION } from '@itphx/synth-shared/version'

import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { confirm } from '@/lib/confirm'
import { formatDateTime } from '@/lib/formatDate'
import { reloadAppShell } from '@/lib/appShell'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/Toggle'
import { Icon } from '../icon/Icon'
import { SelectContent, SelectItem } from '../ui/select'
import { FieldTooltip, SelectField, SettingsSection } from '../ui/settings'
import { synthApi, type RestartStatus } from '@/lib/api/synthApi'
import {
  updateErrorMessage,
  updateErrorStatus,
  updatesApi,
  type ResolvedUpdateChannel,
  type UpdateChannel,
  type UpdateCheckResult,
  type UpdatesSettings,
} from '@/lib/api/updates'
import {
  UPDATE_PROGRESS_MAX_LINES,
  UPDATE_RESTART_POLL_INTERVAL_MS,
  UPDATE_RESTART_TIMEOUT_MS,
  useUpdatesApplyStore,
  type HealthBaseline,
} from '@/stores/updatesApplyStore'

export {
  UPDATE_PROGRESS_MAX_LINES,
  UPDATE_RESTART_POLL_INTERVAL_MS,
  UPDATE_RESTART_TIMEOUT_MS,
}

/** Сколько последних строк прогресса видно (остальное — скроллом). */
export const UPDATE_PROGRESS_VISIBLE_LINES = 12

const CHANNELS: readonly UpdateChannel[] = ['auto', 'stable', 'beta']

/** Обновление, которое можно установить: явная проверка или кэш сервера. */
interface PendingUpdate {
  version: string
  channel: ResolvedUpdateChannel
}

/** Канал установленной версии — выводится из `SYNTH_VERSION` (ADR-133 §1). */
export function installedChannel(version: string): ResolvedUpdateChannel {
  return version.includes('-beta.') ? 'beta' : 'stable'
}

/**
 * Обновление к установке из данных проверки (явной или кэша автопроверки).
 *
 * **Страховка клиента:** версия, равная установленной, установкой не считается —
 * даже если сервер прислал `hasUpdate: true` (старый сервер, гонка, кэш до
 * установки). Сервер пересчитывает `lastCheck` при чтении, но карточка не должна
 * предлагать «обновление» на ту же версию ни при каких данных.
 */
function pendingOf(
  info:
    | { hasUpdate: boolean; latestVersion: string; channel: ResolvedUpdateChannel }
    | null,
): PendingUpdate | null {
  if (!info || !info.hasUpdate) return null
  if (!info.latestVersion || info.latestVersion === SYNTH_VERSION) return null
  return { version: info.latestVersion, channel: info.channel }
}

const asChannel = (value: string): UpdateChannel =>
  (CHANNELS as readonly string[]).includes(value) ? (value as UpdateChannel) : 'auto'

/** Пропсы компонента (тестовые точки подмены перезагрузки и опроса). */
export interface UpdatesCardProps {
  /** Перезагрузка страницы после рестарта; по умолчанию `window.location.reload()`. */
  onReload?: () => void
  /** Интервал опроса `/health` (мс). */
  pollIntervalMs?: number
  /** Таймаут ожидания нового `(startedAt, version)` (мс). */
  restartTimeoutMs?: number
}

/**
 * ADR-133 §8 / ADR-072: блок «Обновления» раздела «Панель управления» —
 * текущая версия и канал, выбор канала проверки, автопроверка
 * (`GET/PUT /settings/updates`), явная проверка (`GET /updates/check?force=1`) и
 * установка (`POST /updates/apply`, SSE) с опциональным перезапуском инстанса.
 *
 * Установка — **фоновая серверная операция**: состояние и подписка живут в
 * `updatesApplyStore`, поэтому уход в другой раздел настроек (размонтирование)
 * установку не прерывает — при возврате `resume()` догоняет прогресс по
 * `GET /updates/apply/status`. Отмена — явная кнопка (`POST /updates/apply/cancel`).
 *
 * После установки с рестартом UI ждёт смену пары `(startedAt, version)` в
 * `/health` и перезагружает страницу; без рестарта — предлагает перезапустить
 * инстанс вручную (ADR-092, инвариант 24). Самообновление вне standalone
 * (Docker/Helm/managed) сервер отклоняет `409 UPDATE_UNSUPPORTED`.
 */
export function UpdatesCard({
  onReload,
  pollIntervalMs = UPDATE_RESTART_POLL_INTERVAL_MS,
  restartTimeoutMs = UPDATE_RESTART_TIMEOUT_MS,
}: UpdatesCardProps = {}) {
  const { t, locale } = useI18n()
  const { notify } = useNotification()

  const reloadPage = useCallback(() => {
    if (onReload) onReload()
    // Сброс кэшей шелла + метка «перезагрузились ради обновления»: иначе
    // PwaUpdatePrompt на новой странице найдёт waiting-SW и перезагрузит ещё раз.
    else void reloadAppShell()
  }, [onReload])

  const [settings, setSettings] = useState<UpdatesSettings | null>(null)
  const [settingsLoading, setSettingsLoading] = useState(true)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [savePending, setSavePending] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const [channel, setChannel] = useState<UpdateChannel>('auto')
  const [checking, setChecking] = useState(false)
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(null)
  const [checkError, setCheckError] = useState<string | null>(null)

  const [restartStatus, setRestartStatus] = useState<RestartStatus | null>(null)

  const [restartAfter, setRestartAfter] = useState(true)

  /** Состояние установки — в сторе: размонтирование карточки его не теряет. */
  const applyState = useUpdatesApplyStore((s) => s.state)
  const progress = useUpdatesApplyStore((s) => s.lines)
  const done = useUpdatesApplyStore((s) => s.done)
  const applyError = useUpdatesApplyStore((s) => s.error)
  const errorKind = useUpdatesApplyStore((s) => s.errorKind)
  const unsupportedReason = useUpdatesApplyStore((s) => s.unsupportedReason)
  const restartOverlay = useUpdatesApplyStore((s) => s.waitingRestart)
  const restartApplied = useUpdatesApplyStore((s) => s.restartApplied)
  const startApply = useUpdatesApplyStore((s) => s.startApply)
  const cancelApply = useUpdatesApplyStore((s) => s.cancelApply)
  const resumeApply = useUpdatesApplyStore((s) => s.resume)
  const waitForRestart = useUpdatesApplyStore((s) => s.waitForRestart)
  const setApplyError = useUpdatesApplyStore((s) => s.setError)
  const clearApplyError = useUpdatesApplyStore((s) => s.clearError)
  const setReloadHandler = useUpdatesApplyStore((s) => s.setReloadHandler)
  const resetApply = useUpdatesApplyStore((s) => s.reset)

  /** Таймеры фонового перечитывания карточки после включения автопроверки. */
  const refreshTimersRef = useRef<number[]>([])

  const updating = applyState === 'running'

  /**
   * Что можно установить. Явная проверка авторитетнее кэша: если она была, кэш
   * не учитывается. Без явной проверки берём данные автопроверки (`lastCheck`) —
   * раньше кнопка «Обновить» зависела только от `checkResult`, поэтому при
   * найденном автопроверкой обновлении её не было.
   * В обоих случаях версия, равная установленной, установкой не считается
   * (`pendingOf`) — иначе карточка предлагала «обновление» на текущую версию
   * (кэш содержал `hasUpdate:true` с момента до установки).
   */
  const lastCheck = settings?.lastCheck ?? null
  const pendingUpdate: PendingUpdate | null = checkResult
    ? pendingOf(checkResult)
    : lastCheck && !lastCheck.error
      ? pendingOf(lastCheck)
      : null

  const loadSettings = useCallback(async () => {
    setSettingsLoading(true)
    setSettingsError(null)
    try {
      const next = await updatesApi.getUpdatesSettings()
      setSettings(next)
      setChannel(next.channel)
    } catch (err) {
      setSettingsError(
        t('admin.updates.loadError', {
          error: updateErrorMessage(err, t('common.error')),
        }),
      )
    } finally {
      setSettingsLoading(false)
    }
  }, [t])

  /**
   * Тихое перечитывание (без спиннера и без смены выбранного канала):
   * сервер запускает проверку в фоне, свежее время появляется с задержкой.
   */
  const reloadSettings = useCallback(async () => {
    try {
      setSettings(await updatesApi.getUpdatesSettings())
    } catch {
      // Фоновое обновление карточки — ошибку не показываем.
    }
  }, [])

  /** Перечитать карточку через ~2 с и ещё раз через ~5 с (проверка успеет пройти). */
  const scheduleSettingsRefresh = useCallback(() => {
    for (const id of refreshTimersRef.current) window.clearTimeout(id)
    refreshTimersRef.current = [2000, 5000].map((delay) =>
      window.setTimeout(() => {
        void reloadSettings()
      }, delay),
    )
  }, [reloadSettings])

  const loadRestartStatus = useCallback(async () => {
    try {
      setRestartStatus(await synthApi.getRestartStatus())
    } catch {
      // Эндпоинт рестарта может отсутствовать (старый сервер) — просто недоступен.
      setRestartStatus(null)
    }
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  useEffect(() => {
    void loadRestartStatus()
  }, [loadRestartStatus])

  // Перезагрузку после рестарта делает стор (ожидание живёт вне компонента);
  // карточка лишь сообщает, чем перезагружать страницу.
  useEffect(() => {
    setReloadHandler(reloadPage)
    return () => setReloadHandler(null)
  }, [reloadPage, setReloadHandler])

  // Догон: снапшот установки + переподписка, если операция ещё идёт. Так прогресс
  // виден сразу после возврата в раздел (или перезагрузки вкладки).
  useEffect(() => {
    void resumeApply({ pollIntervalMs, restartTimeoutMs })
  }, [pollIntervalMs, restartTimeoutMs, resumeApply])

  // Снять таймеры перечитывания при размонтировании (установку не трогаем:
  // её подписка и ожидание рестарта живут в сторе).
  useEffect(
    () => () => {
      for (const id of refreshTimersRef.current) window.clearTimeout(id)
      refreshTimersRef.current = []
    },
    [],
  )

  /** Автопроверка: `PUT /settings/updates {check}`, без перезагрузки страницы. */
  const handleToggleAuto = useCallback(async () => {
    if (!settings || savePending || settings.envLocked) return
    setSavePending(true)
    setSaveError(null)
    try {
      const next = await updatesApi.putUpdatesSettings({ check: !settings.check })
      setSettings(next)
      notify({ text: t('admin.updates.saved'), type: 'success', category: 'system' })
      // Сервер запускает проверку сразу при включении — время появится через
      // пару секунд; перечитываем карточку без нажатия «Проверить».
      if (next.check) scheduleSettingsRefresh()
    } catch (err) {
      if (updateErrorStatus(err) === 409) {
        setSettings((prev) => (prev ? { ...prev, envLocked: true, source: 'env' } : prev))
        setSaveError(t('admin.updates.error.conflict'))
      } else {
        setSaveError(
          t('admin.updates.saveError', {
            error: updateErrorMessage(err, t('common.error')),
          }),
        )
      }
    } finally {
      setSavePending(false)
    }
  }, [notify, savePending, scheduleSettingsRefresh, settings, t])

  /** «Проверить»: всегда `force=1` — кэш сервера игнорируется (ADR-133 §3). */
  const handleCheck = useCallback(async () => {
    if (checking) return
    setChecking(true)
    setCheckError(null)
    clearApplyError()
    try {
      const result = await updatesApi.checkUpdates({ channel, force: true })
      setCheckResult(result)
      if (result.error) {
        setCheckError(t('admin.updates.error.check', { error: result.error }))
      }
    } catch (err) {
      setCheckResult(null)
      setCheckError(
        t('admin.updates.error.check', {
          error: updateErrorMessage(err, t('common.error')),
        }),
      )
    } finally {
      setChecking(false)
    }
  }, [channel, checking, clearApplyError, t])

  /** «Перезапустить» — graceful restart инстанса (exit 75) и ожидание старта. */
  const handleRestartInstance = useCallback(
    async (baseline?: HealthBaseline) => {
      if (restartStatus?.supported !== true) return
      clearApplyError()
      try {
        const response = await synthApi.restartInstance()
        void waitForRestart(
          baseline ?? { startedAt: response.startedAt, version: done?.version ?? SYNTH_VERSION },
          { pollIntervalMs, restartTimeoutMs },
        )
      } catch (err) {
        setApplyError('restart', updateErrorMessage(err, t('common.error')))
      }
    },
    [
      clearApplyError,
      done?.version,
      pollIntervalMs,
      restartStatus,
      restartTimeoutMs,
      setApplyError,
      t,
      waitForRestart,
    ],
  )

  /** «Обновить»: подтверждение → фоновая установка на сервере (+ опц. рестарт). */
  const handleApply = useCallback(async () => {
    if (!pendingUpdate || updating) return
    const version = pendingUpdate.version
    const targetChannel = pendingUpdate.channel
    const ok = await confirm({
      title: t('admin.updates.confirmTitle'),
      message: t('admin.updates.confirmMessage', {
        version,
        channel: t(`admin.updates.channel.${targetChannel}`),
      }),
      confirmLabel: t('admin.updates.confirmAction'),
      icon: 'rocket',
    })
    if (!ok) return

    const restart = restartAfter && restartStatus?.supported === true
    await startApply(
      { version, channel: targetChannel, restart },
      { pollIntervalMs, restartTimeoutMs },
    )
  }, [pendingUpdate, pollIntervalMs, restartAfter, restartStatus, restartTimeoutMs, startApply, t, updating])

  /** «Отмена» — явная отмена на сервере (обрыв SSE установку больше не гасит). */
  const handleCancel = useCallback(() => {
    void cancelApply()
  }, [cancelApply])

  const installed = installedChannel(SYNTH_VERSION)
  const autoCheck = settings?.check === true
  const envLocked = settings?.envLocked === true
  const checkIntervalHours = settings?.intervalHours ?? 24
  const restartSupported = restartStatus?.supported === true
  const canCheck = !checking
  const showUpdate = pendingUpdate !== null
  /**
   * Оба блока (кэш и явная проверка) показывают статус по тому же правилу, что
   * и кнопку: версия, равная установленной, — не «доступное обновление» (иначе
   * карточка писала бы «Доступна версия <текущая>» — баг приёмки беты).
   */
  const checkResultUpdate = checkResult !== null && pendingOf(checkResult) !== null
  const lastCheckUpdate = lastCheck !== null && pendingOf(lastCheck) !== null
  const restartHint = restartSupported
    ? t('admin.updates.restartAfterHint')
    : restartStatus?.reason
      ? t('admin.updates.restartUnsupported', { reason: restartStatus.reason })
      : t('admin.updates.restartUnavailable')

  /** Текст ошибки установки: стор хранит «сырой» текст, локаль — в карточке. */
  const updateError =
    errorKind === 'cancelled'
      ? t('admin.updates.cancelled')
      : errorKind === 'restartTimeout'
        ? t('admin.updates.restartTimeout')
        : errorKind === 'restart'
          ? t('admin.updates.restartError', {
              error: applyError ?? t('common.error'),
            })
          : errorKind === 'apply'
            ? t('admin.updates.error.apply', {
                error: applyError ?? t('admin.updates.error.applyUnknown'),
              })
            : null

  /**
   * Установка относится к версии, которую ещё не запустил текущий процесс, —
   * значит нужен перезапуск (сообщение `done` про «установлено»).
   */
  const doneNeedsRestart =
    done !== null && done.version !== undefined && done.version !== SYNTH_VERSION

  /**
   * Завершённая установка блокирует следующую, только если это **та же**
   * версия, что сейчас предлагается. Снапшот `done` живёт на сервере до
   * перезапуска процесса (`reset()` по HTTP недостижим), поэтому блокировка по
   * самому факту `done` навсегда закрывала кнопку «Обновить» для следующей
   * версии — вплоть до ручного перезапуска инстанса (D1).
   */
  const doneForPending =
    done !== null && pendingUpdate !== null && done.version === pendingUpdate.version

  /**
   * Лог установки. Пока идёт операция — активный блок (спиннер, отмена, хвост
   * вывода). После завершения (`done`/`error`/`cancelled`) лог **не исчезает**, а
   * сворачивается в `<details>` — диагностика доступна без перезагрузки, но
   * карточка не выглядит как «установка идёт прямо сейчас» (то же для
   * восстановленного снапшота терминального состояния).
   */
  const applyFinished = applyState === 'done' || applyState === 'error' || applyState === 'cancelled'
  const showActiveProgress = updating
  const showLogDetails = !updating && applyFinished && progress.length > 0

  /** Кнопка ручного перезапуска (в блоке завершённой установки). */
  const restartNowButton =
    restartSupported && !restartOverlay ? (
      <Button
        variant="outline-primary"
        onClick={() => void handleRestartInstance()}
        data-testid="updates-restart-now"
      >
        <Icon name="refresh" className="size-3.5" />
        {t('admin.updates.restartNow')}
      </Button>
    ) : null

  /**
   * Рестарт уже применён (стор сверил `/health` с версией установки): ждать и
   * перезапускать нечего — нужна только перезагрузка страницы, и только по
   * действию пользователя (D5: авто-reload срабатывал до реального рестарта).
   */
  const reloadAfterRestart = done !== null && done.restartScheduled === true && restartApplied

  const reloadPageButton = (
    <Button
      variant="outline-primary"
      onClick={() => reloadPage()}
      data-testid="updates-reload-page"
    >
      <Icon name="refresh" className="size-3.5" />
      {t('admin.updates.reloadPage')}
    </Button>
  )

  const channelItems = CHANNELS.map((value) => ({
    value,
    label: t(`admin.updates.channel.${value}`),
  }))

  return (
    <SettingsSection
      id="dashboard-updates"
      title={t('admin.updates.title')}
      tooltip={t('admin.updates.description')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            className="min-h-[var(--control-height)] shrink-0"
            onClick={() => void handleCheck()}
            disabled={!canCheck}
            data-testid="updates-check"
          >
            <Icon
              name={checking ? 'loader-2' : 'refresh'}
              className={cn('size-3.5', checking && 'animate-spin')}
            />
            {checking ? t('admin.updates.checking') : t('admin.updates.check')}
          </Button>
          {showUpdate && (
            <Button
              variant="primary"
              className="min-h-[var(--control-height)] shrink-0"
              onClick={() => void handleApply()}
              disabled={updating || doneForPending || unsupportedReason !== null}
              data-testid="updates-apply"
            >
              <Icon name="download" className="size-3.5" />
              {updating ? t('admin.updates.updating') : t('admin.updates.update')}
            </Button>
          )}
        </div>
      }
    >
      {settingsError && (
        <div role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
          {settingsError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 min-w-0" data-testid="updates-current">
        <span className="text-sm text-muted-foreground">{t('admin.updates.currentVersion')}</span>
        <span className="font-mono text-sm text-foreground">{SYNTH_VERSION}</span>
        <span
          className={cn(
            'rounded px-1.5 py-0.5 text-[0.625rem] font-medium',
            installed === 'beta'
              ? 'bg-primary/15 text-primary'
              : 'bg-muted text-muted-foreground',
          )}
          data-testid="updates-channel-badge"
        >
          {t(`admin.updates.channel.${installed}`)}
        </span>
      </div>

      <SelectField
        label={t('admin.updates.channel')}
        value={channel}
        onValueChange={(value) => {
          const next = asChannel(value)
          setChannel(next)
          setCheckResult(null)
          setCheckError(null)
          clearApplyError()
          if (!updating) resetApply()
        }}
        triggerTestId="updates-channel"
        items={channelItems}
        disabled={settingsLoading}
      >
        <SelectContent>
          {channelItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </SelectField>

      <div data-testid="updates-auto-check">
        <div className="flex items-start justify-between gap-3 min-w-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <span className="text-sm font-medium text-foreground break-words">
                {t('admin.updates.autoCheck')}
              </span>
              <FieldTooltip text={t('admin.updates.autoCheckHint')} />
            </div>
            {envLocked && (
              <p
                className="text-xs text-status-warning break-words"
                data-testid="updates-env-locked"
              >
                {t('admin.updates.envLocked')}
              </p>
            )}
          </div>
          <div className="shrink-0" data-testid="updates-auto-check-toggle">
            <Toggle
              enabled={autoCheck}
              onToggle={() => void handleToggleAuto()}
              ariaLabel={t('admin.updates.autoCheck')}
              disabled={!settings || envLocked}
              pending={savePending}
            />
          </div>
        </div>
        {saveError && (
          <div role="alert" className="mt-2 text-xs text-destructive break-words">
            {saveError}
          </div>
        )}
      </div>

      {/* Время последней проверки из кэша сервера. Ручная проверка имеет свой блок
          (`updates-check-result`) — здесь он не дублируется. */}
      {!checkResult && (
        <div
          className="space-y-1 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0"
          data-testid="updates-last-check"
        >
          <div className="flex flex-wrap items-baseline gap-1.5 min-w-0">
            <span className="text-sm font-medium text-foreground break-words">
              {t('admin.updates.lastCheck')}
            </span>
            <span
              className="text-xs text-muted-foreground break-words"
              data-testid="updates-last-check-time"
            >
              {lastCheck
                ? formatDateTime(lastCheck.checkedAt, locale)
                : t('admin.updates.lastCheckNever')}
            </span>
          </div>
          {lastCheck && (
            <div
              className={cn(
                'text-sm break-words',
                lastCheck.error
                  ? 'text-destructive'
                  : lastCheckUpdate
                    ? 'text-status-warning'
                    : 'text-status-success',
              )}
              data-testid="updates-last-check-status"
            >
              {lastCheck.error
                ? t('admin.updates.lastCheckError', { error: lastCheck.error })
                : lastCheckUpdate
                  ? t('admin.updates.updateAvailable', { version: lastCheck.latestVersion })
                  : t('admin.updates.upToDate')}
            </div>
          )}
          {!autoCheck && (
            <div
              className="text-xs text-muted-foreground break-words"
              data-testid="updates-last-check-scheduled"
            >
              {t('admin.updates.lastCheckDisabled')}
            </div>
          )}
          {lastCheck?.stale && (
            <div
              className="text-xs text-status-warning break-words"
              data-testid="updates-last-check-stale"
            >
              {t('admin.updates.lastCheckStale', { hours: checkIntervalHours })}
            </div>
          )}
        </div>
      )}

      {checkError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive"
          data-testid="updates-check-error"
        >
          {checkError}
        </div>
      )}

      {checkResult && !checking && (
        <div
          className="space-y-1 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0"
          data-testid="updates-check-result"
        >
          <div
            className={cn(
              'text-sm font-medium break-words',
              checkResultUpdate ? 'text-status-warning' : 'text-status-success',
            )}
            data-testid="updates-check-summary"
          >
            {checkResultUpdate
              ? t('admin.updates.updateAvailable', { version: checkResult.latestVersion })
              : t('admin.updates.upToDate')}
          </div>
          <div className="text-xs text-muted-foreground break-words">
            {t('admin.updates.latestVersion')}:{' '}
            <span className="font-mono">{checkResult.latestVersion}</span>
            {checkResult.prerelease && ` · ${t('admin.updates.prerelease')}`}
          </div>
          {checkResult.registry && (
            <div className="text-xs text-muted-foreground break-words">
              {t('admin.updates.registry')}:{' '}
              <span className="font-mono">{checkResult.registry}</span>
            </div>
          )}
          <div className="text-xs text-muted-foreground break-words">
            {t('admin.updates.checkedAt', {
              date: formatDateTime(checkResult.checkedAt, locale),
            })}
          </div>
        </div>
      )}

      {unsupportedReason && (
        <div
          role="alert"
          className="space-y-1 rounded-lg bg-status-warning/10 p-3 text-sm text-status-warning"
          data-testid="updates-unsupported"
        >
          <div className="break-words">
            {t('admin.updates.unsupported', { reason: unsupportedReason })}
          </div>
          <div className="text-xs break-words">{t('admin.updates.unsupportedHint')}</div>
        </div>
      )}

      {showUpdate && (
        <div className="flex items-start gap-2 min-w-0" data-testid="updates-restart-option">
          <label
            className={cn(
              'flex flex-1 items-start gap-2 min-w-0',
              restartSupported ? 'cursor-pointer' : 'cursor-default opacity-60',
            )}
          >
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={restartSupported && restartAfter}
              disabled={!restartSupported || updating}
              onChange={(e) => setRestartAfter(e.target.checked)}
              data-testid="updates-restart-after"
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-foreground break-words">
                {t('admin.updates.restartAfter')}
              </span>
              <span className="block text-xs text-muted-foreground break-words">
                {restartHint}
              </span>
            </span>
          </label>
        </div>
      )}

      {showActiveProgress && (
        <div className="space-y-2 min-w-0" data-testid="updates-progress">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 text-sm font-medium text-foreground">
              <Icon name="loader-2" className="size-4 shrink-0 animate-spin" />
              <span className="min-w-0 break-words">{t('admin.updates.progressTitle')}</span>
            </div>
            {updating && (
              <Button
                variant="outline-muted"
                className="shrink-0"
                onClick={handleCancel}
                data-testid="updates-cancel"
              >
                {t('admin.updates.cancel')}
              </Button>
            )}
          </div>
          <pre
            className="max-h-40 overflow-auto rounded-lg border border-border/60 bg-surface-inset p-2 font-mono text-[0.6875rem] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words"
            data-testid="updates-log"
          >
            {progress.slice(-UPDATE_PROGRESS_VISIBLE_LINES).join('\n')}
          </pre>
        </div>
      )}

      {/* Завершённая установка: лог доступен, но свёрнут (по умолчанию закрыт). */}
      {showLogDetails && (
        <details
          className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-2 min-w-0"
          data-testid="updates-log-details"
        >
          <summary
            className="cursor-pointer select-none text-xs font-medium text-muted-foreground break-words"
            data-testid="updates-log-summary"
          >
            {t('admin.updates.logToggle', { count: progress.length })}
          </summary>
          <pre
            className="mt-2 max-h-40 overflow-auto rounded-lg border border-border/60 bg-surface-inset p-2 font-mono text-[0.6875rem] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words"
            data-testid="updates-log"
          >
            {progress.slice(-UPDATE_PROGRESS_VISIBLE_LINES).join('\n')}
          </pre>
        </details>
      )}

      {updateError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive"
          data-testid="updates-error"
        >
          {updateError}
        </div>
      )}

      {done && doneForPending && (
        <div
          role="status"
          className="space-y-2 rounded-lg border border-status-success/40 bg-status-success/10 p-3 min-w-0"
          data-testid="updates-done"
        >
          <div className="text-sm text-status-success break-words">
            {reloadAfterRestart
              ? t('admin.updates.doneRestartApplied')
              : done.restartScheduled
                ? t('admin.updates.doneRestartScheduled')
                : t('admin.updates.doneNeedRestart')}
          </div>
          {done.version && (
            <div className="text-xs text-muted-foreground break-words">
              {t('admin.updates.doneVersion', { version: done.version })}
            </div>
          )}
          {done.message && (
            <div className="text-xs text-muted-foreground break-words">{done.message}</div>
          )}
          {reloadAfterRestart ? reloadPageButton : restartNowButton}
        </div>
      )}

      {/* Установка относится к другой версии (например снапшот прошлой установки
          до перезапуска) — не выдаём её за текущую: только «последняя установка». */}
      {done && !doneForPending && done.version !== undefined && (
        <div
          role="status"
          className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0"
          data-testid="updates-done-previous"
        >
          <div className="text-sm text-muted-foreground break-words">
            {t('admin.updates.donePrevious', { version: done.version })}
          </div>
          {doneNeedsRestart && restartNowButton}
        </div>
      )}

      {restartOverlay && (
        <div
          className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-background/80 p-4 backdrop-blur-sm"
          role="status"
          data-testid="updates-restart-overlay"
        >
          <Icon name="loader-2" className="size-6 animate-spin text-primary" />
          <div className="text-sm font-medium text-foreground">{t('admin.updates.restarting')}</div>
          <div className="text-xs text-muted-foreground text-center">
            {t('admin.updates.restartWaiting')}
          </div>
        </div>
      )}
    </SettingsSection>
  )
}
