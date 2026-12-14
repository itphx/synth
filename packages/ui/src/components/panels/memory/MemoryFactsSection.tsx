import React, { useEffect, useState } from 'react'
import {
  synthApi,
  type MemoryFact,
  type MemoryFactAudience,
  type MemoryFactList,
  type MemoryFactScope,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { BADGE, FIELD_CLASS, Section, errorMessageOf } from './shared'
import { factAudienceOf, factScopeOf } from './fact-utils'
import { MemoryFactEditForm } from './MemoryFactEditForm'

const AUDIENCE_OPTIONS: MemoryFactAudience[] = ['agent', 'shared']
const SCOPE_OPTIONS: MemoryFactScope[] = ['project', 'projects', 'instance']

/**
 * ADR-160: список фактов провайдера памяти с фильтрами по аудитории, области,
 * тегам и роли агента; бейджи `audience`/`scope`/`tags`; правка видимости
 * (владелец проекта / ADMIN — ограничение проверяет сервер, 403 показывается).
 *
 * Сессия без проекта видит только `instance`-скоуп (без проектной области).
 */
export const MemoryFactsSection: React.FC<{
  providerName: string
  projectId?: string
  isAdmin: boolean
  remote?: boolean
  reloadKey?: number
  onMutated?: () => void
}> = ({ providerName, projectId, isAdmin, remote = false, reloadKey = 0, onMutated }) => {
  const { t } = useI18n()
  const hasProject = !!projectId

  const [audience, setAudience] = useState<MemoryFactAudience | ''>('')
  const [scope, setScope] = useState<MemoryFactScope | ''>('')
  const [tagsInput, setTagsInput] = useState('')
  const [agentRole, setAgentRole] = useState('')

  const [facts, setFacts] = useState<MemoryFactList | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [editing, setEditing] = useState<MemoryFact | null>(null)

  useEffect(() => {
    if (remote) {
      setFacts(null)
      setLoading(false)
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    const tags = tagsInput
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0)
    synthApi
      .getMemoryFacts({
        provider: providerName,
        ...(hasProject ? { projectId } : {}),
        // Сессия без проекта: только факты области инстанса (ADR-160 Q2).
        ...(!hasProject ? { scope: 'instance' as const } : scope ? { scope } : {}),
        ...(audience ? { audience } : {}),
        ...(agentRole.trim() ? { agentRole: agentRole.trim() } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      })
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
  }, [providerName, projectId, hasProject, remote, audience, scope, tagsInput, agentRole, reloadKey, tick, t])

  if (remote) {
    return null
  }

  const resetFilters = (): void => {
    setAudience('')
    setScope('')
    setTagsInput('')
    setAgentRole('')
  }

  /** Можно ли показать форму правки (права проверяет сервер; 403 показывается). */
  const canEdit = (fact: MemoryFact): boolean => {
    if (isAdmin) return true
    const factScope = factScopeOf(fact)
    return factScope === 'project' && !!fact.projectId && fact.projectId === projectId
  }

  return (
    <Section title={t('rightPanel.memory.facts.title')}>
      <div className="space-y-2" data-testid="memory-facts-section">
        {/* Фильтры: аудитория, область (проект), теги, роль агента. */}
        <div className="grid grid-cols-2 gap-2 min-w-0" data-testid="memory-facts-filters">
          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground">
              {t('rightPanel.memory.facts.filter.audience')}
            </span>
            <select
              value={audience}
              onChange={(event) => setAudience(event.target.value as MemoryFactAudience | '')}
              aria-label={t('rightPanel.memory.facts.filter.audience')}
              className={FIELD_CLASS}
              data-testid="memory-facts-filter-audience"
            >
              <option value="">{t('rightPanel.memory.facts.filter.all')}</option>
              {AUDIENCE_OPTIONS.map((value) => (
                <option key={value} value={value}>
                  {t(`rightPanel.memory.audience.${value}`)}
                </option>
              ))}
            </select>
          </label>

          {hasProject && (
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">
                {t('rightPanel.memory.facts.filter.scope')}
              </span>
              <select
                value={scope}
                onChange={(event) => setScope(event.target.value as MemoryFactScope | '')}
                aria-label={t('rightPanel.memory.facts.filter.scope')}
                className={FIELD_CLASS}
                data-testid="memory-facts-filter-scope"
              >
                <option value="">{t('rightPanel.memory.facts.filter.all')}</option>
                {SCOPE_OPTIONS.map((value) => (
                  <option key={value} value={value}>
                    {t(`rightPanel.memory.factScope.${value}`)}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground">
              {t('rightPanel.memory.facts.filter.tags')}
            </span>
            <input
              type="text"
              value={tagsInput}
              placeholder={t('rightPanel.memory.facts.filter.tagsPlaceholder')}
              onChange={(event) => setTagsInput(event.target.value)}
              aria-label={t('rightPanel.memory.facts.filter.tags')}
              className={FIELD_CLASS}
              data-testid="memory-facts-filter-tags"
            />
          </label>

          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground">
              {t('rightPanel.memory.facts.filter.agentRole')}
            </span>
            <input
              type="text"
              value={agentRole}
              placeholder={t('rightPanel.memory.facts.filter.agentRolePlaceholder')}
              onChange={(event) => setAgentRole(event.target.value)}
              aria-label={t('rightPanel.memory.facts.filter.agentRole')}
              className={FIELD_CLASS}
              data-testid="memory-facts-filter-agent-role"
            />
          </label>

          <div className="col-span-2 flex justify-end">
            <Button
              variant="outline"
              size="sm"
              data-testid="memory-facts-filter-reset"
              onClick={resetFilters}
            >
              {t('rightPanel.memory.facts.filter.reset')}
            </Button>
          </div>
        </div>

        {editing && (
          <MemoryFactEditForm
            fact={editing}
            onClose={() => setEditing(null)}
            onSaved={() => {
              setEditing(null)
              setTick((value) => value + 1)
              onMutated?.()
            }}
          />
        )}

        {loading && !facts && (
          <div className="text-xs text-muted-foreground" data-testid="memory-facts-loading">
            {t('rightPanel.memory.facts.loading')}
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="polite"
            data-testid="memory-facts-error"
            className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-2 text-xs text-destructive min-w-0"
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
            <div className="text-[0.6875rem] text-muted-foreground" data-testid="memory-facts-total">
              {t('rightPanel.memory.facts.total', { total: String(facts.total) })}
            </div>
            {facts.items.length === 0 ? (
              <p data-testid="memory-facts-empty" className="text-xs text-muted-foreground italic">
                {t('rightPanel.memory.facts.empty')}
              </p>
            ) : (
              <ul className="space-y-2" data-testid="memory-facts-list">
                {facts.items.map((fact) => {
                  const factAudience = factAudienceOf(fact)
                  const factScope = factScopeOf(fact)
                  return (
                    <li
                      key={fact.id}
                      data-testid={`memory-fact-${fact.id}`}
                      className="space-y-1 rounded-md border border-border/60 p-2 min-w-0"
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <span className="min-w-0 flex-1 text-xs text-foreground break-words">
                          {fact.text}
                        </span>
                        {canEdit(fact) && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="shrink-0"
                            data-testid={`memory-fact-edit-${fact.id}`}
                            onClick={() => setEditing(fact)}
                          >
                            {t('rightPanel.memory.facts.edit')}
                          </Button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1 min-w-0">
                        <span
                          data-testid={`memory-fact-audience-${fact.id}`}
                          className={cn(
                            BADGE,
                            factAudience === 'agent'
                              ? 'bg-primary/15 text-primary'
                              : 'bg-muted text-muted-foreground',
                          )}
                        >
                          {t(`rightPanel.memory.audience.${factAudience}`)}
                        </span>
                        <span
                          data-testid={`memory-fact-scope-${fact.id}`}
                          className={cn(
                            BADGE,
                            factScope === 'instance'
                              ? 'bg-status-success/15 text-status-success'
                              : 'bg-muted text-muted-foreground',
                          )}
                        >
                          {t(`rightPanel.memory.factScope.${factScope}`)}
                        </span>
                        {fact.agentRole && (
                          <span
                            data-testid={`memory-fact-agent-${fact.id}`}
                            className={cn(BADGE, 'bg-muted text-muted-foreground')}
                          >
                            {t('rightPanel.memory.facts.agent', { role: fact.agentRole })}
                          </span>
                        )}
                        {(fact.tags ?? []).map((tag) => (
                          <span
                            key={tag}
                            data-testid={`memory-fact-tag-${fact.id}-${tag}`}
                            className={cn(BADGE, 'bg-primary/10 text-primary')}
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </Section>
  )
}
