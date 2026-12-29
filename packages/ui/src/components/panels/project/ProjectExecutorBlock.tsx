import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { synthApi, type ProjectData, type ExecutionProfilesDto } from '@/lib/api/synthApi'
import { PanelField, PanelSelect } from '@/components/ui/PanelControls'
import { useExecutionProfilesStore } from '@/stores/executionProfilesStore'

/** Debounce автосохранения настроек исполнения проекта (мс). */
const PROJECT_EXECUTOR_AUTOSAVE_DEBOUNCE_MS = 500

/**
 * PROP-135 Ф6a: профиль исполнения проекта и потолок разрешённых профилей.
 *
 * Автосохранение (как в `SessionSettingsTab`): селекты — сразу, списки — с
 * debounce ~500 мс; статус — тосты `panel.saved`/`panel.saveError` через
 * `usePanelSettingSave`. Кнопки «Сохранить» нет; «Сбросить» возвращает
 * значения формы к последним сохранённым (данные не чистит).
 *
 * ADR-135 (аддендум): пустой список разрешённых = «профилей нет» — селект
 * профиля заблокирован.
 */
export function ProjectExecutorBlock({
  project,
  canManage,
  sessionId,
  onUpdated,
}: {
  project: ProjectData
  canManage: boolean
  sessionId?: string
  onUpdated: (updated: ProjectData) => void
}) {
  const { t } = useI18n()
  const { run, isPending } = usePanelSettingSave({ sessionId })

  const executor = project.executor ?? null
  const configuredProfile = executor?.profile ?? ''
  const configuredAllowed = executor?.allowedProfiles ?? []
  // PROP-135 (браузерный контур): отдельные значения браузерного пула.
  const configuredBrowserProfile = executor?.browserProfile ?? ''
  const configuredBrowserAllowed = executor?.allowedBrowserProfiles ?? []

  const [profiles, setProfiles] = useState<ExecutionProfilesDto | null>(null)
  const [profilesFailed, setProfilesFailed] = useState(false)
  const [profileDraft, setProfileDraft] = useState(configuredProfile)
  const [allowedDraft, setAllowedDraft] = useState<string[]>([...configuredAllowed])
  const [browserProfileDraft, setBrowserProfileDraft] = useState(configuredBrowserProfile)
  const [browserAllowedDraft, setBrowserAllowedDraft] = useState<string[]>([...configuredBrowserAllowed])

  /** Последние успешно сохранённые значения — «Сбросить» возвращает их. */
  const savedRef = useRef({
    profile: configuredProfile,
    allowed: [...configuredAllowed],
    browserProfile: configuredBrowserProfile,
    browserAllowed: [...configuredBrowserAllowed],
  })
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<(() => void) | null>(null)

  // Каталог профилей читается при открытии секции: он нужен и для селекта, и для
  // списка «разрешённых». Ошибка не блокирует вкладку — показываем текущее
  // значение (профиль по умолчанию неизвестен → нейтральная подпись).
  //
  // Только при праве управления: чтение `/execution/profiles` в managed — ADMIN/LEAD,
  // иначе редактор проекта получал бы 403 на каждом открытии вкладки.
  //
  // `executionRevision` — событие шины `execution.updated`: профиль могли
  // создать/переименовать в разделе «Исполнение», и селект должен увидеть новый
  // состав без перезагрузки страницы. Перечитывается только каталог: черновики
  // (`profileDraft`/`allowedDraft`/браузерные) сбрасывает лишь эффект ниже по
  // `executor`, так что начатая правка не теряется.
  const executionRevision = useExecutionProfilesStore((s) => s.revision)
  useEffect(() => {
    if (!canManage) return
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
  }, [canManage, executionRevision])

  // Изменения проекта извне секции (сохранение, другой клиент) синхронизируют черновик.
  // Потолок не задан (`null`/`undefined`) — проект не ограничивает: отмечаем
  // весь каталог (иначе селект был бы «выключен», хотя профиль разрешён).
  useEffect(() => {
    const execCatalog = (profiles?.profiles ?? []).map((name) => name.trim()).filter(Boolean)
    const browserCat = (profiles?.browserProfiles?.length
      ? profiles.browserProfiles
      : profiles?.browserDefaultProfile
        ? [profiles.browserDefaultProfile]
        : []
    ).map((name) => name.trim()).filter(Boolean)
    setProfileDraft(executor?.profile ?? '')
    setAllowedDraft([...(executor?.allowedProfiles ?? execCatalog)])
    setBrowserProfileDraft(executor?.browserProfile ?? '')
    setBrowserAllowedDraft([...(executor?.allowedBrowserProfiles ?? browserCat)])
    savedRef.current = {
      profile: executor?.profile ?? '',
      allowed: [...(executor?.allowedProfiles ?? execCatalog)],
      browserProfile: executor?.browserProfile ?? '',
      browserAllowed: [...(executor?.allowedBrowserProfiles ?? browserCat)],
    }
  }, [executor, profiles])

  // Опции: каталог инстанса + сохранённые значения проекта (даже если профиль
  // исчез из каталога — иначе текущий выбор нельзя было бы увидеть).
  const profileNames: string[] = []
  const seen = new Set<string>()
  const pushName = (name: string | undefined) => {
    const trimmed = (name ?? '').trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    profileNames.push(trimmed)
  }
  for (const name of profiles?.profiles ?? []) pushName(name)
  pushName(configuredProfile)
  for (const name of configuredAllowed) pushName(name)

  // Браузерный каталог — отдельный: `browserProfiles` (пусто → дефолт).
  const browserCatalog = (profiles?.browserProfiles?.length
    ? profiles.browserProfiles
    : profiles?.browserDefaultProfile
      ? [profiles.browserDefaultProfile]
      : []
  )
  const browserNames: string[] = []
  const pushBrowser = (name: string | undefined) => {
    const trimmed = (name ?? '').trim()
    if (!trimmed || browserNames.includes(trimmed)) return
    browserNames.push(trimmed)
  }
  for (const name of browserCatalog) pushBrowser(name)
  pushBrowser(configuredBrowserProfile)
  for (const name of configuredBrowserAllowed) pushBrowser(name)

  const saved = savedRef.current
  const dirty =
    profileDraft !== saved.profile ||
    browserProfileDraft !== saved.browserProfile ||
    allowedDraft.length !== saved.allowed.length ||
    allowedDraft.some((name) => !saved.allowed.includes(name)) ||
    browserAllowedDraft.length !== saved.browserAllowed.length ||
    browserAllowedDraft.some((name) => !saved.browserAllowed.includes(name))

  /** Сохранение текущих значений блока (общий шаг для immediate/debounce). */
  const saveExecutor = useCallback(() => {
    // PROP-154: без права управления (в т.ч. архивный проект) в PATCH не уходим.
    if (!canManage) return
    const values = {
      profile: profileDraft.trim(),
      allowed: [...allowedDraft],
      browserProfile: browserProfileDraft.trim(),
      browserAllowed: [...browserAllowedDraft],
    }
    void run({
      key: 'project-executor',
      run: async () => {
        const updated = await synthApi.updateProject(project.id, {
          executor: {
            // null сбрасывает профиль (наследование);
            // пустой список разрешённых = «профилей нет» (ADR-135).
            profile: values.profile || null,
            allowedProfiles: values.allowed,
            browserProfile: values.browserProfile || null,
            allowedBrowserProfiles: values.browserAllowed,
          },
        })
        return { updated, values }
      },
      onSuccess: ({ updated, values: savedValues }) => {
        savedRef.current = {
          profile: savedValues.profile,
          allowed: savedValues.allowed,
          browserProfile: savedValues.browserProfile,
          browserAllowed: savedValues.browserAllowed,
        }
        onUpdated(updated)
      },
      onError: () => {
        // Откат к сохранённым значениям (никаких «залипших» правок).
        const current = savedRef.current
        setProfileDraft(current.profile)
        setAllowedDraft([...current.allowed])
        setBrowserProfileDraft(current.browserProfile)
        setBrowserAllowedDraft([...current.browserAllowed])
      },
    })
  }, [allowedDraft, browserAllowedDraft, browserProfileDraft, canManage, onUpdated, profileDraft, project.id, run])

  // Автосохранение: селекты — сразу, списки — с debounce ~500 мс.
  useEffect(() => {
    if (!canManage || !dirty) return
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    pendingSaveRef.current = null
    const immediate =
      profileDraft !== savedRef.current.profile ||
      browserProfileDraft !== savedRef.current.browserProfile
    const save = () => {
      void saveExecutor()
    }
    if (immediate) {
      save()
    } else {
      pendingSaveRef.current = save
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null
        pendingSaveRef.current = null
        save()
      }, PROJECT_EXECUTOR_AUTOSAVE_DEBOUNCE_MS)
    }
  }, [allowedDraft, browserAllowedDraft, browserProfileDraft, canManage, dirty, profileDraft, saveExecutor])

  // Best-effort дофлаш отложенного сохранения при размонтировании.
  useEffect(() => {
    return () => {
      const flush = pendingSaveRef.current
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      pendingSaveRef.current = null
      flush?.()
    }
  }, [])

  /** «Сбросить»: значения формы возвращаются к сохранённым (данные не чистятся). */
  const handleReset = () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    pendingSaveRef.current = null
    const current = savedRef.current
    setProfileDraft(current.profile)
    setAllowedDraft([...current.allowed])
    setBrowserProfileDraft(current.browserProfile)
    setBrowserAllowedDraft([...current.browserAllowed])
  }

  const toggleAllowed = (name: string) => {
    setAllowedDraft((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    )
  }

  const toggleBrowserAllowed = (name: string) => {
    setBrowserAllowedDraft((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    )
  }

  const defaultProfileLabel = profiles
    ? t('projectTab.executor.profileDefault', { profile: profiles.defaultProfile })
    : t('projectTab.executor.profileDefaultUnknown')
  const defaultBrowserProfileLabel = profiles?.browserDefaultProfile
    ? t('projectTab.executor.browserProfileDefault', { profile: profiles.browserDefaultProfile })
    : t('projectTab.executor.profileDefaultUnknown')

  // `inline` (standalone/hybrid): исполнение в процессе, профилей нет — селекторы
  // и сохранение неприменимы, показываем пояснение вместо контролов.
  if (profiles?.provider === 'inline') {
    return (
      <div className="flex min-w-0 flex-col gap-2" data-testid="project-executor">
        <div className="text-xs text-muted-foreground" data-testid="project-executor-not-applicable">
          {t('projectTab.executor.notApplicable')}
        </div>
      </div>
    )
  }

  const busy = isPending('project-executor')

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="project-executor">
      {/* Подсекция «Исполнитель». */}
      <div className="flex min-w-0 flex-col gap-2" data-testid="project-executor-exec">
        <span className="text-xs font-medium text-foreground">{t('projectTab.executor.execSection')}</span>
        <PanelField label={t('projectTab.executor.profile')}>
          <PanelSelect
            value={profileDraft}
            onChange={(e) => setProfileDraft(e.target.value)}
            disabled={!canManage || busy || allowedDraft.length === 0}
            aria-label={t('projectTab.executor.profile')}
            data-testid="project-executor-profile"
          >
            <option value="">{defaultProfileLabel}</option>
            {profileNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </PanelSelect>
        </PanelField>

        <div className="flex flex-col gap-1" data-testid="project-executor-allowed">
          <span className="text-xs text-muted-foreground">{t('projectTab.executor.allowed')}</span>
          {profileNames.length === 0 ? (
            <span className="text-[0.625rem] text-muted-foreground/60">
              {t('projectTab.executor.allowedEmpty')}
            </span>
          ) : (
            <div className="flex flex-wrap gap-x-3 gap-y-1.5" role="group" aria-label={t('projectTab.executor.allowed')}>
              {profileNames.map((name) => (
                <label key={name} className="flex items-center gap-1.5 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={allowedDraft.includes(name)}
                    onChange={() => toggleAllowed(name)}
                    disabled={!canManage || busy}
                    data-testid={`project-executor-allowed-${name}`}
                  />
                  <span className="font-mono">{name}</span>
                </label>
              ))}
            </div>
          )}
          <span className="text-[0.625rem] text-muted-foreground/60">
            {t('projectTab.executor.allowedHint')}
          </span>
        </div>
      </div>

      {/* Подсекция «Браузер» — те же строки, отдельный каталог. */}
      <div
        className="flex min-w-0 flex-col gap-2 border-t border-border/60 pt-3"
        data-testid="project-browser-profile"
      >
        <span className="text-xs font-medium text-foreground">{t('projectTab.executor.browserSection')}</span>
        <PanelField label={t('projectTab.executor.browserProfile')}>
          <PanelSelect
            value={browserProfileDraft}
            onChange={(e) => setBrowserProfileDraft(e.target.value)}
            disabled={!canManage || busy || browserAllowedDraft.length === 0}
            aria-label={t('projectTab.executor.browserProfile')}
            data-testid="project-browser-profile-select"
          >
            <option value="">{defaultBrowserProfileLabel}</option>
            {browserNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </PanelSelect>
        </PanelField>

        <div className="flex flex-col gap-1" data-testid="project-browser-allowed">
          <span className="text-xs text-muted-foreground">{t('projectTab.executor.allowedBrowserProfiles')}</span>
          {browserNames.length === 0 ? (
            <span className="text-[0.625rem] text-muted-foreground/60">
              {t('projectTab.executor.allowedEmpty')}
            </span>
          ) : (
            <div
              className="flex flex-wrap gap-x-3 gap-y-1.5"
              role="group"
              aria-label={t('projectTab.executor.allowedBrowserProfiles')}
            >
              {browserNames.map((name) => (
                <label key={name} className="flex items-center gap-1.5 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={browserAllowedDraft.includes(name)}
                    onChange={() => toggleBrowserAllowed(name)}
                    disabled={!canManage || busy}
                    data-testid={`project-browser-allowed-${name}`}
                  />
                  <span className="font-mono">{name}</span>
                </label>
              ))}
            </div>
          )}
          <span className="text-[0.625rem] text-muted-foreground/60">
            {t('projectTab.executor.allowedBrowserProfilesHint')}
          </span>
        </div>
      </div>

      {profilesFailed && (
        <div className="text-[0.625rem] text-status-warning" data-testid="project-executor-profiles-error">
          {t('projectTab.executor.profilesLoadError')}
        </div>
      )}

      {canManage ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleReset}
            disabled={busy || !dirty}
            data-testid="project-executor-reset"
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-50"
          >
            {t('projectTab.executor.reset')}
          </button>
        </div>
      ) : (
        <div className="text-[0.625rem] text-muted-foreground/70" data-testid="project-executor-readonly">
          {t('projectTab.executor.readOnly')}
        </div>
      )}
    </div>
  )
}
