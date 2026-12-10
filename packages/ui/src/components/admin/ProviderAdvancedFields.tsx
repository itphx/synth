import { useState } from 'react'

import { Icon } from '@/components/icon/Icon'
import { SelectContent, SelectItem } from '@/components/ui/select'
import { useStableItemKeys } from '@/hooks/useStableItemKeys'
import { useI18n } from '@/lib/i18n'
import {
  ADVANCED_LIMITS,
  advancedIssueMessage,
  buildAdvancedPayload,
  isAdvancedDraftChanged,
  type AdvancedDraft,
  type AdvancedIssue,
  type ExtraBodyRow,
} from '@/lib/providerAdvanced'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'
import { NumberField, SelectField, SettingsField, TextField } from '../ui/settings'

/** Быстрые значения `keep_alive` (Ollama): типовые сроки удержания модели. */
const KEEP_ALIVE_QUICK_VALUES = ['5m', '30m', '1h', '-1'] as const

/** Локальный раннер (Ollama): `keep_alive` имеет смысл только у него. */
const isLocalRunner = (type: string): boolean => type === 'ollama'

/** Проблема конкретной строки редактора (по ключу; пустой ключ — по номеру строки). */
function rowIssue(issues: AdvancedIssue[], row: ExtraBodyRow, index: number): AdvancedIssue | undefined {
  const key = row.key.trim() || String(index + 1)
  return issues.find((issue) => issue.field === 'extraBody' && 'key' in issue && issue.key === key)
}

export interface ProviderAdvancedFieldsProps {
  draft: AdvancedDraft
  /** Сохранённый черновик: по нему видно, что именно изменилось. */
  initial: AdvancedDraft
  onChange: (next: AdvancedDraft) => void
  /** Тип провайдера: секция «Раннер» — только для локального раннера. */
  providerType: string
  /** У сущности уже сохранены расширенные параметры — блок раскрыт сразу. */
  saved?: boolean
}

/**
 * Секция «Расширенные» формы провайдера (ADR-072): раннер (`keep_alive`),
 * производительность (`concurrency`) и дополнительные поля тела запроса
 * (`extra_body`).
 *
 * Валидация — на клиенте по тем же правилам, что у сервера
 * (`lib/providerAdvanced.ts`): человек видит причину до запроса, а не «HTTP 400»
 * после сохранения. Пустое значение означает «снять поле» (`null` в payload).
 */
export function ProviderAdvancedFields({
  draft,
  initial,
  onChange,
  providerType,
  saved = false,
}: ProviderAdvancedFieldsProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(saved)
  const runner = isLocalRunner(providerType)
  const changed = isAdvancedDraftChanged(draft, initial)
  const { issues } = buildAdvancedPayload(draft, initial)
  const itemKeys = useStableItemKeys(draft.extraBody.length)

  /** Текст проблемы: перевод — по общему ключу, параметры — из самой проблемы. */
  const issueText = (issue: AdvancedIssue): string => {
    const { key, params } = advancedIssueMessage(issue)
    return t(key, params)
  }

  const extraBodyIssues = issues.filter((issue) => issue.field === 'extraBody')
  const keepAliveIssue = issues.find((issue) => issue.field === 'keepAlive')
  const concurrencyIssue = issues.find((issue) => issue.field === 'concurrency')
  const tooLargeIssue = extraBodyIssues.find((issue) => issue.code === 'tooLarge')

  const update = (patch: Partial<AdvancedDraft>) => onChange({ ...draft, ...patch })

  const updateRow = (index: number, patch: Partial<ExtraBodyRow>) => {
    update({ extraBody: draft.extraBody.map((row, i) => (i === index ? { ...row, ...patch } : row)) })
  }

  const addRow = () => {
    update({ extraBody: [...draft.extraBody, { key: '', value: '' }] })
  }

  const removeRow = (index: number) => {
    update({ extraBody: draft.extraBody.filter((_, i) => i !== index) })
  }

  /** Выбранное быстрое значение: значение поля, если оно совпало с одним из быстрых. */
  const quickValue = (KEEP_ALIVE_QUICK_VALUES as readonly string[]).includes(draft.keepAlive.trim())
    ? draft.keepAlive.trim()
    : ''

  const quickItems = [
    { value: '', label: t('admin.providers.advanced.keepAliveUnset') },
    ...KEEP_ALIVE_QUICK_VALUES.map((value) => ({ value, label: value })),
  ]

  return (
    <div className="min-w-0 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-testid="provider-advanced-toggle"
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground min-w-0"
        >
          <Icon name={open ? 'arrow-down-s' : 'arrow-right-s'} className="size-3 shrink-0" />
          <span className="min-w-0 break-words">{t('admin.providers.advanced.title')}</span>
        </button>
        {changed && (
          <span
            data-testid="provider-advanced-badge"
            className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-secondary text-secondary-foreground"
          >
            {t('admin.providers.advanced.changed')}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-muted-foreground min-w-0 break-words">
        {t('admin.providers.advanced.hint')}
      </p>

      {open && (
        <div data-testid="provider-advanced-panel" className="mt-2 space-y-4 min-w-0">
          {/* Раннер: keep_alive имеет смысл только у локального раннера. */}
          {runner && (
            <div data-testid="provider-advanced-runner" className="space-y-2 min-w-0">
              <h4 className="text-xs font-medium text-foreground">
                {t('admin.providers.advanced.runnerTitle')}
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                <TextField
                  label={t('admin.providers.advanced.keepAlive')}
                  tooltip={t('admin.providers.advanced.keepAliveHint')}
                  value={draft.keepAlive}
                  onChange={(e) => update({ keepAlive: e.target.value })}
                  placeholder={t('admin.providers.advanced.keepAlivePlaceholder')}
                  error={keepAliveIssue ? issueText(keepAliveIssue) : undefined}
                  data-testid="provider-keep-alive"
                />
                <SelectField
                  label={t('admin.providers.advanced.keepAliveQuick')}
                  tooltip={t('admin.providers.advanced.keepAliveHint')}
                  value={quickValue}
                  onValueChange={(value) => update({ keepAlive: value })}
                  ariaLabel={t('admin.providers.advanced.keepAliveQuick')}
                  triggerTestId="provider-keep-alive-quick"
                  items={quickItems}
                >
                  <SelectContent>
                    {quickItems.map((item) => (
                      <SelectItem key={item.value || 'unset'} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </SelectField>
              </div>
            </div>
          )}

          {/* Производительность: одинаково у всех типов провайдеров. */}
          <div data-testid="provider-advanced-performance" className="space-y-2 min-w-0">
            <h4 className="text-xs font-medium text-foreground">
              {t('admin.providers.advanced.performanceTitle')}
            </h4>
            <NumberField
              label={t('admin.providers.advanced.concurrency')}
              description={t('admin.providers.advanced.concurrencyHint')}
              value={draft.concurrency}
              min={ADVANCED_LIMITS.concurrencyMin}
              max={ADVANCED_LIMITS.concurrencyMax}
              step={1}
              onChange={(e) => update({ concurrency: e.target.value })}
              placeholder={t('admin.providers.advanced.concurrencyPlaceholder')}
              error={concurrencyIssue ? issueText(concurrencyIssue) : undefined}
              data-testid="provider-concurrency"
            />
          </div>

          {/* Дополнительные поля тела запроса: пары ключ → значение. */}
          <SettingsField
            label={t('admin.providers.advanced.extraBody')}
            description={t('admin.providers.advanced.extraBodyHint')}
            tooltip={t('admin.providers.advanced.extraBodyTooltip')}
          >
            <div className="flex flex-col gap-2 min-w-0" data-testid="provider-extra-body">
              {draft.extraBody.length === 0 && (
                <p className="text-xs text-muted-foreground min-w-0 break-words">
                  {t('admin.providers.advanced.extraBodyEmpty')}
                </p>
              )}

              <div className="flex flex-col gap-1.5 min-w-0">
                {draft.extraBody.map((row, index) => {
                  const issue = rowIssue(extraBodyIssues, row, index)
                  return (
                    <div key={itemKeys[index]} className="flex flex-col gap-1 min-w-0">
                      <div
                        className="flex flex-wrap items-center gap-2 min-w-0"
                        data-testid={`provider-extra-body-row-${index}`}
                      >
                        <input
                          type="text"
                          value={row.key}
                          onChange={(e) => updateRow(index, { key: e.target.value })}
                          placeholder={t('admin.providers.advanced.extraBodyKeyPlaceholder')}
                          aria-label={t('admin.providers.advanced.extraBodyKey')}
                          aria-invalid={issue ? true : undefined}
                          data-testid={`provider-extra-body-key-${index}`}
                          className={cn(
                            'flex-1 min-w-0 h-[var(--control-height)] rounded-lg border border-border bg-background px-3 text-sm text-foreground font-mono',
                            'placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            issue && 'border-destructive',
                          )}
                        />
                        <input
                          type="text"
                          value={row.value}
                          onChange={(e) => updateRow(index, { value: e.target.value })}
                          placeholder={t('admin.providers.advanced.extraBodyValuePlaceholder')}
                          aria-label={t('admin.providers.advanced.extraBodyValue')}
                          data-testid={`provider-extra-body-value-${index}`}
                          className="flex-1 min-w-0 h-[var(--control-height)] rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => removeRow(index)}
                          aria-label={t('admin.providers.advanced.extraBodyRemove')}
                          data-testid={`provider-extra-body-remove-${index}`}
                          className="shrink-0 text-muted-foreground hover:bg-status-error/10 hover:text-status-error"
                        >
                          <Icon name="delete-bin" className="size-3.5" />
                        </Button>
                      </div>
                      {issue && (
                        <p
                          role="alert"
                          className="text-xs text-destructive min-w-0 break-words"
                          data-testid={`provider-extra-body-error-${index}`}
                        >
                          {issueText(issue)}
                        </p>
                      )}
                    </div>
                  )
                })}

                <Button
                  variant="outline"
                  size="sm"
                  className="self-start"
                  onClick={addRow}
                  data-testid="provider-extra-body-add"
                >
                  {t('admin.providers.advanced.extraBodyAdd')}
                </Button>
              </div>

              {/* Общая ошибка (превышение размера) — с role="alert". */}
              {tooLargeIssue && (
                <p
                  role="alert"
                  className="text-xs text-destructive min-w-0 break-words"
                  data-testid="provider-extra-body-error"
                >
                  {issueText(tooLargeIssue)}
                </p>
              )}
            </div>
          </SettingsField>
        </div>
      )}
    </div>
  )
}
