import { useState, type ReactNode } from 'react'

import { cn } from '@/lib/utils'
import { Icon } from '../icon/Icon'

export interface ComposerBannerDetails {
  /** Подпись сворачиваемого блока (заголовок раскрытия). */
  summary: string
  /** Содержимое блока — видно только после раскрытия. */
  content: ReactNode
}

export interface ComposerBannerProps {
  variant: 'error' | 'warning'
  /** Имя иконки реестра `Icon` (по умолчанию — по варианту). */
  icon?: string
  title: ReactNode
  /** Дополнительные строки под заголовком (всегда видимы). */
  children?: ReactNode
  /** Сворачиваемый блок («Что делать») — по умолчанию свёрнут. */
  details?: ComposerBannerDetails
  /**
   * Переключатель «Детали» — **в строке заголовка**, справа (перед `action`),
   * а не отдельной строкой под ней.
   *
   * Зачем: у баннера автоповтора заголовок короткий («Повтор выполняется…»), и
   * отдельная строка под ним делала плашку двухстрочной при пустом месте справа
   * (репорт владельца). Раскрытое содержимое всё равно уходит вниз — в строку
   * оно не помещается.
   */
  detailsInline?: boolean
  /** Действие справа в шапке (например, кнопка «Повторить»). */
  action?: ReactNode
  testId?: string
}

const DEFAULT_ICON = {
  error: 'error-warning',
  warning: 'error-warning',
} as const

/** Палитра плашки: error — destructive, warning — жёлтый токен темы. */
const VARIANT_CLASSES = {
  error: {
    container: 'border-destructive/20 bg-destructive/5 text-destructive',
    icon: 'text-destructive',
  },
  warning: {
    container: 'border-status-notice/40 bg-status-notice/10 text-foreground',
    icon: 'text-status-notice',
  },
} as const

/**
 * Плашка над полем ввода (композером): ошибка провайдера, предупреждение о
 * контексте и прочие предупреждения хода. Базовая геометрия — как у
 * `QueuePanel`/`StreamErrorPanel` (`mx-auto w-4/5`), палитра — по варианту.
 *
 * Вертикальных отступов у плашки нет намеренно: расстояние до соседних
 * блоков композерной зоны задаёт контейнер ритма (`SessionComposer` и
 * `ChatTab` — `flex flex-col gap-2`).
 *
 * Сворачиваемый блок нужен для длинных советов: заголовок остаётся видимым,
 * подробности не занимают место постоянно.
 *
 * Кнопка действия (`action`) всегда одной строкой с заголовком: слот
 * `shrink-0 self-center` центрируется по высоте блока (`items-center` выше) и не
 * сжимается, когда текст переносится на несколько строк. Раньше слот был без
 * `self-center` и кнопка смещалась вниз у многострочных ошибок (репорт владельца).
 */
export function ComposerBanner({
  variant,
  icon,
  title,
  children,
  details,
  detailsInline = false,
  action,
  testId,
}: ComposerBannerProps) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const styles = VARIANT_CLASSES[variant]
  /** Переключатель «Детали»: в строке (`detailsInline`) или отдельной строкой. */
  const detailsToggle = details ? (
    <button
      type="button"
      aria-expanded={detailsOpen}
      onClick={() => setDetailsOpen((v) => !v)}
      data-testid={testId ? `${testId}-details` : undefined}
      className="flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground transition-colors hover:text-foreground"
    >
      <Icon name={detailsOpen ? 'arrow-down-s' : 'arrow-right-s'} className="size-3.5" />
      <span>{details.summary}</span>
    </button>
  ) : null

  return (
    <div
      className={cn('shrink-0 mx-auto w-4/5 rounded-lg border', styles.container)}
      data-testid={testId}
      data-variant={variant}
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <Icon name={icon ?? DEFAULT_ICON[variant]} className={cn('size-3.5 shrink-0', styles.icon)} />
        <div className="flex-1 min-w-0 text-xs">
          <div>{title}</div>
          {children}
        </div>
        {details && detailsInline && (
          <div className="flex shrink-0 self-center items-center">{detailsToggle}</div>
        )}
        {action && <div className="flex shrink-0 self-center items-center">{action}</div>}
      </div>
      {details && !detailsInline && (
        <div className="px-3 pb-1.5">{detailsToggle}</div>
      )}
      {details && detailsOpen && (
        <div className="px-3 pb-1.5 text-[0.6875rem] text-muted-foreground">{details.content}</div>
      )}
    </div>
  )
}
