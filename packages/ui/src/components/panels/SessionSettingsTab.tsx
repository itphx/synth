import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import type { McpServerEffective } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useChatStore } from '@/stores/chatStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useCatalogModels } from '@/hooks/useCatalogModels'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { useEnsureModelsLoaded } from '@/hooks/useEnsureModelsLoaded'
import { formatDateTime } from '@/lib/formatDate'
import { isArchived } from '@/lib/archive'
import { synthApi, type EffectiveSkillEntry } from '@/lib/api/synthApi'
import { Icon } from '@/components/icon/Icon'
import { DEFAULT_SESSION_ICON_COLOR, resolveIconName, resolveIconColor } from '@/lib/entityIcon'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { FieldTooltip, InfoField as Field } from '@/components/ui/settings'
import { PanelBlock, PanelSection } from '@/components/panels/PanelSection'
import { PanelTab, usePanelTabLoading } from '@/components/panels/PanelTab'
import { useWorktreesStore } from '@/stores/worktreesStore'
import { mcpRevisionForSessionScope, useMcpStore } from '@/stores/mcpStore'
import { skillsRevisionForSessionScope, useSkillsStore } from '@/stores/skillsStore'
import {
  AUTOSAVE_DEBOUNCE_MS,
  IMMEDIATE_FORM_KEYS,
  buildSettingsBody,
  changedFormKeys,
  formValuesFromSettings,
  sameFormValues,
  type SessionFormValues,
} from '@/components/panels/session/settingsForm'
// Секции вкладки «Сессия» (вынесены без изменения поведения)
import { SessionSettingsBlock } from '@/components/panels/session/SessionSettingsBlock'
import { SessionAllowSection } from '@/components/panels/session/SessionAllowSection'
import { SessionMcpSection } from '@/components/panels/session/SessionMcpSection'
import { SessionSkillsSection } from '@/components/panels/session/SessionSkillsSection'
import { SessionTodosSection } from '@/components/panels/session/SessionTodosSection'
import { WorktreeSelector } from '@/components/panels/session/WorktreeSelector'


export function SessionSettingsTab() {
  const { t, locale } = useI18n()
  const sessions = useSessionsStore(s => s.sessions)
  const selectedProviderName = useProvidersStore(s => s.selectedProviderName)
  const selectedModelName = useProvidersStore(s => s.selectedModelName)
  const setSelectedProvider = useProvidersStore(s => s.setSelectedProvider)
  const setSelectedModel = useProvidersStore(s => s.setSelectedModel)
  const loadProviders = useProvidersStore(s => s.loadProviders)

  const providers = useProvidersStore((s) => s.providers)
  const models = useCatalogModels()

  const [debugEnabled, setDebugEnabled] = useState(false)
  // Отложенное (debounce) сохранение и его таймер — для best-effort дофлаша.
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<(() => void) | null>(null)

  const [mcpEffective, setMcpEffective] = useState<McpServerEffective[]>([])
  const [mcpLoading, setMcpLoading] = useState(false)

  // ADR-126 §11: per-session скиллы (вкл/выкл), аналог MCP-скоупа
  const [sessionSkills, setSessionSkills] = useState<EffectiveSkillEntry[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)

  // Загрузка MCP- и skill-скоупов — общей полосой вкладки, без строк в потоке.
  usePanelTabLoading(mcpLoading && mcpEffective.length === 0)
  usePanelTabLoading(skillsLoading && sessionSkills.length === 0)

  // Роутинг (ADR-034)
  const [routingEnabled, setRoutingEnabled] = useState(false)
  const [routingStrategy, setRoutingStrategy] = useState<'auto' | 'content' | 'cost' | 'content+cost'>('auto')
  // Контентная
  const [routingContentCodingProvider, setRoutingContentCodingProvider] = useState('')
  const [routingContentCodingModel, setRoutingContentCodingModel] = useState('')
  const [routingContentChatProvider, setRoutingContentChatProvider] = useState('')
  const [routingContentChatModel, setRoutingContentChatModel] = useState('')
  const [routingContentResearchProvider, setRoutingContentResearchProvider] = useState('')
  const [routingContentResearchModel, setRoutingContentResearchModel] = useState('')
  // Эскалация
  const [routingEscalationEnabled, setRoutingEscalationEnabled] = useState(false)
  const [routingEscalationFallbackProvider, setRoutingEscalationFallbackProvider] = useState('')
  const [routingEscalationFallbackModel, setRoutingEscalationFallbackModel] = useState('')
  const [routingEscalationMinLength, setRoutingEscalationMinLength] = useState(10)
  // Стоимость
  const [routingCostEnabled, setRoutingCostEnabled] = useState(false)
  const [routingCostCheapProvider, setRoutingCostCheapProvider] = useState('')
  const [routingCostCheapModel, setRoutingCostCheapModel] = useState('')
  const [routingCostMaxTokens, setRoutingCostMaxTokens] = useState(500)
  // Саб-агенты
  const [routingSubagentEnabled, setRoutingSubagentEnabled] = useState(false)
  const [routingSubagentModel, setRoutingSubagentModel] = useState('')
  const [routingSubagentProvider, setRoutingSubagentProvider] = useState('')

  // Быстрые ответы
  const [microFirst, setMicroFirst] = useState(false)
  const [microConfidenceThreshold, setMicroConfidenceThreshold] = useState(0.8)
  // Embedding
  const [embeddingEnabled, setEmbeddingEnabled] = useState(false)
  const [embedProvider, setEmbedProvider] = useState('')
  const [embedModel, setEmbedModel] = useState('')
  // ADR-084: decision-уровень в микро-каскаде (opt-out; true по умолчанию — по глобальной настройке)
  const [decisionFirst, setDecisionFirst] = useState(true)
  // Таймаут подтверждения (сек)
  const [askTimeoutSec, setAskTimeoutSec] = useState<string>('')
  // Вкл/Выкл таймаута подтверждения (0 = выключен → запросы ждут ответа бесконечно)
  const [askTimeoutEnabled, setAskTimeoutEnabled] = useState(true)
  // Лимит ответа (`maxTokens`; строка инпута, '' = 0 = авто)
  const [maxTokens, setMaxTokens] = useState<string>('0')
  // Глобальный дефолт таймаута подтверждения из «Безопасность»
  const [defaultAskTimeoutMs, setDefaultAskTimeoutMs] = useState(30_000)

  // Каталог моделей постраничный: выбранные модели могут быть не на
  // загруженной странице — догружаем их по ссылке, чтобы селекты были не
  // пустыми, а метаданные (окно контекста) — известны.
  useEnsureModelsLoaded([
    routingContentCodingProvider && routingContentCodingModel
      ? `${routingContentCodingProvider}/${routingContentCodingModel}` : null,
    routingContentChatProvider && routingContentChatModel
      ? `${routingContentChatProvider}/${routingContentChatModel}` : null,
    routingContentResearchProvider && routingContentResearchModel
      ? `${routingContentResearchProvider}/${routingContentResearchModel}` : null,
    routingEscalationFallbackProvider && routingEscalationFallbackModel
      ? `${routingEscalationFallbackProvider}/${routingEscalationFallbackModel}` : null,
    routingCostCheapProvider && routingCostCheapModel
      ? `${routingCostCheapProvider}/${routingCostCheapModel}` : null,
    routingSubagentProvider && routingSubagentModel
      ? `${routingSubagentProvider}/${routingSubagentModel}` : null,
    embedProvider && embedModel ? `${embedProvider}/${embedModel}` : null,
    selectedProviderName && selectedModelName ? `${selectedProviderName}/${selectedModelName}` : null,
  ])

  const activeTabId = useUIStore((s) => s.activeCenterTabId)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeTab = centerTabs.find((t) => t.id === activeTabId)
  const sessionId = activeTab?.data?.sessionId

  const session = sessions.find((s) => s.id === sessionId)
  // PROP-154: архивная сессия — read-only (сервер отказывает 409 SESSION_ARCHIVED).
  // Признак — общий шов `lib/archive` (единая проверка для всех панелей).
  const archived = isArchived(session)
  const sessionWorktreesCount = useWorktreesStore((state) =>
    session?.project_id ? state.byProject[session.project_id]?.length : undefined,
  )
  const projects = useProjectsStore(s => s.projects)
  const projectName = projects.find(p => p.id === session?.project_id)?.name
  const project = projects.find((p) => p.id === session?.project_id) ?? null

  const { run, isPending } = usePanelSettingSave({ sessionId })
  /** Тост на 409 `SESSION_ARCHIVED`: сессию заархивировали, пока вкладка открыта. */
  const sessionSaveErrorKey = useCallback(
    (error: unknown): string | undefined =>
      (error as { code?: string } | null)?.code === 'SESSION_ARCHIVED'
        ? 'sessionSettings.archived.saveError'
        : undefined,
    [],
  )
  /** Pending конкретного поля формы (проп `Toggle.pending`). */
  const isFieldPending = useCallback(
    (field: string) => isPending(`autosave:${field}`),
    [isPending],
  )

  // Догружаем проект в стор, если его там нет (имя нужно для отображения).
  useEffect(() => {
    const projectId = session?.project_id
    if (projectId && !useProjectsStore.getState().projects.some(p => p.id === projectId)) {
      useProjectsStore.getState().getProject(projectId).catch(() => {})
    }
  }, [session?.project_id])

  useEffect(() => {
    loadProviders()
  }, [loadProviders])

  const loadMcpEffective = useCallback(async (id: string) => {
    setMcpLoading(true)
    try {
      const r = await synthApi.getSessionMcpEffective(id)
      setMcpEffective(r.servers)
      // Синхронизируем локальную сессию, чтобы общий Save не затёр свежие overrides.
      const current = useSessionsStore.getState().sessions.find((s) => s.id === id)
      if (current) {
        useSessionsStore.getState().upsertSession({
          ...current,
          settings: {
            ...(current.settings as Record<string, unknown>),
            mcpServers: r.mcpServers,
            mcpDisabledServers: r.mcpDisabledServers,
          },
        } as typeof current)
      }
    } catch {
      setMcpEffective([])
    } finally {
      setMcpLoading(false)
    }
  }, [])

  const loadSkillsEffective = useCallback(async (id: string) => {
    setSkillsLoading(true)
    try {
      const r = await synthApi.getSessionSkills(id)
      setSessionSkills(r.skills)
      // Синхронизируем локальную сессию, чтобы общий Save не затёр свежие overrides.
      const current = useSessionsStore.getState().sessions.find((s) => s.id === id)
      if (current) {
        useSessionsStore.getState().upsertSession({
          ...current,
          settings: {
            ...(current.settings as Record<string, unknown>),
            skills: r.enabled,
            skillsDisabled: r.disabled,
          },
        } as typeof current)
      }
    } catch {
      setSessionSkills([])
    } finally {
      setSkillsLoading(false)
    }
  }, [])

  /**
   * Сигналы «MCP/скиллы этой сессии изменились на сервере» — от них
   * перечитываются эффективные списки (эффект ниже):
   *
   * - `session.updatedAt` — событие `session.updated` патчит сессию в сторе
   *   (`transportStore`), а сервер двигает `updatedAt` и при смене скоупа
   *   сессии (`PUT /sessions/:id/skills`, `PUT /mcp/session/:id`);
   * - scoped-счётчики сторов — инстансные `mcp.updated`/`skills.updated` со
   *   `scope: 'session'` и **своим** `sessionId`. Чужая сессия счётчик не
   *   двигает — её события эту вкладку не перечитывают.
   */
  const sessionUpdatedAt = session?.updated_at ?? ''
  const sessionMcpRevision = useMcpStore((s) =>
    mcpRevisionForSessionScope(s, sessionId, session?.project_id),
  )
  const sessionSkillsRevision = useSkillsStore((s) =>
    skillsRevisionForSessionScope(s, sessionId, session?.project_id),
  )

  useEffect(() => {
    if (sessionId) {
      void loadMcpEffective(sessionId)
      void loadSkillsEffective(sessionId)
    } else {
      setMcpEffective([])
      setSessionSkills([])
    }
  }, [
    sessionId,
    loadMcpEffective,
    loadSkillsEffective,
    // Живое обновление скоупа (см. комментарий к полям выше): событие своего
    // проекта/сессии — перечитываем эффективные списки без перезагрузки страницы.
    sessionUpdatedAt,
    sessionMcpRevision,
    sessionSkillsRevision,
  ])

  useEffect(() => {
    synthApi.getSecuritySettings()
      .then((s) => setDefaultAskTimeoutMs(s.askTimeoutMs ?? 30_000))
      .catch(() => {})
  }, [])

  // «Эпоха» гидратации формы: для какой сессии и какого глобального дефолта таймаута
  // форма заполнена. Ref защищает гидратацию от лишних прогонов (ставится синхронно),
  // а одноимённый state — гейт автосохранения: он фиксируется только вместе с
  // закоммиченными значениями формы. В StrictMode эффекты монтируются дважды, и без
  // разделения ref/state автосохранение во втором прогоне увидело бы устаревшую
  // (дефолтную) форму и записало её в сессию (регрессия: ложные `panel.saved`).
  const hydratedRef = useRef<{ id: string | undefined; defaultMs: number } | null>(null)
  const [hydrated, setHydrated] = useState<{ id: string | undefined; defaultMs: number } | null>(null)

  // Эталон автосохранения (`baseline`): последний синхронизированный снимок
  // серверных значений формы (гидратация, успешное сохранение, принятое внешнее
  // изменение). «Локальная правка» = отличие формы от эталона, а не от текущего
  // `session.settings`: иначе вкладка с устаревшей формой считала чужие изменения
  // своей правкой, отправляла полный снимок старых значений и два клиента
  // затирали друг друга бесконечно.
  const [baseline, setBaseline] = useState<SessionFormValues | null>(null)

  // Слепок текущих значений формы; эталон «нет изменений» — `baseline` выше.
  const form = useMemo<SessionFormValues>(() => ({
    debugEnabled,
    routingEnabled,
    routingStrategy,
    routingContentCodingProvider,
    routingContentCodingModel,
    routingContentChatProvider,
    routingContentChatModel,
    routingContentResearchProvider,
    routingContentResearchModel,
    routingEscalationEnabled,
    routingEscalationFallbackProvider,
    routingEscalationFallbackModel,
    routingEscalationMinLength,
    routingCostEnabled,
    routingCostCheapProvider,
    routingCostCheapModel,
    routingCostMaxTokens,
    routingSubagentEnabled,
    routingSubagentModel,
    routingSubagentProvider,
    microFirst,
    microConfidenceThreshold,
    embeddingEnabled,
    embedProvider,
    embedModel,
    decisionFirst,
    askTimeoutEnabled,
    askTimeoutSec,
    maxTokens,
  }), [
    debugEnabled, routingEnabled, routingStrategy,
    routingContentCodingProvider, routingContentCodingModel,
    routingContentChatProvider, routingContentChatModel,
    routingContentResearchProvider, routingContentResearchModel,
    routingEscalationEnabled, routingEscalationFallbackProvider, routingEscalationFallbackModel,
    routingEscalationMinLength, routingCostEnabled, routingCostCheapProvider, routingCostCheapModel,
    routingCostMaxTokens, routingSubagentEnabled, routingSubagentModel, routingSubagentProvider,
    microFirst, microConfidenceThreshold, embeddingEnabled, embedProvider, embedModel, decisionFirst,
    askTimeoutEnabled, askTimeoutSec, maxTokens,
  ])

  // Актуальный слепок формы для async-колбэков автосохранения (`onSuccess`).
  const formRef = useRef(form)
  formRef.current = form

  const sessionValues = useMemo(
    () => formValuesFromSettings(session?.settings, defaultAskTimeoutMs),
    [session?.settings, defaultAskTimeoutMs],
  )

  // «Локальные правки» — отличия формы от эталона (`baseline`). Внешнее изменение
  // `session.settings` само по себе правкой не считается.
  const dirtyKeys = useMemo(() => {
    if (!session || !baseline) return []
    return changedFormKeys(form, baseline)
  }, [form, baseline, session])

  // Провайдер/модель берём из стора (как раньше в `handleSave`) — через ref, чтобы
  // не пересоздавать сохранение на каждое изменение выбора модели.
  const providerRef = useRef(selectedProviderName)
  const modelRef = useRef(selectedModelName)
  const defaultTimeoutRef = useRef(defaultAskTimeoutMs)
  providerRef.current = selectedProviderName
  modelRef.current = selectedModelName
  defaultTimeoutRef.current = defaultAskTimeoutMs

  /** Применить значения формы (гидратация при смене сессии и откат при ошибке автосохранения). */
  const applyFormValues = useCallback((values: SessionFormValues) => {
    setDebugEnabled(values.debugEnabled)
    setRoutingEnabled(values.routingEnabled)
    setRoutingStrategy(values.routingStrategy)
    setRoutingContentCodingProvider(values.routingContentCodingProvider)
    setRoutingContentCodingModel(values.routingContentCodingModel)
    setRoutingContentChatProvider(values.routingContentChatProvider)
    setRoutingContentChatModel(values.routingContentChatModel)
    setRoutingContentResearchProvider(values.routingContentResearchProvider)
    setRoutingContentResearchModel(values.routingContentResearchModel)
    setRoutingEscalationEnabled(values.routingEscalationEnabled)
    setRoutingEscalationFallbackProvider(values.routingEscalationFallbackProvider)
    setRoutingEscalationFallbackModel(values.routingEscalationFallbackModel)
    setRoutingEscalationMinLength(values.routingEscalationMinLength)
    setRoutingCostEnabled(values.routingCostEnabled)
    setRoutingCostCheapProvider(values.routingCostCheapProvider)
    setRoutingCostCheapModel(values.routingCostCheapModel)
    setRoutingCostMaxTokens(values.routingCostMaxTokens)
    setRoutingSubagentEnabled(values.routingSubagentEnabled)
    setRoutingSubagentModel(values.routingSubagentModel)
    setRoutingSubagentProvider(values.routingSubagentProvider)
    setMicroFirst(values.microFirst)
    setMicroConfidenceThreshold(values.microConfidenceThreshold)
    setEmbeddingEnabled(values.embeddingEnabled)
    setEmbedProvider(values.embedProvider)
    setEmbedModel(values.embedModel)
    setDecisionFirst(values.decisionFirst)
    setAskTimeoutEnabled(values.askTimeoutEnabled)
    setAskTimeoutSec(values.askTimeoutSec)
    setMaxTokens(values.maxTokens)
  }, [])

  const runSave = useCallback(async (
    field: string,
    values: SessionFormValues,
    target: { id: string; settings: Record<string, unknown> },
  ) => {
    // Архивная сессия — read-only: автосохранение не запускается.
    if (archived) return
    await run({
      key: `autosave:${field}`,
      errorKey: sessionSaveErrorKey,
      run: async () => {
        const body = buildSettingsBody(values, target, providerRef.current, modelRef.current, defaultTimeoutRef.current)
        return synthApi.updateSession(target.id, { settings: body })
      },
      onSuccess: (updated) => {
        useSessionsStore.getState().upsertSession(updated)
        // ADR-119: смена модели/провайдера сбрасывает серверный кэш занятости
        // контекста, и ответ несёт `context_usage` по новой модели — индикатор
        // пересчитывается сразу, а не после следующего хода.
        if (updated.context_usage) {
          useChatStore.getState().setContextUsage(updated.id, updated.context_usage)
        }
        // Эталон — значения из ответа сервера (он мог нормализовать поля). Если
        // пользователь не успел изменить форму ещё раз — принимаем их и в форму:
        // серверная нормализация не должна оставаться «локальной правкой» и
        // крутить цикл автосохранения.
        const serverValues = updated.settings
          ? formValuesFromSettings(updated.settings, defaultTimeoutRef.current)
          : values
        setBaseline(serverValues)
        if (sameFormValues(formRef.current, values)) applyFormValues(serverValues)
      },
      onError: () => {
        // Ошибка сохранения: форма и эталон возвращаются к последнему серверному
        // состоянию — никаких «залипших» оптимистичных значений.
        const serverValues = formValuesFromSettings(target.settings, defaultTimeoutRef.current)
        applyFormValues(serverValues)
        setBaseline(serverValues)
      },
    })
  }, [run, applyFormValues, sessionSaveErrorKey, archived])
  const runSaveRef = useRef(runSave)
  runSaveRef.current = runSave

  // Внешнее изменение настроек (другой клиент, API, WS-событие) при отсутствии
  // локальных правок: форма равна эталону — принимаем серверные значения, ничего
  // не отправляя. Эффект объявлен раньше автосохранения; в рендере с внешним
  // изменением `dirtyKeys` пуст (form == baseline), поэтому PATCH в этом такте
  // не уходит. При наличии локальных правок они побеждают (last-writer-wins):
  // baseline обновится значениями ответа после сохранения.
  useEffect(() => {
    if (!session || !session.settings) return
    if (hydrated?.id !== session.id || hydrated.defaultMs !== defaultAskTimeoutMs) return
    if (!baseline) return
    if (changedFormKeys(formRef.current, baseline).length > 0) return
    if (changedFormKeys(sessionValues, baseline).length === 0) return
    applyFormValues(sessionValues)
    setBaseline(sessionValues)
  }, [session, sessionValues, baseline, hydrated, defaultAskTimeoutMs, applyFormValues])

  // Автосохранение: тумблеры/селекты — сразу, инпуты/слайдеры — с debounce ~500 мс.
  // До гидратации формы под текущую сессию/дефолт (hydrated) и при отсутствии
  // локальных отличий от эталона (dirtyKeys пуст) запрос не шлём.
  useEffect(() => {
    // Архивная сессия — read-only: автосохранение не запускаем (ни сразу, ни по debounce).
    if (archived) return
    if (
      !sessionId
      || !session
      || !baseline
      || hydrated?.id !== session.id
      || hydrated.defaultMs !== defaultAskTimeoutMs
    ) {
      return
    }
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    pendingSaveRef.current = null
    if (dirtyKeys.length === 0) return

    const field = dirtyKeys[0]!
    const target = session
    const values = form
    const save = () => {
      void runSaveRef.current(field, values, target)
    }
    if (dirtyKeys.some((key) => IMMEDIATE_FORM_KEYS.has(key))) {
      save()
    } else {
      pendingSaveRef.current = save
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null
        pendingSaveRef.current = null
        save()
      }, AUTOSAVE_DEBOUNCE_MS)
    }
  }, [dirtyKeys, form, session, sessionId, defaultAskTimeoutMs, hydrated, baseline, archived])

  // Best-effort дофлаш отложенного (debounce) сохранения при размонтировании/смене
  // сессии, чтобы не потерять последний ввод.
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
  }, [sessionId])

  // Гидратация формы: только при смене сессии или глобального дефолта таймаута — иначе
  // любое обновление объекта сессии (WS-события, наше же сохранение) затирало бы
  // несохранённые правки.

  useEffect(() => {
    if (!session || !session.settings) return
    if (
      hydratedRef.current?.id === session.id
      && hydratedRef.current?.defaultMs === defaultAskTimeoutMs
    ) {
      return
    }
    hydratedRef.current = { id: session.id, defaultMs: defaultAskTimeoutMs }

    // Провайдер/модель живут в общем сторе — не сбрасываем, если в сессии не заданы.
    const sp = session.settings.provider as string | undefined
    const sm = session.settings.model as string | undefined
    if (sp) setSelectedProvider(sp)
    if (sm) setSelectedModel(sm)

    // Остальные поля заполняем безусловно (отсутствующие → дефолт), чтобы форма точно
    // отражала session.settings.
    const values = formValuesFromSettings(session.settings, defaultAskTimeoutMs)
    applyFormValues(values)
    // Эталон автосохранения — то, к чему форма только что пригидратирована.
    setBaseline(values)
    // Публикуем гидратацию как state — гейт автосохранения зафиксируется вместе с
    // закоммиченными значениями формы (см. комментарий у `hydrated`).
    setHydrated({ id: session.id, defaultMs: defaultAskTimeoutMs })
  }, [session, defaultAskTimeoutMs, setSelectedProvider, setSelectedModel, applyFormValues])

  /** ADR-071 §2.4: точечный toggle MCP-сервера в сессии (в т.ч. opt-out системного). */
  const handleToggleMcp = async (server: McpServerEffective) => {
    if (!sessionId || archived) return
    const key = `mcp:${server.name}`
    if (isPending(key)) return
    await run({
      key,
      errorKey: sessionSaveErrorKey,
      run: () => synthApi.updateSessionMcp(sessionId, { name: server.name, enabled: !server.enabled }),
      onSuccess: (r) => {
        setMcpEffective(r.servers)
        const current = useSessionsStore.getState().sessions.find((s) => s.id === sessionId)
        if (current) {
          useSessionsStore.getState().upsertSession({
            ...current,
            settings: {
              ...(current.settings as Record<string, unknown>),
              mcpServers: r.mcpServers,
              mcpDisabledServers: r.mcpDisabledServers,
            },
          } as typeof current)
        }
      },
    })
  }

  /** ADR-126 §11: точечный toggle скилла в сессии (`{ name, enabled }`). */
  const handleToggleSkill = async (skill: EffectiveSkillEntry) => {
    if (!sessionId || archived) return
    const key = `skill:${skill.name}`
    if (isPending(key)) return
    await run({
      key,
      errorKey: sessionSaveErrorKey,
      run: () => synthApi.updateSessionSkills(sessionId, { name: skill.name, enabled: !skill.enabled }),
      onSuccess: (r) => {
        setSessionSkills(r.skills)
        const current = useSessionsStore.getState().sessions.find((s) => s.id === sessionId)
        if (current) {
          useSessionsStore.getState().upsertSession({
            ...current,
            settings: {
              ...(current.settings as Record<string, unknown>),
              skills: r.enabled,
              skillsDisabled: r.disabled,
            },
          } as typeof current)
        }
      },
    })
  }

  if (!session) {
    return (
      <PanelTab>
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          {t('rightPanel.params.noSessions')}
        </div>
      </PanelTab>
    )
  }

  return (
    <PanelTab>
        {archived && (
          <div
            role="status"
            data-testid="session-settings-archived"
            className="flex items-center gap-2 rounded-lg border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs text-status-warning"
          >
            <Icon name="information" className="size-4 shrink-0" />
            <span>{t('sessionSettings.archived.readOnly')}</span>
          </div>
        )}
        <PanelBlock title={t('rightPanel.params.session')} testId="session-info-section">
          <Field
            label={t('rightPanel.params.name')}
            valueNode={
              <button
                type="button"
                data-testid="session-edit-trigger"
                disabled={archived}
                onClick={() => {
                  if (archived) return
                  useEntityEditStore.getState().openEntityEdit({
                    kind: 'session',
                    id: session.id,
                    name: session.name || session.id,
                    icon: session.icon ?? null,
                    color: session.color ?? null,
                  })
                }}
                title={t('leftPanel.editSession')}
                className="inline-flex min-w-0 items-center justify-end gap-1.5 rounded-md px-1 py-0.5 align-middle transition-colors hover:bg-interactive-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon
                  name={resolveIconName(session.icon) ?? (session.session_origin === 'subagent' ? 'cpu' : 'chat-new')}
                  className="size-4 shrink-0"
                  style={{ color: resolveIconColor(session.color) ?? DEFAULT_SESSION_ICON_COLOR }}
                />
                <span className="min-w-0 break-words">{session.name || t('rightPanel.params.none')}</span>
              </button>
            }
          />
          <Field label="ID" value={session.id} mono />
          <Field label={t('rightPanel.params.project')} value={projectName || session.project_id || t('rightPanel.params.none')} />
          <Field label={t('rightPanel.params.creator')} value={session.user_id || session.owner_id || t('rightPanel.params.none')} />
          <Field label={t('rightPanel.params.created')} value={formatDateTime(session.created_at, locale)} />
        </PanelBlock>

        {/* PROP-054: ToDo сессии — общий визуальный язык с планом (TaskGroup/TaskRow). */}
        <SessionTodosSection session={session} project={project} />

        {/* ADR-114 §9: рабочий каталог сессии — каталог проекта или worktree. */}
        <PanelSection
          title={
            <span className="inline-flex items-center gap-1">
              {t('worktrees.session.title')}
              <FieldTooltip text={t('worktrees.session.hint')} />
            </span>
          }
          count={sessionWorktreesCount === undefined ? undefined : String(sessionWorktreesCount)}
          testId="session-worktrees-section"
        >
          <WorktreeSelector sessionId={session.id} projectId={session.project_id} readOnly={archived} />
        </PanelSection>

        {/* Сессионные одобрения (ADR-029) */}
        <SessionAllowSection session={session} sessionId={sessionId} run={run} isPending={isPending} readOnly={archived} />

        {(mcpEffective.length > 0 || mcpLoading) && (
          <SessionMcpSection
            servers={mcpEffective}
            loading={mcpLoading}
            isPending={isPending}
            onToggle={handleToggleMcp}
            readOnly={archived}
          />
        )}

        {(sessionSkills.length > 0 || skillsLoading) && (
          <SessionSkillsSection
            skills={sessionSkills}
            loading={skillsLoading}
            isPending={isPending}
            onToggle={handleToggleSkill}
            readOnly={archived}
          />
        )}

        {/* Единый блок настроек сессии: подразделы в согласованном порядке, пояснения — в тултипах. */}
        <SessionSettingsBlock
          sessionId={sessionId}
          session={session}
          project={project}
          readOnly={archived}
          isFieldPending={isFieldPending}
          defaultAskTimeoutMs={defaultAskTimeoutMs}
          providers={providers}
          models={models}
          askTimeoutEnabled={askTimeoutEnabled}
          setAskTimeoutEnabled={setAskTimeoutEnabled}
          askTimeoutSec={askTimeoutSec}
          setAskTimeoutSec={setAskTimeoutSec}
          maxTokens={maxTokens}
          setMaxTokens={setMaxTokens}
          microFirst={microFirst}
          setMicroFirst={setMicroFirst}
          microConfidenceThreshold={microConfidenceThreshold}
          setMicroConfidenceThreshold={setMicroConfidenceThreshold}
          embeddingEnabled={embeddingEnabled}
          setEmbeddingEnabled={setEmbeddingEnabled}
          embedProvider={embedProvider}
          setEmbedProvider={setEmbedProvider}
          embedModel={embedModel}
          setEmbedModel={setEmbedModel}
          decisionFirst={decisionFirst}
          setDecisionFirst={setDecisionFirst}
          routingEnabled={routingEnabled}
          setRoutingEnabled={setRoutingEnabled}
          routingStrategy={routingStrategy}
          setRoutingStrategy={setRoutingStrategy}
          routingContentCodingProvider={routingContentCodingProvider}
          setRoutingContentCodingProvider={setRoutingContentCodingProvider}
          routingContentCodingModel={routingContentCodingModel}
          setRoutingContentCodingModel={setRoutingContentCodingModel}
          routingContentChatProvider={routingContentChatProvider}
          setRoutingContentChatProvider={setRoutingContentChatProvider}
          routingContentChatModel={routingContentChatModel}
          setRoutingContentChatModel={setRoutingContentChatModel}
          routingContentResearchProvider={routingContentResearchProvider}
          setRoutingContentResearchProvider={setRoutingContentResearchProvider}
          routingContentResearchModel={routingContentResearchModel}
          setRoutingContentResearchModel={setRoutingContentResearchModel}
          routingEscalationEnabled={routingEscalationEnabled}
          setRoutingEscalationEnabled={setRoutingEscalationEnabled}
          routingEscalationFallbackProvider={routingEscalationFallbackProvider}
          setRoutingEscalationFallbackProvider={setRoutingEscalationFallbackProvider}
          routingEscalationFallbackModel={routingEscalationFallbackModel}
          setRoutingEscalationFallbackModel={setRoutingEscalationFallbackModel}
          routingEscalationMinLength={routingEscalationMinLength}
          setRoutingEscalationMinLength={setRoutingEscalationMinLength}
          routingCostEnabled={routingCostEnabled}
          setRoutingCostEnabled={setRoutingCostEnabled}
          routingCostCheapProvider={routingCostCheapProvider}
          setRoutingCostCheapProvider={setRoutingCostCheapProvider}
          routingCostCheapModel={routingCostCheapModel}
          setRoutingCostCheapModel={setRoutingCostCheapModel}
          routingCostMaxTokens={routingCostMaxTokens}
          setRoutingCostMaxTokens={setRoutingCostMaxTokens}
          routingSubagentEnabled={routingSubagentEnabled}
          setRoutingSubagentEnabled={setRoutingSubagentEnabled}
          routingSubagentModel={routingSubagentModel}
          setRoutingSubagentModel={setRoutingSubagentModel}
          routingSubagentProvider={routingSubagentProvider}
          setRoutingSubagentProvider={setRoutingSubagentProvider}
          debugEnabled={debugEnabled}
          setDebugEnabled={setDebugEnabled}
        />
    </PanelTab>
  )
}
