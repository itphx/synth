// Плашка над композером: отправка заблокирована провайдером/моделью,
// исчерпанным балансиром (ADR-156) или исчерпанным лимитом расхода (бюджет).
//
// Ошибки приходят от `POST /sessions/:id/prompt`:
// - `400 PROVIDER_DISABLED` / `MODEL_DISABLED` с `details {provider, model?}` —
//   пара отключена администратором;
// - `409 MODEL_GROUP_EXHAUSTED` с `details {group, reasons[]}` — у выбранной
//   модель-группы не осталось живого варианта;
// - `429 BUDGET_EXHAUSTED` с `details {scope, period, limit, used, currency}` —
//   израсходован лимит пользователя/проекта за период (мягкий/жёсткий).
//
// Текст — по коду, чтобы человек видел, что именно выбрать заново; общий тост
// «ошибка отправки» для этих кодов не дублируется. Для исчерпанной группы
// показываются **причины по каждому варианту** (`provider_disabled`,
// `model_missing`, `access_denied`, `project_forbidden`, …): без них отказ
// выглядел бы как «сервер недоступен», хотя ломать нечего — надо починить
// вариант или выбрать другую модель.

import { useI18n } from '@/lib/i18n'
import { formatMoney } from '@/lib/currency'
import { ComposerBanner } from './ComposerBanner'

/** Коды отказа отправки, для которых показывается понятная плашка. */
export type SendBlockedCode =
  | 'PROVIDER_DISABLED'
  | 'MODEL_DISABLED'
  | 'MODEL_GROUP_EXHAUSTED'
  | 'BUDGET_EXHAUSTED'

/** Причина отбраковки варианта группы (`details.reasons[]`). */
export interface SendBlockedReason {
  provider?: string
  model?: string
  /** Машинный код причины (`provider_disabled`, `model_missing`, …). */
  code: string
}

/** Исчерпанный бюджет (`429 BUDGET_EXHAUSTED`): что именно и насколько превышено. */
export interface SendBlockedBudget {
  /** `user` | `project` — чей лимит исчерпан. */
  scope?: string
  /** `day` | `month` — период лимита (UTC). */
  period?: string
  /** Предел в валюте лимита. */
  limit?: number
  /** Израсходовано в валюте лимита. */
  used?: number
  /** ISO-код валюты лимита. */
  currency?: string
}

export interface SendBlockedState {
  code: SendBlockedCode
  provider?: string
  model?: string
  /** Id исчерпанной модель-группы (`MODEL_GROUP_EXHAUSTED`). */
  group?: string
  /** Причины отказа по вариантам (`MODEL_GROUP_EXHAUSTED`). */
  reasons?: SendBlockedReason[]
  /** Детали исчерпанного бюджета (`BUDGET_EXHAUSTED`). */
  budget?: SendBlockedBudget
}

/** Строка непустая — только тогда её показываем. */
function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** `details.reasons[]` → список причин (мусор отбрасывается). */
function reasonsOf(details: unknown): SendBlockedReason[] {
  if (!details || typeof details !== 'object') return []
  const raw = (details as { reasons?: unknown }).reasons
  if (!Array.isArray(raw)) return []
  const reasons: SendBlockedReason[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const code = str((entry as { code?: unknown }).code)
    if (!code) continue
    const provider = str((entry as { provider?: unknown }).provider)
    const model = str((entry as { model?: unknown }).model)
    reasons.push({
      code,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    })
  }
  return reasons
}

/** `details` валютного/числового поля бюджета (мусор отбрасывается). */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Детали исчерпанного бюджета из `details` (пустые — `undefined`). */
function budgetOf(details: unknown): SendBlockedBudget | undefined {
  if (!details || typeof details !== 'object') return undefined
  const body = details as Record<string, unknown>
  const budget: SendBlockedBudget = {}
  const scope = str(body.scope)
  if (scope) budget.scope = scope
  const period = str(body.period)
  if (period) budget.period = period
  const limit = num(body.limit)
  if (limit !== undefined) budget.limit = limit
  const used = num(body.used)
  if (used !== undefined) budget.used = used
  const currency = str(body.currency)
  if (currency) budget.currency = currency
  return Object.keys(budget).length > 0 ? budget : undefined
}

/** Код ошибки отправки → состояние плашки (прочие коды — `null`). */
export function sendBlockedFromError(error: unknown): SendBlockedState | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  if (
    code !== 'PROVIDER_DISABLED'
    && code !== 'MODEL_DISABLED'
    && code !== 'MODEL_GROUP_EXHAUSTED'
    && code !== 'BUDGET_EXHAUSTED'
  ) {
    return null
  }
  const details = (error as { details?: unknown }).details
  const provider =
    details && typeof details === 'object' ? str((details as { provider?: unknown }).provider) : undefined
  const model =
    details && typeof details === 'object' ? str((details as { model?: unknown }).model) : undefined
  const group =
    details && typeof details === 'object' ? str((details as { group?: unknown }).group) : undefined
  const reasons = code === 'MODEL_GROUP_EXHAUSTED' ? reasonsOf(details) : []
  const budget = code === 'BUDGET_EXHAUSTED' ? budgetOf(details) : undefined

  return {
    code,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(group ? { group } : {}),
    ...(reasons.length > 0 ? { reasons } : {}),
    ...(budget ? { budget } : {}),
  }
}

/** ADR-117/ADR-118/ADR-156: плашка отказа отправки над полем ввода. */
export function SendBlockedPanel({ state }: { state: SendBlockedState }) {
  const { t } = useI18n()

  if (state.code === 'MODEL_GROUP_EXHAUSTED') {
    const group = state.group || '—'
    return (
      <ComposerBanner
        variant="error"
        icon="error-warning"
        testId="send-blocked-panel"
        title={t('chat.sendBlocked.groupExhausted', { group })}
      >
        {state.reasons && state.reasons.length > 0 && (
          <ul className="flex flex-col gap-0.5" data-testid="send-blocked-reasons">
            {state.reasons.map((reason, index) => {
              const key = `chat.sendBlocked.groupReason.${reason.code}`
              const label = t(key)
              const pair = reason.provider && reason.model
                ? `${reason.provider}/${reason.model}`
                : (reason.provider ?? reason.model ?? '')
              return (
                <li
                  key={`${reason.code}-${pair}-${index}`}
                  className="min-w-0 break-words text-[0.6875rem]"
                  data-testid={`send-blocked-reason-${reason.code}`}
                >
                  {pair && <span className="font-mono">{pair}</span>}
                  {pair ? ' — ' : ''}
                  {/* Неизвестный код (новое ядро) — общий фоллбек + сам код в
                      скобках: пустая строка скрыла бы причину, а показ голого
                      кода ничего не говорит человеку. */}
                  {label === key
                    ? `${t('chat.sendBlocked.groupReason.unknown')} (${reason.code})`
                    : label}
                </li>
              )
            })}
          </ul>
        )}
      </ComposerBanner>
    )
  }

  if (state.code === 'BUDGET_EXHAUSTED') {
    // Лимит расхода — не сбой провайдера: тон «предупреждение», текст называет
    // период и сколько уже израсходовано, подсказка объясняет разницу между
    // мягким и жёстким лимитом (у мягкого текущий ход доигрывается).
    const budget = state.budget
    const detailComplete =
      budget !== undefined
      && budget.limit !== undefined
      && budget.used !== undefined
      && budget.period !== undefined
    const money = (value: number): string =>
      budget?.currency ? formatMoney(value, budget.currency) : String(value)
    const title = detailComplete
      ? t('chat.sendBlocked.budgetExhausted', {
          period: t(`chat.sendBlocked.budgetPeriod.${budget.period}`),
          used: money(budget.used!),
          limit: money(budget.limit!),
        })
      : t('chat.sendBlocked.budgetExhaustedNoDetails')

    return (
      <ComposerBanner
        variant="warning"
        icon="alert"
        testId="send-blocked-panel"
        title={title}
      >
        <div className="text-[0.6875rem] text-muted-foreground" data-testid="send-blocked-budget-hint">
          {t('chat.sendBlocked.budgetHint')}
        </div>
      </ComposerBanner>
    )
  }

  const provider = state.provider || '—'
  const model = state.model || '—'
  const text =
    state.code === 'MODEL_DISABLED'
      ? t('chat.sendBlocked.modelDisabled', { provider, model })
      : t('chat.sendBlocked.providerDisabled', { provider })

  return (
    <ComposerBanner
      variant="error"
      icon="error-warning"
      testId="send-blocked-panel"
      title={text}
    />
  )
}
