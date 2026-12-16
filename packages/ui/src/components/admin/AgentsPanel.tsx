import { useEffect, useState, useMemo, useRef } from 'react'
import { TOOL_CAPABILITY_META, EFFORT_LEVELS } from '@itphx/synth-shared/types'
import { synthApi, MODELS_PAGE_LIMIT, type AgentInfo, type AgentMode, type AgentSavePayload, type ExecutionProfilesDto, type ProviderInfo, type ModelInfo } from '@/lib/api/synthApi'
import { Icon, isIconName } from '@/components/icon/Icon'
import { IconPicker } from './IconPicker'
import { ColorPicker } from './ColorPicker'
import { Toggle } from '../ui/Toggle'
import { Button } from '../ui/button'
import { SelectContent, SelectItem } from '@/components/ui/select'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { isSelectableModel, isSelectableProvider, selectableProvidersByName } from '@/lib/modelOptions'
import { modelHasDistinctDisplayName, modelTechnicalName, modelVisibleName } from '@/lib/modelLabel'
import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useAgentsStore } from '@/stores/agentsStore'
import { useExecutionProfilesStore } from '@/stores/executionProfilesStore'
import { SshKeysSettings } from '../settings/SshKeysSettings'
import {
  NumberField,
  MultiSelectField,
  SettingsActions,
  SettingsField,
  SettingsItem,
  SettingsPanel,
  SettingsSection,
  SelectField,
  SliderField,
  Tabs,
  TextField,
  useSettingsDraft,
} from '../ui/settings'

// Состав и порядок capability — из канонического реестра shared (единый источник),
// чтобы UI не расходился при добавлении новых групп (например, runtime/user).
const CAP_KEYS = Object.keys(TOOL_CAPABILITY_META)

// Доступные уровни размышлений по типу провайдера (без 'default' — он не хранится в агенте)
const REASONING_BY_PROVIDER_TYPE: Record<string, string[]> = {
  openai: ['low', 'medium', 'high'],
  generic: ['low', 'medium', 'high'],
  anthropic: ['high'],
  ollama: ['low'],
}

function normalizeAgentId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]/g, '')
}

const AGENT_MODES: AgentMode[] = ['primary', 'subagent', 'system']
type FilterMode = 'all' | 'agents' | 'subagents' | 'system'
const FILTER_MODES: FilterMode[] = ['all', 'agents', 'subagents', 'system']

/**
 * Пределы догрузки каталога моделей выбранного провайдера.
 *
 * `GET /models` постраничен (по умолчанию 100 записей): без догрузки модель
 * со «второй страницы» не попала бы в селект. Лимиты — страховка от
 * бесконечного обхода (у крупных провайдеров сотни моделей).
 */
const MODELS_MAX_PAGES = 10

/** Вариант чипа формы — один стандарт для всех мультивыборов (классы агента, возможности). */
const CHIP_CLASS = {
  base: 'px-2 py-0.5 rounded text-[0.6875rem] transition-colors border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
  on: 'bg-primary text-primary-foreground border-primary font-medium',
  off: 'border-border bg-surface-inset text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
} as const

/** Нормализует agentMode из API (массив/null/строка для legacy) в массив классов */
function toAgentModes(value: AgentMode[] | string | null | undefined): AgentMode[] {
  if (Array.isArray(value)) return value.length > 0 ? value : ['primary']
  if (value === 'all') return ['primary', 'subagent']
  if (value === 'primary' || value === 'subagent' || value === 'system') return [value]
  return ['primary']
}

interface AgentForm {
  id: string
  display_name: string
  description: string
  provider: string
  model: string
  /**
   * `undefined` — «Auto»: температура не задана, LLM-запрос идёт с дефолтом
   * модели (поле `temperature` не отправляется). `undefined` ≠ `0`.
   */
  temperature: number | undefined
  top_p: number
  top_k: number
  reasoning_level: string
  /**
   * ADR-117: явный тир усилия (`low|medium|high|xhigh|max`); `''` — «Авто»
   * (тир выводится из уровня размышлений, поле в запрос не отправляется).
   */
  effort: string
  /** PROP-135 Ф6a: профиль исполнения; `''` — наследовать (проект/инстанс). */
  executor_profile: string
  /** PROP-135 Ф6a: потолок разрешённых профилей; пусто — без ограничения. */
  allowed_profiles: string[]
  /** PROP-135 (браузерный контур): профиль браузерного пула; `''` — наследовать. */
  browser_profile: string
  /** PROP-135 (браузерный контур): потолок браузерных профилей агента. */
  allowed_browser_profiles: string[]
  agent_mode: AgentMode[]
  context_file: string
  capabilities: string[]
  max_steps: number
  icon: string
  color: string
}

const emptyForm = (): AgentForm => ({
  id: '', display_name: '', description: '', provider: '', model: '',
  // undefined = Auto (дефолт модели), а не 0.7 — значение задаёт пользователь
  temperature: undefined, top_p: 0, top_k: 0, reasoning_level: '', effort: '',
  executor_profile: '', allowed_profiles: [], browser_profile: '', allowed_browser_profiles: [],
  agent_mode: ['primary'], context_file: '',
  capabilities: [], max_steps: 0, icon: '', color: '',
})

function buildForm(
  a: AgentInfo,
  detail?: Record<string, unknown> | null,
  executionProfiles?: ExecutionProfilesDto | null,
): AgentForm {
  const agentMode = toAgentModes(a.agent_mode || (detail?.agentMode as string) || 'primary')
  // Потолок не задан (`null` в DTO) — агент не ограничивает: отмечаем весь
  // каталог. Явный пустой список (`[]`) остаётся пустым («профилей нет»).
  const execCatalog = (executionProfiles?.profiles ?? []).map((name) => name.trim()).filter(Boolean)
  const browserCatalog = (executionProfiles?.browserProfiles?.length
    ? executionProfiles.browserProfiles
    : executionProfiles?.browserDefaultProfile
      ? [executionProfiles.browserDefaultProfile]
      : []
  ).map((name) => name.trim()).filter(Boolean)
  const allowed = a.allowed_profiles ?? (detail?.allowedProfiles as string[] | undefined)
  const allowedBrowser =
    a.allowed_browser_profiles ?? (detail?.allowedBrowserProfiles as string[] | undefined)
  return {
    id: a.id,
    display_name: a.display_name || '',
    description: a.description || (detail?.description as string) || '',
    provider: a.provider || (detail?.provider as string) || '',
    model: a.model || (detail?.model as string) || '',
    // Нет значения (или null от API) — Auto: дефолт модели, без подстановки 0.7
    temperature: typeof detail?.temperature === 'number' ? detail.temperature : undefined,
    top_p: (detail?.topP as number) ?? 0,
    top_k: (detail?.topK as number) ?? 0,
    reasoning_level: (a.reasoning_level || (detail?.reasoningLevel as string) || ''),
    // «Авто» = пустая строка: тир выводится из уровня размышлений.
    effort: a.effort || (detail?.effort as string) || '',
    // PROP-135 Ф6a: профиль исполнения и потолок (camelCase в detail,
    // snake_case в DTO списка).
    executor_profile: a.executor_profile || (detail?.executorProfile as string) || '',
    allowed_profiles: (allowed ?? execCatalog).slice(),
    browser_profile: a.browser_profile || (detail?.browserProfile as string) || '',
    allowed_browser_profiles: (allowedBrowser ?? browserCatalog).slice(),
    agent_mode: agentMode,
    context_file: a.context_file || (detail?.contextFile as string) || '',
    capabilities: (detail?.capabilities as string[]) || a.capabilities,
    max_steps: (a.max_steps ?? (detail?.maxSteps as number) ?? 0),
    icon: a.icon || (detail?.icon as string) || '',
    color: a.color || (detail?.color as string) || '',
  }
}

export const AgentsPanel = () => {
  const { t } = useI18n()
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState<AgentForm>(emptyForm())
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  /**
   * Каталог моделей **по провайдеру**: грузится постранично при открытии
   * формы (и при смене провайдера) — первая страница каталога модель не видит.
   * Ключ — имя провайдера; значение — все страницы его моделей.
   */
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, ModelInfo[]>>({})
  /** Уже загруженные/загружаемые провайдеры — защита от повторного обхода страниц. */
  const modelsRequestedRef = useRef<Set<string>>(new Set())
  /** Сохранённый в агенте тир усилия ('' — «Авто»): нужен, чтобы сброс ушёл `null`. */
  const [savedEffort, setSavedEffort] = useState('')
  /** Значения формы на момент открытия — «Сбросить» возвращает их (данные не чистит). */
  const [savedForm, setSavedForm] = useState<AgentForm>(emptyForm())
  const [contextFiles, setContextFiles] = useState<string[]>([])
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (`GET /execution/profiles`).
   * `null` — недоступен (ошибка сети/403) или профилей нет (`inline`): поля
   * профиля скрыты, а сохранение их не трогает (прежние значения остаются).
   */
  const [executionProfiles, setExecutionProfiles] = useState<ExecutionProfilesDto | null>(null)
  const [filterMode, setFilterMode] = useState<FilterMode>('all')
  const [defaultAgentInfo, setDefaultAgentInfo] = useState<{
    defaultAgent: string
    isOverridden: boolean
    defaults: string
  } | null>(null)
  const formRef = useRef<HTMLDivElement>(null)

  // Агент по умолчанию (ADR-072): контрол в начале панели, сохранение через API.
  const loadDefaultAgent = async () => {
    try {
      setDefaultAgentInfo(await synthApi.getDefaultAgentInfo())
    } catch { /* тихо: панель не должна ломаться, если настройка недоступна */ }
  }

  const defaultAgentDraft = useSettingsDraft<string>({
    value: defaultAgentInfo?.defaultAgent ?? null,
    defaultValue: defaultAgentInfo?.defaults ?? null,
    onSave: async (draft) => {
      await synthApi.setDefaultAgent(draft)
      await loadDefaultAgent()
      // defaultAgentId в чате подхватывает новое значение с сервера.
      await useAgentsStore.getState().loadAgents()
      return draft
    },
  })

  const handleResetDefaultAgent = async () => {
    const ok = await confirm({
      title: t('settings.confirm.resetTitle'),
      message: t('settings.confirm.resetMessage', { name: t('admin.agents.defaultAgent.title') }),
      confirmLabel: t('common.reset'),
      variant: 'danger',
      icon: 'refresh',
    })
    if (!ok) return
    try {
      const info = await synthApi.resetDefaultAgent()
      setDefaultAgentInfo(info)
      // Явно синхронизируем черновик: в dirty-состоянии хук сохраняет выбор
      // пользователя, а Reset должен вернуть визуально дефолт.
      defaultAgentDraft.setDraft(info.defaultAgent)
      await useAgentsStore.getState().loadAgents()
    } catch { /* ignore */ }
  }

  const filteredAgents = useMemo(() => {
    if (filterMode === 'all') return agents
    if (filterMode === 'agents') return agents.filter((a) => a.agent_mode == null || a.agent_mode.includes('primary'))
    if (filterMode === 'subagents') return agents.filter((a) => a.agent_mode?.includes('subagent'))
    return agents.filter((a) => a.agent_mode?.includes('system'))
  }, [agents, filterMode])

  const hasSubOrSystem = useMemo(
    () => agents.some((a) => a.agent_mode?.includes('subagent') || a.agent_mode?.includes('system')),
    [agents],
  )

  // Primary-агенты — те же, что в фильтре чата (agent_mode == null || includes('primary')).
  const primaryAgents = useMemo(
    () => agents.filter((a) => a.agent_mode == null || a.agent_mode.includes('primary')),
    [agents],
  )

  const load = async () => {
    setLoading(true)
    try {
      const data = await synthApi.getAllAgents()
      setAgents(data.agents || [])
    } finally {
      setLoading(false)
    }
  }

  const loadMeta = async () => {
    const provData = await synthApi
      .getProviders()
      .catch(() => ({ providers: [] as ProviderInfo[], default_provider: '' }))
    setProviders(provData.providers)

    try {
      const [roleCtx, userCtx] = await Promise.all([
        synthApi.getContextFiles('role').catch(() => ({ files: [] })),
        synthApi.getContextFiles('user').catch(() => ({ files: [] })),
      ])
      const files = [...(roleCtx.files || []), ...(userCtx.files || [])]
      setContextFiles(files.map((f) => f.name))
    } catch { /* ignore */ }

    // PROP-135 Ф6a: каталог профилей исполнения — для селекта профиля агента.
    // Ошибка/пустой каталог (inline) не ломают панель: поля профиля скрыты.
    try {
      setExecutionProfiles(await synthApi.getExecutionProfiles())
    } catch {
      setExecutionProfiles(null)
    }
  }

  useEffect(() => { load(); loadMeta(); loadDefaultAgent() }, [])

  /**
   * Реестр агентов изменился на сервере (событие шины `agents.updated`):
   * перечитываем список, чтобы панель не показывала устаревший состав до
   * перезагрузки страницы (правка из чата или из другой вкладки).
   *
   * Перечитывание меняет только `agents`: незаконченная форма (`form`,
   * `savedForm`, `creating`, `expanded`) не сбрасывается. Панель смонтирована
   * только когда открыта вкладка «Агенты» — закрытая панель сеть не дёргает
   * (первый рендер пропускается: список грузит эффект выше).
   */
  const agentsRevision = useAgentsStore((s) => s.revision)
  const loadedRevisionRef = useRef(agentsRevision)
  useEffect(() => {
    if (loadedRevisionRef.current === agentsRevision) return
    loadedRevisionRef.current = agentsRevision
    void load()
  }, [agentsRevision])

  /**
   * Каталог профилей исполнения изменился (событие шины `execution.updated`):
   * профиль могли создать/переименовать в разделе «Исполнение» — селект
   * профиля агента и список разрешённых должны увидеть новый состав до
   * перезагрузки страницы.
   *
   * Перечитываем именно `loadMeta()` (каталог профилей приходит вместе с
   * провайдерами/моделями/контекстными файлами), а не только `load()`: список
   * агентов от этого события не меняется. Первый рендер пропускается — мету
   * грузит эффект выше; открытая форма и её черновик не сбрасываются.
   */
  const executionRevision = useExecutionProfilesStore((s) => s.revision)
  const loadedExecutionRevisionRef = useRef(executionRevision)
  useEffect(() => {
    if (loadedExecutionRevisionRef.current === executionRevision) return
    loadedExecutionRevisionRef.current = executionRevision
    void loadMeta()
  }, [executionRevision])

  const handleCreate = () => {
    setForm(emptyForm())
    setSavedForm(emptyForm())
    setSavedEffort('')
    setCreating(true)
    setError('')
  }

  /**
   * Догрузка каталога моделей одного провайдера целиком (все страницы).
   *
   * Зачем не одна страница: `GET /api/v2/models` постраничен (100 записей по
   * умолчанию), и первая страница легко не содержит нужную модель — селект
   * показывал бы пустоту. Зачем по провайдеру: полный каталог инстанса —
   * тысячи записей, а форме нужен только выбранный провайдер.
   *
   * Идемпотентна (guard `modelsRequestedRef`); ошибка каталога не ломает форму —
   * селект покажет только сохранённую пару, а следующий заход попробует снова.
   */
  const loadProviderModels = async (providerName: string) => {
    const name = providerName.trim()
    if (!name || modelsRequestedRef.current.has(name)) return
    modelsRequestedRef.current.add(name)
    const collected: ModelInfo[] = []
    try {
      let offset = 0
      for (let page = 0; page < MODELS_MAX_PAGES; page += 1) {
        const chunk = await synthApi.getModelsPage({
          provider: name,
          limit: MODELS_PAGE_LIMIT,
          offset,
        })
        collected.push(...chunk.models)
        if (chunk.next_offset === null || chunk.models.length === 0) break
        offset = chunk.next_offset
      }
    } catch {
      // Каталог недоступен — снимаем guard, чтобы следующий заход повторил попытку.
      modelsRequestedRef.current.delete(name)
    }
    setModelsByProvider((prev) => ({ ...prev, [name]: collected }))
  }

  const handleEdit = async (a: AgentInfo) => {
    setError('')
    let next: AgentForm
    try {
      const detail = await synthApi.getAgentDetail(a.id)
      next = buildForm(a, detail, executionProfiles)
    } catch (err) {
      // Форма без детали теряет `temperature`/`topP`/`topK` и показала бы
      // «Auto/0» — сохранение затёрло бы реальные параметры агента. Поэтому —
      // явная ошибка, а форма не открывается (повторный Edit — новая попытка).
      setExpanded(null)
      setCreating(false)
      setError(err instanceof Error ? err.message : t('admin.agents.detailLoadFailed'))
      return
    }
    setForm(next)
    setSavedForm(next)
    setSavedEffort(next.effort)
    setExpanded(a.id)
    setCreating(false)
    // Каталог моделей провайдера агента — постранично (сохранённая модель
    // должна оказаться в опциях селекта).
    void loadProviderModels(next.provider)
  }

  // Скролл к форме после монтирования (создание или редактирование).
  // useEffect срабатывает после коммита рендера, когда formRef.current уже не null
  // (setTimeout(0) в React 19 мог выполниться до монтирования формы).
  useEffect(() => {
    if (creating || expanded) {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [creating, expanded])

  const handleCancel = () => {
    setExpanded(null)
    setCreating(false)
    setError('')
  }

  // PROP-135 Ф6a: каталог профилей известен и непуст — поля профиля агента
  // показываются; иначе (ошибка/`inline`) они скрыты и в payload не попадают.
  const profileCatalog = (executionProfiles?.profiles ?? []).map((n) => n.trim()).filter(Boolean)
  const profilesAvailable = profileCatalog.length > 0
  // PROP-135 (браузерный контур): отдельный каталог — браузерные имена
  // (`inline` их не отдаёт, поля скрыты).
  const browserProfileCatalog = (executionProfiles?.browserProfiles?.length
    ? executionProfiles.browserProfiles
    : executionProfiles?.browserDefaultProfile
      ? [executionProfiles.browserDefaultProfile]
      : []
  ).map((n) => n.trim()).filter(Boolean)
  const browserProfilesAvailable = browserProfileCatalog.length > 0

  /** Имена для селекта/списка: каталог + сохранённые значения (даже вне каталога). */
  const visibleProfileNames = (): string[] => {
    const names: string[] = []
    const push = (name: string | undefined) => {
      const trimmed = (name ?? '').trim()
      if (!trimmed || names.includes(trimmed)) return
      names.push(trimmed)
    }
    for (const name of profileCatalog) push(name)
    push(form.executor_profile)
    for (const name of form.allowed_profiles) push(name)
    return names
  }

  /** Имена для браузерного селекта: браузерный каталог + сохранённые значения. */
  const visibleBrowserProfileNames = (): string[] => {
    const names: string[] = []
    const push = (name: string | undefined) => {
      const trimmed = (name ?? '').trim()
      if (!trimmed || names.includes(trimmed)) return
      names.push(trimmed)
    }
    for (const name of browserProfileCatalog) push(name)
    push(form.browser_profile)
    for (const name of form.allowed_browser_profiles) push(name)
    return names
  }

  /** «Сбросить»: форма возвращается к сохранённым значениям (данные не чистятся). */
  const handleResetForm = () => {
    setForm(savedForm)
    setSavedEffort(savedForm.effort)
    setError('')
  }

  /** Форма равна сохранённым значениям — «Сбросить» неактивна. */
  const formMatchesSaved = useMemo(
    () => JSON.stringify(form) === JSON.stringify(savedForm),
    [form, savedForm],
  )

  const handleSave = async () => {
    if (!form.id.trim()) { setError(t('common.nameRequired')); return }
    // ADR-135 (аддендум): профиль обязан входить в список разрешённых, а
    // инстанс-дефолт — не исключение. Проверка на клиенте (сервер тоже 400).
    if (profilesAvailable) {
      const execProfile = form.executor_profile.trim()
      if (execProfile && !form.allowed_profiles.includes(execProfile)) {
        setError(t('admin.agents.executorProfileNotAllowed'))
        return
      }
      if (!execProfile && form.allowed_profiles.length > 0) {
        const fallback = executionProfiles?.defaultProfile ?? ''
        if (fallback && !form.allowed_profiles.includes(fallback)) {
          setError(t('admin.agents.defaultProfileNotAllowed', { profile: fallback }))
          return
        }
      }
    }
    if (browserProfilesAvailable) {
      const browserProfile = form.browser_profile.trim()
      if (browserProfile && !form.allowed_browser_profiles.includes(browserProfile)) {
        setError(t('admin.agents.browserProfileNotAllowed'))
        return
      }
      if (!browserProfile && form.allowed_browser_profiles.length > 0) {
        const fallback = executionProfiles?.browserDefaultProfile ?? ''
        if (fallback && !form.allowed_browser_profiles.includes(fallback)) {
          setError(t('admin.agents.defaultProfileNotAllowed', { profile: fallback }))
          return
        }
      }
    }
    setSaving(true)
    setError('')
    try {
      await synthApi.saveAgent({
        id: normalizeAgentId(form.id.trim()),
        display_name: form.display_name,
        description: form.description,
        // `null` — явная очистка override (пункт «По умолчанию»), `undefined`
        // сервер трактует как «не менять». Пустая строка означала бы ни то ни
        // другое — поэтому шлём именно `null`.
        provider: form.provider.trim() || null,
        model: form.model.trim() || null,
        // `null` = сброс в Auto (сервер трактует как «поле не задано»)
        temperature: form.temperature ?? null,
        top_p: form.top_p || undefined,
        top_k: form.top_k || undefined,
        reasoning_level: form.reasoning_level || undefined,
        // ADR-117: «Авто» — поле не отправляется (тир выводится из уровня
        // размышлений). Если у агента тир был сохранён, сброс идёт явным
        // `null` — иначе сервер оставил бы прежнее значение (как у temperature).
        ...(form.effort
          ? { effort: form.effort as AgentSavePayload['effort'] }
          : savedEffort
            ? { effort: null }
            : {}),
        // legacy mode, kept for backward compat — always "simple"
        mode: 'simple',
        // PROP-135 Ф6a: профиль исполнения и потолок разрешённых профилей.
        // `null`/`''` сбрасывают профиль (наследовать проект/инстанс), пустой
        // список — снимает ограничение. Каталог недоступен — поля не
        // отправляются, иначе сохранение затирало бы прежние значения.
        ...(profilesAvailable
          ? {
              executor_profile: form.executor_profile.trim() || null,
              allowed_profiles: form.allowed_profiles,
            }
          : {}),
        // PROP-135 (браузерный контур): второй блок полей — отдельный каталог;
        // недоступен — не отправляем (прежние значения не затираются).
        ...(browserProfilesAvailable
          ? {
              browser_profile: form.browser_profile.trim() || null,
              allowed_browser_profiles: form.allowed_browser_profiles,
            }
          : {}),
        agent_mode: form.agent_mode,
        context_file: form.context_file || undefined,
        capabilities: form.capabilities,
        max_steps: form.max_steps,
        icon: form.icon || undefined,
        color: form.color || undefined,
      })
      setExpanded(null)
      setCreating(false)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.saveError'))
    } finally {
      setSaving(false)
    }
  }

  const handleToggle = async (a: AgentInfo) => {
    try {
      await synthApi.toggleAgent(a.id, !a.enabled)
      await load()
    } catch { /* ignore */ }
  }

  const handleDelete = async (a: AgentInfo) => {
    const label = a.is_builtin ? t('admin.agents.confirmReset', { name: a.display_name }) : t('admin.agents.confirmDelete', { name: a.display_name })
    if (!(await confirm({ title: label, variant: 'danger' }))) return
    try {
      await synthApi.deleteAgent(a.id)
      await load()
    } catch { /* ignore */ }
  }

  const toggleCap = (cap: string) => {
    setForm((f) => ({
      ...f,
      capabilities: f.capabilities.includes(cap)
        ? f.capabilities.filter((c) => c !== cap)
        : [...f.capabilities, cap],
    }))
  }

  const availableModels = (): { name: string; displayName?: string | null }[] => {
    const providerName = form.provider.trim()
    if (!providerName) return []
    // Отключённый администратором провайдер моделей не предлагает, но
    // сохранённое значение остаётся видимым (ниже).
    const provider = providers.find((p) => p.name === providerName)
    const providerSelectable = !provider || isSelectableProvider(provider)
    const providersByName = selectableProvidersByName(providers)
    const names: string[] = []
    if (providerSelectable) {
      for (const m of modelsByProvider[providerName] ?? []) {
        if (names.includes(m.name)) continue
        if (!isSelectableModel({ provider: m.provider || providerName, enabled: m.enabled }, providersByName)) {
          continue
        }
        names.push(m.name)
      }
    }
    // Сохранённая модель могла выпасть из каталога (удалена/отключена/на другой
    // странице) — показываем её всегда, иначе селект выглядел бы пустым, а
    // сохранение молча меняло бы модель. Сопоставление — по паре
    // (provider, name): `id` у вручную созданных моделей произвольный.
    const saved = form.model.trim()
    if (saved && !names.includes(saved)) names.push(saved)
    // Видимое имя (`displayName`) — из каталога провайдера; у сохранённой
    // модели, выпавшей из списка, его может не быть — тогда подпись = `name`.
    const displayOf = (name: string): string | undefined =>
      (modelsByProvider[providerName] ?? []).find((m) => m.name === name)?.displayName
    return names.map((name) => ({ name, displayName: displayOf(name) }))
  }

  /**
   * Опции провайдеров: включённые + **всегда** тот, что сохранён в агенте
   * (провайдер мог быть отключён/удалён): иначе селект показывал бы пустоту, а
   * первое же сохранение молча меняло бы пару.
   */
  const providerOptions = (): string[] => {
    const names = providers.filter((p) => isSelectableProvider(p)).map((p) => p.name)
    const saved = form.provider.trim()
    if (saved && !names.includes(saved)) names.push(saved)
    return names
  }

  // Варианты уровня размышлений: провайдер не выбран → только «не задано»/«отключено»,
  // выбран → плюс уровни, поддерживаемые типом провайдера
  const reasoningOptions = (): string[] => {
    if (!form.provider) return ['', 'none']
    const type = providers.find((p) => p.name === form.provider)?.type
    return Array.from(new Set(['', 'none', ...(REASONING_BY_PROVIDER_TYPE[type ?? ''] ?? [])]))
  }

  const reasoningLabel = (level: string): string =>
    level === ''
      ? t('admin.agents.reasoning.unset')
      : level === 'none'
        ? t('admin.agents.reasoning.none')
        : t(`chat.reasoning.${level}`)

  /**
   * ADR-117: подпись тира усилия. `low|medium|high` — те же подписи, что у
   * уровня размышлений; `xhigh`/`max` — значения протокола (своих уровней
   * размышлений у них нет).
   */
  const effortLabel = (level: string): string =>
    level === 'low' || level === 'medium' || level === 'high'
      ? t(`chat.reasoning.${level}`)
      : level

  const renderForm = () => (
    <div ref={formRef}>
      <SettingsSection title={expanded ? t('admin.agents.edit', { id: form.id }) : t('admin.agents.new')} id="agents-form" tooltip={t('settings.help.agents.section.agents-form')}>
        {/* Пары полей — по смыслу; в ячейке контрол на всю ширину (один
            стандарт высоты с select — ADR-072). */}
        <div className="agents-grid grid grid-cols-1 sm:grid-cols-2 gap-3">
          <TextField
            label={t('admin.agents.id')}
            tooltip={t('settings.help.agents.id')}
            value={form.id}
            onChange={(e) => setForm({ ...form, id: normalizeAgentId(e.target.value) })}
            disabled={!!expanded}
          />
          <TextField
            label={t('admin.agents.displayName')}
            tooltip={t('settings.help.agents.displayName')}
            value={form.display_name}
            onChange={(e) => setForm({ ...form, display_name: e.target.value })}
          />
          <div className="sm:col-span-2">
            <TextField
              label={t('admin.agents.description')}
              tooltip={t('settings.help.agents.description')}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>

          {/* Agent modes (мультиклассы) — тот же вид чипов, что у возможностей */}
          <div className="sm:col-span-2">
            <SettingsField label={t('admin.agents.agentMode')} tooltip={t('settings.help.agents.agentMode')}>
              <div className="flex flex-wrap items-center gap-1 min-w-0">
                {AGENT_MODES.map((m) => {
                  const checked = form.agent_mode.includes(m)
                  return (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={checked}
                      data-testid={`agent-mode-${m}`}
                      onClick={() =>
                        setForm((f) => ({
                          ...f,
                          agent_mode: checked
                            ? f.agent_mode.filter((x) => x !== m)
                            : [...f.agent_mode, m],
                        }))
                      }
                      className={cn(CHIP_CLASS.base, checked ? CHIP_CLASS.on : CHIP_CLASS.off)}
                    >
                      {t(`admin.agents.agentMode.${m}`)}
                    </button>
                  )
                })}
              </div>
            </SettingsField>
          </div>

          {/* Пара «провайдер — модель»: значение модели — имя (`ModelConfig.name`),
              именно оно уходит провайдеру и хранится в сессии. */}
          <SelectField
            label={t('admin.agents.provider')}
            tooltip={t('settings.help.agents.provider')}
            value={form.provider}
            onValueChange={(value) => {
              // Смена провайдера сбрасывает модель и в форме, и в записи
              // (в payload уйдёт `model: null`, см. handleSave).
              setForm({ ...form, provider: value, model: '' })
              void loadProviderModels(value)
            }}
            ariaLabel={t('admin.agents.provider')}
            triggerTestId="agent-provider"
          >
            <SelectContent>
              <SelectItem value="">{t('admin.agents.default_2')}</SelectItem>
              {providerOptions().map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
            </SelectContent>
          </SelectField>

          <SelectField
            label={t('admin.agents.model')}
            tooltip={t('settings.help.agents.model')}
            value={form.model}
            onValueChange={(value) => setForm({ ...form, model: value })}
            ariaLabel={t('admin.agents.model')}
            triggerTestId="agent-model"
          >
            <SelectContent>
              <SelectItem value="">{t('admin.agents.default_2')}</SelectItem>
              {availableModels().map((m) => (
                <SelectItem
                  key={m.name}
                  value={m.name}
                  title={modelHasDistinctDisplayName(m) ? modelTechnicalName(m) : undefined}
                >
                  {modelVisibleName(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </SelectField>

          <SelectField
            label={t('admin.agents.reasoning')}
            tooltip={t('settings.help.agents.reasoning')}
            value={form.reasoning_level}
            onValueChange={(value) => setForm({ ...form, reasoning_level: value })}
            ariaLabel={t('admin.agents.reasoning')}
          >
            <SelectContent>
              {reasoningOptions().map((level) => (
                <SelectItem key={level} value={level}>
                  {reasoningLabel(level)}
                </SelectItem>
              ))}
            </SelectContent>
          </SelectField>

          <SelectField
            label={t('admin.agents.effort')}
            description={t('admin.agents.effortHint')}
            value={form.effort}
            onValueChange={(value) => setForm({ ...form, effort: value })}
            ariaLabel={t('admin.agents.effort')}
            triggerTestId="agent-effort"
          >
            <SelectContent>
              <SelectItem value="">{t('admin.agents.effort.auto')}</SelectItem>
              {EFFORT_LEVELS.map((level) => (
                <SelectItem key={level} value={level}>
                  {effortLabel(level)}
                </SelectItem>
              ))}
            </SelectContent>
          </SelectField>

          <NumberField
            label={t('admin.agents.topP')}
            tooltip={t('settings.help.agents.topP')}
            min={0}
            max={1}
            step={0.01}
            placeholder="0"
            value={form.top_p || ''}
            onChange={(e) => setForm({ ...form, top_p: e.target.value ? parseFloat(e.target.value) : 0 })}
          />

          <NumberField
            label={t('admin.agents.topK')}
            tooltip={t('settings.help.agents.topK')}
            min={0}
            max={1000}
            step={1}
            placeholder="0"
            value={form.top_k || ''}
            onChange={(e) => setForm({ ...form, top_k: e.target.value ? parseInt(e.target.value) : 0 })}
          />

          {/* Max steps — для всех режимов, 0 = без ограничений; в паре с
              контекстным файлом, чтобы не было пустой половины грида. */}
          <NumberField
            label={t('admin.agents.maxSteps')}
            tooltip={t('settings.help.agents.maxSteps')}
            min={0}
            step={1}
            value={form.max_steps}
            suffix={form.max_steps === 0 ? t('admin.agents.unlimited') : undefined}
            onChange={(e) => {
              const v = parseInt(e.target.value)
              setForm({ ...form, max_steps: isNaN(v) ? 0 : v })
            }}
          />

          <SelectField
            label={t('admin.agents.contextFile')}
            tooltip={t('settings.help.agents.contextFile')}
            value={form.context_file}
            onValueChange={(value) => setForm({ ...form, context_file: value })}
            ariaLabel={t('admin.agents.contextFile')}
          >
            <SelectContent>
              <SelectItem value="">{t('admin.agents.autoById')}</SelectItem>
              {contextFiles.map((f) => <SelectItem key={f} value={f}>{f}</SelectItem>)}
            </SelectContent>
          </SelectField>

          {/* Temperature: Auto (дефолт модели) ↔ явное значение.
              Подпись — канонический `SettingsField` (вертикально, тот же размер,
              что у остальных полей), а не строка `text-xs` внутри контрола. */}
          <div className="sm:col-span-2">
            <SettingsField
              label={t('common.temperature')}
              tooltip={t('settings.help.agents.temperature')}
            >
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={form.temperature === undefined}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      // включили Auto — снимаем значение; выключили — стартуем с 0.3
                      temperature: e.target.checked ? undefined : 0.3,
                    })
                  }
                  aria-label={t('admin.agents.temperatureAuto')}
                  data-testid="agent-temperature-auto"
                  className="accent-primary"
                />
                {t('admin.agents.temperatureAuto')}
              </label>
              <SliderField
                ariaLabel={t('common.temperature')}
                fluid
                min={0}
                max={2}
                step={0.05}
                value={form.temperature ?? 0.3}
                disabled={form.temperature === undefined}
                onValueChange={(value) => setForm({ ...form, temperature: value })}
                formatValue={(value) =>
                  form.temperature === undefined
                    ? t('admin.agents.temperatureAutoShort')
                    : value.toFixed(2)
                }
              />
            </SettingsField>
          </div>

          {/* PROP-135 Ф6a: секция «Исполнение» — профиль исполнения и потолок
              разрешённых (exec + браузерный контур). Каталог недоступен
              (`inline`/ошибка) — поля скрыты, сохранение их не трогает.
              ADR-135 (аддендум): пустой список разрешённых = «профилей нет» —
              селект профиля заблокирован. */}
          {(profilesAvailable || browserProfilesAvailable) && (
            <div className="sm:col-span-2 flex flex-col gap-3" data-testid="agent-execution-section">
              <span className="text-xs font-medium text-foreground">{t('admin.agents.executionSection')}</span>
              {profilesAvailable && (
                <>
                  <SelectField
                    label={t('admin.agents.executorProfile')}
                    value={form.executor_profile}
                    onValueChange={(value) => setForm({ ...form, executor_profile: value })}
                    ariaLabel={t('admin.agents.executorProfile')}
                    triggerTestId="agent-executor-profile"
                    disabled={form.allowed_profiles.length === 0}
                  >
                    <SelectContent>
                      <SelectItem value="">{t('admin.agents.executorProfile.inherit')}</SelectItem>
                      {visibleProfileNames().map((name) => (
                        <SelectItem key={name} value={name}>{name}</SelectItem>
                      ))}
                    </SelectContent>
                  </SelectField>

                  <MultiSelectField
                    label={t('admin.agents.allowedProfiles')}
                    values={form.allowed_profiles}
                    options={visibleProfileNames().map((name) => ({ value: name, label: name }))}
                    onChange={(next) => setForm({ ...form, allowed_profiles: next })}
                    emptyText={t('admin.agents.allowedProfilesEmpty')}
                    testIdPrefix="agent-allowed-profiles"
                  />

                  {form.allowed_profiles.length === 0 && (
                    <span className="text-[0.625rem] text-muted-foreground" data-testid="agent-allowed-profiles-empty">
                      {t('admin.agents.allowedProfilesNone')}
                    </span>
                  )}
                </>
              )}
              {browserProfilesAvailable && (
                <>
                  <SelectField
                    label={t('admin.agents.browserProfile')}
                    value={form.browser_profile}
                    onValueChange={(value) => setForm({ ...form, browser_profile: value })}
                    ariaLabel={t('admin.agents.browserProfile')}
                    triggerTestId="agent-browser-profile"
                    disabled={form.allowed_browser_profiles.length === 0}
                  >
                    <SelectContent>
                      <SelectItem value="">{t('admin.agents.browserProfile.inherit')}</SelectItem>
                      {visibleBrowserProfileNames().map((name) => (
                        <SelectItem key={name} value={name}>{name}</SelectItem>
                      ))}
                    </SelectContent>
                  </SelectField>

                  <MultiSelectField
                    label={t('admin.agents.allowedBrowserProfiles')}
                    values={form.allowed_browser_profiles}
                    options={visibleBrowserProfileNames().map((name) => ({ value: name, label: name }))}
                    onChange={(next) => setForm({ ...form, allowed_browser_profiles: next })}
                    emptyText={t('admin.agents.allowedBrowserProfilesEmpty')}
                    testIdPrefix="agent-allowed-browser-profiles"
                  />

                  {form.allowed_browser_profiles.length === 0 && (
                    <span className="text-[0.625rem] text-muted-foreground" data-testid="agent-allowed-browser-profiles-empty">
                      {t('admin.agents.allowedProfilesNone')}
                    </span>
                  )}
                </>
              )}
            </div>
          )}

        </div>

        {/* Capabilities — тот же вид чипов, что у классов агента */}
        <SettingsField label={t('admin.agents.capabilities')} tooltip={t('settings.help.agents.capabilities')}>
          <div className="flex flex-wrap gap-1 min-w-0">
            {CAP_KEYS.map((k) => {
              const active = form.capabilities.includes(k)
              return (
                <button
                  key={k}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleCap(k)}
                  className={cn(CHIP_CLASS.base, active ? CHIP_CLASS.on : CHIP_CLASS.off)}
                >
                  {t(`admin.agents.cap.${k}`)}
                </button>
              )
            })}
          </div>
        </SettingsField>

        {/* Icons */}
        <SettingsField label={t('admin.agents.icon')} tooltip={t('settings.help.agents.icon')}>
          <div className="flex flex-wrap items-center gap-2 mb-2 min-w-0">
            {isIconName(form.icon) && <Icon name={form.icon} className="size-5 shrink-0" />}
            <span className="text-xs text-muted-foreground min-w-0 break-all">{form.icon || t('admin.agents.notSelected')}</span>
            {form.icon && (
              <Button
                variant="ghost"
                onClick={() => setForm({ ...form, icon: '' })}
                className="text-muted-foreground hover:bg-status-error/10 hover:text-status-error"
              >
                {t('admin.agents.reset')}
              </Button>
            )}
          </div>
          <IconPicker value={form.icon || null} onChange={(icon) => setForm({ ...form, icon })} />
        </SettingsField>

        {/* Colors */}
        <SettingsField label={t('admin.agents.color')} tooltip={t('settings.help.agents.color')}>
          <ColorPicker value={form.color || null} onChange={(color) => setForm({ ...form, color })} />
        </SettingsField>

        {/* Ошибка формы — рядом с действиями секции (не абзацем над гридом):
            сюда попадают отказы сервера и клиентские проверки при сохранении. */}
        {error && (
          <p role="alert" className="text-xs text-status-error min-w-0 break-words">{error}</p>
        )}

        <SettingsActions
          onSave={handleSave}
          onReset={handleResetForm}
          onCancel={handleCancel}
          saving={saving}
          isDefault={formMatchesSaved}
          saveLabel={t('admin.agents.save')}
          cancelLabel={t('admin.agents.cancel')}
          resetLabel={t('admin.agents.reset')}
          saveTestId="agent-save"
          cancelTestId="agent-cancel"
          resetTestId="agent-reset"
        />
      </SettingsSection>
    </div>
  )

  return (
    <TooltipProvider>
    <SettingsPanel
      title={t('admin.agents.title')}
      meta={filterMode === 'subagents'
        ? t('admin.agents.filter.subagents_count', { count: filteredAgents.length })
        : t('admin.agents.count', { count: filteredAgents.length })}
      actions={
        <Button onClick={handleCreate}>
          <Icon name="add" className="size-3.5" />{t('admin.agents.add')}
        </Button>
      }
    >
      {defaultAgentInfo && (
        <SettingsSection
          id="agents-default"
          title={t('admin.agents.defaultAgent.title')}
          description={t('admin.agents.defaultAgent.description')}
          tooltip={t('settings.help.agents.section.agents-default')}
        >
          <SelectField
            value={defaultAgentDraft.draft ?? ''}
            onValueChange={(value) => defaultAgentDraft.setDraft(value)}
            ariaLabel={t('admin.agents.defaultAgent.title')}
            items={primaryAgents.map((a) => ({ value: a.id, label: a.display_name }))}
          >
            <SelectContent>
              {primaryAgents.map((a) => (
                <SelectItem key={a.id} value={a.id}>{a.display_name}</SelectItem>
              ))}
            </SelectContent>
          </SelectField>

          <SettingsActions
            onSave={defaultAgentDraft.save}
            onCancel={defaultAgentDraft.revert}
            onReset={handleResetDefaultAgent}
            saving={defaultAgentDraft.saving}
            saveDisabled={!defaultAgentDraft.dirty}
            cancelDisabled={!defaultAgentDraft.dirty}
            isDefault={defaultAgentDraft.isDefault}
            saveTestId="default-agent-save"
            cancelTestId="default-agent-cancel"
            resetTestId="default-agent-reset"
          />
        </SettingsSection>
      )}

      {hasSubOrSystem && (
        <SettingsSection id="agents-filter" tooltip={t('settings.help.agents.section.agents-filter')}>
          <Tabs
            items={FILTER_MODES.map((m) => ({ value: m, label: t(`admin.agents.filter.${m}`) }))}
            value={filterMode}
            onChange={(v) => setFilterMode(v as FilterMode)}
            ariaLabel={t('admin.agents.title')}
          />
        </SettingsSection>
      )}

      {/* Ошибка вне формы: например, не удалось прочитать настройки агента для
          «Изменить» — форма тогда не открывается, а причина должна быть видна. */}
      {!creating && !expanded && error && (
        <SettingsSection id="agents-error">
          <p role="alert" className="text-xs text-status-error min-w-0 break-words">{error}</p>
        </SettingsSection>
      )}

      {(creating || expanded) && renderForm()}

      {loading ? (
        <div className="agents-grid grid grid-cols-1 sm:grid-cols-2 gap-3">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="bg-background rounded-lg border p-4 animate-pulse">
              <div className="h-4 bg-muted rounded w-24" />
            </div>
          ))}
        </div>
      ) : (
        <SettingsSection id="agents-list">
          <div className="agents-grid grid grid-cols-1 sm:grid-cols-2 gap-3">
            {filteredAgents.map((a) => (
              <SettingsItem key={a.id} className={cn('space-y-3', !a.enabled && 'opacity-50')}>
                <div className="flex items-start justify-between gap-2 min-w-0">
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    <Icon name={isIconName(a.icon) ? a.icon : 'robot-2'} className="size-4 shrink-0 mt-0.5" style={a.color ? { color: `var(${a.color})` } : undefined} />
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-sm break-words">{a.display_name}</span>
                      <code className="block text-[0.625rem] text-muted-foreground break-all">{a.id}</code>
                    </div>
                  </div>
                  <div className="ml-1 shrink-0">
                    <Toggle enabled={a.enabled} onToggle={() => handleToggle(a)} />
                  </div>
                </div>

                {/* Badges row */}
                <div className="flex flex-wrap gap-1 min-w-0">
                  {(!a.agent_mode || a.agent_mode.includes('primary')) && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-secondary text-secondary-foreground">
                      {t('admin.agents.agentMode.primary')}
                    </span>
                  )}
                  {a.agent_mode?.includes('subagent') && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-status-success/10 text-status-success">
                      {t('admin.agents.agentMode.subagent')}
                    </span>
                  )}
                  {a.agent_mode?.includes('system') && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-status-info/10 text-status-info">
                      {t('admin.agents.system')}
                    </span>
                  )}
                  {a.provider && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-secondary text-secondary-foreground">{a.provider}</span>
                  )}
                  {a.model && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-secondary text-secondary-foreground">{a.model}</span>
                  )}
                  {a.context_file && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-status-warning/15 text-status-warning">{a.context_file}</span>
                  )}
                  {a.is_builtin && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-muted text-muted-foreground">{t('admin.agents.builtin')}</span>
                  )}
                  {a.is_builtin && a.is_overridden && (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-status-warning/15 text-status-warning">{t('admin.agents.modified')}</span>
                  )}
                </div>

                {/* Capabilities */}
                <div className="flex flex-wrap gap-1 min-w-0">
                  {a.capabilities.slice(0, 6).map((c) => (
                    <span key={c} className="px-1.5 py-0.5 rounded text-[0.625rem] bg-secondary text-secondary-foreground">
                      {t(`admin.agents.cap.${c}`)}
                    </span>
                  ))}
                  {a.capabilities.length > 6 && (
                    <span className="text-[0.625rem] text-muted-foreground">+{a.capabilities.length - 6}</span>
                  )}
                  {a.capabilities.length === 0 && (
                    <span className="text-[0.625rem] text-muted-foreground">{t('admin.agents.noCapabilities')}</span>
                  )}
                </div>

                {/* Agent steps info */}
                <div className="flex flex-wrap gap-1 min-w-0">
                  {a.max_steps === 0 || a.max_steps == null ? (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-status-success/10 text-status-success">
                      {t('admin.agents.stepsCount')}: {t('admin.agents.unlimited')}
                    </span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded text-[0.625rem] bg-secondary text-secondary-foreground">
                      {t('admin.agents.stepsCount')}: ≤{a.max_steps}
                    </span>
                  )}
                </div>

                {/* Actions */}
                <div className="flex flex-wrap gap-1 min-w-0">
                  <Button variant="ghost" onClick={() => handleEdit(a)}>{t('common.edit')}</Button>
                  <Button
                    variant="ghost"
                    onClick={() => handleDelete(a)}
                    className="text-muted-foreground hover:bg-status-error/10 hover:text-status-error"
                  >
                    {a.is_builtin ? t('admin.agents.reset') : t('common.delete')}
                  </Button>
                </div>
              </SettingsItem>
            ))}
          </div>
        </SettingsSection>
      )}

      {/* ADR-076: реестр SSH-ключей per-agent (в разделе «Агенты») */}
      <SshKeysSettings />
    </SettingsPanel>
    </TooltipProvider>
  )
}
