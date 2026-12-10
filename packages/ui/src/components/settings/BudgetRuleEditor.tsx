// Редактор одного правила бюджета — общий для дефолтов и переопределений.
//
// Одно правило: период (день/месяц, календарь UTC), денежный предел (сумма +
// валюта через `CurrencyPicker`), предел токенов, режим исчерпания
// (`мягкий`/`жёсткий`/`оба`) и роли вне лимита. Пустое поле предела = «лимита
// нет» — семантика контракта, а не UI-условность: `0` означает «ничего нельзя».
//
// Контролы — только из кита (`components/ui/settings`): так форма не расходится
// с остальными разделами настроек (ADR-072).

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { CurrencyPicker } from '@/components/admin/CurrencyPicker'
import {
  MultiSelectField,
  NumberField,
  SegmentedControl,
  SettingsField,
} from '@/components/ui/settings'
import {
  BUDGET_MODE_OPTIONS,
  BUDGET_PERIOD_OPTIONS,
  BUDGET_ROLE_OPTIONS,
  type BudgetRuleDraft,
  type BudgetRuleErrors,
} from './budget-draft'

export interface BudgetRuleEditorProps {
  value: BudgetRuleDraft
  onChange: (next: BudgetRuleDraft) => void
  disabled?: boolean
  errors?: BudgetRuleErrors
  /** Префикс `data-testid` полей (`<prefix>-period`, `<prefix>-amount`, …). */
  testIdPrefix: string
  className?: string
}

/** Ключ текста ошибки по её коду. */
function errorText(
  code: BudgetRuleErrors[keyof BudgetRuleErrors],
  t: (key: string) => string,
): string | undefined {
  if (!code) return undefined
  return t(`settings.budgets.rule.errors.${code}`)
}

/** Поля одного правила бюджета (дефолт или переопределение). */
export function BudgetRuleEditor({
  value,
  onChange,
  disabled = false,
  errors,
  testIdPrefix,
  className,
}: BudgetRuleEditorProps) {
  const { t } = useI18n()

  const patch = (next: Partial<BudgetRuleDraft>) => onChange({ ...value, ...next })

  return (
    <div className={cn('flex flex-col gap-3 min-w-0', className)}>
      <SettingsField label={t('settings.budgets.rule.period')}>
        <SegmentedControl
          value={value.period}
          options={BUDGET_PERIOD_OPTIONS.map((period) => ({
            value: period,
            label: t(`settings.budgets.rule.period.${period}`),
          }))}
          onChange={(period) => patch({ period })}
          ariaLabel={t('settings.budgets.rule.period')}
          disabled={disabled}
        />
      </SettingsField>

      {/* Сумма и валюта предела — одна строка: лимит задаётся в одной валюте,
          расход в другой с ним не смешивается. */}
      <div className="flex items-end gap-2 min-w-0">
        <NumberField
          id={`${testIdPrefix}-amount`}
          data-testid={`${testIdPrefix}-amount`}
          containerClassName="min-w-0 flex-1"
          label={t('settings.budgets.rule.cost')}
          description={t('settings.budgets.rule.costHint')}
          value={value.amount}
          min={0}
          step="0.01"
          placeholder={t('settings.budgets.rule.noLimit')}
          disabled={disabled}
          error={errorText(errors?.amount ?? errors?.currency, t)}
          onChange={(event) => patch({ amount: event.target.value })}
        />
        <CurrencyPicker
          value={value.currency}
          onChange={(currency) => patch({ currency })}
          className={cn('h-[var(--control-height)] w-[var(--control-height)] text-xs', disabled && 'pointer-events-none opacity-50')}
        />
      </div>

      <NumberField
        id={`${testIdPrefix}-tokens`}
        data-testid={`${testIdPrefix}-tokens`}
        label={t('settings.budgets.rule.tokens')}
        description={t('settings.budgets.rule.tokensHint')}
        value={value.tokens}
        min={0}
        step={1}
        placeholder={t('settings.budgets.rule.noLimit')}
        disabled={disabled}
        error={errorText(errors?.tokens, t)}
        onChange={(event) => patch({ tokens: event.target.value })}
      />

      <SettingsField
        label={t('settings.budgets.rule.mode')}
        description={t('settings.budgets.rule.modeHint')}
      >
        <SegmentedControl
          value={value.mode}
          options={BUDGET_MODE_OPTIONS.map((mode) => ({
            value: mode,
            label: t(`settings.budgets.rule.mode.${mode}`),
          }))}
          onChange={(mode) => patch({ mode })}
          ariaLabel={t('settings.budgets.rule.mode')}
          disabled={disabled}
        />
      </SettingsField>

      <MultiSelectField
        label={t('settings.budgets.rule.bypassRoles')}
        description={t('settings.budgets.rule.bypassRolesHint')}
        values={value.bypassRoles}
        options={BUDGET_ROLE_OPTIONS.map((role) => ({
          value: role,
          // Подписи ролей — общий ключ (`serviceKeys.role.*`), не дублируем.
          label: t(`serviceKeys.role.${role}`),
        }))}
        onChange={(bypassRoles) => patch({ bypassRoles })}
        disabled={disabled}
        testIdPrefix={`${testIdPrefix}-bypass`}
        emptyText={t('settings.budgets.rule.bypassRolesEmpty')}
      />

      {errors?.rule && (
        <p role="alert" className="text-xs text-destructive min-w-0 break-words">
          {errorText(errors.rule, t)}
        </p>
      )}
    </div>
  )
}
