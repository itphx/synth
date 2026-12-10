import React from 'react'

import { cn } from '@/lib/utils'

import { SettingsField } from '../SettingsField'

export interface TextFieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string
  description?: string
  error?: string
  mono?: boolean
  /** ADR-089: подсказка-иконка (ⓘ) рядом с лейблом. */
  tooltip?: string
  /** Дополнительные классы контейнера `SettingsField`. */
  containerClassName?: string
  /**
   * PROP-145: элемент **внутри** поля справа (кнопка «показать/скрыть»
   * у секретных полей). Позиционируется абсолютно по центру высоты самого
   * `input` — кнопка не «висит» под полем, когда то пустое или с ошибкой.
   */
  rightSlot?: React.ReactNode
}

/** ADR-072: управляемое текстовое поле в стиле панели настроек. */
export function TextField({
  label,
  description,
  error,
  mono,
  tooltip,
  containerClassName,
  className,
  rightSlot,
  ...props
}: TextFieldProps) {
  const input = (
    <input
      {...props}
      className={cn(
        // ADR-072: единый стандарт контрола — та же высота, что у `SelectTrigger`
        // (`h-[var(--control-height)]`), и полная ширина внутри ячейки формы.
        'w-full min-w-0 h-[var(--control-height)] rounded-lg border border-border bg-background px-3 text-sm text-foreground',
        'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        'disabled:cursor-not-allowed disabled:opacity-50',
        mono && 'font-mono',
        error && 'border-destructive',
        rightSlot && 'pr-9',
        className,
      )}
    />
  )

  return (
    <SettingsField
      label={label}
      description={description}
      error={error}
      htmlFor={props.id}
      tooltip={tooltip}
      className={containerClassName}
    >
      {rightSlot ? (
        <div className="relative min-w-0">
          {input}
          <div className="absolute inset-y-0 right-1 flex items-center">{rightSlot}</div>
        </div>
      ) : (
        input
      )}
    </SettingsField>
  )
}
