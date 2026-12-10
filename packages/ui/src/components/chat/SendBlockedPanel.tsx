// Плашка над композером: отправка заблокирована провайдером/моделью или
// исчерпанным балансиром (ADR-156).
//
// Ошибки приходят от `POST /sessions/:id/prompt`:
// - `400 PROVIDER_DISABLED` / `MODEL_DISABLED` с `details {provider, model?}` —
//   пара отключена администратором;
// - `409 MODEL_GROUP_EXHAUSTED` с `details {group, reasons[]}` — у выбранной
//   модель-группы не осталось живого варианта.
//
// Текст — по коду, чтобы человек видел, что именно выбрать заново; общий тост
// «ошибка отправки» для этих кодов не дублируется. Для исчерпанной группы
// показываются **причины по каждому варианту** (`provider_disabled`,
// `model_missing`, `access_denied`, `project_forbidden`, …): без них отказ
// выглядел бы как «сервер недоступен», хотя ломать нечего — надо починить
// вариант или выбрать другую модель.

import { useI18n } from '@/lib/i18n'
import { ComposerBanner } from './ComposerBanner'

/** Коды отказа отправки, для которых показывается понятная плашка. */
export type SendBlockedCode = 'PROVIDER_DISABLED' | 'MODEL_DISABLED' | 'MODEL_GROUP_EXHAUSTED'

/** Причина отбраковки варианта группы (`details.reasons[]`). */
export interface SendBlockedReason {
  provider?: string
  model?: string
  /** Машинный код причины (`provider_disabled`, `model_missing`, …). */
  code: string
}

export interface SendBlockedState {
  code: SendBlockedCode
  provider?: string
  model?: string
  /** Id исчерпанной модель-группы (`MODEL_GROUP_EXHAUSTED`). */
  group?: string
  /** Причины отказа по вариантам (`MODEL_GROUP_EXHAUSTED`). */
  reasons?: SendBlockedReason[]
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

/** Код ошибки отправки → состояние плашки (прочие коды — `null`). */
export function sendBlockedFromError(error: unknown): SendBlockedState | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  if (
    code !== 'PROVIDER_DISABLED'
    && code !== 'MODEL_DISABLED'
    && code !== 'MODEL_GROUP_EXHAUSTED'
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

  return {
    code,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(group ? { group } : {}),
    ...(reasons.length > 0 ? { reasons } : {}),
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
