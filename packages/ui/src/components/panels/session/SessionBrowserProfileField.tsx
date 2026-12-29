import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { synthApi, type ExecutionProfilesDto } from '@/lib/api/synthApi'
import type { ProjectData, SessionData } from '@/lib/api/synthApi'
import { useSessionsStore } from '@/stores/sessionsStore'
import { FieldTooltip } from '@/components/ui/settings'
import { PanelField, PanelSelect } from '@/components/ui/PanelControls'

/**
 * PROP-135 (браузерный контур): профиль браузерного пула сессии.
 *
 * Пустое значение — наследовать (агент → проект → умолчание инстанса
 * `execution.remote.browserProfile`); сервер трактует `browserProfile: ''`
 * как явный сброс. Каталог — только браузерные имена
 * (`GET /execution/profiles` → `browserProfiles`), exec-профили сюда не
 * попадают. `inline` — браузера нет, вместо селектора пояснение.
 */
export function SessionBrowserProfileField({
  session,
  project,
  readOnly = false,
}: {
  session: SessionData
  project: ProjectData | null
  /** Архивная сессия — read-only: селект недоступен. */
  readOnly?: boolean
}) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const { run, isPending } = usePanelSettingSave({ sessionId: session.id })

  const [profiles, setProfiles] = useState<ExecutionProfilesDto | null>(null)
  const [profilesFailed, setProfilesFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(() => synthApi.getExecutionProfiles())
      .then((dto) => {
        if (cancelled) return
        setProfiles(dto)
        setProfilesFailed(false)
      })
      .catch(() => {
        if (cancelled) return
        setProfiles(null)
        setProfilesFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const current = (session.settings.browserProfile as string | undefined) ?? ''
  const projectProfile = (project?.executor?.browserProfile ?? '').trim()

  const catalog = (profiles?.browserProfiles?.length
    ? profiles.browserProfiles
    : profiles?.browserDefaultProfile
      ? [profiles.browserDefaultProfile]
      : []
  ).map((name) => name.trim()).filter(Boolean)
  const profileNames: string[] = []
  for (const name of catalog) {
    if (!profileNames.includes(name)) profileNames.push(name)
  }
  if (current && !profileNames.includes(current)) profileNames.push(current)

  const inheritLabel = profiles?.browserDefaultProfile
    ? t('sessionSettings.browserProfile.inheritDefault', { profile: profiles.browserDefaultProfile })
    : t('sessionSettings.browserProfile.inheritUnknown')
  const inheritHint = projectProfile
    ? t('sessionSettings.browserProfile.inheritHintProject', { profile: projectProfile })
    : t('sessionSettings.browserProfile.inheritHint')

  // `inline` — браузера нет: менять нечего, показываем пояснение.
  if (profiles?.provider === 'inline') {
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="session-browser-profile">
        <div
          className="text-xs text-muted-foreground"
          data-testid="session-browser-profile-not-applicable"
        >
          {t('sessionSettings.browserProfile.notApplicable')}
        </div>
      </div>
    )
  }

  const handleChange = async (value: string) => {
    if (readOnly || value === current) return
    await run({
      key: 'browserProfile',
      run: () => synthApi.updateSession(session.id, { settings: { browserProfile: value } }),
      onSuccess: (updated) => useSessionsStore.getState().upsertSession(updated),
      silentError: true,
      onError: (err) => notify({
        text: (err as { status?: number } | null)?.status === 403
          ? t('sessionSettings.browserProfile.forbidden')
          : t('sessionSettings.browserProfile.saveError', {
              error: err instanceof Error ? err.message : String(err),
            }),
        type: 'error',
        category: 'error',
        sessionId: session.id,
      }),
    })
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="session-browser-profile">
      <PanelField
        label={
          <span className="inline-flex items-center gap-1">
            {t('sessionSettings.browserProfile.label')}
            <FieldTooltip text={inheritHint} />
          </span>
        }
      >
        <PanelSelect
          value={current}
          onChange={(e) => void handleChange(e.target.value)}
          disabled={readOnly || isPending('browserProfile')}
          aria-label={t('sessionSettings.browserProfile.label')}
          data-testid="session-browser-profile-select"
        >
          <option value="">{inheritLabel}</option>
          {profileNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </PanelSelect>
      </PanelField>
      {profilesFailed && (
        <div
          className="text-[0.625rem] text-status-warning"
          data-testid="session-browser-profile-profiles-error"
        >
          {t('sessionSettings.browserProfile.loadError')}
        </div>
      )}
    </div>
  )
}
