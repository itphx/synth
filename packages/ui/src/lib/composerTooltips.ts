/**
 * Тексты подсказок кнопок тулбара композера.
 *
 * Вынесено из компонентов, чтобы «что показывать» было покрыто тестами без
 * Radix-тултипа: в jsdom наведение не воспроизводится, а правила отбора строк
 * (например, «окно контекста только если оно задано») важны и проверяемы.
 */

/** Строка подсказки; `muted` — второстепенная (провайдер, окно, описание). */
export interface ComposerTooltipLine {
  text: string
  muted?: boolean
}

/** Части подсказки выбора модели: провайдер, модель, техническое имя, окно. */
export interface ModelTooltipParts {
  provider?: string
  model?: string
  technical?: string
  context?: string
}

export interface ModelTooltipInput {
  providerName?: string | null
  /** Видимое имя модели (`displayName`, иначе `name`) — то, что в подписи. */
  modelName?: string | null
  /**
   * Техническое имя модели (`ModelConfig.name` — идентификатор у провайдера).
   * Показывается **только** когда отличается от видимого: иначе строка
   * дублировала бы подпись.
   */
  technicalName?: string | null
  /** Подпись строки технического имени (i18n, напр. «Техническое имя»). */
  technicalLabel?: string
  /** Размер контекстного окна модели; `0`/`null`/`undefined` — не задан. */
  contextWindow?: number | null
  /** Подпись строки окна (i18n, напр. «Контекстное окно»). */
  contextLabel: string
}

/**
 * Подсказка модели: провайдер, название, техническое имя (если отличается от
 * видимого) и размер контекстного окна — последнее только если оно реально
 * задано (каталог часто отдаёт `contextWindow: 0` для неизвестных моделей, и
 * строка «Контекстное окно: 0» была бы враньём).
 */
export function modelTooltipParts(input: ModelTooltipInput): ModelTooltipParts {
  const parts: ModelTooltipParts = {}
  const provider = (input.providerName ?? '').trim()
  if (provider) parts.provider = provider
  const model = (input.modelName ?? '').trim()
  if (model) parts.model = model
  const technical = (input.technicalName ?? '').trim()
  if (technical && technical !== model) {
    const label = (input.technicalLabel ?? '').trim()
    parts.technical = label ? `${label}: ${technical}` : technical
  }
  const window = input.contextWindow
  if (typeof window === 'number' && Number.isFinite(window) && window > 0) {
    parts.context = `${input.contextLabel}: ${window.toLocaleString()}`
  }
  return parts
}

/**
 * Готовая подсказка для `title` кнопки (многострочная): единый механизм UI — глобальный
 * `TitleTooltipBridge`, который показывает `title` кастомным тултипом в стиле кита
 * (нативные браузерные подсказки и отдельный Radix-тултип не используем — иначе
 * вид отличается от соседних кнопок тулбара). Пустые строки не попадают.
 */
export function modelTooltipText(input: ModelTooltipInput): string {
  const parts = modelTooltipParts(input)
  return [parts.provider, parts.model, parts.technical, parts.context].filter(Boolean).join('\n')
}

/** Части подсказки выбора агента: имя и описание роли. */
export interface AgentTooltipParts {
  name?: string
  description?: string
}

export interface AgentTooltipInput {
  displayName?: string | null
  /** Описание роли агента; пустое — подсказка без второй строки. */
  description?: string | null
  /** Запасное имя (id активного агента), если `displayName` пуст. */
  fallbackName?: string | null
}

/**
 * Подсказка агента: имя (или id) и описание. Описание обрезается по краям и не
 * показывается, если пустое — иначе остаётся «висящая» пустая строка.
 */
export function agentTooltipParts(input: AgentTooltipInput): AgentTooltipParts {
  const parts: AgentTooltipParts = {}
  const name = (input.displayName ?? '').trim() || (input.fallbackName ?? '').trim()
  if (name) parts.name = name
  const description = (input.description ?? '').trim()
  if (description) parts.description = description
  return parts
}

/** Готовая подсказка агента для `title` (см. `modelTooltipText`). */
export function agentTooltipText(input: AgentTooltipInput): string {
  const parts = agentTooltipParts(input)
  return [parts.name, parts.description].filter(Boolean).join('\n')
}

/**
 * Строки подсказки модели с акцентами: модель — обычная, провайдер и размер окна
 * — приглушённые. Ими `TitleTooltipBridge` рисует тултип с иерархией.
 */
export function modelTooltipLines(input: ModelTooltipInput): ComposerTooltipLine[] {
  const parts = modelTooltipParts(input)
  const lines: ComposerTooltipLine[] = []
  if (parts.provider) lines.push({ text: parts.provider, muted: true })
  if (parts.model) lines.push({ text: parts.model })
  if (parts.technical) lines.push({ text: parts.technical, muted: true })
  if (parts.context) lines.push({ text: parts.context, muted: true })
  return lines
}

/** Строки подсказки агента: имя — обычное, описание — приглушённое. */
export function agentTooltipLines(input: AgentTooltipInput): ComposerTooltipLine[] {
  const parts = agentTooltipParts(input)
  const lines: ComposerTooltipLine[] = []
  if (parts.name) lines.push({ text: parts.name })
  if (parts.description) lines.push({ text: parts.description, muted: true })
  return lines
}

/** Части подсказки выбранного балансира (ADR-156). */
export interface BalancerTooltipInput {
  /** Имя группы (`displayName`, иначе `id`). */
  label: string
  /** Метка «балансир» (i18n). */
  badge: string
  /** Статус пары: фактическая пара резолва либо «определится после первого хода». */
  caption: string
  /** Подпись строки состава (i18n, напр. «Состав»). */
  compositionLabel: string
  /** Состав группы `provider/model, …`; пусто — строки нет. */
  composition: string
}

/**
 * Строки подсказки балансира: имя группы, метка, статус пары и состав.
 *
 * Вынесено из компонента, чтобы правило отбора строк было покрыто тестом без
 * Radix-тултипа (в jsdom наведение не воспроизводится).
 */
export function balancerTooltipLines(input: BalancerTooltipInput): ComposerTooltipLine[] {
  const lines: ComposerTooltipLine[] = []
  const label = (input.label ?? '').trim()
  if (label) lines.push({ text: label })
  const badge = (input.badge ?? '').trim()
  if (badge) lines.push({ text: badge, muted: true })
  const caption = (input.caption ?? '').trim()
  if (caption) lines.push({ text: caption, muted: true })
  const composition = (input.composition ?? '').trim()
  if (composition) {
    const compositionLabel = (input.compositionLabel ?? '').trim()
    lines.push({
      text: compositionLabel ? `${compositionLabel}: ${composition}` : composition,
      muted: true,
    })
  }
  return lines
}

/** Готовая подсказка балансира для `title` (см. `modelTooltipText`). */
export function balancerTooltipText(input: BalancerTooltipInput): string {
  return balancerTooltipLines(input).map((line) => line.text).join('\n')
}
