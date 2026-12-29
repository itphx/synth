import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { synthApi, type ExecutionProfilesDto } from '@/lib/api/synthApi'
import type { ProjectData, SessionData } from '@/lib/api/synthApi'
import { useExecutionProfilesStore } from '@/stores/executionProfilesStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { FieldTooltip } from '@/components/ui/settings'
import { PanelField, PanelSelect } from '@/components/ui/PanelControls'

/**
 * PROP-135 Ф6b: профиль исполнения сессии.
 *
 * Пустое значение — наследовать (агент → проект → умолчание инстанса): сервер
 * трактует `executorProfile: ''` как явный сброс и ключ не сохраняет. Каталог
 * профилей читается из `GET /execution/profiles`; ошибка загрузки вкладку не
 * блокирует — остаётся «Наследовать» и предупреждение, а сохранённое значение
 * видно в списке всегда (профиль мог исчезнуть из каталога).
 */
export function SessionExecutorProfileField({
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

  // Каталог нужен только для опций селекта и подписи профиля по умолчанию.
  //
  // `executionRevision` — событие шины `execution.updated`: профиль могли
  // создать/переименовать в разделе «Исполнение» (или сбросить каталог), и
  // селект должен увидеть новый состав без перезагрузки страницы.
  const executionRevision = useExecutionProfilesStore((s) => s.revision)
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
  }, [executionRevision])

  const current = (session.settings.executorProfile as string | undefined) ?? ''
  const projectProfile = (project?.executor?.profile ?? '').trim()

  // Опции: каталог инстанса + текущее значение сессии (даже если профиль исчез
  // из каталога — иначе выбор нельзя было бы увидеть и сбросить).
  const profileNames: string[] = []
  for (const name of profiles?.profiles ?? []) {
    if (!profileNames.includes(name)) profileNames.push(name)
  }
  if (current && !profileNames.includes(current)) profileNames.push(current)

  const inheritLabel = profiles
    ? t('sessionSettings.executor.inheritDefault', { profile: profiles.defaultProfile })
    : t('sessionSettings.executor.inheritUnknown')
  const inheritHint = projectProfile
    ? t('sessionSettings.executor.inheritHintProject', { profile: projectProfile })
    : t('sessionSettings.executor.inheritHint')

  // `inline` (standalone/hybrid): исполнение в процессе, профилей нет — вместо
  // селектора пояснение, менять нечего.
  if (profiles?.provider === 'inline') {
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="session-executor">
        <div className="text-xs text-muted-foreground" data-testid="session-executor-not-applicable">
          {t('sessionSettings.executor.notApplicable')}
        </div>
      </div>
    )
  }

  const handleChange = async (value: string) => {
    if (readOnly || value === current) return
    await run({
      key: 'executorProfile',
      // Пустая строка — явный сброс: сервер не сохраняет ключ, сессия наследует.
      run: () => synthApi.updateSession(session.id, { settings: { executorProfile: value } }),
      onSuccess: (updated) => useSessionsStore.getState().upsertSession(updated),
      // Ошибку показываем сами: в тексте нужен ответ сервера (или пометка о правах).
      silentError: true,
      onError: (err) => notify({
        text: (err as { status?: number } | null)?.status === 403
          ? t('sessionSettings.executor.forbidden')
          : t('sessionSettings.executor.saveError', {
              error: err instanceof Error ? err.message : String(err),
            }),
        type: 'error',
        category: 'error',
        sessionId: session.id,
      }),
    })
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="session-executor">
      <PanelField
        label={
          <span className="inline-flex items-center gap-1">
            {t('sessionSettings.executor.label')}
            <FieldTooltip text={inheritHint} />
          </span>
        }
      >
        <PanelSelect
          value={current}
          onChange={(e) => void handleChange(e.target.value)}
          disabled={readOnly || isPending('executorProfile')}
          aria-label={t('sessionSettings.executor.label')}
          data-testid="session-executor-profile"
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
        <div className="text-[0.625rem] text-status-warning" data-testid="session-executor-profiles-error">
          {t('sessionSettings.executor.loadError')}
        </div>
      )}
    </div>
  )
}
