import { useCallback, useEffect, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useNotification } from '@/hooks/useNotification'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import {
  NumberField,
  SettingsActions,
  SettingsSection,
} from '@/components/ui/settings'
import {
  authSessionApi,
  type AuthSessionSettings as AuthSessionView,
  type AuthSessionSource,
} from '@/lib/api/authSession'

const BADGE = 'rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

const SOURCE_BADGE_CLASS: Record<AuthSessionSource, string> = {
  env: 'bg-status-warning/15 text-status-warning',
  runtime: 'bg-primary/15 text-primary',
  config: 'bg-muted text-muted-foreground',
  default: 'bg-muted text-muted-foreground',
}

/** Верхняя граница схемы (`auth.sessionMaxAgeMinutes`): 365 суток. */
const MAX_MINUTES = 525600

const statusOf = (err: unknown): number | undefined =>
  typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined

/**
 * «Время жизни сессии» — TTL cookie-сессии инстанса
 * (`auth.sessionMaxAgeMinutes`, минуты).
 *
 * `GET/PUT/DELETE /api/v2/settings/auth`; применяется к **новым** входам сразу,
 * без рестарта (cookie выдаётся с текущим TTL). Уже выданные сессии живут по
 * своему сроку. При env-фиксации сервер отвечает `409`, контрол блокируется.
 * Мутации — ADMIN (guard сервера). Секция встраивается в раздел «Безопасность».
 */
export function AuthSessionSettings() {
  const { t } = useI18n()
  const { notify } = useNotification()

  const [info, setInfo] = useState<AuthSessionView | null>(null)
  const [draft, setDraft] = useState('1440')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [envConflict, setEnvConflict] = useState(false)

  const apply = useCallback((next: AuthSessionView) => {
    setInfo(next)
    setDraft(String(next.sessionMaxAgeMinutes))
    setEnvConflict(next.envLocked === true || next.source === 'env')
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      apply(await authSessionApi.getAuthSession())
    } catch (err) {
      setLoadError(
        err instanceof Error && err.message
          ? err.message
          : t('settings.security.authSession.loadError'),
      )
    } finally {
      setLoading(false)
    }
  }, [apply, t])

  useEffect(() => {
    void load()
  }, [load])

  const value = info?.sessionMaxAgeMinutes ?? 1440
  const source: AuthSessionSource = info?.source ?? 'default'
  const locked = envConflict || info?.envLocked === true || source === 'env'
  const canReset = source === 'runtime' && !locked

  const parsed = Number(draft.trim())
  const valid =
    draft.trim() !== '' && Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_MINUTES
  const dirty = valid && parsed !== value

  const handleSave = useCallback(async () => {
    if (!info || saving || locked || !valid || !dirty) return
    setSaving(true)
    setActionError(null)
    try {
      apply(await authSessionApi.setAuthSession(parsed))
      notify({ text: t('settings.security.authSession.saved'), type: 'success', category: 'system' })
    } catch (err) {
      if (statusOf(err) === 409) {
        setEnvConflict(true)
        setActionError(t('settings.security.authSession.conflict'))
      } else {
        setActionError(
          t('settings.security.authSession.saveError', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
        )
      }
    } finally {
      setSaving(false)
    }
  }, [apply, dirty, info, locked, notify, parsed, saving, t, valid])

  const handleReset = useCallback(async () => {
    if (saving || locked) return
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('settings.confirm.resetMessage', { name: t('settings.security.authSession.title') }),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    setSaving(true)
    setActionError(null)
    try {
      apply(await authSessionApi.resetAuthSession())
      notify({ text: t('settings.security.authSession.resetDone'), type: 'success', category: 'system' })
    } catch (err) {
      setActionError(
        t('settings.security.authSession.resetError', {
          error: err instanceof Error ? err.message : t('common.error'),
        }),
      )
    } finally {
      setSaving(false)
    }
  }, [apply, locked, notify, saving, t])

  return (
    <SettingsSection
      id="auth-session"
      title={t('settings.security.authSession.title')}
      description={t('settings.security.authSession.description')}
      tooltip={t('settings.help.security.authSession')}
    >
      {loadError && (
        <div
          role="alert"
          data-testid="auth-session-load-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0"
        >
          <span className="min-w-0 break-words">{loadError}</span>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
            {t('settings.security.authSession.retry')}
          </Button>
        </div>
      )}

      {loading && !info && (
        <div className="py-3 text-center text-xs text-muted-foreground" data-testid="auth-session-loading">
          {t('common.loading')}
        </div>
      )}

      {info && (
        <>
          <div className="flex flex-wrap items-center gap-1.5 min-w-0" data-testid="auth-session-badges">
            <span
              data-testid="auth-session-source-badge"
              className={cn(BADGE, SOURCE_BADGE_CLASS[source])}
            >
              {t(`settings.security.authSession.source.${source}`)}
            </span>
          </div>

          {locked && (
            <div
              role="status"
              data-testid="auth-session-env-banner"
              className="flex items-start gap-2 rounded-lg bg-status-warning/10 p-3 text-xs text-status-warning min-w-0"
            >
              <Icon name="alert" className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{t('settings.security.authSession.envBanner')}</span>
            </div>
          )}

          <NumberField
            id="auth-session-input"
            data-testid="auth-session-input"
            label={t('settings.security.authSession.field')}
            description={t('settings.security.authSession.fieldHint')}
            value={draft}
            min={1}
            step={1}
            disabled={locked || saving}
            error={!valid ? t('settings.security.authSession.fieldInvalid') : undefined}
            onChange={(event) => setDraft(event.target.value)}
          />

          <p className="text-xs text-muted-foreground min-w-0">
            {t('settings.security.authSession.hint')}
          </p>

          <p className="text-xs text-muted-foreground min-w-0">
            {t('settings.security.authSession.defaults', { value: String(info.defaults) })}
          </p>

          {actionError && (
            <div
              role="alert"
              data-testid="auth-session-action-error"
              className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0 break-words"
            >
              {actionError}
            </div>
          )}

          <SettingsActions
            onSave={() => void handleSave()}
            onReset={canReset ? () => void handleReset() : undefined}
            saveDisabled={!dirty || locked || saving}
            resetDisabled={saving}
            saving={saving}
            resetLabel={t('settings.security.authSession.reset')}
          />
        </>
      )}
    </SettingsSection>
  )
}
