// п.13: секция «Модели и агенты» панели проекта.
//
// Что настраивается (`project.llm`):
// - `defaultAgent` / `defaultModel` — дефолты для **новых** сессий проекта
//   (приоритет при создании: явный запрос > дефолт проекта > дефолт инстанса);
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
// Запись — единственная секция тела `PATCH /projects/:id` (`llm`), как у
// `executor`/`access`: чужие поля проекта не отправляются. Сервер мержит секцию
// поверх текущей: `null` снимает дефолт, `[]` — «ограничения нет». Поле `llm`
// **целиком** `null` сервер не принимает (схема ждёт объект), поэтому «сброс
// секции» — это четыре пустых значения.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Icon } from '@/components/icon/Icon'
import { MultiSelectField, ModelPairSelect, SelectField } from '@/components/ui/settings'
import { SelectContent, SelectItem } from '@/components/ui/select'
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
  allowedAgents: string[]
  allowedModels: ProjectLlmPair[]
}

function draftOf(llm: ProjectData['llm']): LlmDraft {
  return {
    defaultAgent: llm?.defaultAgent ?? '',
    defaultModel: llm?.defaultModel
      ? { provider: llm.defaultModel.provider, model: llm.defaultModel.model }
      : null,
    allowedAgents: [...(llm?.allowedAgents ?? [])],
    allowedModels: (llm?.allowedModels ?? []).map((pair) => ({
      provider: pair.provider,
      model: pair.model,
    })),
  }
}

/** Черновик «пустой» (секция снята). */
function emptyDraft(): LlmDraft {
  return { defaultAgent: '', defaultModel: null, allowedAgents: [], allowedModels: [] }
}

/** Сравнимы ли два черновика (порядок списков не важен). */
function sameDraft(a: LlmDraft, b: LlmDraft): boolean {
  if (a.defaultAgent !== b.defaultAgent) return false
  const aPair = a.defaultModel ? pairKey(a.defaultModel) : ''
  const bPair = b.defaultModel ? pairKey(b.defaultModel) : ''
  if (aPair !== bPair) return false
  const norm = (list: string[]): string => [...list].sort().join('\u0000')
  if (norm(a.allowedAgents) !== norm(b.allowedAgents)) return false
  return norm(a.allowedModels.map(pairKey)) === norm(b.allowedModels.map(pairKey))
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
 * Сохранение явное (кнопка), а не автосохранение: allowlist собирается из
 * нескольких списков, и отправлять его на каждый клик значит получить
 * десяток противоречивых состояний (сервер отверг бы промежуточные `400`).
 */
export function ProjectLlmBlock({ project, canManage, sessionId, onUpdated }: ProjectLlmBlockProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const { run, isPending } = usePanelSettingSave({ sessionId })

  const configured = project.llm ?? null
  const [draft, setDraft] = useState<LlmDraft>(() => draftOf(configured))
  /** Последнее сохранённое состояние — база для «грязности» и отката. */
  const savedRef = useRef<LlmDraft>(draftOf(configured))
  const [errorLines, setErrorLines] = useState<LlmErrorLine[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [search, setSearch] = useState('')

  // Серверное состояние изменилось (сохранение, другой клиент, `project.updated`)
  // — черновик следует за ним: «залипших» правок не остаётся.
  useEffect(() => {
    const next = draftOf(configured)
    savedRef.current = next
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

  // Каталог моделей — общий (`useCatalogModels`), провайдеры — из стора.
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

  /** Модели выбранного провайдера (каскад «провайдер → модель»). */
  const providerNames = useMemo(() => {
    const names: string[] = []
    const push = (name: string | undefined): void => {
      const value = (name ?? '').trim()
      if (!value || names.includes(value)) return
      names.push(value)
    }
    for (const provider of providers) push(provider.name)
    for (const model of catalogModels) push(model.provider)
    if (draft.defaultModel) push(draft.defaultModel.provider)
    if (configured?.defaultModel) push(configured.defaultModel.provider)
    return names
  }, [providers, catalogModels, draft.defaultModel, configured])

  const modelsOfProvider = useMemo(() => {
    const provider = draft.defaultModel?.provider ?? ''
    const list: Array<{ name: string; provider?: string; enabled?: boolean }> = []
    for (const model of catalogModels) {
      if (provider && model.provider !== provider) continue
      list.push({ name: model.name, provider: model.provider, enabled: model.enabled })
    }
    const current = draft.defaultModel
    if (current && !list.some((item) => item.name === current.model)) {
      list.push({ name: current.model, provider: current.provider, enabled: true })
    }
    return list
  }, [catalogModels, draft.defaultModel])

  const searchedModels = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return modelOptions.slice(0, ALLOWED_MODELS_PREVIEW * 5)
    return modelOptions.filter((pair) => pairKey(pair).toLowerCase().includes(query))
  }, [modelOptions, search])

  const saved = savedRef.current
  const dirty = !sameDraft(draft, saved)
  const sectionEmpty = sameDraft(saved, emptyDraft())
  const busy = isPending('project-llm')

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

  /** Сохранение секции: в тело уходит **только** `llm`. */
  const handleSave = async (): Promise<void> => {
    const body = projectLlmBody(draft)
    setErrorLines([])
    await run({
      key: 'project-llm',
      run: () => synthApi.updateProject(project.id, { llm: body }),
      // Ошибку показываем построчно в самой секции (`role="alert"`) — тост
      // «не удалось сохранить» дублировал бы её и терял путь поля.
      silentError: true,
      onSuccess: (project) => {
        savedRef.current = draftOf(project.llm)
        setDraft(draftOf(project.llm))
        onUpdated(project)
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

  /** «Сбросить»: значения формы возвращаются к сохранённым (данные не чистятся). */
  const handleRevert = (): void => {
    setDraft(draftOf(configured))
    setErrorLines([])
  }

  /**
   * «Снять ограничения»: секция снимается целиком (`defaultAgent`/`defaultModel`
   * → `null`, списки → `[]`). Поле `llm: null` схема сервера не принимает,
   * поэтому сброс выражается пустыми значениями.
   */
  const handleClearSection = async (): Promise<void> => {
    setErrorLines([])
    await run({
      key: 'project-llm',
      run: () => synthApi.updateProject(project.id, { llm: projectLlmBody(emptyDraft()) }),
      silentError: true,
      onSuccess: (project) => {
        savedRef.current = draftOf(project.llm)
        setDraft(draftOf(project.llm))
        onUpdated(project)
      },
      onError: (err) => {
        setErrorLines(projectLlmErrorLines(err))
        notify({
          text: t('projectTab.llm.saveFailed'),
          type: 'error',
          category: 'error',
          sessionId,
        })
      },
    })
  }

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
      {/* Агент по умолчанию: пусто — дефолт инстанса. */}
      <SelectField
        label={t('projectTab.llm.defaultAgent')}
        tooltip={t('projectTab.llm.defaultAgentHint')}
        value={draft.defaultAgent}
        disabled={busy}
        ariaLabel={t('projectTab.llm.defaultAgent')}
        triggerTestId="project-llm-default-agent"
        onValueChange={(value) => setDraft((prev) => ({ ...prev, defaultAgent: value }))}
      >
        <SelectContent>
          <SelectItem value="">{t('projectTab.llm.instanceDefault')}</SelectItem>
          {agentOptions.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </SelectField>

      {/* Модель по умолчанию: каскад «провайдер → модель», пусто — не задано. */}
      <ModelPairSelect
        label={t('projectTab.llm.defaultModel')}
        provider={draft.defaultModel?.provider ?? ''}
        model={draft.defaultModel?.model ?? ''}
        providers={providerNames.map((name) => ({ name }))}
        models={modelsOfProvider}
        providerLabel={t('projectTab.llm.notSet')}
        modelLabel={t('projectTab.llm.modelNotSet')}
        providerTooltip={t('projectTab.llm.defaultModelHint')}
        providerTestId="project-llm-default-provider"
        modelTestId="project-llm-default-model"
        onProviderChange={(value) =>
          setDraft((prev) => ({
            ...prev,
            // Смена провайдера сбрасывает модель: пара обязана быть согласованной.
            defaultModel: value ? { provider: value, model: '' } : null,
          }))
        }
        onModelChange={(value) =>
          setDraft((prev) => {
            const provider = prev.defaultModel?.provider ?? ''
            if (!value || !provider) return { ...prev, defaultModel: null }
            return { ...prev, defaultModel: { provider, model: value } }
          })
        }
      />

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

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={busy || !dirty}
          data-testid="project-llm-save"
          className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? t('projectTab.llm.saving') : t('projectTab.llm.save')}
        </button>
        <button
          type="button"
          onClick={handleRevert}
          disabled={busy || !dirty}
          data-testid="project-llm-revert"
          className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-interactive-hover disabled:opacity-50"
        >
          {t('projectTab.llm.revert')}
        </button>
        <button
          type="button"
          onClick={() => void handleClearSection()}
          disabled={busy || sectionEmpty}
          data-testid="project-llm-clear"
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-interactive-hover disabled:opacity-50"
        >
          <Icon name="delete-back-2" className="size-3.5" />
          {t('projectTab.llm.clear')}
        </button>
      </div>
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
