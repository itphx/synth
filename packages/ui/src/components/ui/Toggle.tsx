import { cn } from '@/lib/utils'
import { Icon, type IconName } from '@/components/icon/Icon'

interface ToggleProps {
  enabled: boolean
  onToggle: () => void
  ariaLabel?: string
  /** Реально недоступен (system/project): серый без «запрета», клики не проходят. */
  disabled?: boolean
  /** Запрос в полёте: визуально «занят» (лёгкое затемнение, cursor-progress), но остаётся кликабельным
   * (повторы гасит обработчик). */
  pending?: boolean
  /** `data-testid` кнопки-переключателя (для точечных тестов сценария). */
  testId?: string
}

export function Toggle({ enabled, onToggle, ariaLabel, disabled = false, pending = false, testId }: ToggleProps) {
  return (
    <button
      role="switch"
      aria-checked={enabled}
      aria-label={ariaLabel}
      aria-busy={pending || undefined}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        'inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:cursor-default',
        disabled ? 'cursor-default' : pending ? 'cursor-progress opacity-60' : 'cursor-pointer',
        // off-трек: сплошной muted-foreground — гарантированно ≥3:1 к background/muted/elevated
        // во всех 62 темах (WCAG 1.4.11 для границы контрола).
        enabled ? 'bg-primary' : 'bg-muted-foreground',
      )}
    >
      <span
        className={`block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform ${
          enabled ? 'translate-x-[1.1875rem]' : 'translate-x-[0.1875rem]'
        }`}
      />
    </button>
  )
}

interface IconToggleProps {
  enabled: boolean
  onToggle: () => void
  /** Иконка включённого состояния (яркая, `text-primary`). */
  onIcon: IconName
  /** Иконка выключенного состояния (приглушённая, `text-muted-foreground`). */
  offIcon: IconName
  ariaLabel?: string
  /** Подсказка при наведении (`title`). */
  title?: string
  /** Реально недоступен (system/project): приглушён, клики не проходят. */
  disabled?: boolean
  /** Запрос в полёте: визуально «занят» (лёгкое затемнение, cursor-progress), но остаётся кликабельным. */
  pending?: boolean
  /** `data-testid` кнопки-переключателя (для точечных тестов сценария). */
  testId?: string
}

/**
 * Тумблер-иконка: состояние показывается иконкой (`onIcon`/`offIcon`) и её
 * цветом — включён яркий (`text-primary`), выключен приглушённый
 * (`text-muted-foreground`). Курсорная модель — как у `Toggle`.
 */
export function IconToggle({
  enabled,
  onToggle,
  onIcon,
  offIcon,
  ariaLabel,
  title,
  disabled = false,
  pending = false,
  testId,
}: IconToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={ariaLabel}
      aria-busy={pending || undefined}
      title={title}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        'inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        enabled ? 'text-primary' : 'text-muted-foreground',
        !disabled && 'hover:bg-interactive-hover',
        disabled ? 'cursor-default opacity-40' : pending ? 'cursor-progress opacity-60' : 'cursor-pointer',
      )}
    >
      <Icon name={enabled ? onIcon : offIcon} className="size-4" />
    </button>
  )
}
