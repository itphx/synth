/**
 * ADR-095 (шаг 6a): персистентность сообщений оркестратора.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения. Класс
 * `ChatOrchestrator` сохраняет делегации `_saveAssistantMessage`,
 * `_getAssistantSecrets`, `_resolveAssistantStatus`; тип
 * `AssistantMessageStatus` реэкспортируется из `orchestrator.ts`
 * (публичный контракт).
 *
 * Шаги хода персистятся **пошагово** в цикле (`StreamMessageDraft`,
 * `engine/orchestrator/stream-persistence.ts`); этот модуль пишет финальное
 * сообщение хода (и сообщения отмены).
 */
import type { Message, MessageStatus, Part, PromptMeta, TokenUsage } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { SessionManager } from '../../sessions/manager.js';
import { resetRecoveryState } from '../../sessions/recovery.js';
import type { EventBus } from '../../events/bus.js';
import type { DebugCollector } from '../../debug.js';
import { makeReasoningParts, type ReasoningBlockLike } from '../reasoning-blocks.js';
import { withDeterministicPartIds } from './turn-events.js';
import { computeCacheHitRate, computeUsageCost, type UsageCost, type UsageCostBreakdown } from '../../providers/usage.js';
import type { ObfuscationMapStore } from '../gateway/index.js';
import { PLACEHOLDER_PATTERN } from '../gateway/index.js';
import { validateExpected } from '../context/prompt-state.js';
import { warning } from '../../logger.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import { sessionAxes } from '../../analytics/recorder.js';
import {
  aggregateSubagentStats,
  collectSubagentUsageByModel,
  computeMessageCost,
  type ModelPriceLoader,
} from './usage.js';

/**
 * ADR-070 §2.6: статус ответа ассистента для строки статистики в UI.
 * - `completed` — нормальный ответ (без префикса);
 * - `cancelled` — отменён пользователем («Стоп»);
 * - `stopped` — остановлен (отказ в туле / блокировка);
 * - `error` — ошибка/пустой ответ LLM;
 * - `limit` — достигнут лимит итераций (а также исчерпана серия
 *   продолжений обрезанного ответа — `session.output_limit_exhausted`);
 * - `interrupted` — генерация прервана пользователем (ADR-104 `interrupt`:
 *   ход продолжается, ответ — частичный).
 */
export type AssistantMessageStatus =
  | 'completed'
  | 'cancelled'
  | 'stopped'
  | 'error'
  | 'limit'
  | 'interrupted';

const ASSISTANT_MESSAGE_STATUSES: readonly AssistantMessageStatus[] = [
  'completed', 'cancelled', 'stopped', 'error', 'limit', 'interrupted',
];

/** Валидный ли статус (защита от произвольного значения в metadata.status). */
export function isAssistantMessageStatus(value: unknown): value is AssistantMessageStatus {
  return typeof value === 'string' && (ASSISTANT_MESSAGE_STATUSES as readonly string[]).includes(value);
}

/**
 * ADR-070 §2.6: статус ответа по данным сохранения. Централизованно, чтобы
 * ни один путь (`saveAssistantMessage`) не пропустил поле `metadata.status`.
 */
export function resolveAssistantStatus(
  isCancelled: boolean,
  metadataExtra?: Record<string, unknown>,
): AssistantMessageStatus {
  if (isCancelled) return 'cancelled';
  // ADR-104 (этап 2): прерванная генерация (`interrupt`) — не «остановлено»
  // («Стоп») и не ошибка: ход продолжается, ответ частичный.
  if (metadataExtra?.interrupted === true) return 'interrupted';
  // ADR-118 §1: ход остановлен лимитом шагов (`AgentDefinition.maxSteps`) —
  // статус `limit` независимо от того, успела ли модель дать свой текст
  // (иначе ход, закрытый лимитом, выглядел бы обычным завершением).
  if (metadataExtra?.step_limit_reached === true) return 'limit';
  const key = (metadataExtra?.i18n as { key?: string } | undefined)?.key;
  switch (key) {
    case 'session.stopped':
    case 'session.denied_blocked':
    case 'session.role_tool_blocked':
      return 'stopped';
    // ADR-041 × continuation: серия обрезанных ответов исчерпала продолжения —
    // ответ остался за лимитом вывода: это `limit`, а не «ошибка модели».
    // P4: обрезка «reasoning-only» (`session.output_limit_reasoning`) —
    // терминальный исход тот же (`output_limit`): ответа нет, потому что весь
    // бюджет ушёл на размышления, а не «модель ошиблась».
    case 'session.max_iterations':
    case 'session.steps_limit':
    case 'session.output_limit_exhausted':
    case 'session.output_limit_reasoning':
      return 'limit';
    // ADR-041 × task: пустой финальный ответ саб-агента и его срез лимитом
    // вывода — не «успех»: в собственной истории ребёнка такой ответ должен
    // читаться как `error`, а не как обычное завершение.
    case 'session.empty_response':
    case 'session.output_limit':
    case 'task.empty_response':
    case 'task.output_limit':
    case 'router.timeout':
    case 'router.network_error':
    case 'router.rate_limit_exceeded':
    case 'router.access_denied': // 403 (аддендум ADR-041): отказ в доступе к модели — ошибка шага
    case 'router.context_length_exceeded':
    case 'router.no_user_query':
      return 'error';
    default:
      return 'completed';
  }
}

/**
 * Опции проверки видимости содержимого шага.
 *
 * `includeReasoning` (по умолчанию `true`) — считать ли reasoning-часть
 * видимым контентом. Для дочерней сессии (сабагент) reasoning **не** считается:
 * отчёт ребёнка «монолитный» (несёт все размышления прогона), а шаги ребёнка
 * с одним лишь reasoning прячутся — иначе размышления дублировались бы в
 * ленте (шаг + отчёт).
 */
export interface VisibleStepContentOptions {
  includeReasoning?: boolean;
}

/**
 * Есть ли в сообщении шага **видимый пользователю текст**.
 *
 * `metadata.tool_chain` скрывает сообщение в транскрипте (UI:
 * `isVisibleMessage`). Во время стрима текст шага виден в live-частях, но после
 * перезагрузки страницы скрытое сообщение из истории пропадает — ответ
 * агента «исчезает». Поэтому маркер `tool_chain` ставится ТОЛЬКО сообщениям
 * без содержимого: пустой `content`, нет текстовых частей, нет reasoning-частей
 * с текстом и нет медиа-частей.
 *
 * Текст части лежит в `data` (core `Part`), рассуждения — части `type:
 * 'reasoning'`, вложения — `image`/`audio`/`video`/`file` (ADR-115).
 *
 * Reasoning-часть без текста (пустой `data` — так выглядит блок
 * `redacted_thinking`, у которого текста нет вовсе) **не** считается
 * видимым контентом: иначе шаг без текста получал бы `tool_chain` без
 * маркера и всплывал в транскрипте пустым пузырём.
 *
 * Наличие вызовов инструментов (`toolCalls`) видимость **не** определяет:
 * правило вызова живёт у вызывающей стороны (основной ход — шаг с вызовами
 * виден, у ребёнка — прячется), см. `orchestrator.ts` и `run-cycle.ts`.
 */
export function hasVisibleStepContent(
  content: string | undefined,
  parts: readonly Part[] | undefined,
  opts?: VisibleStepContentOptions,
): boolean {
  const includeReasoning = opts?.includeReasoning !== false;
  if (typeof content === 'string' && content.trim().length > 0) return true;
  for (const part of parts ?? []) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'reasoning') {
      if (!includeReasoning) continue;
      const text = typeof part.data === 'string' ? part.data : '';
      if (text.trim().length > 0) return true;
      continue;
    }
    // ADR-115: медиа-часть (вложение ответа) — видимый контент: шаг с
    // вложением не должен прятаться как tool-chain.
    if (part.type === 'image' || part.type === 'audio' || part.type === 'video' || part.type === 'file') {
      return true;
    }
    if (part.type !== 'text') continue;
    const text = typeof part.data === 'string' ? part.data : '';
    if (text.trim().length > 0) return true;
  }
  return false;
}

/**
 * ADR-036: возвращает реальные значения секретов для плейсхолдеров
 * ⟦SYNTH_SECRET_N⟧ в тексте сообщения (из карты обфускации сессии).
 * Пустой объект если карты нет, плейсхолдеров нет или gateway выключен.
 */
export async function getAssistantSecrets(
  sessionId: string,
  content: string,
  obfMapStore: ObfuscationMapStore | null,
): Promise<Record<string, string>> {
  if (!content || !obfMapStore) return {};
  try {
    const obfMap = await obfMapStore.get(sessionId);
    if (Object.keys(obfMap).length === 0) return {};
    const found = new Set<string>();
    let match: RegExpExecArray | null;
    const placeholderRe = new RegExp(PLACEHOLDER_PATTERN.source, 'g');
    while ((match = placeholderRe.exec(content)) !== null) {
      found.add(match[0]);
    }
    const secrets: Record<string, string> = {};
    for (const ph of found) {
      if (ph in obfMap) secrets[ph] = obfMap[ph]!;
    }
    return secrets;
  } catch (e) {
    warning('ORCHESTRATOR', `Ошибка раскрытия секретов в metadata: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}

/**
 * ADR-102: есть ли в usage реальные токены (нулевой ответ не создаёт бакет).
 */
function hasUsageTokens(usage: TokenUsage | undefined): boolean {
  if (!usage) return false;
  return (
    (usage.inputTokens || 0) > 0
    || (usage.outputTokens || 0) > 0
    || (usage.cacheReadTokens || 0) > 0
    || (usage.cacheWriteTokens || 0) > 0
    || (usage.reasoningTokens || 0) > 0
  );
}

/**
 * Персистентность tool-chain (Вариант B): настоящие пары
 * «assistant с toolCalls + tool-результаты» в session.messages, чтобы
 * sessionMessagesToLlm на следующем запросе выдавал OpenAI-совместимый
 * диалог. Промежуточные сообщения помечаются metadata.tool_chain=true —
 * UI их скрывает (визуализация уже есть в финальном сообщении).
 *
 * Шаг 2а: продовый путь оркестратора больше не вызывает этот helper —
 * сообщения пишутся пошагово (`SessionManager.appendMessage` сразу после
 * итерации/каждого тула), чтобы падение в середине хода их не теряло.
 * Функция сохранена как экспортируемый пакетный helper (unit-тесты,
 * переиспользование), поведение прежнее.
 */
export async function persistToolChain(
  sessionManager: SessionManager,
  sessionId: string,
  streamId: string,
  providerName: string,
  agentRole: string | undefined,
  finalModel: string | undefined,
  allRawToolCalls: Array<{ iteration: number; calls: Record<string, unknown>[] }>,
  allToolCalls: Array<Record<string, unknown>>,
  allIntermediateTexts: Array<{ text: string; iteration: number }>,
  allReasoning: Array<{ text: string; iteration: number }>,
): Promise<void> {
  for (const raw of allRawToolCalls) {
    const iteration = raw.iteration;
    const iterText = allIntermediateTexts.find((t) => t.iteration === iteration)?.text ?? '';
    const iterReasoning = allReasoning.find((r) => r.iteration === iteration)?.text;

    const assistantParts = withDeterministicPartIds([makeTextPart(iterText)]);
    // Маркер `tool_chain` — только для сообщений БЕЗ видимого текста: шаг с
    // текстом — реальный ответ агента, и его нельзя скрывать от транскрипта
    // (иначе после перезагрузки страницы ответ пропадает).
    const assistantVisible = hasVisibleStepContent(iterText, assistantParts);

    const assistantMsg: Message = {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      // ADR-118 §1: части tool-chain — с теми же детерминированными id, что и
      // у шага в стриме (`msg:text:N`), иначе клиент нарисует текст дважды.
      parts: assistantParts,
      content: iterText,
      toolCalls: raw.calls,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      model: finalModel,
      provider: providerName,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      agentRole,
      metadata: {
        stream_id: streamId,
        ...(assistantVisible ? {} : { tool_chain: true }),
      },
      ...(iterReasoning ? { reasoning: iterReasoning } : {}),
    };
    // ADR-148 (этап 1): точечная дозапись — возвращённая сессия здесь не нужна,
    // читать всю историю после записи незачем.
    await sessionManager.appendMessage(sessionId, assistantMsg);

    for (const tc of allToolCalls.filter((t) => t.iteration === iteration)) {
      const toolContent = String((tc.result as { content?: string } | undefined)?.content ?? '');
      // metadata ToolResult (в т.ч. i18n) пробрасывается в metadata сообщения —
      // иначе локализационные ключи не доходят до истории и UI.
      const toolResultMeta = (tc.result as { metadata?: Record<string, unknown> } | undefined)?.metadata;
      const toolMsg: Message = {
        id: generateId(),
        role: MessageRole.TOOL,
        seq: 0,
        origin: 'local',
        // ADR-118 §1: части сообщения — с детерминированными id (`msg:text:N`).
        parts: withDeterministicPartIds([makeTextPart(toolContent)]),
        content: toolContent,
        toolCallId: tc.id as string,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        model: finalModel,
        provider: providerName,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        agentRole,
        metadata: {
          ...(toolResultMeta ?? {}),
          stream_id: streamId,
          tool_chain: true,
          tool_name: tc.name,
          args: tc.args,
        },
      };
      await sessionManager.appendMessage(sessionId, toolMsg);
    }
  }
}

/** Зависимости `saveAssistantMessage` (сессия/события/обфускация/цены). */
export interface SaveAssistantMessageDeps {
  sessionManager: SessionManager;
  eventBus: EventBus;
  obfMapStore: ObfuscationMapStore | null;
  modelPriceLoader: ModelPriceLoader | null;
  /** ADR-102: сборщик `usage`-роллапа (не задан — запись не выполняется). */
  analytics?: AnalyticsRecorder;
  /**
   * ADR-115 (outbound): учёт ссылок на объекты blob-хранилища. Нужен, когда к
   * сообщению прикреплены медиа-части (`extraParts`): без ссылки GC сочёл бы
   * объект сиротой по TTL. Best-effort — ошибка не отменяет сохранение.
   */
  blobRefs?: BlobRefRepository;
}

/** Ссылка на уже созданное сообщение (черновик частичного стрима, шаг 2б). */
export interface ExistingMessageRef {
  id: string;
  seq: number;
  /**
   * ADR-118 §1: «дополнить существующее сообщение» — не перезаписывать
   * содержимое записи (текст/части/reasoning/вызовы инструментов), обновить
   * только терминальные поля (статус/usage/metadata).
   *
   * Нужно финализации шага-лимита: запись шага уже несёт текст ответа и
   * вызовы инструментов, а вторая запись с тем же текстом давала дубль в
   * ленте (шаг + финал с одинаковым содержимым). Пустой текст записи при
   * этом заполняется финальным (фоллбек-отчёт «Достигнут лимит шагов»).
   */
  keepContent?: boolean;
}

/**
 * ADR-118 §1/§5: привязка сообщения к ходу и шагу + статус сообщения.
 *
 * `messageId` — заранее выбранный идентификатор сообщения шага (тот же, что у
 * `step.started`/`step.finished` и черновика `StreamMessageDraft`): когда
 * черновика не было, сообщение создаётся сразу с этим id.
 */
export interface AssistantMessageStep {
  turnId?: string;
  stepIndex?: number;
  status?: MessageStatus;
  messageId?: string;
}

/**
 * Сигнатура `saveAssistantMessage` (для делегации/передачи колбэком).
 *
 * Возвращает **id сохранённого сообщения** (ADR-118 §1/§5): финальный шаг
 * публикует `step.finished.messageId` именно с этим id — «финал = сообщение
 * шага». Раньше возвращался текст ответа, который вызывающая сторона не
 * использовала.
 */
export type SaveAssistantMessageFn = (
  sessionId: string,
  content: string,
  streamId: string,
  agentRole: string | undefined,
  usage: TokenUsage,
  model: string | undefined,
  reasoning: string | undefined,
  debugCollector: DebugCollector,
  isCancelled: boolean,
  provider?: string,
  role?: MessageRole,
  summaryOf?: number[],
  skipEvent?: boolean,
  toolResults?: Array<Record<string, unknown>>,
  intermediateTextBlocks?: Array<{ text: string; iteration: number }>,
  qaPass?: boolean,
  qaReason?: string,
  metadataExtra?: Record<string, unknown>,
  promptMeta?: PromptMeta,
  precomputedCost?: UsageCost | null,
  /**
   * Шаг 2б: сообщение уже создано черновиком частичного стрима — обновить его
   * (`updateMessage`) вместо `addMessage`, чтобы в истории не было дубля.
   */
  existing?: ExistingMessageRef,
  /**
   * ADR-115 (outbound): медиа-части ответа, накопленные тулом `send_attachment`
   * за ход. Добавляются в `parts` **после** текста: оттуда их читает
   * `collectOutboundAttachments` (вложения финального сообщения →
   * `stream.done.attachments`). Пусто/не задано — прежнее поведение.
   */
  extraParts?: Part[],
  /**
   * Anthropic: подпись thinking-блока (`signature`) и opaque-данные
   * `redacted_thinking`. Переносятся из чанков ответа в сообщение — без них
   * следующий запрос tool-loop отвергается API. Передаётся, только если
   * `reasoning` — текст ровно одного блока (подпись не склеивается).
   */
  reasoningMeta?: { signature?: string; redacted?: string[] },
  /**
   * Anthropic: блоки reasoning ответа (каждый со своей подписью, redacted —
   * отдельными элементами). Пишутся в `Message.parts` (`type: 'reasoning'`,
   * `metadata.signature/redacted`), откуда история восстанавливает
   * `LLMMessage.reasoningBlocks`. `reasoningMeta` остаётся legacy-fallback.
   */
  reasoningBlocks?: ReasoningBlockLike[],
  /**
   * ADR-118 §1/§5: привязка сообщения к ходу и шагу + статус сообщения.
   *
   * `messageId` — заранее выбранный идентификатор сообщения шага (когда
   * черновик не был создан — сообщение создаётся сразу с этим id, чтобы
   * `step.started`/`step.finished` адресовали одно и то же сообщение).
   */
  step?: AssistantMessageStep,
  /**
   * ADR-102: расход **хода** (сумма всех вызовов LLM хода) — для счётчиков
   * сессии и аналитики. `usage` (выше) остаётся расходом **своего** сообщения
   * (одного вызова провайдера) и пишется в историю/`metadata.cost_*`.
   * Не задан — ход = одно сообщение (`turnUsage = usage`).
   */
  turnUsage?: TokenUsage,
  /** Стоимость расхода хода (если вызывающая сторона уже посчитала). */
  precomputedTurnCost?: UsageCost | null,
  /**
   * ADR-102: стоимость хода по шагам (валюта → сумма) — приоритетнее
   * `precomputedTurnCost` для аналитики (цены разных моделей шагов).
   */
  turnCostByCurrency?: Record<string, number>,
  /** Компонентная разбивка стоимости хода для счётчиков сессии. */
  turnCostBreakdown?: UsageCostBreakdown,
) => Promise<string>;

/**
 * Сохранить финальное assistant-сообщение хода.
 *
 * Возвращает **id сохранённого сообщения** (ADR-118 §1/§5) — по нему
 * финальный шаг публикует `step.finished.messageId` («финал = сообщение
 * шага»): если id шага занят записью в истории, сообщение получает свой id,
 * и событие шага адресует именно его.
 */
export async function saveAssistantMessage(
  deps: SaveAssistantMessageDeps,
  sessionId: string,
  content: string,
  streamId: string,
  agentRole: string | undefined,
  usage: TokenUsage,
  model: string | undefined,
  reasoning: string | undefined,
  debugCollector: DebugCollector,
  isCancelled: boolean,
  provider?: string,
  role: MessageRole = MessageRole.ASSISTANT,
  summaryOf?: number[],
  skipEvent = false,
  toolResults?: Array<Record<string, unknown>>,
  intermediateTextBlocks?: Array<{ text: string; iteration: number }>,
  qaPass?: boolean,
  qaReason?: string,
  /** Дополнительные поля metadata (например metadata.i18n фоллбек-статусов). */
  metadataExtra?: Record<string, unknown>,
  /** ADR-070 §2.4: предсказание prompt-cache; cachedTokens/validated — из usage. */
  promptMeta?: PromptMeta,
  /**
   * ADR-070 §2.6: уже посчитанная стоимость сообщения (если вызывающая сторона
   * считала её для события) — избегаем повторного `_computeMessageCost`.
   */
  precomputedCost?: UsageCost | null,
  /** Шаг 2б: обновить существующий черновик вместо создания нового сообщения. */
  existing?: ExistingMessageRef,
  /** ADR-115 (outbound): медиа-части ответа хода (после текста). */
  extraParts?: Part[],
  /** Anthropic: подпись thinking-блока и opaque `redacted_thinking`. */
  reasoningMeta?: { signature?: string; redacted?: string[] },
  /** Anthropic: все блоки reasoning ответа (пишутся в `parts`). */
  reasoningBlocks?: ReasoningBlockLike[],
  /**
   * ADR-118 §1/§5: привязка сообщения к ходу и шагу + статус сообщения.
   *
   * `messageId` — заранее выбранный идентификатор сообщения шага (черновик не
   * был создан — сообщение создаётся сразу с этим id).
   */
  step?: AssistantMessageStep,
  /**
   * ADR-102: расход **хода** (сумма всех вызовов LLM хода) — для счётчиков
   * сессии и аналитики. `usage` — расход **своего** сообщения (одного вызова
   * провайдера): в историю и `metadata.cost_*` идёт он.
   */
  turnUsage?: TokenUsage,
  /** Стоимость расхода хода (если вызывающая сторона уже посчитала). */
  precomputedTurnCost?: UsageCost | null,
  /** ADR-102: стоимость хода по шагам (валюта → сумма) — приоритет аналитики. */
  turnCostByCurrency?: Record<string, number>,
  /** Компонентная разбивка стоимости хода для счётчиков сессии. */
  turnCostBreakdown?: UsageCostBreakdown,
): Promise<string> {
  const sessionManager = deps.sessionManager;

  /**
   * Занят ли id сообщения шага: если запись с таким id уже есть в истории (шаг
   * закрыт tool-chain сообщением), финальное сообщение получает **свой** id —
   * иначе в истории были бы две записи с одинаковым id.
   *
   * ADR-148 этап 4: проверка **точечная** (`getMessageById`) — документ сессии
   * больше не читается целиком на каждый шаг только ради этого решения.
   * Сессию не прочитать — id **не** переиспользуем (дубликат id опаснее
   * расхождения с событиями шага): ошибка чтения трактуется как «занят».
   */
  const isMessageIdTaken = async (messageId: string): Promise<boolean> => {
    try {
      return (await sessionManager.getMessageById(sessionId, messageId)) !== null;
    } catch {
      return true;
    }
  };

  /**
   * Запись шага по id для режима «дополнить существующее сообщение» (ADR-148
   * этап 4: точечно, без документа сессии).
   *
   * Ошибка чтения трактуется как «записи нет» — прежнее поведение снимка:
   * режим не включается, сообщение создаётся заново.
   */
  const loadMessageForMerge = async (messageId: string): Promise<Message | undefined> => {
    try {
      return (await sessionManager.getMessageById(sessionId, messageId)) ?? undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * ADR-118 §1: режим «дополнить существующее сообщение»
   * (`existing.keepContent`): запись шага уже несёт текст/части/reasoning/
   * вызовы инструментов — обновляем только терминальные поля (статус/usage/
   * metadata). Иначе финализация либо затирала бы содержимое шага, либо
   * создавала бы вторую запись с тем же текстом (дубль в ленте).
   *
   * Запись не найдена — режим не включаем (обычное поведение: сообщение
   * создаётся заново).
   */
  const existingMessage = existing ? await loadMessageForMerge(existing.id) : undefined;
  const keepContent = Boolean(existing?.keepContent && existingMessage);
  /** Текст записи сохраняется; пустой — заполняется финальным (фоллбек). */
  const keepText = keepContent && Boolean(existingMessage!.content);
  const finalContent = keepText ? existingMessage!.content : content;
  const finalReasoning = keepText ? existingMessage!.reasoning : reasoning;
  const finalToolCalls = keepContent ? existingMessage!.toolCalls : undefined;
  const finalSignature = keepContent ? existingMessage!.reasoningSignature : reasoningMeta?.signature;
  const finalRedacted = keepContent ? existingMessage!.reasoningRedacted : reasoningMeta?.redacted;
  /** Части записи сохраняются; медиа-части ответа дописываются в конец. */
  const finalParts = keepText
    ? [...(existingMessage!.parts ?? []), ...(extraParts ?? [])]
    : undefined;

  let messageId = existing?.id;
  if (!messageId && step?.messageId) {
    if (!(await isMessageIdTaken(step.messageId))) messageId = step.messageId;
  }
  if (!messageId) messageId = generateId();

  if (!isCancelled && content) {
    debugCollector.captureRawModelResponse(content);
  }

  if (debugCollector.enabled) {
    debugCollector.captureReasoning(reasoning);
  }

  const debugInfo = debugCollector.getDebugInfo();

  // ADR-070 §2.4: usage доступен в момент сохранения — заполняем фактические
  // cachedTokens и подтверждаем/опровергаем предсказание.
  const resolvedPromptMeta: PromptMeta | undefined = promptMeta
    ? {
        ...promptMeta,
        cachedTokens: usage?.cacheReadTokens ?? 0,
        validated: validateExpected(promptMeta.expected, usage?.cacheReadTokens ?? 0),
      }
    : undefined;

  // ADR-118 §1: режим «дополнить существующее сообщение» — метаданные записи
  // сохраняются (например `tool_results` шага), поверх них — новые поля.
  const metadata: Record<string, unknown> = {
    ...(keepContent ? (existingMessage!.metadata ?? {}) : {}),
    stream_id: streamId,
    ...metadataExtra,
  };
  // ADR-070 §2.6: единая точка простановки статуса ответа — ни один путь
  // сохранения (обычный, cancel, tool-chain, summary, debug, micro) не
  // пропускает его. UI показывает префикс по этому полю.
  // Явный status (например 'error' для assistant-сообщения о сбое LLM)
  // приоритетнее вывода из i18n — иначе rate_limit/context_length без
  // маппинга получили бы 'completed'.
  metadata.status = isAssistantMessageStatus(metadataExtra?.status)
    ? metadataExtra.status
    : resolveAssistantStatus(isCancelled, metadataExtra);
  /**
   * ADR-118 §1: «финал хода = последний шаг». Сводка вызовов и текстов
   * **всего** хода в финальном сообщении дублировала бы содержимое шагов
   * (карточки инструментов и тексты предыдущих шагов) — поэтому для сообщений
   * хода (`step.turnId` задан) `tool_results`/`intermediate_text_blocks` не
   * пишутся: вызовы лежат в сообщениях своих шагов.
   *
   * Статистика сабагентов (`metadata.subagents`) считается по всем вызовам
   * хода — она нужна попапу статистики (ADR-070 §2.6).
   */
  const isTurnMessage = Boolean(step?.turnId);
  if (toolResults && toolResults.length > 0) {
    if (!isTurnMessage) metadata.tool_results = toolResults;
    // ADR-070 §2.6: per-message статистика сабагентов (попап сообщения и
    // «Последний ответ») — агрегируется из task-результатов этого хода.
    const subagents = aggregateSubagentStats(
      toolResults,
      (m, u) => computeMessageCost(m, u, deps.modelPriceLoader),
    );
    if (subagents) metadata.subagents = subagents;
  }
  if (!isTurnMessage && intermediateTextBlocks && intermediateTextBlocks.length > 0) {
    metadata.intermediate_text_blocks = intermediateTextBlocks;
  }

  // ADR-070 §2.6: стоимость **сообщения** по цене модели (только если цены
  // известны). Это расход собственного `usage` — не сумма хода.
  const messageCost = precomputedCost !== undefined
    ? precomputedCost
    : computeMessageCost(model, usage, deps.modelPriceLoader);
  if (messageCost) {
    metadata.cost_usd = messageCost.costUsd;
    metadata.cost_currency = messageCost.currency;
    metadata.cost_breakdown = messageCost.breakdown;
  }

  /**
   * ADR-102: расход/стоимость **хода** для счётчиков сессии и аналитики.
   * `usage` сообщения — один вызов провайдера (ADR-118: шаг = вызов); ход из
   * N вызовов даёт N сообщений, каждое со своим usage, а счётчики сессии —
   * их сумму (`turnUsage`). Не задан `turnUsage` — ход = одно сообщение.
   */
  const countersUsage = turnUsage ?? usage;
  const turnCost = precomputedTurnCost !== undefined
    ? precomputedTurnCost
    : (turnUsage !== undefined
      ? computeMessageCost(model, countersUsage, deps.modelPriceLoader)
      : messageCost);

  // ADR-036: раскрытие секретов в UI. Реальные значения плейсхолдеров из
  // карты обфускации сессии встраиваются в metadata.secrets (клик раскрывает
  // локально). Только существующие плейсхолдеры; карта — секрет, в логи не пишется.
  if (role === MessageRole.ASSISTANT && finalContent && deps.obfMapStore) {
    const secrets = await getAssistantSecrets(sessionId, finalContent, deps.obfMapStore);
    if (Object.keys(secrets).length > 0) {
      metadata.secrets = { ...(metadata.secrets as Record<string, string> | undefined), ...secrets };
    }
  }

  const msg: Message = {
    id: messageId,
    role,
    seq: existing?.seq ?? 0, // назначает порт при дозаписи (или уже назначен черновиком)
    origin: 'local',
    // ADR-115 (outbound): текст + reasoning-блоки (со своими подписями
    // Anthropic) + медиа-части ответа (`send_attachment`).
    // ADR-118 §1: id частей — те же детерминированные, что и в стриме
    // (`msg:text:N` / `msg:reasoning:N` / `callId`), иначе клиент, мержущий
    // части по id, нарисует текст ответа дважды (dto-часть + live-часть).
    // Режим «дополнить существующее сообщение» — части записи сохраняются
    // (иначе вызовы инструментов шага потеряли бы карточки).
    parts: finalParts
      ? withDeterministicPartIds(finalParts)
      : withDeterministicPartIds([
          makeTextPart(finalContent),
          ...makeReasoningParts(reasoningBlocks),
          ...(extraParts ?? []),
        ]),
    content: finalContent,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    model,
    provider: provider || '',
    usage,
    reasoning: finalReasoning,
    ...(finalSignature !== undefined ? { reasoningSignature: finalSignature } : {}),
    ...(finalRedacted?.length ? { reasoningRedacted: finalRedacted } : {}),
    // ADR-118 §1: вызовы инструментов записи шага сохраняются — «дополнение»
    // существующего сообщения не должно их затирать.
    ...(finalToolCalls && finalToolCalls.length > 0 ? { toolCalls: finalToolCalls } : {}),
    agentRole,
    debugData: debugInfo ?? undefined,
    metadata,
    ...(resolvedPromptMeta ? { promptMeta: resolvedPromptMeta } : {}),
    ...(summaryOf ? { summaryOf } : {}),
    ...(qaPass !== undefined ? { qa_pass: qaPass } : {}),
    ...(qaReason !== undefined ? { qa_reason: qaReason } : {}),
    // ADR-118 §1/§5: ход, шаг и статус сообщения («финал» = смена статуса).
    ...(step?.turnId ? { turnId: step.turnId } : {}),
    ...(step?.stepIndex !== undefined ? { stepIndex: step.stepIndex } : {}),
    ...(step?.status ? { status: step.status } : {}),
  };

  // Позиция сообщения в истории — из результата сохранения (без повторного
  // полного разбора сессии).
  let messageIndex = -1;
  if (existing) {
    // Шаг 2б: черновик частичного стрима уже в истории — заменяем его
    // финальной версией (id/seq сохраняет порт). `recordActivity` — потому
    // что при создании черновика активность не писалась (streaming).
    const updated = await sessionManager.updateMessage(sessionId, msg, { recordActivity: true });
    if (!updated) {
      // Черновик не найден (удалён/перезаписана история) — безопасный fallback.
      msg.id = generateId();
      msg.seq = 0;
      // ADR-148 (этап 1): точечная дозапись без чтения всей истории —
      // позиция записи = выданный портом `seq` (он позиционный, `1..n`).
      const added = await sessionManager.appendMessage(sessionId, msg);
      messageIndex = added.seq - 1;
    } else {
      // ADR-148 этап 4: позиция — выданный портом `seq` (он позиционный, `1..n`)
      // в момент дозаписи черновика, как и в ветках выше/ниже; полная загрузка
      // истории ради `findIndex` на каждом финале хода не нужна. `seq` не
      // пригоден (legacy-запись без номера) — индекс неизвестен (`-1`), событие
      // не публикуется (прежний контракт `messageIndex >= 0`).
      const seq = updated.seq;
      messageIndex = Number.isFinite(seq) && seq > 0 ? seq - 1 : -1;
    }
  } else {
    const added = await sessionManager.appendMessage(sessionId, msg);
    messageIndex = added.seq - 1;
  }

  /**
   * ADR-149: успешный финал хода сбрасывает счётчик автовосстановления —
   * ход завершился, бюджет попыток не израсходован (иначе следующий прерванный
   * ход той же сессии унаследовал бы старые попытки и быстро исчерпал бюджет).
   *
   * Сбрасываются только **финальные** assistant-сообщения хода (`role=ASSISTANT`
   * и терминальный статус `completed`/`limit`): служебные записи (суммаризация,
   * debug-эхо, отмена) счётчик не трогают — иначе aux-вызов посреди хода
   * обнулил бы бюджет восстановления.
   *
   * Запись выполняется, только если счётчик есть (иначе — лишняя запись в
   * хранилище), и ошибка сброса **не ломает ход** (ход уже сохранён).
   */
  if (
    role === MessageRole.ASSISTANT
    && (metadata.status === 'completed' || metadata.status === 'limit')
  ) {
    try {
      // ADR-148 этап 4: нужен только атрибут `status.recovery` — метаданные без
      // истории (`getSessionMeta`), а не документ сессии.
      const meta = await sessionManager.getSessionMeta(sessionId);
      if (meta?.status.recovery) {
        await resetRecoveryState(sessionManager, sessionId);
      }
    } catch (err) {
      warning(
        'RECOVERY',
        `счётчик автовосстановления не сброшен: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // ADR-115 (outbound): сообщение ссылается на объекты вложений — учитываем
  // ссылки, иначе GC удалит их по TTL, а получатель останется без файла.
  // Best-effort: учёт ссылок — производная, он не отменяет сохранение.
  if (extraParts && extraParts.length > 0 && deps.blobRefs) {
    for (const part of extraParts) {
      const data = part?.data as { blobPath?: unknown } | undefined;
      if (!data || typeof data.blobPath !== 'string' || data.blobPath === '') continue;
      try {
        await deps.blobRefs.add({
          blobPath: data.blobPath,
          ownerKind: 'message',
          ownerId: msg.id,
        });
      } catch {
        // учёт ссылок — производная: не роняет ход и не отменяет сообщение
      }
    }
  }

  // ADR-102 §3: шов записи `usage` — значение уже посчитано (usage/model/cost/
  // сабагенты). Best-effort: рекордер не пробрасывает ошибки и не блокирует ход.
  // Числа согласованы с `computeSessionStats`: собственный usage сообщения +
  // usage сабагентов из `metadata.subagents` (их сообщения персистятся мимо
  // этой точки, поэтому двойного счёта нет).
  if (deps.analytics?.enabled) {
    try {
      // ADR-148: оси роллапа — только `userId`/`projectId` (`sessionAxes`),
      // история для записи `usage` не нужна.
      const analyticsSession = await sessionManager.getSessionMeta(sessionId);
      const axes = sessionAxes(analyticsSession);
      const durationMs =
        typeof metadataExtra?.duration_ms === 'number' && Number.isFinite(metadataExtra.duration_ms)
          ? metadataExtra.duration_ms
          : undefined;
      const ownCosts: Record<string, number> = {};
      if (turnCostByCurrency && Object.keys(turnCostByCurrency).length > 0) {
        Object.assign(ownCosts, turnCostByCurrency);
      } else if (turnCost) {
        ownCosts[turnCost.currency] = turnCost.costUsd;
      }
      const subagentGroups = toolResults && toolResults.length > 0
        ? collectSubagentUsageByModel(
            toolResults,
            (m, u) => computeMessageCost(m, u, deps.modelPriceLoader),
          )
        : [];
      // Собственный ответ — 1 запрос; запросы сабагентов идут в их собственных
      // бакетах ниже (иначе `requests` удвоился бы при группировке по `user`).
      // Токены — расход **хода** (`turnUsage`), не одного сообщения.
      const ownRequests = hasUsageTokens(countersUsage) ? 1 : 0;

      void deps.analytics.recordUsage({
        ...axes,
        ...(model ? { model } : {}),
        ...(agentRole ? { agent: agentRole } : {}),
        usage: countersUsage,
        ...(ownRequests > 0 ? { requests: ownRequests } : {}),
        ...(role === MessageRole.ASSISTANT ? { messages: 1 } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(Object.keys(ownCosts).length > 0 ? { costByCurrency: ownCosts } : {}),
      });

      // Usage сабагентов — отдельные бакеты по своей модели/агенту (ось
      // `model`/`agent` не схлопывается в модель родителя).
      for (const group of subagentGroups) {
        void deps.analytics.recordUsage({
          ...axes,
          ...(group.model ? { model: group.model } : {}),
          ...(group.agent ? { agent: group.agent } : {}),
          usage: group.usage,
          requests: group.sessions,
          ...(Object.keys(group.costByCurrency).length > 0
            ? { costByCurrency: group.costByCurrency }
            : {}),
        });
      }
    } catch {
      // best-effort: аналитика не должна ломать сохранение сообщения
    }
  }
  // Accumulate session token counters and costs (расход **хода**).
  //
  // Этап 2b-1: точечная мутация **метаданных** порта (`mutateMeta`) вместо
  // `withLock` + полной записи снимка. Инкременты считаются **внутри** мутатора
  // по свежему чтению под локом хранилища — параллельные начисления (aux-вызов,
  // второй шаг) не теряются, а история не переписывается (параллельный
  // `appendMessage` остаётся на месте).
  //
  // Паритет с прежним поведением: старый код явно ставил `updatedAt = nowISO()`,
  // поэтому `touchUpdatedAt` **не** отключаем; писал всегда (ранних return нет) —
  // `shouldWrite` не задаём.
  if (countersUsage) {
    await sessionManager.mutateMeta(sessionId, (s) => {
      s.inputTokens += countersUsage.inputTokens || 0;
      s.outputTokens += countersUsage.outputTokens || 0;
      s.totalTokens += countersUsage.totalTokens || 0;
      s.cacheReadTokens += countersUsage.cacheReadTokens || 0;
      s.cacheWriteTokens += countersUsage.cacheWriteTokens || 0;
      s.reasoningTokens += countersUsage.reasoningTokens || 0;
      // ADR-070 §2.3: hit rate по накопленным токенам сессии.
      s.cacheHitRate = computeCacheHitRate(s.cacheReadTokens, s.inputTokens);

      // ADR-070 §2.6: единый helper стоимости — тот же, что для per-message.
      const effectiveModel = model || msg.model;
      const cost = turnCostBreakdown
        ? { breakdown: turnCostBreakdown }
        : (effectiveModel
          ? computeUsageCost(countersUsage, deps.modelPriceLoader?.(effectiveModel) ?? null)
          : null);
      if (cost) {
        s.inputCost += cost.breakdown.input;
        s.outputCost += cost.breakdown.output;
        s.cacheReadCost += cost.breakdown.cacheRead;
        s.cacheWriteCost += cost.breakdown.cacheWrite;
      }
    });
  }

  // Publish message.added for UI
  if (!skipEvent && messageIndex >= 0) {
    deps.eventBus.publish(sessionId, 'message.added', {
      // ADR-118 §4: legacy-событие обязано быть **адресуемым** — без `id`
      // клиент не может слить его с живым сообщением шага (`step.started`/
      // `part.*`) и рисует второй пузырь того же ответа.
      id: msg.id,
      message_index: messageIndex,
      role: msg.role,
      content: finalContent.slice(0, 500),
      model,
      provider: provider || '',
      agent_role: agentRole,
      reasoning: reasoning || null,
      tool_calls: toolResults && toolResults.length > 0 ? toolResults : null,
      intermediate_text_blocks: intermediateTextBlocks && intermediateTextBlocks.length > 0 ? intermediateTextBlocks : null,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    });
  }

  // ADR-118 §1/§5: возвращается id сохранённого сообщения — финальный шаг
  // публикует `step.finished.messageId` именно с ним («финал = сообщение
  // шага»): если id шага был занят, сообщение получило свой id, и событие
  // шага должно адресовать фактическую запись.
  return msg.id;
}
