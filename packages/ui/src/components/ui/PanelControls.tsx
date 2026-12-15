// PanelControls: кит контролов правой панели.
//
// Все контролы панели — одной высоты: `--panel-control-height` (30px на
// десктопе, 40px на touch-устройствах; см. `styles/index.css` и канон
// ADR-072/ADR-044 в `styles/design-system.css`). Это касается полей ввода,
// нативных селектов, чипов-фильтров и иконочных кнопок — иначе «+» рядом с
// фильтром и поле «подпись + контрол» разъезжаются по высоте.
//
// Селекты намеренно нативные (`<select>` со стилизованной обёрткой и шевроном),
// а не Base UI `Select`: в панели важна предсказуемая высота и нативный выбор
// на тач-устройствах.

import type {
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react'

import { Icon, type IconName } from '@/components/icon/Icon'
import { cn } from '@/lib/utils'
import { Toggle } from './Toggle'

export type PanelInputProps = InputHTMLAttributes<HTMLInputElement>

/** Поле ввода панели: та же геометрия, что у `TextField` кита настроек. */
export function PanelInput({ className, ...props }: PanelInputProps) {
  return (
    <input
      {...props}
      className={cn(
        'w-full min-w-0 h-[var(--panel-control-height)] rounded-lg border border-border bg-background px-3 text-sm text-foreground',
        'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        'disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
    />
  )
}

export type PanelSelectProps = SelectHTMLAttributes<HTMLSelectElement>

/**
 * Нативный селект панели: `className` — на обёртку (для `flex-1`/ширины),
 * `aria-label`/`data-testid`/`onChange` — на сам `<select>`.
 */
export function PanelSelect({ className, children, ...props }: PanelSelectProps) {
  return (
    <div className={cn('relative min-w-0', className)}>
      <select
        {...props}
        className={cn(
          'w-full appearance-none h-[var(--panel-control-height)] rounded-lg border border-border bg-background pl-3 pr-8 text-sm text-foreground',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          'disabled:cursor-not-allowed disabled:opacity-50',
        )}
      >
        {children}
      </select>
      <Icon
        name="arrow-down-s"
        className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 size-4 text-muted-foreground"
      />
    </div>
  )
}

export type PanelTextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>

/**
 * Многострочное поле панели (редакторы текста в карточках): та же рамка,
 * радиус и кольцо фокуса, что у `PanelInput`, но без фиксированной высоты —
 * размер задаёт `rows`, по вертикали — `resize-y`.
 */
export function PanelTextarea({ className, ...props }: PanelTextareaProps) {
  return (
    <textarea
      {...props}
      className={cn(
        'w-full min-w-0 resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground',
        'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        'disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
    />
  )
}

export interface PanelFieldProps {
  label?: ReactNode
  children: ReactNode
  className?: string
}

/** Поле «подпись + контрол»: подпись всегда `text-xs text-muted-foreground`. */
export function PanelField({ label, children, className }: PanelFieldProps) {
  return (
    <label className={cn('block space-y-1 min-w-0', className)}>
      {label !== undefined && <span className="block text-xs text-muted-foreground">{label}</span>}
      {children}
    </label>
  )
}

export interface PanelChipGroupProps {
  children: ReactNode
  ariaLabel?: string
  testId?: string
  className?: string
}

/** Группа чипов-фильтров (один ряд с переносом). */
export function PanelChipGroup({ children, ariaLabel, testId, className }: PanelChipGroupProps) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
      className={cn('flex min-w-0 flex-wrap items-center gap-1', className)}
    >
      {children}
    </div>
  )
}

export interface PanelChipProps {
  active: boolean
  onClick: () => void
  children: ReactNode
  testId?: string
  title?: string
  ariaLabel?: string
  disabled?: boolean
  className?: string
}

/** Фильтр-чип: активный — primary, неактивный — outline-muted. */
export function PanelChip({
  active,
  onClick,
  children,
  testId,
  title,
  ariaLabel,
  disabled,
  className,
}: PanelChipProps) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      data-testid={testId}
      title={title}
      aria-label={ariaLabel}
      disabled={disabled}
      className={cn(
        'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 h-[var(--panel-control-height)] text-xs font-medium transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
        active
          ? 'border-transparent bg-primary text-primary-foreground hover:bg-primary/90'
          : 'border-muted-foreground text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
        className,
      )}
    >
      {children}
    </button>
  )
}

export interface PanelIconButtonProps {
  icon: IconName
  /** Подпись действия: уходит в `title` и `aria-label`. */
  label: string
  onClick: () => void
  disabled?: boolean
  loading?: boolean
  destructive?: boolean
  testId?: string
  /** Компактная квадратная 24px (иконка 16px → 14px) с расширением тач-зоны. */
  compact?: boolean
  className?: string
}

/**
 * Иконочная кнопка панели. Не `Button size="icon"`: у той `pointer-coarse:size-10`,
 * из-за чего высота кнопки расходится с полями и селектами панели.
 */
export function PanelIconButton({
  icon,
  label,
  onClick,
  disabled,
  loading,
  destructive,
  testId,
  compact = false,
  className,
}: PanelIconButtonProps) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent text-muted-foreground transition-colors',
        'hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        'disabled:pointer-events-none disabled:opacity-50',
        compact ? 'size-6 panel-compact-hit' : 'size-[var(--panel-control-height)]',
        destructive && 'hover:text-destructive',
        className,
      )}
    >
      <Icon
        name={loading ? 'loader-2' : icon}
        className={cn(compact ? 'size-3.5' : 'size-4', loading && 'animate-spin')}
      />
    </button>
  )
}

export type PanelAddButtonProps = Omit<PanelIconButtonProps, 'icon' | 'compact'>

/** Кнопка «+» панели: компактный (24×24) `PanelIconButton` с иконкой `add`. */
export function PanelAddButton(props: PanelAddButtonProps) {
  return <PanelIconButton {...props} icon="add" compact />
}

export interface PanelToggleRowProps {
  label: ReactNode
  enabled: boolean
  onToggle: () => void
  ariaLabel?: string
  /** `data-testid` обёртки строки (как `processes-whole-project`). */
  testId?: string
  /** `data-testid` самого переключателя (когда он адресуется отдельно от строки). */
  toggleTestId?: string
  className?: string
}

/** Тумблер фильтра справа в строке чипов/полей (`ml-auto`). */
export function PanelToggleRow({
  label,
  enabled,
  onToggle,
  ariaLabel,
  testId,
  toggleTestId,
  className,
}: PanelToggleRowProps) {
  return (
    <span
      className={cn(
        'shrink-0 ml-auto flex items-center gap-2 text-xs text-muted-foreground',
        className,
      )}
      data-testid={testId}
    >
      {label}
      <Toggle enabled={enabled} onToggle={onToggle} ariaLabel={ariaLabel} testId={toggleTestId} />
    </span>
  )
}

export interface PanelFiltersProps {
  children: ReactNode
  testId?: string
  className?: string
}

/** Контейнер фильтров панели: ряды идут друг под другом с зазором 8px. */
export function PanelFilters({ children, testId, className }: PanelFiltersProps) {
  return (
    <div className={cn('space-y-2 min-w-0', className)} data-testid={testId}>
      {children}
    </div>
  )
}

export interface PanelFilterRowProps {
  children: ReactNode
  className?: string
}

/** Ряд фильтров: чипы + тумблер либо поля + кнопка. */
export function PanelFilterRow({ children, className }: PanelFilterRowProps) {
  return <div className={cn('flex min-w-0 items-center gap-2', className)}>{children}</div>
}
