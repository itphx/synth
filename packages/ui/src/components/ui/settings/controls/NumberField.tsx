import React from 'react'

import { cn } from '@/lib/utils'

import { SettingsField } from '../SettingsField'
import { SettingsRow } from '../SettingsRow'

export interface NumberFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label?: string
  description?: string
  error?: string
  /** Единица измерения справа от поля (%, ms, …). */
  suffix?: string
  /** ADR-089: подсказка-иконка (ⓘ) рядом с лейблом. */
  tooltip?: string
  /** Дополнительные классы контейнера `SettingsField`. */
  containerClassName?: string
  /** ADR-072: строка «подпись слева — поле справа» вместо вертикального лейбла. */
  inline?: boolean
  /**
   * Узкое поле во всю строку сетки не нужно (рядом стоит суффикс/подпись):
   * `w-24` вместо `w-full`. В `inline`-раскладке узкое по умолчанию.
   */
  compact?: boolean
}

/** ADR-072: числовое поле с выравниванием вправо; на теле — на всю ширину. */
export function NumberField({
  label,
  description,
  error,
  suffix,
  tooltip,
  containerClassName,
  inline = false,
  compact = false,
  className,
  ...props
}: NumberFieldProps) {
  const control = (
    <div className="flex items-center gap-2 min-w-0">
      <input
        {...props}
        type="number"
        className={cn(
          // ADR-072: тот же стандарт контрола, что у `TextField`/`SelectTrigger`
          // (высота 30px = `--control-height`), ширина — на всю ячейку формы.
          'min-w-0 h-[var(--control-height)] rounded-lg border border-border bg-background px-3 text-sm text-right text-foreground',
          compact || inline ? 'w-24' : 'w-full',
          'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          'disabled:cursor-not-allowed disabled:opacity-50',
          error && 'border-destructive',
          className,
        )}
      />
      {suffix && <span className="shrink-0 text-xs text-muted-foreground">{suffix}</span>}
    </div>
  )

  if (inline) {
    return (
      <div className={cn('flex flex-col gap-1.5 min-w-0', containerClassName)}>
        <SettingsRow
          label={label ?? ''}
          description={description}
          htmlFor={props.id}
          tooltip={tooltip}
          control={control}
        />
        {error && <p className="text-xs text-destructive min-w-0">{error}</p>}
      </div>
    )
  }

  return (
    <SettingsField
      label={label}
      description={description}
      error={error}
      htmlFor={props.id}
      tooltip={tooltip}
      className={containerClassName}
    >
      {control}
    </SettingsField>
  )
}
