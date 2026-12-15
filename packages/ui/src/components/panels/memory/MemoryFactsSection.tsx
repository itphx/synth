import React, { useCallback, useEffect, useState } from 'react'
import {
  synthApi,
  MEMORY_FACTS_DEFAULT_LIMIT,
  type AgentInfo,
  type MemoryFact,
  type MemoryFactAudience,
  type MemoryFactList,
  type MemoryFactListParams,
  type MemoryFactStatus,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { useAgentsStore } from '@/stores/agentsStore'
import { formatDateTime } from '@/lib/formatDate'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { PanelCard, type PanelCardField, type PanelCardTone } from '@/components/ui/PanelCard'
import {
  PanelChip,
  PanelChipGroup,
  PanelFilterRow,
  PanelFilters,
  PanelIconButton,
  PanelInput,
  PanelSelect,
  PanelToggleRow,
} from '@/components/ui/PanelControls'
import { PanelSection, PanelSectionEmpty } from '../PanelSection'
import { usePanelTabLoading } from '../PanelTab'
import { errorMessageOf } from './shared'
import { factAudienceOf, factScopeOf } from './fact-utils'
import { MemoryFactEditForm } from './MemoryFactEditForm'

/** Статус-фильтр: конкретный статус или «все» (`all`). */
type StatusFilter = MemoryFactStatus | 'all'

/** Чипы статуса факта (порядок — как в AutomationTab). */
const STATUS_FILTERS: MemoryFactStatus[] = ['active', 'candidate', 'superseded', 'retracted']

/** Тона бейджа статуса факта. */
const FACT_STATUS_TONE: Record<MemoryFactStatus, PanelCardTone> = {
  active: 'success',
  candidate: 'warning',
  superseded: 'muted',
  retracted: 'error',
}

/** Пустая страница фактов (для фильтра «В промпте» без данных последнего хода). */
function emptyPage(): MemoryFactList {
  return { items: [], total: 0, limit: MEMORY_FACTS_DEFAULT_LIMIT, offset: 0 }
}

/**
 * Заголовок карточки факта: свёрнуто — не больше 3 строк (`line-clamp-3`),
 * клик разворачивает полный текст, повторный — сворачивает обратно.
 * `whitespace-pre-line` сохраняет переносы строк из `fact.text`, длинные
 * строки по-прежнему переносятся по словам.
 */
function FactTitle({ text, testId }: { text: string; testId: string }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <button
      type="button"
      aria-expanded={expanded}
      data-testid={testId}
      onClick={() => setExpanded((value) => !value)}
      className="block w-full min-w-0 cursor-pointer text-left"
    >
      <span className={cn('break-words whitespace-pre-line', !expanded && 'line-clamp-3')}>
        {text}
      </span>
    </button>
  )
}

/**
 * ADR-160: список фактов провайдера памяти.
 *
 * Сверху — фильтры в три строки: (1) чипы аудитории и прижатый вправо тумблер
 * «Показать инстансные» (выключен — только проектные `scope: ['project','projects']`
 * + `projectId`, включён — `scope: ['project','projects','instance']`); (2) чип
 * «В промпте» (по умолчанию нажат — фильтр по `ids` из `lastContext.facts.factIds`)
 * и чипы статуса (по умолчанию «Активные», повторный клик сбрасывает в «все»);
 * (3) теги, селектор агента (реестр `GET /agents` + опция «не найден» для
 * исчезнувшей роли) и иконочная кнопка сброса.
 *
 * Факты — компактные карточки `PanelCard`: текст как заголовок, бейдж статуса,
 * сворачиваемые подробности и иконочная кнопка «Видимость», открывающая форму
 * правки внутри карточки (владелец проекта / ADMIN — ограничение проверяет
 * сервер, 403 показывается).
 *
 * Сессия без проекта видит только `instance`-скоуп (без проектной области и
 * без тумблера).
 */
export const MemoryFactsSection: React.FC<{
  providerName: string
  projectId?: string
  /** ADR-160: id фактов, ушедших в промпт последнего хода (`lastContext.facts.factIds`). */
  promptFactIds?: string[]
  isAdmin: boolean
  remote?: boolean
  reloadKey?: number
  onMutated?: () => void
}> = ({
  providerName,
  projectId,
  promptFactIds,
  isAdmin,
  remote = false,
  reloadKey = 0,
  onMutated,
}) => {
  const { t, locale } = useI18n()
  const hasProject = !!projectId

  const [includeInstance, setIncludeInstance] = useState(false)
  const [inPrompt, setInPrompt] = useState(true)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active')
  const [audience, setAudience] = useState<MemoryFactAudience | ''>('')
  const [tagsInput, setTagsInput] = useState('')
  const [agentRole, setAgentRole] = useState('')

  // ADR-160: агенты для селектора — локальный список (свой `revision`-триггер).
  // `useAgentsStore.loadAgents` не трогаем: у стора свой контекст сессии/проекта.
  const agentsRevision = useAgentsStore((s) => s.revision)
  const [agents, setAgents] = useState<AgentInfo[]>([])

  useEffect(() => {
    let cancelled = false
    Promise.resolve()
      .then(() => synthApi.getAgents())
      .then((result) => {
        if (!cancelled) setAgents(result?.agents ?? [])
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [agentsRevision])

  const [facts, setFacts] = useState<MemoryFactList | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [editingId, setEditingId] = useState<string | null>(null)

  // Загрузка списка — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(loading && !facts)

  const promptIdsKey = (promptFactIds ?? []).join(',')
  // Чип «В промпте» нажат, но последний ход не оставил id фактов — показываем
  // пустое состояние с подсказкой, на сервер не идём (пустой `ids` сервер
  // игнорирует и вернул бы все факты).
  const promptEmpty = inPrompt && promptIdsKey.length === 0

  const buildParams = useCallback(
    (offset: number): MemoryFactListParams => {
      const tags = tagsInput
        .split(',')
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0)
      const promptIds = promptIdsKey.length > 0 ? promptIdsKey.split(',') : undefined
      // Без проекта проектной области нет — всегда факты инстанса.
      const projectScope: MemoryFactListParams['scope'] = includeInstance
        ? ['project', 'projects', 'instance']
        : ['project', 'projects']
      return {
        provider: providerName,
        ...(hasProject && projectId
          ? { projectId, scope: projectScope }
          : { scope: 'instance' as const }),
        status: statusFilter,
        ...(inPrompt && promptIds ? { ids: promptIds } : {}),
        ...(audience ? { audience } : {}),
        ...(agentRole.trim() ? { agentRole: agentRole.trim() } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        limit: MEMORY_FACTS_DEFAULT_LIMIT,
        offset,
      }
    },
    [
      providerName,
      projectId,
      hasProject,
      includeInstance,
      statusFilter,
      inPrompt,
      promptIdsKey,
      audience,
      agentRole,
      tagsInput,
    ],
  )

  useEffect(() => {
    if (remote) {
      setFacts(null)
      setLoading(false)
      setError(null)
      return
    }
    let cancelled = false
    if (inPrompt && promptIdsKey.length === 0) {
      setFacts(emptyPage())
      setLoading(false)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    synthApi
      .getMemoryFacts(buildParams(0))
      .then((page) => {
        if (!cancelled) setFacts(page)
      })
      .catch((err) => {
        if (!cancelled) {
          setFacts(null)
          setError(
            t('rightPanel.memory.facts.error', {
              error: errorMessageOf(err, t('common.error')),
            }),
          )
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [remote, inPrompt, promptIdsKey, buildParams, reloadKey, tick, t])

  if (remote) {
    return null
  }

  const resetFilters = (): void => {
    setIncludeInstance(false)
    setInPrompt(true)
    setStatusFilter('active')
    setAudience('')
    setTagsInput('')
    setAgentRole('')
  }

  /** Догрузка следующей страницы по offset (limit 50). */
  const loadMore = async (): Promise<void> => {
    if (!facts || loadingMore || promptEmpty) return
    setLoadingMore(true)
    setError(null)
    try {
      const page = await synthApi.getMemoryFacts(buildParams(facts.items.length))
      setFacts((prev) =>
        prev ? { ...page, items: [...prev.items, ...page.items] } : page,
      )
    } catch (err) {
      setError(
        t('rightPanel.memory.facts.error', {
          error: errorMessageOf(err, t('common.error')),
        }),
      )
    } finally {
      setLoadingMore(false)
    }
  }

  /** Можно ли показать форму правки (права проверяет сервер; 403 показывается). */
  const canEdit = (fact: MemoryFact): boolean => {
    if (isAdmin) return true
    const factScope = factScopeOf(fact)
    return factScope === 'project' && !!fact.projectId && fact.projectId === projectId
  }

  return (
    <>
      {/* Фильтры в три строки: аудитория + область; «В промпте» + статусы;
          теги, селектор агента и сброс. */}
      <PanelFilters testId="memory-filters">
        {/* Строка 1: аудитория слева, тумблер области прижат вправо — как
            «Весь проект» в «Процессах»: выключен — только проектные факты,
            включён — включая факты инстанса. У сессии без проекта выборки нет
            (память только инстансная) — тумблера нет. */}
        <PanelFilterRow>
          <PanelChipGroup
            ariaLabel={t('rightPanel.memory.facts.filter.audience')}
            testId="memory-audience-filter"
          >
            <PanelChip
              active={audience === 'agent'}
              onClick={() => setAudience((current) => (current === 'agent' ? '' : 'agent'))}
              testId="memory-audience-agent"
            >
              {t('rightPanel.memory.facts.filter.audienceAgent')}
            </PanelChip>
            <PanelChip
              active={audience === 'shared'}
              onClick={() => setAudience((current) => (current === 'shared' ? '' : 'shared'))}
              testId="memory-audience-shared"
            >
              {t('rightPanel.memory.facts.filter.audienceShared')}
            </PanelChip>
          </PanelChipGroup>
          {hasProject && (
            <PanelToggleRow
              label={t('rightPanel.memory.facts.showInstance')}
              enabled={includeInstance}
              onToggle={() => setIncludeInstance((value) => !value)}
              ariaLabel={t('rightPanel.memory.facts.showInstance')}
              testId="memory-scope-filter"
              toggleTestId="memory-show-instance"
            />
          )}
        </PanelFilterRow>

        {/* Строка 2: «В промпте» + статусы фактов. */}
        <PanelChipGroup
          ariaLabel={t('rightPanel.memory.facts.filter.status')}
          testId="memory-status-filter"
        >
          <PanelChip
            active={inPrompt}
            onClick={() => setInPrompt((value) => !value)}
            testId="memory-filter-in-prompt"
          >
            {t('rightPanel.memory.facts.filter.inPrompt')}
          </PanelChip>
          {STATUS_FILTERS.map((status) => (
            <PanelChip
              key={status}
              active={statusFilter === status}
              onClick={() =>
                setStatusFilter((current) => (current === status ? 'all' : status))
              }
              testId={`memory-status-${status}`}
            >
              {t(`rightPanel.memory.factStatus.${status}`)}
            </PanelChip>
          ))}
        </PanelChipGroup>

        {/* Строка 3: теги, селектор агента и иконочная кнопка сброса. */}
        <PanelFilterRow>
          <PanelInput
            type="text"
            value={tagsInput}
            placeholder={t('rightPanel.memory.facts.filter.tagsPlaceholder')}
            onChange={(event) => setTagsInput(event.target.value)}
            aria-label={t('rightPanel.memory.facts.filter.tags')}
            className="flex-1"
            data-testid="memory-facts-filter-tags"
          />
          <PanelSelect
            value={agentRole}
            onChange={(event) => setAgentRole(event.target.value)}
            aria-label={t('rightPanel.memory.facts.filter.agentRole')}
            className="flex-1"
            data-testid="memory-facts-filter-agent-role"
          >
            <option value="">{t('rightPanel.memory.facts.filter.agentAll')}</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.display_name || agent.id}
              </option>
            ))}
            {agentRole !== '' && !agents.some((agent) => agent.id === agentRole) && (
              <option value={agentRole}>
                {t('rightPanel.memory.facts.filter.agentUnknown', { role: agentRole })}
              </option>
            )}
          </PanelSelect>
          <PanelIconButton
            icon="refresh"
            label={t('rightPanel.memory.facts.filter.reset')}
            onClick={resetFilters}
            testId="memory-facts-filter-reset"
          />
        </PanelFilterRow>
      </PanelFilters>

      <PanelSection
        title={t('rightPanel.memory.facts.title')}
        count={facts ? String(facts.total) : '…'}
        testId="memory-facts-section"
      >
      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-facts-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words min-w-0"
        >
          <span className="min-w-0 break-words">{error}</span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            data-testid="memory-facts-retry"
            onClick={() => setTick((value) => value + 1)}
          >
            <Icon name="refresh" className="size-3.5" />
            {t('rightPanel.memory.facts.retry')}
          </Button>
        </div>
      )}

      {facts && (
        <>
          {facts.total > facts.items.length && (
            <div className="flex flex-wrap items-center gap-2 text-[0.6875rem] text-muted-foreground">
              <span data-testid="memory-facts-shown">
                {t('rightPanel.memory.facts.shown', {
                  shown: String(facts.items.length),
                  total: String(facts.total),
                })}
              </span>
              <Button
                variant="outline"
                size="sm"
                className="ml-auto"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                data-testid="memory-facts-load-more"
              >
                {t('rightPanel.memory.facts.loadMore')}
              </Button>
            </div>
          )}
          {facts.items.length === 0 ? (
            promptEmpty ? (
              <PanelSectionEmpty
                icon="search"
                title={t('rightPanel.memory.facts.emptyPromptTitle')}
                hint={t('rightPanel.memory.facts.emptyPromptHint')}
                testId="memory-facts-empty-prompt"
              />
            ) : (
              <PanelSectionEmpty
                icon="brain"
                title={t('rightPanel.memory.facts.emptyTitle')}
                hint={t('rightPanel.memory.facts.emptyHint')}
                testId="memory-facts-empty"
              />
            )
          ) : (
            <ul className="space-y-2" data-testid="memory-facts-list">
              {facts.items.map((fact) => {
                const factAudience = factAudienceOf(fact)
                const factScope = factScopeOf(fact)
                const fields: PanelCardField[] = [
                  {
                    label: t('rightPanel.memory.facts.filter.scope'),
                    value: t(`rightPanel.memory.factScope.${factScope}`),
                    testId: `memory-fact-scope-${fact.id}`,
                  },
                  {
                    label: t('rightPanel.memory.facts.filter.audience'),
                    value: t(`rightPanel.memory.audience.${factAudience}`),
                    testId: `memory-fact-audience-${fact.id}`,
                  },
                ]
                if (fact.agentRole) {
                  fields.push({
                    label: t('rightPanel.memory.facts.field.agentRole'),
                    value: fact.agentRole,
                    testId: `memory-fact-agent-${fact.id}`,
                  })
                }
                if ((fact.tags ?? []).length > 0) {
                  fields.push({
                    label: t('rightPanel.memory.facts.filter.tags'),
                    value: (fact.tags ?? []).map((tag) => `#${tag}`).join(' '),
                    testId: `memory-fact-tags-${fact.id}`,
                  })
                }
                fields.push(
                  {
                    label: t('rightPanel.memory.facts.field.confidence'),
                    value: fact.confidence.toLocaleString(locale, { maximumFractionDigits: 2 }),
                  },
                  { label: t('rightPanel.memory.facts.field.id'), value: fact.id, mono: true },
                  {
                    label: t('rightPanel.memory.facts.field.updated'),
                    value: formatDateTime(fact.updatedAt, locale),
                  },
                )
                const testId = `memory-fact-${fact.id}`
                return (
                  <PanelCard
                    key={fact.id}
                    testId={testId}
                    title={<FactTitle text={fact.text} testId={`memory-fact-text-${fact.id}`} />}
                    status={{
                      label: t(`rightPanel.memory.factStatus.${fact.status}`),
                      tone: FACT_STATUS_TONE[fact.status] ?? 'muted',
                      testId: `memory-fact-status-${fact.id}`,
                    }}
                    details={{ fields, testId: `${testId}-details` }}
                    actions={
                      canEdit(fact)
                        ? [
                            {
                              key: 'edit',
                              icon: 'edit-2',
                              label: t('rightPanel.memory.facts.edit'),
                              onClick: () => setEditingId(fact.id),
                              testId: `memory-fact-edit-${fact.id}`,
                            },
                          ]
                        : undefined
                    }
                  >
                    {editingId === fact.id && (
                      <MemoryFactEditForm
                        fact={fact}
                        onClose={() => setEditingId(null)}
                        onSaved={() => {
                          setEditingId(null)
                          setTick((value) => value + 1)
                          onMutated?.()
                        }}
                      />
                    )}
                  </PanelCard>
                )
              })}
            </ul>
          )}
        </>
      )}
      </PanelSection>
    </>
  )
}
