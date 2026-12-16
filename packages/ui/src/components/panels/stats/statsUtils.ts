import type { PromptToolDetail, McpServerEffective } from '@itphx/synth-shared'
import type { PromptInfoResponse, EffectiveSkillEntry } from '@/lib/api/synthApi'
import { DEFAULT_CHARS_PER_TOKEN } from '@/lib/formatStats'

/**
 * Легенда цветов метрик статистики: фиксированный слот палитры темы
 * (`--palette-N`, `palette.colors`). Одна метрика — один слот во всех секциях,
 * чтобы подпись и цвет совпадали; хардкод Tailwind-палитры не использовать
 * (см. `docs/UI-KIT.md`). Слоты подобраны по тону близко к прежним цветам.
 */
export const METRIC_COLORS = {
  input: 'var(--palette-11)',
  output: 'var(--palette-7)',
  cacheRead: 'var(--palette-3)',
  cacheWrite: 'var(--palette-13)',
  reasoning: 'var(--palette-15)',
  cacheHit: 'var(--palette-9)',
  speed: 'var(--palette-2)',
  duration: 'var(--palette-10)',
  cost: 'var(--palette-5)',
  subagents: 'var(--palette-8)',
  memoryFacts: 'var(--palette-4)',
  memoryRecall: 'var(--palette-12)',
} as const

export function dash(v: number | undefined, format: (v: number) => string): string {
  if (v === undefined) return '\u2014'
  return format(v)
}

/** Сумма двух возможно-undefined значений: undefined, только если оба не заданы. */
export function sumDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined
  return (a ?? 0) + (b ?? 0)
}

/** C2b: добавляет стоимость в валютную карту; отсутствующая валюта → USD. */
export function addCost(map: Record<string, number>, value: number | undefined, currency?: string): void {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return
  const key = currency || 'USD'
  map[key] = (map[key] ?? 0) + value
}

/** C2b: сливает мультивалютную карту в целевую (без смешивания валют). */
export function addCostMap(target: Record<string, number>, map?: Record<string, number>): void {
  if (!map) return
  for (const [currency, value] of Object.entries(map)) addCost(target, value, currency)
}

/**
 * C2b: карта стоимости по валютам. Если `cost_by_currency` нет/пуста (старые
 * данные) — fallback на `cost_usd` как USD.
 */
export function costMapOrFallback(
  map: Record<string, number> | undefined,
  costUsd: number | undefined,
): Record<string, number> | undefined {
  const hasValue = !!map && Object.values(map).some((v) => Number.isFinite(v) && v > 0)
  if (hasValue) return map
  if (costUsd !== undefined) return { USD: costUsd }
  return undefined
}

/** Округлённый процент из доли 0..1 (для серверных `cache_hit_rate`). */
export function pct(rate: number): string {
  return `${Math.round(rate * 100)}%`
}

/** ADR-070 §2.5: подпись hit/miss последнего хода (из `promptMeta`). */
export function promptCacheLabel(
  info: PromptInfoResponse,
  t: (key: string) => string,
  format: (v: number) => string,
): string {
  const meta = info.lastPromptMeta
  if (!meta) return '\u2014'
  const verdict = meta.expected === 'hit'
    ? t('rightPanel.stats.promptHit')
    : t('rightPanel.stats.promptMiss')
  const cached = meta.cachedTokens > 0 ? ` · ${format(meta.cachedTokens)}` : ''
  return `${verdict} · gen ${meta.generation}${cached}`
}

/**
 * ADR-071 §2.6: подпись доступности встроенного тула. В режиме `available`
 * недоступные тулы не уходят в запрос — помечаем их как скрытые; в
 * `consistency` показываем причину (переключить режим / делегировать роли).
 */
export function toolAvailabilityLabel(
  tool: PromptToolDetail,
  toolsPolicy: string | undefined,
  t: (key: string) => string,
): string {
  if (tool.available) return t('rightPanel.stats.toolAvailable')
  if (toolsPolicy === 'available') return t('rightPanel.stats.toolHidden')
  if (tool.reason === 'role') return t('rightPanel.stats.toolUnavailableRole')
  if (tool.reason === 'mode') return t('rightPanel.stats.toolUnavailableMode')
  if (tool.reason === 'dependency') return t('rightPanel.stats.toolUnavailableDependency')
  return t('rightPanel.stats.toolUnavailable')
}

/** ADR-071 §2.6: подпись доступности MCP-сервера (disabled + причина). */
export function mcpAvailabilityLabel(server: McpServerEffective, t: (key: string) => string): string {
  if (server.enabled) return t('rightPanel.stats.toolAvailable')
  if (!server.reason) return t('rightPanel.stats.mcpDisabled')
  const reason = t(`rightPanel.stats.mcpReason.${server.reason}`)
  return `${t('rightPanel.stats.mcpDisabled')} · ${reason}`
}

/** ADR-126 §7: подпись доступности скилла (capability-aware). */
export function skillAvailabilityLabel(skill: EffectiveSkillEntry, t: (key: string) => string): string {
  return skill.available ? t('rightPanel.stats.toolAvailable') : t('rightPanel.stats.toolUnavailable')
}

/** ADR-126 §7: подпись «включён в сессии» (disabled + причина). */
export function skillEnabledLabel(skill: EffectiveSkillEntry, t: (key: string) => string): string {
  if (!skill.disabled) return t('rightPanel.stats.skillEnabled')
  if (!skill.disabledReason) return t('rightPanel.stats.mcpDisabled')
  return `${t('rightPanel.stats.mcpDisabled')} · ${t(`rightPanel.stats.skillDisabledReason.${skill.disabledReason}`)}`
}

/**
 * ADR-126 §7: источник записи скилла — `session` (включён/выключен в сессии),
 * `project` (гейт проекта) или `stable` (системный каталог промпта).
 */
export function skillSourceLabel(skill: EffectiveSkillEntry, t: (key: string) => string): string {
  if (skill.level === 'session' || skill.disabledReason === 'session') {
    return t('rightPanel.stats.skillSource.session')
  }
  if (skill.disabledReason === 'project') return t('rightPanel.stats.skillSource.project')
  return t('rightPanel.stats.skillSource.stable')
}

/**
 * ADR-126 §7: локальная оценка вклада скилла в каталог промпта —
 * строка `name` + `description`. `~` — оценка, ratio берётся из манифеста.
 */
export function skillTokenEstimate(
  skill: EffectiveSkillEntry,
  ratio: number | undefined,
  format: (v: number) => string,
): string {
  const chars = skill.name.length + skill.description.length
  const est = Math.ceil(chars / (ratio ?? DEFAULT_CHARS_PER_TOKEN))
  return `~${format(est)}`
}

/**
 * ADR-071 §2.6: оценка токенов. `~` — оценка без калибровки (`ratio` = дефолт
 * chars-per-token), без `~` — калиброванный ratio модели. Пусто → прочерк.
 */
export function tokenEstimate(
  estTokens: number | undefined,
  ratio: number | undefined,
  format: (v: number) => string,
): string {
  if (estTokens === undefined) return '\u2014'
  const calibrated = ratio !== undefined && ratio !== DEFAULT_CHARS_PER_TOKEN
  return `${calibrated ? '' : '~'}${format(estTokens)}`
}

/** Тултип-пояснение к оценке токенов: символы и применённый ratio. */
export function tokenEstimateTitle(
  estTokens: number | undefined,
  ratio: number | undefined,
  chars: number | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): string | undefined {
  if (estTokens === undefined) return undefined
  return t('rightPanel.stats.tokenEstimate', {
    tokens: estTokens,
    chars: chars ?? 0,
    ratio: ratio ?? DEFAULT_CHARS_PER_TOKEN,
  })
}
