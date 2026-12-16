import React from 'react'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'

/** Паттерн сворачивания (как у «Состава промпта»/«Истории»). */
export function ExpandToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex w-full items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
    >
      <Icon name={expanded ? 'arrow-down-s' : 'arrow-right-s'} className="size-3.5" />
      <span>{expanded ? t('rightPanel.stats.collapse') : t('rightPanel.stats.expand')}</span>
    </button>
  )
}

/** `color` — значение CSS-цвета метрики (`var(--palette-N)`), не Tailwind-класс. */
export function StatCell({ icon, color, label, value, testId, title }: { icon: string; color: string; label: string; value: string; testId?: string; title?: string }) {
  return (
    <div className="flex items-center gap-1.5" data-testid={testId} title={title}>
      <Icon name={icon} className="size-3 shrink-0" style={{ color }} />
      <span className="whitespace-pre-line text-muted-foreground">{label}</span>
      <span className="ml-auto whitespace-pre-line text-right tabular-nums text-foreground">{value}</span>
    </div>
  )
}
