import type { ReactNode } from 'react'
import { FieldTooltip } from '@/components/ui/settings'

/**
 * Подраздел единого блока «Настройки»: подзаголовок той же типографикой, что
 * `PanelSectionHeader`, иконка-тултип для пояснения; между подразделами —
 * разделитель без `margin`-классов (их запрещает census-гейт правой панели).
 * `nested` — вложенный подраздел (embedding/decision внутри «Быстрых ответов»)
 * с отступом-линией слева.
 */
export function SettingGroup({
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
