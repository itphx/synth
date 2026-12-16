import React, { Fragment } from 'react'
import type { SessionSubagentStats } from '@itphx/synth-shared'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import { modelHasDistinctDisplayName, modelTechnicalName } from '@/lib/modelLabel'
import { cacheHitPct, formatCost, formatCostMap, formatDuration, formatTokens, formatTps } from '@/lib/formatStats'
import type { ModelInfo, SessionMemoryBlock, SessionMemoryLastContext } from '@/lib/api/synthApi'
import type { ContextWindowUsage } from '@/hooks/useContextWindowUsage'
import type { MessageData } from '@/stores/chatStore'
import { PanelBlock } from '@/components/panels/PanelSection'
import { StatCell } from '@/components/panels/stats/StatsBits'
import { METRIC_COLORS, dash } from '@/components/panels/stats/statsUtils'

export interface LastAnswerSectionProps {
  hasLastMsgUsage: boolean
  hasMemoryPrompt: boolean
  isTurnActive: boolean
  hasStreamingMessage: boolean
  liveSegments: string[]
  displayModel: string | null | undefined
  displayModelInfo: ModelInfo | null
  displayModelLabel: string | null | undefined
  contextUsage: ContextWindowUsage
  contextLevelClasses: { bar: string; text: string }
  isContextNearLimit: boolean
  displayTokenPrefix: string
  displayUsage: MessageData['usage']
  displayTps: number | undefined
  displayDurationMs: number | undefined
  displayCostUsd: number | undefined
  displayCostCurrency: string | undefined
  memoryLastContext: SessionMemoryLastContext | null
  lastSubagents: SessionSubagentStats | undefined
  hasLastSubagents: boolean
}

/**
 * ADR-070 §2.6: блок «Последний ответ» — метрики последнего assistant-ответа
 * (live-строка хода, контекстное окно, сетка метрик, блок сабагентов).
 * Значения считает вкладка, компонент только рисует (чистый вынос разметки).
 */
export const LastAnswerSection: React.FC<LastAnswerSectionProps> = ({
  hasLastMsgUsage,
  hasMemoryPrompt,
  isTurnActive,
  hasStreamingMessage,
  liveSegments,
  displayModel,
  displayModelInfo,
  displayModelLabel,
  contextUsage,
  contextLevelClasses,
  isContextNearLimit,
  displayTokenPrefix,
  displayUsage,
  displayTps,
  displayDurationMs,
  displayCostUsd,
  displayCostCurrency,
  memoryLastContext,
  lastSubagents,
  hasLastSubagents,
}) => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const displayInputTokens = displayUsage?.input_tokens ?? 0
  /**
   * Значение пункта «Факты памяти»/«Recall памяти» в сетке метрик «Последнего
   * ответа»: число единиц (если известно) + оценка токенов блока; для блока,
   * переданного не полностью (truncated/empty/blocked/suppressed) — подпись
   * статуса в скобках. Блока в промпте не было — «—» (как у прочих метрик).
   */
  const memoryStatValue = (
    block: SessionMemoryBlock | undefined,
    count: number | undefined,
  ): string => {
    if (!block) return '\u2014'
    const parts: string[] = []
    if (count !== undefined) parts.push(fmt(count))
    parts.push(t('rightPanel.memory.promptUsage.value', { tokens: fmt(block.estTokens) }))
    let value = parts.join(' · ')
    if (block.status !== 'loaded') {
      value += ` (${t(`rightPanel.memory.blockStatus.${block.status}`)})`
    }
    return value
  }
  /** Тултип пункта: символы/токены блока и расшифровка статуса. */
  const memoryStatTitle = (block: SessionMemoryBlock | undefined): string | undefined => {
    if (!block) return undefined
    return [
      t('rightPanel.memory.promptUsage.tooltip', {
        chars: fmt(block.chars),
        tokens: fmt(block.estTokens),
      }),
      t(`rightPanel.memory.block.${block.status}`),
    ].join(' · ')
  }

  return (
    <PanelBlock title={t('rightPanel.stats.lastAnswer')}>
      {hasLastMsgUsage && (isTurnActive || hasStreamingMessage) && (liveSegments.length > 0 || displayModel) && (
        <div
          data-testid="stats-live"
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.6875rem] text-muted-foreground tabular-nums"
        >
          <span className="inline-flex items-center gap-1 text-primary">
            <span className="size-1.5 rounded-full bg-primary animate-pulse" />
            {t('rightPanel.stats.live')}
          </span>
          {displayModel && (
            <span
              className="text-foreground"
              title={displayModelInfo && modelHasDistinctDisplayName(displayModelInfo)
                ? modelTechnicalName(displayModelInfo)
                : undefined}
            >
              {displayModelLabel}
            </span>
          )}
          {liveSegments.map((segment, i) => (
            <Fragment key={i}>
              {i > 0 && <span aria-hidden="true">·</span>}
              <span>{segment}</span>
            </Fragment>
          ))}
        </div>
      )}
      {hasLastMsgUsage && (
      <div className="space-y-1" data-testid="stats-context" data-level={contextUsage.level}>
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t('rightPanel.stats.contextWindow')}</span>
          <span
            className={cn('tabular-nums', contextUsage.level !== 'ok' && contextLevelClasses.text)}
            title={contextUsage.isEstimated
              ? t('chat.context.estimated', { max: fmt(contextUsage.windowTokens) })
              : undefined}
          >
            {fmt(contextUsage.inputTokens)} / {contextUsage.isEstimated ? '≈' : ''}{fmt(contextUsage.windowTokens)} ({contextUsage.percent}%)
          </span>
        </div>
        <div className="h-2 w-full rounded-full bg-foreground/10">
          <div
            className={cn('h-2 rounded-full transition-[width,background-color] duration-150 ease-out', contextLevelClasses.bar)}
            style={{ width: `${contextUsage.percent}%` }}
          />
        </div>
        {isContextNearLimit && (
          <div className="text-[0.6875rem] text-destructive">
            {t('rightPanel.stats.contextNearLimit')}
          </div>
        )}
      </div>
      )}
      {(hasLastMsgUsage || hasMemoryPrompt) && (
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
        {hasLastMsgUsage && (
          <>
        <StatCell icon="arrow-down" color={METRIC_COLORS.input} label={t('rightPanel.stats.inputTokens')} value={`${displayTokenPrefix}${fmt(displayInputTokens)}`} />
        <StatCell icon="arrow-up" color={METRIC_COLORS.output} label={t('rightPanel.stats.outputTokens')} value={`${displayTokenPrefix}${fmt(displayUsage!.output_tokens)}`} />
        <StatCell icon="database-2" color={METRIC_COLORS.cacheRead} label={t('rightPanel.stats.cacheReadTokens')} value={dash(displayUsage!.cache_read_tokens, fmt)} />
        <StatCell icon="server" color={METRIC_COLORS.cacheWrite} label={t('rightPanel.stats.cacheWriteTokens')} value={dash(displayUsage!.cache_write_tokens, fmt)} />
        <div className="col-span-2">
          <StatCell icon="brain" color={METRIC_COLORS.reasoning} label={t('rightPanel.stats.reasoningTokens')} value={dash(displayUsage!.reasoning_tokens, fmt)} />
        </div>
        <div className="col-span-2">
          <StatCell
            icon="line-chart"
            color={METRIC_COLORS.cacheHit}
            label={t('rightPanel.stats.cacheHitRate')}
            value={`${cacheHitPct(displayUsage!.cache_read_tokens, displayInputTokens)}%`}
          />
        </div>
        <StatCell icon="rocket" color={METRIC_COLORS.speed} label={t('rightPanel.stats.speed')} value={displayTps !== undefined ? formatTps(displayTps) : '—'} />
        <StatCell icon="time" color={METRIC_COLORS.duration} label={t('rightPanel.stats.duration')} value={displayDurationMs !== undefined ? formatDuration(displayDurationMs) : '—'} />
        <div className="col-span-2">
          <StatCell icon="bar-chart-2" color={METRIC_COLORS.cost} label={t('rightPanel.stats.cost')} value={displayCostUsd !== undefined ? formatCost(displayCostUsd, displayCostCurrency) : '—'} />
        </div>
          </>
        )}
        {hasMemoryPrompt && (
          <>
            <StatCell
              icon="brain"
              color={METRIC_COLORS.memoryFacts}
              label={t('rightPanel.memory.promptUsage.factsLabel')}
              value={memoryStatValue(
                memoryLastContext?.facts,
                memoryLastContext?.facts?.factIds?.length ?? memoryLastContext?.facts?.itemCount,
              )}
              testId="stats-memory-facts"
              title={memoryStatTitle(memoryLastContext?.facts)}
            />
            <StatCell
              icon="search"
              color={METRIC_COLORS.memoryRecall}
              label={t('rightPanel.memory.promptUsage.recallLabel')}
              value={memoryStatValue(memoryLastContext?.recall, memoryLastContext?.recall?.itemCount)}
              testId="stats-memory-recall"
              title={memoryStatTitle(memoryLastContext?.recall)}
            />
          </>
        )}
      </div>
      )}

      {hasLastMsgUsage && hasLastSubagents && (
        <div className="border-t border-border/40 pt-3 space-y-1">
          <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
            <Icon name="user-3" className="size-3 shrink-0" />
            <span>{t('rightPanel.stats.subagentsTitle')}</span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <StatCell icon="chat-new" color={METRIC_COLORS.subagents} label={t('rightPanel.stats.subagentsSessions')} value={fmt(lastSubagents!.sessions)} />
            <StatCell icon="arrow-down" color={METRIC_COLORS.input} label={t('rightPanel.stats.inputTokens')} value={formatTokens(lastSubagents!.input_tokens)} />
            <StatCell icon="arrow-up" color={METRIC_COLORS.output} label={t('rightPanel.stats.outputTokens')} value={formatTokens(lastSubagents!.output_tokens)} />
            <StatCell icon="database-2" color={METRIC_COLORS.cacheRead} label={t('rightPanel.stats.cacheReadTokens')} value={formatTokens(lastSubagents!.cache_read_tokens)} />
            <div className="col-span-2">
              <StatCell icon="bar-chart-2" color={METRIC_COLORS.cost} label={t('rightPanel.stats.cost')} value={formatCostMap(lastSubagents!.cost_by_currency, lastSubagents!.cost_usd)} />
            </div>
          </div>
          <div className="text-[0.6875rem] text-muted-foreground">
            {t('rightPanel.stats.subagentsNote')}
          </div>
        </div>
      )}
    </PanelBlock>
  )
}
