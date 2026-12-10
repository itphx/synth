// Поле id владельца бюджета (пользователь/проект): ручной ввод + выбор из
// каталога, **если** он доступен в UI.
//
// Идентификатор — ключ переопределения (`users[id]`/`projects[id]`), поэтому:
//  - ввод всегда возможен (каталог может быть недоступен: standalone без
//    `features.users`, упавшая загрузка проектов);
//  - каталог не подменяет ручной ввод, а дополняет его: выбранный пункт пишет
//    id в то же поле. Так одна форма работает в обоих режимах.

import { useI18n } from '@/lib/i18n'
import { SelectField, TextField } from '@/components/ui/settings'
import { SelectItem } from '@/components/ui/select'

export interface BudgetIdOption {
  value: string
  label: string
}

export interface BudgetIdFieldProps {
  label: string
  description?: string
  value: string
  onChange: (id: string) => void
  /** Пункты каталога; пусто/нет — выбора из каталога не показываем. */
  items?: ReadonlyArray<BudgetIdOption>
  disabled?: boolean
  error?: string
  /** `data-testid` текстового поля (у селекта — `<testId>-catalog`). */
  testId: string
}

/** Id владельца: моно-поле ввода + (при наличии каталога) селект выбора. */
export function BudgetIdField({
  label,
  description,
  value,
  onChange,
  items,
  disabled,
  error,
  testId,
}: BudgetIdFieldProps) {
  const { t } = useI18n()
  const hasCatalog = (items?.length ?? 0) > 0

  return (
    <div className="flex flex-col gap-2 min-w-0 sm:flex-row sm:items-start">
      <TextField
        id={testId}
        data-testid={testId}
        containerClassName="min-w-0 flex-1"
        label={label}
        description={description}
        value={value}
        mono
        placeholder={t('settings.budgets.id.placeholder')}
        disabled={disabled}
        error={error}
        onChange={(event) => onChange(event.target.value)}
      />
      {hasCatalog && (
        <SelectField
          containerClassName="min-w-0 sm:w-56 sm:shrink-0"
          label={t('settings.budgets.id.fromCatalog')}
          value=""
          items={items}
          disabled={disabled}
          triggerTestId={`${testId}-catalog`}
          onValueChange={(id) => {
            if (id) onChange(id)
          }}
        >
          {items?.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectField>
      )}
    </div>
  )
}
