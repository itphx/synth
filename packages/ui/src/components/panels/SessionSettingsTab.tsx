import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react'
// Значение (`findPermissionRuleMeta`) — только через subpath: корень пакета
// реэкспортирует `config/` (`node:fs`/`node:os`) и ломает браузерный бандл
// (гейт — `lib/shared-root-imports.test.ts`).
import { findPermissionRuleMeta } from '@itphx/synth-shared/types'
import type { PermissionRuleMeta, TodoItem, TodoPriority, TodoStatus, McpServerEffective } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useChatStore } from '@/stores/chatStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useCatalogModels } from '@/hooks/useCatalogModels'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { useEnsureModelsLoaded } from '@/hooks/useEnsureModelsLoaded'
import { useNotification } from '@/hooks/useNotification'
import { confirm } from '@/lib/confirm'
import { getToolDisplayName } from '@/lib/toolIcons'
import { formatDateTime } from '@/lib/formatDate'
import { synthApi, type EffectiveSkillEntry, type ExecutionProfilesDto, type ToolsPolicy } from '@/lib/api/synthApi'
import type { ProjectData, SessionData } from '@/lib/api/synthApi'
import { Icon } from '@/components/icon/Icon'
import { Toggle } from '../ui/Toggle'
import { DEFAULT_SESSION_ICON_COLOR, resolveIconName, resolveIconColor } from '@/lib/entityIcon'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { ModelSelector } from '../chat/ModelSelector'
import { ProjectInstructions } from './ProjectInstructions'
import { PanelCard, type PanelCardBadge, type PanelCardField, type PanelCardTone } from '../ui/PanelCard'
import { InfoField as Field, FieldTooltip, ModelPairSelect, SliderField } from '../ui/settings'
import { PanelField, PanelInput, PanelSelect, PanelAddButton, PanelIconButton } from '../ui/PanelControls'
import { PanelBlock, PanelSection, PanelSectionEmpty } from './PanelSection'
import { PanelTab, usePanelTabLoading } from './PanelTab'
import { useWorktreesStore } from '@/stores/worktreesStore'
import { useInstructionsStore } from '@/stores/instructionsStore'
import { mcpRevisionForSession, useMcpStore } from '@/stores/mcpStore'
import { skillsRevisionForSession, useSkillsStore } from '@/stores/skillsStore'
import { useExecutionProfilesStore } from '@/stores/executionProfilesStore'
import { canEditSessionContent } from '@/lib/sessionAccess'
import { TodoSummary } from './work/TodoSummary'
import { WorkModal, type WorkTab } from './work/WorkModal'

/** Задержка автосохранения для инпутов/слайдеров (тумблеры/селекты сохраняются сразу). */
const AUTOSAVE_DEBOUNCE_MS = 500

/** Поля формы вкладки «Сессия», участвующие в автосохранении. */
interface SessionFormValues {
  debugEnabled: boolean
  toolsPolicy: ToolsPolicy | ''
  mcpPolicy: ToolsPolicy | ''
  routingEnabled: boolean
  routingStrategy: 'auto' | 'content' | 'cost' | 'content+cost'
  routingContentCodingProvider: string
  routingContentCodingModel: string
  routingContentChatProvider: string
  routingContentChatModel: string
  routingContentResearchProvider: string
  routingContentResearchModel: string
  routingEscalationEnabled: boolean
  routingEscalationFallbackProvider: string
  routingEscalationFallbackModel: string
  routingEscalationMinLength: number
  routingCostEnabled: boolean
  routingCostCheapProvider: string
  routingCostCheapModel: string
  routingCostMaxTokens: number
  routingSubagentEnabled: boolean
  routingSubagentModel: string
  routingSubagentProvider: string
  microFirst: boolean
  microConfidenceThreshold: number
  embeddingEnabled: boolean
  embedProvider: string
  embedModel: string
  decisionFirst: boolean
  askTimeoutEnabled: boolean
  askTimeoutSec: string
  /** Лимит ответа (`maxTokens`): строка — значение инпута, `''` трактуется как 0 (авто). */
  maxTokens: string
}

/** Поля, сохраняемые немедленно: тумблеры и селекты. Инпуты/слайдеры — с debounce. */
const IMMEDIATE_FORM_KEYS: ReadonlySet<keyof SessionFormValues> = new Set([
  'debugEnabled',
  'toolsPolicy',
  'mcpPolicy',
  'routingEnabled',
  'routingStrategy',
  'routingContentCodingProvider',
  'routingContentCodingModel',
  'routingContentChatProvider',
  'routingContentChatModel',
  'routingContentResearchProvider',
  'routingContentResearchModel',
  'routingEscalationEnabled',
  'routingEscalationFallbackProvider',
  'routingEscalationFallbackModel',
  'routingCostEnabled',
  'routingCostCheapProvider',
  'routingCostCheapModel',
  'routingSubagentEnabled',
  'routingSubagentModel',
  'routingSubagentProvider',
  'microFirst',
  'embeddingEnabled',
  'embedProvider',
  'embedModel',
  'decisionFirst',
  'askTimeoutEnabled',
])

/**
 * Нормализация полей таймаута для сравнения «есть ли изменения»: 0 или пустые секунды
 * означают «таймаут выключен» (askTimeoutMs=0 — без таймаута), поэтому неактивный
 * тумблер с нулевым вводом приравнивается к выключенному. Тело запроса при этом
 * строится по «сырым» значениям формы (семантика `askTimeoutMs` не меняется).
 */
function normalizeAskTimeout(values: SessionFormValues): SessionFormValues {
  const active = values.askTimeoutEnabled && (Number(values.askTimeoutSec) || 0) > 0
  return {
    ...values,
    askTimeoutEnabled: active,
    askTimeoutSec: active ? String(Number(values.askTimeoutSec)) : '',
  }
}

/** Предел лимита ответа — тот же, что у схемы настроек сессии (`SessionSettings.maxTokens`). */
const MAX_TOKENS_LIMIT = 200_000

/**
 * Разбор инпута «Лимит ответа»: пустая строка — 0 (авто), невалидное значение
 * (не число, не целое, отрицательное, больше `MAX_TOKENS_LIMIT`) — `null`.
 * `null` означает «не сохранять»: ни NaN, ни значение вне диапазона в тело не уходят.
 */
function parseMaxTokens(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return 0
  const value = Number(trimmed)
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > MAX_TOKENS_LIMIT) {
    return null
  }
  return value
}

/**
 * Нормализация «Лимита ответа» для сравнения «есть ли изменения»: пустая строка
 * приравнивается к 0 (авто), невалидный ввод — к серверному значению (он не
 * сохраняется, поэтому и изменением не считается — иначе автосейв зацикливался бы).
 */
function normalizeMaxTokens(values: SessionFormValues, serverValues: SessionFormValues): SessionFormValues {
  const parsed = parseMaxTokens(values.maxTokens)
  const serverValue = parseMaxTokens(serverValues.maxTokens) ?? 0
  return { ...values, maxTokens: String(parsed ?? serverValue) }
}

/**
 * Нормализованный слепок формы из настроек сессии: отсутствующие ключи заменяются
 * дефолтами формы, `askTimeoutMs` — эффективным значением (per-session override или
 * глобальный дефолт). Используется и для гидратации, и как эталон «нет изменений»
 * при автосохранении (сравнение `form` ↔ `sessionValues`).
 */
function formValuesFromSettings(
  settings: Record<string, unknown> | undefined,
  defaultAskTimeoutMs: number,
): SessionFormValues {
  const s = settings ?? {}
  const permCfg = s.permission as { askTimeoutMs?: number } | undefined
  const effMs = permCfg?.askTimeoutMs !== undefined ? permCfg.askTimeoutMs : defaultAskTimeoutMs
  const rc = s.routingContent as Record<string, { provider?: string; model?: string }> | undefined
  const resc = s.routingEscalation as Record<string, unknown> | undefined
  const rcost = s.routingCost as Record<string, unknown> | undefined
  const sar = s.subagentRouting as Record<string, unknown> | undefined
  return {
    debugEnabled: (s.debugEnabled as boolean | undefined) ?? false,
    toolsPolicy: (s.toolsPolicy as ToolsPolicy | undefined) ?? '',
    mcpPolicy: (s.mcpPolicy as ToolsPolicy | undefined) ?? '',
    routingEnabled: (s.routingEnabled as boolean | undefined) ?? false,
    routingStrategy: (s.routingStrategy as SessionFormValues['routingStrategy'] | undefined) ?? 'auto',
    routingContentCodingProvider: rc?.coding?.provider ?? '',
    routingContentCodingModel: rc?.coding?.model ?? '',
    routingContentChatProvider: rc?.chat?.provider ?? '',
    routingContentChatModel: rc?.chat?.model ?? '',
    routingContentResearchProvider: rc?.research?.provider ?? '',
    routingContentResearchModel: rc?.research?.model ?? '',
    routingEscalationEnabled: (resc?.enabled as boolean | undefined) ?? false,
    routingEscalationFallbackProvider: (resc?.fallbackProvider as string | undefined) ?? '',
    routingEscalationFallbackModel: (resc?.fallbackModel as string | undefined) ?? '',
    routingEscalationMinLength: (resc?.minLength as number | undefined) ?? 10,
    routingCostEnabled: (rcost?.enabled as boolean | undefined) ?? false,
    routingCostCheapProvider: (rcost?.cheapProvider as string | undefined) ?? '',
    routingCostCheapModel: (rcost?.cheapModel as string | undefined) ?? '',
    routingCostMaxTokens: (rcost?.maxCheapTokens as number | undefined) ?? 500,
    routingSubagentEnabled: (sar?.enabled as boolean | undefined) ?? false,
    routingSubagentModel: (sar?.model as string | undefined) ?? '',
    routingSubagentProvider: (sar?.provider as string | undefined) ?? '',
    microFirst: (s.microFirst as boolean | undefined) ?? false,
    microConfidenceThreshold: (s.microConfidenceThreshold as number | undefined) ?? 0.8,
    embeddingEnabled: (s.embeddingEnabled as boolean | undefined) ?? false,
    embedProvider: (s.embedProvider as string | undefined) ?? '',
    embedModel: (s.embedModel as string | undefined) ?? '',
    // ADR-084: opt-out — `false` принудительно отключает decision-уровень сессии;
    // отсутствие значения наследует глобальный `decision.enabled`.
    decisionFirst: (s.decisionFirst as boolean | undefined) ?? true,
    askTimeoutEnabled: permCfg?.askTimeoutMs !== 0,
    askTimeoutSec: String(Math.round(effMs / 1000)),
    // 0 = авто (резолв: каталог модели → `llm.maxTokens`); отсутствие ключа — тоже авто.
    maxTokens: String(typeof s.maxTokens === 'number' ? s.maxTokens : 0),
  }
}

/**
 * Тело `PATCH /sessions/:id`, идентичное прежнему `handleSave`: семантика `askTimeout`
 * сохранена (0 — «без таймаута»; значение, равное глобальному дефолту, не пишем как
 * override, сессия следует дефолту).
 */
function buildSettingsBody(
  values: SessionFormValues,
  session: { id: string; settings: Record<string, unknown> },
  provider: string | null,
  model: string | null,
  defaultAskTimeoutMs: number,
): Record<string, unknown> {
  const currentPermission = session.settings.permission as Record<string, unknown> | undefined
  const enteredMs = Math.round((Number(values.askTimeoutSec) || 0) * 1000)
  let permissionSettings: Record<string, unknown> | undefined
  if (values.askTimeoutEnabled) {
    if (enteredMs === defaultAskTimeoutMs) {
      if (currentPermission && 'askTimeoutMs' in currentPermission) {
        const rest = { ...currentPermission }
        delete rest.askTimeoutMs
        permissionSettings = rest
      } else {
        permissionSettings = currentPermission
      }
    } else {
      permissionSettings = { ...(currentPermission ?? {}), askTimeoutMs: enteredMs }
    }
  } else {
    permissionSettings = { ...(currentPermission ?? {}), askTimeoutMs: 0 }
  }

  // Гигиена автосейва: не пишем пустой `permission: {}` (создаёт «мусорный»
  // override, маскирующий дефолт). Если в результате не осталось ключей —
  // ключ `permission` из настроек вовсе опускается, сессия следует дефолту.
  if (permissionSettings && Object.keys(permissionSettings).length === 0) {
    permissionSettings = undefined
  }

  // `permission` пересобирается ниже; исключаем исходное значение из spread,
  // чтобы пустой объект не «просачивался» через `...session.settings`.
  const restSettings = { ...session.settings }
  delete restSettings.permission
  // ADR-084: `decisionFirst` пишем только при явном opt-out; отсутствие ключа
  // наследует глобальный `decision.enabled` (иначе любой автосейв отключал бы
  // decision-уровень для всех сессий).
  delete restSettings.decisionFirst
  // PROP-135 Ф6b: профиль исполнения сохраняется отдельной секцией (немедленный
  // автосейв `{ settings: { executorProfile } }`, сервер сливает настройки).
  // Из тела общего автосейва ключ исключаем: иначе снимок формы, сделанный до
  // смены профиля, вернул бы старое значение.
  delete restSettings.executorProfile
  // PROP-135 (браузерный контур): браузерный профиль — своя секция и свой
  // немедленный автосейв; из общего снимка исключаем по той же причине.
  delete restSettings.browserProfile

  // Лимит ответа: невалидный ввод не сохраняется (тело не должно уносить NaN/выход
  // за диапазон) — оставляем серверное значение, чтобы автосейв другого поля не сбросил его.
  const sessionMaxTokens = typeof session.settings.maxTokens === 'number' ? session.settings.maxTokens : 0
  const parsedMaxTokens = parseMaxTokens(values.maxTokens)

  return {
    ...restSettings,
    provider,
    model,
    maxTokens: parsedMaxTokens ?? sessionMaxTokens,
    debugEnabled: values.debugEnabled,
    routingEnabled: values.routingEnabled,
    routingStrategy: values.routingStrategy,
    routingContent: {
      coding: { provider: values.routingContentCodingProvider, model: values.routingContentCodingModel },
      chat: { provider: values.routingContentChatProvider, model: values.routingContentChatModel },
      research: { provider: values.routingContentResearchProvider, model: values.routingContentResearchModel },
    },
    routingEscalation: {
      enabled: values.routingEscalationEnabled,
      fallbackProvider: values.routingEscalationFallbackProvider,
      fallbackModel: values.routingEscalationFallbackModel,
      checks: ['min_length' as const],
      minLength: values.routingEscalationMinLength,
    },
    routingCost: {
      enabled: values.routingCostEnabled,
      cheapProvider: values.routingCostCheapProvider,
      cheapModel: values.routingCostCheapModel,
      maxCheapTokens: values.routingCostMaxTokens,
    },
    subagentRouting: {
      enabled: values.routingSubagentEnabled,
      model: values.routingSubagentModel,
      provider: values.routingSubagentProvider || undefined,
    },
    microFirst: values.microFirst,
    microConfidenceThreshold: values.microConfidenceThreshold,
    embeddingEnabled: values.embeddingEnabled,
    embedProvider: values.embedProvider,
    embedModel: values.embedModel,
    // ADR-084: opt-out decision-уровня — `false` только при явном выключении.
    ...(values.decisionFirst ? {} : { decisionFirst: false }),
    // ADR-071 §2.3: '' → undefined (сессия следует глобальной политике).
    toolsPolicy: values.toolsPolicy || undefined,
    mcpPolicy: values.mcpPolicy || undefined,
    ...(permissionSettings ? { permission: permissionSettings } : {}),
  }
}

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

  // ADR-071 §2.3: per-session override политики инструментов ('' = следовать глобальной)
  const [toolsPolicy, setToolsPolicy] = useState<ToolsPolicy | ''>('')
  const [mcpPolicy, setMcpPolicy] = useState<ToolsPolicy | ''>('')
  // Актуальные глобальные политики — для метки наследования «Глобальная (<политика>)».
  const [globalToolsPolicy, setGlobalToolsPolicy] = useState<ToolsPolicy | null>(null)
  const [globalMcpPolicy, setGlobalMcpPolicy] = useState<ToolsPolicy | null>(null)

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
  const sessionWorktreesCount = useWorktreesStore((state) =>
    session?.project_id ? state.byProject[session.project_id]?.length : undefined,
  )
  const sessionInstructionsCount = useInstructionsStore((state) =>
    sessionId ? state.infoBySession[sessionId]?.files.length : undefined,
  )
  const projects = useProjectsStore(s => s.projects)
  const projectName = projects.find(p => p.id === session?.project_id)?.name
  const project = projects.find((p) => p.id === session?.project_id) ?? null

  const { run, isPending } = usePanelSettingSave({ sessionId })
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
  const sessionMcpRevision = useMcpStore((s) => mcpRevisionForSession(s, sessionId))
  const sessionSkillsRevision = useSkillsStore((s) => skillsRevisionForSession(s, sessionId))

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

  // Актуальное глобальное значение политик — только для метки наследования.
  // Ошибка запроса не блокирует рендер: остаёмся на фоллбеке «Глобальная».
  useEffect(() => {
    synthApi.getToolsPolicyInfo().then((r) => setGlobalToolsPolicy(r.policy)).catch(() => {})
    synthApi.getMcpPolicyInfo().then((r) => setGlobalMcpPolicy(r.policy)).catch(() => {})
  }, [])

  // «Эпоха» гидратации формы: для какой сессии и какого глобального дефолта таймаута
  // форма заполнена. Ref защищает гидратацию от лишних прогонов (ставится синхронно),
  // а одноимённый state — гейт автосохранения: он фиксируется только вместе с
  // закоммиченными значениями формы. В StrictMode эффекты монтируются дважды, и без
  // разделения ref/state автосохранение во втором прогоне увидело бы устаревшую
  // (дефолтную) форму и записало её в сессию (регрессия: ложные `panel.saved`).
  const hydratedRef = useRef<{ id: string | undefined; defaultMs: number } | null>(null)
  const [hydrated, setHydrated] = useState<{ id: string | undefined; defaultMs: number } | null>(null)

  // Слепок текущих значений формы и эталон «как в session.settings» (с дефолтами).
  // Равенство `form` ↔ `sessionValues` означает «изменений нет» — сохранять нечего.
  const form = useMemo<SessionFormValues>(() => ({
    debugEnabled,
    toolsPolicy,
    mcpPolicy,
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
    debugEnabled, toolsPolicy, mcpPolicy, routingEnabled, routingStrategy,
    routingContentCodingProvider, routingContentCodingModel,
    routingContentChatProvider, routingContentChatModel,
    routingContentResearchProvider, routingContentResearchModel,
    routingEscalationEnabled, routingEscalationFallbackProvider, routingEscalationFallbackModel,
    routingEscalationMinLength, routingCostEnabled, routingCostCheapProvider, routingCostCheapModel,
    routingCostMaxTokens, routingSubagentEnabled, routingSubagentModel, routingSubagentProvider,
    microFirst, microConfidenceThreshold, embeddingEnabled, embedProvider, embedModel, decisionFirst,
    askTimeoutEnabled, askTimeoutSec, maxTokens,
  ])

  const sessionValues = useMemo(
    () => formValuesFromSettings(session?.settings, defaultAskTimeoutMs),
    [session?.settings, defaultAskTimeoutMs],
  )

  const dirtyKeys = useMemo(() => {
    if (!session) return []
    const formForCompare = normalizeMaxTokens(normalizeAskTimeout(form), sessionValues)
    const sessionForCompare = normalizeMaxTokens(normalizeAskTimeout(sessionValues), sessionValues)
    return (Object.keys(formForCompare) as Array<keyof SessionFormValues>)
      .filter((key) => formForCompare[key] !== sessionForCompare[key])
  }, [form, sessionValues, session])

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
    setToolsPolicy(values.toolsPolicy)
    setMcpPolicy(values.mcpPolicy)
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
    await run({
      key: `autosave:${field}`,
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
      },
      onError: () => {
        // Ошибка сохранения: форма возвращается к последнему серверному состоянию —
        // никаких «залипших» оптимистичных значений.
        applyFormValues(formValuesFromSettings(target.settings, defaultTimeoutRef.current))
      },
    })
  }, [run, applyFormValues])
  const runSaveRef = useRef(runSave)
  runSaveRef.current = runSave

  // Автосохранение: тумблеры/селекты — сразу, инпуты/слайдеры — с debounce ~500 мс.
  // До гидратации формы под текущую сессию/дефолт (hydrated) и при отсутствии
  // реальных отличий от session.settings (dirtyKeys пуст) запрос не шлём.
  useEffect(() => {
    if (
      !sessionId
      || !session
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
  }, [dirtyKeys, form, session, sessionId, defaultAskTimeoutMs, hydrated])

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
    applyFormValues(formValuesFromSettings(session.settings, defaultAskTimeoutMs))
    // Публикуем гидратацию как state — гейт автосохранения зафиксируется вместе с
    // закоммиченными значениями формы (см. комментарий у `hydrated`).
    setHydrated({ id: session.id, defaultMs: defaultAskTimeoutMs })
  }, [session, defaultAskTimeoutMs, setSelectedProvider, setSelectedModel, applyFormValues])

  // Сессионные одобрения (ADR-029): allow-правила, добавленные при «Разрешить в сессии».
  // Правило может быть строкой ('allow' — весь тул) или объектом { путь: 'allow' }
  // (конкретный путь). Панель показывает «тул: путь» для объектных правил.
  const sessionPermission = session?.settings.permission as { rules?: Record<string, string | Record<string, string>>; askTimeoutMs?: number } | undefined
  const sessionAllowRules = sessionPermission?.rules
    ? Object.entries(sessionPermission.rules).flatMap(([tool, value]) => {
        const toolLabel = getToolDisplayName(tool)
        if (typeof value === 'string') {
          if (value !== 'allow') return []
          const label = tool === 'execute_shell'
            ? t('sessionSettings.allow.shellAll')
            : toolLabel
          return [{ label, tool, path: undefined as string | undefined }]
        }
        if (value && typeof value === 'object') {
          return Object.entries(value as Record<string, string>)
            .filter(([, a]) => a === 'allow')
            .map(([key]) => ({
              label: tool === 'execute_shell'
                ? t('sessionSettings.allow.shellPattern', { pattern: key })
                : `${toolLabel}: ${key}`,
              tool,
              path: key,
            }))
        }
        return []
      })
    : []

  /** ADR-071 §2.4: точечный toggle MCP-сервера в сессии (в т.ч. opt-out системного). */
  const handleToggleMcp = async (server: McpServerEffective) => {
    if (!sessionId) return
    const key = `mcp:${server.name}`
    if (isPending(key)) return
    await run({
      key,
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
    if (!sessionId) return
    const key = `skill:${skill.name}`
    if (isPending(key)) return
    await run({
      key,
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

  const handleRemoveAllowRule = async (rule: { tool: string; path?: string; label: string }) => {
    if (!sessionId || !session) return
    const ok = await confirm({
      title: t('sessionSettings.allow.removeConfirmTitle'),
      message: t('sessionSettings.allow.removeConfirmMessage', { rule: rule.label }),
      variant: 'danger',
    })
    if (!ok) return
    const rules = { ...(sessionPermission?.rules ?? {}) }
    if (rule.path !== undefined) {
      const obj = { ...(rules[rule.tool] as Record<string, string> | undefined ?? {}) }
      delete obj[rule.path]
      if (Object.keys(obj).length === 0) delete rules[rule.tool]
      else rules[rule.tool] = obj
    } else {
      delete rules[rule.tool]
    }
    const nextPermission = { ...(sessionPermission ?? {}), rules }
    await run({
      key: `permission:${rule.tool}:${rule.path ?? ''}`,
      run: () => synthApi.updateSession(sessionId, {
        settings: { ...session.settings, permission: nextPermission },
      }),
      onSuccess: (updated) => useSessionsStore.getState().upsertSession(updated),
    })
  }

  /** ADR-071 §2.3: метка наследования — «Глобальная (<короткое имя>)», фоллбек — «Глобальная». */
  const inheritLabel = (prefix: 'toolsPolicy' | 'mcpPolicy', value: ToolsPolicy | null) =>
    value
      ? t(`${prefix}.inherit`, { policy: t(`policy.short.${value}`) })
      : t(`${prefix}.inheritUnknown`)

  // Невалидный ввод лимита ответа не сохраняется и помечается для доступности.
  const maxTokensInvalid = parseMaxTokens(maxTokens) === null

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
        <PanelBlock title={t('rightPanel.params.session')} testId="session-info-section">
          <Field
            label={t('rightPanel.params.name')}
            valueNode={
              <button
                type="button"
                data-testid="session-edit-trigger"
                onClick={() => useEntityEditStore.getState().openEntityEdit({
                  kind: 'session',
                  id: session.id,
                  name: session.name || session.id,
                  icon: session.icon ?? null,
                  color: session.color ?? null,
                })}
                title={t('leftPanel.editSession')}
                className="inline-flex min-w-0 items-center justify-end gap-1.5 rounded-md px-1 py-0.5 align-middle transition-colors hover:bg-interactive-hover"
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
          <WorktreeSelector sessionId={session.id} projectId={session.project_id} />
        </PanelSection>

        {/* ADR-069 §9.3: прозрачность проектных инструкций (AGENTS.md chain/sources) */}
        <PanelSection
          title={t('sessionTab.instructions.title')}
          count={sessionInstructionsCount === undefined ? undefined : String(sessionInstructionsCount)}
          testId="session-instructions-section"
        >
          <ProjectInstructions sessionId={session.id} />
        </PanelSection>

        {/* Сессионные одобрения (ADR-029) */}
        <PanelSection
          title={t('sessionSettings.allow.title')}
          count={String(sessionAllowRules.length)}
          testId="session-allow-section"
        >
          {sessionAllowRules.length === 0 ? (
            <PanelSectionEmpty
              icon="shield-check"
              title={t('sessionSettings.allow.empty')}
              hint={t('sessionSettings.allow.hint')}
              testId="session-allow-empty"
            />
          ) : (
            <ul className="space-y-2" data-testid="session-allow-list">
              {sessionAllowRules.map((rule, index) => {
                const ruleTestId = `session-allow-${rule.tool}${rule.path !== undefined ? `-${rule.path}` : ''}`
                // ADR-029: автор/время выдачи — из `settings.permissionRuleMeta`;
                // у старых правил записи нет — показываем «—».
                const meta = findPermissionRuleMeta(
                  (session.settings.permissionRuleMeta as PermissionRuleMeta[] | undefined),
                  rule.tool,
                  rule.path,
                )
                return (
                  <PanelCard
                    key={`${rule.tool}:${rule.path ?? ''}:${index}`}
                    testId={ruleTestId}
                    title={<span className="font-mono text-xs">{rule.label}</span>}
                    details={{
                      testId: `${ruleTestId}-details`,
                      fields: [
                        {
                          label: t('sessionSettings.allow.field.by'),
                          value: meta?.by || '—',
                          testId: `${ruleTestId}-by`,
                        },
                        {
                          label: t('sessionSettings.allow.field.at'),
                          value: meta?.at ? formatDateTime(meta.at, locale) : '—',
                          testId: `${ruleTestId}-at`,
                        },
                        {
                          label: t('sessionSettings.allow.field.tool'),
                          value: rule.tool,
                          mono: true,
                          testId: `${ruleTestId}-tool`,
                        },
                        {
                          label: t('sessionSettings.allow.field.path'),
                          value: rule.path ?? '—',
                          mono: true,
                          testId: `${ruleTestId}-path`,
                        },
                      ],
                    }}
                    actions={[
                      {
                        key: 'remove',
                        icon: 'delete-bin',
                        label: t('sessionSettings.allow.remove'),
                        destructive: true,
                        onClick: () => void handleRemoveAllowRule(rule),
                        disabled: isPending(`permission:${rule.tool}:${rule.path ?? ''}`),
                      },
                    ]}
                  />
                )
              })}
            </ul>
          )}
        </PanelSection>

        {(mcpEffective.length > 0 || mcpLoading) && (
          <PanelSection
            title={t('sessionSettings.mcp.title')}
            count={String(mcpEffective.length)}
            testId="session-mcp-section"
          >
            {mcpLoading && mcpEffective.length === 0 ? null : (
              <div className="flex min-w-0 flex-col gap-2" data-testid="session-mcp-list">
                <ul className="space-y-2">
                  {mcpEffective.map((srv) => {
                    const mcpTestId = `session-mcp-${srv.name}`
                    const status = srv.status ?? (srv.enabled ? 'connected' : 'disabled')
                    const statusTone: PanelCardTone =
                      status === 'connected'
                        ? 'success'
                        : status === 'error' || status === 'circuit-open'
                          ? 'error'
                          : 'muted'
                    const badges: PanelCardBadge[] = [
                      {
                        label: t(`rightPanel.stats.mcpLevel.${srv.level}`),
                        tone: 'muted',
                        testId: `${mcpTestId}-level`,
                      },
                    ]
                    if (srv.source === 'server') {
                      badges.push({
                        label: t('sessionSettings.mcp.source.server'),
                        tone: 'primary',
                        testId: `${mcpTestId}-source`,
                      })
                    }
                    badges.push({
                      label: t(`rightPanel.stats.mcpStatus.${status}`),
                      tone: statusTone,
                      testId: `${mcpTestId}-status`,
                      title: !srv.enabled && srv.reason
                        ? t(`rightPanel.stats.mcpReason.${srv.reason}`)
                        : undefined,
                    })
                    // Автор/время записи и подключения — в «Подробностях» карточки.
                    const detailFields: PanelCardField[] = []
                    if (srv.author) {
                      detailFields.push({
                        label: t('mcp.field.author'),
                        value: srv.author.username ?? srv.author.userId,
                      })
                    }
                    if (srv.connectedAt) {
                      detailFields.push({
                        label: t('mcp.field.connectedAt'),
                        value: formatDateTime(srv.connectedAt, locale),
                      })
                    }
                    if (srv.createdAt) {
                      detailFields.push({
                        label: t('mcp.field.createdAt'),
                        value: formatDateTime(srv.createdAt, locale),
                      })
                    }
                    const hasDetails = Boolean(srv.description) || detailFields.length > 0
                    return (
                      <PanelCard
                        key={srv.name}
                        testId={mcpTestId}
                        title={srv.name}
                        badges={badges}
                        aside={
                          <label className="flex items-center gap-1">
                            <Toggle
                              enabled={srv.enabled}
                              onToggle={() => handleToggleMcp(srv)}
                              disabled={srv.reason === 'system_disabled' || srv.reason === 'project_disabled'}
                              pending={isPending(`mcp:${srv.name}`)}
                              ariaLabel={srv.enabled ? t('mcp.disable') : t('mcp.enable')}
                            />
                          </label>
                        }
                        error={srv.error}
                        details={hasDetails ? {
                          testId: `${mcpTestId}-details`,
                          ...(detailFields.length > 0 ? { fields: detailFields } : {}),
                          ...(srv.description
                            ? { content: <span className="text-xs">{srv.description}</span> }
                            : {}),
                        } : undefined}
                      />
                    )
                  })}
                </ul>
              </div>
            )}
          </PanelSection>
        )}

        {(sessionSkills.length > 0 || skillsLoading) && (
          <PanelSection
            title={t('sessionSettings.skills.title')}
            count={String(sessionSkills.length)}
            testId="session-skills-section"
          >
            {skillsLoading && sessionSkills.length === 0 ? null : (
              <div className="flex min-w-0 flex-col gap-2" data-testid="session-skills-list">
                <ul className="space-y-2">
                  {sessionSkills.map((skill) => {
                    const skillTestId = `session-skill-${skill.name}`
                    const badges: PanelCardBadge[] = [
                      { label: t(`skills.scope.${skill.scope}`), tone: 'muted' },
                      { label: t(`skills.level.${skill.level}`), tone: 'muted' },
                    ]
                    if (!skill.trusted) {
                      badges.push({ label: t('skills.untrusted'), tone: 'error' })
                    }
                    if (!skill.available) {
                      badges.push({
                        label: t('skills.unavailable'),
                        tone: 'muted',
                        testId: 'session-skill-badge-unavailable',
                        title:
                          skill.missingCapabilities && skill.missingCapabilities.length > 0
                            ? t('skills.unavailable.hint', {
                                capabilities: skill.missingCapabilities.join(', '),
                              })
                            : undefined,
                      })
                    }
                    return (
                      <PanelCard
                        key={skill.name}
                        testId={skillTestId}
                        title={skill.name}
                        badges={badges}
                        aside={
                          <label className="flex items-center gap-1">
                            <Toggle
                              enabled={skill.enabled}
                              onToggle={() => handleToggleSkill(skill)}
                              disabled={skill.disabledReason === 'system' || skill.disabledReason === 'project'}
                              pending={isPending(`skill:${skill.name}`)}
                              ariaLabel={skill.enabled ? t('sessionSettings.skills.disable') : t('sessionSettings.skills.enable')}
                            />
                          </label>
                        }
                        details={{
                          testId: `${skillTestId}-details`,
                          content: (
                            <div className="flex flex-col gap-0.5 text-xs">
                              {skill.description && <span>{skill.description}</span>}
                              <span>
                                {skill.disabled
                                  ? `${t('sessionSettings.skills.disabled')}${skill.disabledReason ? ` · ${t(`sessionSettings.skills.disabledReason.${skill.disabledReason}`)}` : ''}`
                                  : skill.enabled
                                    ? t('sessionSettings.skills.enabled')
                                    : t('sessionSettings.skills.notEnabled')}
                              </span>
                            </div>
                          ),
                        }}
                      />
                    )
                  })}
                </ul>
              </div>
            )}
          </PanelSection>
        )}

        {/* Единый блок настроек сессии: подразделы в согласованном порядке, пояснения — в тултипах. */}
        <PanelBlock testId="session-settings">
          <div className="space-y-2">
            <SettingGroup title={t('sessionSettings.providerModel')} testId="session-settings-group-provider-model">
              <ModelSelector sessionId={sessionId} alwaysShowLabel />
            </SettingGroup>

            {/* PROP-135 Ф6b: профиль исполнения сессии (пусто — наследовать). */}
            <SettingGroup title={t('sessionSettings.executor.title')} testId="session-settings-group-execution">
              <SessionExecutorProfileField session={session} project={project} />
              {/* PROP-135 (браузерный контур): второй блок «Браузер». */}
              <SessionBrowserProfileField session={session} project={project} />
            </SettingGroup>

            {/* Таймаут подтверждения (ask) */}
            <SettingGroup title={t('sessionSettings.askTimeout')} testId="session-settings-group-ask-timeout">
              <label className="flex items-center gap-3 cursor-pointer">
                <Toggle
                  enabled={askTimeoutEnabled}
                  onToggle={() => {
                    if (!askTimeoutEnabled && (Number(askTimeoutSec) || 0) <= 0) {
                      // 0 = «без таймаута»: при включении подставляем глобальный дефолт,
                      // иначе «включено с 0 секунд» эквивалентно выключенному состоянию.
                      setAskTimeoutSec(String(Math.round(defaultAskTimeoutMs / 1000) || 30))
                    }
                    setAskTimeoutEnabled(!askTimeoutEnabled)
                  }}
                  pending={isFieldPending('askTimeoutEnabled')}
                />
                <span className="text-xs text-foreground">
                  {askTimeoutEnabled ? t('sessionSettings.askTimeoutEnabled') : t('sessionSettings.askTimeoutDisabled')}
                </span>
              </label>
              {askTimeoutEnabled && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-foreground">{t('sessionSettings.askTimeoutSeconds')}</span>
                  <PanelInput
                    type="number"
                    min={0}
                    value={askTimeoutSec}
                    onChange={(e) => setAskTimeoutSec(e.target.value)}
                    aria-label={t('sessionSettings.askTimeoutSeconds')}
                    className="w-24 shrink-0 text-right"
                  />
                </div>
              )}
            </SettingGroup>

            {/* Лимит ответа (`max_tokens`): 0 = авто (каталог модели → llm.maxTokens) */}
            <SettingGroup
              title={t('sessionSettings.maxTokens')}
              tooltip={t('sessionSettings.maxTokensHint')}
              testId="session-settings-group-max-tokens"
            >
              <div className="flex items-center justify-between gap-3">
                <PanelInput
                  data-testid="session-max-tokens"
                  type="number"
                  min={0}
                  max={MAX_TOKENS_LIMIT}
                  step={1}
                  placeholder="0"
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(e.target.value)}
                  aria-label={t('sessionSettings.maxTokens')}
                  aria-invalid={maxTokensInvalid || undefined}
                  className={`w-24 shrink-0 text-right ${maxTokensInvalid ? 'border-destructive' : ''}`}
                />
              </div>
            </SettingGroup>

            {/* Быстрые ответы */}
            <SettingGroup
              title={t('sessionSettings.micro.title')}
              tooltip={t('sessionSettings.micro.tooltip')}
              testId="session-settings-group-micro"
            >
              <label className="flex items-center gap-3 cursor-pointer">
                <Toggle enabled={microFirst} onToggle={() => setMicroFirst(!microFirst)} pending={isFieldPending('microFirst')} />
                <span className="text-xs text-foreground">
                  {microFirst ? t('common.enabled') : t('common.disabled')}
                </span>
              </label>
              {microFirst && (
                <SliderField
                  label={t('sessionSettings.micro.confidence')}
                  min={0.5}
                  max={1}
                  step={0.05}
                  value={microConfidenceThreshold}
                  onValueChange={setMicroConfidenceThreshold}
                  formatValue={(value) => value.toFixed(2)}
                />
              )}

              {/* Embedding */}
              {microFirst && (
                <SettingGroup
                  title={t('sessionSettings.micro.embedding')}
                  tooltip={t('sessionSettings.micro.embeddingHint')}
                  testId="session-settings-group-embedding"
                  nested
                >
                  <label className="flex items-center gap-3 cursor-pointer">
                    <Toggle enabled={embeddingEnabled} onToggle={() => setEmbeddingEnabled(!embeddingEnabled)} pending={isFieldPending('embeddingEnabled')} />
                    <span className="text-xs text-foreground">
                      {embeddingEnabled ? t('common.enabled') : t('common.disabled')}
                    </span>
                  </label>
                  {embeddingEnabled && (
                    <div>
                      <ModelPairSelect
                        variant="compact"
                        filterOptions
                        label={t('sessionSettings.micro.embeddingModel')}
                        provider={embedProvider}
                        model={embedModel}
                        providers={providers}
                        models={models}
                        providerLabel={t('settings.microFirst.provider')}
                        modelLabel={t('settings.microFirst.model')}
                        onProviderChange={setEmbedProvider}
                        onModelChange={setEmbedModel}
                      />
                    </div>
                  )}
                </SettingGroup>
              )}

              {/* Decision-уровень (ADR-084) */}
              {microFirst && (
                <SettingGroup
                  title={t('sessionSettings.micro.decision')}
                  tooltip={t('sessionSettings.micro.decisionHint')}
                  testId="session-settings-group-decision"
                  nested
                >
                  <label
                    data-testid="session-decision-first"
                    className="flex items-center gap-3 cursor-pointer"
                  >
                    <Toggle
                      enabled={decisionFirst}
                      onToggle={() => setDecisionFirst(!decisionFirst)}
                      pending={isFieldPending('decisionFirst')}
                    />
                    <span className="text-xs text-foreground">
                      {decisionFirst ? t('common.enabled') : t('common.disabled')}
                    </span>
                  </label>
                </SettingGroup>
              )}
            </SettingGroup>

            {/* Маршрутизация */}
            <SettingGroup
              title={t('routing.title')}
              tooltip={t('sessionSettings.routing.tooltip')}
              testId="session-settings-group-routing"
            >
              <div className="space-y-3">
                {/* Вкл/Выкл */}
                <label className="flex items-center gap-3 cursor-pointer">
                  <Toggle enabled={routingEnabled} onToggle={() => setRoutingEnabled(!routingEnabled)} pending={isFieldPending('routingEnabled')} />
                  <span className="text-xs text-foreground">
                    {routingEnabled ? t('common.enabled') : t('common.disabled')}
                  </span>
                </label>

                {routingEnabled && (
                  <>
                    {/* Стратегия */}
                    <PanelField label={t('routing.strategy')}>
                      <PanelSelect
                        value={routingStrategy}
                        onChange={(value) => setRoutingStrategy(value.target.value as typeof routingStrategy)}
                        aria-label={t('routing.strategy')}
                      >
                        <option value="auto">{t('routing.strategy.auto')}</option>
                        <option value="content">{t('routing.strategy.content')}</option>
                        <option value="cost">{t('routing.strategy.cost')}</option>
                        <option value="content+cost">{t('routing.strategy.contentCost')}</option>
                      </PanelSelect>
                    </PanelField>

                    {/* Контентная */}
                    <div className="space-y-2 pl-2 border-l-2 border-border/30">
                      <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                        {t('routing.content')}
                      </span>
                      <ModelPairSelect
                        variant="compact"
                        filterOptions
                        label={t('routing.content.coding')}
                        provider={routingContentCodingProvider}
                        model={routingContentCodingModel}
                        providers={providers}
                        models={models}
                        providerLabel={t('settings.microFirst.provider')}
                        modelLabel={t('settings.microFirst.model')}
                        onProviderChange={setRoutingContentCodingProvider}
                        onModelChange={setRoutingContentCodingModel}
                      />
                      <ModelPairSelect
                        variant="compact"
                        filterOptions
                        label={t('routing.content.chat')}
                        provider={routingContentChatProvider}
                        model={routingContentChatModel}
                        providers={providers}
                        models={models}
                        providerLabel={t('settings.microFirst.provider')}
                        modelLabel={t('settings.microFirst.model')}
                        onProviderChange={setRoutingContentChatProvider}
                        onModelChange={setRoutingContentChatModel}
                      />
                      <ModelPairSelect
                        variant="compact"
                        filterOptions
                        label={t('routing.content.research')}
                        provider={routingContentResearchProvider}
                        model={routingContentResearchModel}
                        providers={providers}
                        models={models}
                        providerLabel={t('settings.microFirst.provider')}
                        modelLabel={t('settings.microFirst.model')}
                        onProviderChange={setRoutingContentResearchProvider}
                        onModelChange={setRoutingContentResearchModel}
                      />
                    </div>

                    {/* Эскалация */}
                    <div className="space-y-2 pl-2 border-l-2 border-border/30">
                      <div className="flex items-center gap-2">
                        <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                          {t('routing.escalation')}
                        </span>
                        <Toggle enabled={routingEscalationEnabled} onToggle={() => setRoutingEscalationEnabled(!routingEscalationEnabled)} pending={isFieldPending('routingEscalationEnabled')} />
                      </div>
                      {routingEscalationEnabled && (
                        <>
                          <ModelPairSelect
                            variant="compact"
                            filterOptions
                            label={t('routing.escalation.fallback')}
                            provider={routingEscalationFallbackProvider}
                            model={routingEscalationFallbackModel}
                            providers={providers}
                            models={models}
                            providerLabel={t('settings.microFirst.provider')}
                            modelLabel={t('settings.microFirst.model')}
                            onProviderChange={setRoutingEscalationFallbackProvider}
                            onModelChange={setRoutingEscalationFallbackModel}
                          />
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-muted-foreground">{t('routing.escalation.minLength')}</span>
                            <PanelInput
                              type="number"
                              min={1}
                              value={routingEscalationMinLength}
                              onChange={(e) => setRoutingEscalationMinLength(Number(e.target.value) || 1)}
                              aria-label={t('routing.escalation.minLength')}
                              className="w-16 shrink-0 text-right"
                            />
                          </div>
                        </>
                      )}
                    </div>

                    {/* Стоимость */}
                    <div className="space-y-2 pl-2 border-l-2 border-border/30">
                      <div className="flex items-center gap-2">
                        <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                          {t('routing.cost')}
                        </span>
                        <Toggle enabled={routingCostEnabled} onToggle={() => setRoutingCostEnabled(!routingCostEnabled)} pending={isFieldPending('routingCostEnabled')} />
                      </div>
                      {routingCostEnabled && (
                        <>
                          <ModelPairSelect
                            variant="compact"
                            filterOptions
                            label={t('routing.cost.cheap')}
                            provider={routingCostCheapProvider}
                            model={routingCostCheapModel}
                            providers={providers}
                            models={models}
                            providerLabel={t('settings.microFirst.provider')}
                            modelLabel={t('settings.microFirst.model')}
                            onProviderChange={setRoutingCostCheapProvider}
                            onModelChange={setRoutingCostCheapModel}
                          />
                          <div className="flex items-center justify-between text-xs">
                            <span className="text-muted-foreground">{t('routing.cost.threshold')}</span>
                            <PanelInput
                              type="number"
                              min={1}
                              value={routingCostMaxTokens}
                              onChange={(e) => setRoutingCostMaxTokens(Number(e.target.value) || 1)}
                              aria-label={t('routing.cost.threshold')}
                              className="w-20 shrink-0 text-right"
                            />
                          </div>
                        </>
                      )}
                    </div>

                    {/* Саб-агенты */}
                    <div className="space-y-2 pl-2 border-l-2 border-border/30">
                      <div className="flex items-center gap-2">
                        <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                          {t('routing.subagent')}
                        </span>
                        <Toggle enabled={routingSubagentEnabled} onToggle={() => setRoutingSubagentEnabled(!routingSubagentEnabled)} pending={isFieldPending('routingSubagentEnabled')} />
                      </div>
                      {routingSubagentEnabled && (
                        <PanelField label={t('routing.subagent.model')}>
                          <PanelSelect
                            value={routingSubagentProvider ? `${routingSubagentProvider}:${routingSubagentModel}` : 'auto'}
                            onChange={(event) => {
                              const value = event.target.value
                              if (value === 'auto') {
                                setRoutingSubagentProvider('')
                                setRoutingSubagentModel('')
                              } else {
                                const [provider, ...rest] = value.split(':')
                                setRoutingSubagentProvider(provider!)
                                setRoutingSubagentModel(rest.join(':'))
                              }
                            }}
                            aria-label={t('routing.subagent.model')}
                          >
                            <option value="auto">{t('routing.subagent.modelAuto')}</option>
                            {[
                              ...models.filter((m) => m.enabled),
                              // Текущее значение видно всегда: каталог постраничный,
                              // модель может быть не на загруженной странице.
                              ...(routingSubagentModel &&
                              !models.some(
                                (m) =>
                                  m.enabled &&
                                  m.name === routingSubagentModel &&
                                  m.provider === routingSubagentProvider,
                              )
                                ? [
                                    {
                                      id: `${routingSubagentProvider}/${routingSubagentModel}`,
                                      name: routingSubagentModel,
                                      provider: routingSubagentProvider,
                                      enabled: true,
                                      isDefault: false,
                                    },
                                  ]
                                : []),
                            ].map((m) => (
                              <option key={`${m.provider}:${m.name}`} value={`${m.provider}:${m.name}`}>
                                {m.provider}/{m.name}
                              </option>
                            ))}
                          </PanelSelect>
                        </PanelField>
                      )}
                    </div>
                  </>
                )}
              </div>
            </SettingGroup>

            <SettingGroup title={t('sessionSettings.debug')} testId="session-settings-group-debug">
              <label className="flex items-center gap-3 cursor-pointer">
                <Toggle enabled={debugEnabled} onToggle={() => setDebugEnabled(!debugEnabled)} pending={isFieldPending('debugEnabled')} />
                <span className="text-xs text-foreground">{debugEnabled ? t('sessionSettings.debugOn') : t('sessionSettings.debugOff')}</span>
              </label>
            </SettingGroup>

            {/* ADR-071 §2.3: политики включения инструментов (per-session override) */}
            <SettingGroup
              title={t('toolsPolicy.title')}
              tooltip={t('toolsPolicy.sessionHelp')}
              testId="session-settings-group-tools-policy"
            >
              <PanelSelect
                value={toolsPolicy}
                onChange={(event) => setToolsPolicy(event.target.value as ToolsPolicy | '')}
                aria-label={t('toolsPolicy.label')}
              >
                <option value="">{inheritLabel('toolsPolicy', globalToolsPolicy)}</option>
                <option value="consistency">{t('policy.short.consistency')}</option>
                <option value="available">{t('policy.short.available')}</option>
                <option value="auto">{t('policy.short.auto')}</option>
              </PanelSelect>
            </SettingGroup>

            <SettingGroup
              title={t('mcpPolicy.title')}
              tooltip={t('mcpPolicy.sessionHelp')}
              testId="session-settings-group-mcp-policy"
            >
              <PanelSelect
                value={mcpPolicy}
                onChange={(event) => setMcpPolicy(event.target.value as ToolsPolicy | '')}
                aria-label={t('mcpPolicy.label')}
              >
                <option value="">{inheritLabel('mcpPolicy', globalMcpPolicy)}</option>
                <option value="consistency">{t('policy.short.consistency')}</option>
                <option value="available">{t('policy.short.available')}</option>
                <option value="auto">{t('policy.short.auto')}</option>
              </PanelSelect>
            </SettingGroup>
          </div>
        </PanelBlock>
    </PanelTab>
  )
}

/**
 * Подраздел единого блока «Настройки»: подзаголовок той же типографикой, что
 * `PanelSectionHeader`, иконка-тултип для пояснения; между подразделами —
 * разделитель без `margin`-классов (их запрещает census-гейт правой панели).
 * `nested` — вложенный подраздел (embedding/decision внутри «Быстрых ответов»)
 * с отступом-линией слева.
 */
function SettingGroup({
  title,
  tooltip,
  testId,
  nested = false,
  children,
}: {
  title: string
  tooltip?: string
  testId?: string
  nested?: boolean
  children: ReactNode
}) {
  return (
    <div
      className={
        nested
          ? 'min-w-0 space-y-2 border-l-2 border-border/30 pl-2'
          : 'min-w-0 space-y-2 border-t border-border/40 pt-2 first:border-t-0 first:pt-0'
      }
      data-testid={testId}
    >
      <span className="flex min-w-0 items-center gap-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <span className="truncate">{title}</span>
        {tooltip && <FieldTooltip text={tooltip} />}
      </span>
      {children}
    </div>
  )
}

/**
 * PROP-135 Ф6b: профиль исполнения сессии.
 *
 * Пустое значение — наследовать (агент → проект → умолчание инстанса): сервер
 * трактует `executorProfile: ''` как явный сброс и ключ не сохраняет. Каталог
 * профилей читается из `GET /execution/profiles`; ошибка загрузки вкладку не
 * блокирует — остаётся «Наследовать» и предупреждение, а сохранённое значение
 * видно в списке всегда (профиль мог исчезнуть из каталога).
 */
function SessionExecutorProfileField({
  session,
  project,
}: {
  session: SessionData
  project: ProjectData | null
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
    if (value === current) return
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
          disabled={isPending('executorProfile')}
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

/**
 * PROP-135 (браузерный контур): профиль браузерного пула сессии.
 *
 * Пустое значение — наследовать (агент → проект → умолчание инстанса
 * `execution.remote.browserProfile`); сервер трактует `browserProfile: ''`
 * как явный сброс. Каталог — только браузерные имена
 * (`GET /execution/profiles` → `browserProfiles`), exec-профили сюда не
 * попадают. `inline` — браузера нет, вместо селектора пояснение.
 */
function SessionBrowserProfileField({
  session,
  project,
}: {
  session: SessionData
  project: ProjectData | null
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
    if (value === current) return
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
          disabled={isPending('browserProfile')}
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

/**
 * ADR-114 §9: рабочий каталог сессии — каталог проекта или один из worktree
 * проекта. Карточки: «Каталог проекта» и каждая worktree; привязка — тумблером
 * в шапке карточки (активна ровно одна).
 *
 * Привязка меняется через `PATCH /api/v2/sessions/:id { worktreeId }` (null —
 * снять привязку). Ответ PATCH — обновлённая сессия, стор обновляет снимок
 * привязки (`session.worktree`), поэтому шапка сессии показывает актуальный
 * worktree без дополнительного запроса.
 */
function WorktreeSelector({ sessionId, projectId }: { sessionId: string; projectId: string | null }) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const worktrees = useWorktreesStore((s) => (projectId ? s.byProject[projectId] : undefined))
  const loading = useWorktreesStore((s) => Boolean(projectId && s.loadingByProject[projectId]))
  const refresh = useWorktreesStore((s) => s.refresh)
  const bind = useWorktreesStore((s) => s.bind)
  const sessions = useSessionsStore((s) => s.sessions)
  const session = sessions.find((x) => x.id === sessionId)
  const boundId = session?.worktree?.worktree_id ?? ''
  const { run, isPending } = usePanelSettingSave({ sessionId })
  const pending = isPending('worktree')

  // Загрузка списка worktree — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(loading && !worktrees)

  useEffect(() => {
    if (!projectId) return
    void refresh(projectId)
  }, [projectId, refresh])

  const handleBind = async (value: string | null) => {
    await run({
      key: 'worktree',
      run: () => bind(sessionId, value),
      // Ошибку показываем сами: в сообщении нужен текст ответа сервера.
      silentError: true,
      onError: (err) => {
        notify({
          text: t('worktrees.session.bindError', {
            error: err instanceof Error ? err.message : String(err),
          }),
          type: 'error',
          category: 'error',
          sessionId,
        })
      },
    })
  }

  const sessionName = (id: string) => {
    const attached = sessions.find((x) => x.id === id)
    return attached?.name || id
  }

  if (!projectId) {
    return (
      <PanelSectionEmpty
        icon="git-branch"
        title={t('worktrees.session.empty')}
        hint={t('worktrees.session.hint')}
        testId="session-worktrees-empty"
      />
    )
  }

  return (
    <div className="worktrees-panel space-y-2" data-testid="session-worktrees">
      <ul className="space-y-2">
        <PanelCard
          testId="session-worktree-project"
          title={t('worktrees.session.projectDir')}
          aside={
            <label className="flex items-center gap-1">
              <Toggle
                enabled={boundId === ''}
                onToggle={() => void handleBind(null)}
                disabled={pending}
                pending={pending}
                ariaLabel={t('worktrees.session.projectDir')}
              />
            </label>
          }
        />
        {worktrees?.map((worktree) => {
          const wtTestId = `session-worktree-${worktree.id}`
          const active = boundId === worktree.id
          const badges: PanelCardBadge[] = [
            { label: worktree.branch, tone: 'muted', testId: `${wtTestId}-branch` },
          ]
          if (worktree.dirty) {
            badges.push({ label: t('worktrees.badge.dirty'), tone: 'error' })
          }
          if (worktree.exists === false) {
            badges.push({ label: t('worktrees.badge.missing'), tone: 'muted' })
          }
          return (
            <PanelCard
              key={worktree.id}
              testId={wtTestId}
              title={worktree.name}
              badges={badges}
              aside={
                <label className="flex items-center gap-1">
                  <Toggle
                    enabled={active}
                    onToggle={() => void handleBind(active ? null : worktree.id)}
                    disabled={pending}
                    pending={pending}
                    ariaLabel={worktree.name}
                  />
                </label>
              }
              details={{
                testId: `${wtTestId}-details`,
                content: (
                  <div className="flex flex-col gap-0.5">
                    <span className="break-all font-mono" dir="ltr">
                      {worktree.directory}
                    </span>
                    {worktree.attachedSessionId && (
                      <span>
                        {t('worktrees.row.session', {
                          name: sessionName(worktree.attachedSessionId),
                        })}
                      </span>
                    )}
                  </div>
                ),
              }}
            />
          )
        })}
      </ul>
      {worktrees && worktrees.length === 0 && (
        <PanelSectionEmpty
          icon="git-branch"
          title={t('worktrees.session.empty')}
          hint={t('worktrees.session.hint')}
          testId="session-worktrees-empty"
        />
      )}
    </div>
  )
}

/**
 * PROP-054: ToDo сессии — компактные группы по статусам (`TaskGroup`/`TaskRow`).
 *
 * Права — write-доступ к сессии (`canEditSessionContent`): VIEWER/чужой видят
 * список, но не кнопки правки; enforcement остаётся на сервере.
 * Связь `planItemId` показывается названием пункта плана проекта (ADR-039).
 */
function SessionTodosSection({
  session,
  project,
}: {
  session: SessionData
  project: ProjectData | null
}) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const user = useAuthStore((s) => s.user)
  const deployment = useAuthStore((s) => s.deployment)
  const [workTab, setWorkTab] = useState<WorkTab | null>(null)
  const [adding, setAdding] = useState(false)

  const todos = session.todos ?? []
  const canEdit = canEditSessionContent(session, user, project, {
    standalone: deployment === 'standalone',
  })
  /** Есть что очищать — «Очистить выполненные» показывается только тогда. */
  const hasCompletedTodos = todos.some(
    (todo) => todo.status === 'completed' || todo.status === 'cancelled',
  )

  /** Названия пунктов плана проекта — по `planItemId`. */
  const planItemTitles = useMemo(() => {
    const titles: Record<string, string> = {}
    for (const item of project?.plan?.items ?? []) {
      titles[item.id] = item.title
    }
    return titles
  }, [project?.plan?.items])

  /** Применить новый список ToDo к сессии в сторе. */
  const applyTodos = (next: TodoItem[]) => {
    useSessionsStore.getState().upsertSession({ ...session, todos: next })
  }

  const notifyError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    notify({
      text: `${t('panel.saveError')}: ${msg}`,
      type: 'error',
      category: 'error',
      sessionId: session.id,
    })
  }

  const handleAdd = async (content: string, status: TodoStatus) => {
    try {
      const response = await synthApi.createSessionTodo(session.id, { content, status })
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  const handleUpdate = async (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; priority?: TodoPriority | null },
  ) => {
    try {
      const response = await synthApi.updateSessionTodo(session.id, todoId, patch)
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  const handleDelete = async (todoId: string) => {
    const ok = await confirm({
      title: t('work.confirm.deleteTodoTitle'),
      message: t('work.confirm.deleteTodoMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const response = await synthApi.deleteSessionTodo(session.id, todoId)
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  const handleClear = async () => {
    const ok = await confirm({
      title: t('work.confirm.clearTodosTitle'),
      message: t('work.confirm.clearTodosMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const response = await synthApi.clearSessionTodos(session.id, {
        statuses: ['completed', 'cancelled'],
      })
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  return (
    <>
      <PanelSection
        title={t('sessionTab.todos.title')}
        count={String(todos.length)}
        testId="session-todos-section"
        actions={
          <>
            <PanelIconButton
              compact
              icon="layout-masonry"
              label={t('work.modal.tab.todos')}
              onClick={() => setWorkTab('todos')}
              testId="session-todos-board"
            />
            {/* «Очистить выполненные» — иконочная кнопка в заголовке секции,
                того же размера, что и «+» (компактные 24px). */}
            {canEdit && hasCompletedTodos && (
              <PanelIconButton
                compact
                icon="delete-bin"
                label={t('work.todo.clearCompleted')}
                onClick={() => void handleClear()}
                testId="session-todos-clear"
              />
            )}
            {canEdit && (
              <PanelAddButton
                label={t('work.todo.addAction')}
                onClick={() => setAdding((value) => !value)}
                testId="session-todos-add"
              />
            )}
          </>
        }
      >
        <TodoSummary
          todos={todos}
          canEdit={canEdit}
          planItemTitles={planItemTitles}
          onOpenPlanItem={() => setWorkTab('board')}
          onAdd={canEdit ? (content, status) => void handleAdd(content, status) : undefined}
          onUpdate={canEdit ? (todoId, patch) => void handleUpdate(todoId, patch) : undefined}
          onDelete={canEdit ? (todoId) => void handleDelete(todoId) : undefined}
          onClearCompleted={canEdit ? () => void handleClear() : undefined}
          testId="session-todos"
          cardItems
          externalAdd
          adding={adding}
          onAddingChange={setAdding}
        />
      </PanelSection>

      <WorkModal
        open={workTab !== null}
        onOpenChange={(open) => {
          if (open) return
          setWorkTab(null)
        }}
        projectId={session.project_id}
        sessionId={session.id}
        initialTab={workTab ?? 'board'}
        canEdit={false}
        canEditTodos={canEdit}
        testId="session-work-modal"
      />
    </>
  )
}
