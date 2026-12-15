// ADR-118: рендер сообщения по частям.
//
// Части приходят двумя путями:
// - `Part[]` в DTO сообщения (`GET /sessions/:id/messages`) — `{id, type, data}`;
// - живое состояние (`part.delta`/`part.updated`) — накопленный текст части.
//
// Идентификаторы частей детерминированные (ADR-118 §1): текст —
// `msg:text:<ordinal>`, вызов инструмента — `callId`. Порядок частей внутри
// сообщения — по порядковому номеру текстовой части, остальные — по id.

import type { Part, PartType } from '@itphx/synth-shared/types'
import type {
  IntermediateTextBlockData,
  LivePart,
  LiveToolCall,
  MessageData,
  ReasoningBlockData,
} from '@/stores/chatStore'

/** Идентификатор текстовой части (`msg:text:<ordinal>`). */
export const TEXT_PART_PREFIX = 'msg:text:'

/** Порядковый номер текстовой части по её id; `null` — не текстовая. */
export function textPartOrdinal(partId: string): number | null {
  if (!partId.startsWith(TEXT_PART_PREFIX)) return null
  const n = Number.parseInt(partId.slice(TEXT_PART_PREFIX.length), 10)
  return Number.isFinite(n) ? n : null
}

/**
 * Текст части: строковые данные (`makeTextPart`) или объект `{text}` —
 * обе формы встречаются в DTO.
 */
export function partText(data: unknown): string {
  if (typeof data === 'string') return data
  if (data && typeof data === 'object') {
    const text = (data as { text?: unknown }).text
    if (typeof text === 'string') return text
  }
  return ''
}

/**
 * Есть ли у сообщения контент (ADR-118 §5).
 *
 * Пустое живое сообщение шага (`content: ''`, `parts: []`) контентом **не**
 * считается: по нему индикатор «идёт» должен жить у реплики пользователя, а
 * не в пустом сегменте ответа.
 */
export function messageHasContent(message: MessageData): boolean {
  if (typeof message.content === 'string' && message.content.trim() !== '') return true
  for (const part of message.parts ?? []) {
    if (!part) continue
    if (partText(part.data).trim() !== '') return true
    // Нетекстовая часть (вызов тула, медиа) — тоже контент.
    if (part.type !== 'text' && part.type !== 'reasoning') return true
  }
  return false
}

/**
 * Признаки хода, нужные предикату «контент хода уже был» (ADR-118 §5).
 *
 * Структурный тип (не `ActiveTurn`): хелпер не должен тянуть стор в
 * `lib/` — наоборот, `lib/messageParts` уже знает только типы сообщений.
 */
export interface TurnContentProbe {
  /** Id хода (`turn_id` сообщений хода). */
  turnId?: string | null
  /** Id сообщения текущего шага (живое сообщение хода). */
  messageId?: string | null
  /** Флаг «контент хода начался» (живой ход, ADR-118 §5). */
  contentStarted?: boolean
}

/**
 * Контент хода уже был? (ADR-118 §5) — **единый предикат**.
 *
 * До первой части ответа индикатор «идёт» живёт у реплики пользователя,
 * после — в живом сегменте ответа (или в строке активности хода). Признак:
 *
 * - ход помечен флагом `contentStarted` (живой ход: пришла первая часть);
 * - либо у хода есть assistant-сообщение с непустыми частями/текстом/вызовом
 *   инструмента — после перезагрузки флага в сторе нет, контент считается по
 *   истории (сообщения хода адресуются по `turn_id`, живое сообщение шага —
 *   по `messageId`).
 *
 * `fallback` — сообщение шага, если оно не адресуется по `turn_id` (например,
 * при восстановлении хода по `current_stream`).
 */
export function turnHasContent(
  messages: MessageData[],
  turn: TurnContentProbe | null | undefined,
  fallback?: MessageData | null,
): boolean {
  if (!turn) return false
  if (turn.contentStarted === true) return true
  const turnId = turn.turnId
  const messageId = turn.messageId
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const belongsToTurn =
      (!!turnId && message.turn_id === turnId) || (!!messageId && message.id === messageId)
    if (!belongsToTurn) continue
    if (messageHasContent(message)) return true
  }
  if (fallback && messageHasContent(fallback)) return true
  return false
}

/**
 * Вызов инструмента в форме UI (имя есть — карточку рисовать можно).
 *
 * Форма UI — `{name, args, result, …}`. Сырой вызов провайдера
 * (`{type:'function', function:{name, arguments}}`) карточкой **не** является:
 * имени и аргументов в форме UI у него нет, а карточка вызова приходит в
 * финальном сообщении хода (с результатом) — её и рисуем.
 */
export type UiToolCall = NonNullable<MessageData['tool_calls']>[number] & { name: string }

/**
 * Вызовы инструментов из устаревшего поля `tool_calls` сообщения (история до
 * ADR-118). Сырые вызовы провайдера отбрасываются — см. `UiToolCall`.
 */
export function legacyToolCallsOf(toolCalls: MessageData['tool_calls']): LiveToolCall[] {
  if (!toolCalls || toolCalls.length === 0) return []
  return toolCalls
    .filter((tc): tc is UiToolCall => typeof tc.name === 'string' && tc.name.length > 0)
    .map((tc) => ({
      callId: tc.id || `tc_${Math.random().toString(36).slice(2, 8)}`,
      name: tc.name,
      args: tc.args ?? {},
      status: 'done' as const,
      result: tc.result,
      startedAt: tc.started_at || '',
      completedAt: tc.completed_at,
      iteration: tc.iteration || 0,
      parentCallId: undefined,
    }))
}

/**
 * Блоки рассуждений сообщения.
 *
 * Источник — поле `reasoning_blocks`; у истории до ADR-118 рассуждения лежат
 * одной строкой (`reasoning`) и дробятся по разделителю `\n\n---\n\n`.
 */
export function reasoningBlocksOf(message: MessageData): ReasoningBlockData[] {
  if (message.reasoning_blocks && message.reasoning_blocks.length > 0) {
    return message.reasoning_blocks
  }
  if (message.reasoning) {
    return message.reasoning.split('\n\n---\n\n').map((text, i) => ({ text, iteration: i }))
  }
  return []
}

/** Промежуточные тексты прошлых шагов: поле сообщения, затем `metadata`. */
export function intermediateTextBlocksOf(message: MessageData): IntermediateTextBlockData[] {
  if (message.intermediate_text_blocks && message.intermediate_text_blocks.length > 0) {
    return message.intermediate_text_blocks
  }
  const fromMetadata = message.metadata?.intermediate_text_blocks as
    | IntermediateTextBlockData[]
    | undefined
  if (fromMetadata && fromMetadata.length > 0) {
    return fromMetadata
  }
  return []
}

/** Часть → «живая» форма (накопленный текст + структурные данные). */
export function toLivePart(part: Part): LivePart {
  return {
    id: part.id,
    type: part.type,
    text: partText(part.data),
    data: part.data,
    ...(part.metadata ? { metadata: part.metadata } : {}),
  }
}

/**
 * Порядок частей внутри сообщения: текстовые — по порядковому номеру
 * (`msg:text:<ordinal>`), остальные — после текстовых, по id (стабильно).
 */
export function sortLiveParts(parts: LivePart[]): LivePart[] {
  return [...parts].sort((a, b) => {
    const ao = textPartOrdinal(a.id)
    const bo = textPartOrdinal(b.id)
    if (ao !== null && bo !== null) return ao - bo
    if (ao !== null) return -1
    if (bo !== null) return 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/** Объект-словарь (не null и не массив) — форма аргументов вызова инструмента. */
function isArgsRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Аргументы вызова инструмента из данных части (или сырого `tool_call`).
 *
 * Провайдеры отдают аргументы по-разному: JSON-строкой
 * (`function.arguments`, OpenAI-совместимые) или **объектом** (ollama —
 * `_normalizeToolArguments`, anthropic — `block.input || {}`). Сервер принимает
 * обе формы и исполняет вызов с настоящими аргументами, поэтому UI обязан
 * читать обе — иначе живая карточка показывает «Аргументы: {}», хотя вызов
 * исполнен с аргументами (после перезагрузки они видны: идут из
 * `metadata.tool_results`).
 *
 * Приоритет: `function.arguments` (объект, затем JSON-строка, если разобралась
 * в объект) → `args`. Битый JSON / не-объект — не падаем, берём `args`.
 */
export function resolveToolCallArgs(
  data: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const d = isArgsRecord(data) ? data : {}
  const fn = isArgsRecord(d.function) ? d.function : undefined
  const raw: unknown = fn?.arguments
  if (isArgsRecord(raw)) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isArgsRecord(parsed)) return parsed
    } catch {
      // Аргументы не JSON — фоллбэк на `data.args`.
    }
  }
  return isArgsRecord(d.args) ? d.args : {}
}

/**
 * Сырой вызов провайдера (`{type:'function', function:{name, arguments}}`) →
 * форма частей UI (`{name, args}`).
 *
 * Иначе live-карточка тула остаётся без имени («unknown»): имя тула лежит в
 * `function.name`, а аргументы — в `function.arguments` (JSON-строка либо
 * объект — см. `resolveToolCallArgs`).
 *
 * Нормализация выполняется **внутри** `buildPartsView` — любой вызов сборки
 * даёт карточку с именем тула (вызывать её вручную не нужно).
 */
export function normalizeLiveToolPart(part: LivePart): LivePart {
  if (part.type !== 'tool_use') return part
  const d = (part.data ?? {}) as Record<string, unknown>
  const fn = d.function as { name?: unknown; arguments?: unknown } | undefined
  if (!fn || typeof fn.name !== 'string' || fn.name.length === 0) return part
  return { ...part, data: { ...d, name: fn.name, args: resolveToolCallArgs(d) } }
}

/** Часть `tool_use` → инструментальный вызов (для рендера `ToolCallPart`). */
export function partToToolCall(part: LivePart): LiveToolCall | null {
  if (part.type !== 'tool_use') return null
  // Нормализация идемпотентна: сырой вызов провайдера (`data.function`) тоже
  // даёт карточку с именем и аргументами, а не `unknown`/`{}`.
  const d = (normalizeLiveToolPart(part).data ?? {}) as Record<string, unknown>
  const name = typeof d.name === 'string' ? d.name : 'unknown'
  const args = resolveToolCallArgs(d)
  const rawResult = d.result as
    | { content: string; isError?: boolean; metadata?: Record<string, unknown> }
    | undefined
  // `queued` — посеянная после reload карточка нестартовавшего вызова;
  // результат (если он всё-таки есть) всё равно даёт `done`.
  const status: LiveToolCall['status'] = d.status === 'done' || rawResult
    ? 'done'
    : d.status === 'queued'
      ? 'queued'
      : 'running'
  return {
    callId: part.id,
    name,
    args,
    status,
    result: rawResult,
    startedAt: typeof d.startedAt === 'string' ? d.startedAt : '',
    completedAt: typeof d.completedAt === 'string' ? d.completedAt : undefined,
    iteration: typeof d.iteration === 'number' ? d.iteration : 0,
    parentCallId: typeof d.parentCallId === 'string' ? d.parentCallId : undefined,
    // Живой прогресс саб-агента (ADR-111/ADR-070): размышления и промежуточный
    // текст приходят дельтами в данные части `task` и должны попасть в
    // карточку. Без этого синхронный саб-агент в основной сессии показывал
    // только PROMPT: `getSubagentData` читал результат, а результата ещё нет.
    subagentReasoningBlocks: d.subagentReasoningBlocks as ReasoningBlockData[] | undefined,
    subagentIntermediateTextBlocks: d.subagentIntermediateTextBlocks as IntermediateTextBlockData[] | undefined,
  }
}

/** Часть `tool_result` → результат вызова инструмента. */
export function partToToolResult(
  part: LivePart,
): { callId: string; content: string; isError?: boolean; metadata?: Record<string, unknown> } | null {
  if (part.type !== 'tool_result') return null
  const d = (part.data ?? {}) as Record<string, unknown>
  const callId =
    (typeof d.tool_use_id === 'string' && d.tool_use_id) ||
    (typeof d.toolCallId === 'string' && d.toolCallId) ||
    part.id
  return {
    callId,
    content: typeof d.content === 'string' ? d.content : '',
    ...(typeof d.isError === 'boolean' ? { isError: d.isError } : {}),
    ...(d.metadata && typeof d.metadata === 'object'
      ? { metadata: d.metadata as Record<string, unknown> }
      : {}),
  }
}

/**
 * Live-части для рендера сообщения.
 *
 * - **во время шага** (`status: 'streaming'`) — источник истины;
 * - у **финального** сообщения:
 *   - пока части из истории не пришли (окно между `step.finished` и ответом
 *     `GET /messages`) — live-части остаются фоллбеком, иначе текст, который
 *     пользователь уже видел, исчезал бы на миг (ADR-118 §5);
 *   - когда части из истории пришли — текст и рассуждения берутся **только**
 *     из dto: id частей `msg:text:<ordinal>` совпадают у разных шагов, и
 *     «застрявшие» live-части давали бы в блоке хода текст чужого шага;
 *     а **tool-части** (id = `callId`, коллизий с `msg:text:*`/`msg:reasoning:*`
 *     нет) мержутся с dto-частими по `id` — карточки инструментов шага не
 *     должны пропадать между `step.finished` и приходом истории (ядро
 *     публикует `step.finished` до запуска тулов, результат приходит позже
 *     через `tool_call.result`).
 */
export function resolveLiveParts(
  liveParts: LivePart[] | undefined,
  opts: { isLive: boolean; dtoParts?: Part[] | null },
): LivePart[] | undefined {
  if (!liveParts || liveParts.length === 0) return undefined
  if (opts.isLive) return liveParts
  const dtoParts = opts.dtoParts ?? []
  if (dtoParts.length === 0) return liveParts
  // Финальное сообщение: текст/reasoning — только из dto, tool-части — мерж.
  // Live-часть вызова **важнее** dto-снимка того же вызова: dto сохраняется
  // на финале шага (до запуска тула), а результат приходит позже
  // (`tool_call.result`) и живёт только в live-части.
  const toolParts = liveParts.filter(
    (part) => part.type === 'tool_use' || part.type === 'tool_result',
  )
  return toolParts.length > 0 ? toolParts : undefined
}

/** Представление сообщения по частям (ADR-118 §1). */
export interface PartsView {
  /** Итоговый текст сообщения (текстовые части по порядку). */
  text: string
  /** Блоки рассуждений (части `reasoning`). */
  reasoning: ReasoningBlockData[]
  /** Инструментальные вызовы (части `tool_use` + результаты `tool_result`). */
  toolCalls: LiveToolCall[]
  /** Медиа-части (вложения) — по id сообщения не меняются. */
  media: Part[]
}

/**
 * Запасные источники содержимого — для сообщений, у которых части ещё не
 * пришли (история до ADR-118): текст в `content`, рассуждения в
 * `reasoning_blocks`, вызовы инструментов в `tool_calls`.
 */
export interface PartsFallback {
  content?: string | null
  reasoningBlocks?: ReasoningBlockData[] | null
  toolCalls?: LiveToolCall[] | null
}

/**
 * Собрать представление сообщения по частям.
 *
 * `live` — накопленное живое состояние (ADR-118 §4), `dto` — части из DTO.
 * Живые части имеют приоритет: они — источник истины для ст��мящего хода.
 * Если частей нет — берётся запасной источник (история до ADR-118).
 */
export function buildPartsView(
  dto: Part[] | null | undefined,
  live?: LivePart[],
  fallback?: PartsFallback,
): PartsView {
  const merged = new Map<string, LivePart>()
  for (const part of dto ?? []) merged.set(part.id, toLivePart(part))
  for (const part of live ?? []) merged.set(part.id, { ...merged.get(part.id), ...part })

  // Нормализация вызова провайдера → `{name, args}` — **внутри** сборки:
  // карточка инструмента всегда с именем, независимо от источника части
  // (dto или live).
  const ordered = sortLiveParts([...merged.values()].map(normalizeLiveToolPart))

  const textParts: LivePart[] = []
  const reasoning: ReasoningBlockData[] = []
  const toolParts: LivePart[] = []
  const resultParts: LivePart[] = []
  const media: Part[] = []

  for (const part of ordered) {
    switch (part.type as PartType) {
      case 'text':
        textParts.push(part)
        break
      case 'reasoning':
        reasoning.push({ text: part.text, iteration: reasoning.length })
        break
      case 'tool_use':
        toolParts.push(part)
        break
      case 'tool_result':
        resultParts.push(part)
        break
      case 'image':
      case 'audio':
      case 'video':
      case 'file':
        media.push({ id: part.id, type: part.type, data: part.data })
        break
      default:
        break
    }
  }

  // Текстовые части склеиваются в порядке ordinal (ADR-118 §1).
  const text = textParts.length > 0
    ? textParts.map((p) => p.text).join('\n\n')
    : (fallback?.content ?? '')

  const reasoningBlocks = reasoning.length > 0
    ? reasoning
    : (fallback?.reasoningBlocks ?? [])

  const calls = toolParts.map((part) => partToToolCall(part)).filter((c): c is LiveToolCall => c !== null)
  for (const result of resultParts) {
    const parsed = partToToolResult(result)
    if (!parsed) continue
    const target = calls.find((c) => c.callId === parsed.callId)
    if (target) {
      target.result = { content: parsed.content, isError: parsed.isError, metadata: parsed.metadata }
      target.status = 'done'
      target.completedAt = target.completedAt ?? new Date().toISOString()
    }
  }
  if (calls.length === 0 && fallback?.toolCalls) {
    calls.push(...fallback.toolCalls)
  }

  return { text, reasoning: reasoningBlocks, toolCalls: calls, media }
}

/** Живые части шага: список, карта по id (`partsBySession`) или ничего. */
export type LivePartsInput = LivePart[] | Record<string, LivePart> | null | undefined

/** Живые части в виде списка (`partsBySession` хранит карту по id части). */
export function livePartsList(input: LivePartsInput): LivePart[] | undefined {
  if (!input) return undefined
  if (Array.isArray(input)) return input.length > 0 ? input : undefined
  const values = Object.values(input)
  return values.length > 0 ? values : undefined
}

/**
 * Эффективный контент сегмента шага — **то же**, что уходит в рендер
 * `ChatMessage` (ADR-118 §1/§5).
 *
 * Единственная точка сборки: части из DTO + живые части шага
 * (`partsBySession`), фоллбеки истории до ADR-118 (`content`,
 * `reasoning_blocks`, `tool_calls`) и промежуточные тексты шага. Нужна и
 * рендеру (тело сегмента), и предикату видимости (`lib/segmentContent`) —
 * иначе решение «сегмент что-то рисует» считалось бы по другому набору данных,
 * чем сам рендер (регрессия: разделители появлялись только после перечитывания
 * истории, когда части приходили в DTO).
 */
export interface SegmentContent {
  /** Представление по частям: текст, рассуждения, вызовы, медиа. */
  partsView: PartsView
  /**
   * Промежуточные тексты шага: у сообщения шага `step_index > 0` их нет (тексты
   * прошлых шагов уже нарисованы в своих сегментах), совпадающие с основным
   * текстом не дублируются.
   */
  intermediateTextBlocks: IntermediateTextBlockData[]
}

/** Собрать эффективный контент сегмента (см. `SegmentContent`). */
export function buildSegmentContent(
  message: MessageData,
  livePartsInput?: LivePartsInput,
): SegmentContent {
  const liveParts = resolveLiveParts(livePartsList(livePartsInput), {
    isLive: message.status === 'streaming',
    dtoParts: message.parts,
  })
  const partsView = buildPartsView(message.parts, liveParts, {
    content: message.content,
    reasoningBlocks: reasoningBlocksOf(message),
    toolCalls: legacyToolCallsOf(message.tool_calls),
  })
  const isLaterStep = typeof message.step_index === 'number' && message.step_index > 0
  const blocks = isLaterStep ? [] : intermediateTextBlocksOf(message)
  const main = partsView.text.trim()
  const intermediateTextBlocks = main
    ? blocks.filter((block) => block.text.trim() !== main)
    : blocks
  return { partsView, intermediateTextBlocks }
}
