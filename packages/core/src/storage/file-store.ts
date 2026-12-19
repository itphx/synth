import { readFile, writeFile, rename, mkdir, unlink, access, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { Session, SessionMeta, Message, MessageStatus, SessionStatus, SessionSettings, SessionMode, Part, SessionOrigin, SessionReference, SessionWorktree, PromptState, PromptMeta, AuthorityPrincipal, InputMention, ObfuscationSecretRef } from '@itphx/synth-shared';
import { atomicWrite, safeJsonParse, AsyncLock, generateId, makeTextPart, buildContentFromParts, normalizeIconKey, normalizeColorKey, normalizeSessionParticipantRole, nowISO, stripNullBytesDeep } from '@itphx/synth-shared';
import type {
  MessagesPage,
  MessagesPageOptions,
  MessageSearchOptions,
  MessageSearchPage,
  MutateHistoryOptions,
  MutateHistoryResult,
  MutateMessageOptions,
  MutateMessageResult,
  MutateMetaOptions,
  MutateMetaResult,
  SessionExtras,
  SessionFilter,
  SessionRepository,
} from './ports/session-repository.js';
import { findMessageIndex, isStaleDraftWrite, prepareMessageForAppend, prepareMessageForUpdate } from './message-write.js';
import { assignMissingOrd, maxOrdOf, mergeSessionMeta, normalizeMessageSeq, toSessionMeta } from './session-meta.js';
import { selectMessagePage } from '../sessions/message-page.js';
import { normalizeSearchQuery, searchMessagesInList } from '../sessions/search.js';
import {
  findMessageById,
  selectMessagesTail,
  sumMediaBytesOfMessages,
} from '../sessions/message-facts.js';

export interface StorageConfig {
  dataDir: string;
  /**
   * Бюджет in-memory кэша **метаданных** сессий (`FileStore._metaCache`),
   * байты. Дефолт — 64 МиБ.
   *
   * Зачем: документ сессии — один JSON-файл с историей внутри, поэтому каждое
   * чтение меты (`loadMeta`/`loadLight`/`loadExtras`/`listLight`) разбирало
   * историю всех сессий (на стенде: 173 сессии / 412 МБ → 4.4 с на список при
   * 787 КБ полезной меты). Кэш живёт **внутри файловой реализации** и не меняет
   * контракт порта (ADR-096): домен по-прежнему ходит только через
   * `SessionRepository`.
   */
  metaCacheBytes?: number;
  /**
   * Путь файла **персистентного** кэша метаданных сессий. Дефолт —
   * `{dataDir}/cache/session-meta.json`.
   *
   * Зачем: in-memory кэш (см. `metaCacheBytes`) убирает повторный разбор
   * истории, но не холодный старт — сразу после рестарта список снова разбирает
   * все документы (на стенде 173 сессии / 412 МБ → 4.0 с на первый
   * `sessions?limit=100`). Файл-кэш отдаёт мету без чтения документов; свежесть
   * держится тем же ключом `mtimeNs`+`size`, поэтому файл — производный и
   * недоверенный: устаревшая/битая запись просто перечитывается с диска.
   *
   * `''` (пустая строка) — персистентность **отключена** (только память):
   * нужно тестам и тем, кто не хочет писать в каталог данных.
   *
   * Один файл, а не каталог per-session sidecar'ов: кэш производный, писать его
   * на каждую мутацию не нужно (дебаунс), и он не должен дробить запись сессии
   * на несколько файлов.
   */
  metaCacheFile?: string;
}

/** Дефолтный бюджет кэша метаданных сессий (64 МиБ). */
const META_CACHE_DEFAULT_BYTES = 64 * 1024 * 1024;

/**
 * Версия формата файла-кэша меты. Чужое значение → файл игнорируется целиком
 * (кэш производный: расхождение формата не ошибка, а холодное чтение).
 */
const META_CACHE_FILE_VERSION = 1;

/**
 * Задержка дебаунса записи файла-кэша, мс. Кэш производный — писать его на
 * каждую мутацию незачем: серия записей сессии даёт одну запись файла.
 */
const META_CACHE_PERSIST_DEBOUNCE_MS = 1000;

/**
 * Метка свежести файла сессии — ключ инвалидации кэша меты (`mtimeNs`+`size`).
 * `bigint`: сравнение побайтовое, точность наносекунд важна.
 *
 * `ino` в ключ свежести не входит: он нужен только шву записи
 * (`_writeSession`), чтобы убедиться, что по целевому пути лежит **наш** файл
 * (`rename` сохраняет inode, чужая запись даёт другой номер).
 */
interface SessionFileStat {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
}

/** Запись кэша метаданных сессии: ключ инвалидации — `mtimeNs`+`size` файла. */
interface MetaCacheEntry {
  mtimeNs: bigint;
  size: bigint;
  /** Мета без истории (`messages`/`checkpoints` пусты) — источник проекций. */
  meta: Session;
  /** Учёт бюджета: приблизительный размер записи в байтах. */
  bytes: number;
}

/**
 * Запись файла-кэша меты. `mtimeNs`/`size` — строки: bigint в JSON не
 * сериализуется (`BigInt.prototype.toJSON` нет), а точность наносекунд важна —
 * ключ свежести сравнивается побайтово.
 */
interface SerializedMetaCacheEntry {
  id: string;
  mtimeNs: string;
  size: string;
  /** Мета сессии **без истории** (та же форма, что `_stripHistory`). */
  meta: Session;
}

/** Формат файла-кэша меты (`{dataDir}/cache/session-meta.json`). */
interface SerializedMetaCacheFile {
  version: number;
  /** Порядок = порядок LRU: старые записи первыми (вытесняются с начала). */
  entries: SerializedMetaCacheEntry[];
}

interface SerializedUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
}

interface SerializedPart {
  id: string;
  type: string;
  data: unknown;
  /** Anthropic thinking: подпись/redacted части (аддитивное поле). */
  metadata?: Part['metadata'];
}

interface SerializedMessage {
  id?: string;
  role: string;
  seq?: number;
  origin?: string;
  source_msg_id?: string;
  parts?: SerializedPart[];
  content: string;
  tool_calls?: Record<string, unknown>[];
  tool_call_id?: string;
  created_at: string;
  disabled: boolean;
  pinned: boolean;
  hidden: boolean;
  /** ADR-126 §14: локальные `/`-команды — вне LLM-контекста. */
  ephemeral?: boolean;
  debug_data?: Record<string, unknown>;
  model?: string;
  provider?: string;
  provider_type?: string;
  usage?: SerializedUsage;
  reasoning?: string;
  /**
   * Anthropic-протокол: подпись thinking-блока и opaque-данные
   * `redacted_thinking`. Без них следующий запрос tool-loop отвергается API —
   * поэтому они персистятся вместе с сообщением (аддитивные поля, legacy-записи
   * читаются как `undefined`).
   */
  reasoning_signature?: string;
  reasoning_redacted?: string[];
  source?: string;
  author?: string;
  agent_role?: string;
  /**
   * ADR-106 Ф4: принципал ввода (кто отправил сообщение). Хранится вместе с
   * сообщением, чтобы автор хода не пересчитывался при исполнении (очередь
   * читается с диска — без сохранения принципал терялся бы).
   */
  principal?: AuthorityPrincipal;
  metadata?: Record<string, unknown>;
  /** ADR-070 §2.4: предсказание/валидация prompt-cache (camelCase внутри). */
  prompt_meta?: PromptMeta;
  summary_of?: number[];
  /** ADR-034: результат проверки качества ответа (QC-бейдж в UI). */
  qa_pass?: boolean;
  qa_reason?: string;
  /**
   * ADR-118 §2: монотонный порядок записи в историю сессии. Выдаётся портом
   * при материализации и **не перенумеровывается** (в отличие от
   * позиционного `seq`). Legacy-записи без поля → `undefined`.
   */
  ord?: number;
  /** ADR-118 §1: идентификатор хода (`Turn`), которому принадлежит сообщение. */
  turn_id?: string;
  /** ADR-118 §1: индекс шага внутри хода (0-based). */
  step_index?: number;
  /** ADR-118 §5: статус сообщения-хода («финал» — смена статуса). */
  status?: MessageStatus;
  /**
   * ADR-126 §2: упоминания сообщения (`@`). Аддитивное поле: в записях до
   * ADR-126/ADR-126 его нет вовсе (чтение → `undefined`).
   */
  mentions?: InputMention[];
}

interface SerializedSessionReference {
  session_id: string;
  label: string;
  message_range: [number, number];
  auto_summary?: string;
  created_at: string;
}

interface SerializedSessionParticipant {
  user_id: string;
  role: string;
  added_at?: string;
}

/**
 * ADR-114: привязка сессии к worktree в форме хранения (snake_case — как
 * соседние составные поля записи сессии).
 */
interface SerializedSessionWorktree {
  worktree_id: string;
  project_id: string;
  repo_path?: string;
  directory: string;
  branch: string;
}

interface SerializedSession {
  id: string;
  title?: string;
  icon?: string;
  color?: string;
  parent_id?: string;
  /**
   * ADR-155 п. 5: `tool_call_id` вызова `task`, которым создана дочерняя сессия
   * (`Session.parentCallId`). В записях, созданных до создания поля, его нет —
   * чтение даёт `undefined`.
   */
  parent_call_id?: string;
  branch_point?: string;
  plan_approved?: boolean;
  mode?: string;
  /** ADR-106 Ф4 (шаг C): режим по принципалу (переопределения режима сессии). */
  mode_by_principal?: Record<string, SessionMode>;
  todos?: unknown[];
  /** ADR-070 §2.4/§2.7: состояние промпта per-agent. */
  prompt_states?: Record<string, PromptState>;
  /** Карта обфускации LLM Gateway (ADR-036). */
  obfuscation_map?: Record<string, string>;
  /**
   * PROP-145 (шаг 4a): ссылки обфускации (плейсхолдер → запись vault).
   * Значения секретов здесь нет — только адрес записи; без поля (legacy)
   * работает прежняя карта `obfuscation_map`.
   */
  obfuscation_refs?: Record<string, ObfuscationSecretRef>;
  session_origin?: string;
  user_id?: string;
  owner_id?: string;
  project_id?: string;
  /**
   * Маркер источника при переносе между инстансами (`Session.sourceSessionId`):
   * ключ дедупликации повторного импорта. В записях, созданных до появления
   * поля, его нет — чтение даёт `undefined`.
   */
  source_session_id?: string;
  /**
   * ADR-114: привязка к worktree (аддитивно). В записях, созданных до
   * ADR-114, поля нет — чтение даёт `undefined` (прежнее поведение).
   */
  worktree?: SerializedSessionWorktree;
  /** ADR-106 Ф4: участники сессии (потолок хода по роли). */
  participants?: SerializedSessionParticipant[];
  messages: SerializedMessage[];
  pending_messages: SerializedMessage[];
  /** ADR-104: очередь инъекций (steering) — отдельно от `pending_messages`. */
  steer_inbox?: SerializedMessage[];
  status: Record<string, unknown>;
  settings: Record<string, unknown>;
  references: SerializedSessionReference[];
  branches: unknown[];
  checkpoints: SerializedCheckpoint[];
  sticky_notes: StickyNoteData[];
  current_stream?: Record<string, unknown>;
  /**
   * Персистентное состояние ретрая сессии (`SessionRetryState`, snake_case).
   * В записях, созданных до появления поля, его нет — чтение даёт `undefined`.
   */
  retry?: Record<string, unknown>;
  /** Пакет «индивидуальные параметры провайдера»: durable-поле `Session.retryPolicy` (число попыток хода, записанное процессором на старте хода). В записях до пакета поля нет — `undefined`. */
  retry_policy?: { max_attempts: number };
  summarization_pending: boolean;
  can_summarize: boolean;
  input_cost: number;
  output_cost: number;
  cache_read_cost: number;
  cache_write_cost: number;
  cache_hit_rate?: number;
  created_at: string;
  updated_at: string;
  /** ADR-089: время авто-архивации ephemeral-сессии. */
  expires_at?: string;
  /** ADR-089: время архивации сессии. */
  archived_at?: string;
  /** PROP-154 (Ф4): сессия заархивирована каскадом архивации проекта. */
  archived_by_project?: boolean;
  /** PROP-154 (Ф3): момент отметки «сессия завершена». */
  completed_at?: string;
  /** PROP-154 (Ф3): id пользователя, поставившего отметку «завершена». */
  completed_by?: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  /** ADR-148 (этап 5): кэш занятости контекста; нет поля — кэша нет. */
  context_tokens?: number;
  /** ADR-148 (этап 5): окно модели для кэша; `0`/нет поля — неизвестно. */
  context_window?: number;
}

interface StickyNoteData {
  id: string;
  content: string;
  created_at: string;
  updated_at: string;
  disabled: boolean;
}

interface SerializedCheckpoint {
  id: string;
  session_id: string;
  messages: SerializedMessage[];
  created_at: string;
}

function serializePart(part: Part): SerializedPart {
  return {
    id: part.id,
    type: part.type,
    data: part.data,
    // Anthropic thinking: подпись блока/redacted — аддитивное поле части.
    ...(part.metadata ? { metadata: part.metadata } : {}),
  };
}

function deserializePart(data: SerializedPart): Part {
  return {
    id: data.id,
    type: data.type as Part['type'],
    data: data.data,
    ...(data.metadata ? { metadata: data.metadata } : {}),
  };
}

function serializeMessage(msg: Message): SerializedMessage {
  return {
    id: msg.id,
    role: msg.role,
    seq: msg.seq,
    origin: msg.origin,
    source_msg_id: msg.sourceMsgId,
    parts: msg.parts.map(serializePart),
    content: msg.content,
    tool_calls: msg.toolCalls,
    tool_call_id: msg.toolCallId,
    created_at: msg.createdAt,
    disabled: msg.disabled,
    pinned: msg.pinned,
    hidden: msg.hidden,
    ephemeral: msg.ephemeral,
    debug_data: msg.debugData,
    model: msg.model,
    provider: msg.provider,
    provider_type: msg.providerType,
    usage: msg.usage ? {
    input_tokens: msg.usage.inputTokens,
    output_tokens: msg.usage.outputTokens,
    total_tokens: msg.usage.totalTokens,
    cache_read_tokens: msg.usage.cacheReadTokens,
    cache_write_tokens: msg.usage.cacheWriteTokens,
    reasoning_tokens: msg.usage.reasoningTokens,
  } : undefined,
    reasoning: msg.reasoning,
    reasoning_signature: msg.reasoningSignature,
    reasoning_redacted: msg.reasoningRedacted,
    source: msg.source,
    author: msg.author,
    agent_role: msg.agentRole,
    principal: msg.principal,
    metadata: msg.metadata,
    prompt_meta: msg.promptMeta,
    summary_of: msg.summaryOf,
    qa_pass: msg.qa_pass,
    qa_reason: msg.qa_reason,
    // ADR-118: порядок записи (`ord`), ход (`turn_id`/`step_index`) и статус
    // сообщения — аддитивные поля (в записях до ADR-118 их нет вовсе).
    ord: msg.ord,
    turn_id: msg.turnId,
    step_index: msg.stepIndex,
    status: msg.status,
    // ADR-126 §2: упоминания сообщения (`@`) — аддитивное поле.
    mentions: msg.mentions,
  };
}

function deserializeMessage(data: SerializedMessage): Message {
  const hasParts = Array.isArray(data.parts) && data.parts.length > 0;
  let parts: Part[];

  if (hasParts) {
    parts = data.parts!.map(deserializePart);
  } else {
    parts = [];
    if (data.content) {
      parts.push(makeTextPart(data.content));
    }
    if (data.reasoning) {
      parts.push({ id: generateId(), type: 'reasoning' as const, data: data.reasoning });
    }
    if (data.tool_calls && data.tool_calls.length > 0) {
      for (const tc of data.tool_calls) {
        const func = tc.function as { name: string; arguments: unknown } | undefined;
        parts.push({
          id: generateId(),
          type: 'tool_use' as const,
          data: { name: func?.name ?? 'unknown', args: func?.arguments ?? {} },
        });
      }
    }
    if (data.role === 'tool' && data.tool_call_id) {
      parts.push({
        id: generateId(),
        type: 'tool_result' as const,
        data: { content: data.content, isError: false },
      });
    }
  }

  // Reasoning-части — служебные данные протокола (подпись thinking-блока), а не
  // текст сообщения: в `content` они не попадают, иначе после перезагрузки
  // `<reasoning>…</reasoning>` подмешался бы к ответу модели. Legacy-ветка (без
  // `parts`) сохраняет прежнее восстановление content из reasoning.
  const content = hasParts
    ? buildContentFromParts(parts.filter((part) => part.type !== 'reasoning'))
    : buildContentFromParts(parts);

  return {
    id: data.id || generateId(),
    role: data.role as Message['role'],
    seq: data.seq ?? 0,
    origin: (data.origin || 'local') as Message['origin'],
    sourceMsgId: data.source_msg_id,
    parts,
    content,
    toolCalls: data.tool_calls,
    toolCallId: data.tool_call_id,
    createdAt: data.created_at,
    disabled: data.disabled,
    pinned: data.pinned,
    hidden: data.hidden,
    ephemeral: data.ephemeral,
    debugData: data.debug_data,
    model: data.model,
    provider: data.provider,
    providerType: data.provider_type,
    usage: data.usage ? {
    inputTokens: data.usage.input_tokens,
    outputTokens: data.usage.output_tokens,
    totalTokens: data.usage.total_tokens,
    cacheReadTokens: data.usage.cache_read_tokens,
    cacheWriteTokens: data.usage.cache_write_tokens,
    reasoningTokens: data.usage.reasoning_tokens,
  } : undefined,
    reasoning: data.reasoning,
    // Anthropic: подпись thinking-блока и opaque `redacted_thinking` —
    // аддитивные поля (legacy-записи → undefined). `reasoning`-часть выше
    // восстанавливается из `data.reasoning` как и раньше.
    reasoningSignature: data.reasoning_signature,
    reasoningRedacted: data.reasoning_redacted,
    source: data.source as Message['source'],
    author: data.author,
    agentRole: data.agent_role,
    // ADR-106 Ф4: принципал ввода — legacy-сообщения без поля → undefined.
    principal: data.principal,
    metadata: data.metadata,
    promptMeta: data.prompt_meta,
    summaryOf: data.summary_of,
    // Обратная совместимость: legacy-сессии без полей → undefined (без дефолтов).
    qa_pass: data.qa_pass,
    qa_reason: data.qa_reason,
    // ADR-118: порядок/ход/статус — аддитивные поля (legacy → undefined).
    ord: data.ord,
    turnId: data.turn_id,
    stepIndex: data.step_index,
    status: data.status,
    // ADR-126 §2: упоминания сообщения (`@`) — аддитивное поле (legacy →
    // undefined).
    mentions: data.mentions,
  };
}

/**
 * ADR-114: привязка сессии к worktree → форма хранения (snake_case).
 * Отсутствие привязки — `undefined` (поле не пишется вовсе).
 */
function serializeSessionWorktree(worktree: SessionWorktree): SerializedSessionWorktree {
  return {
    worktree_id: worktree.worktreeId,
    project_id: worktree.projectId,
    ...(worktree.repoPath !== undefined ? { repo_path: worktree.repoPath } : {}),
    directory: worktree.directory,
    branch: worktree.branch,
  };
}

/**
 * ADR-114: привязка из формы хранения → домен.
 *
 * Терпима к отсутствию поля (записи до ADR-114) и к частичным значениям:
 * привязка без `worktree_id`/`directory` бессмысленна (нечего резолвить) —
 * она игнорируется, сессия работает как прежде. Недостающие `project_id`/
 * `branch` — пустая строка (поле необязательное по смыслу).
 */
function deserializeSessionWorktree(data: unknown): SessionWorktree | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const raw = data as Partial<SerializedSessionWorktree>;
  const worktreeId = typeof raw.worktree_id === 'string' ? raw.worktree_id : '';
  const directory = typeof raw.directory === 'string' ? raw.directory : '';
  if (!worktreeId || !directory) return undefined;
  return {
    worktreeId,
    projectId: typeof raw.project_id === 'string' ? raw.project_id : '',
    ...(typeof raw.repo_path === 'string' ? { repoPath: raw.repo_path } : {}),
    directory,
    branch: typeof raw.branch === 'string' ? raw.branch : '',
  };
}

function serializeSession(session: Session): SerializedSession {
  return {
    id: session.id,
    title: session.title,
    icon: session.icon,
    color: session.color,
    parent_id: session.parentId,
    // ADR-155 п. 5: durable-связка «вызов → ребёнок» — не теряется при reload
    // (без неё после рестарта незакрытый вызов `task` не доиграть).
    ...(session.parentCallId ? { parent_call_id: session.parentCallId } : {}),
    branch_point: session.branchPoint,
    plan_approved: session.planApproved,
    mode: session.mode,
    // ADR-106 Ф4 (шаг C): режим по принципалу — не теряется при reload.
    mode_by_principal: session.modeByPrincipal,
    todos: session.todos,
    prompt_states: session.promptStates,
    obfuscation_map: session.obfuscationMap,
    // PROP-145 (шаг 4a): ссылки на записи vault — не теряются при reload
    // (в документе только адрес, значение живёт в vault).
    ...(session.obfuscationRefs ? { obfuscation_refs: session.obfuscationRefs } : {}),
    session_origin: session.sessionOrigin,
    user_id: session.userId,
    owner_id: session.ownerId,
    project_id: session.projectId,
    // Маркер источника переноса (ключ дедупликации повторного импорта) —
    // не теряется при reload.
    ...(session.sourceSessionId ? { source_session_id: session.sourceSessionId } : {}),
    // ADR-114: привязка к worktree — не теряется при reload (переживает рестарт).
    ...(session.worktree ? { worktree: serializeSessionWorktree(session.worktree) } : {}),
    // ADR-106 Ф4: участники сессии — не теряются при reload.
    participants: (session.participants ?? []).map((participant) => ({
      user_id: participant.userId,
      role: participant.role,
      ...(participant.addedAt ? { added_at: participant.addedAt } : {}),
    })),
    messages: session.messages.map(serializeMessage),
    pending_messages: session.pendingMessages.map(serializeMessage),
    steer_inbox: (session.steerInbox ?? []).map(serializeMessage),
    status: session.status as unknown as Record<string, unknown>,
    settings: session.settings as unknown as Record<string, unknown>,
    references: (session.references || []).map((ref) => ({
      session_id: ref.sessionId,
      label: ref.label,
      message_range: ref.messageRange,
      auto_summary: ref.autoSummary,
      created_at: ref.createdAt,
    })),
    branches: [],
    checkpoints: session.checkpoints.map((c) => ({
      id: c.id,
      session_id: c.sessionId,
      messages: c.messages.map(serializeMessage),
      created_at: c.createdAt,
    })),
    sticky_notes: session.stickyNotes.map((n) => ({
      id: n.id,
      content: n.content,
      created_at: n.createdAt,
      updated_at: n.updatedAt,
      disabled: n.disabled,
    })),
    current_stream: session.currentStream
      ? {
          stream_id: session.currentStream.streamId,
          message: session.currentStream.message,
          agent_role: session.currentStream.agentRole,
          started_at: session.currentStream.startedAt,
          cancelled: session.currentStream.cancelled,
          // ADR-118 §10: метка хода живого стрима — без неё теряется при
          // перечитывании сессии с диска (`current_stream.turn_id` в DTO).
          // «Хода нет» — `null` (единое представление с PostgreSQL-драйвером
          // и DTO сессии; чтение терпит и отсутствие поля).
          turn_id: session.currentStream.turnId ?? null,
          // Владелец маркера хода (процесс инстанса): по нему рестарт
          // отличает живой ход от маркера убитого процесса.
          ...(session.currentStream.owner ? { owner: session.currentStream.owner } : {}),
        }
      : undefined,
    // Персистентное состояние ретрая (переживает reload/restart): без него
    // после перезагрузки страницы клиент не видел бы, что ход повторяется.
    retry: session.retry
      ? {
          stream_id: session.retry.streamId,
          attempt: session.retry.attempt,
          max_retries: session.retry.maxRetries,
          retry_at: session.retry.retryAt,
          ...(session.retry.error ? { error: session.retry.error } : {}),
        }
      : undefined,
    // Пакет «индивидуальные параметры провайдера»: durable-предел попыток хода
    // (`retryPolicy.maxAttempts`) — переживает reload/restart вместе с состоянием ретрая.
    ...(session.retryPolicy ? { retry_policy: { max_attempts: session.retryPolicy.maxAttempts } } : {}),
    // Пакет «индивидуальные параметры провайдера»: durable-предел попыток хода
    // (`retryPolicy.maxAttempts`, пишется процессором на старте хода) — переживает
    // reload/restart; без маппинга поле молча терялось при перечитывании сессии.
    ...(session.retryPolicy ? { retry_policy: { max_attempts: session.retryPolicy.maxAttempts } } : {}),
    summarization_pending: session.summarizationPending,
    can_summarize: session.canSummarize,
    input_cost: session.inputCost,
    output_cost: session.outputCost,
    cache_read_cost: session.cacheReadCost,
    cache_write_cost: session.cacheWriteCost,
    cache_hit_rate: session.cacheHitRate,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    expires_at: session.expiresAt,
    archived_at: session.archivedAt,
    /** PROP-154 (Ф4): маркер каскада — пишется только `true` (паритет с PG-default `false`). */
    ...(session.archivedByProject === true ? { archived_by_project: true } : {}),
    /** PROP-154 (Ф3): отметка «сессия завершена» (нет значения — ключа нет). */
    ...(session.completedAt !== undefined ? { completed_at: session.completedAt } : {}),
    ...(session.completedBy !== undefined ? { completed_by: session.completedBy } : {}),
    input_tokens: session.inputTokens,
    output_tokens: session.outputTokens,
    total_tokens: session.totalTokens,
    cache_read_tokens: session.cacheReadTokens,
    cache_write_tokens: session.cacheWriteTokens,
    reasoning_tokens: session.reasoningTokens,
    // ADR-148 (этап 5): кэш занятости контекста — аддитивно (нет значения —
    // ключа нет, чтение даёт `undefined` = кэша нет).
    ...(session.contextTokens !== undefined ? { context_tokens: session.contextTokens } : {}),
    ...(session.contextWindow !== undefined ? { context_window: session.contextWindow } : {}),
  };
}

function deserializeSession(data: SerializedSession): Session {
  // ADR-114: привязка к worktree (legacy-записи без поля → undefined).
  const worktree = deserializeSessionWorktree(data.worktree);
  return {
    id: data.id,
    title: data.title,
    icon: normalizeIconKey(data.icon),
    color: normalizeColorKey(data.color),
    parentId: data.parent_id,
    // ADR-155 п. 5: id вызова `task`, создавшего ребёнка (legacy-записи без поля → undefined).
    ...(data.parent_call_id ? { parentCallId: data.parent_call_id } : {}),
    branchPoint: data.branch_point,
    planApproved: data.plan_approved,
    mode: data.mode as Session['mode'],
    // ADR-106 Ф4 (шаг C): режим по принципалу.
    ...(data.mode_by_principal && Object.keys(data.mode_by_principal).length > 0
      ? { modeByPrincipal: data.mode_by_principal }
      : {}),
    todos: data.todos as Session['todos'],
    promptStates: data.prompt_states,
    obfuscationMap: data.obfuscation_map,
    // PROP-145 (шаг 4a): ссылки на записи vault (legacy-записи без поля → undefined).
    ...(data.obfuscation_refs ? { obfuscationRefs: data.obfuscation_refs } : {}),
    sessionOrigin: (data.session_origin as SessionOrigin) || 'user',
    userId: data.user_id,
    ownerId: data.owner_id,
    projectId: data.project_id,
    // Маркер источника переноса (legacy-записи без поля → undefined).
    ...(data.source_session_id ? { sourceSessionId: data.source_session_id } : {}),
    // ADR-114: привязка к worktree (legacy-записи без поля → undefined).
    ...(worktree ? { worktree } : {}),
    // ADR-106 Ф4: участники сессии (потолок хода по роли).
    ...(data.participants && data.participants.length > 0
      ? {
          participants: data.participants.map((participant) => ({
            userId: participant.user_id,
            role: normalizeSessionParticipantRole(participant.role),
            ...(participant.added_at ? { addedAt: participant.added_at } : {}),
          })),
        }
      : {}),
    messages: data.messages.map(deserializeMessage),
    pendingMessages: data.pending_messages.map(deserializeMessage),
    steerInbox: (data.steer_inbox ?? []).map(deserializeMessage),
    status: data.status as unknown as SessionStatus,
    settings: data.settings as unknown as SessionSettings,
    checkpoints: (data.checkpoints || []).map((c: SerializedCheckpoint) => ({
      id: c.id,
      sessionId: c.session_id,
      messages: c.messages.map(deserializeMessage),
      createdAt: c.created_at,
    })),
    references: (data.references || []).map((ref: SerializedSessionReference): SessionReference => ({
      type: 'session_reference' as const,
      sessionId: ref.session_id,
      label: ref.label,
      messageRange: ref.message_range,
      autoSummary: ref.auto_summary,
      createdAt: ref.created_at,
    })),
    stickyNotes: (data.sticky_notes || []).map((n: StickyNoteData) => ({
      id: n.id,
      content: n.content,
      createdAt: n.created_at,
      updatedAt: n.updated_at,
      disabled: n.disabled,
    })),
    currentStream: data.current_stream
      ? {
          streamId: data.current_stream.stream_id as string,
          message: data.current_stream.message as string,
          agentRole: data.current_stream.agent_role as string | undefined,
          startedAt: data.current_stream.started_at as string,
          cancelled: data.current_stream.cancelled as boolean,
          // ADR-118 §10: метка хода живого стрима (legacy-сессии — нет).
          // Формы хранения: `null` (новые записи) или отсутствие поля
          // (legacy) — обе читаются как «хода нет».
          turnId: (data.current_stream.turn_id as string | null | undefined) ?? undefined,
          owner: (data.current_stream.owner as string | null | undefined) ?? undefined,
        }
      : undefined,
    // Персистентное состояние ретрая (legacy-записи без поля → undefined).
    retry: data.retry
      ? {
          streamId: data.retry.stream_id as string,
          attempt: data.retry.attempt as number,
          maxRetries: data.retry.max_retries as number,
          retryAt: data.retry.retry_at as string,
          ...(data.retry.error ? { error: data.retry.error as string } : {}),
        }
      : undefined,
    // Пакет «индивидуальные параметры провайдера»: durable-предел попыток хода
    // (legacy-записи без поля → undefined; переживает reload).
    ...(data.retry_policy && typeof data.retry_policy === 'object'
      ? { retryPolicy: { maxAttempts: (data.retry_policy as { max_attempts?: unknown }).max_attempts as number } }
      : {}),
    summarizationPending: data.summarization_pending ?? false,
    canSummarize: data.can_summarize ?? false,
    inputCost: data.input_cost ?? 0,
    outputCost: data.output_cost ?? 0,
    cacheReadCost: data.cache_read_cost ?? 0,
    cacheWriteCost: data.cache_write_cost ?? 0,
    cacheHitRate: data.cache_hit_rate,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
    expiresAt: data.expires_at,
    archivedAt: data.archived_at,
    /** PROP-154 (Ф4): маркер каскада (legacy-записи без поля — undefined). */
    ...(data.archived_by_project === true ? { archivedByProject: true } : {}),
    /** PROP-154 (Ф3): отметка «сессия завершена» (legacy-записи без полей — undefined). */
    ...(typeof data.completed_at === 'string' ? { completedAt: data.completed_at } : {}),
    ...(typeof data.completed_by === 'string' ? { completedBy: data.completed_by } : {}),
    inputTokens: data.input_tokens,
    outputTokens: data.output_tokens,
    totalTokens: data.total_tokens,
    cacheReadTokens: data.cache_read_tokens ?? 0,
    cacheWriteTokens: data.cache_write_tokens ?? 0,
    reasoningTokens: data.reasoning_tokens ?? 0,
    // ADR-148 (этап 5): кэш занятости контекста; legacy-записи без полей —
    // `undefined` (= кэша нет, `context_usage` считается по истории).
    ...(typeof data.context_tokens === 'number' ? { contextTokens: data.context_tokens } : {}),
    ...(typeof data.context_window === 'number' ? { contextWindow: data.context_window } : {}),
  };
}

export class FileStore implements SessionRepository {
  private _sessionLocks = new Map<string, AsyncLock>();

  /**
   * In-memory кэш **метаданных** сессий (без истории). Порядок вставки Map —
   * LRU: обращение к записи переустанавливает её в конец, вытеснение — с начала.
   *
   * Инвалидация: (1) write-through в единственном шве записи `_writeSession`
   * (через него идут `save`/`appendMessage`/`updateMessage`/`mutateMeta`/
   * `mutateHistory`/`mutateMessage`); (2) сверка `mtimeNs`+`size` файла на каждом
   * чтении — внешняя правка (другой процесс/стенд) видна сразу; (3) `delete`.
   */
  private _metaCache = new Map<string, MetaCacheEntry>();
  private _metaCacheBytes = 0;
  private readonly _metaCacheMaxBytes: number;

  /**
   * Путь файла-кэша меты; `null` — персистентность отключена
   * (`metaCacheFile: ''`). Файл читается **лениво** (первое обращение к кэшу) и
   * пишется дебаунсом — см. `_ensureMetaCacheLoaded`/`_scheduleMetaCacheSave`.
   */
  private readonly _metaCacheFile: string | null;
  /** Файл-кэш уже прочитан (успешно или нет) — ленивая загрузка одноразовая. */
  private _metaCacheLoaded = false;
  /** Незавершённая ленивая загрузка (single-flight: параллельные чтения ждут её). */
  private _metaCacheLoadPromise: Promise<void> | null = null;
  /** Запланированная запись файла-кэша (дебаунс; `null` — не запланирована). */
  private _metaCacheSaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Очередь записей файла-кэша: две записи подряд не должны обгонять друг друга. */
  private _metaCacheSaveChain: Promise<void> = Promise.resolve();

  constructor(private config: StorageConfig) {
    this._metaCacheMaxBytes = config.metaCacheBytes ?? META_CACHE_DEFAULT_BYTES;
    // `undefined` → дефолтный путь в каталоге данных; `''` → только память.
    this._metaCacheFile = config.metaCacheFile === undefined
      ? join(config.dataDir, 'cache', 'session-meta.json')
      : config.metaCacheFile === ''
        ? null
        : config.metaCacheFile;
  }

  private _getLock(sessionId: string): AsyncLock {
    if (!this._sessionLocks.has(sessionId)) {
      this._sessionLocks.set(sessionId, new AsyncLock());
    }
    return this._sessionLocks.get(sessionId)!;
  }

  private _sessionPath(sessionId: string): string {
    return join(this.config.dataDir, 'sessions', `${sessionId}.json`);
  }

  private _sessionsDir(): string {
    return join(this.config.dataDir, 'sessions');
  }

  /**
   * `stat` **произвольного** файла в наносекундной точности: ключ инвалидации
   * кэша меты. Нет файла/ошибка — `null`.
   *
   * Отдельный помощник нужен `_writeSession`: там `stat` берётся с
   * **временного** файла до `rename` (см. комментарий на месте).
   */
  private async _statPath(path: string): Promise<SessionFileStat | null> {
    try {
      const info = await stat(path, { bigint: true });
      return { mtimeNs: info.mtimeNs, size: info.size, ino: info.ino };
    } catch {
      return null;
    }
  }

  /**
   * `stat` файла сессии в наносекундной точности (ключ инвалидации кэша меты).
   * Нет файла/ошибка — `null`.
   */
  private async _statSession(sessionId: string): Promise<SessionFileStat | null> {
    return this._statPath(this._sessionPath(sessionId));
  }

  /**
   * Мета сессии без истории. `pendingMessages`/`steerInbox`/`references`/
   * `stickyNotes` **сохраняются** — они нужны `loadMeta`/`listLight`/`loadExtras`.
   */
  private _stripHistory(session: Session): Session {
    return { ...session, messages: [], checkpoints: [] };
  }

  /**
   * Сброс записи кэша с корректировкой бюджета.
   *
   * `schedule: false` — изменение пришло из загрузки файла-кэша (там писать
   * нечего: это и есть содержимое файла).
   */
  private _dropMetaCache(sessionId: string, schedule = true): void {
    const entry = this._metaCache.get(sessionId);
    if (!entry) return;
    this._metaCache.delete(sessionId);
    this._metaCacheBytes -= entry.bytes;
    if (schedule) this._scheduleMetaCacheSave();
  }

  /**
   * Положить мету в кэш с LRU-вытеснением по бюджету `_metaCacheMaxBytes`.
   * Одна запись больше бюджета целиком — не кэшируется (иначе вытеснила бы всё).
   *
   * `schedule: false` — см. `_dropMetaCache` (загрузка файла-кэша).
   */
  private _putMetaCache(
    sessionId: string,
    meta: Session,
    info: { mtimeNs: bigint; size: bigint },
    schedule = true,
  ): void {
    this._dropMetaCache(sessionId, schedule);
    const bytes = JSON.stringify(meta).length;
    if (bytes > this._metaCacheMaxBytes) return;
    this._metaCache.set(sessionId, { mtimeNs: info.mtimeNs, size: info.size, meta, bytes });
    this._metaCacheBytes += bytes;
    while (this._metaCacheBytes > this._metaCacheMaxBytes) {
      const oldest = this._metaCache.keys().next();
      if (oldest.done) break;
      this._dropMetaCache(oldest.value, schedule);
    }
    if (schedule) this._scheduleMetaCacheSave();
  }

  /**
   * Ленивая загрузка файла-кэша меты (первое обращение к кэшу), single-flight.
   *
   * Не в конструкторе: `FileStore` создаётся и там, где мета не читается вовсе
   * (миграции, `doctor`, короткие CLI-операции) — им файл-кэш не нужен.
   */
  private async _ensureMetaCacheLoaded(): Promise<void> {
    if (this._metaCacheLoaded) return;
    this._metaCacheLoadPromise ??= this._loadMetaCacheFile();
    await this._metaCacheLoadPromise;
  }

  /**
   * Чтение файла-кэша. Отсутствующий/битый/чужой `version` файл → пустой кэш:
   * файл производный, его отсутствие не ошибка (следующее чтение соберёт его
   * заново). Ничего не логируем — холодный старт штатен.
   */
  private async _loadMetaCacheFile(): Promise<void> {
    const path = this._metaCacheFile;
    try {
      if (path) this._restoreMetaCache(await readFile(path, 'utf-8'));
    } catch {
      // Нет файла / нет доступа / не читается — работаем как с пустым кэшем.
    } finally {
      this._metaCacheLoaded = true;
    }
  }

  /** Разбор содержимого файла-кэша. Мусорная запись пропускается, не роняя разбор. */
  private _restoreMetaCache(raw: string): void {
    const parsed = safeJsonParse<SerializedMetaCacheFile | null>(raw, null);
    if (typeof parsed !== 'object' || parsed === null) return;
    if (parsed.version !== META_CACHE_FILE_VERSION) return;
    const entries: unknown = parsed.entries;
    if (!Array.isArray(entries)) return;
    for (const item of entries as unknown[]) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as Partial<SerializedMetaCacheEntry>;
      if (typeof record.id !== 'string' || record.id === '') continue;
      if (typeof record.meta !== 'object' || record.meta === null) continue;
      let mtimeNs: bigint;
      let size: bigint;
      try {
        mtimeNs = BigInt(String(record.mtimeNs));
        size = BigInt(String(record.size));
      } catch {
        // Ключ свежести не разбирается — запись бесполезна (мусор в файле).
        continue;
      }
      // Записи файла **не доверяем**: то же `stat`-сравнение на первом чтении
      // (`_readCachedMeta`) отбросит устаревшую и перечитает документ.
      // `schedule: false` — файл и есть источник этих записей, писать нечего.
      this._putMetaCache(record.id, this._normalizeRestoredMeta(record.meta as Session), { mtimeNs, size }, false);
    }
  }

  /**
   * Страховка от чужого/правленого файла: мета в памяти должна быть без истории
   * и с массивами, которые ожидают проекции (`_projectMeta`, `loadLight`,
   * `loadExtras`, сортировка списка).
   */
  private _normalizeRestoredMeta(meta: Session): Session {
    const stripped = this._stripHistory(meta);
    return {
      ...stripped,
      messages: [],
      checkpoints: [],
      pendingMessages: Array.isArray(meta.pendingMessages) ? meta.pendingMessages : [],
      references: Array.isArray(meta.references) ? meta.references : [],
      stickyNotes: Array.isArray(meta.stickyNotes) ? meta.stickyNotes : [],
      status: meta.status ?? {},
      settings: meta.settings ?? {},
    } as Session;
  }

  /**
   * Планирование записи файла-кэша (дебаунс ~1 с). Повторные изменения кэша в
   * пределах окна не сбрасывают таймер: максимум одна запись в секунду, а не
   * запись на каждую мутацию сессии. Таймер `unref()`-нут — производный кэш не
   * держит процесс живым.
   */
  private _scheduleMetaCacheSave(): void {
    if (!this._metaCacheFile) return;
    if (this._metaCacheSaveTimer) return;
    const timer = setTimeout(() => {
      this._metaCacheSaveTimer = null;
      void this._saveMetaCacheFile();
    }, META_CACHE_PERSIST_DEBOUNCE_MS);
    timer.unref?.();
    this._metaCacheSaveTimer = timer;
  }

  /**
   * Запись файла-кэша (атомарно: tmp → `rename`). Ошибки записи не ломают
   * кэш — только предупреждение: файл производный, следующая попытка придёт с
   * очередной мутацией.
   *
   * Автоматическая (дебаунс) запись идёт только если кэш в этом процессе
   * **читали** (`_metaCacheLoaded`): иначе производный кэш сохранять нечего, а
   * каталог данных не засоряется (тесты, короткие CLI-операции). Явный
   * `flushMetaCache()` (`force`) пишет всегда — это осознанный запрос
   * вызывающего (graceful shutdown/CLI).
   */
  private _saveMetaCacheFile(opts: { force?: boolean } = {}): Promise<void> {
    const path = this._metaCacheFile;
    if (!path) return Promise.resolve();
    if (!opts.force && !this._metaCacheLoaded) return Promise.resolve();
    const run = this._metaCacheSaveChain.then(() => this._writeMetaCacheFile(path));
    this._metaCacheSaveChain = run.catch(() => {
      // Цепочка не должна ломаться: следующая запись попробует снова.
    });
    return run;
  }

  private async _writeMetaCacheFile(path: string): Promise<void> {
    // Каталог данных мог исчезнуть (тесты, `rm -rf`, uninstall): производный
    // кэш не воскрешает удалённый каталог — писать просто некуда.
    try {
      await access(this.config.dataDir);
    } catch {
      return;
    }
    // Снимок строится внутри очереди: соседние записи не обгоняют друг друга и
    // последняя пишет актуальное состояние кэша.
    const entries: SerializedMetaCacheEntry[] = [];
    for (const [id, entry] of this._metaCache) {
      entries.push({
        id,
        mtimeNs: entry.mtimeNs.toString(),
        size: entry.size.toString(),
        meta: entry.meta,
      });
    }
    try {
      await mkdir(dirname(path), { recursive: true });
      await atomicWrite(
        (p, d) => writeFile(p, d, 'utf-8'),
        (o, n) => rename(o, n),
        path,
        JSON.stringify({ version: META_CACHE_FILE_VERSION, entries }),
      );
    } catch (err) {
      console.warn(`[FileStore] Кэш метаданных не сохранён (${path}): ${String(err)}`);
    }
  }

  /**
   * Принудительное сохранение файла-кэша (CLI/тесты/graceful shutdown):
   * отменяет отложенную запись и пишет кэш сейчас — даже если кэш в этом
   * процессе ещё не читали (в нём могут быть записи write-through). Ошибки не
   * пробрасываются — вызов безопасен в любом месте остановки процесса.
   */
  async flushMetaCache(): Promise<void> {
    if (!this._metaCacheFile) return;
    if (this._metaCacheSaveTimer) {
      clearTimeout(this._metaCacheSaveTimer);
      this._metaCacheSaveTimer = null;
    }
    await this._saveMetaCacheFile({ force: true });
  }

  /**
   * Копия меты для выдачи наружу: вызывающие не должны портить кэш (в том числе
   * через вложенные массивы/объекты, которые `spread` не копирует).
   */
  private _projectMeta(meta: Session): Session {
    const projected: Session = {
      ...meta,
      messages: [],
      checkpoints: [],
      pendingMessages: [...(meta.pendingMessages ?? [])],
      status: { ...meta.status },
      settings: { ...meta.settings },
      references: meta.references ? [...meta.references] : [],
      stickyNotes: meta.stickyNotes ? [...meta.stickyNotes] : [],
    };
    if (meta.steerInbox) projected.steerInbox = [...meta.steerInbox];
    return projected;
  }

  /**
   * Метаданные сессии из кэша либо с диска (без истории).
   *
   * Свежесть проверяется по `mtimeNs`+`size`: файл — единственный источник
   * истины, кэш лишь экономит разбор истории. Запись, снятая с диска, кладётся
   * в кэш тоже **без истории** — иначе кэш занимал бы мегабайты на сессию.
   */
  private async _readCachedMeta(sessionId: string): Promise<Session | null> {
    // Ленивая загрузка файла-кэша (одна на процесс) — до `stat`: записи файла
    // сверяются с диском тем же ключом, что и in-memory кэш.
    await this._ensureMetaCacheLoaded();
    const info = await this._statSession(sessionId);
    if (!info) {
      this._dropMetaCache(sessionId);
      return null;
    }
    const cached = this._metaCache.get(sessionId);
    if (cached && cached.mtimeNs === info.mtimeNs && cached.size === info.size) {
      // LRU: обращение — в конец очереди вытеснения.
      this._metaCache.delete(sessionId);
      this._metaCache.set(sessionId, cached);
      return this._projectMeta(cached.meta);
    }
    const session = await this.load(sessionId);
    if (!session) {
      this._dropMetaCache(sessionId);
      return null;
    }
    const meta = this._stripHistory(session);
    this._putMetaCache(sessionId, meta, info);
    return this._projectMeta(meta);
  }

  async load(sessionId: string): Promise<Session | null> {
    const path = this._sessionPath(sessionId);
    try {
      const data = await readFile(path, 'utf-8');
      const parsed = safeJsonParse<SerializedSession>(data, null as unknown as SerializedSession);
      if (!parsed?.id) return null;
      return deserializeSession(parsed);
    } catch {
      return null;
    }
  }

  async save(session: Session): Promise<void> {
    const lock = this._getLock(session.id);

    await lock.acquire();
    try {
      await this._writeSession(session);
    } finally {
      lock.release();
    }
  }

  /**
   * Запись сессии в файл. Вызывающий **уже держит** per-session лок: `save`
   * берёт его сам, а точечные операции (`appendMessage`/`updateMessage`)
   * вызывают этот помощник внутри своей критической секции (повторный
   * `AsyncLock.acquire` не реентерабелен).
   */
  private async _writeSession(session: Session): Promise<void> {
    const path = this._sessionPath(session.id);
    await mkdir(dirname(path), { recursive: true });
    // U+0000 несовместим с PostgreSQL-драйвером; чистим на границе порта,
    // чтобы file/memory/postgres вели себя одинаково (контракт сессий).
    const sanitized = stripNullBytesDeep(session);
    const data = JSON.stringify(serializeSession(sanitized), null, 2);
    // Метка свежести снимается с **временного** файла до `rename`: `rename`
    // сохраняет inode, поэтому `mtimeNs`+`size` временного файла — это ровно
    // метка итогового. Почему не `stat` итогового файла после записи: между
    // своим `rename` и `stat` есть точка `await`, в которую может влезть
    // **другой писатель** (второй процесс/экземпляр `FileStore` — например
    // `synth`-команда при работающем инстансе). Тогда кэш получил бы метку
    // чужого файла вместе со своей метой, ключ свежести выглядел бы «валидным»
    // и инстанс отдавал бы устаревшую мету до следующего изменения файла.
    //
    // Метка приходит из колбэка записи (`atomicWrite`), поэтому читается через
    // промис: колбэк исполняется до `rename`, значение уже готово к моменту
    // `await labelReady`.
    let settleLabel: (label: SessionFileStat | null) => void = () => {};
    const labelReady = new Promise<SessionFileStat | null>((resolve) => {
      settleLabel = resolve;
    });
    await atomicWrite(
      async (tmpPath, payload) => {
        await writeFile(tmpPath, payload, 'utf-8');
        // `stat` временного файла упал → запись на диск всё равно состоялась:
        // метки нет, значит кэш снимается ниже (ошибку не пробрасываем).
        settleLabel(await this._statPath(tmpPath));
      },
      (oldPath, newPath) => rename(oldPath, newPath),
      path,
      data,
    );
    // Страховка (один syscall): после `rename` файл уже мог быть перезаписан
    // чужим писателем.
    //
    // Признаки «на диске не наши данные»: размер не совпал с нашими байтами,
    // `mtimeNs` не совпал с меткой временного файла или сменился inode (чужая
    // запись — это свой tmp-файл и свой `rename`, значит и свой inode; своя
    // запись ни одного из трёх расхождений не даёт). Inode нужен потому, что
    // `mtimeNs` на многих ФС имеет гранулярность ~1 мс: чужая перезапись того
    // же размера в том же тике иначе прошла бы проверку. `ino === 0n` — ФС
    // номер не отдаёт, тогда сравниваем только размер и время.
    const current = await this._statSession(session.id);
    const ownBytes = BigInt(Buffer.byteLength(data, 'utf-8'));
    const written = await labelReady;
    const sameInode =
      written !== null && current !== null && (written.ino === 0n || current.ino === written.ino);
    if (
      !written ||
      !current ||
      !sameInode ||
      current.size !== ownBytes ||
      current.mtimeNs !== written.mtimeNs
    ) {
      // Файла нет / на диске не наши данные / метки нет — запись кэша снимаем:
      // следующее чтение сверит `stat` и разберёт документ с диска заново.
      this._dropMetaCache(session.id);
      return;
    }
    // Write-through кэша меты в **единственном шве записи**: свежие данные
    // берутся из того же объекта, а `mtimeNs`/`size` — из проверенной метки,
    // чтобы запись оставалась валидной по общему ключу свежести. Глубокая
    // копия нужна: вызывающий может продолжить менять свой объект (кэш не
    // должен это видеть).
    try {
      this._putMetaCache(session.id, structuredClone(this._stripHistory(sanitized)), written);
    } catch {
      // Не-клонируемое содержимое (не JSON-данные): кэш не обновляем, но
      // старую запись снимаем — следующее чтение сверит файл и разберёт его
      // заново. Запись на диск уже состоялась — отказ кэша её не ломает.
      this._dropMetaCache(session.id);
    }
  }

  /**
   * Точечная дозапись сообщения (порт `SessionRepository.appendMessage`):
   * один JSON-файл перезаписывается под тем же per-session локом, что `save`,
   * но без полной замены истории (append в конец массива).
   *
   * ADR-118: `ord` (монотонный счётчик сессии) выдаётся здесь — в момент
   * материализации записи в историю; ранее выданные значения не
   * перенумеровываются.
   */
  async appendMessage(sessionId: string, message: Message): Promise<Message | null> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) return null;
      const stored = prepareMessageForAppend(session, message);
      session.messages.push(stored);
      session.updatedAt = nowISO();
      await this._writeSession(session);
      return stored;
    } finally {
      lock.release();
    }
  }

  /**
   * Точечное обновление сообщения (порт `SessionRepository.updateMessage`):
   * цель — по `seq`, fallback по `id`; `id`/`seq`/`createdAt`/`ord` исходной
   * записи сохраняются, остальные изменяемые поля заменяются.
   *
   * ADR-118: `ord` иммутабелен после выдачи — обновление его не перебивает.
   */
  async updateMessage(sessionId: string, message: Message): Promise<Message | null> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) return null;
      const index = findMessageIndex(session.messages, message);
      if (index < 0) return null;
      const target = session.messages[index]!;
      // ADR-118 §5: поздняя запись черновика не «воскрешает» закрытый шаг.
      if (isStaleDraftWrite(target, message)) return target;
      const updated = prepareMessageForUpdate(target, message);
      session.messages[index] = updated;
      session.updatedAt = nowISO();
      await this._writeSession(session);
      return updated;
    } finally {
      lock.release();
    }
  }

  /**
   * Атомарная правка метаданных (порт `SessionRepository.mutateMeta`):
   * сессия читается **внутри** критической секции, поэтому параллельный
   * `appendMessage` (он держит тот же per-session лок) не теряется.
   *
   * `_writeSession` вызывается напрямую: публичный `save` берёт лок повторно,
   * а `AsyncLock` не реентерабелен (был бы дедлок).
   */
  async mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) return { found: false };
      // `shouldWrite` — мутатор работает с клоном, чтобы при отказе от записи
      // вернуть нетронутый снимок **до** мутатора (без записи и без алиасинга).
      const snapshot = toSessionMeta(session);
      const baseline = opts?.shouldWrite ? structuredClone(snapshot) : undefined;
      const meta = opts?.shouldWrite ? structuredClone(snapshot) : snapshot;
      const value = mutator(meta);
      if (opts?.shouldWrite && !opts.shouldWrite(value)) {
        return { found: true, value, session: baseline! };
      }
      // Идентичность сессии неизменяема (лок/файл адресуются по `id`).
      meta.id = sessionId;
      const merged = mergeSessionMeta(session, meta);
      if (opts?.touchUpdatedAt !== false) merged.updatedAt = nowISO();
      // Запись и возврат — через одну санитизированную копию: NUL-байты
      // (несовместимы с PostgreSQL) удалены так же, как в `_writeSession`, и
      // результат не алиасится с внутренним состоянием (паритет с PG: там
      // возвращается прочитанное из БД значение).
      const persisted = structuredClone(stripNullBytesDeep(merged));
      await this._writeSession(persisted);
      return { found: true, value, session: toSessionMeta(structuredClone(persisted)) };
    } finally {
      lock.release();
    }
  }

  /**
   * Атомарная правка истории (порт `SessionRepository.mutateHistory`):
   * свежий документ читается под локом, `seq` нормализуется позиционно,
   * `ord` не перенумеровывается. `shouldWrite === false` — записи нет;
   * `touchUpdatedAt === false` — запись есть, время сессии не двигается.
   */
  async mutateHistory<T>(
    sessionId: string,
    mutator: (session: Session) => T,
    opts?: MutateHistoryOptions<T>,
  ): Promise<MutateHistoryResult<T>> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) return { ok: false, reason: 'not_found' };
      if (opts?.expectMaxOrd !== undefined && maxOrdOf(session.messages) > opts.expectMaxOrd) {
        return { ok: false, reason: 'stale' };
      }
      const value = mutator(session);
      if (opts?.shouldWrite && !opts.shouldWrite(value)) return { ok: true, value };
      session.id = sessionId;
      // Новым записям (добавлены мутатором/импортом) порт выдаёт `ord` сам:
      // без него сортировка по `ord` поставила бы их в начало истории.
      assignMissingOrd(session.messages);
      normalizeMessageSeq(session.messages);
      if (opts?.touchUpdatedAt !== false) session.updatedAt = nowISO();
      await this._writeSession(session);
      return { ok: true, value };
    } finally {
      lock.release();
    }
  }

  /**
   * Атомарная правка одного сообщения по `id` (порт
   * `SessionRepository.mutateMessage`): `id`/`seq`/`createdAt`/`ord` исходной
   * записи иммутабельны, поздняя запись черновика поверх терминального
   * сообщения не применяется (`isStaleDraftWrite`).
   *
   * `opts.touchUpdatedAt === false` — запись сообщения есть, `updatedAt`
   * сессии не двигается (служебные метки: `turnId`, `last_error`).
   */
  async mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) return { found: false };
      const index = session.messages.findIndex((candidate) => candidate.id === messageId);
      if (index < 0) return { found: false };

      const target = session.messages[index]!;
      // Неизменяемые поля/статус — до мутатора: он не должен их перебить.
      const before: Message = { ...target };
      const value = mutator(target);
      if (isStaleDraftWrite(before, target)) {
        return { found: true, value, message: before };
      }
      const updated = prepareMessageForUpdate(before, target);
      session.messages[index] = updated;
      if (opts?.touchUpdatedAt !== false) session.updatedAt = nowISO();
      await this._writeSession(session);
      return { found: true, value, message: updated };
    } finally {
      lock.release();
    }
  }

  /**
   * Метаданные без истории (порт `SessionRepository.loadLight`). Файловая
   * реализация всё равно разбирает JSON, но сообщения не десериализуются.
   *
   * Читается через кэш меты (`_readCachedMeta`) — при неизменённом файле история
   * не разбирается вообще.
   */
  async loadLight(sessionId: string): Promise<Session | null> {
    const meta = await this._readCachedMeta(sessionId);
    return meta
      ? { ...meta, messages: [], pendingMessages: [], steerInbox: [], checkpoints: [] }
      : null;
  }

  /**
   * Метаданные **с очередью** и без истории (порт `SessionRepository.loadMeta`,
   * ADR-148 этап 2): `messages`/`checkpoints`/`references`/`stickyNotes` пусты,
   * очередь (`pendingMessages`/`steerInbox`) — как в хранилище.
   *
   * Отличие от `loadLight` — только очередь: она нужна сводке сессии и «Стопу»
   * (`pending_messages`/`pending_count` в DTO). История не разбирается: мета
   * берётся из кэша (`_readCachedMeta`).
   */
  async loadMeta(sessionId: string): Promise<Session | null> {
    const meta = await this._readCachedMeta(sessionId);
    return meta
      ? { ...meta, messages: [], checkpoints: [], references: [], stickyNotes: [] }
      : null;
  }

  /**
   * Child-наборы без истории (порт `SessionRepository.loadExtras`, ADR-148 этап 5):
   * `references`/`stickyNotes` — только они и нужны вызывающему.
   *
   * Файловая реализация читает только мету (`_readCachedMeta`, история не
   * разбирается — ADR-148 этап 5). `null` — сессии нет (пустые наборы —
   * валидный ответ).
   */
  async loadExtras(sessionId: string): Promise<SessionExtras | null> {
    const meta = await this._readCachedMeta(sessionId);
    return meta
      ? { references: meta.references ?? [], stickyNotes: meta.stickyNotes ?? [] }
      : null;
  }

  /**
   * Страница истории (порт `SessionRepository.getMessagesPage`, ADR-148 этап 2).
   * Файловая реализация читает документ целиком и режет историю в памяти
   * (`selectMessagePage`): поведение и DTO те же, что у SQL-страницы, но
   * стоимость — O(длины истории) (принятая деградация локального режима).
   */
  async getMessagesPage(
    sessionId: string,
    opts: MessagesPageOptions,
  ): Promise<MessagesPage | null> {
    const session = await this.load(sessionId);
    if (!session) return null;
    return selectMessagePage(session.messages, opts.limit, opts.before);
  }

  /**
   * Поиск по истории сессии (порт `SessionRepository.searchMessages`):
   * файловая реализация читает документ целиком и ищет в памяти
   * (`searchMessagesInList`) — поведение то же, что у SQL-реализации.
   */
  async searchMessages(
    sessionId: string,
    opts: MessageSearchOptions,
  ): Promise<MessageSearchPage | null> {
    const session = await this.load(sessionId);
    if (!session) return null;
    return searchMessagesInList(session.messages, normalizeSearchQuery(opts.query), opts);
  }

  /**
   * Сообщение по `id` (порт `SessionRepository.getMessageById`, ADR-148 этап 4).
   *
   * Файловая реализация документная (ADR-148 «Границы»): история уже прочитана
   * ради `load`, выигрыша нет — метод существует ради единого контракта порта
   * (`selectMessagePage` устроен так же).
   */
  async getMessageById(sessionId: string, messageId: string): Promise<Message | null> {
    const session = await this.load(sessionId);
    if (!session) return null;
    return findMessageById(session.messages, messageId);
  }

  /**
   * Число сообщений истории (порт `SessionRepository.countMessages`, ADR-148
   * этап 4): `null` — сессии нет, пустая история — `0`
   * Считается по загруженной истории: файловый backend не умеет агрегат без
   * документа.
   */
  async countMessages(sessionId: string): Promise<number | null> {
    const session = await this.load(sessionId);
    return session ? session.messages.length : null;
  }

  /**
   * Суммарный размер медиа-вложений (порт `SessionRepository.sumMediaBytes`,
   * ADR-148 этап 4). Файловая реализация документная — выигрыша нет, метод
   * ради контракта порта (правила учёта — `message-facts.ts`).
   */
  async sumMediaBytes(sessionId: string): Promise<number | null> {
    const session = await this.load(sessionId);
    return session ? sumMediaBytesOfMessages(session.messages) : null;
  }

  /**
   * Хвост истории (порт `SessionRepository.getMessagesTail`, ADR-148 этап 4):
   * последние `n` сообщений в порядке возрастания `seq`. Поведение при `n` вне
   * диапазона — общий контракт порта (`resolveMessagesTailLimit`).
   */
  async getMessagesTail(sessionId: string, n: number): Promise<Message[] | null> {
    const session = await this.load(sessionId);
    return session ? selectMessagesTail(session.messages, n) : null;
  }

  async delete(sessionId: string): Promise<void> {
    const path = this._sessionPath(sessionId);
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      await unlink(path).catch((err) => {
        console.warn(`[FileStore] Не удалось удалить файл сессии ${sessionId}: ${String(err)}`);
      });
    } finally {
      lock.release();
      this._sessionLocks.delete(sessionId);
      // Кэш меты живёт по файлу: файла нет — записи тоже быть не должно.
      this._dropMetaCache(sessionId);
    }
  }

  /**
   * Общая проверка фильтра списка для `list`/`listLight` — семантика одна,
   * чтобы реализации не расходились. `search` смотрит title и содержимое
   * сообщений: он работает только на полном документе (`list`), `listLight`
   * такой запрос делегирует ему.
   */
  private _matchesFilter(session: Session, filter?: SessionFilter): boolean {
    if (filter?.projectId && session.projectId !== filter.projectId) return false;
    if (filter?.parentId !== undefined) {
      if (filter.parentId === null && session.parentId) return false;
      if (filter.parentId !== null && session.parentId !== filter.parentId) return false;
    }
    if (filter?.search) {
      const search = filter.search.toLowerCase();
      const matchTitle = session.title?.toLowerCase().includes(search);
      const matchMsg = session.messages.some(
        (m) => m.content.toLowerCase().includes(search),
      );
      if (!matchTitle && !matchMsg) return false;
    }
    return true;
  }

  async list(filter?: SessionFilter): Promise<Session[]> {
    const dir = this._sessionsDir();
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }

    const jsonFiles = files.filter((f) => f.endsWith('.json'));
    const sessions: Session[] = [];

    const loaded = await Promise.all(jsonFiles.map((file) => this.load(file.replace('.json', ''))));

    for (const session of loaded) {
      if (!session) continue;
      if (!this._matchesFilter(session, filter)) continue;
      sessions.push(session);
    }
    return sessions.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  /**
   * Лёгкий список (порт `SessionRepository.listLight`): тот же набор id и порядок,
   * что у `list`, но **без истории** (`messages`/`checkpoints` очищены) и **с
   * очередью** (`pendingMessages`/`steerInbox` сохранены — она мала, нужна
   * recovery/автозапуску и лежит в самой записи сессии).
   *
   * Метаданные читаются через `_readCachedMeta` (кэш + `stat`-сверка), поэтому
   * при неизменённых файлах история **не разбирается** (на стенде 173 сессии /
   * 412 МБ — 4.4 с → десятки мс). Чтение остаётся **последовательным**: сессия —
   * один JSON-файл, и `Promise.all` (как в `list`) держал бы разобранные истории
   * **всех** сессий сразу — пик heap и OOM на больших инстансах.
   *
   * Фильтр `search` ищет по `content` сообщений — в мете истории нет, поэтому
   * такой запрос делегируется сканирующему `list` (полный документ): поиск не
   * ломается, платит за него только он.
   */
  async listLight(filter?: SessionFilter): Promise<Session[]> {
    if (filter?.search) {
      const found = await this.list({ ...filter });
      return found.map((session) => ({ ...session, messages: [], checkpoints: [] }));
    }
    const dir = this._sessionsDir();
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }

    // Ленивая загрузка файла-кэша: мета приходит из него (проверка свежести —
    // `stat` внутри `_readCachedMeta`), иначе первый список после рестарта
    // снова разбирал бы историю всех сессий.
    await this._ensureMetaCacheLoaded();

    // Записи кэша, чьих файлов больше нет, снимаем: сессию мог удалить **другой**
    // процесс/экземпляр, а на чтении снимается только запрошенный id — иначе
    // такая запись занимает бюджет до вытеснения и попадает в файл-кэш.
    // Список файлов уже получен `readdir` выше, поэтому цена — O(размер кэша)
    // по Map, без I/O (в списки удалённая сессия и так не попадает).
    const presentIds = new Set<string>();
    for (const file of files) {
      if (file.endsWith('.json')) presentIds.add(file.slice(0, -'.json'.length));
    }
    for (const id of [...this._metaCache.keys()]) {
      if (!presentIds.has(id)) this._dropMetaCache(id);
    }

    const sessions: Session[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const session = await this._readCachedMeta(file.replace('.json', ''));
      if (!session) continue;
      if (!this._matchesFilter(session, filter)) continue;
      sessions.push(session);
    }
    return sessions.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  async exists(sessionId: string): Promise<boolean> {
    try {
      await access(this._sessionPath(sessionId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Поиск сессий по содержимому (заголовок + сообщения) — доменный метод порта
   * `SessionRepository` (для SQL-бэкенда ADR-097: полнотекстовый поиск). Файловая
   * реализация делегирует сканирующему `list`.
   */
  async search(query: string, filter?: SessionFilter): Promise<Session[]> {
    return this.list({ ...filter, search: query });
  }

  async listForUser(userId: string, ownerIds: string[] = []): Promise<Session[]> {
    const all = await this.list();
    if (ownerIds.length === 0) return all.filter((s) => s.userId === userId || s.ownerId === userId);
    // ADR-089 (standalone): `ownerIds` — дополнительные id, трактуемые как владелец
    // (legacy-UUID профиля `local`, нормализованный при чтении). Без записи данных.
    const ids = new Set<string>([userId, ...ownerIds]);
    const match = (id: string | undefined): boolean => id !== undefined && ids.has(id);
    return all.filter((s) => match(s.userId) || match(s.ownerId));
  }

  /**
   * ADR-089: сессии владельца ИЛИ любого из его проектов (командная видимость).
   * `projectIds` — проекты, участником которых является пользователь; пустой
   * список эквивалентен `listForUser` (только свои сессии). `ownerIds` —
   * дополнительные id владельца (legacy-нормализация, см. `listForUser`).
   */
  async listForUserScope(userId: string, projectIds: string[], ownerIds: string[] = []): Promise<Session[]> {
    if (projectIds.length === 0) return this.listForUser(userId, ownerIds);
    const all = await this.list();
    const ids = new Set<string>([userId, ...ownerIds]);
    const match = (id: string | undefined): boolean => id !== undefined && ids.has(id);
    return all.filter(
      (s) =>
        match(s.userId)
        || match(s.ownerId)
        || (s.projectId !== undefined && projectIds.includes(s.projectId)),
    );
  }

  async addReference(sessionId: string, ref: SessionReference): Promise<void> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) throw new Error(`Session ${sessionId} not found`);
      if (!session.references) session.references = [];
      session.references.push(ref);
      await this.save(session);
    } finally {
      lock.release();
    }
  }

  async removeReference(sessionId: string, refSessionId: string): Promise<void> {
    const lock = this._getLock(sessionId);
    await lock.acquire();
    try {
      const session = await this.load(sessionId);
      if (!session) throw new Error(`Session ${sessionId} not found`);
      if (session.references) {
        session.references = session.references.filter((r) => r.sessionId !== refSessionId);
      }
      await this.save(session);
    } finally {
      lock.release();
    }
  }

  async getReferences(sessionId: string): Promise<SessionReference[]> {
    const session = await this.load(sessionId);
    if (!session) return [];
    return session.references || [];
  }
}
