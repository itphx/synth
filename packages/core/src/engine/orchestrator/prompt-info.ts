/**
 * ADR-095 (шаг 6a): read-only диагностика промпта (слой истории, promptMeta,
 * ключ мемоизации инструкций) и маппинг истории в LLM-сообщения.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения. Класс
 * `ChatOrchestrator` сохраняет статический `_sessionMessagesToLlm` и делегации
 * `_buildPromptHistoryInfo`, `_lastPromptMeta`, `_instructionsMemoKey`.
 */
import type { Message, PromptHistoryInfo, PromptHistoryStateMessage, PromptMeta, Session } from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
import type { LLMMessage } from '../../providers/base.js';
import { repairToolPairing } from '../../providers/tool-pairing.js';
import { PLACEHOLDER_PATTERN } from '../gateway/index.js';
import { wrapStateContent } from '../context/state-messages.js';
import { suppressDisabledTurns } from '../context/disabled-turns.js';
import { estimateTokens, DEFAULT_CHARS_PER_TOKEN } from '../context/token-ratio.js';
import { estimateMediaTokens } from '../context/media-tokens.js';
import type { InjectionPolicy } from '../security/prompt-injection.js';
import { resolveAgentRoleAlias } from '../agents/index.js';
import { reasoningBlocksOfMessage } from '../reasoning-blocks.js';
import { messageMediaRefs } from '../attachments/media-refs.js';

/**
 * Роль для сравнения «своё/чужое»: алиас прежнего набора (`pm` → `leader`)
 * нормализуется к целевому id.
 *
 * Без нормализации старая сессия после включения алиаса теряла бы собственную
 * историю: `settings.agentRole='pm'` даёт эффективную роль `leader`, прошлые
 * assistant-сообщения несут метку `pm` — они выглядели бы «сообщениями другого
 * агента» и уходили бы модели user-текстом с префиксом `[pm]:`.
 */
function normalizeRoleForOwnership(role: string | undefined): string | undefined {
  if (!role) return role;
  return resolveAgentRoleAlias(role) ?? role;
}

/**
 * Пара `provider`+`model` текущего LLM-запроса (ADR-117).
 *
 * Передаётся в маппинг истории, чтобы не прокидывать thinking-блоки чужого
 * протокола: подпись `thinking` валидна только для той модели, которая её
 * выдала (строгий Anthropic на чужую подпись отвечает `400`, остальные просто
 * платят лишними токенами).
 */
export interface CurrentModelPair {
  provider?: string;
  model?: string;
}

/**
 * Опции отправки истории в LLM.
 */
export interface LlmHistoryOptions {
  /**
   * ADR-126 §2: сообщение-триггер хода. User-directed сообщения (адресованные
   * человеку, а не агенту), относящиеся к этому ходу, из его контекста
   * исключаются; в следующем ходе они уже принадлежат прошлому и в контекст
   * попадают. Принадлежность — ссылка `metadata.userDirectedFor` = `trigger.id`
   * (legacy-записи без ссылки — по порядку: «новее триггера»).
   */
  trigger?: Message;
}

/**
 * Порядок сообщения: монотонный `ord` (ADR-118) → позиционный `seq` →
   * время создания.
 *
 * Сравнение попарное: если у обоих сообщений есть `ord` — сравниваются `ord`
 * (разные шкалы `ord`/`seq` смешивать нельзя), иначе `seq`, иначе `createdAt`.
 */
function compareMessageOrder(a: Message, b: Message): number {
  const aOrd = Number.isFinite(a.ord) ? (a.ord as number) : undefined;
  const bOrd = Number.isFinite(b.ord) ? (b.ord as number) : undefined;
  if (aOrd !== undefined && bOrd !== undefined) return aOrd - bOrd;
  const aSeq = Number.isFinite(a.seq) ? a.seq : undefined;
  const bSeq = Number.isFinite(b.seq) ? b.seq : undefined;
  if (aSeq !== undefined && bSeq !== undefined) return aSeq - bSeq;
  if (a.createdAt < b.createdAt) return -1;
  if (a.createdAt > b.createdAt) return 1;
  return 0;
}

/**
 * User-directed сообщение (ADR-126 §2) — адресовано человеку.
 *
 * Признак — `metadata.userDirected === true` (см.
 * `engine/input-surface/user-mentions.ts`).
 */
function isUserDirected(message: Message): boolean {
  return message.metadata?.userDirected === true;
}

/**
 * ADR-126 §2 (addendum): «хвост текущего хода» — user-directed сообщение
 * («@alice проверь»), которое относится к ходу `trigger` и поэтому **не**
 * попадает в LLM-контекст этого хода (в следующем ходе оно уже принадлежит
 * прошлому и уходит модели как обычная реплика).
 *
 * Принадлежность определяется **ссылкой** `metadata.userDirectedFor` (id
 * триггера, проставляется при приёме промпта — `server/routes/sessions.ts`), а
 * не порядком записи: `ord` выдаётся при материализации (ADR-118 §2), хвост
 * пишется в историю сразу, а триггер — когда начнётся ход, поэтому у хвоста
 * `ord` **меньше**. Сравнение порядка как признак хода ненадёжно: оно путало
 * «новее» с «записано позже».
 *
 * Legacy-фоллбэк (записи до появления ссылки): прежнее правило
 * `compareMessageOrder(msg, trigger) > 0` — так exclusion работает на уже
 * сохранённых историях (`userDirectedFor` в них нет).
 */
export function isUserDirectedTailOfTurn(message: Message, trigger: Message): boolean {
  if (!isUserDirected(message)) return false;
  const link = message.metadata?.userDirectedFor;
  if (typeof link === 'string' && link !== '') return link === trigger.id;
  return compareMessageOrder(message, trigger) > 0;
}

/**
 * Reasoning сообщения принадлежит другой модели, чем текущий запрос.
 *
 * Фильтр срабатывает только когда **обе** половины пары известны и у сообщения
 * (`provider`+`model`), и у текущего запроса: иначе судить не о чем —
 * legacy-сообщения (без пары) и вызовы без пары сохраняют прежнее поведение
 * (round-trip старых сессий не ломается).
 */
function isReasoningForeignModel(message: Message, current?: CurrentModelPair): boolean {
  const msgProvider = message.provider;
  const msgModel = message.model;
  if (!msgProvider || !msgModel) return false;
  const currentProvider = current?.provider;
  const currentModel = current?.model;
  if (!currentProvider || !currentModel) return false;
  return msgProvider !== currentProvider || msgModel !== currentModel;
}

/**
 * Маппинг истории сессии в LLM-сообщения (ADR-070 §2.8, ADR-041, tool-chain).
 *
 * Defensive pairing (фикс «осиротевших» tool): id вызовов, для которых уже
 * выдан assistant с tool_use. Tool-результат валиден только после своего
 * вызова в этой же выдаче; всё остальное (disabled/hidden assistant, или
 * результат без вызова) уходит user-текстом — `tool` без `tool_calls`
 * ломает OpenAI-совместимые API и Anthropic.
 *
 * `currentPair` — пара `provider`+`model` текущего запроса (ADR-117): thinking
 * сообщения, порождённого другой парой (у агента сменили модель), не
 * прокидывается — остальной контент и tool-chain не меняются.
 *
 * ADR-115: вложения реплик пользователя едут **ссылками** (`mediaRefs`):
 * байты читает единственный шов перед вызовом провайдера
 * (`attachments/prepare.ts`), поэтому любая пересборка контекста посреди хода
 * (steering, recovery, mid-turn compression) получает медиа автоматически.
 */
export function sessionMessagesToLlm(
  messages: Message[],
  currentAgentRole?: string,
  currentAuthor?: string,
  currentPair?: CurrentModelPair,
  options?: LlmHistoryOptions,
): LLMMessage[] {
  const result: LLMMessage[] = [];

  const emittedToolCallIds = new Set<string>();

  // ADR-126 §2: user-directed сообщение (адресовано человеку) не должно
  // попадать в контекст хода, к которому относится (ссылка
  // `metadata.userDirectedFor`; legacy — «новее триггера»).
  const trigger = options?.trigger;

  // Атрибуция чужого сообщения: `[agent]: ` / `{author}: ` / `[anonymous]: `.
  const withAttribution = (m: Message): string => {
    if (m.agentRole) return `[${m.agentRole}]: ${m.content}`;
    if (m.author) return `{${m.author}}: ${m.content}`;
    return `[anonymous]: ${m.content}`;
  };

  for (const msg of messages) {
    if (msg.disabled || msg.hidden) continue;

    // ADR-126 §2: user-directed хвост («@alice проверь») — это сообщение
    // человеку, а не агенту. Хвост своего хода (ссылка на его триггер) в
    // контекст не идёт; в следующем ходе он уже принадлежит прошлому и
    // попадает в контекст. Признак — ссылка, а не порядок записи (см.
    // `isUserDirectedTailOfTurn`).
    if (trigger && isUserDirectedTailOfTurn(msg, trigger)) continue;

    const role = msg.role;
    if (role === MessageRole.INFO) continue;

    // ADR-070 §2.6 / ADR-041: assistant-сообщение о терминальной ошибке LLM
    // (metadata.status='error') персистится для UI и аудита, но не является
    // частью диалога — не отдаём его модели как обычную реплику assistant,
    // иначе на следующем ходу модель видит собственный «сбой» в контексте.
    if (role === MessageRole.ASSISTANT && msg.metadata?.status === 'error') continue;

    // ADR-070 §2.8: durable state-сообщения хранятся с role system (скрыты в
    // UI), но в LLM-запрос уходят как синтетическое user-сообщение с
    // обёрткой `<system-state>` — Anthropic не принимает role system в
    // messages. Без префикса `[anonymous]`.
    if (role === MessageRole.SYSTEM) {
      const stateType = typeof msg.metadata?.type === 'string' ? msg.metadata.type : 'state';
      result.push({
        id: '',
        role: 'user',
        content: wrapStateContent(stateType, msg.content),
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        disabled: false,
        pinned: false,
        branchId: '',
      });
      continue;
    }

    // Сообщение считается «своим», если agentRole не задан (легаси/сабагент —
    // иначе такие assistant порождали бы сирот) или совпадает с активным
    // агентом. Роли прежнего набора сравниваются по алиасу (`pm` ≡ `leader`):
    // метка в истории может быть исторической. User — по автору.
    const isOwnAssistant =
      role === MessageRole.ASSISTANT &&
      (msg.agentRole === undefined ||
        msg.agentRole === currentAgentRole ||
        normalizeRoleForOwnership(msg.agentRole) === normalizeRoleForOwnership(currentAgentRole));
    const isOwnUser = role === MessageRole.USER && msg.author === currentAuthor;
    const hasToolCalls =
      role === MessageRole.ASSISTANT && !!msg.toolCalls && msg.toolCalls.length > 0;
    // Tool-результат валиден только в паре с уже выданным assistant(tool_use).
    // Осиротевший результат отдаём user-текстом: `tool` без `tool_calls`
    // ломает OpenAI-совместимые API и Anthropic (`invalid_request_error`:
    // на каждый `tool_result` нужен `tool_use`).
    const isPairedTool =
      role === MessageRole.TOOL && !!msg.toolCallId && emittedToolCallIds.has(msg.toolCallId);

    let content: string;
    let llmRole: string;
    let toolUse: Record<string, unknown>[] | undefined;

    if (hasToolCalls) {
      // Assistant с tool_calls — своего ИЛИ чужого агента — сохраняет
      // структуру вызова (role assistant + toolUse), чтобы парные
      // tool-результаты не осиротели. Чужому агенту добавляем текстовый
      // префикс атрибуции (при пустом content достаточно одних tool_calls).
      llmRole = MessageRole.ASSISTANT;
      // `index` — служебный ключ сборки стрима (номер дельты одного ответа,
      // `providers/tool-calls.ts`); в протоколе его нет, и на провод он не
      // уходит: часть OpenAI-совместимых провайдеров отвергает лишнее поле в
      // `tool_calls` истории.
      toolUse = msg.toolCalls?.map(({ index: _index, ...rest }) => rest);
      for (const tc of msg.toolCalls ?? []) {
        if (typeof tc.id === 'string') emittedToolCallIds.add(tc.id);
      }
      content = isOwnAssistant || !msg.content
        ? msg.content
        : `[${msg.agentRole}]: ${msg.content}`;
    } else if (isOwnAssistant || isOwnUser || isPairedTool) {
      content = msg.content;
      llmRole = role;
    } else {
      llmRole = 'user';
      content = withAttribution(msg);
    }

    // «Своё» **и** порождено той же парой provider+model, что текущий запрос —
    // только тогда thinking возвращается модели (ADR-117).
    const reasoningAllowed = isOwnAssistant && !isReasoningForeignModel(msg, currentPair);

    // ADR-115: ссылки на вложения реплики пользователя — байты доставит шов
    // `prepareRequestMessages` непосредственно перед вызовом провайдера.
    // Медиа assistant не отправляем вовсе (исходящее, см. `media-refs.ts`).
    const mediaRefs = messageMediaRefs(msg);

    result.push({
      id: '',
      role: llmRole,
      content,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      disabled: false,
      pinned: false,
      branchId: '',
      toolUse,
      toolCallId: isPairedTool ? msg.toolCallId : undefined,
      // ADR-117: reasoning прокидывается только «своему» assistant-сообщению
      // **той же** пары provider+model, что у текущего запроса (смена модели у
      // агента делает подписи thinking чужими протоколу).
      reasoning: reasoningAllowed ? msg.reasoning : undefined,
      // Anthropic: блоки thinking со своими подписями — восстанавливаются из
      // частей сообщения (мульти-блочный ответ), fallback — legacy-поля
      // `reasoning`+`reasoningSignature`. Без них tool-loop отвергается API.
      reasoningBlocks: reasoningAllowed ? reasoningBlocksOfMessage(msg) : undefined,
      // Anthropic: подпись thinking-блока и opaque-данные `redacted_thinking`
      // персистятся вместе с сообщением — без них tool-loop отвергается API
      // («thinking не возвращён в историю»). Только «свои» assistant-сообщения.
      reasoningSignature: reasoningAllowed ? msg.reasoningSignature : undefined,
      reasoningRedacted: reasoningAllowed ? msg.reasoningRedacted : undefined,
      agentRole: msg.agentRole,
      ...(mediaRefs.length > 0 ? { mediaRefs } : {}),
    });
  }

  // ADR-155 п. 8: **источник истории** тоже проходит защитный слой ремонта
  // tool-пар. Пары выше держит маппинг (осиротевший результат → user-текст), но
  // он бессилен против «вклинившегося» сообщения: порядок `assistant(tool_calls)
  // → user → tool` он пропускает как есть, а провайдер отвечает `400` на каждом
  // следующем ходу (инцидент ADR-155). Ремонт здесь нужен потому, что валидность
  // истории не должна зависеть от обёртки провайдера шлюзом: `wrapWithGateway`/
  // пул оборачивают не всегда (`orchestrator/routing.ts` возвращает inner как
  // есть без `gatewayConfig`/метрик), а провайдер ребёнка может прийти и вовсе
  // без обвязки. Слой идемпотентен (корректная история возвращается тем же
  // массивом), поэтому двойной прогон — маппинг + шлюз — безопасен; логирует
  // ремонт только шлюз (здесь молча — эта функция вызывается и диагностикой).
  return repairToolPairing(result).messages;
}

/**
 * ADR-090: «вопрос хода» — текст последнего сообщения
 * пользователя (то, по чему идёт retrieval в провайдере блока промпта).
 *
 * Правила:
 * - только сообщения **пользователя** (`role: user`); системные и
 *   state-сообщения (`role: system`, `metadata.state=true`) — не вопрос;
 * - сообщения, выключенные из контекста (`disabled`/`hidden`), не берутся:
 *   в LLM они не уходят, значит и retrieval по ним не идёт;
 * - сначала — сообщение, которым инициирован ход (`ProcessSetupArgs.message`),
 *   затем — последнее пользовательское сообщение истории (на случай, если ход
 *   начат не пользователем: cron/внешнее событие).
 *
 * Текст не логируется и не пишется в состояние промпта — он живёт только в
 * контексте вызова провайдера.
 */
export function resolveTurnQuery(session: Session, message?: Message): string | undefined {
  const candidates: Message[] = [];
  if (message) candidates.push(message);
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i]!;
    if (!message || msg.id !== message.id) candidates.push(msg);
  }
  for (const candidate of candidates) {
    const text = userQueryText(candidate);
    if (text) return text;
  }
  return undefined;
}

/** Текст сообщения, если оно является «вопросом хода». */
function userQueryText(message: Message): string | undefined {
  if (message.role !== MessageRole.USER) return undefined;
  if (message.disabled || message.hidden) return undefined;
  if (message.metadata?.state === true) return undefined;
  const text = message.content?.trim();
  return text ? text : undefined;
}

/**
 * ADR-070 §2.5: состав слоя истории (`messages`) — read-only. Зеркалит
 * реальную отправку через тот же `sessionMessagesToLlm`, что и
 * `_processMessage`, чтобы статистика не расходилась с запросом.
 *
 * ADR-126 §2: тот же фильтр user-directed сообщений, что и при отправке.
 * Триггер хода по умолчанию — последняя пользовательская реплика, адресованная
 * **агенту** (user-directed реплики триггером не являются).
 */
export function buildPromptHistoryInfo(
  session: Session,
  agentRole?: string,
  tokenRatio: number = DEFAULT_CHARS_PER_TOKEN,
  options?: LlmHistoryOptions,
): PromptHistoryInfo {
  // Отключённая пользовательская реплика выключает весь свой ход — зеркалим
  // то же подавление, что и в реальном ходе (`process-setup`).
  const contextMessages = suppressDisabledTurns(session.messages);
  const trigger = options?.trigger ?? defaultTurnTrigger(contextMessages);
  const sent = sessionMessagesToLlm(contextMessages, agentRole, session.userId, undefined, { trigger });

  // Сообщения: chars = content + JSON(toolUse) + reasoning, estTokens — по
  // калиброванному chars-per-token (как в манифесте промпта).
  let chars = 0;
  let secretPlaceholders = 0;
  const placeholderRe = new RegExp(PLACEHOLDER_PATTERN.source, 'g');
  for (const msg of sent) {
    let msgChars = msg.content.length;
    if (msg.toolUse) msgChars += JSON.stringify(msg.toolUse).length;
    if (msg.reasoning) msgChars += msg.reasoning.length;
    chars += msgChars;
    const matches = msg.content.match(placeholderRe);
    if (matches) secretPlaceholders += matches.length;
  }

  // State-сообщения: role system (не disabled/hidden), текст — как уходит в LLM.
  const stateMap = new Map<string, { count: number; chars: number }>();
  for (const msg of contextMessages) {
    if (msg.role !== MessageRole.SYSTEM || msg.disabled || msg.hidden) continue;
    const type = typeof msg.metadata?.type === 'string' ? msg.metadata.type : 'state';
    const entry = stateMap.get(type) ?? { count: 0, chars: 0 };
    entry.count += 1;
    entry.chars += wrapStateContent(type, msg.content).length;
    stateMap.set(type, entry);
  }
  const stateMessages: PromptHistoryStateMessage[] = [...stateMap.entries()]
    .map(([type, v]) => ({
      type,
      count: v.count,
      chars: v.chars,
      estTokens: estimateTokens(v.chars, tokenRatio),
    }))
    .sort((a, b) => b.chars - a.chars || a.type.localeCompare(b.type));

  // Исключённые: ровно то, что отфильтровывает `sessionMessagesToLlm`.
  const excluded = { disabled: 0, hidden: 0, info: 0 };
  for (const msg of contextMessages) {
    if (msg.disabled) excluded.disabled += 1;
    if (msg.hidden) excluded.hidden += 1;
    if (msg.role === MessageRole.INFO) excluded.info += 1;
  }

  // Вложения: нетекстовые части отправляемых сообщений.
  let attachmentCount = 0;
  let attachmentChars = 0;
  // ADR-115: медиа-части стоят модели не по символам, а фиксированными
  // оценками (см. `media-tokens.ts`) — добавляем их к текстовой оценке
  // `messages.estTokens`. Формат `PromptHistoryInfo` не меняется.
  let mediaTokens = 0;
  for (const msg of contextMessages) {
    if (msg.disabled || msg.hidden || msg.role === MessageRole.INFO) continue;
    if (msg.role === MessageRole.ASSISTANT && msg.metadata?.status === 'error') continue;
    mediaTokens += estimateMediaTokens(msg.parts);
    for (const part of msg.parts) {
      if (part.type === 'text') continue;
      attachmentCount += 1;
      const data = part.data === undefined ? '' : JSON.stringify(part.data) ?? '';
      const meta = (part as { metadata?: unknown }).metadata;
      const metaStr = meta === undefined ? '' : JSON.stringify(meta) ?? '';
      attachmentChars += data.length + metaStr.length;
    }
  }

  return {
    messages: {
      count: sent.length,
      chars,
      estTokens: estimateTokens(chars, tokenRatio) + mediaTokens,
    },
    stateMessages,
    excluded,
    attachments: { count: attachmentCount, chars: attachmentChars },
    secretPlaceholders,
  };
}

/**
 * Триггер хода по умолчанию (ADR-126 §2): последняя пользовательская
 * реплика, адресованная **агенту**.
 *
 * User-directed реплики («@alice проверь») триггером не являются — ход
 * запускает агентская часть сообщения.
 */
function defaultTurnTrigger(messages: readonly Message[]): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role !== MessageRole.USER) continue;
    if (isUserDirected(msg)) continue;
    return msg;
  }
  return undefined;
}

/** `promptMeta` последнего assistant-сообщения активного агента. */
export function lastPromptMeta(session: Session, agentRole?: string): PromptMeta | null {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i]!;
    if (msg.role !== MessageRole.ASSISTANT || !msg.promptMeta) continue;
    if (agentRole && msg.promptMeta.agentRole && msg.promptMeta.agentRole !== agentRole) continue;
    return msg.promptMeta;
  }
  return null;
}

/** Ключ мемоизации хода — все входы, влияющие на результат резолва инструкций. */
export function instructionsMemoKey(input: {
  workingDir: string;
  contextWindow: number;
  model: string;
  language: string;
  projectId?: string;
  injection: { enabled: boolean; mode: InjectionPolicy };
  maxChars?: number;
}): string {
  return JSON.stringify([
    input.workingDir,
    input.model,
    input.contextWindow,
    input.language,
    input.projectId ?? '',
    `${input.injection.enabled ? 1 : 0}:${input.injection.mode}`,
    input.maxChars ?? 0,
  ]);
}
