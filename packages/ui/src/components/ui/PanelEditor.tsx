// PanelEditor: стандартная форма правки внутри карточки правой панели (кит).
//
// Один стиль для всех карточек: рамка `border bg-surface-inset p-2`, шапка
// «название формы + моно-идентификатор», поля (`PanelField`/`PanelInput`/
// `PanelSelect`/`PanelTextarea`), блок ошибки и ряд кнопок (китовый `Button`:
// `primary` — сохранить, `outline` — отмена). На нём — редактор факта
// («Память») и редактор пункта ToDo.

import type { ReactNode } from 'react'

import { useI18n } from '@/lib/i18n'
import { Button } from './button'

export interface PanelEditorProps {
  /** Заголовок формы (напр. «Изменить пункт»). */
  title: string
  /** Подпись справа в шапке — идентификатор сущности (моноширинный). */
  entityId?: string
  /** `data-testid` формы; по умолчанию основа для кнопок `${testId}-save`/`-cancel`. */
  testId?: string
  /** Отправка формы (Enter в поле / клик по кнопке сохранения). */
  onSubmit: () => void
  onCancel: () => void
  /** Идёт сохранение: кнопки выключены, подпись сохранения — «Сохранение…». */
  saving?: boolean
  /** Подпись кнопки сохранения (по умолчанию `common.save`). */
  submitLabel?: string
  /** Подпись кнопки отмены (по умолчанию `common.cancel`). */
  cancelLabel?: string
  /** `data-testid` кнопок (по умолчанию `${testId}-save`/`${testId}-cancel`). */
  saveTestId?: string
  cancelTestId?: string
  /** Текст ошибки (красный блок под полями). */
  error?: string | null
  /** `data-testid` блока ошибки (по умолчанию `${testId}-error`). */
  errorTestId?: string
  /** `aria-label` формы (по умолчанию — заголовок). */
  ariaLabel?: string
  /** Поля формы. */
  children: ReactNode
}

/** Форма правки внутри карточки правой панели. */
export function PanelEditor({
  title,
  entityId,
  testId,
  onSubmit,
  onCancel,
  saving = false,
  submitLabel,
  cancelLabel,
  saveTestId,
  cancelTestId,
  error,
  errorTestId,
  ariaLabel,
  children,
}: PanelEditorProps) {
  const { t } = useI18n()
  return (
    <form
      role="dialog"
      aria-label={ariaLabel ?? title}
      data-testid={testId}
      className="space-y-2 rounded-md border border-border bg-surface-inset p-2 min-w-0"
      onSubmit={(event) => {
        event.preventDefault()
        if (saving) return
        onSubmit()
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{title}</span>
        {entityId && (
          <span className="min-w-0 truncate font-mono text-[0.6875rem] text-muted-foreground">
            {entityId}
          </span>
        )}
      </div>

      {children}

      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid={errorTestId ?? (testId ? `${testId}-error` : undefined)}
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
        >
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          type="submit"
          data-testid={saveTestId ?? (testId ? `${testId}-save` : undefined)}
          disabled={saving}
        >
          {saving ? t('common.saving') : (submitLabel ?? t('common.save'))}
        </Button>
        <Button
          variant="outline"
          size="sm"
          type="button"
          data-testid={cancelTestId ?? (testId ? `${testId}-cancel` : undefined)}
          disabled={saving}
          onClick={onCancel}
        >
          {cancelLabel ?? t('common.cancel')}
        </Button>
      </div>
    </form>
  )
}
