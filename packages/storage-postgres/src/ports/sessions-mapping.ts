/**
 * Отображение строк PostgreSQL ↔ доменных объектов порта `SessionRepository`
 * (ADR-097, волна 3b).
 *
 * Эталон семантики — файловая реализация (`core/src/storage/file-store.ts`):
 * `serializeSession`/`serializeMessage` и `deserializeSession`/`deserializeMessage`
 * воспроизводятся здесь **дословно** (имена полей в snake_case — как в JSON
 * файлового backend и как в колонках `001_init`). Это осознанная копия: домен и
 * UI полагаются на конкретные детали чтения —
 *   - `normalizeIconKey`/`normalizeColorKey` (невалидные ключи → `undefined`);
 *   - `sessionOrigin || 'user'`;
 *   - числовые дефолты `0` (токены/стоимость), булевы `false`;
 *   - legacy-сообщение без `parts` восстанавливается из `content`/`reasoning`/
 *     `tool_calls`/`tool_call_id`;
 *   - `content` собирается из `parts` (`buildContentFromParts`).
 *
 * Типы домена и утилиты (`normalizeIconKey`/`normalizeColorKey`, `makeTextPart`,
 * `buildContentFromParts`, `generateId`) берутся напрямую из
 * `@itphx/synth-shared` — обычной зависимости драйвера (ADR-097).
 */

import {
  type Checkpoint,
  type Message,
  type Part,
  type Session,
  type SessionMeta,
  type SessionReference,
  type SessionRetryState,
  type SessionWorktree,
  type StickyNote,
  buildContentFromParts,
  generateId,
  makeTextPart,
  normalizeColorKey,
  normalizeIconKey,
} from '@itphx/synth-shared';

// ── Строки БД (колонки `001_init`) ──────────────────────────────────────────

/** Строка `sessions` (jsonb — уже разобранные значения; `bigint` — строка). */
export interface SessionRow {
  id: string;
  title: string | null;
  icon: string | null;
  color: string | null;
  session_origin: string;
  parent_id: string | null;
  /**
   * ADR-155 п. 5: `tool_call_id` вызова `task`, которым создана дочерняя сессия
   * (`Session.parentCallId`, миграция `052`). В записях, созданных до миграции
   * (и у сессий без связки), `NULL` → поля нет.
   */
  parent_call_id?: string | null;
  branch_point: string | null;
  plan_approved: boolean | null;
  mode: string | null;
  /** ADR-106 Ф4 (шаг C): режим по принципалу (переопределения режима сессии). */
  mode_by_principal: unknown;
  user_id: string | null;
  owner_id: string | null;
  project_id: string | null;
  /**
   * Маркер источника при переносе между инстансами (`Session.sourceSessionId`),
   * ключ дедупликации повторного импорта (миграция `033`). В записях, созданных
   * до миграции, поля нет — чтение даёт `undefined`.
   */
  source_session_id?: string | null;
  /**
   * ADR-114: привязка сессии к worktree (jsonb). В записях, созданных до
   * миграции `023`, поля нет — чтение даёт `undefined`.
   */
  worktree?: unknown;
  todos: unknown;
  prompt_states: unknown;
  obfuscation_map: unknown;
  /**
   * PROP-145 (шаг 4a): ссылки обфускации сессии — «плейсхолдер → запись vault»
   * (jsonb, миграция `043`). В записях, созданных до миграции, `NULL` → поля нет
   * (работает legacy-карта `obfuscation_map`).
   */
  obfuscation_refs?: unknown;
  status: unknown;
  settings: unknown;
  mcp_servers: unknown;
  pending_messages: unknown;
  /** ADR-104: очередь инъекций (steering) — отдельно от `pending_messages`. */
  steer_inbox: unknown;
  current_stream: unknown;
  /**
   * Персистентное состояние ретрая сессии (jsonb, миграция `030`). В записях,
   * созданных до миграции, поля нет — чтение даёт `undefined`.
   */
  retry?: unknown;
  summarization_pending: boolean;
  can_summarize: boolean;
  created_at: string | Date;
  updated_at: string | Date;
  expires_at: string | Date | null;
  archived_at: string | Date | null;
  /** PROP-154 (Ф4): сессию погасил каскад архивации проекта (false — ручной архив/активна). */
  archived_by_project: boolean | null;
  /** PROP-154 (Ф3): момент отметки «сессия завершена» (NULL — отметки нет). */
  completed_at: string | Date | null;
  /** PROP-154 (Ф3): id пользователя, поставившего отметку (NULL — отметки нет). */
  completed_by: string | null;
  input_tokens: string | number;
  output_tokens: string | number;
  total_tokens: string | number;
  cache_read_tokens: string | number;
  cache_write_tokens: string | number;
  reasoning_tokens: string | number;
  input_cost: number | string;
  output_cost: number | string;
  cache_read_cost: number | string;
  cache_write_cost: number | string;
  cache_hit_rate: number | string | null;
  /**
   * ADR-148 (этап 5): кэш оценки занятости контекста (миграция `039`).
   * В записях, созданных до миграции (или без хода), — `NULL` = кэша нет.
   */
  context_tokens?: string | number | null;
  /** ADR-148 (этап 5): окно модели для кэша; `NULL`/`0` — неизвестно. */
  context_window?: string | number | null;
}

/** Строка `messages` (или элемент jsonb-массива `pending_messages`/`checkpoints.messages`). */
export interface MessageRow {
  /**
   * Суррогатный PK `messages` (bigserial). Нужен точечным операциям
   * (`updateMessage`/`mutateMessage`): доменный `id` не уникален (legacy-дубли).
   */
  message_uid?: string | number;
  id: string;
  session_id?: string;
  seq: number;
  /**
   * ADR-118 §2: **монотонный** счётчик порядка записи в историю сессии.
   * В записях до миграции `029` колонки нет — чтение даёт `undefined`.
   */
  ord?: number | null;
  /** ADR-118 §1: идентификатор хода (`Turn`). */
  turn_id?: string | null;
  /** ADR-118 §1: индекс шага внутри хода (0-based). */
  step_index?: number | null;
  /** ADR-118 §5: статус сообщения-хода (`streaming`/`completed`/`cancelled`/`error`). */
  status?: string | null;
  role: string;
  origin: string;
  source_msg_id?: string | null;
  content: string;
  parts: unknown;
  tool_calls?: unknown;
  tool_call_id?: string | null;
  usage?: unknown;
  metadata?: unknown;
  prompt_meta?: unknown;
  debug_data?: unknown;
  summary_of?: unknown;
  model?: string | null;
  provider?: string | null;
  provider_type?: string | null;
  reasoning?: string | null;
  /** Anthropic: подпись thinking-блока (миграция `028`). */
  reasoning_signature?: string | null;
  /** Anthropic: opaque-данные `redacted_thinking` (jsonb, миграция `028`). */
  reasoning_redacted?: unknown;
  source?: string | null;
  author?: string | null;
  agent_role?: string | null;
  /** ADR-126 §2: `@`-упоминания сообщения (jsonb, миграция `036`). */
  mentions?: unknown;
  qa_pass?: boolean | null;
  qa_reason?: string | null;
  disabled?: boolean | null;
  pinned?: boolean | null;
  hidden?: boolean | null;
  ephemeral?: boolean | null;
  created_at: string | Date;
}

/** Строка `session_references` (суррогатный `id` + `ordinal` — порядок добавления). */
export interface SessionReferenceRow {
  id: string;
  session_id: string;
  ref_session_id: string;
  label: string;
  message_range: unknown;
  auto_summary: string | null;
  ordinal: number;
  created_at: string | Date;
}

/** Строка `checkpoints`. */
export interface CheckpointRow {
  id: string;
  session_id: string;
  messages: unknown;
  created_at: string | Date;
}

/** Строка `sticky_notes`. */
export interface StickyNoteRow {
  id: string;
  session_id: string;
  content: string;
  disabled: boolean;
  created_at: string | Date;
  updated_at: string | Date;
}

/** Child-данные одной сессии (загружаются батчем, отдельными запросами). */
export interface SessionChildren {
  messages: MessageRow[];
  references: SessionReferenceRow[];
  checkpoints: CheckpointRow[];
  stickyNotes: StickyNoteRow[];
}

/** Пустой набор child-данных (сессия без сообщений/ссылок/чекпоинтов). */
export function emptySessionChildren(): SessionChildren {
  return { messages: [], references: [], checkpoints: [], stickyNotes: [] };
}

// ── Сериализованные формы (как в JSON файловой реализации) ──────────────────

/** Часть сообщения в форме хранения (`{id, type, data}` + аддитивные `metadata`). */
export interface SerializedPart {
  id: string;
  type: string;
  data: unknown;
  /** Anthropic thinking: подпись/redacted части (аддитивное поле). */
  metadata?: Part['metadata'];
}

/** Usage сообщения в форме хранения (snake_case — как в файловом backend). */
export interface SerializedUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
}

/** Сообщение в форме файловой реализации (совпадает с колонками `messages`). */
export interface SerializedMessage {
  id: string;
  role: string;
  seq: number;
  /**
   * ADR-118 §2: монотонный порядок записи (`ord`) — **не** перенумеровывается.
   */
  ord?: number;
  /** ADR-118 §1: ход (`turn_id`). */
  turn_id?: string;
  /** ADR-118 §1: шаг внутри хода (`step_index`, 0-based). */
  step_index?: number;
  /** ADR-118 §5: статус сообщения. */
  status?: string;
  origin: string;
  source_msg_id?: string;
  parts: SerializedPart[];
  content: string;
  tool_calls?: Record<string, unknown>[];
  tool_call_id?: string;
  created_at: string;
  disabled: boolean;
  pinned: boolean;
  hidden: boolean;
  ephemeral?: boolean;
  debug_data?: Record<string, unknown>;
  model?: string;
  provider?: string;
  provider_type?: string;
  usage?: SerializedUsage;
  reasoning?: string;
  /** Anthropic: подпись thinking-блока (миграция `028`). */
  reasoning_signature?: string;
  /** Anthropic: opaque-данные `redacted_thinking` (jsonb, миграция `028`). */
  reasoning_redacted?: string[];
  source?: string;
  author?: string;
  agent_role?: string;
  /** ADR-126 §2: `@`-упоминания (jsonb, миграция `036`). */
  mentions?: unknown;
  metadata?: Record<string, unknown>;
  prompt_meta?: unknown;
  summary_of?: number[];
  qa_pass?: boolean;
  qa_reason?: string;
}

// ── Вспомогательные преобразования значений ─────────────────────────────────

/** `timestamptz` (Date) либо уже готовую строку → ISO-строку. */
export function toIso(value: unknown): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  if (typeof value === 'string') return value;
  return '';
}

/** Необязательное время: `null`/пусто → `undefined`. */
export function toIsoOrUndefined(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const iso = toIso(value);
  return iso === '' ? undefined : iso;
}

/** `bigint`/`double precision` (число или строка) → число; `null`/NaN → `fallback`. */
export function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/** Необязательное число (nullable-колонка). */
export function toNumberOrUndefined(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : undefined;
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

// ── Сообщения ───────────────────────────────────────────────────────────────

/**
 * ADR-118 §5: допустимые статусы сообщения-хода. Значение приходит из
 * колонки `status` (text) — неизвестное значение читается как «нет статуса»
 * (fail-soft: мусор в БД не должен ломать чтение сообщения).
 */
const MESSAGE_STATUSES: readonly string[] = ['streaming', 'completed', 'cancelled', 'error'];

/** Статус сообщения из колонки `status` (неизвестное значение → `undefined`). */
export function toMessageStatus(value: unknown): Message['status'] {
  return typeof value === 'string' && MESSAGE_STATUSES.includes(value)
    ? (value as Message['status'])
    : undefined;
}

/** Сообщение → форма хранения (дословно `serializeMessage` файловой реализации). */
export function serializeMessage(msg: Message): SerializedMessage {
  return {
    id: msg.id,
    role: msg.role,
    seq: msg.seq,
    // ADR-118: порядок записи (`ord`) — монотонный, не перенумеровывается;
    // ход (`turn_id`), шаг (`step_index`) и статус — аддитивные поля.
    ord: msg.ord,
    turn_id: msg.turnId,
    step_index: msg.stepIndex,
    status: msg.status,
    origin: msg.origin,
    source_msg_id: msg.sourceMsgId,
    parts: (msg.parts ?? []).map(serializePart),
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
    usage: msg.usage
      ? {
          input_tokens: msg.usage.inputTokens,
          output_tokens: msg.usage.outputTokens,
          total_tokens: msg.usage.totalTokens,
          cache_read_tokens: msg.usage.cacheReadTokens,
          cache_write_tokens: msg.usage.cacheWriteTokens,
          reasoning_tokens: msg.usage.reasoningTokens,
        }
      : undefined,
    reasoning: msg.reasoning,
    // Anthropic: подпись thinking-блока и opaque `redacted_thinking` —
    // колонки `reasoning_signature`/`reasoning_redacted` (миграция `028`).
    reasoning_signature: msg.reasoningSignature,
    reasoning_redacted: msg.reasoningRedacted,
    source: msg.source,
    author: msg.author,
    agent_role: msg.agentRole,
    // ADR-126 §2: `@`-упоминания (jsonb, миграция `036`).
    mentions: msg.mentions,
    metadata: msg.metadata,
    prompt_meta: msg.promptMeta,
    summary_of: msg.summaryOf,
    qa_pass: msg.qa_pass,
    qa_reason: msg.qa_reason,
  };
}

/**
 * Сообщение → строка `messages`: к сериализованной форме добавляются обязательные
 * колонки (`session_id`, дефолты NOT NULL-полей, `id`). Значения `undefined` для
 * nullable-колонок остаются как есть — их приводит к `NULL` слой параметров.
 *
 * `seq` — **позиционный**: драйвер передаёт номер сообщения в массиве (`1..n`),
 * поэтому порядок сообщений в БД однозначен даже для legacy-сессий, где у всех
 * сообщений исторически `seq = 0` (снятие коллизии `UNIQUE (session_id, seq)`).
 * Без явного `seq` используется значение домена (или `0`).
 */
export function messageRow(
  msg: Message,
  sessionId: string,
  seq?: number,
): Record<string, unknown> {
  const serialized = serializeMessage(msg) as unknown as Record<string, unknown>;
  return {
    ...serialized,
    id: serialized.id ?? generateId(),
    session_id: sessionId,
    seq: seq ?? serialized.seq ?? 0,
    role: serialized.role ?? 'user',
    origin: serialized.origin ?? 'local',
    content: serialized.content ?? '',
    created_at: serialized.created_at ?? new Date().toISOString(),
    disabled: serialized.disabled ?? false,
    pinned: serialized.pinned ?? false,
    hidden: serialized.hidden ?? false,
    ephemeral: serialized.ephemeral ?? false,
  };
}

/**
 * Строка `messages` (или jsonb-элемент) → доменное сообщение: дословный
 * `deserializeMessage` файловой реализации, включая legacy-ветку без `parts`.
 */
export function deserializeMessage(row: MessageRow): Message {
  const hasParts = Array.isArray(row.parts) && row.parts.length > 0;
  let parts: Part[];

  if (hasParts) {
    parts = (row.parts as SerializedPart[]).map(deserializePart);
  } else {
    parts = [];
    if (row.content) parts.push(makeTextPart(row.content));
    if (row.reasoning) {
      parts.push({ id: generateId(), type: 'reasoning' as const, data: row.reasoning });
    }
    const toolCalls = row.tool_calls as Record<string, unknown>[] | undefined;
    if (toolCalls && toolCalls.length > 0) {
      for (const tc of toolCalls) {
        const func = tc.function as { name: string; arguments: unknown } | undefined;
        parts.push({
          id: generateId(),
          type: 'tool_use' as const,
          data: { name: func?.name ?? 'unknown', args: func?.arguments ?? {} },
        });
      }
    }
    if (row.role === 'tool' && row.tool_call_id) {
      parts.push({
        id: generateId(),
        type: 'tool_result' as const,
        data: { content: row.content, isError: false },
      });
    }
  }

  // Reasoning-части — служебные данные протокола (подпись thinking-блока), а не
  // текст сообщения: в `content` они не попадают (legacy-ветка без `parts`
  // сохраняет прежнее восстановление content из reasoning).
  const content = hasParts
    ? buildContentFromParts(parts.filter((part) => part.type !== 'reasoning'))
    : buildContentFromParts(parts);
  const usage = row.usage as SerializedUsage | undefined;

  return {
    id: row.id || generateId(),
    role: row.role as Message['role'],
    seq: row.seq ?? 0,
    // ADR-118: порядок записи/ход/шаг/статус — аддитивные поля (legacy-строки
    // без колонок читаются как `undefined`).
    ord: toNumberOrUndefined(row.ord),
    turnId: row.turn_id ?? undefined,
    stepIndex: toNumberOrUndefined(row.step_index),
    status: toMessageStatus(row.status),
    origin: (row.origin || 'local') as Message['origin'],
    sourceMsgId: row.source_msg_id ?? undefined,
    parts,
    content,
    toolCalls: (row.tool_calls ?? undefined) as Message['toolCalls'],
    toolCallId: row.tool_call_id ?? undefined,
    createdAt: toIso(row.created_at),
    disabled: row.disabled ?? false,
    pinned: row.pinned ?? false,
    hidden: row.hidden ?? false,
    ephemeral: row.ephemeral ?? undefined,
    debugData: (row.debug_data ?? undefined) as Message['debugData'],
    model: row.model ?? undefined,
    provider: row.provider ?? undefined,
    providerType: row.provider_type ?? undefined,
    usage: usage
      ? {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          totalTokens: usage.total_tokens,
          cacheReadTokens: usage.cache_read_tokens,
          cacheWriteTokens: usage.cache_write_tokens,
          reasoningTokens: usage.reasoning_tokens,
        }
      : undefined,
    reasoning: row.reasoning ?? undefined,
    // Anthropic: подпись thinking-блока и opaque `redacted_thinking` (legacy
    // строки без колонок читаются как `undefined`). `reasoning`-часть выше
    // восстанавливается из `row.reasoning` как и раньше.
    reasoningSignature: row.reasoning_signature ?? undefined,
    reasoningRedacted: Array.isArray(row.reasoning_redacted)
      ? (row.reasoning_redacted as string[])
      : undefined,
    source: (row.source ?? undefined) as Message['source'],
    author: row.author ?? undefined,
    agentRole: row.agent_role ?? undefined,
    // ADR-126 §2: legacy-строки без колонки → `undefined`.
    mentions: Array.isArray(row.mentions)
      ? (row.mentions as Message['mentions'])
      : undefined,
    metadata: (row.metadata ?? undefined) as Message['metadata'],
    promptMeta: (row.prompt_meta ?? undefined) as Message['promptMeta'],
    summaryOf: (row.summary_of ?? undefined) as Message['summaryOf'],
    // Обратная совместимость: legacy-сессии без полей → undefined (без дефолтов).
    qa_pass: row.qa_pass ?? undefined,
    qa_reason: row.qa_reason ?? undefined,
  };
}

// ── Сессия ──────────────────────────────────────────────────────────────────

/**
 * Сессия (её метаданные) → строка `sessions` (колонки — как в `serializeSession`
 * файловой реализации; jsonb-поля остаются нативными значениями, их
 * сериализует слой параметров `jsonParam`).
 *
 * Принимает `SessionMeta`: история/child-наборы в строку `sessions` не входят
 * (они пишутся отдельными таблицами). Полная `Session` структурно совместима.
 */
export function serializeSession(session: SessionMeta): Record<string, unknown> {
  return {
    id: session.id,
    title: session.title ?? null,
    icon: session.icon ?? null,
    color: session.color ?? null,
    session_origin: session.sessionOrigin || 'user',
    parent_id: session.parentId ?? null,
    // ADR-155 п. 5: durable-связка «вызов `task` → ребёнок» (миграция 052).
    parent_call_id: session.parentCallId ?? null,
    branch_point: session.branchPoint ?? null,
    plan_approved: session.planApproved ?? null,
    mode: session.mode ?? null,
    mode_by_principal: session.modeByPrincipal ?? null,
    user_id: session.userId ?? null,
    owner_id: session.ownerId ?? null,
    project_id: session.projectId ?? null,
    // Маркер источника переноса (ключ дедупликации повторного импорта).
    source_session_id: session.sourceSessionId ?? null,
    // ADR-114: привязка к worktree (объект в snake_case — как в JSON-файле).
    worktree: session.worktree
      ? {
          worktree_id: session.worktree.worktreeId,
          project_id: session.worktree.projectId,
          ...(session.worktree.repoPath !== undefined ? { repo_path: session.worktree.repoPath } : {}),
          directory: session.worktree.directory,
          branch: session.worktree.branch,
        }
      : null,
    todos: session.todos ?? null,
    prompt_states: session.promptStates ?? null,
    obfuscation_map: session.obfuscationMap ?? null,
    // PROP-145 (шаг 4a): ссылки на записи vault (значений в них нет — только
    // скоуп/id записи); `NULL` — ссылок нет, работает legacy-карта.
    obfuscation_refs: session.obfuscationRefs ?? null,
    status: session.status ?? {},
    settings: session.settings ?? {},
    mcp_servers: session.mcpServers ?? null,
    pending_messages: (session.pendingMessages ?? []).map((msg) => serializeMessage(msg)),
    steer_inbox: (session.steerInbox ?? []).map((msg) => serializeMessage(msg)),
    current_stream: session.currentStream
      ? {
          stream_id: session.currentStream.streamId,
          message: session.currentStream.message,
          agent_role: session.currentStream.agentRole,
          started_at: session.currentStream.startedAt,
          cancelled: session.currentStream.cancelled,
          // ADR-118 §10: метка хода живого стрима — без неё теряется при
          // перечитывании сессии из БД (`current_stream.turn_id` в DTO).
          turn_id: session.currentStream.turnId ?? null,
          // Владелец маркера хода (процесс инстанса): по нему рестарт отличает
          // живой ход от маркера убитого процесса.
          ...(session.currentStream.owner ? { owner: session.currentStream.owner } : {}),
        }
      : null,
    // Персистентное состояние ретрая (переживает reload/restart): snake_case —
    // как в JSON-файловом backend.
    retry: session.retry
      ? {
          stream_id: session.retry.streamId,
          attempt: session.retry.attempt,
          max_retries: session.retry.maxRetries,
          retry_at: session.retry.retryAt,
          ...(session.retry.error ? { error: session.retry.error } : {}),
        }
      : null,
    summarization_pending: session.summarizationPending ?? false,
    can_summarize: session.canSummarize ?? false,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    expires_at: session.expiresAt ?? null,
    archived_at: session.archivedAt ?? null,
    // PROP-154 (Ф4): маркер каскадного архива (false и `undefined` — одно и то же:
    // «не каскадная», паритет с файловым backend, где поля нет вовсе).
    archived_by_project: session.archivedByProject === true,
    /** PROP-154 (Ф3): отметка «сессия завершена» (NULL — отметки нет). */
    completed_at: session.completedAt ?? null,
    completed_by: session.completedBy ?? null,
    input_tokens: session.inputTokens ?? 0,
    output_tokens: session.outputTokens ?? 0,
    total_tokens: session.totalTokens ?? 0,
    cache_read_tokens: session.cacheReadTokens ?? 0,
    cache_write_tokens: session.cacheWriteTokens ?? 0,
    reasoning_tokens: session.reasoningTokens ?? 0,
    input_cost: session.inputCost ?? 0,
    output_cost: session.outputCost ?? 0,
    cache_read_cost: session.cacheReadCost ?? 0,
    cache_write_cost: session.cacheWriteCost ?? 0,
    cache_hit_rate: session.cacheHitRate ?? null,
    // ADR-148 (этап 5): кэш занятости контекста — аддитивно (нет значения →
    // `NULL`, чтение даёт `undefined` = кэша нет).
    context_tokens: session.contextTokens ?? null,
    context_window: session.contextWindow ?? null,
  };
}

/**
 * Строка `session_references` ← доменная ссылка. `id` — суррогатный
 * (генерируется при записи), `ordinal` — позиция в списке ссылок сессии
 * (порядок добавления, `addReference` — append; дубликаты разрешены).
 */
export function referenceRow(
  sessionId: string,
  ref: SessionReference,
  ordinal: number,
): Record<string, unknown> {
  return {
    id: generateId(),
    session_id: sessionId,
    ref_session_id: ref.sessionId,
    label: ref.label,
    message_range: ref.messageRange,
    auto_summary: ref.autoSummary ?? null,
    ordinal,
    created_at: ref.createdAt,
  };
}

/** Строка `session_references` → доменная ссылка. */
export function deserializeReference(row: SessionReferenceRow): SessionReference {
  return {
    type: 'session_reference',
    sessionId: row.ref_session_id,
    label: row.label,
    messageRange: row.message_range as [number, number],
    autoSummary: row.auto_summary ?? undefined,
    createdAt: toIso(row.created_at),
  };
}

/** Строка `checkpoints` ← доменный чекпоинт (сообщения — jsonb-массив). */
export function checkpointRow(cp: Checkpoint): Record<string, unknown> {
  return {
    id: cp.id,
    session_id: cp.sessionId,
    messages: cp.messages.map((msg) => serializeMessage(msg)),
    created_at: cp.createdAt,
  };
}

/** Строка `checkpoints` → доменный чекпоинт. */
export function deserializeCheckpoint(row: CheckpointRow): Checkpoint {
  return {
    id: row.id,
    sessionId: row.session_id,
    messages: ((row.messages as MessageRow[] | null) ?? []).map(deserializeMessage),
    createdAt: toIso(row.created_at),
  };
}

/** Строка `sticky_notes` ← доменная заметка. */
export function stickyNoteRow(sessionId: string, note: StickyNote): Record<string, unknown> {
  return {
    id: note.id,
    session_id: sessionId,
    content: note.content,
    disabled: note.disabled,
    created_at: note.createdAt,
    updated_at: note.updatedAt,
  };
}

/** Строка `sticky_notes` → доменная заметка. */
export function deserializeStickyNote(row: StickyNoteRow): StickyNote {
  return {
    id: row.id,
    content: row.content,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    disabled: row.disabled,
  };
}

/**
 * ADR-114: привязка сессии к worktree из jsonb-колонки `sessions.worktree`.
 *
 * Терпима к отсутствию поля (записи до миграции `023`) и к частичным
 * значениям: привязка без `worktree_id`/`directory` бессмысленна — она
 * игнорируется, сессия работает как прежде.
 */
export function deserializeSessionWorktree(data: unknown): SessionWorktree | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const raw = data as {
    worktree_id?: unknown;
    project_id?: unknown;
    repo_path?: unknown;
    directory?: unknown;
    branch?: unknown;
  };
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

/**
 * Значение `sessions.retry` → доменное состояние ретрая.
 *
 * Форма хранения — snake_case (`stream_id`/`attempt`/`max_retries`/`retry_at`/
 * `error`), как в JSON-файловом backend. Legacy-записи (без поля) и битые
 * значения читаются как «ретрая нет» (`undefined`).
 */
export function deserializeSessionRetry(data: unknown): SessionRetryState | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const raw = data as {
    stream_id?: unknown;
    attempt?: unknown;
    max_retries?: unknown;
    retry_at?: unknown;
    error?: unknown;
  };
  const streamId = typeof raw.stream_id === 'string' ? raw.stream_id : '';
  const retryAt = typeof raw.retry_at === 'string' ? raw.retry_at : '';
  if (!streamId || !retryAt) return undefined;
  return {
    streamId,
    attempt: typeof raw.attempt === 'number' ? raw.attempt : 0,
    maxRetries: typeof raw.max_retries === 'number' ? raw.max_retries : 0,
    retryAt,
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
  };
}

/**
 * Строка `sessions` + child-данные → доменная сессия: дословный
 * `deserializeSession` файловой реализации (нормализация иконки/цвета,
 * `sessionOrigin || 'user'`, числовые/булевы дефолты, сборка
 * `references`/`checkpoints`/`stickyNotes`).
 */
export function deserializeSession(
  row: SessionRow,
  children: SessionChildren,
): Session {
  const currentStream = row.current_stream as Record<string, unknown> | null | undefined;
  // ADR-114: привязка к worktree (legacy-записи без поля → undefined).
  const worktree = deserializeSessionWorktree(row.worktree);

  return {
    id: row.id,
    title: row.title ?? undefined,
    icon: normalizeIconKey(row.icon),
    color: normalizeColorKey(row.color),
    parentId: row.parent_id ?? undefined,
    // ADR-155 п. 5: id вызова `task`, создавшего ребёнка (NULL/legacy → undefined).
    ...(row.parent_call_id ? { parentCallId: row.parent_call_id } : {}),
    branchPoint: row.branch_point ?? undefined,
    planApproved: row.plan_approved ?? undefined,
    mode: (row.mode ?? undefined) as Session['mode'],
    // ADR-106 Ф4 (шаг C): режим по принципалу.
    ...(row.mode_by_principal && Object.keys(row.mode_by_principal as Record<string, unknown>).length > 0
      ? { modeByPrincipal: row.mode_by_principal as Session['modeByPrincipal'] }
      : {}),
    todos: (row.todos ?? undefined) as Session['todos'],
    promptStates: (row.prompt_states ?? undefined) as Session['promptStates'],
    obfuscationMap: (row.obfuscation_map ?? undefined) as Session['obfuscationMap'],
    // PROP-145 (шаг 4a): ссылки обфускации (legacy-записи без колонки → undefined).
    obfuscationRefs: (row.obfuscation_refs ?? undefined) as Session['obfuscationRefs'],
    sessionOrigin: (row.session_origin as Session['sessionOrigin']) || 'user',
    userId: row.user_id ?? undefined,
    ownerId: row.owner_id ?? undefined,
    projectId: row.project_id ?? undefined,
    // Маркер источника переноса (legacy-записи без поля → undefined).
    ...(row.source_session_id ? { sourceSessionId: row.source_session_id } : {}),
    // ADR-114: привязка к worktree (legacy-записи без поля → undefined).
    ...(worktree ? { worktree } : {}),
    messages: children.messages.map(deserializeMessage),
    pendingMessages: ((row.pending_messages as MessageRow[] | null) ?? []).map(deserializeMessage),
    steerInbox: ((row.steer_inbox as MessageRow[] | null) ?? []).map(deserializeMessage),
    status: (row.status ?? {}) as Session['status'],
    settings: (row.settings ?? {}) as Session['settings'],
    mcpServers: (row.mcp_servers ?? undefined) as Session['mcpServers'],
    checkpoints: children.checkpoints.map(deserializeCheckpoint),
    stickyNotes: children.stickyNotes.map(deserializeStickyNote),
    references: children.references.map(deserializeReference),
    currentStream: currentStream
      ? {
          streamId: currentStream.stream_id as string,
          message: currentStream.message as string,
          agentRole: currentStream.agent_role as string | undefined,
          startedAt: currentStream.started_at as string,
          cancelled: currentStream.cancelled as boolean,
          // ADR-118 §10: метка хода живого стрима (legacy-сессии — нет).
          turnId: (currentStream.turn_id as string | undefined) ?? undefined,
          owner: (currentStream.owner as string | undefined) ?? undefined,
        }
      : undefined,
    // Персистентное состояние ретрая (legacy-записи без поля → undefined).
    retry: deserializeSessionRetry(row.retry),
    summarizationPending: row.summarization_pending ?? false,
    canSummarize: row.can_summarize ?? false,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    expiresAt: toIsoOrUndefined(row.expires_at),
    archivedAt: toIsoOrUndefined(row.archived_at),
    /** PROP-154 (Ф4): маркер каскада — `false`/legacy-строка читаются как `undefined`. */
    ...(row.archived_by_project === true ? { archivedByProject: true } : {}),
    /** PROP-154 (Ф3): отметка «сессия завершена» (NULL/legacy → undefined). */
    completedAt: toIsoOrUndefined(row.completed_at),
    completedBy: row.completed_by ?? undefined,
    inputTokens: toNumber(row.input_tokens),
    outputTokens: toNumber(row.output_tokens),
    totalTokens: toNumber(row.total_tokens),
    cacheReadTokens: toNumber(row.cache_read_tokens),
    cacheWriteTokens: toNumber(row.cache_write_tokens),
    reasoningTokens: toNumber(row.reasoning_tokens),
    inputCost: toNumber(row.input_cost),
    outputCost: toNumber(row.output_cost),
    cacheReadCost: toNumber(row.cache_read_cost),
    cacheWriteCost: toNumber(row.cache_write_cost),
    cacheHitRate: toNumberOrUndefined(row.cache_hit_rate),
    // ADR-148 (этап 5): кэш занятости контекста (legacy-записи/`NULL` → `undefined`).
    ...(toNumberOrUndefined(row.context_tokens) !== undefined
      ? { contextTokens: toNumberOrUndefined(row.context_tokens) }
      : {}),
    ...(toNumberOrUndefined(row.context_window) !== undefined
      ? { contextWindow: toNumberOrUndefined(row.context_window) }
      : {}),
  };
}

/**
 * Строка `sessions` → доменная сессия **без истории** (`SessionRepository.listLight`,
 * ADR-097): `messages`/`checkpoints` пусты, child-таблицы не читаются. **Очередь
 * сохраняется** (`pendingMessages`/`steerInbox` — jsonb-колонки самой `sessions`,
 * истории не тянут, нужны recovery/автозапуску). Метаданные
 * (id/статус/settings/projectId/expiresAt/…) идентичны `deserializeSession` —
 * механика переиспользуется. Для `loadLight` (без очереди) — `deserializeSessionMeta`.
 */
export function deserializeSessionLight(row: SessionRow): Session {
  const session = deserializeSession(row, emptySessionChildren());
  session.messages = [];
  session.checkpoints = [];
  return session;
}

/**
 * Строка `sessions` → доменная сессия **без истории и без очереди**
 * (`SessionRepository.loadLight`, ADR-097): `messages`/`checkpoints` пусты и
 * `pendingMessages`/`steerInbox` **тоже** — контракт порта (`loadLight`
 * возвращает только атрибуты сессии, очередь нужна лишь recovery/автозапуску
 * через `listLight`). Child-таблицы не читаются.
 *
 * Строится поверх `deserializeSessionLight` (та же метапроекция), поэтому
 * остальные поля идентичны `deserializeSession`; отличается только очередь.
 */
export function deserializeSessionMeta(row: SessionRow): Session {
  const session = deserializeSessionLight(row);
  session.pendingMessages = [];
  session.steerInbox = [];
  return session;
}

/**
 * Строка `sessions` → **снимок метаданных** для `SessionRepository.mutateMeta`:
 * без истории и child-наборов (`messages`/`checkpoints`/`references`/
 * `stickyNotes`), но **с очередью** (`pendingMessages`/`steerInbox` — jsonb-колонки
 * самой записи, мутатор вправе их менять).
 *
 * В отличие от `deserializeSessionMeta` (loadLight) очередь здесь сохраняется:
 * `mutateMeta` пишет `pending_messages`/`steer_inbox` обратно, и очистка
 * очереди молча потеряла бы in-flight сообщения.
 */
export function deserializeSessionMetaDocument(row: SessionRow): SessionMeta {
  const session = deserializeSessionLight(row);
  const {
    messages: _messages,
    checkpoints: _checkpoints,
    references: _references,
    stickyNotes: _stickyNotes,
    ...meta
  } = session;
  return meta;
}
