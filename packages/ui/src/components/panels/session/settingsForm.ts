// Константы, типы и помощники формы вкладки «Сессия» (`SessionSettingsTab`).
// Вынесены из компонента как есть: сборка тела `PATCH /sessions/:id` и
// нормализация значений для сравнения «есть ли изменения» при автосохранении.

/** Задержка автосохранения для инпутов/слайдеров (тумблеры/селекты сохраняются сразу). */
export const AUTOSAVE_DEBOUNCE_MS = 500

/** Поля формы вкладки «Сессия», участвующие в автосохранении. */
export interface SessionFormValues {
  debugEnabled: boolean
  routingEnabled: boolean
  routingStrategy: 'auto' | 'content' | 'cost' | 'content+cost'
  routingContentCodingProvider: string
  routingContentCodingModel: string
  routingContentChatProvider: string
  routingContentChatModel: string
  routingContentResearchProvider: string
  routingContentResearchModel: string
  routingEscalationEnabled: boolean
  routingEscalationFallbackProvider: string
  routingEscalationFallbackModel: string
  routingEscalationMinLength: number
  routingCostEnabled: boolean
  routingCostCheapProvider: string
  routingCostCheapModel: string
  routingCostMaxTokens: number
  routingSubagentEnabled: boolean
  routingSubagentModel: string
  routingSubagentProvider: string
  microFirst: boolean
  microConfidenceThreshold: number
  embeddingEnabled: boolean
  embedProvider: string
  embedModel: string
  decisionFirst: boolean
  askTimeoutEnabled: boolean
  askTimeoutSec: string
  /** Лимит ответа (`maxTokens`): строка — значение инпута, `''` трактуется как 0 (авто). */
  maxTokens: string
}

/** Поля, сохраняемые немедленно: тумблеры и селекты. Инпуты/слайдеры — с debounce. */
export const IMMEDIATE_FORM_KEYS: ReadonlySet<keyof SessionFormValues> = new Set([
  'debugEnabled',
  'routingEnabled',
  'routingStrategy',
  'routingContentCodingProvider',
  'routingContentCodingModel',
  'routingContentChatProvider',
  'routingContentChatModel',
  'routingContentResearchProvider',
  'routingContentResearchModel',
  'routingEscalationEnabled',
  'routingEscalationFallbackProvider',
  'routingEscalationFallbackModel',
  'routingCostEnabled',
  'routingCostCheapProvider',
  'routingCostCheapModel',
  'routingSubagentEnabled',
  'routingSubagentModel',
  'routingSubagentProvider',
  'microFirst',
  'embeddingEnabled',
  'embedProvider',
  'embedModel',
  'decisionFirst',
  'askTimeoutEnabled',
])

/**
 * Нормализация полей таймаута для сравнения «есть ли изменения»: 0 или пустые секунды
 * означают «таймаут выключен» (askTimeoutMs=0 — без таймаута), поэтому неактивный
 * тумблер с нулевым вводом приравнивается к выключенному. Тело запроса при этом
 * строится по «сырым» значениям формы (семантика `askTimeoutMs` не меняется).
 */
export function normalizeAskTimeout(values: SessionFormValues): SessionFormValues {
  const active = values.askTimeoutEnabled && (Number(values.askTimeoutSec) || 0) > 0
  return {
    ...values,
    askTimeoutEnabled: active,
    askTimeoutSec: active ? String(Number(values.askTimeoutSec)) : '',
  }
}

/** Предел лимита ответа — тот же, что у схемы настроек сессии (`SessionSettings.maxTokens`). */
export const MAX_TOKENS_LIMIT = 200_000

/**
 * Разбор инпута «Лимит ответа»: пустая строка — 0 (авто), невалидное значение
 * (не число, не целое, отрицательное, больше `MAX_TOKENS_LIMIT`) — `null`.
 * `null` означает «не сохранять»: ни NaN, ни значение вне диапазона в тело не уходят.
 */
export function parseMaxTokens(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return 0
  const value = Number(trimmed)
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > MAX_TOKENS_LIMIT) {
    return null
  }
  return value
}

/**
 * Нормализация «Лимита ответа» для сравнения «есть ли изменения»: пустая строка
 * приравнивается к 0 (авто), невалидный ввод — к серверному значению (он не
 * сохраняется, поэтому и изменением не считается — иначе автосейв зацикливался бы).
 */
export function normalizeMaxTokens(values: SessionFormValues, serverValues: SessionFormValues): SessionFormValues {
  const parsed = parseMaxTokens(values.maxTokens)
  const serverValue = parseMaxTokens(serverValues.maxTokens) ?? 0
  return { ...values, maxTokens: String(parsed ?? serverValue) }
}

/** Нормализованный слепок формы для сравнения с эталоном (`baseline`). */
function normalizeFormForCompare(
  values: SessionFormValues,
  baseline: SessionFormValues,
): SessionFormValues {
  return normalizeMaxTokens(normalizeAskTimeout(values), baseline)
}

/**
 * Ключи, по которым форма отличается от эталона автосохранения (`baseline` —
 * последний синхронизированный снимок серверных значений). Сравнение
 * нормализованное: неактивный/нулевой таймаут и невалидный ввод лимита правкой
 * не считаются (см. `normalizeAskTimeout`/`normalizeMaxTokens`).
 *
 * Именно этот набор (а не сравнение с текущими `session.settings`) решает, есть
 * ли что сохранять: внешнее изменение настроек само по себе — не локальная
 * правка, иначе два клиента затирали бы изменения друг друга бесконечно.
 */
export function changedFormKeys(
  values: SessionFormValues,
  baseline: SessionFormValues,
): Array<keyof SessionFormValues> {
  const formForCompare = normalizeFormForCompare(values, baseline)
  const baselineForCompare = normalizeFormForCompare(baseline, baseline)
  return (Object.keys(formForCompare) as Array<keyof SessionFormValues>)
    .filter((key) => formForCompare[key] !== baselineForCompare[key])
}

/**
 * По-полевое равенство двух слепков формы без нормализации: «пользователь не
 * менял форму с момента, когда снимок был отправлен на сервер».
 */
export function sameFormValues(a: SessionFormValues, b: SessionFormValues): boolean {
  return (Object.keys(a) as Array<keyof SessionFormValues>).every((key) => a[key] === b[key])
}

/**
 * Нормализованный слепок формы из настроек сессии: отсутствующие ключи заменяются
 * дефолтами формы, `askTimeoutMs` — эффективным значением (per-session override или
 * глобальный дефолт). Используется и для гидратации, и как источник эталона
 * автосохранения (`baseline`; сравнение `form` ↔ `baseline` через `changedFormKeys`).
 */
export function formValuesFromSettings(
  settings: Record<string, unknown> | undefined,
  defaultAskTimeoutMs: number,
): SessionFormValues {
  const s = settings ?? {}
  const permCfg = s.permission as { askTimeoutMs?: number } | undefined
  const effMs = permCfg?.askTimeoutMs !== undefined ? permCfg.askTimeoutMs : defaultAskTimeoutMs
  const rc = s.routingContent as Record<string, { provider?: string; model?: string }> | undefined
  const resc = s.routingEscalation as Record<string, unknown> | undefined
  const rcost = s.routingCost as Record<string, unknown> | undefined
  const sar = s.subagentRouting as Record<string, unknown> | undefined
  return {
    debugEnabled: (s.debugEnabled as boolean | undefined) ?? false,
    routingEnabled: (s.routingEnabled as boolean | undefined) ?? false,
    routingStrategy: (s.routingStrategy as SessionFormValues['routingStrategy'] | undefined) ?? 'auto',
    routingContentCodingProvider: rc?.coding?.provider ?? '',
    routingContentCodingModel: rc?.coding?.model ?? '',
    routingContentChatProvider: rc?.chat?.provider ?? '',
    routingContentChatModel: rc?.chat?.model ?? '',
    routingContentResearchProvider: rc?.research?.provider ?? '',
    routingContentResearchModel: rc?.research?.model ?? '',
    routingEscalationEnabled: (resc?.enabled as boolean | undefined) ?? false,
    routingEscalationFallbackProvider: (resc?.fallbackProvider as string | undefined) ?? '',
    routingEscalationFallbackModel: (resc?.fallbackModel as string | undefined) ?? '',
    routingEscalationMinLength: (resc?.minLength as number | undefined) ?? 10,
    routingCostEnabled: (rcost?.enabled as boolean | undefined) ?? false,
    routingCostCheapProvider: (rcost?.cheapProvider as string | undefined) ?? '',
    routingCostCheapModel: (rcost?.cheapModel as string | undefined) ?? '',
    routingCostMaxTokens: (rcost?.maxCheapTokens as number | undefined) ?? 500,
    routingSubagentEnabled: (sar?.enabled as boolean | undefined) ?? false,
    routingSubagentModel: (sar?.model as string | undefined) ?? '',
    routingSubagentProvider: (sar?.provider as string | undefined) ?? '',
    microFirst: (s.microFirst as boolean | undefined) ?? false,
    microConfidenceThreshold: (s.microConfidenceThreshold as number | undefined) ?? 0.8,
    embeddingEnabled: (s.embeddingEnabled as boolean | undefined) ?? false,
    embedProvider: (s.embedProvider as string | undefined) ?? '',
    embedModel: (s.embedModel as string | undefined) ?? '',
    // ADR-084: opt-out — `false` принудительно отключает decision-уровень сессии;
    // отсутствие значения наследует глобальный `decision.enabled`.
    decisionFirst: (s.decisionFirst as boolean | undefined) ?? true,
    askTimeoutEnabled: permCfg?.askTimeoutMs !== 0,
    askTimeoutSec: String(Math.round(effMs / 1000)),
    // 0 = авто (резолв: каталог модели → `llm.maxTokens`); отсутствие ключа — тоже авто.
    maxTokens: String(typeof s.maxTokens === 'number' ? s.maxTokens : 0),
  }
}

/**
 * Тело `PATCH /sessions/:id`, идентичное прежнему `handleSave`: семантика `askTimeout`
 * сохранена (0 — «без таймаута»; значение, равное глобальному дефолту, не пишем как
 * override, сессия следует дефолту).
 */
export function buildSettingsBody(
  values: SessionFormValues,
  session: { id: string; settings: Record<string, unknown> },
  provider: string | null,
  model: string | null,
  defaultAskTimeoutMs: number,
): Record<string, unknown> {
  const currentPermission = session.settings.permission as Record<string, unknown> | undefined
  const enteredMs = Math.round((Number(values.askTimeoutSec) || 0) * 1000)
  let permissionSettings: Record<string, unknown> | undefined
  if (values.askTimeoutEnabled) {
    if (enteredMs === defaultAskTimeoutMs) {
      if (currentPermission && 'askTimeoutMs' in currentPermission) {
        const rest = { ...currentPermission }
        delete rest.askTimeoutMs
        permissionSettings = rest
      } else {
        permissionSettings = currentPermission
      }
    } else {
      permissionSettings = { ...(currentPermission ?? {}), askTimeoutMs: enteredMs }
    }
  } else {
    permissionSettings = { ...(currentPermission ?? {}), askTimeoutMs: 0 }
  }

  // Гигиена автосейва: не пишем пустой `permission: {}` (создаёт «мусорный»
  // override, маскирующий дефолт). Если в результате не осталось ключей —
  // ключ `permission` из настроек вовсе опускается, сессия следует дефолту.
  if (permissionSettings && Object.keys(permissionSettings).length === 0) {
    permissionSettings = undefined
  }

  // `permission` пересобирается ниже; исключаем исходное значение из spread,
  // чтобы пустой объект не «просачивался» через `...session.settings`.
  const restSettings = { ...session.settings }
  delete restSettings.permission
  // ADR-084: `decisionFirst` пишем только при явном opt-out; отсутствие ключа
  // наследует глобальный `decision.enabled` (иначе любой автосейв отключал бы
  // decision-уровень для всех сессий).
  delete restSettings.decisionFirst
  // PROP-135 Ф6b: профиль исполнения сохраняется отдельной секцией (немедленный
  // автосейв `{ settings: { executorProfile } }`, сервер сливает настройки).
  // Из тела общего автосейва ключ исключаем: иначе снимок формы, сделанный до
  // смены профиля, вернул бы старое значение.
  delete restSettings.executorProfile
  // PROP-135 (браузерный контур): браузерный профиль — своя секция и свой
  // немедленный автосейв; из общего снимка исключаем по той же причине.
  delete restSettings.browserProfile

  // Лимит ответа: невалидный ввод не сохраняется (тело не должно уносить NaN/выход
  // за диапазон) — оставляем серверное значение, чтобы автосейв другого поля не сбросил его.
  const sessionMaxTokens = typeof session.settings.maxTokens === 'number' ? session.settings.maxTokens : 0
  const parsedMaxTokens = parseMaxTokens(values.maxTokens)

  return {
    ...restSettings,
    provider,
    model,
    maxTokens: parsedMaxTokens ?? sessionMaxTokens,
    debugEnabled: values.debugEnabled,
    routingEnabled: values.routingEnabled,
    routingStrategy: values.routingStrategy,
    routingContent: {
      coding: { provider: values.routingContentCodingProvider, model: values.routingContentCodingModel },
      chat: { provider: values.routingContentChatProvider, model: values.routingContentChatModel },
      research: { provider: values.routingContentResearchProvider, model: values.routingContentResearchModel },
    },
    routingEscalation: {
      enabled: values.routingEscalationEnabled,
      fallbackProvider: values.routingEscalationFallbackProvider,
      fallbackModel: values.routingEscalationFallbackModel,
      checks: ['min_length' as const],
      minLength: values.routingEscalationMinLength,
    },
    routingCost: {
      enabled: values.routingCostEnabled,
      cheapProvider: values.routingCostCheapProvider,
      cheapModel: values.routingCostCheapModel,
      maxCheapTokens: values.routingCostMaxTokens,
    },
    subagentRouting: {
      enabled: values.routingSubagentEnabled,
      model: values.routingSubagentModel,
      provider: values.routingSubagentProvider || undefined,
    },
    microFirst: values.microFirst,
    microConfidenceThreshold: values.microConfidenceThreshold,
    embeddingEnabled: values.embeddingEnabled,
    embedProvider: values.embedProvider,
    embedModel: values.embedModel,
    // ADR-084: opt-out decision-уровня — `false` только при явном выключении.
    ...(values.decisionFirst ? {} : { decisionFirst: false }),
    ...(permissionSettings ? { permission: permissionSettings } : {}),
  }
}
