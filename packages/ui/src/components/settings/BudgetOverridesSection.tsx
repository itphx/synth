// Список переопределений бюджета (по пользователям / по проектам).
//
// Одна запись = id владельца + правило (та же форма, что у дефолтов). id — это
// ключ словаря `users`/`projects` контракта, поэтому:
//  - добавить: id (вручную или из каталога) + правило; предел обязателен —
//    запись без пределов ничего не ограничивает и лишь засоряет payload;
//  - изменить: правило записи (id не меняется — переименование это удаление +
//    добавление, иначе легко получить два правила на одного владельца);
//  - удалить: запись исчезает из набора (сохранение — общей кнопкой панели).

import { useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { formatMoney } from '@/lib/currency'
import { formatTokens } from '@/lib/formatStats'
import { Button } from '@/components/ui/button'
import { Icon } from '@/components/icon/Icon'
import { SettingsSection } from '@/components/ui/settings'
import { BudgetIdField, type BudgetIdOption } from './BudgetIdField'
import { BudgetRuleEditor } from './BudgetRuleEditor'
import {
  emptyRuleDraft,
  fromRuleDraft,
  overrideIdTaken,
  ruleHasLimit,
  validateRuleDraft,
  type BudgetOverrideDraft,
  type BudgetRuleDraft,
  type BudgetRuleErrors,
} from './budget-draft'

export interface BudgetOverridesSectionProps {
  /** `data-settings-section` секции (якорь поиска). */
  sectionId: string
  title: string
  description: string
  tooltip?: string
  entries: BudgetOverrideDraft[]
  onChange: (next: BudgetOverrideDraft[]) => void
  disabled?: boolean
  /** Пункты каталога владельцев (нет — только ручной ввод id). */
  items?: ReadonlyArray<BudgetIdOption>
  /** Подпись поля id («ID пользователя» / «ID проекта»). */
  idLabel: string
  /** Префикс `data-testid` (`budgets-users` / `budgets-projects`). */
  testIdPrefix: string
}

/** Человеческая сводка правила строкой (для свёрнутой записи). */
function ruleSummary(
  rule: BudgetRuleDraft,
  t: (key: string) => string,
  locale: string,
): string {
  if (!ruleHasLimit(rule)) return t('settings.budgets.rule.noLimits')
  const parts: string[] = [t(`settings.budgets.rule.period.${rule.period}`)]
  const normalized = fromRuleDraft(rule)
  if (normalized.cost) {
    parts.push(formatMoney(normalized.cost.amount, normalized.cost.currency, { locale }))
  }
  if (normalized.tokens !== undefined) parts.push(`${formatTokens(normalized.tokens)} ${t('settings.budgets.rule.tokensShort')}`)
  parts.push(t(`settings.budgets.rule.mode.${rule.mode}`))
  return parts.join(' · ')
}

/** Есть ли ошибки в наборе полей правила. */
function hasErrors(errors: BudgetRuleErrors): boolean {
  return Object.keys(errors).length > 0
}

/** Переопределения одного типа владельца: список + форма добавления. */
export function BudgetOverridesSection({
  sectionId,
  title,
  description,
  tooltip,
  entries,
  onChange,
  disabled = false,
  items,
  idLabel,
  testIdPrefix,
}: BudgetOverridesSectionProps) {
  const { t, locale } = useI18n()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editRule, setEditRule] = useState<BudgetRuleDraft>(emptyRuleDraft())
  const [editErrors, setEditErrors] = useState<BudgetRuleErrors>({})

  const [adding, setAdding] = useState(false)
  const [addId, setAddId] = useState('')
  const [addRule, setAddRule] = useState<BudgetRuleDraft>(emptyRuleDraft())
  const [addError, setAddError] = useState<string | null>(null)
  const [addRuleErrors, setAddRuleErrors] = useState<BudgetRuleErrors>({})

  const startEdit = (entry: BudgetOverrideDraft) => {
    setEditingId(entry.id)
    setEditRule(entry.rule)
    setEditErrors({})
  }

  const commitEdit = () => {
    if (editingId === null) return
    const errors = validateRuleDraft(editRule)
    if (hasErrors(errors)) {
      setEditErrors(errors)
      return
    }
    onChange(entries.map((entry) => (entry.id === editingId ? { ...entry, rule: editRule } : entry)))
    setEditingId(null)
    setEditErrors({})
  }

  const remove = (id: string) => {
    onChange(entries.filter((entry) => entry.id !== id))
    if (editingId === id) setEditingId(null)
  }

  const resetAddForm = () => {
    setAddId('')
    setAddRule(emptyRuleDraft())
    setAddError(null)
    setAddRuleErrors({})
  }

  const commitAdd = () => {
    const id = addId.trim()
    if (id === '') {
      setAddError(t('settings.budgets.overrides.idRequired'))
      return
    }
    if (overrideIdTaken(entries, id)) {
      setAddError(t('settings.budgets.overrides.idDuplicate'))
      return
    }
    if (!ruleHasLimit(addRule)) {
      setAddRuleErrors({ rule: 'ruleEmpty' })
      return
    }
    const errors = validateRuleDraft(addRule)
    if (hasErrors(errors)) {
      setAddRuleErrors(errors)
      return
    }
    onChange([...entries, { id, rule: addRule }])
    resetAddForm()
    setAdding(false)
  }

  return (
    <SettingsSection id={sectionId} title={title} description={description} tooltip={tooltip}>
      {entries.length === 0 ? (
        <p
          className="text-xs text-muted-foreground min-w-0 break-words"
          data-testid={`${testIdPrefix}-empty`}
        >
          {t('settings.budgets.overrides.empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2 min-w-0">
          {entries.map((entry) => {
            const editing = editingId === entry.id
            return (
              <li
                key={entry.id}
                className="rounded-lg border border-border/60 bg-background p-3 min-w-0"
                data-testid={`${testIdPrefix}-row-${entry.id}`}
              >
                {editing ? (
                  <div className="space-y-3 min-w-0">
                    <div className="font-mono text-xs text-muted-foreground break-all">{entry.id}</div>
                    <BudgetRuleEditor
                      value={editRule}
                      onChange={setEditRule}
                      disabled={disabled}
                      errors={editErrors}
                      testIdPrefix={`${testIdPrefix}-edit-${entry.id}-rule`}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={commitEdit}
                        disabled={disabled}
                        data-testid={`${testIdPrefix}-edit-save-${entry.id}`}
                      >
                        {t('common.save')}
                      </Button>
                      <Button
                        variant="outline-muted"
                        size="sm"
                        onClick={() => setEditingId(null)}
                        data-testid={`${testIdPrefix}-edit-cancel-${entry.id}`}
                      >
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-xs text-foreground break-all">{entry.id}</div>
                      <div className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
                        {ruleSummary(entry.rule, t, locale)}
                      </div>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => startEdit(entry)}
                      disabled={disabled}
                      data-testid={`${testIdPrefix}-edit-${entry.id}`}
                    >
                      <Icon name="pencil" className="size-3.5" />
                      {t('settings.budgets.overrides.edit')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => remove(entry.id)}
                      disabled={disabled}
                      data-testid={`${testIdPrefix}-remove-${entry.id}`}
                    >
                      <Icon name="delete-bin" className="size-3.5" />
                      {t('settings.budgets.overrides.remove')}
                    </Button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {adding ? (
        <div
          className="rounded-lg border border-border/60 bg-card p-3 space-y-3 min-w-0"
          data-testid={`${testIdPrefix}-add-form`}
        >
          <BudgetIdField
            label={idLabel}
            value={addId}
            onChange={(id) => {
              setAddId(id)
              setAddError(null)
            }}
            items={items}
            disabled={disabled}
            testId={`${testIdPrefix}-add-id`}
          />
          <BudgetRuleEditor
            value={addRule}
            onChange={setAddRule}
            disabled={disabled}
            errors={addRuleErrors}
            testIdPrefix={`${testIdPrefix}-add-rule`}
          />
          {addError && (
            <div
              role="alert"
              data-testid={`${testIdPrefix}-add-error`}
              className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive min-w-0 break-words"
            >
              {addError}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={commitAdd}
              disabled={disabled}
              data-testid={`${testIdPrefix}-add-save`}
            >
              {t('settings.budgets.overrides.add')}
            </Button>
            <Button
              variant="outline-muted"
              size="sm"
              onClick={() => {
                resetAddForm()
                setAdding(false)
              }}
              data-testid={`${testIdPrefix}-add-cancel`}
            >
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAdding(true)}
          disabled={disabled}
          data-testid={`${testIdPrefix}-add`}
        >
          <Icon name="add" className="size-3.5" />
          {t('settings.budgets.overrides.addTitle')}
        </Button>
      )}
    </SettingsSection>
  )
}
