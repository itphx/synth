import React from 'react'
import type { SessionMemoryBlock, SessionMemoryLastContext } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Icon } from '@/components/icon/Icon'
import { BADGE, Section } from './shared'

/** Цвет бейджа статуса блока памяти. */
const BLOCK_STATUS_CLASS: Record<string, string> = {
  loaded: 'bg-status-success/15 text-status-success',
  truncated: 'bg-status-warning/15 text-status-warning',
  empty: 'bg-muted text-muted-foreground',
  blocked: 'bg-destructive/15 text-destructive',
  suppressed: 'bg-muted text-muted-foreground',
}

/**
 * Блок памяти в контексте хода: статус, размер и пояснение.
 *
 * Блока нет — «не передавался» (для recall — «в ходе не было вопроса»).
 */
function BlockRow({
  icon,
  label,
  id,
  block,
  missingHint,
  format,
}: {
  icon: string
  label: string
  /** Стабильный идентификатор блока (для data-testid). */
  id: 'facts' | 'recall'
  block: SessionMemoryBlock | undefined
  /** Пояснение для случая «блока нет». */
  missingHint: string
  format: (value: number) => string
}) {
  const { t } = useI18n()
  if (!block) {
    return (
      <div className="space-y-0.5" data-testid={`memory-block-${id}`}>
        <div className="flex items-center gap-1.5 text-xs">
          <Icon name={icon} className="size-3 shrink-0 text-muted-foreground" />
          <span className="text-muted-foreground">{label}</span>
          <span className="ml-auto text-muted-foreground/80">
            {t('rightPanel.memory.block.notPassed')}
          </span>
        </div>
        <div className="text-[0.6875rem] text-muted-foreground/80">{missingHint}</div>
      </div>
    )
  }
  return (
    <div className="space-y-0.5" data-testid={`memory-block-${id}`}>
      <div className="flex items-center gap-1.5 text-xs">
        <Icon name={icon} className="size-3 shrink-0 text-muted-foreground" />
        <span className="text-muted-foreground">{label}</span>
        <span
          data-testid={`memory-block-status-${id}`}
          className={cn(BADGE, BLOCK_STATUS_CLASS[block.status] ?? 'bg-muted text-muted-foreground')}
        >
          {t(`rightPanel.memory.blockStatus.${block.status}`)}
        </span>
        <span className="ml-auto tabular-nums text-foreground">
          {format(block.chars)} · ≈{format(block.estTokens)}
        </span>
      </div>
      <div className="text-[0.6875rem] text-muted-foreground/80">
        {t(`rightPanel.memory.block.${block.status}`)}
      </div>
    </div>
  )
}

/** ADR-107: блоки фактов/recall последнего хода сессии. */
export const MemoryLastContextSection: React.FC<{
  lastContext: SessionMemoryLastContext | null
}> = ({ lastContext }) => {
  const { t, locale } = useI18n()
  const fmt = (value: number): string => value.toLocaleString(locale)

  return (
    <Section title={t('rightPanel.memory.lastContext')}>
      {lastContext === null ? (
        <div data-testid="memory-no-turns" className="text-xs text-muted-foreground italic">
          {t('rightPanel.memory.noTurns')}
        </div>
      ) : (
        <div className="space-y-2">
          <BlockRow
            icon="brain"
            id="facts"
            label={t('rightPanel.memory.block.facts')}
            block={lastContext.facts}
            missingHint={t('rightPanel.memory.block.noFacts')}
            format={fmt}
          />
          <BlockRow
            icon="search"
            id="recall"
            label={t('rightPanel.memory.block.recall')}
            block={lastContext.recall}
            missingHint={t('rightPanel.memory.block.noRecall')}
            format={fmt}
          />
        </div>
      )}
    </Section>
  )
}
