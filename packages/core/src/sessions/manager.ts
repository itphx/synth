import { randomUUID } from 'node:crypto';
import type { Session, Message, SessionSettings, Checkpoint, SessionOrigin, SessionMode, SessionReference, McpServerToolSettings, Project, ContextDefaults, VaultSecretMeta, VaultSecretScopeRef, ObfuscationSecretRef } from '@itphx/synth-shared';
import { getForkedTitle, MessageRole, MAX_STEER_INJECTIONS_PER_TURN, orderSteerInjections, isDefaultTitle } from '@itphx/synth-shared';
import { nowISO, generateId, makeTextPart, makePart, stripNullBytes, stripNullBytesDeep } from '@itphx/synth-shared';
import { MESSAGE_REPAIRED_METADATA_KEY, ORPHAN_TOOL_CALLS_REPAIRED } from '@itphx/synth-shared';
import { t as sm, i18n as i18nMeta } from '../engine/system-messages.js';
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
  SessionMeta,
  SessionRepository,
} from '../storage/ports/session-repository.js';
import type { ProjectRepository } from '../storage/ports/project-repository.js';
import { isTerminalMessageStatus, nextOrd } from '../storage/message-write.js';
import { selectMessagePage } from './message-page.js';
import { normalizeSearchQuery, searchMessagesInList } from './search.js';
import { isNonTurnServiceUserMessage } from './user-messages.js';
import {
  findMessageById,
  selectMessagesTail,
  sumMediaBytesOfMessages,
} from './message-facts.js';
import type { HookBus } from '../engine/hooks/hook-bus.js';
import { mergeMcpToolSettings } from '../engine/mcp/settings.js';
import type { ActivityMeasure, AnalyticsRecorder } from '../analytics/recorder.js';
import { activityMeasureForMessage, sessionAxes } from '../analytics/recorder.js';

/** Структурный контракт загрузки проекта (для снапшотов скоупа). */
export type SessionProjectStoreLike = Pick<ProjectRepository, 'load'>;

export interface SessionManagerOptions {
  /** Поставщик глобальных настроек доступности MCP-серверов (runtime settings). */
  mcpSettingsProvider?: () => Promise<Record<string, McpServerToolSettings> | undefined>;
  /** ADR-071 §2.4 / ADR-126 §11: загрузка проекта — снапшот `defaultOn` при создании сессии. */
  projectStore?: SessionProjectStoreLike;
  /**
   * ADR-071 §2.4 / ADR-126 §11: системные дефолты для сессий БЕЗ проекта —
   * снапшоты `mcpDefaultOn`/`skillsDefaultOn` при создании.
   */
  systemDefaultsProvider?: () => Promise<{ mcpDefaultOn?: string[]; skillsDefaultOn?: string[] } | undefined>;
  /**
   * ADR-030: ядровая шина хуков — `session_start` (создание) и `session_end`
   * (удаление). Не задана — эмиты не выполняются, поведение менеджера не меняется.
   */
  hooks?: HookBus;
  /**
   * ADR-102: сборщик аналитики — точка персиста сообщения инкрементирует
   * `messages_assistant`/`messages_tool` (семейство `activity`). Не задан —
   * запись не выполняется (поведение прежнее).
   */
  analytics?: AnalyticsRecorder;
  /**
   * Instance-wide дефолты оптимизации контекста для **новых** сессий
   * (`context.defaults`, runtime-патч поверх config). Геттер читается при
   * создании; явные `settings` запроса всегда приоритетнее.
   */
  contextDefaults?: () => Partial<ContextDefaults>;
  /**
   * Идентификатор процесса инстанса — владелец маркеров хода/блокировки
   * (`currentStream.owner`/`status.blockedOwner`). По умолчанию новый UUID на
   * процесс; тесты могут зафиксировать значение, чтобы отличать «свой» ход
   * от оставшегося после рестарта.
   */
  instanceId?: string;
  /**
   * PROP-141 (Часть B): каскад удаления сессии — снятие её автоматизаций
   * (таймеры/будильники).
   *
   * Единый шов — `deleteSession`: сюда сходятся и HTTP `DELETE /sessions/:id`,
   * и удаление временной сессии в CLI. Проверок в каждом роуте не добавляем
   * (инвариант 16).
   *
   * Колбэк best-effort: ошибка каскада не должна ломать удаление сессии —
   * ошибка логируется.
   */
  onSessionDeleted?: (sessionId: string) => void | Promise<void>;
  /**
   * F-P4 (REPORT.md): шов «сессия **сейчас** будет удалена».
   *
   * Наследование прав по `parentId` — живое (ADR-029), поэтому удаление
   * родителя молча снимало бы унаследованную политику с живых детей: резолвер
   * на висячем `parentId` делает `break` (fail-open ради самой проверки) и
   * ребёнок остаётся с базой инстанса. Хук вызывается **до** удаления записи:
   * обработчик материализует предковые правила в детей снимком на момент
   * удаления (`sessions/parent-policy.ts`).
   *
   * Best-effort, как `onSessionDeleted`: сбой хука не отменяет удаление
   * (ошибка логируется).
   */
  onSessionDeleting?: (sessionId: string) => void | Promise<void>;
  /**
   * ADR-153 §6 (исправление дефекта «ветвление теряет адреса»): порт секретов —
   * **только чтобы проверить живость ссылок** при форке (`obfuscationRefs`).
   *
   * Не задан — форк всё равно копирует ссылки (значения живут в vault, копировать
   * нечего): деградация без порта — «ссылки без проверки», а не «форк упал»
   * (fail-safe: форк — materialization, он не должен зависеть от vault).
   */
  vaultSecrets?: { get(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> };
}

export interface SessionTree {
  session: Session | null;
  children: SessionTree[];
}

/**
 * Причины терминальной ошибки хода, при которых «Повторить» имеет смысл
 * (`takeRetryableFailedTurn`): сбой провайдера, сбой движка, пустой ответ
 * модели. Лимиты и отказы (`steps_limit`, `context_budget`, `output_limit`,
 * `denied`, `stopped_by_user`) сюда **не** входят: повтор упрётся в тот же
 * предел — человек должен менять условия, а не жать кнопку.
 */
const RESUMABLE_TURN_ERROR_REASONS: ReadonlySet<string> = new Set([
  'provider_error',
  'internal',
  'empty',
]);

/**
 * Санитизация нового сообщения перед записью: PostgreSQL не принимает U+0000
 * ни в `text`, ни в `jsonb`, поэтому NUL-байты удаляются в доменном слое —
 * одинаково для file/memory/postgres backend'ов (история/UI тоже чистая).
 */
function sanitizeMessageNullBytes(message: Message): Message {
  if (typeof message.content === 'string') message.content = stripNullBytes(message.content);
  if (typeof message.reasoning === 'string') message.reasoning = stripNullBytes(message.reasoning);
  if (message.parts) message.parts = stripNullBytesDeep(message.parts);
  if (message.toolCalls) message.toolCalls = stripNullBytesDeep(message.toolCalls);
  if (message.metadata) message.metadata = stripNullBytesDeep(message.metadata);
  if (message.debugData) message.debugData = stripNullBytesDeep(message.debugData);
  if (message.promptMeta) message.promptMeta = stripNullBytesDeep(message.promptMeta);
  return message;
}

/**
 * id вызовов инструментов шага: `toolCalls` плюс `metadata.tool_results`
 * (результаты дописываются в то же сообщение при стриминге). Дубликаты
 * схлопываются — один и тот же вызов может быть в обоих местах.
 */
function stepToolCallIds(message: Message): string[] {
  const ids = new Set<string>();
  for (const call of message.toolCalls ?? []) {
    const id = (call as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id) ids.add(id);
  }
  const results = message.metadata?.tool_results;
  if (Array.isArray(results)) {
    for (const entry of results) {
      const id = (entry as { id?: unknown } | null)?.id;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return [...ids];
}

/**
 * id tool-сообщений, идущих **после** шага `index`: пара ищется только вперёд
 * (tool обязан идти после своего assistant(tool_calls) в OpenAI-совместимой
 * истории).
 */
function laterToolMessageIds(messages: Message[], index: number): Set<string> {
  const ids = new Set<string>();
  for (let j = index + 1; j < messages.length; j++) {
    const candidate = messages[j]!;
    if (candidate.role === MessageRole.TOOL && candidate.toolCallId) ids.add(candidate.toolCallId);
  }
  return ids;
}

/**
 * Терминальный статус «застрявшего» шага: `completed`, если у **каждого**
 * вызова есть последующее tool-сообщение с его id, иначе `cancelled`
 * (пары нет — результат не пришёл, шаг прерван).
 */
function terminalStatusForStep(messages: Message[], index: number): 'completed' | 'cancelled' {
  const callIds = stepToolCallIds(messages[index]!);
  if (callIds.length === 0) return 'cancelled';
  const laterIds = laterToolMessageIds(messages, index);
  return callIds.every((id) => laterIds.has(id)) ? 'completed' : 'cancelled';
}

/**
 * Лёгкая проекция «свои сессии» (паритет с `listForUser`): владелец задан в
 * `userId`/`ownerIds`. Применяется к лёгкому списку (`listLight`), где сообщения
 * не нужны.
 */
function filterByUser(sessions: Session[], userId: string, ownerIds: string[]): Session[] {
  const ids = new Set<string>([userId, ...ownerIds]);
  return sessions.filter(
    (s) => (s.userId !== undefined && ids.has(s.userId))
      || (s.ownerId !== undefined && ids.has(s.ownerId)),
  );
}

/**
 * Лёгкая проекция «свои + сессии проектов участия» (паритет с `listForUserScope`,
 * ADR-089).
 */
function filterByUserScope(
  sessions: Session[],
  userId: string,
  projectIds: string[],
  ownerIds: string[],
): Session[] {
  const ids = new Set<string>([userId, ...ownerIds]);
  return sessions.filter(
    (s) => (s.userId !== undefined && ids.has(s.userId))
      || (s.ownerId !== undefined && ids.has(s.ownerId))
      || (s.projectId !== undefined && projectIds.includes(s.projectId)),
  );
}

/**
 * Время жизни снимка лёгкого списка (`SessionManager._listLight`), мс.
 *
 * Снимок — single-flight+TTL: один экран/ход делает несколько листинговых
 * вызовов подряд (сводка, «Стоп», recovery), и каждый ранее читал мету с диска
 * заново. 1 с — верхняя граница устаревания; точную инвалидацию дают мутации
 * менеджера.
 */
const LIGHT_SNAPSHOT_TTL_MS = 1000;

/** Фильтр листинговых вызовов менеджера (метаданные, без `search`/`parentId`). */
export interface SessionListFilter {
  projectId?: string;
  userId?: string;
  projectIds?: string[];
  ownerIds?: string[];
}

/**
 * Стабильный ключ снимка лёгкого списка.
 *
 * `includeArchived` в ключ **не** входит: архивные сессии фильтруются уже
 * после снимка (`listSessions`), иначе одна и та же выборка читалась бы дважды.
 * Порядок `projectIds`/`ownerIds` не важен — id-списки сортируются.
 */
function lightSnapshotKey(filter?: SessionListFilter): string {
  return JSON.stringify([
    filter?.projectId ?? null,
    filter?.userId ?? null,
    filter?.projectIds ? [...filter.projectIds].sort() : null,
    filter?.ownerIds ? [...filter.ownerIds].sort() : null,
  ]);
}

export class SessionManager {
  private _locks = new Map<string, Promise<void>>();
  /**
   * Снимок лёгкого списка (`store.listLight`) — single-flight + короткий TTL
   * (ADR-148/ADR-096: списки читают мету и дёшевы, но один экран делает
   * несколько листинговых вызовов подряд). Ключ — `filter` (без
   * `includeArchived`: архив фильтруется после снимка), `null` — снимка нет.
   */
  private _lightSnapshot: { key: string; at: number; promise: Promise<Session[]> } | null = null;
  /** Идентификатор процесса-владельца маркеров хода/блокировки. */
  readonly instanceId: string;

  constructor(private store: SessionRepository, private _options: SessionManagerOptions = {}) {
    this.instanceId = _options.instanceId ?? randomUUID();
  }

  private _getLock(sessionId: string): Promise<void> {
    if (!this._locks.has(sessionId)) {
      this._locks.set(sessionId, Promise.resolve());
    }
    return this._locks.get(sessionId)!;
  }

  private _setLock(sessionId: string, promise: Promise<void>): void {
    this._locks.set(sessionId, promise);
  }

  /**
   * Сброс снимка лёгкого списка. Вызывается из **каждого** шва записи сессии
   * (см. помощники `_store*` ниже), поэтому в обычной работе снаружи его
   * дёргать не нужно: потребители (`sessions/todo`, `security/secret-*` и др.)
   * получают сам `SessionManager`, а не порт, и пишут через его швы.
   *
   * Публичный — как страховка на будущее: если появится писатель, который
   * правит порт сессий в обход менеджера, он обязан позвать этот метод, иначе
   * список будет отдавать снимок возрастом до `LIGHT_SNAPSHOT_TTL_MS`.
   */
  invalidateListSnapshot(): void {
    this._lightSnapshot = null;
  }

  // ── Шов записи ────────────────────────────────────────────────────────────
  // Списки читают метаданные (кэш порта), поэтому «запись → список» обязан
  // видеть новое состояние сразу, не дожидаясь TTL снимка. Все мутации сессии
  // идут через эти помощники — так инвалидация не забывается в отдельном пути
  // (тот же приём, что «единый шов записи» в `FileStore._writeSession`).

  private async _storeSave(session: Session): Promise<void> {
    await this.store.save(session);
    this.invalidateListSnapshot();
  }

  private async _storeDelete(sessionId: string): Promise<void> {
    await this.store.delete(sessionId);
    this.invalidateListSnapshot();
  }

  private async _storeAppendMessage(sessionId: string, message: Message): Promise<Message | null> {
    const saved = await this.store.appendMessage(sessionId, message);
    this.invalidateListSnapshot();
    return saved;
  }

  private async _storeUpdateMessage(sessionId: string, message: Message): Promise<Message | null> {
    const saved = await this.store.updateMessage(sessionId, message);
    this.invalidateListSnapshot();
    return saved;
  }

  private async _storeMutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>> {
    const result = await this.store.mutateMeta(sessionId, mutator, opts);
    this.invalidateListSnapshot();
    return result;
  }

  private async _storeMutateHistory<T>(
    sessionId: string,
    mutator: (session: Session) => T,
    opts?: MutateHistoryOptions<T>,
  ): Promise<MutateHistoryResult<T>> {
    const result = await this.store.mutateHistory(sessionId, mutator, opts);
    this.invalidateListSnapshot();
    return result;
  }

  private async _storeMutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>> {
    const result = await this.store.mutateMessage(sessionId, messageId, mutator, opts);
    this.invalidateListSnapshot();
    return result;
  }

  /**
   * Сериализация «чтение → изменение → запись» сессии в рамках процесса.
   *
   * ⚠️ Полная запись снимка (`store.save`) допустима только для
   * create/import/replace: снимок, прочитанный до параллельной точечной записи
   * (`appendMessage`/`mutateMessage`), затирает её (lost update). Для
   * поточечных изменений — `mutateMeta`/`mutateHistory`/`mutateMessage`:
   * чтение и запись идут под **одним** локом слоя хранения.
   */
  async withLock<T>(sessionId: string, fn: (session: Session) => Promise<T>): Promise<T> {
    const prevLock = this._getLock(sessionId);
    let release: () => void;
    const newLock = new Promise<void>((resolve) => { release = resolve; });
    this._setLock(sessionId, newLock);

    await prevLock;
    try {
      const session = await this.store.load(sessionId);
      if (!session) throw new Error(`Session ${sessionId} not found`);
      return await fn(session);
    } finally {
      release!();
    }
  }

  async getSession(sessionId: string): Promise<Session | null> {
    return this.store.load(sessionId);
  }

  async createSession(data: { title?: string; icon?: string; color?: string; projectId?: string; parentId?: string; parentCallId?: string; sessionOrigin?: SessionOrigin; mode?: SessionMode; settings?: Partial<SessionSettings>; userId?: string; ownerId?: string; expiresAt?: string } = {}): Promise<Session> {
    const mcpToolSettings = await this._resolveMcpToolSettings(data.settings?.mcpToolSettings);
    // Дефолты инстанса для новых сессий (`context.defaults` + runtime). Явные
    // настройки запроса (`data.settings.*`) всегда приоритетнее.
    const contextDefaults = this._options.contextDefaults?.() ?? {};
    const session: Session = {
      id: generateId(),
      title: data.title || sm('session.default_title'),
      icon: data.icon,
      color: data.color,
      sessionOrigin: data.sessionOrigin || 'user',
      // п.13: режим сессии по умолчанию из `projectllm.defaultMode` — задаёт
      // funnel явной сессии; не задан — дефолт `'act'` в сериализации.
      ...(data.mode ? { mode: data.mode } : {}),
      parentId: data.parentId,
      // ADR-155 п. 5: durable-связка «tool-вызов `task` → этот ребёнок». Без
      // неё после рестарта незакрытый вызов не доиграть (id живёт только в
      // событиях прогона). Не задан — обычная сессия (связки нет).
      ...(data.parentCallId ? { parentCallId: data.parentCallId } : {}),
      userId: data.userId || '',
      // ADR-075/D5: владелец сессии нужен для атрибуции при RBAC проектных данных
      // (plan_write). Раньше поле объявлялось, но не проставлялось.
      ownerId: data.ownerId || data.userId || '',
      projectId: data.projectId,
      messages: [],
      pendingMessages: [],
      status: {},
      settings: {
        // undefined = дефолт модели (см. SessionSettings.temperature).
        temperature: data.settings?.temperature,
        // ADR-117: тир размышлений модели (`reasoning_effort`/`thinking`/`think`)
        // не теряется при создании — иначе `POST /sessions` с `reasoningLevel`
        // не применял effort до `PATCH`.
        reasoningLevel: data.settings?.reasoningLevel,
        // ADR-117: явный тир усилия (effort) — `xhigh`/`max` не выводятся из
        // `reasoningLevel`; без проброса в whitelist они терялись бы при
        // создании (`POST /sessions`, дочерняя сессия саб-агента).
        effort: data.settings?.effort,
        maxTokens: data.settings?.maxTokens ?? 0,
        debugEnabled: data.settings?.debugEnabled ?? true,
        streamEnabled: data.settings?.streamEnabled ?? true,
        contextOptimization: data.settings?.contextOptimization ?? contextDefaults.contextOptimization ?? 'none',
        slidingWindowMode: data.settings?.slidingWindowMode ?? contextDefaults.slidingWindowMode ?? 'messages',
        slidingWindowMessageLimit: data.settings?.slidingWindowMessageLimit ?? contextDefaults.slidingWindowMessageLimit ?? 10,
        slidingWindowTokenThreshold: data.settings?.slidingWindowTokenThreshold ?? contextDefaults.slidingWindowTokenThreshold ?? 80,
        summarizationEnabled: data.settings?.summarizationEnabled ?? contextDefaults.summarizationEnabled ?? false,
        summarizationTriggerMode: data.settings?.summarizationTriggerMode ?? contextDefaults.summarizationTriggerMode ?? 'messages',
        summarizeAfterN: data.settings?.summarizeAfterN ?? contextDefaults.summarizeAfterN ?? 10,
        summarizeTokenThreshold: data.settings?.summarizeTokenThreshold ?? contextDefaults.summarizeTokenThreshold ?? 50,
        summarizationHeadMessages: data.settings?.summarizationHeadMessages ?? contextDefaults.summarizationHeadMessages ?? 2,
        summarizationTailMessages: data.settings?.summarizationTailMessages ?? contextDefaults.summarizationTailMessages ?? 3,
        summarizationKeepTokens: data.settings?.summarizationKeepTokens ?? contextDefaults.summarizationKeepTokens ?? 5000,
        compactionKeepTokens: data.settings?.compactionKeepTokens ?? contextDefaults.compactionKeepTokens ?? 15000,
        compactionTokenThreshold: data.settings?.compactionTokenThreshold ?? contextDefaults.compactionTokenThreshold ?? 85,
        showInterview: data.settings?.showInterview ?? true,
        websocketEnabled: data.settings?.websocketEnabled ?? true,
        // ADR-071 §2.1: активные MCP-серверы сессии. Раньше терялись при создании
        // (`POST /sessions` с `settings.mcpServers`) — сессия теряла их.
        mcpServers: data.settings?.mcpServers,
        // ADR-071 §2.4: явные opt-out сессии (включая системные) не теряются.
        mcpDisabledServers: data.settings?.mcpDisabledServers,
        // ADR-126 §11: session-level overrides скиллов (ранее терялись при создании).
        skills: data.settings?.skills,
        skillsDisabled: data.settings?.skillsDisabled,
        provider: data.settings?.provider,
        model: data.settings?.model,
        // Политика пары агента: маркер источника и прежняя пользовательская
        // пара (server-managed) + выбранная модель-группа (ADR-156) — не
        // теряются при создании сессии.
        modelSource: data.settings?.modelSource,
        modelBeforeAgent: data.settings?.modelBeforeAgent,
        modelGroup: data.settings?.modelGroup,
        systemPrompt: data.settings?.systemPrompt,
        agentRole: data.settings?.agentRole,
        // PROP-135 Ф4a: имя профиля исполнения сессии — порт тулов выбирает
        // роутер по этому имени (`execution/router.ts`).
        executorProfile: data.settings?.executorProfile,
        // PROP-135 (браузерный контур): браузерный профиль сессии — как и
        // `executorProfile`, не теряется при создании (`POST /sessions`).
        browserProfile: data.settings?.browserProfile,
        language: data.settings?.language,
        planMode: data.settings?.planMode,
        // ADR-071 §2.3: per-session override политик встроенных/MCP-инструментов
        // не теряется при создании.
        toolsPolicy: data.settings?.toolsPolicy,
        mcpPolicy: data.settings?.mcpPolicy,
        // Режим предъявления инструментов (`tools.mode`) и загруженный набор
        // deferred-тулов не теряются при создании сессии.
        toolsMode: data.settings?.toolsMode,
        deferredToolsLoaded: data.settings?.deferredToolsLoaded,
        // ADR-029: per-session override гранулярных permissions не теряется при
        // создании. Раньше опускался в whitelist — none-режим саб-агента (создание
        // через `createSession`/funnel) терял унаследованные от родителя правила, а
        // resume (`child.settings.permission ?? deps.permissionConfig`) брал
        // глобальный конфиг вместо родительского.
        permission: data.settings?.permission,
        routingEnabled: data.settings?.routingEnabled ?? false,
        routingStrategy: data.settings?.routingStrategy ?? 'auto',
        routingContent: data.settings?.routingContent ?? { coding: { provider: '', model: '' }, chat: { provider: '', model: '' }, research: { provider: '', model: '' } },
        routingEscalation: data.settings?.routingEscalation ?? { enabled: false, fallbackProvider: '', fallbackModel: '', checks: ['min_length', 'constraint'], minLength: 10 },
        routingCost: data.settings?.routingCost ?? { enabled: false, cheapProvider: '', cheapModel: '', maxCheapTokens: 500 },
        subagentRouting: data.settings?.subagentRouting ?? { enabled: false },
        microFirst: data.settings?.microFirst ?? false,
        microConfidenceThreshold: data.settings?.microConfidenceThreshold ?? 0.8,
        embeddingEnabled: data.settings?.embeddingEnabled ?? false,
        embedProvider: data.settings?.embedProvider ?? 'ollama',
        embedModel: data.settings?.embedModel ?? 'local.nomic-embed-text:latest',
        mcpToolSettings,
      },
      checkpoints: [],
      stickyNotes: [],
      references: [],
      summarizationPending: false,
      canSummarize: false,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      cacheHitRate: 0,
      createdAt: nowISO(),
      updatedAt: nowISO(),
      // ADR-089: ephemeral-сессия архивируется sweeper'ом по `expiresAt`.
      expiresAt: data.expiresAt,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    // ADR-071 §2.4 / ADR-126 §11: снапшоты скоупа на момент создания сессии.
    await this._materializeScopeSnapshots(session, data.projectId, data.settings);
    await this._storeSave(session);
    // ADR-030: `session_start` — неблокирующий эмит после сохранения сессии.
    this._options.hooks?.emitAsync('session_start', {
      sessionId: session.id,
      ...(data.projectId ? { projectId: data.projectId } : {}),
      ...(session.settings.agentRole ? { agent: session.settings.agentRole } : {}),
      // ADR-102: ось `user` для сборщика `activity` — значение уже под рукой.
      ...(session.userId ? { userId: session.userId } : {}),
    });
    return session;
  }

  /**
   * ADR-071 §2.4 / ADR-126 §11: материализует `mcpDefaultOn`/`skillsDefaultOn`
   * сессии из `project.defaultOn` (или системного дефолта, если проекта нет).
   * Явно переданные в `settings` значения не перетираются. Не заданы нигде —
   * остаются `undefined` (legacy-режим каталога до миграции).
   */
  private async _materializeScopeSnapshots(
    session: Session,
    projectId: string | undefined,
    settings?: Partial<SessionSettings>,
  ): Promise<void> {
    let mcpDefaultOn = settings?.mcpDefaultOn;
    let skillsDefaultOn = settings?.skillsDefaultOn;
    if (mcpDefaultOn !== undefined && skillsDefaultOn !== undefined) {
      session.settings.mcpDefaultOn = mcpDefaultOn;
      session.settings.skillsDefaultOn = skillsDefaultOn;
      return;
    }

    let project: Project | null = null;
    if (projectId && this._options.projectStore) {
      project = await this._options.projectStore.load(projectId).catch(() => null);
    }
    if (project) {
      if (mcpDefaultOn === undefined) mcpDefaultOn = project.mcp?.defaultOn;
      if (skillsDefaultOn === undefined) skillsDefaultOn = project.skills?.defaultOn;
    }
    if ((mcpDefaultOn === undefined || skillsDefaultOn === undefined) && this._options.systemDefaultsProvider) {
      const systemDefaults = await this._options.systemDefaultsProvider().catch(() => undefined);
      if (mcpDefaultOn === undefined) mcpDefaultOn = systemDefaults?.mcpDefaultOn;
      if (skillsDefaultOn === undefined) skillsDefaultOn = systemDefaults?.skillsDefaultOn;
    }
    if (mcpDefaultOn !== undefined) session.settings.mcpDefaultOn = mcpDefaultOn;
    if (skillsDefaultOn !== undefined) session.settings.skillsDefaultOn = skillsDefaultOn;
  }

  private async _resolveMcpToolSettings(
    local?: Record<string, McpServerToolSettings>,
  ): Promise<Record<string, McpServerToolSettings> | undefined> {
    if (!local && !this._options.mcpSettingsProvider) return undefined;
    const global = this._options.mcpSettingsProvider
      ? await this._options.mcpSettingsProvider()
      : undefined;
    return mergeMcpToolSettings(global, local);
  }

  async deleteSession(sessionId: string): Promise<void> {
    // F-P4: пока сессия ещё в хранилище — материализуем унаследованные ею
    // правила в детей (`onSessionDeleting`). После удаления цепочка `parentId`
    // уже не резолвится, и дети остались бы с ослабленной политикой (ADR-029:
    // fail-open на висячем родителе). Best-effort: сбой не отменяет удаление.
    try {
      await this._options.onSessionDeleting?.(sessionId);
    } catch (err) {
      console.warn(
        `[sessions] подготовка к удалению сессии "${sessionId}" не удалась: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    await this._storeDelete(sessionId);
    this._locks.delete(sessionId);
    // PROP-141: каскад удаления сессии — снятие её таймеров/будильников.
    // Единственный шов (инвариант 16): и HTTP DELETE, и удаление временной
    // сессии в CLI сходятся здесь.
    try {
      await this._options.onSessionDeleted?.(sessionId);
    } catch (err) {
      console.warn(
        `[sessions] каскад удаления сессии "${sessionId}" не удался: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    // ADR-030: `session_end` — неблокирующий эмит после удаления сессии.
    this._options.hooks?.emitAsync('session_end', { sessionId });
  }

  /**
   * Список сессий — **всегда лёгкий** (метаданные без истории, ADR-096).
   *
   * Полная история списком **не отдаётся**: `GET /api/v2/sessions` для
   * ADMIN/LEAD грузил все сессии со всей историей → пик heap и OOM на входе
   * (решение владельца: полный список не отдаём, только постранично и без
   * истории). Очередь (`pendingMessages`) при этом сохраняется — она мала и
   * нужна recovery/автозапуску.
   *
   * За полной историей — только экспорт/публикация проекта:
   * {@link SessionManager.listSessionsWithMessages}.
   */
  async listSessions(
    filter?: { projectId?: string; userId?: string; projectIds?: string[]; ownerIds?: string[] },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]> {
    const sessions = await this._listLight(filter);
    // ADR-089: архивированные сессии скрыты из списков по умолчанию (доступ — getSession по id).
    if (options?.includeArchived) return sessions;
    return sessions.filter((s) => !s.archivedAt);
  }

  /**
   * Список сессий **с историей** (`messages`/`checkpoints`) — только для
   * экспорта/публикации/переноса проекта (ADR-091 §6, ADR-042).
   *
   * Вызывающий обязан понимать цену вызова: выборка тянет полные истории всех
   * подходящих сессий. Для обычных списков (UI, метрики, recovery, события
   * проекта) используется {@link SessionManager.listSessions} — он всегда лёгкий.
   */
  async listSessionsWithMessages(
    filter?: { projectId?: string; userId?: string; projectIds?: string[]; ownerIds?: string[] },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]> {
    const sessions = await this._listFull(filter);
    if (options?.includeArchived) return sessions;
    return sessions.filter((s) => !s.archivedAt);
  }

  /**
   * Лёгкая выборка (метаданные без истории): «свои/проектные» проекции
   * считаются в памяти — семантика идентична `listForUser`/`listForUserScope`,
   * но без загрузки `messages`/`checkpoints`.
   *
   * Снимок (`_lightSnapshot`) слипает одновременные/близкие вызовы: пока он
   * жив (TTL `LIGHT_SNAPSHOT_TTL_MS`) и ключ совпадает, возвращается тот же
   * промис. Объекты сессий в снимке считаются **read-only** для листинговых
   * вызовов, поэтому наружу отдаётся копия массива (её можно сортировать/резать).
   * Копируется **только массив**, не элементы: потребитель, который мутирует
   * мету списка (а не только порядок/состав), обязан копировать сам — иначе
   * изменение утечёт в снимок и в следующие вызовы в пределах TTL.
   */
  private async _listLight(filter?: SessionListFilter): Promise<Session[]> {
    const key = lightSnapshotKey(filter);
    const snapshot = this._lightSnapshot;
    if (snapshot && snapshot.key === key && Date.now() - snapshot.at < LIGHT_SNAPSHOT_TTL_MS) {
      return snapshot.promise.then((list) => [...list]);
    }
    // Снимок ставится **до** `await`: параллельные вызовы получают тот же промис
    // (single-flight — один поход в хранилище вместо N).
    const promise = this._loadLight(filter);
    this._lightSnapshot = { key, at: Date.now(), promise };
    try {
      return await promise.then((list) => [...list]);
    } catch (err) {
      // Ошибку не запоминаем: следующая попытка читает хранилище заново.
      if (this._lightSnapshot?.promise === promise) this._lightSnapshot = null;
      throw err;
    }
  }

  /** Сама выборка (без снимка) — тело `_listLight`. */
  private async _loadLight(filter?: SessionListFilter): Promise<Session[]> {
    // ADR-089: `projectIds` — командная видимость (свои + сессии проектов-участий),
    // `userId` — только свои. Оба заданы — `projectIds` приоритетнее (он шире).
    // `ownerIds` — доп. id владельца (standalone: legacy-UUID профиля `local`,
    // нормализованный при чтении, ADR-089).
    if (filter?.projectIds) {
      return filterByUserScope(
        await this.store.listLight(),
        filter.userId ?? '',
        filter.projectIds,
        filter.ownerIds ?? [],
      );
    }
    if (filter?.userId) {
      return filterByUser(await this.store.listLight(), filter.userId, filter.ownerIds ?? []);
    }
    return this.store.listLight(filter);
  }

  /** Полная выборка (с историей) — только для экспорта/публикации. */
  private async _listFull(
    filter?: { projectId?: string; userId?: string; projectIds?: string[]; ownerIds?: string[] },
  ): Promise<Session[]> {
    if (filter?.projectIds) {
      return this.store.listForUserScope(filter.userId ?? '', filter.projectIds, filter.ownerIds);
    }
    if (filter?.userId) {
      return this.store.listForUser(filter.userId, filter.ownerIds);
    }
    return this.store.list(filter);
  }

  async listActiveSessions(options?: { includeArchived?: boolean }): Promise<Session[]> {
    // Лёгкая выборка: нужны только `status.blocked`/`currentStream` (без истории).
    const sessions = await this.listSessions(undefined, { ...options });
    return sessions.filter((s) => s.status.blocked || s.currentStream);
  }

  /**
   * ADR-089: архивирует сессию (идемпотентно). Уже архивированная или
   * отсутствующая — `null`. Успешный архив эмитит `session_end` (ADR-030).
   *
   * PROP-154 (Ф4): `updatedAt` **не двигается** (`touchUpdatedAt: false`):
   * архив — служебная метка, а не изменение содержимого. Иначе запись прыгала
   * бы наверх дерева сессий ровно в момент, когда её убрали из активных; то же
   * правило нужно автоархивации по TTL ({@link archiveExpired}) — там сессия
   * «оживала» бы в списках на каждом проходе сборщика.
   *
   * `options.archivedByProject` — сессию гасит каскад архивации проекта
   * (`sessions/project-archive.ts`): маркер `archivedByProject` позволяет
   * разархивации проекта поднять только каскадно погашенные сессии, а
   * заархивированные вручную оставить в архиве.
   */
  async archiveSession(
    sessionId: string,
    options?: { archivedByProject?: boolean },
  ): Promise<Session | null> {
    const archivedAt = nowISO();
    // Только метаданные: история/child-наборы не читаются и не перезаписываются
    // (параллельная дозапись сообщений не теряется).
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      if (meta.archivedAt) return false;
      meta.archivedAt = archivedAt;
      if (options?.archivedByProject) meta.archivedByProject = true;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (ok) => ok });
    if (!result.found || !result.value) return null;
    // ADR-102: `archived:true` отличает архив от удаления (мера `sessions_archived`).
    this._options.hooks?.emitAsync('session_end', {
      sessionId,
      archived: true,
      ...sessionAxes(result.session),
    });
    // Публичный контракт — полная сессия (как и раньше): читаем после записи.
    return this.store.load(sessionId);
  }

  /**
   * PROP-154 (Ф4): снимает архив сессии (идемпотентно). Не архивная — просто
   * возвращает свежую запись; сессии нет — `null`.
   *
   * `archivedByProject` снимается **вместе** с `archivedAt`: маркер описывает
   * только текущее каскадное состояние, а не историю («эту сессию когда-то
   * погасил архив проекта» не нужно — иначе следующая разархивация проекта
   * попыталась бы поднять сессию, которую человек заархивировал вручную уже
   * после).
   *
   * `touchUpdatedAt: false` — по той же причине, что и в {@link archiveSession}:
   * служебная метка не должна переставлять запись в дереве (`sort` по
   * `updatedAt`). Снятие архива — это возврат к прежнему состоянию, а не
   * изменение содержимого сессии.
   */
  async unarchiveSession(sessionId: string): Promise<Session | null> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      // `false` (PostgreSQL, `NOT NULL DEFAULT false`) и `undefined` (файловый
      // backend, legacy-запись) — одно и то же: «не каскадная».
      if (!meta.archivedAt && !meta.archivedByProject) return false;
      meta.archivedAt = undefined;
      meta.archivedByProject = undefined;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (ok) => ok });
    if (!result.found) return null;
    return this.store.load(sessionId);
  }

  /**
   * ADR-089: архивирует все ephemeral-сессии с истёкшим `expiresAt`
   * (`expiresAt <= now`, `archivedAt` не задан). Возвращает id архивированных.
   */
  async archiveExpired(now: Date = new Date()): Promise<string[]> {
    // Лёгкая выборка: нужны только `expiresAt`/`archivedAt`; архивация подгружает
    // сессию целиком (`archiveSession` → `store.load`), поэтому история не теряется.
    const sessions = await this.listSessions(undefined, { includeArchived: true });
    const archived: string[] = [];
    for (const session of sessions) {
      if (!session.expiresAt || session.archivedAt) continue;
      const expiresAt = Date.parse(session.expiresAt);
      if (Number.isNaN(expiresAt) || expiresAt > now.getTime()) continue;
      const result = await this.archiveSession(session.id);
      if (result) archived.push(session.id);
    }
    return archived;
  }

  /**
   * Полная запись сессии. ⚠️ Только create/import/replace (или полная замена
   * документа): снимок пишется целиком и может затереть параллельные точечные
   * изменения. Для поточечных правок — {@link mutateMeta}/{@link mutateHistory}/
   * {@link mutateMessage}.
   */
  async updateSession(session: Session): Promise<void> {
    session.updatedAt = nowISO();
    await this._storeSave(session);
  }

  /**
   * Полная запись переданного снимка сессии (без перечитывания).
   * ⚠️ Только create/import/replace — см. {@link updateSession}.
   */
  async saveSession(session: Session): Promise<void> {
    await this._storeSave(session);
  }

  /**
   * Захват блокировки сессии (`status.blocked`) — атомарная правка метаданных.
   * `updatedAt` не двигается (паритет с прежним поведением: захват блокировки
   * не «оживляет» сессию в списках).
   */
  async acquireLock(sessionId: string, processId: string): Promise<boolean> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      if (meta.status.blocked) return false;
      meta.status.blocked = processId;
      meta.status.blockedAt = nowISO();
      meta.status.blockedOwner = this.instanceId;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (ok) => ok });
    return result.found && result.value;
  }

  async releaseLock(sessionId: string, processId: string): Promise<boolean> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      if (meta.status.blocked !== processId) return false;
      meta.status.blocked = undefined;
      meta.status.blockedAt = undefined;
      meta.status.blockedOwner = undefined;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (ok) => ok });
    return result.found && result.value;
  }

  async forceReleaseLock(sessionId: string): Promise<boolean> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      meta.status.blocked = undefined;
      meta.status.blockedAt = undefined;
      meta.status.blockedOwner = undefined;
      return true;
    }, { touchUpdatedAt: false });
    return result.found && result.value;
  }

  async cleanupStaleLocks(timeoutMinutes = 15): Promise<string[]> {
    // ADR-089: архивированные сессии тоже могут держать устаревший lock — проходим все.
    // Лёгкая выборка: нужен только `status.blocked`/`blockedAt`.
    const sessions = await this.listSessions(undefined, { includeArchived: true });
    const stale: string[] = [];
    const now = new Date();

    for (const s of sessions) {
      if (!s.status.blocked) continue;
      if (!s.status.blockedAt) {
        stale.push(s.id);
        await this.forceReleaseLock(s.id);
        continue;
      }
      const blockedAt = new Date(s.status.blockedAt);
      if (now.getTime() - blockedAt.getTime() > timeoutMinutes * 60_000) {
        stale.push(s.id);
        await this.forceReleaseLock(s.id);
      }
    }
    return stale;
  }

  /**
   * Снять маркеры хода/блокировки, оставшиеся от прошлых процессов.
   *
   * Процесс, убитый при rolling update/рестарте, не успевает убрать
   * `currentStream`/`status.blocked` — процессор очереди такую сессию считает
   * занятой и не стартует, а UI вечно показывает активность. Маркер считается
   * чужим, если его `owner` (`currentStream.owner`/`status.blockedOwner`) не
   * совпадает с `instanceId` этого процесса; отсутствие owner — legacy-запись,
   * тоже чужая.
   *
   * Для каждой такой сессии: под `withLock` снимаются маркеры и состояния
   * отмены/ретрая, затем **вне лока** вызывается `recoverStreamingMessages`
   * (он сам берёт лок — вкладывать нельзя). Возвращаются прежние
   * `turnId`/`streamId` — для события `turn.finished` в UI.
   *
   * Живой ход своего процесса (owner === instanceId) не трогается.
   */
  async recoverInterruptedSessions(): Promise<Array<{
    sessionId: string;
    turnId?: string;
    streamId?: string;
    resumeMessage?: Message;
    pendingLeft: number;
  }>> {
    const sessions = await this.listSessions(undefined, { includeArchived: true });
    const recovered: Array<{
      sessionId: string;
      turnId?: string;
      streamId?: string;
      resumeMessage?: Message;
      pendingLeft: number;
    }> = [];

    for (const listed of sessions) {
      const streamStale = !!listed.currentStream && listed.currentStream.owner !== this.instanceId;
      // `blockedOwner` без `blocked` — тоже сирота: маркер сняли, владельца
      // забыли (сейчас чинится в местах снятия, старые записи — здесь).
      const blockedStale =
        (!!listed.status.blocked || !!listed.status.blockedOwner) &&
        listed.status.blockedOwner !== this.instanceId;
      if (!streamStale && !blockedStale) continue;

      // Снятие маркеров и выборка in-flight сообщения — атомарная правка
      // **метаданных** (история не читается и не перезаписывается: иначе
      // параллельная дозапись tool-сообщений терялась бы). `resumeMessage`
      // строится после мутации; user-копия в истории (fallback) читается
      // отдельно — это только чтение.
      //
      // Восстановление — best-effort (как и раньше): сессию могли удалить или
      // хранилище могло сбоить — пропускаем её, обход продолжается.
      const outcome = await (async () => {
        try {
          return await this._storeMutateMeta(listed.id, (meta) => {
            // Перепроверяем под локом порта: за время обхода список мог устареть,
            // а ход — смениться (в т.ч. на собственный).
            const staleStream = !!meta.currentStream
              && meta.currentStream.owner !== this.instanceId;
            const staleBlocked =
              (!!meta.status.blocked || !!meta.status.blockedOwner) &&
              meta.status.blockedOwner !== this.instanceId;
            if (!staleStream && !staleBlocked) {
              return {
                changed: false,
                ownLiveStream: !!meta.currentStream,
                pendingLeft: meta.pendingMessages.length,
              } as const;
            }

            const nextTurnId = staleStream ? meta.currentStream?.turnId : undefined;
            const nextStreamId = staleStream ? meta.currentStream?.streamId : undefined;
            if (staleStream) meta.currentStream = undefined;
            const ownLive = !!meta.currentStream;
            if (staleBlocked) {
              meta.status.blocked = undefined;
              meta.status.blockedAt = undefined;
              meta.status.blockedOwner = undefined;
            } else if (!meta.status.blocked) {
              // Блокировки нет — владелец не имеет смысла (например, сняли
              // маркер напрямую, не тронув `blockedOwner`).
              meta.status.blockedOwner = undefined;
            }
            meta.status.cancelRequested = undefined;
            meta.status.cancelRequestedAt = undefined;
            meta.retry = undefined;

            // In-flight сообщение прерванного хода: забираем из очереди (оно уже
            // взято в работу — в очереди ему не место). Если очередь его не
            // содержит, user-копию берём из истории **после** мутации (чтение).
            let source: Message | undefined;
            if (staleStream && nextStreamId) {
              const pendingIdx = meta.pendingMessages.findIndex(
                (m) => m.role === MessageRole.USER && m.metadata?.stream_id === nextStreamId,
              );
              if (pendingIdx >= 0) source = meta.pendingMessages.splice(pendingIdx, 1)[0];
            }

            return {
              changed: true,
              ownLiveStream: ownLive,
              pendingLeft: meta.pendingMessages.length,
              turnId: nextTurnId,
              streamId: nextStreamId,
              source,
            } as const;
          }, { shouldWrite: (v) => v.changed });
        } catch {
          return null;
        }
      })();

      if (!outcome || !outcome.found) continue;
      const { value } = outcome;
      if (!value.changed) continue;
      const { turnId, streamId } = value;
      let resumeMessage = value.source;
      // Fallback: user-копия уже материализована в истории (очередь её не
      // содержит). Процессор получит копию как `resumeMessage`; в историю
      // повторно она не пишется (Phase 1 дедуп по `stream_id`). Флаг `resumed` —
      // чтобы не эмитить `message_received`.
      if (!resumeMessage && streamId) {
        const snapshot = await this.store.load(listed.id);
        const found = snapshot
          ? [...snapshot.messages].reverse().find(
            (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
          )
          : undefined;
        if (found) resumeMessage = found;
      }
      if (resumeMessage) {
        resumeMessage = {
          ...resumeMessage,
          metadata: { ...(resumeMessage.metadata ?? {}), resumed: true },
        };
      }

      // Сообщения «живого стрима» помечаем прерванными только если своего
      // живого хода в сессии нет (иначе погасили бы его сегменты).
      if (!value.ownLiveStream) {
        await this.recoverStreamingMessages(listed.id);
      }
      recovered.push({
        sessionId: listed.id,
        ...(turnId ? { turnId } : {}),
        ...(streamId ? { streamId } : {}),
        ...(resumeMessage ? { resumeMessage } : {}),
        pendingLeft: value.pendingLeft,
      });
    }

    return recovered;
  }

  /**
   * Забрать из очереди первое сообщение, если оно **уже материализовано в
   * истории** — это in-flight ход, переживший рестарт.
   *
   * Сценарий: прошлый recovery уже снял `currentStream`/`blocked`, но исходное
   * сообщение осталось одновременно в истории и в `pendingMessages`. Обычный
   * автозапуск очереди обработал бы его как новую работу — без info-блока и без
   * `resumed`-метки (повторная материализация в историю/`message_received`).
   * Поэтому сообщение снимается из очереди и возвращается **копией** с
   * `metadata.resumed: true` — процессор обработает его как resume.
   *
   * Признак in-flight: первое pending-сообщение (роль `user`) совпадает с
   * user-сообщением истории по `id` либо по непустому `stream_id`. Нет
   * совпадения — это обычная очередь: `undefined`, `pendingMessages` не трогаем.
   * История и `queueStopped` не меняются; повторный вызов идемпотентен.
   */
  async takePendingInFlight(sessionId: string): Promise<Message | undefined> {
    // Признак in-flight требует истории (user-копия уже материализована):
    // читаем снимок **до** мутации, сама мутация — атомарная правка метаданных
    // (очередь), история не перезаписывается.
    const snapshot = await this.store.load(sessionId);
    if (!snapshot) throw new Error(`Session ${sessionId} not found`);
    const first = snapshot.pendingMessages[0];
    if (!first) return undefined;
    const streamId = first.metadata?.stream_id as string | undefined;
    const alreadyInHistory = snapshot.messages.some((m) => {
      if (m.role !== MessageRole.USER) return false;
      if (first.id && m.id === first.id) return true;
      return !!streamId && m.metadata?.stream_id === streamId;
    });
    if (!alreadyInHistory) return undefined;

    const result = await this._storeMutateMeta(sessionId, (meta) => {
      // Очередь могла измениться между чтением и мутацией: снимаем только тот
      // же первый элемент, иначе оставляем очередь как есть (идемпотентность).
      const head = meta.pendingMessages[0];
      if (!head) return undefined;
      const sameId = (first.id ?? '') !== '' && head.id === first.id;
      const sameStream = !!streamId && head.metadata?.stream_id === streamId;
      if (!sameId && !sameStream) return undefined;
      meta.pendingMessages.splice(0, 1);
      return head;
    }, { shouldWrite: (taken) => !!taken });
    if (!result.found || !result.value) return undefined;
    const taken = result.value;
    return {
      ...taken,
      metadata: { ...(taken.metadata ?? {}), resumed: true },
    };
  }

  /**
   * Забрать реплику **терминально упавшего** хода и вернуть её копию для
   * resume-пути (`metadata.resumed: true`) — основа действия «Повторить» в
   * плашке финальной ошибки.
   *
   * Зачем не повторная отправка реплики: после терминальной ошибки
   * `QueueProcessor` вычищает очередь (`_removeProcessed`), поэтому
   * «повторить провайдерский запрос» нечего. Повторная отправка текста новой
   * репликой — другой ход: история до неё остаётся, но все уже сделанные шаги
   * (и их tool-результаты) продолжают уходить модели только как «прошлое», а
   * отключённая упавшая реплика (`handleRetryLastFailed` прежней версии
   * ставил `disabled`) гасит **весь свой ход** (`suppressDisabledTurns`,
   * `engine/context/disabled-turns.ts`) — модель теряет шаги и повторяет
   * побочные эффекты инструментов. Resume того же хода продолжает работу с
   * точки обрыва: реплика уже материализована в истории, Phase 1 процессора
   * дедуплицирует её по `metadata.stream_id` (второй реплики не появляется).
   *
   * Условия (все обязательны, иначе `undefined` — повторять нечего):
   *  - durable-исход последнего хода — ошибка (`status.lastTurn.outcome ===
   *    'error'`);
   *  - причина повторяема: `provider_error`/`internal`/`empty` (сбой
   *    провайдера, сбой движка, пустой ответ) либо причина не записана
   *    (legacy-запись). Лимиты и отказы (`context_budget`, `steps_limit`,
   *    `output_limit`, `denied`, `stopped_by_user`) — `undefined`: повтор
   *    упрётся в тот же предел (паритет с таблицей `resumable` в
   *    `packages/ui/src/lib/stopReason.ts`);
   *  - в истории есть user-реплика хода: последняя, не являющаяся служебной
   *    без своего хода (`isNonTurnServiceUserMessage` — запись причины
   *    остановки ADR-150, вложение тула ADR-115, уведомление о переносе), с
   *    **непустым `metadata.stream_id`**. Требование жёсткое осознанно: Phase 1
   *    процессора дедуплицирует материализацию **только** по `stream_id`
   *    (`processor.ts`), поэтому реплика без него была бы записана в историю
   *    второй раз — дубль в ленте вместо продолжения хода.
   *
   * Что делает, кроме чтения:
   *  - снимает `disabled` с реплики (иначе resume обработал бы подавленный
   *    ход — `suppressDisabledTurns` вырезал бы его целиком); правка
   *    точечная (`mutateMessage`, ADR-144), на длинной сессии не переписывает
   *    историю.
   *
   * В `pendingMessages` копию **не** кладём. Durable-признак идущего хода
   * пишет сам процессор в Phase 1 (`status.blocked`/`blockedOwner` и
   * `currentStream`), а дедупликацию материализации держит `metadata.stream_id`
   * (Phase 1 не запишет реплику второй раз) — очередь для этого не нужна. Зато
   * копия в очереди была видна как **дубль**: `pending_messages`/`pending_count`
   * в DTO сессии (`server/serialize.ts`) и `queue.state` показывали уже
   * материализованную реплику всю длину хода — лишняя строка в `QueuePanel` и
   * +1 к бейджу. Падение в окне между ответом роута и Phase 1 при этом ничего
   * не теряет: `status.lastTurn.outcome === 'error'` остаётся, поэтому
   * «Повторить» доступен повторно (идемпотентно). Возобновление хода после
   * падения процесса берёт реплику из истории
   * (`recoverInterruptedSessions`, fallback по `stream_id`), очередь ему не
   * нужна.
   *
   * История в остальном не меняется (шаги, tool-результаты и durable-запись
   * `execution_stopped` остаются в контексте следующего вызова). Возвращает
   * копию с `metadata.resumed: true` либо `undefined`, если условий нет;
   * повторный вызов идемпотентен (условия не меняются, а очередь пуста —
   * второй ход не запускается).
   */
  async takeRetryableFailedTurn(sessionId: string): Promise<Message | undefined> {
    const snapshot = await this.store.load(sessionId);
    if (!snapshot) return undefined;

    // Условие (а): последний ход завершился ошибкой (durable `status.lastTurn`).
    const lastTurn = snapshot.status?.lastTurn;
    if (!lastTurn || lastTurn.outcome !== 'error') return undefined;
    // Условие (б): причина повторяема. Пустая/отсутствующая причина — legacy-
    // запись: считаем повторяемой (исход уже `error`, других данных нет).
    const reason = typeof lastTurn.reason === 'string' ? lastTurn.reason : '';
    if (reason !== '' && !RESUMABLE_TURN_ERROR_REASONS.has(reason)) return undefined;

    // Условие (в): последняя реплика хода, не служебная без своего хода, с
    // `stream_id` (ключ дедупликации материализации в Phase 1 процессора).
    let target: Message | undefined;
    for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
      const candidate = snapshot.messages[index]!;
      if (candidate.role !== MessageRole.USER) continue;
      if (isNonTurnServiceUserMessage(candidate)) continue;
      const candidateStream = candidate.metadata?.stream_id;
      if (typeof candidateStream !== 'string' || candidateStream === '') continue;
      target = candidate;
      break;
    }
    if (!target) return undefined;

    // Подавленный ход не продолжить: `suppressDisabledTurns` вырезал бы его
    // целиком. Флаг снимаем до запуска процессора — правка одного сообщения.
    let enabled = target.disabled !== true;
    if (!enabled && target.id) {
      const cleared = await this.mutateMessage(sessionId, target.id, (message) => {
        if (message.disabled !== true) return false;
        message.disabled = false;
        return true;
      }, { touchUpdatedAt: false });
      // Сессию/сообщение могли удалить между чтением и записью — resume-путь
      // вести некуда (копии в очереди нет, поэтому проверка нужна здесь).
      enabled = cleared.found ? cleared.value === true : false;
    }
    if (!enabled) return undefined;

    return {
      ...target,
      disabled: false,
      metadata: { ...(target.metadata ?? {}), resumed: true },
    };
  }

  /**
   * Забрать сообщения обычной очереди в историю (для дочерней сессии без
   * `QueueProcessor`): атомарно снимает до `limit` первых сообщений из
   * `pendingMessages`, добавляет их в историю (если копии ещё нет по `id` или
   * `metadata.stream_id`) и снимает `queueStopped`. `seq`/`ord` назначает порт.
   *
   * Зачем: у дочерней сессии процессора очереди нет — сообщение, доставленное
   * занятому ребёнку (`delivery: 'queue'`, ADR-149), лежит в
   * `pendingMessages` и ждёт. Дренаж забирает пачку в историю, чтобы ребёнок
   * мог продолжить ход (ADR-149).
   *
   * Возвращает сообщения, **снятые из очереди**. Сообщение, копия которого уже
   * есть в истории (тот же `id` или тот же `stream_id`), в историю повторно не
   * добавляется (иначе в ленте ребёнка будет дубль реплики), но из очереди
   * снимается — иначе оно висело бы в очереди вечно.
   */
  async takePendingMessages(sessionId: string, limit = 5): Promise<Message[]> {
    const max = Math.max(0, Math.floor(limit));
    const result = await this._storeMutateHistory(sessionId, (session) => {
      const taken = session.pendingMessages.splice(0, max);
      for (const message of taken) {
        const streamId = message.metadata?.stream_id as string | undefined;
        // Копия уже в истории (тот же id или тот же stream_id) — второй раз
        // не добавляем: иначе в ленте ребёнка будет дубль реплики.
        const alreadyInHistory = session.messages.some((existing) => {
          if (existing.role !== MessageRole.USER) return false;
          if (message.id && existing.id === message.id) return true;
          return !!streamId && existing.metadata?.stream_id === streamId;
        });
        if (alreadyInHistory) continue;
        // `seq`/`ord` назначает порт при записи (позиционный `seq`,
        // монотонный `ord` — ADR-118 §2).
        session.messages.push({ ...message, seq: 0 });
      }
      // Очередь снова обрабатывается — осознанная остановка снимается.
      session.status.queueStopped = undefined;
      session.status.queueStoppedAt = undefined;
      return taken;
    }, { shouldWrite: (messages) => messages.length > 0 });
    // Сессии нет (удалена) — доставлять нечего.
    if (!result.ok) return [];
    return result.value;
  }

  /**
   * Добавить сообщение в историю и вернуть **сессию с историей**.
   *
   * Запись — точечная (`SessionRepository.appendMessage`): `id`/`seq`/`origin`/
   * `ord` назначает порт (`ord` — монотонный счётчик сессии, ADR-118 §2).
   * Полный снимок истории не перезаписывается — параллельные дозаписи не
   * теряются.
   *
   * ADR-148 (этап 1): сам персист точечный, но **чтение после записи — полная
   * сессия** (`store.load`), поэтому метод дорог линейно по длине истории.
   * Оставлять его допустимо только там, где вызывающему действительно нужен
   * объект сессии целиком или её **очередь**: payload `session.updated`
   * (`serializeSession` кладёт `pending_messages`/`pending_count`), индекс
   * записи из длины истории. Новым путям записи нужен {@link appendMessage}
   * (возвращает сохранённое сообщение с выданными `seq`/`ord`), а метаданным
   * без истории — {@link getSessionMeta}.
   */
  async addMessage(sessionId: string, message: Message): Promise<Session | null> {
    if (!message.id) message.id = generateId();
    sanitizeMessageNullBytes(message);
    const saved = await this._storeAppendMessage(sessionId, message);
    if (!saved) throw new Error(`Session ${sessionId} not found`);
    // ADR-102: точка персиста сообщения — инкремент `activity`
    // (`messages_assistant`/`messages_tool`); пользовательские сообщения
    // персистит `QueueProcessor` (своя точка записи). Скрытые промежуточные
    // assistant-сообщения tool-chain не считаем (паритет с `computeSessionStats`).
    // Запись best-effort: рекордер не пробрасывает ошибки и не блокирует сохранение.
    const measure =
      saved.metadata?.tool_chain === true ? null : activityMeasureForMessage(saved.role);
    if (measure) {
      void this._recordAppendActivity(sessionId, measure);
    }
    // Публичный контракт — сессия с историей (как и раньше): читаем после записи.
    return this.store.load(sessionId);
  }

  /**
   * ADR-096: точечная дозапись сообщения (без чтения/перезаписи всей истории).
   * `id`/`seq`/`origin` назначает порт (`SessionRepository.appendMessage`),
   * здесь — NUL-санитайзинг и best-effort аналитика (та же, что в `addMessage`).
   *
   * ADR-118: `ord` (монотонный счётчик сессии) тоже выдаёт порт — в момент
   * материализации записи в историю; ранее выданные значения не
   * перенумеровываются.
   *
   * Семантика отсутствия сессии — как у {@link addMessage}: **ошибка**, а не
   * тихий no-op (порт отдаёт `null`, здесь он превращается в исключение).
   * Исторически на этих путях (`persistence`, `stop-record`, `pipelines/exits`)
   * вызывался `addMessage`, и потеря сессии посреди хода не должна
   * маскироваться под успешную запись. Путям, для которых исчезновение сессии
   * — ожидаемое состояние (черновик стрима, доставка из очереди), нужен
   * явный `catch` (см. вызовы), а не изменение этого контракта.
   */
  async appendMessage(sessionId: string, message: Message): Promise<Message> {
    sanitizeMessageNullBytes(message);
    const saved = await this._storeAppendMessage(sessionId, message);
    if (!saved) throw new Error(`Session ${sessionId} not found`);

    // Черновик частичного стрима (`metadata.streaming`) — промежуточный:
    // активность запишет финальный `updateMessage(..., { recordActivity: true })`
    // (или сообщение останется прерванным). Иначе один и тот же ответ
    // посчитался бы дважды — при создании черновика и при его финализации.
    const measure =
      saved.metadata?.tool_chain === true || saved.metadata?.streaming === true
        ? null
        : activityMeasureForMessage(saved.role);
    if (measure) {
      void this._recordAppendActivity(sessionId, measure);
    }
    return saved;
  }

  /**
   * Метаданные сессии **без истории** (порт `SessionRepository.loadMeta`):
   * `messages`/`checkpoints`/`references`/`stickyNotes` пусты, child-таблицы не
   * читаются, **очередь сохраняется** (`pendingMessages`/`steerInbox` — колонки
   * самой записи сессии).
   *
   * ADR-148 (этапы 1–2): замена `getSession` там, где объект сессии нужен ради
   * сводки (payload `session.updated` → `serializeSession` с
   * `SUMMARY_SERIALIZE_OPTS`), очереди (`pending_messages`/`pending_count` в
   * DTO, `/status`) или атрибутов доступа (guard/`projectId`): история по
   * проводу не едет, читать её незачем. Стоимость — одна выборка записи
   * сессии, а не O(длины истории).
   *
   * Фоллбек для backend'ов без `loadMeta` (внешние/remote реализации порта):
   * полная загрузка документа с вырезанной историей — поведение то же, цена
   * прежняя (движок миграции реализаций — отдельная задача ADR-148 этап 4).
   *
   * Сессии нет — `null` (чтение, а не запись: исключения нет).
   */
  async getSessionMeta(sessionId: string): Promise<Session | null> {
    if (this.store.loadMeta) return this.store.loadMeta(sessionId);
    const session = await this.store.load(sessionId);
    return session
      ? { ...session, messages: [], checkpoints: [], references: [], stickyNotes: [] }
      : null;
  }

  /**
   * Child-наборы сессии — `references`/`stickyNotes` — без истории (ADR-148
   * этап 5): порт `SessionRepository.loadExtras` (в PostgreSQL — две малые
   * выборки по child-таблицам), иначе — фоллбек на полную загрузку документа и
   * вырезание этих наборов.
   *
   * Нужно путям, у которых в DTO есть ссылки или заметки, а история — нет:
   * сводка сессии (`GET /sessions/:id`), список заметок и ответы их мутаций.
   * `references`/`stickyNotes` в `loadMeta` не входят (в SQL это child-таблицы).
   *
   * `null` — сессии нет (роут отвечает 404).
   */
  async getSessionExtras(sessionId: string): Promise<SessionExtras | null> {
    if (this.store.loadExtras) return this.store.loadExtras(sessionId);
    const session = await this.store.load(sessionId);
    if (!session) return null;
    return { references: session.references ?? [], stickyNotes: session.stickyNotes ?? [] };
  }

  /**
   * Страница истории сообщений **без загрузки всего документа** (ADR-148
   * этап 2): порт `SessionRepository.getMessagesPage` (в PostgreSQL — `SELECT …
   * WHERE session_id ORDER BY seq DESC LIMIT n`), иначе — фоллбек на полную
   * загрузку и нарезку в памяти (`selectMessagePage`, файловая/in-memory
   * реализации и remote без страничного метода).
   *
   * Семантика страницы (`messages`/`hasMore`/`nextBefore`/`startIndex`) в обоих
   * путях одна — это контракт DTO `GET /sessions/:id/messages` (ADR-118 §4),
   * поэтому клиент не различает backend'ы.
   *
   * Сессии нет — `null` (роут отвечает 404).
   */
  async getMessagesPage(
    sessionId: string,
    opts: MessagesPageOptions,
  ): Promise<MessagesPage | null> {
    if (this.store.getMessagesPage) {
      return this.store.getMessagesPage(sessionId, opts);
    }
    const session = await this.store.load(sessionId);
    if (!session) return null;
    return selectMessagePage(session.messages, opts.limit, opts.before);
  }

  /**
   * Поиск по истории сессии (серверный, on-demand, без индекса): порт
   * `SessionRepository.searchMessages` (в PostgreSQL — SQL по `messages`),
   * иначе — фоллбек на полную загрузку и тот же чистый поиск в памяти
   * (`searchMessagesInList`).
   *
   * `null` — сессии нет (роут отвечает 404).
   */
  async searchMessages(
    sessionId: string,
    opts: MessageSearchOptions,
  ): Promise<MessageSearchPage | null> {
    if (this.store.searchMessages) return this.store.searchMessages(sessionId, opts);
    const session = await this.store.load(sessionId);
    if (!session) return null;
    return searchMessagesInList(session.messages, normalizeSearchQuery(opts.query), opts);
  }

  /**
   * Сообщение по доменному `id` **без загрузки документа** (ADR-148 этап 4):
   * порт `SessionRepository.getMessageById` (в PostgreSQL — одна строка
   * `messages`), иначе — фоллбек на полную загрузку и поиск в памяти.
   *
   * `null` — сообщения (или сессии) нет; `id` не уникален в пределах сессии
   * (legacy-дубликаты) — возвращается первое вхождение в порядке истории, как в
   * обоих путях.
   */
  async getMessageById(sessionId: string, messageId: string): Promise<Message | null> {
    if (this.store.getMessageById) return this.store.getMessageById(sessionId, messageId);
    const session = await this.store.load(sessionId);
    if (!session) return null;
    return findMessageById(session.messages, messageId);
  }

  /**
   * Число сообщений истории **без загрузки документа** (ADR-148 этап 4): порт
   * `SessionRepository.countMessages` (`COUNT(*)`), иначе — фоллбек на полную
   * загрузку и `messages.length`.
   *
   * Счётчика в метаданных нет сознательно: он дрейфует при диффной записи
   * истории (ADR-148 этап 1) и требует миграции на каждом пути записи.
   * `null` — сессии нет (пустая история — `0`).
   */
  async countMessages(sessionId: string): Promise<number | null> {
    if (this.store.countMessages) return this.store.countMessages(sessionId);
    const session = await this.store.load(sessionId);
    return session ? session.messages.length : null;
  }

  /**
   * Суммарный размер медиа-вложений истории (ADR-115: квота
   * `maxBytesPerSession`) **без загрузки документа** (ADR-148 этап 4): порт
   * `SessionRepository.sumMediaBytes` (агрегат по jsonb), иначе — фоллбек на
   * полную загрузку и суммирование в памяти (`message-facts.ts`).
   *
   * `null` — сессии нет.
   */
  async sumMediaBytes(sessionId: string): Promise<number | null> {
    if (this.store.sumMediaBytes) return this.store.sumMediaBytes(sessionId);
    const session = await this.store.load(sessionId);
    return session ? sumMediaBytesOfMessages(session.messages) : null;
  }

  /**
   * Хвост истории — последние `n` сообщений в порядке истории (ADR-148 этап 4):
   * порт `SessionRepository.getMessagesTail` (`ORDER BY seq DESC LIMIT n`),
   * иначе — фоллбек на полную загрузку и срез в памяти (`selectMessagesTail`).
   *
   * `n` нормализуется общим правилом порта (`resolveMessagesTailLimit`):
   * `<= 0`/нечисловое — пустой хвост, выше потолка — потолок. `null` — сессии
   * нет.
   */
  async getMessagesTail(sessionId: string, n: number): Promise<Message[] | null> {
    if (this.store.getMessagesTail) return this.store.getMessagesTail(sessionId, n);
    const session = await this.store.load(sessionId);
    return session ? selectMessagesTail(session.messages, n) : null;
  }

  /**
   * ADR-096: точечное обновление существующего сообщения (без перезаписи
   * истории). По умолчанию аналитика не инкрементируется — нового сообщения
   * нет. `recordActivity` нужен финализации черновика частичного стрима
   * (шаг 2б): само сообщение уже создано `appendMessage` (там активность не
   * писалась), поэтому финальный `updateMessage` — единственная точка учёта.
   *
   * ADR-118: `ord` исходного сообщения сохраняется — он иммутабелен после
   * выдачи (перебить его обновлением нельзя).
   */
  async updateMessage(
    sessionId: string,
    message: Message,
    opts?: { recordActivity?: boolean },
  ): Promise<Message | null> {
    sanitizeMessageNullBytes(message);
    const saved = await this._storeUpdateMessage(sessionId, message);
    if (!saved) return null;

    if (opts?.recordActivity && saved.metadata?.tool_chain !== true) {
      const measure = activityMeasureForMessage(saved.role);
      if (measure) {
        void this._recordAppendActivity(sessionId, measure);
      }
    }
    return saved;
  }

  /**
   * Атомарная правка **метаданных** сессии (порт `SessionRepository.mutateMeta`):
   * чтение → синхронный мутатор → запись под одним локом хранилища. История и
   * child-наборы не читаются и не перезаписываются — параллельная дозапись
   * сообщений (`appendMessage`) не теряется.
   *
   * Для поточечных изменений использовать этот метод (или
   * {@link mutateHistory}/{@link mutateMessage}), а не `saveSession`: полная
   * запись снимка допустима только для create/import/replace.
   */
  async mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>> {
    return this._storeMutateMeta(sessionId, mutator, opts);
  }

  /**
   * Атомарная правка **истории** целиком: свежий документ читается под локом,
   * `seq` нормализуется позиционно, `ord` не перенумеровывается. Для поточечной
   * правки сообщения — {@link mutateMessage}.
   */
  async mutateHistory<T>(
    sessionId: string,
    mutator: (session: Session) => T,
    opts?: MutateHistoryOptions<T>,
  ): Promise<MutateHistoryResult<T>> {
    return this._storeMutateHistory(sessionId, mutator, opts);
  }

  /**
   * Атомарная правка одного сообщения по `id` (порт
   * `SessionRepository.mutateMessage`): `id`/`seq`/`createdAt`/`ord`
   * иммутабельны, поздняя запись черновика не «воскрешает» закрытый шаг.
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
    return this._storeMutateMessage(sessionId, messageId, mutator, opts);
  }

  /**
   * Шаг 2б: восстановление сообщений, «зависших» после падения/рестарта.
   *
   * - `metadata.streaming === true` → `streaming:false`, `interrupted:true`,
   *   `metadata.status='error'` (частичный текст остаётся в истории);
   * - сообщение-черновик (`status==='streaming'` либо `metadata.streaming`)
   *   получает **терминальный** `status`: `completed`, если у каждого вызова
   *   есть последующее tool-сообщение, иначе `cancelled` (см.
   *   `terminalStatusForStep`); уже терминальный статус не перетирается;
   * - assistant с `toolCalls`, для которого хотя бы у одного `id` нет
   *   последующего tool-сообщения с этим `toolCallId`, помечается
   *   `disabled:true` + `metadata.repaired='orphan_tool_calls'` (ADR-144) —
   *   `sessionMessagesToLlm` не отдаст провайдеру assistant(tool_calls) без
   *   пары (осиротевшие tool-сообщения он и так превращает в user-текст).
   *   `metadata.interrupted` здесь **не** ставится: шаг не прерывался, у него
   *   разорвана цепочка вызовов (иначе UI показывал бы ложное «Прервано»).
   *   Историческая запись с прежним маркером (`disabled` + `interrupted` +
   *   осиротевшие вызовы) ретро-переклассифицируется в `repaired` — ветка
   *   реального interrupt `toolCalls` не сохраняет, поэтому маркер там ложный.
   *
   * Запись — одна, под `withLock`, и только если что-то изменилось.
   * Возвращает число исправленных сообщений.
   */
  async recoverStreamingMessages(sessionId: string): Promise<number> {
    // Правка истории — только при реальных изменениях (`shouldWrite`): проход
    // идемпотентен и не должен «оживлять» сессию/перезаписывать историю впустую.
    const result = await this._storeMutateHistory(sessionId, (session) => {
      let changed = 0;

      for (let i = 0; i < session.messages.length; i++) {
        const message = session.messages[i]!;
        const isDraft = message.metadata?.streaming === true || message.status === 'streaming';
        if (!isDraft) continue;
        let touched = false;
        if (message.metadata?.streaming === true) {
          message.metadata = {
            ...message.metadata,
            streaming: false,
            interrupted: true,
            status: 'error',
          };
          touched = true;
        }
        // `message.status` — то, что читает UI (индикатор хода): без
        // терминального статуса запись выглядит «живой» бесконечно.
        if (!isTerminalMessageStatus(message.status)) {
          message.status = terminalStatusForStep(session.messages, i);
          touched = true;
        }
        if (touched) changed++;
      }

      for (let i = 0; i < session.messages.length; i++) {
        const message = session.messages[i]!;
        if (message.role !== MessageRole.ASSISTANT || !message.toolCalls || message.toolCalls.length === 0) {
          continue;
        }
        const callIds = message.toolCalls
          .map((call) => (typeof call.id === 'string' ? call.id : null))
          .filter((id): id is string => id !== null);
        if (callIds.length === 0) continue;

        // Пары ищем только среди последующих tool-сообщений: tool обязан идти
        // после своего assistant(tool_calls) в OpenAI-совместимой истории.
        const laterToolIds = laterToolMessageIds(session.messages, i);

        const hasOrphan = callIds.some((id) => !laterToolIds.has(id));
        if (!hasOrphan) continue;

        // Идемпотентность: повторный проход не пишет, если маркер уже стоит
        // и ложного «Прервано» нет.
        const repaired = message.metadata?.[MESSAGE_REPAIRED_METADATA_KEY] === ORPHAN_TOOL_CALLS_REPAIRED;
        const hadInterrupted = message.metadata?.interrupted === true;
        if (message.disabled === true && repaired && !hadInterrupted) continue;

        const metadata: Record<string, unknown> = {
          ...(message.metadata ?? {}),
          [MESSAGE_REPAIRED_METADATA_KEY]: ORPHAN_TOOL_CALLS_REPAIRED,
        };
        // Ретро-переклассификация исторической записи: шаг не прерывался —
        // у него разорвана цепочка tool-вызовов (реальный interrupt `toolCalls`
        // не сохраняет), поэтому маркер «Прервано» снимается.
        delete metadata.interrupted;
        message.disabled = true;
        message.metadata = metadata;
        changed++;
      }

      return changed;
    }, { shouldWrite: (changed) => changed > 0 });
    if (!result.ok) {
      if (result.reason === 'not_found') throw new Error(`Session ${sessionId} not found`);
      return 0;
    }
    return result.value;
  }

  /**
   * Безопасный ремонт «застрявших» шагов **при чтении** истории.
   *
   * Зачем: после гонки (рестарт/смена процесса/неудачная финализация) в
   * истории может остаться assistant-сообщение с `status: 'streaming'` (или
   * `metadata.streaming === true`), хотя хода давно нет; UI принимает такую
   * запись за живой ход (индикатор «идёт», кнопка «Стоп», лента «прилипает»
   * к концу).
   *
   * Почему это безопасно:
   * - при наличии `currentStream` метод **ничего не делает** — шаг может быть
   *   ещё живым (чужие маркеры разбирает `recoverInterruptedSessions`);
   * - статус выставляется только если он не терминальный (уже
   *   `completed`/`cancelled`/`error` не перетираются);
   * - метод идемпотентен и пишет сессию **только при изменениях**;
   * - в отличие от `recoverStreamingMessages` он не помечает `disabled`
   *   осиротевшие `tool_calls` и не трогает `metadata.status`: ремонт идёт в
   *   тёплом состоянии (чтение истории), а не после stale lock.
   */
  async repairStaleStreamingMessages(
    sessionId: string,
  ): Promise<{ changed: number; session: Session | null }> {
    // Правка истории, запись — только при изменениях (`shouldWrite`): ремонт
    // идемпотентен и не перезаписывает историю при чтении впустую.
    const result = await this._storeMutateHistory(sessionId, (session) => {
      // Активный шаг (любой owner, в т.ч. чужой) — не наш случай.
      if (session.currentStream) return { changed: 0, skip: true };

      let changed = 0;
      for (let i = 0; i < session.messages.length; i++) {
        const message = session.messages[i]!;
        if (message.role !== MessageRole.ASSISTANT) continue;
        const isDraft = message.status === 'streaming' || message.metadata?.streaming === true;
        if (!isDraft) continue;

        let touched = false;
        if (!isTerminalMessageStatus(message.status)) {
          // Шаг не финализирован: терминальный статус по наличию пар
          // tool-вызовов + снятый признак стрима.
          message.status = terminalStatusForStep(session.messages, i);
          message.metadata = { ...(message.metadata ?? {}), streaming: false, interrupted: true };
          touched = true;
        } else if (message.metadata?.streaming === true) {
          // Статус уже терминальный — не перетираем, но признак «стрим»
          // снимаем (иначе UI и хук чтения видят живой шаг).
          message.metadata = { ...message.metadata, streaming: false, interrupted: true };
          touched = true;
        }
        if (touched) changed++;
      }

      return { changed, skip: false };
    }, { shouldWrite: (value) => !value.skip && value.changed > 0 });
    if (!result.ok) {
      if (result.reason === 'not_found') throw new Error(`Session ${sessionId} not found`);
      return { changed: 0, session: null };
    }
    // Публичный контракт — сессия после ремонта (или текущая, если нечего менять).
    return { changed: result.value.changed, session: await this.store.load(sessionId) };
  }

  /**
   * ADR-102: `activity` для дозаписанного сообщения. Оси `user`/`project`
   * берутся из **метаданных** сессии (`loadLight`), а не из полной истории:
   * запись остаётся дешёвой и best-effort — ошибки чтения/рекордера не всплывают.
   */
  private async _recordAppendActivity(sessionId: string, measure: ActivityMeasure): Promise<void> {
    const analytics = this._options.analytics;
    if (!analytics) return;
    try {
      const meta = await this.store.loadLight(sessionId);
      await analytics.recordActivity(measure, sessionAxes(meta));
    } catch {
      // best-effort: аналитика не должна ломать персист сообщения
    }
  }

  async addPendingMessage(
    sessionId: string,
    message: Message,
    maxPending = 5,
    options?: {
      /**
       * Снимать `queueStopped` при постановке (по умолчанию — да для нового
       * пользовательского ввода). Возврат сообщений в очередь
       * (`requeueMessages`) флаг не снимает: остановка была осознанной.
       */
      clearQueueStopped?: boolean;
      /**
       * Вставить сообщение в **начало** очереди (приоритетная доставка).
       *
       * По умолчанию сообщение ставится в конец `pendingMessages` (FIFO) — так
       * обрабатывается пользовательский ввод: реплики человека читаются в
       * порядке отправки. `atFront` — для уведомлений о завершении фоновых
       * прогонов (ADR-111/ADR-113): это результат уже выполненной работы, он
       * не должен ждать, пока разберут очередь реплик человека.
       */
      atFront?: boolean;
    },
  ): Promise<Session | null> {
    if (!message.id) message.id = generateId();
    if (!message.origin) message.origin = 'local';
    if (!message.parts || message.parts.length === 0) {
      message.parts = [makeTextPart(message.content)];
    }
    sanitizeMessageNullBytes(message);

    // Очередь — часть метаданных: атомарная правка без чтения/перезаписи истории.
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      if (meta.pendingMessages.length >= maxPending) return false;
      // Приоритетная доставка (уведомление о завершении фонового прогона) —
      // в начало; пользовательский ввод — в конец (FIFO), как раньше.
      meta.pendingMessages = options?.atFront
        ? [message, ...meta.pendingMessages]
        : [...meta.pendingMessages, message];
      // Новый пользовательский ввод возобновляет осознанно остановленную
      // обработку (Stop/stall): очередь снова живёт.
      if (options?.clearQueueStopped !== false && message.role === MessageRole.USER) {
        meta.status.queueStopped = undefined;
        meta.status.queueStoppedAt = undefined;
      }
      return true;
    }, { shouldWrite: (ok) => ok });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
    if (!result.value) return null;
    // Публичный контракт — сессия (вызывающие читают очередь/настройки).
    return this.store.load(sessionId);
  }

  /**
   * ADR-104: поставить сообщение в очередь инъекций (`steerInbox`) — отправка
   * во время активного хода (`mode: 'steer'`). Очередь отдельна от
   * `pendingMessages`: её вычитывает оркестратор на границе шага.
   *
   * `accepted: false` — превышен лимит инъекций на ход (`maxInjections`).
   *
   * `options.fromPending` — **атомарный перенос** из обычной очереди
   * (`pendingMessages`) в очередь инъекций: проверка лимита, снятие из очереди,
   * снятие user-копии из истории и постановка в `steerInbox` выполняются под
   * **одним** локом сессии. Так сообщение не остаётся «в двух местах»
   * (обработчик очереди мог бы подхватить его как обычное сообщение) и не
   * пропадает: при отказе по лимиту очередь не меняется вовсе.
   */
  async enqueueSteerMessage(
    sessionId: string,
    message: Message,
    maxInjections = MAX_STEER_INJECTIONS_PER_TURN,
    options?: {
      /** Перенос из `pendingMessages` (снять из очереди и из истории). */
      fromPending?: boolean;
      /** id активного стрима — его user-копию в истории не снимаем. */
      activeStreamId?: string;
    },
  ): Promise<{ accepted: boolean; pending: number; reason?: 'limit' | 'not_found' }> {
    if (!message.id) message.id = generateId();
    if (!message.origin) message.origin = 'local';
    if (!message.parts || message.parts.length === 0) {
      message.parts = [makeTextPart(message.content)];
    }
    sanitizeMessageNullBytes(message);

    // Без переноса из очереди меняются только метаданные (inbox/статус) —
    // история не читается и не перезаписывается.
    if (!options?.fromPending) {
      const result = await this._storeMutateMeta(sessionId, (meta) => {
        const inbox = meta.steerInbox ?? [];
        if (inbox.length >= maxInjections) {
          return { accepted: false as const, pending: inbox.length, reason: 'limit' as const };
        }
        meta.steerInbox = [...inbox, message];
        // Вмешательство пользователя — новая работа: осознанная остановка
        // обработки снимается.
        meta.status.queueStopped = undefined;
        meta.status.queueStoppedAt = undefined;
        return { accepted: true as const, pending: inbox.length + 1 };
      }, { shouldWrite: (r) => r.accepted });
      if (!result.found) throw new Error(`Session ${sessionId} not found`);
      return result.value;
    }

    // Перенос из `pendingMessages` требует удаления user-копии из **истории** —
    // это правка истории: одна атомарная операция (проверка лимита, снятие из
    // очереди, снятие копии из истории, постановка в `steerInbox`).
    const result = await this._storeMutateHistory(sessionId, (session) => {
      const inbox = session.steerInbox ?? [];
      if (inbox.length >= maxInjections) {
        return { accepted: false as const, pending: inbox.length, reason: 'limit' as const };
      }
      // Сообщения нет в обычной очереди (уже отправлено «в разрыв» или
      // исчезло) — принимать нечего: очередь и история не трогаются.
      const idx = session.pendingMessages.findIndex(
        (m) => (message.id ? m.id === message.id : m === message),
      );
      if (idx < 0) {
        return { accepted: false as const, pending: inbox.length, reason: 'not_found' as const };
      }
      session.pendingMessages.splice(idx, 1);
      // User-копия из истории (по `stream_id`) — активный стрим не трогаем
      // (как в `/return`): иначе после инъекции был бы дубль реплики.
      const sid = message.metadata?.stream_id as string | undefined;
      if (sid && sid !== options.activeStreamId) {
        session.messages = session.messages.filter((m) => {
          if (m.role !== MessageRole.USER) return true;
          const copySid = m.metadata?.stream_id as string | undefined;
          if (!copySid) return true;
          return copySid !== sid;
        });
      }
      session.steerInbox = [...inbox, message];
      session.status.queueStopped = undefined;
      session.status.queueStoppedAt = undefined;
      return { accepted: true as const, pending: inbox.length + 1 };
    }, { shouldWrite: (value) => value.accepted });
    if (!result.ok) throw new Error(`Session ${sessionId} not found`);
    return result.value;
  }

  /**
   * ADR-104: забрать сообщения инъекций из очереди для вплетения в
   * текущий ход. Забираются не больше `maxInjections` — остальные возвращаются
   * как `dropped` (лимит инъекций на ход; вызывающий публикует `steer.dropped`).
   *
   * Этап 3: порядок применения — сначала класс `interrupt` (прерывание
   * генерации), затем `steer`; внутри класса — FIFO (порядок постановки).
   */
  async takeSteerMessages(
    sessionId: string,
    maxInjections = MAX_STEER_INJECTIONS_PER_TURN,
  ): Promise<{ messages: Message[]; dropped: Message[] }> {
    // Очередь инъекций — метаданные: история не перезаписывается.
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      const inbox = meta.steerInbox ?? [];
      if (inbox.length === 0) return { messages: [] as Message[], dropped: [] as Message[] };
      const limit = Math.max(0, maxInjections);
      const ordered = orderSteerInjections(inbox);
      const messages = ordered.slice(0, limit);
      const dropped = ordered.slice(limit);
      meta.steerInbox = [];
      return { messages, dropped };
    }, { shouldWrite: (r) => r.messages.length + r.dropped.length > 0 });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
    return result.value;
  }

  /**
   * ADR-104 (решение 2026-10-28): снять очередь инъекций целиком.
   *
   * Очередь вычитывается только на границе шага, поэтому при «Стоп» и в конце
   * хода оставшиеся сообщения иначе применились бы в начале следующего хода.
   * Возвращает снятые сообщения (пустая очередь — `[]`); в историю они не
   * попадают — о снятии сообщает `steer.dropped`.
   */
  async clearSteerInbox(sessionId: string): Promise<Message[]> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      const inbox = meta.steerInbox ?? [];
      if (inbox.length === 0) return [] as Message[];
      meta.steerInbox = [];
      return inbox;
    }, { shouldWrite: (msgs) => msgs.length > 0 });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
    return result.value;
  }

  /**
   * Создать контрольную точку истории.
   *
   * Запись — атомарная мутация истории (свежий документ под локом порта:
   * параллельная дозапись сообщения не теряется). `updatedAt` двигается
   * (паритет с прежним `save` после `nowISO()`).
   */
  async createCheckpoint(sessionId: string): Promise<Session | null> {
    const result = await this._storeMutateHistory(sessionId, (session) => {
      const checkpoint: Checkpoint = {
        id: generateId(),
        sessionId: session.id,
        messages: JSON.parse(JSON.stringify(session.messages)),
        createdAt: nowISO(),
      };
      session.checkpoints.push(checkpoint);
      return checkpoint;
    });
    if (!result.ok) return null;
    return this.store.load(sessionId);
  }

  /**
   * Восстановить историю из контрольной точки.
   *
   * `seq` нормализуется позиционно портом, `ord` (монотонный счётчик сессии)
   * **не** перенумеровывается. `updatedAt` двигается (паритет с прежним `save`).
   */
  async restoreCheckpoint(sessionId: string, checkpointId: string): Promise<Session | null> {
    const result = await this._storeMutateHistory(sessionId, (session) => {
      const checkpoint = session.checkpoints.find((c) => c.id === checkpointId);
      if (!checkpoint) throw new Error(`Checkpoint ${checkpointId} not found`);
      session.messages = JSON.parse(JSON.stringify(checkpoint.messages));
    });
    if (!result.ok) return null;
    return this.store.load(sessionId);
  }

  /**
   * Переименовать сессию (метаданные, атомарно; история не перезаписывается).
   * Публичный контракт — сессия после правки.
   */
  async renameSession(sessionId: string, title: string): Promise<Session | null> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      meta.title = title;
    });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
    return this.store.load(sessionId);
  }

  /**
   * Переименовать сессию **только если** заголовок ещё дефолтный
   * (`isDefaultTitle`) — авто-заголовок не перетирает заголовок, заданный
   * пользователем. Проверка и запись — в одном мутаторе под локом порта (гонка
   * двух ходов не должна затереть чужое имя). Возвращает обновлённую сессию;
   * `null` — имя уже задано (или сессии нет).
   */
  async renameSessionIfDefault(sessionId: string, title: string): Promise<Session | null> {
    const result = await this._storeMutateMeta(sessionId, (meta) => {
      if (!isDefaultTitle(meta.title)) return false;
      meta.title = title;
      return true;
    }, { shouldWrite: (ok) => ok });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
    if (!result.value) return null;
    return this.store.load(sessionId);
  }

  /**
   * Дочерние сессии. `options.light` — метаданные без истории (нужны только
   * `id`/`title`/`parentId`): оптимизация для дерева (`getSessionTree`) и
   * fork (уникализация title). По умолчанию — полная сессия (роут
   * `GET /:id/children` и CLI `children` сериализуют/считают сообщения).
   */
  async getChildren(parentId: string, options?: { light?: boolean }): Promise<Session[]> {
    return options?.light === true
      ? this.store.listLight({ parentId })
      : this.store.list({ parentId });
  }

  async getSessionTree(rootId: string): Promise<SessionTree> {
    const root = await this.getSession(rootId);
    // Дети нужны только для рекурсии по `id`; сами сессии загружаются `getSession`.
    const children = await this.getChildren(rootId, { light: true });
    const childTrees = await Promise.all(
      children.map((c) => this.getSessionTree(c.id)),
    );
    return { session: root, children: childTrees };
  }

  async addReference(
    targetSessionId: string,
    sourceSessionId: string,
    options: { label?: string; messageRange?: [number, number]; autoSummarize?: boolean; position?: 'after' | 'before' },
  ): Promise<SessionReference> {
    // Источник читается до мутации: мутатор порта строго синхронный.
    const source = await this.getSession(sourceSessionId);
    if (!source) throw new Error(`Source session ${sourceSessionId} not found`);

    const range: [number, number] = options.messageRange || [1, source.messages.length];
    const label = options.label || source.title || sm('session.reference_label');

    let autoSummary: string | undefined;
    if (options.autoSummarize && range[0] <= range[1]) {
      const msgsInRange = source.messages
        .filter((m: Message) => m.seq >= range[0] && m.seq <= range[1] && !m.hidden && !m.disabled);
      autoSummary = msgsInRange
        .map((m: Message) => `[${m.role}]: ${m.content.slice(0, 200)}${m.content.length > 200 ? '...' : ''}`)
        .join(' | ');
    }

    const ref: SessionReference = {
      type: 'session_reference',
      sessionId: sourceSessionId,
      label,
      messageRange: range,
      autoSummary,
      createdAt: nowISO(),
    };

    // Правка истории и списка ссылок — одна атомарная мутация (свежий документ
    // под локом порта: параллельная дозапись сообщения не теряется).
    const result = await this._storeMutateHistory(targetSessionId, (target) => {
      if (!target.references) target.references = [];
      const existingIdx = target.references.findIndex((r) => r.sessionId === sourceSessionId);
      if (existingIdx >= 0) {
        target.references[existingIdx] = ref;
      } else {
        target.references.push(ref);
      }

      const refMessage: Message = {
        id: generateId(),
        role: MessageRole.INFO,
        seq: target.messages.length + 1,
        // ADR-118: ссылка — новая запись истории, получает свежий `ord`
        // (монотонный счётчик сессии); `seq` ниже перенумеровывается под
        // позицию, `ord` — нет.
        ord: nextOrd(target.messages),
        origin: 'local',
        parts: [makePart('session_reference', {
          sessionId: ref.sessionId,
          label: ref.label,
          messageRange: ref.messageRange,
          autoSummary: ref.autoSummary,
        })],
        content: sm('session.reference_link', { label, id: sourceSessionId, from: String(range[0]), to: String(range[1]) }),
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        metadata: {
          type: 'session_reference',
          session_id: sourceSessionId,
          i18n: i18nMeta('session.reference_link', { label, id: sourceSessionId, from: String(range[0]), to: String(range[1]) }),
        },
      };
      if (options.position === 'before') {
        target.messages.unshift(refMessage);
      } else {
        target.messages.push(refMessage);
      }
      target.messages.forEach((m, i) => { m.seq = i + 1; });
      return ref;
    });
    if (!result.ok) throw new Error(`Session ${targetSessionId} not found`);
    return result.value;
  }

  async batchMessageOperation(
    sessionId: string,
    action: 'pin' | 'toggle' | 'delete',
    messageIds: string[],
    state?: boolean,
  ): Promise<{ results: Array<{ messageId: string; success: boolean; state?: boolean }> }> {
    // Паритет с прежним `withLock`+`save`: запись/bump `updatedAt` — всегда
    // (даже если ни одно сообщение не найдено), история правится на свежем
    // документе под локом порта — параллельная дозапись не теряется.
    const result = await this._storeMutateHistory(sessionId, (session) => {
      const results: Array<{ messageId: string; success: boolean; state?: boolean }> = [];
      // ADR-118 §7: адресация — по `id` сообщения; позиция находится внутри лока.
      // Удаление идёт от конца к началу (splice сдвигает массив), остальные
      // действия — в порядке позиций в истории.
      const positions = messageIds.map((messageId) => ({
        messageId,
        index: session.messages.findIndex((m) => m.id === messageId),
      }));
      const sorted = action === 'delete'
        ? [...positions].sort((a, b) => b.index - a.index)
        : [...positions].sort(
          (a, b) => (a.index < 0 ? Number.POSITIVE_INFINITY : a.index) - (b.index < 0 ? Number.POSITIVE_INFINITY : b.index),
        );

      for (const { messageId, index } of sorted) {
        const msg = index >= 0 ? session.messages[index] : undefined;
        if (!msg) { results.push({ messageId, success: false }); continue; }

        if (action === 'pin') {
          msg.pinned = state !== undefined ? state : !msg.pinned;
          results.push({ messageId, success: true, state: msg.pinned });
        } else if (action === 'toggle') {
          msg.disabled = state !== undefined ? state : !msg.disabled;
          results.push({ messageId, success: true, state: msg.disabled });
        } else if (action === 'delete') {
          session.messages.splice(index, 1);
          results.push({ messageId, success: true });
        }
      }

      session.messages.forEach((m, i) => { m.seq = i + 1; });
      return { results };
    });
    if (!result.ok) throw new Error(`Session ${sessionId} not found`);
    return result.value;
  }

  async removeReference(targetSessionId: string, refSessionId: string): Promise<void> {
    const result = await this._storeMutateHistory(targetSessionId, (session) => {
      if (session.references) {
        session.references = session.references.filter((r) => r.sessionId !== refSessionId);
      }
      session.messages = session.messages.filter(
        (m) => m.metadata?.type !== 'session_reference' || m.metadata?.session_id !== refSessionId,
      );
    });
    if (!result.ok) throw new Error(`Session ${targetSessionId} not found`);
  }

  async getReferences(sessionId: string): Promise<SessionReference[]> {
    return this.store.getReferences(sessionId);
  }

  async mergeMessages(
    targetSessionId: string,
    sourceSessionId: string,
    options: {
      sourceRange: [number, number];
      position: 'after' | 'before';
      anchorMessageId?: string;
      summarize?: boolean;
    },
  ): Promise<Message[]> {
    // Источник читается до мутации: мутатор порта строго синхронный.
    const source = await this.getSession(sourceSessionId);
    if (!source) throw new Error(`Source session ${sourceSessionId} not found`);

    const [fromSeq, toSeq] = options.sourceRange;
    const sourceMsgs = source.messages.filter(
      (m) => m.seq >= fromSeq && m.seq <= toSeq && !m.hidden && !m.disabled,
    );

    if (sourceMsgs.length === 0) return [];

    let messagesToInsert: Message[];
    if (options.summarize) {
      const combined = sourceMsgs.map((m) => `[${m.role}]: ${m.content}`).join('\n\n');
      const summaryMsg: Message = {
        id: generateId(),
        role: MessageRole.SUMMARY,
        seq: 0,
        origin: 'merged',
        sourceMsgId: sourceSessionId,
        parts: [makeTextPart(combined.slice(0, 4000))],
        content: combined.slice(0, 4000),
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        metadata: { type: 'merged_summary', source_session_id: sourceSessionId, source_range: [fromSeq, toSeq] },
      };
      messagesToInsert = [summaryMsg];
    } else {
      messagesToInsert = sourceMsgs.map((m) => ({
        ...structuredClone(m),
        id: generateId(),
        origin: 'merged' as const,
        sourceMsgId: m.id,
        seq: 0,
      }));
    }

    // Вставка — одна атомарная мутация истории (свежий документ под локом
    // порта: параллельная дозапись сообщения не теряется).
    const result = await this._storeMutateHistory(targetSessionId, (target) => {
      let anchorIdx = target.messages.length;
      if (options.anchorMessageId) {
        const found = target.messages.findIndex((m) => m.id === options.anchorMessageId);
        if (found >= 0) {
          anchorIdx = options.position === 'after' ? found + 1 : found;
        }
      } else if (options.position === 'before') {
        anchorIdx = 0;
      }

      // ADR-118: копии получают собственный `ord` сессии-получателя — `ord`
      // исходной сессии здесь не значит ничего (счётчик монотонный в рамках
      // одной сессии). Счётчик считается ДО вставки, чтобы новые записи не
      // повторяли `ord` уже существующих.
      const baseOrd = nextOrd(target.messages);
      target.messages.splice(anchorIdx, 0, ...messagesToInsert);
      messagesToInsert.forEach((m, i) => { m.ord = baseOrd + i; });
      for (let i = 0; i < target.messages.length; i++) {
        const msg = target.messages[i];
        if (msg) msg.seq = i + 1;
      }
      return messagesToInsert;
    });
    if (!result.ok) throw new Error(`Session ${targetSessionId} not found`);
    return result.value;
  }

  async forkSession(
    sourceSessionId: string,
    options: { messageId?: string; messageIndex?: number; title?: string; userId?: string; ownerId?: string },
  ): Promise<Session> {
    return this.withLock(sourceSessionId, async (source) => {
      // Нужны только заголовки детей (уникализация title) — метаданные без истории.
      const siblings = await this.getChildren(sourceSessionId, { light: true });
      const existingTitles = siblings.map((s) => s.title || '');
      const forkedTitle = options.title || getForkedTitle(source.title, existingTitles);

      // ADR-089: materialization (ветвление как факт копии истории), не request —
      // прямой `createSession`; funnel `session.requested` сюда не применяется.
      const forked = await this.createSession({
        title: forkedTitle,
        icon: source.icon,
        color: source.color,
        projectId: source.projectId,
        sessionOrigin: 'fork' as SessionOrigin,
        parentId: sourceSessionId,
        settings: { ...source.settings },
        // ADR-075/D5: при отсутствии явной атрибуции наследуем владельца источника,
        // иначе форк терял владельца и выпадал из RBAC проектных данных.
        userId: options.userId ?? source.userId,
        ownerId: options.ownerId ?? source.ownerId,
      });

      const cutoffIdx = options.messageIndex != null
        ? options.messageIndex
        : options.messageId
          ? source.messages.findIndex((m) => m.id === options.messageId)
          : source.messages.length;

      forked.branchPoint = options.messageId
        ?? (options.messageIndex != null && cutoffIdx >= 0 ? source.messages[cutoffIdx]?.id : undefined);

      const includeBranchMsg = cutoffIdx >= 0 && source.messages[cutoffIdx]?.role === MessageRole.ASSISTANT;
      const allSourceMsgs = cutoffIdx >= 0
        ? source.messages.slice(0, cutoffIdx + (includeBranchMsg ? 1 : 0))
        : [...source.messages];

      // Копируем только не скрытые и не отключенные сообщения
      const msgsToCopy = allSourceMsgs.filter((m) => !m.hidden && !m.disabled);

      forked.messages = msgsToCopy.map((m, i) => ({
        ...structuredClone(m),
        id: generateId(),
        seq: i + 1,
        // ADR-118: форк — новая сессия, её `ord`-счётчик начинается заново
        // (`ord` исходной сессии — счётчик чужой сессии).
        ord: i + 1,
        origin: 'inherited' as const,
        sourceMsgId: m.id,
      }));

      // Копируем активные заметки родительской сессии
      forked.stickyNotes = source.stickyNotes
        .filter((n) => !n.disabled)
        .map((n) => ({ ...structuredClone(n), id: generateId() }));

      // ADR-153 §6: форк наследует **ссылки** на записи vault (`obfuscationRefs`).
      // Без этого плейсхолдеры истории форка не разворачиваются (дефект из
      // «Контекста» ADR-153): адрес в токене самодостаточен, но значение
      // подставляется только по ссылке сессии. Значения остаются в vault —
      // копируются ссылки (id записи), не материал.
      const inheritedRefs = await this._inheritObfuscationRefs(source.obfuscationRefs);
      if (inheritedRefs) forked.obfuscationRefs = inheritedRefs;

      forked.pendingMessages = [];

      await this._storeSave(forked);
      return forked;
    });
  }

  /**
   * Ссылки на записи vault для форка (ADR-153 §6).
   *
   * Копируются всегда (значения живут в vault, документ сессии их не несёт).
   * Если порт секретов задан — ссылки на уже удалённые записи отбрасываются
   * (гигиена: форк не должен тащить мёртвые адреса). Ошибка порта не отменяет
   * форк (fail-safe): копируются все ссылки, как без порта.
   */
  private async _inheritObfuscationRefs(
    refs: Record<string, ObfuscationSecretRef> | undefined,
  ): Promise<Record<string, ObfuscationSecretRef> | undefined> {
    if (!refs || typeof refs !== 'object') return undefined;
    const entries = Object.entries(refs);
    if (entries.length === 0) return undefined;

    const clone = (): Record<string, ObfuscationSecretRef> =>
      Object.fromEntries(entries.map(([token, ref]) => [token, { ...ref }]));

    const port = this._options.vaultSecrets;
    if (!port) return clone();

    try {
      const alive: [string, ObfuscationSecretRef][] = [];
      for (const [token, ref] of entries) {
        if (typeof ref?.secretId !== 'string' || ref.secretId === '') continue;
        const meta = await port.get(
          { scope: ref.scope, projectId: ref.projectId ?? null },
          ref.secretId,
        );
        if (meta) alive.push([token, { ...ref }]);
      }
      return alive.length > 0 ? Object.fromEntries(alive) : undefined;
    } catch {
      // Порт недоступен/ошибся — форк не должен страдать: копируем как есть.
      return clone();
    }
  }
}
