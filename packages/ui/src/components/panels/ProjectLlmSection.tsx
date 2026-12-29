// п.13: секция «Модели и агенты» панели проекта.
//
// Что настраивается (`project.llm`):
// - `defaultAgent` / `defaultModel` / `defaultReasoningLevel` / `defaultMode` —
//   дефолты для **новых** сессий проекта (приоритет при создании: явный запрос >
//   дефолт проекта > дефолт инстанса/движка);
// - `allowedAgents` / `allowedModels` — allowlist проекта: непустой список
//   разрешает только эти значения (`403 AGENT_FORBIDDEN`/`MODEL_FORBIDDEN` при
//   нарушении), пустой/отсутствующий — «ограничения нет».
//
// Каталоги читаются **без** проектного контекста:
// - агенты — `GET /agents/all` (админ-витрина реестра; `GET /agents` сузился бы
//   до уже сохранённого allowlist, и внести в список нового агента было бы
//   нельзя);
// - модели — полный каталог (`useCatalogModels`, без `?project_id=`) — по той
//   же причине: настраивать allowlist по его же пересечению бессмысленно.
//
// Контролы умолчаний — **те же**, что в области ввода (управляемый режим
// `ModelSelector`/`AgentModeSelector`/`ReasoningLevelSelector`/`PlanActModeToggle`),
// чтобы настройка проекта выглядела и работала так же, как выбор в чате.
//
// Запись — единственная секция тела `PATCH /projects/:id` (`llm`), как у
// `executor`/`access`: чужие поля проекта не отправляются. Сервер мержит секцию
// поверх текущей: `null` снимает дефолт, `[]` — «ограничения нет». Поле `llm`
// **целиком** `null` сервер не принимает (схема ждёт объект), поэтому «сброс
// секции» — это пустые значения внутри неё.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReasoningLevel, SessionMode } from '@itphx/synth-shared/types'

import { MultiSelectField, SettingsField } from '@/components/ui/settings'
import { AgentModeSelector } from '@/components/chat/AgentModeSelector'
import { ModelSelector } from '@/components/chat/ModelSelector'
import { PlanActModeToggle } from '@/components/chat/PlanActModeToggle'
import { ReasoningLevelSelector } from '@/components/chat/ReasoningLevelSelector'
import { useCatalogModels } from '@/hooks/useCatalogModels'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { useI18n } from '@/lib/i18n'
import { synthApi, type AgentInfo, type ProjectData } from '@/lib/api/synthApi'
import type { ProjectLlmPair, ProjectLlmUpdate } from '@/lib/api/projects'
import { useProvidersStore } from '@/stores/providersStore'
import { useAgentsStore } from '@/stores/agentsStore'

/** Ключ `paired`-пары для сравнения/дедупа: `provider/model`. */
function pairKey(pair: ProjectLlmPair): string {
  return `${pair.provider}/${pair.model}`
}

/** Пустая секция — «дефолт инстанса, ограничений нет». */
interface LlmDraft {
  defaultAgent: string
  defaultModel: ProjectLlmPair | null
  /** Уровень размышлений по умолчанию (`''` — не задано, как у модели). */
  defaultReasoningLevel: ReasoningLevel | ''
  /** Режим сессии по умолчанию (`''` — не задано, наследовать — `act`). */
  defaultMode: SessionMode | ''
  allowedAgents: string[]
  allowedModels: ProjectLlmPair[]
}

function draftOf(llm: ProjectData['llm']): LlmDraft {
  return {
    defaultAgent: llm?.defaultAgent ?? '',
    defaultModel: llm?.defaultModel
      ? { provider: llm.defaultModel.provider, model: llm.defaultModel.model }
      : null,
    defaultReasoningLevel: llm?.defaultReasoningLevel ?? '',
    defaultMode: llm?.defaultMode ?? '',
    allowedAgents: [...(llm?.allowedAgents ?? [])],
    allowedModels: (llm?.allowedModels ?? []).map((pair) => ({
      provider: pair.provider,
      model: pair.model,
    })),
  }
}

/** Окно автосохранения секции (мс), как у остальных настроек панели. */
const PROJECT_LLM_AUTOSAVE_DEBOUNCE_MS = 500

/** Стабильный ключ черновика (тело `llm` с отсортированными списками). */
function llmDraftKey(draft: LlmDraft): string {
  const body = projectLlmBody(draft)
  return JSON.stringify([
    body.defaultAgent ?? '',
    body.defaultModel ? pairKey(body.defaultModel) : '',
    body.defaultReasoningLevel ?? '',
    body.defaultMode ?? '',
    [...(body.allowedAgents ?? [])].sort(),
    (body.allowedModels ?? []).map(pairKey).sort(),
  ])
}

/**
 * Тело `llm` из черновика.
 *
 * Дефолт **включается** в непустой allowlist: проект не должен сам себе
 * противоречить (сервер отвечает `400`), а «выбрал дефолт — значит разрешил»
 * — единственное осмысленное прочтение. Пустой список уходит как `[]` —
 * явное «ограничения нет» (отсутствие поля означало бы «не менять»).
 */
export function projectLlmBody(draft: LlmDraft): ProjectLlmUpdate {
  const allowedAgents = [...new Set(draft.allowedAgents.filter(Boolean))]
  if (draft.defaultAgent && allowedAgents.length > 0 && !allowedAgents.includes(draft.defaultAgent)) {
    allowedAgents.push(draft.defaultAgent)
  }
  const allowedModels: ProjectLlmPair[] = []
  const seen = new Set<string>()
  for (const pair of draft.allowedModels) {
    const key = pairKey(pair)
    if (!pair.provider || !pair.model || seen.has(key)) continue
    seen.add(key)
    allowedModels.push({ provider: pair.provider, model: pair.model })
  }
  if (draft.defaultModel) {
    const key = pairKey(draft.defaultModel)
    if (allowedModels.length > 0 && !seen.has(key)) {
      allowedModels.push({ ...draft.defaultModel })
    }
  }
  return {
    defaultAgent: draft.defaultAgent || null,
    defaultModel: draft.defaultModel
      ? { provider: draft.defaultModel.provider, model: draft.defaultModel.model }
      : null,
    defaultReasoningLevel: draft.defaultReasoningLevel || null,
    defaultMode: draft.defaultMode || null,
    allowedAgents,
    allowedModels,
  }
}

/**
 * Строки ошибки сохранения.
 *
 * Сервер отвечает `400 VALIDATION_ERROR` с `error.message` (проверки каталога и
 * самосогласованности дефолта); если в `details` есть путь (`path`/`issues[]`/
 * `{<поле>: <текст>}`), показываем построчно — человеку важно знать, **какое**
 * поле отвергнуто, а не только «не сохранилось». Неизвестная форма `details`
 * даёт одну строку с текстом ошибки.
 */
export interface LlmErrorLine {
  /** Путь поля (`llm.allowedModels`) либо пустая строка. */
  path: string
  message: string
}

function detailMessages(details: unknown): LlmErrorLine[] {
  if (!details) return []
  const fromEntry = (entry: unknown): LlmErrorLine | null => {
    if (typeof entry === 'string') return entry.trim() ? { path: '', message: entry } : null
    if (!entry || typeof entry !== 'object') return null
    const body = entry as Record<string, unknown>
    const message =
      typeof body.message === 'string'
        ? body.message
        : typeof body.error === 'string'
          ? body.error
          : ''
    const rawPath = body.path ?? body.field
    const path = Array.isArray(rawPath)
      ? rawPath.map(String).join('.')
      : typeof rawPath === 'string'
        ? rawPath
        : ''
    if (!message && !path) return null
    return { path, message }
  }

  if (Array.isArray(details)) {
    return details.map(fromEntry).filter((line): line is LlmErrorLine => line !== null)
  }
  if (typeof details === 'object') {
    const body = details as Record<string, unknown>
    const issues = body.issues ?? body.errors ?? body.paths
    if (Array.isArray(issues)) {
      const lines = issues.map(fromEntry).filter((line): line is LlmErrorLine => line !== null)
      if (lines.length > 0) return lines
    }
    // `{ <поле>: '<текст>' }` — построчно, путь = имя ключа.
    const lines: LlmErrorLine[] = []
    for (const [path, value] of Object.entries(body)) {
      if (typeof value !== 'string' || !value.trim()) continue
      lines.push({ path, message: value })
    }
    if (lines.length > 0) return lines
  }
  return []
}

/** Строки ошибки сохранения секции (пусто — ошибки нет/нечего показать). */
export function projectLlmErrorLines(error: unknown): LlmErrorLine[] {
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown } | null)?.message === 'string'
        ? String((error as { message: string }).message)
        : ''
  const details = (error as { details?: unknown } | null)?.details
  const fromDetails = detailMessages(details)
  if (fromDetails.length > 0) return fromDetails
  return message ? [{ path: '', message }] : []
}

/** Сколько моделей показывать в мультисписке без поиска (защита от «полотна»). */
const ALLOWED_MODELS_PREVIEW = 40

export interface ProjectLlmBlockProps {
  project: ProjectData
  /** Право менять секцию (owner/LEAD/ADMIN — как у workspace/MCP/executor). */
  canManage: boolean
  sessionId?: string
  onUpdated: (updated: ProjectData) => void
}

/**
 * Секция «Модели и агенты» панели проекта.
 *
 * Сохранение — автосейв с debounce (`PROJECT_LLM_AUTOSAVE_DEBOUNCE_MS`): в тело
 * `PATCH /projects/:id` уходит **только** секция `llm` целиком, а `null` снимает
 * соответствующее умолчание; ошибки сервера показываются построчно в секции.
 */
export function ProjectLlmBlock({ project, canManage, sessionId, onUpdated }: ProjectLlmBlockProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const { run, isPending } = usePanelSettingSave({ sessionId })
  const busy = isPending('project-llm')

  const configured = project.llm ?? null
  const [draft, setDraft] = useState<LlmDraft>(() => draftOf(configured))
  /** Последнее сохранённое состояние — база для «грязности» и отката. */
  const savedRef = useRef<LlmDraft>(draftOf(configured))
  const draftRef = useRef<LlmDraft>(draft)
  draftRef.current = draft
  const editKey = llmDraftKey(draft)
  const savedKeyRef = useRef(llmDraftKey(draftOf(configured)))
  const [errorLines, setErrorLines] = useState<LlmErrorLine[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [search, setSearch] = useState('')

  // Серверное состояние изменилось (другой клиент, `project.updated`, ответ
  // на нашу же запись) — черновик следует за ним, только если нет
  // незавершённых локальных правок: иначе ответ затёр бы новое изменение.
  useEffect(() => {
    if (llmDraftKey(draftRef.current) !== savedKeyRef.current) return
    const next = draftOf(configured)
    savedRef.current = next
    savedKeyRef.current = llmDraftKey(next)
    setDraft(next)
    setErrorLines([])
  }, [configured])

  // Каталог агентов — `GET /agents/all` (не сужается проектным allowlist).
  const agentsRevision = useAgentsRevision()
  useEffect(() => {
    let cancelled = false
    // Вызов обёрнут в async-IIFE: синхронный бросок (например, отсутствующий
    // метод API) не должен вылетать из эффекта и валить дерево — он попадает
    // в тот же обработчик, что и отказ промиса.
    void (async () => {
      try {
        const response = await synthApi.getAllAgents()
        if (cancelled) return
        setAgents(response.agents)
      } catch {
        // Каталог недоступен — селект покажет сохранённое значение (id), списки
        // ограничений останутся с сохранёнными парами; панель не ломается.
        if (!cancelled) setAgents([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [agentsRevision])

  // Каталог моделей — общий (`useCatalogModels`), провайдеры — из стора
  // (`ReasoningLevelSelector` берёт из них тип провайдера для набора уровней).
  const catalogModels = useCatalogModels()
  const providers = useProvidersStore((s) => s.providers)
  const loadProviders = useProvidersStore((s) => s.loadProviders)
  useEffect(() => {
    if (providers.length === 0) void loadProviders()
  }, [providers.length, loadProviders])

  const agentsById = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents])
  const agentLabel = useCallback(
    (id: string): string => {
      const agent = agentsById.get(id)
      if (!agent) return id
      return agent.display_name || agent.id
    },
    [agentsById],
  )

  /**
   * Опции «разрешённых агентов» — весь реестр плюс сохранённые значения (агента
   * могли удалить/выключить: тогда снять его из списка иначе было бы нельзя).
   */
  const agentOptions = useMemo(() => {
    const ids: string[] = []
    const push = (id: string | undefined): void => {
      const value = (id ?? '').trim()
      if (!value || ids.includes(value)) return
      ids.push(value)
    }
    for (const agent of agents) push(agent.id)
    push(savedRef.current.defaultAgent)
    for (const id of savedRef.current.allowedAgents) push(id)
    push(configured?.defaultAgent)
    for (const id of configured?.allowedAgents ?? []) push(id)
    return ids.map((id) => ({ value: id, label: agentLabel(id) }))
  }, [agents, agentLabel, configured])

  /** Модели из каталога + сохранённые пары вне каталога (их нужно уметь снять). */
  const modelOptions = useMemo(() => {
    const list: Array<ProjectLlmPair & { inCatalog: boolean }> = []
    const seen = new Set<string>()
    const push = (pair: ProjectLlmPair, inCatalog: boolean): void => {
      const key = pairKey(pair)
      if (!pair.provider || !pair.model || seen.has(key)) return
      seen.add(key)
      list.push({ ...pair, inCatalog })
    }
    for (const model of catalogModels) {
      if (model.enabled === false) continue
      push({ provider: model.provider, model: model.name }, true)
    }
    for (const pair of configured?.allowedModels ?? []) push(pair, false)
    for (const pair of draft.allowedModels) push(pair, false)
    if (configured?.defaultModel) push(configured.defaultModel, false)
    if (draft.defaultModel) push(draft.defaultModel, false)
    return list.sort((a, b) => pairKey(a).localeCompare(pairKey(b)))
  }, [catalogModels, configured, draft.allowedModels, draft.defaultModel])

  const searchedModels = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return modelOptions.slice(0, ALLOWED_MODELS_PREVIEW * 5)
    return modelOptions.filter((pair) => pairKey(pair).toLowerCase().includes(query))
  }, [modelOptions, search])

  const toggleAllowedModel = (pair: ProjectLlmPair): void => {
    const key = pairKey(pair)
    setDraft((prev) => {
      const has = prev.allowedModels.some((item) => pairKey(item) === key)
      return {
        ...prev,
        allowedModels: has
          ? prev.allowedModels.filter((item) => pairKey(item) !== key)
          : [...prev.allowedModels, { provider: pair.provider, model: pair.model }],
      }
    })
  }

  /** Автосохранение секции: в тело уходит **только** `llm`. */
  const persistLlm = async (): Promise<void> => {
    // PROP-154: без права управления (в т.ч. архивный проект) в PATCH не уходим.
    if (!canManage) return
    const next = draftRef.current
    const key = llmDraftKey(next)
    if (key === savedKeyRef.current) return
    setErrorLines([])
    await run({
      key: 'project-llm',
      run: () => synthApi.updateProject(project.id, { llm: projectLlmBody(next) }),
      // Ошибку показываем построчно в самой секции (`role="alert"`) — тост
      // «не удалось сохранить» дублировал бы её и терял путь поля.
      silentError: true,
      onSuccess: (savedProject) => {
        const server = draftOf(savedProject.llm)
        savedRef.current = server
        savedKeyRef.current = llmDraftKey(server)
        // Если пользователь не успел изменить черновик ещё раз — применяем
        // серверную (нормализованную) версию.
        if (llmDraftKey(draftRef.current) === key) setDraft(server)
        onUpdated(savedProject)
      },
      onError: (err) => {
        const lines = projectLlmErrorLines(err)
        setErrorLines(lines)
        notify({
          text: t('projectTab.llm.saveFailed'),
          type: 'error',
          category: 'error',
          sessionId,
        })
      },
    })
  }

  useEffect(() => {
    if (!canManage || editKey === savedKeyRef.current) return
    const timer = setTimeout(() => {
      void persistLlm()
    }, PROJECT_LLM_AUTOSAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [editKey, canManage])

  /** Уровень размышлений по умолчанию (подпись read-only вида). */
  const reasoningLabel = (level: ReasoningLevel | undefined): string =>
    level ? t(`chat.reasoning.${level}`) : t('projectTab.llm.notSet')
  /** Режим сессии по умолчанию (подпись read-only вида). */
  const modeLabel = (mode: SessionMode | undefined): string =>
    mode ? t(`chat.mode.${mode}`) : t('projectTab.llm.notSet')

  if (!canManage) {
    // Read-only вид: значения видны (человек понимает, почему селекты в чате
    // узкие), но контролов нет — менять секцию может владелец/LEAD/ADMIN.
    return (
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="project-llm">
        <ReadonlyRow
          label={t('projectTab.llm.defaultAgent')}
          value={configured?.defaultAgent ? agentLabel(configured.defaultAgent) : t('projectTab.llm.notSet')}
        />
        <ReadonlyRow
          label={t('projectTab.llm.defaultModel')}
          value={
            configured?.defaultModel
              ? pairKey(configured.defaultModel)
              : t('projectTab.llm.notSet')
          }
          mono={!!configured?.defaultModel}
        />
        <ReadonlyRow
          label={t('projectTab.llm.defaultReasoningLevel')}
          value={reasoningLabel(configured?.defaultReasoningLevel)}
        />
        <ReadonlyRow
          label={t('projectTab.llm.defaultMode')}
          value={modeLabel(configured?.defaultMode)}
        />
        <ReadonlyRow
          label={t('projectTab.llm.allowedAgents')}
          value={
            configured?.allowedAgents && configured.allowedAgents.length > 0
              ? configured.allowedAgents.map(agentLabel).join(', ')
              : t('projectTab.llm.noLimits')
          }
        />
        <ReadonlyRow
          label={t('projectTab.llm.allowedModels')}
          value={
            configured?.allowedModels && configured.allowedModels.length > 0
              ? configured.allowedModels.map(pairKey).join(', ')
              : t('projectTab.llm.noLimits')
          }
          mono={!!configured?.allowedModels && configured.allowedModels.length > 0}
        />
        <div className="text-[0.625rem] text-muted-foreground/70" data-testid="project-llm-readonly">
          {t('projectTab.llm.readOnly')}
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="project-llm">
      {/* Агент по умолчанию: тот же селектор, что в области ввода; пусто — дефолт инстанса. */}
      <SettingsField
        label={t('projectTab.llm.defaultAgent')}
        tooltip={t('projectTab.llm.defaultAgentHint')}
      >
        <div className="flex min-w-0 items-center" data-testid="project-llm-default-agent-row">
          <AgentModeSelector
            value={draft.defaultAgent || null}
            onChange={(value) => setDraft((prev) => ({ ...prev, defaultAgent: value ?? '' }))}
            agentsScope="instance"
            allowClear
            placeholder={t('projectTab.llm.notSet')}
            ariaLabel={t('projectTab.llm.defaultAgent')}
            testId="project-llm-default-agent"
            disabled={busy}
          />
        </div>
      </SettingsField>

      {/* Модель по умолчанию: селектор композера без проектного контекста
          (полный каталог инстанса — чтобы выбрать модель вне текущего allowlist). */}
      <SettingsField
        label={t('projectTab.llm.defaultModel')}
        tooltip={t('projectTab.llm.defaultModelHint')}
      >
        <div className="flex min-w-0 items-center" data-testid="project-llm-default-model-row">
          <ModelSelector
            value={draft.defaultModel}
            onChange={(value) => setDraft((prev) => ({ ...prev, defaultModel: value }))}
            allowClear
            placeholder={t('projectTab.llm.modelNotSet')}
            ariaLabel={t('projectTab.llm.defaultModel')}
            testId="project-llm-default-model"
            disabled={busy}
          />
        </div>
      </SettingsField>

      {/* Уровень размышлений по умолчанию: набор уровней — по типу провайдера
          выбранной модели (не задан — глобальный выбор провайдера). */}
      <SettingsField
        label={t('projectTab.llm.defaultReasoningLevel')}
        tooltip={t('projectTab.llm.defaultReasoningLevelHint')}
      >
        <div className="flex min-w-0 items-center" data-testid="project-llm-default-reasoning-level">
          <ReasoningLevelSelector
            value={draft.defaultReasoningLevel || null}
            onChange={(value) =>
              setDraft((prev) => ({ ...prev, defaultReasoningLevel: value ?? '' }))
            }
            providerName={draft.defaultModel?.provider}
            allowClear
            disabled={busy}
          />
        </div>
      </SettingsField>

      {/* Режим сессии по умолчанию: все три значения (plan/act/yolo). */}
      <SettingsField
        label={t('projectTab.llm.defaultMode')}
        tooltip={t('projectTab.llm.defaultModeHint')}
      >
        <div className="flex min-w-0 items-center" data-testid="project-llm-default-mode">
          <PlanActModeToggle
            value={draft.defaultMode || null}
            onChange={(value) => setDraft((prev) => ({ ...prev, defaultMode: value ?? '' }))}
            allowClear
            disabled={busy}
          />
        </div>
      </SettingsField>

      {/* Разрешённые агенты: пусто — без ограничения. */}
      <MultiSelectField
        label={t('projectTab.llm.allowedAgents')}
        description={t('projectTab.llm.allowedAgentsHint')}
        values={draft.allowedAgents}
        options={agentOptions}
        emptyText={t('projectTab.llm.noLimits')}
        disabled={busy}
        testIdPrefix="project-llm-allowed-agent"
        onChange={(values) => setDraft((prev) => ({ ...prev, allowedAgents: values }))}
      />

      {/* Разрешённые модели: мультивыбор пар с поиском. */}
      <div className="flex min-w-0 flex-col gap-1.5" data-testid="project-llm-allowed-models">
        <span className="text-sm text-muted-foreground min-w-0 break-words">
          {t('projectTab.llm.allowedModels')}
        </span>
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t('projectTab.llm.searchModels')}
          aria-label={t('projectTab.llm.searchModels')}
          disabled={busy}
          data-testid="project-llm-models-search"
          className="w-full min-w-0 rounded-md border border-border bg-input px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
        />
        {searchedModels.length === 0 ? (
          <span className="text-xs text-muted-foreground" data-testid="project-llm-models-empty">
            {t('projectTab.llm.noModelsFound')}
          </span>
        ) : (
          <div
            role="group"
            aria-label={t('projectTab.llm.allowedModels')}
            className="flex max-h-48 min-w-0 flex-col gap-1 overflow-y-auto rounded-md border border-border/60 p-1.5"
            data-testid="project-llm-models-list"
          >
            {searchedModels.map((pair) => {
              const key = pairKey(pair)
              const checked = draft.allowedModels.some((item) => pairKey(item) === key)
              return (
                <label
                  key={key}
                  className="flex min-w-0 items-center gap-1.5 text-xs text-foreground"
                  data-testid={`project-llm-model-${key.replace(/[/:#]/g, '-')}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleAllowedModel(pair)}
                    disabled={busy}
                  />
                  <span className="min-w-0 truncate font-mono">{key}</span>
                  {!pair.inCatalog && (
                    <span className="shrink-0 text-[0.625rem] text-muted-foreground/70">
                      {t('projectTab.llm.notInCatalog')}
                    </span>
                  )}
                </label>
              )
            })}
          </div>
        )}
        <span className="text-xs text-muted-foreground min-w-0 break-words">
          {draft.allowedModels.length === 0
            ? t('projectTab.llm.noLimits')
            : t('projectTab.llm.allowedModelsSelected', { count: String(draft.allowedModels.length) })}
        </span>
        <span className="text-[0.625rem] text-muted-foreground/60">
          {t('projectTab.llm.allowedModelsHint')}
        </span>
      </div>

      {/* Подсказка о самосогласованности: дефолт входит в allowlist при сохранении. */}
      <div className="text-[0.625rem] text-muted-foreground/60" data-testid="project-llm-consistency-hint">
        {t('projectTab.llm.defaultInAllowlistHint')}
      </div>

      {/* Ошибки сервера — построчно, с путём поля (если он есть в `details`). */}
      {errorLines.length > 0 && (
        <div
          role="alert"
          aria-live="assertive"
          data-testid="project-llm-error"
          className="flex min-w-0 flex-col gap-0.5 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1.5 text-xs text-destructive"
        >
          {errorLines.map((line, index) => (
            <div key={`${line.path}-${index}`} className="min-w-0 break-words">
              {line.path && <span className="font-mono">{line.path}: </span>}
              {line.message || t('projectTab.llm.saveFailed')}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** Строка read-only вида: подпись слева, значение справа. */
function ReadonlyRow({
  label,
  value,
  mono = false,
}: {
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2 text-xs">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className={`min-w-0 break-words text-right text-foreground${mono ? ' font-mono' : ''}`}>
        {value}
      </span>
    </div>
  )
}

/**
 * Счётчик изменений реестра агентов (`agents.updated`).
 *
 * Секция перечитывает `GET /agents/all` по нему: агента могли добавить или
 * переименовать в другом клиенте/тулом из чата, и снимок состава устарел бы.
 * LLM-скоуп проекта меняется событием `project.updated` — панель и так
 * перечитывает проект, отдельного сигнала здесь не нужно.
 */
function useAgentsRevision(): number {
  return useAgentsStore((s) => s.revision)
}
