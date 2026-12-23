import type { Session, Message, Project, StatusMessage, ProjectInvariant } from '@itphx/synth-shared';
import type { EnqueuedMessageSnapshot } from '@itphx/synth-shared/types';
import {
  DEFAULT_CONTEXT_WINDOW,
  deriveProjectVisibility,
  generateId,
  normalizeProjectInvariants,
} from '@itphx/synth-shared';
import { isModeApplicable } from '../engine/agents/mode.js';
import { resolveAgentDefinitionForRole } from '../engine/agents/agent-model-policy.js';
import { getLiveStreamSnapshot } from '../engine/live-stream-snapshot.js';
import { evaluateRecovery, type RecoveryBudgetConfig } from '../sessions/recovery.js';
// ADR-118 §4: состояние элемента очереди (`pending_messages[].queue_status`) —
// общий хелпер с `queueCounts`; модуль не зависит от `server/` (цикла нет).
import { pendingQueueStatuses, queueStreamId } from '../queue/queue-status.js';
import {
  computeContextUsage,
  type ContextUsage,
  type ContextUsageSource,
} from '../engine/context/context-usage.js';

/**
 * ADR-119: занятость контекста — расчёт живёт в слое движка
 * (`engine/context/context-usage.ts`), здесь только ре-экспорт для потребителей
 * DTO (внешние импорты не меняются).
 */
export { computeContextUsage };
export type { ContextUsage, ContextUsageSource };

/**
 * ADR-148 (этап 5) + ADR-119: занятость контекста из **кэша** записи сессии.
 *
 * Кэш (`session.contextTokens`/`session.contextWindow`) пишется в двух точках
 * хода — финализация хода и успешная компактизация — ровно тем же счётчиком
 * (`estimatePromptTokens` + `getContextWindow`), поэтому DTO не меняется:
 * те же `tokens`/`limit`/`estimated`, то же округление, тот же фолбэк окна.
 *
 * Зачем: `computeContextUsage` проходит по всей истории (O(длины истории) CPU)
 * на каждом чтении сводки сессии; с кэшем `GET /sessions/:id` историю не читает
 * и не считает.
 *
 * @returns `null` — кэша нет (legacy-сессия/до первого хода): вызывающий
 * считает прежним путём.
 */
function cachedContextUsage(session: Session): ContextUsage | null {
  const cachedTokens = session.contextTokens;
  if (typeof cachedTokens !== 'number' || !Number.isFinite(cachedTokens)) return null;
  const window = session.contextWindow;
  const knownWindow = typeof window === 'number' && Number.isFinite(window) && window > 0;
  return {
    // Нормализация — как у `computeContextUsage`: мусор/отрицательное → `0`.
    tokens: cachedTokens > 0 ? Math.round(cachedTokens) : 0,
    limit: knownWindow ? window : DEFAULT_CONTEXT_WINDOW,
    estimated: !knownWindow,
  };
}

/**
 * ADR-119/ADR-148: занятость контекста для DTO — кэш записи сессии, иначе
 * расчёт оптимизатором (прежнее поведение).
 *
 * Самовосстановление окна: кэш хранит пару «токены + окно», и если окно на
 * момент записи было неизвестно (`contextWindow: 0` → `estimated: true`), запись
 * сама это не исправит — финализация хода пишет кэш только в конце хода, а
 * `GET /sessions/:id` до него отдавал бы фолбэк `DEFAULT_CONTEXT_WINDOW`
 * навсегда (даже когда каталог уже знает окно модели: у `GigaChat/…` было
 * 1 000 000 против показанных 200 000). Поэтому, увидев оценённый кэш, DTO
 * **дочитывает только окно** живым источником: это O(1) без чтения истории
 * (ADR-148 — принципиально: сводка сессии не должна проходить по сообщениям).
 * Токены при этом берутся из кэша — они посчитаны тем же счётчиком, что и
 * триггер сжатия, и пересчитывать их «на лету» нельзя.
 */
function resolveContextUsage(
  source: ContextUsageSource,
  session: Session,
  modelId?: string,
): ContextUsage {
  const cached = cachedContextUsage(session);
  // Кэша нет — прежний расчёт по истории.
  if (!cached) return computeContextUsage(source, session, modelId);
  // Окно в кэше известно — значение авторитетно, не пересчитываем.
  if (!cached.estimated) return cached;
  // Окно неизвестно: пробуем досчитать его живым источником (историю не читаем).
  const window = typeof source.getContextWindow === 'function'
    ? source.getContextWindow(modelId ?? session.settings.model)
    : 0;
  if (!(Number.isFinite(window) && window > 0)) return cached;
  return { tokens: cached.tokens, limit: window, estimated: false };
}

/** Минимальный тип реестра агентов для вычисления modeApplicable. */
export interface SerializeAgentRegistry {
  /**
   * Определение агента по id. Поля — только те, что нужны DTO:
   * `capabilities` (`mode_applicable`) и `provider`/`model` (`agent_model`).
   * Реестр отдаёт полное `AgentDefinition` — структурно совместимо.
   */
  get(id: string): {
    capabilities?: readonly string[];
    provider?: string;
    model?: string;
  } | undefined;
}

export interface SerializeSessionOptions {
  agentRegistry?: SerializeAgentRegistry | null;
  /**
   * ADR-036: убрать РЕАЛЬНЫЕ значения секретов из `metadata.secrets`
   * (плейсхолдер → значение) в ответе. Ключи-плейсхолдеры сохраняются —
   * клиент по ним показывает «значение скрыто» (UI, ADR-036).
   *
   * Значения по умолчанию отдаются: право видеть реальные секреты — привилегия
   * читателя, её решает вызывающий (см. `canRevealSecrets` в роутах сессий).
   */
  redactSecrets?: boolean;
  /**
   * Включать историю сообщений (`messages`). Список сессий (`GET /sessions`) и
   * точечные ответы (`GET /sessions/:id`, PATCH и пр.) историю **не** отдают —
   * иначе ответ растёт линейно с числом сообщений всех сессий (на больших
   * инстансах это переполняет heap). `false` → ключ `messages` **не включается
   * вовсе** (не пустой массив); `pending_messages` (очередь) остаются.
   *
   * Полная история — только в `GET /api/v2/sessions/:id/messages`.
   *
   * @default true
   */
  includeMessages?: boolean;
  /**
   * Включать состояние промпта per-agent (`prompt_states`). Для списка не
   * нужно: это служебные данные шага и заметный объём на каждую сессию.
   *
   * @default true
   */
  includePromptStates?: boolean;
  /**
   * ADR-119: посчитать занятость контекстного окна и отдать её в DTO
   * (`context_usage`).
   *
   * Поле **аддитивное** и **вычисляемое**: в списочных сводках сессий
   * (`GET /sessions`) оценка не считается — она проходит по истории и
   * линейна по числу сообщений. Значение нужно только там, где отдаётся
   * **одна** сессия (деталь `GET /sessions/:id`, точечные ответы).
   *
   * Не передан оптимизатор — ключа `context_usage` в DTO нет вовсе (клиент
   * без него работает как прежде).
   */
  contextOptimizer?: ContextUsageSource | null;
  /**
   * Число неотвеченных запросов подтверждения прав сессии (ADR-029).
   * Не задано — поле не включается в DTO (у клиента = 0).
   */
  pendingApprovals?: number;
  /**
   * ADR-149: бюджет автовосстановления прерванных ходов (env > runtime >
   * config > дефолт, собран boot-контуром — `resolveRecoveryBudgetFrom`).
   *
   * Нужен **только** для производного флага `status.recovery_exhausted`:
   * бюджет — единственный источник истины о том, разрешено ли
   * автовосстановление (`evaluateRecovery`). Не передан (частичный мок,
   * вызов без контекста) — `recovery_exhausted: false`, аддитивно: UI просто
   * не покажет кнопку повтора, прежнее поведение клиента не меняется.
   */
  recoveryBudget?: RecoveryBudgetConfig;
}

/**
 * Опции DTO сессии для **событий шины** (`session.updated`) и точечных
 * ответов: история сообщений не сериализуется.
 *
 * ## Зачем общая константа
 *
 * `session.updated` публикуется в канал сессии из десятка мест (роуты,
 * оркестратор, перенос сессии, уведомление родителя, resume саб-агента).
 * Полный документ в событии означал бы, что **каждая** такая публикация
 * сериализует всю историю: на сессии в 3829 сообщений это секунды работы в
 * обработчике (роут `PATCH /sessions/:id` отвечал 14 с) и гигабайты трафика в
 * WS/SSE-канал при каждом точечном флаге. Клиенту в событии нужна **сводка**:
 * статус, очередь (`pending_messages`/`pending_count`), `activity`,
 * `current_stream`, настройки, счётчики. Историю клиент читает своим запросом
 * (`GET /sessions/:id/messages`, постранично) и наращивает её событиями
 * `message.added`/`message.updated`/`message.deleted`.
 *
 * Правило проверяется статически: перепись `session-updated-census.test.ts`
 * (`packages/core/src/events/`) — новая публикация `session.updated` с
 * `serializeSession(...)` без этих опций роняет тест.
 */
export const SUMMARY_SERIALIZE_OPTS = { includeMessages: false } as const;

/**
 * ADR-149: бюджет автовосстановления для **сводок** (`session.updated`).
 *
 * Зачем модульное значение, а не только `opts.recoveryBudget`: событие
 * `session.updated` публикуется из десятка мест, у которых нет доступа к deps
 * boot-контура (`orchestrator`, `move-service`, `notify-parent`, `processor`),
 * но все они сериализуют **сводку** (`includeMessages: false`). Без бюджета в
 * событии всегда летел `recovery_exhausted: false`, а UI мержит его поверх
 * записи сессии — плашка «Повторить восстановление» исчезала после любого
 * события (находка при приёмке остатка ADR-149).
 *
 * Значение задаёт boot-контур один раз при старте (`setSummaryRecoveryBudget`)
 * — тот же бюджет, что у `evaluateRecovery` в boot-последовательности
 * (`resolveRecoveryBudgetFrom`), так что событие и `GET /sessions/:id` дают
 * одинаковый флаг.
 */
let summaryRecoveryBudget: RecoveryBudgetConfig | undefined;

/** Задать бюджет автовосстановления для сводок (`session.updated`). Boot-контур. */
export function setSummaryRecoveryBudget(budget?: RecoveryBudgetConfig): void {
  summaryRecoveryBudget = budget;
}

/** Текущий бюджет сводок (для тестов/диагностики). */
export function getSummaryRecoveryBudget(): RecoveryBudgetConfig | undefined {
  return summaryRecoveryBudget;
}

/**
 * Пара «провайдер+модель», которую объявил агент, — в форме, которую отдаёт
 * резолвер движка (`resolveAgentModelPair`).
 *
 * Тип **структурный** (без импорта из `engine/orchestrator/routing.ts`): DTO
 * сессии не должен тянуть движок ради типа, а форма — ровно та, что нужна
 * полю `agent_model`.
 */
export interface AgentModelPairLike {
  provider?: string;
  model?: string;
  failure?: { code: string };
}

/**
 * Резолвер пары агента: объявленные половины → разрешённая пара либо отказ.
 * Реализация — `resolveAgentModelPair` (движок), подключается boot-контуром.
 */
export type AgentModelResolver = (agent: { provider?: string; model?: string }) => AgentModelPairLike;

/**
 * Резолвер пары агента для DTO сессии (`agent_model`).
 *
 * Зачем модульное значение, а не опция `serializeSession`: `session.updated`
 * публикуется из десятка мест (`queue/processor`, оркестратор, роуты, перенос
 * сессии, `task`), у которых нет доступа к сторам провайдеров/моделей. Опция
 * на каждом вызове означала бы, что в событиях поле то есть, то нет — а UI
 * держит по нему отключённый селектор модели (пропало поле → селектор снова
 * «включился»). Тот же приём и по той же причине, что у
 * `setSummaryRecoveryBudget`.
 *
 * Значение задаёт boot-контур один раз при старте (там, где собраны
 * `providerCache`/`modelCache`); не задано — DTO отдаёт **объявленные**
 * половины пары без достройки (аддитивно: клиент покажет то, что задано).
 */
let agentModelResolver: AgentModelResolver | undefined;

/** Задать резолвер пары агента для DTO (`agent_model`). Boot-контур. */
export function setAgentModelResolver(resolver?: AgentModelResolver): void {
  agentModelResolver = resolver;
}

/** Текущий резолвер пары агента (для тестов/диагностики). */
export function getAgentModelResolver(): AgentModelResolver | undefined {
  return agentModelResolver;
}

/**
 * Модульный fallback реестра агентов для DTO сессии (`agent_model`,
 * `mode_applicable`).
 *
 * Зачем: `session.updated` публикуется из десятка мест с
 * `SUMMARY_SERIALIZE_OPTS` без `opts.agentRegistry` — без fallback
 * `serializeSession` отдавал `agent_model: null`, UI разблокировал селектор
 * модели и показывал чужую модель. Значение задаёт boot-контур один раз при
 * старте (`setSerializeAgentRegistry` в `server/app/mount-routes.ts` core и
 * backend), как `setAgentModelResolver`/`setSummaryRecoveryBudget`.
 */
let serializeAgentRegistry: SerializeAgentRegistry | undefined;

/** Задать fallback реестра агентов для DTO сессии. Boot-контур. */
export function setSerializeAgentRegistry(registry?: SerializeAgentRegistry): void {
  serializeAgentRegistry = registry;
}

/** Текущий fallback реестра агентов (для тестов/диагностики). */
export function getSerializeAgentRegistry(): SerializeAgentRegistry | undefined {
  return serializeAgentRegistry;
}

/**
 * Поле DTO `agent_model`: какая модель задана **агентом** сессии.
 *
 * `null` — агент пару не задаёт (композер работает как прежде: модель сессии
 * или глобальный выбор). Объект — задаёт хотя бы половину: `provider`/`model`
 * — пара, которой реально пойдёт ход (недостающая половина достроена
 * резолвером движка: только `provider` → его `defaultModel`, только `model` →
 * единственное совпадение по каталогу), `failure` — код отказа, если пара не
 * разрешается (ход завершится ошибкой `agent_model_*`).
 *
 * Почему в DTO, а не в UI: правило достройки половины пары одно — движковое
 * (`resolveAgentModelPair`); второй экземпляр правила в клиенте разъехался бы
 * с движком (как только что разъехались `displayName` в админке и в чате).
 */
function agentModelDto(
  agent: { provider?: string; model?: string } | undefined,
): { provider: string | null; model: string | null; failure: string | null } | null {
  if (!agent) return null;
  const provider = (agent.provider ?? '').trim();
  const model = (agent.model ?? '').trim();
  if (!provider && !model) return null;
  const declared = { provider: provider || null, model: model || null };
  if (!agentModelResolver) return { ...declared, failure: null };
  const resolved = agentModelResolver({ provider, model });
  if (resolved.failure) return { ...declared, failure: resolved.failure.code };
  return {
    provider: (resolved.provider ?? '').trim() || null,
    model: (resolved.model ?? '').trim() || null,
    failure: null,
  };
}

/**
 * ADR-149: “автовосстановление запрещено бюджетом” для DTO.
 *
 * Бюджет берётся из опций; для **сводок** (`includeMessages: false` — то есть
 * события `session.updated`) — из модульного значения, если сайт его не
 * передал (см. `setSummaryRecoveryBudget`). Нет бюджета совсем — `false`
 * (аддитивно: клиент просто не покажет действие).
 */
function isRecoveryExhausted(session: Session, opts?: SerializeSessionOptions): boolean {
  const budget = opts?.recoveryBudget
    ?? (opts?.includeMessages === false ? summaryRecoveryBudget : undefined);
  if (!budget) return false;
  return !evaluateRecovery(session.status.recovery, budget).allowed;
}

/**
 * ADR-036: копия `metadata` сообщения БЕЗ реальных значений секретов.
 *
 * Убираются только значения (`{ '⟦SYNTH_SECRET_1⟧': 'sk-…' }` →
 * `{ '⟦SYNTH_SECRET_1⟧': '' }`); ключи-плейсхолдеры остаются — по ним клиент
 * понимает, что в тексте есть секрет, и показывает его скрытым. Остальные
 * поля `metadata` (в т.ч. `tool_results`) не трогаются.
 *
 * Исходный объект НЕ мутируется (очистка — на ответе, сохранённая сессия
 * остаётся как есть).
 */
function redactSecretValues(metadata: Message['metadata']): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const secrets = metadata.secrets;
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) return metadata;
  const cleared: Record<string, string> = {};
  for (const key of Object.keys(secrets as Record<string, unknown>)) cleared[key] = '';
  return { ...metadata, secrets: cleared };
}

/** Опции сериализации одного сообщения. */
export interface SerializeMessageOptions {
  /** ADR-036: убрать реальные значения секретов из `metadata.secrets`. */
  redactSecrets?: boolean;
}

/**
 * ADR-036: копия СЫРОЙ сессии без реальных значений секретов.
 *
 * Для ответов, где сессия отдаётся не в DTO (`serializeSession`), а объектом
 * `Session` (например, дерево сессий `GET /:id/tree`). Значения секретов
 * убираются, ключи-плейсхолдеры остаются; исходная сессия не мутируется.
 */
export function redactSessionSecretValues(session: Session): Session {
  const redact = (m: Message): Message => ({
    ...m,
    metadata: redactSecretValues(m.metadata) ?? undefined,
  });
  return {
    ...session,
    messages: session.messages.map(redact),
    pendingMessages: session.pendingMessages.map(redact),
  };
}

export function serializeSession(session: Session, opts?: SerializeSessionOptions) {
  const agentId = session.settings.agentRole;
  const registry = opts?.agentRegistry ?? serializeAgentRegistry;
  const agent = resolveAgentDefinitionForRole(registry, agentId, { fallbackDefault: true });
  const agentModel = agentModelDto(agent);
  const messageOpts: SerializeMessageOptions = { redactSecrets: opts?.redactSecrets === true };
  /**
   * ADR-118 §4: состояния элементов очереди (`starting`/`queued`) — общий хелпер
   * с `queueCounts` (`queue/queue-status.ts`). Клиент показывает строки панели
   * очереди по этому полю, а не по позиции в массиве: in-flight сообщение может
   * отсутствовать в `pendingMessages` (восстановлено после рестарта) или стоять
   * не первым (перестановка очереди) — позиционная эвристика теряла реальную
   * строку.
   */
  const queueStatuses = pendingQueueStatuses(session);
  return {
    id: session.id,
    origin: 'local' as const,
    name: session.title || null,
    icon: session.icon || null,
    color: session.color || null,
    parent_id: session.parentId || null,
    branch_point: session.branchPoint || null,
    plan_approved: session.planApproved ?? false,
    mode: session.mode || 'act',
    /**
     * ADR-106 Ф4 (шаг C): режим по принципалу — переопределения режима сессии
     * для отдельных участников (`yolo` одного участника не действует на ходы
     * другого). Пусто — у всех режим сессии (`mode`).
     */
    mode_by_principal: session.modeByPrincipal ?? null,
    /** ADR-025: применим ли переключатель режимов к агенту сессии (по capabilities). */
    mode_applicable: isModeApplicable(agent),
    /**
     * Модель, заданная **агентом** сессии (`AgentDefinition.provider`/`model`).
     *
     * Пара агента авторитетна: движок перекрывает ею настройки сессии, роутер и
     * балансир (`process-setup`, `routeProvider`), поэтому композер обязан
     * показывать именно её, а селектор модели — отключать. `null` — агент пару
     * не задаёт. Форма и правила — `agentModelDto`.
     */
    agent_model: agentModel,
    todos: session.todos || null,
    session_origin: session.sessionOrigin,
    user_id: session.userId || null,
    owner_id: session.ownerId || null,
    project_id: session.projectId || null,
    /** ADR-126 §2: явные участники сессии — источник `@user`-пикера. */
    participants: (session.participants ?? []).map((participant) => ({
      user_id: participant.userId,
      role: participant.role,
    })),
    /**
     * ADR-114: привязка сессии к git-worktree (рабочий каталог сессии).
     * Поле аддитивное — у сессий без привязки `null`.
     */
    worktree: session.worktree
      ? {
          worktree_id: session.worktree.worktreeId,
          project_id: session.worktree.projectId,
          repo_path: session.worktree.repoPath || null,
          directory: session.worktree.directory,
          branch: session.worktree.branch,
        }
      : null,
    // ADR-089/решение владельца: полная история списком/деталкой **не
    // отдаётся** — ключ `messages` не включается вовсе (не `[]`).
    ...(opts?.includeMessages === false
      ? {}
      : { messages: session.messages.map((m, i) => serializeMessage(m, i, messageOpts)) }),
    /**
     * Очередь сессии. `queue_status` — аддитивное поле **только у очереди**
     * (у истории его нет): `starting` — сообщение взято в работу, `queued` —
     * ждёт следующего хода. Клиент без поля показывает все элементы очереди.
     */
    pending_messages: session.pendingMessages.map((m, i) => ({
      ...serializeMessage(m, i, messageOpts),
      queue_status: queueStatuses.get(queueStreamId(m)) ?? 'queued',
    })),
    pending_count: session.pendingMessages.length,
    current_stream: session.currentStream
      ? {
          stream_id: session.currentStream.streamId,
          message: session.currentStream.message,
          agent_role: session.currentStream.agentRole || null,
          cancelled: session.currentStream.cancelled,
          /**
           * ADR-118 §5: снимок **живого шага** (текст, рассуждения, части) на
           * момент ответа. Клиент открывает сессию посреди хода и рисует всё
           * до текущего момента, не дожидаясь следующей дельты. `null` — шага
           * нет (шаг закрыт/ещё не начался) или стрим уже не тот.
           */
          live: (() => {
            const live = getLiveStreamSnapshot(session.id, session.currentStream.streamId);
            return live
              ? {
                  message_id: live.messageId,
                  step_index: live.stepIndex ?? null,
                  turn_id: live.turnId ?? null,
                  content: live.content,
                  reasoning: live.reasoning ?? null,
                  parts: live.parts,
                  updated_at: live.updatedAt,
                }
              : null;
          })(),
          /**
           * ADR-118 §10: метка хода живого стрима (`turn_...`) — UI по ней
           * восстанавливает ход после перезагрузки страницы (группировка
           * сегментов, индикатор активного хода). Нет хода — `null`.
           */
          turn_id: session.currentStream.turnId ?? null,
        }
      : null,
    /**
     * Статус активности сессии (публичный контракт): `retry` > `busy` > `idle`.
     *
     * - `idle` — хода нет, очередь не обрабатывается;
     * - `busy` — идёт ход (`current_stream`) либо сессия заблокирована
     *   (`status.blocked`) — идентификаторы хода/потока (`turn_id`/`stream_id`)
     *   заполнены, если ход есть;
     * - `retry` — LLM-вызов упал с восстанавливаемой ошибкой, процессор ждёт
     *   backoff: `attempt`/`maxRetries`/`retryAt` (ISO) и текст ошибки.
     *
     * Поле аддитивное: клиент без него работает как прежде.
     */
    activity: session.retry
      ? {
          type: 'retry',
          attempt: session.retry.attempt,
          maxRetries: session.retry.maxRetries,
          retryAt: session.retry.retryAt,
          ...(session.retry.error ? { error: session.retry.error } : {}),
          // ADR-041 × durable: тип ошибки — для локализованной причины в плашке
          // автоповтора после перезагрузки (аддитивно).
          ...(session.retry.errorType ? { errorType: session.retry.errorType } : {}),
          streamId: session.retry.streamId,
        }
      : (session.currentStream || session.status.blocked)
        ? {
            type: 'busy',
            turnId: session.currentStream?.turnId ?? null,
            streamId: session.currentStream?.streamId ?? null,
          }
        : { type: 'idle' },
    status: {
      blocked: session.status.blocked || null,
      cancel_requested: session.status.cancelRequested || false,
      cancel_requested_at: session.status.cancelRequestedAt || null,
      // Обработка очереди осознанно остановлена (Stop/stall): UI показывает
      // баннер «Обработка остановлена» и не ждёт автозапуска после рестарта.
      queue_stopped: session.status.queueStopped || false,
      queue_stopped_at: session.status.queueStoppedAt || null,
      /**
       * Чем закончился последний ход сессии (durable, `status.lastTurn`).
       *
       * Левое дерево красит название сессии (красный — `error`, зелёный —
       * `completed`), **не читая историю**: списки отдаются сводками. Пока ход
       * идёт, клиент цвет не показывает (`activity !== 'idle'`). Записи нет
       * (legacy-сессия/ход ни разу не завершался) — `null`; `reason`
       * (`StopReason`) присутствует, только если причина известна.
       */
      last_turn: session.status.lastTurn
        ? {
            outcome: session.status.lastTurn.outcome,
            ...(session.status.lastTurn.reason ? { reason: session.status.lastTurn.reason } : {}),
            at: session.status.lastTurn.at,
          }
        : null,
      /**
       * Серверная метка «исход последнего хода просмотрен» (ADR-118 §1):
       * `status.viewedTurnKey` (формат `"<outcome>|<at>"`, парный к клиентскому
       * `turnKey`). `null` — не просмотрено (legacy-сессия / метку не ставили).
       *
       * Поле аддитивное: старый сервер его не отдаёт — клиент работает от
       * локальной метки. Пишется `POST /sessions/:id/view` (точечная мутация
       * меты), разносится `session.updated` сводкой — доезжает до дерева у
       * всех клиентов без перезагрузки.
       */
      viewed_turn_key: session.status.viewedTurnKey ?? null,
      /**
       * Ключ исхода последнего хода, для которого человек **снял плашку
       * финальной ошибки** (`status.dismissedErrorTurnKey`).
       *
       * Не путать с меткой цвета названия выше (`viewed_turn_key`): та гасит
       * жёлтый/зелёный цвет сессии в дереве («исход просмотрен»), а это поле —
       * приговор **плашке ошибки над композером**: повторять уже нечего
       * (`recovery/retry` → `200 nothing_to_resume`), поэтому плашку надо снять
       * у всех клиентов, а не только на том устройстве, где нажали кнопку.
       *
       * Формат — `"<outcome>|<at>"` (клиентский `turnKey`): клиент сравнивает
       * с текущим `last_turn` на равенство, поэтому смена исхода автоматически
       * возвращает плашку. `null` — отметки нет (legacy-сессия / не снимали).
       * Пишется `POST /sessions/:id/dismiss-error` (точечная мутация меты),
       * разносится `session.updated` сводкой; поле аддитивное.
       */
      dismissed_error_turn_key: session.status.dismissedErrorTurnKey ?? null,
      /**
       * ADR-149: durable-счётчик автовосстановления хода (`status.recovery`).
       *
       * `attempts` — сколько раз инстанс сам возобновлял прерванный ход,
       * `attempts_at` — метки попыток (по ним считается crash-loop),
       * `last_at` — момент последней попытки. `null` — попыток не было
       * (счётчик не заводился либо сброшен ручным повтором
       * `POST /sessions/:id/recovery/retry`). Только метаданные — историю
       * сообщений DTO не читает.
       */
      recovery: session.status.recovery
        ? {
            attempts: session.status.recovery.attempts ?? 0,
            attempts_at: Array.isArray(session.status.recovery.attemptsAt)
              ? [...session.status.recovery.attemptsAt]
              : [],
            last_at: session.status.recovery.lastAt ?? null,
          }
        : null,
      /**
       * ADR-149: автовосстановление запрещено бюджетом — производный флаг для
       * UI («Повторить восстановление»).
       *
       * Считается **единственным источником истины** — `evaluateRecovery`
       * по тому же бюджету, что у boot-контура: `false` — возобновление
       * разрешено (или бюджет не передан в опциях), `true` — отказано
       * (выключено/попытки исчерпаны/crash-loop). Сессия с `activity !== 'idle'`
       * не показывает кнопку (решает клиент).
       */
      recovery_exhausted: isRecoveryExhausted(session, opts),
    },
    settings: session.settings,
    /** ADR-070 §2.4: состояние промпта per-agent (generation/hash/prefix). */
    ...(opts?.includePromptStates === false
      ? {}
      : { prompt_states: session.promptStates ?? null }),
    sticky_notes: session.stickyNotes.map((n) => ({
      id: n.id,
      content: n.content,
      created_at: n.createdAt,
      updated_at: n.updatedAt,
      disabled: n.disabled,
    })),
    references: (session.references || []).map((ref) => ({
      session_id: ref.sessionId,
      label: ref.label,
      message_range: ref.messageRange,
      auto_summary: ref.autoSummary || null,
      created_at: ref.createdAt,
    })),
    summarization_pending: session.summarizationPending,
    can_summarize: session.canSummarize,
    input_tokens: session.inputTokens,
    output_tokens: session.outputTokens,
    total_tokens: session.totalTokens,
    /**
     * ADR-119: занятость контекстного окна «прямо сейчас» — оценка после
     * учёта компактизации (тот же счётчик, что триггерит авто-сжатие).
     *
     * Поле **аддитивное**: считается только там, где передан оптимизатор
     * (`opts.contextOptimizer`) — в списочных сводках сессий его нет.
     */
    ...(opts?.contextOptimizer
      ? {
          context_usage: resolveContextUsage(
            opts.contextOptimizer,
            session,
            agentModel?.model ?? session.settings.model,
          ),
        }
      : {}),
    /**
     * ADR-029: число неотвеченных запросов подтверждения прав сессии.
     *
     * Поле **аддитивное**: считается только там, где передан счётчик
     * (`opts.pendingApprovals`) — иначе ключа в DTO нет вовсе (клиент без
     * него работает как прежде). Нужно дереву сессий: после перезагрузки
     * страницы живой стор клиента пуст, а метка «ждёт подтверждения прав»
     * должна остаться.
     */
    ...(opts?.pendingApprovals !== undefined
      ? { pending_approvals: opts.pendingApprovals }
      : {}),
    cache_read_tokens: session.cacheReadTokens,
    cache_write_tokens: session.cacheWriteTokens,
    reasoning_tokens: session.reasoningTokens,
    input_cost: session.inputCost,
    output_cost: session.outputCost,
    cache_read_cost: session.cacheReadCost,
    cache_write_cost: session.cacheWriteCost,
    cache_hit_rate: session.cacheHitRate ?? 0,
    processor_running: null,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    /** PROP-154 (Ф1): момент архивации (NULL — не в архиве; списки «Архив» через `includeArchived`). */
    archived_at: session.archivedAt ?? null,
    /** PROP-154 (Ф3): отметка «сессия завершена» — зелёная галочка в дереве у всех. */
    completed_at: session.completedAt ?? null,
    /** PROP-154 (Ф3): кто поставил отметку (id; клиент резолвит «Вы»/имя для баннера). */
    completed_by: session.completedBy ?? null,
  };
}

export function serializeMessage(msg: Message, index: number, opts?: SerializeMessageOptions) {
  return {
    index,
    id: msg.id,
    seq: msg.seq,
    /**
     * ADR-118 §2: монотонный порядок записи в историю сессии (`ord`).
     * В отличие от позиционного `seq` — не перенумеровывается. `null`, если
     * поле не задано (сообщение до ADR-118 / миграции).
     */
    ord: msg.ord ?? null,
    /**
     * ADR-118 §1: идентификатор хода (`turnId`), которому принадлежит
     * сообщение; `step_index` — индекс шага внутри хода (0-based).
     */
    turn_id: msg.turnId ?? null,
    step_index: msg.stepIndex ?? null,
    /** ADR-118 §5: статус сообщения-хода (`streaming`/`completed`/`cancelled`/`error`). */
    status: msg.status || null,
    origin: msg.origin,
    source_msg_id: msg.sourceMsgId || null,
    role: msg.role,
    content: msg.content,
    parts: msg.parts.map((p) => ({
      id: p.id,
      type: p.type,
      data: p.data,
    })),
    author: msg.author || null,
    disabled: msg.disabled,
    pinned: msg.pinned,
    hidden: msg.hidden,
    /** ADR-126 §14: локальный ответ `/`-команды — вне LLM-контекста. */
    ephemeral: msg.ephemeral ?? false,
    agent_role: msg.agentRole || null,
    /** ADR-126 §2: `@`-упоминания сообщения (аддитивно; `null` — нет). */
    mentions: msg.mentions ?? null,
    model: msg.model || null,
    provider: msg.provider || null,
    provider_type: msg.providerType || null,
    // Anthropic: `reasoningSignature`/`reasoningRedacted` в публичный ответ
    // НЕ отдаются — это служебные данные протокола провайдера (подпись
    // thinking-блока нужна только для реплея истории в API). UI они не нужны,
    // потребители API на них не опираются; персист и реплей живут на сервере.
    reasoning: msg.reasoning || null,
    debug_data: msg.debugData || null,
    /** ADR-070 §2.4: предсказание/валидация prompt-cache для хода. */
    prompt_meta: msg.promptMeta ?? null,
    summary_of: msg.summaryOf || null,
    // ADR-034: QC-бейдж. Поля опускаются, если проверки не было — `null`
    // включил бы бейдж в UI (проверка `qa_pass !== undefined`).
    ...(msg.qa_pass !== undefined ? { qa_pass: msg.qa_pass } : {}),
    ...(msg.qa_reason !== undefined ? { qa_reason: msg.qa_reason } : {}),
    usage: msg.usage
      ? {
          input_tokens: msg.usage.inputTokens,
          output_tokens: msg.usage.outputTokens,
          total_tokens: msg.usage.totalTokens,
          ...(msg.usage.cacheReadTokens != null ? { cache_read_tokens: msg.usage.cacheReadTokens } : {}),
          ...(msg.usage.cacheWriteTokens != null ? { cache_write_tokens: msg.usage.cacheWriteTokens } : {}),
          ...(msg.usage.reasoningTokens != null ? { reasoning_tokens: msg.usage.reasoningTokens } : {}),
        }
      : null,
    timestamp: msg.createdAt,
    /** ADR-036: реальные значения секретов — только читателю с правом раскрытия. */
    metadata: opts?.redactSecrets ? redactSecretValues(msg.metadata) : msg.metadata || null,
    source: msg.source || null,
    tool_calls: (msg.metadata?.tool_results as Array<Record<string, unknown>>) || msg.toolCalls || null,
    tool_call_id: msg.toolCallId || null,
  };
}

/**
 * ADR-118 §4: снимок сообщения для события `message.enqueued` — сообщение
 * поставлено в очередь и ждёт материализации.
 *
 * Поля — те же, что у сообщения в списке, но **без `ord`**: записи в истории
 * ещё нет, `ord` выдаётся только при материализации.
 *
 * Реальные значения секретов из `metadata.secrets` вырезаются (ADR-036):
 * событие уходит в канал сессии, а обфускация текста уже выполнена при
 * постановке (`enqueueUserMessage`) — реального секрета в снимке быть не
 * должно.
 *
 * Тот же снимок уходит в ответе `202` на приём сообщения (ADR-118 §3,
 * аддитивное поле `message`): клиент вставляет реплику сразу в окончательном
 * виде — раскрытые сниппеты, части-вложения, метаданные. Там адресат —
 * отправитель запроса, поэтому значения секретов решает вызывающий
 * (`redactSecrets: false` — читателю с правом раскрытия, как в `GET /messages`).
 */
export function serializeEnqueuedMessage(
  msg: Message,
  opts?: { redactSecrets?: boolean },
): EnqueuedMessageSnapshot {
  return {
    id: msg.id,
    role: msg.role,
    ...(msg.author ? { author: msg.author } : {}),
    content: msg.content,
    parts: msg.parts.map((p) => ({ id: p.id, type: p.type, data: p.data })),
    metadata: (opts?.redactSecrets === false
      ? msg.metadata || null
      : redactSecretValues(msg.metadata) ?? null),
    created_at: msg.createdAt,
  };
}

/**
 * Сводка проекта для **списка** (`GET /api/v2/projects`).
 *
 * Тяжёлые поля не входят: `log` (журнал проекта — растёт с числом записей) и
 * `plan` (структура плана ADR-039). Остальные поля детали сохраняются: список
 * должен отдавать всё, что нужно дереву проектов (имя, иконка, цвет, участники,
 * workspace, репозитории, MCP-скоуп, политика памяти, статус-сообщения).
 *
 * Полный DTO (`log`/`plan`) — в детали `GET /api/v2/projects/:id`.
 */
export function serializeProjectSummary(project: Project) {
  return {
    id: project.id,
    origin: 'local' as const,
    name: project.name,
    owner_id: project.ownerId,
    members: project.members,
    /**
     * PROP-133 §3.2: гранты группам (`null` — групп нет).
     */
    group_members: project.groupMembers ?? null,
    /**
     * PROP-133 §3.2: роль для всех пользователей инстанса (`null` — проект
     * не опубликован).
     */
    everyone_role: project.everyoneRole ?? null,
    /**
     * PROP-133 §3.2: **производное** состояние видимости (`author` —
     * только автор, `selected` — выбранные пользователи/группы, `all` —
     * всем пользователям). Не хранится в проекте — считается из состояния
     * списка доступа.
     */
    visibility: deriveProjectVisibility(project),
    description: project.description,
    current_task: project.currentTask,
    invariants: project.invariants,
    /**
     * Авторство/время записи инвариантов (camelCase — как `mcp`/`llm`);
     * `null` — метаданных нет (legacy-проект или инварианты не писали).
     */
    invariants_meta: project.invariantsMeta ?? null,
    /**
     * Список инвариантов — источник истины (у legacy-проекта — один элемент
     * с id `legacy`, мета — из `invariants_meta`). `invariants` — производный
     * текст, оставлен для старых клиентов.
     */
    invariants_list: normalizeProjectInvariants(project),
    icon: project.icon || null,
    color: project.color || null,
    workspace: project.workspace || null,
    repos: project.repos || null,
    /** ADR-071 §2.4: проектный скоуп MCP (owner/lead). */
    mcp: project.mcp ?? null,
    /** ADR-107: политика памяти проекта (`{enabled}`; null — наследует). */
    memory: project.memory ?? null,
    /**
     * PROP-135 Ф6a: профиль исполнения проекта и потолок разрешённых профилей
     * (`null` — наследует профиль инстанса, ограничений нет).
     */
    executor: project.executor ?? null,
    /**
     * п.13: дефолтный агент/модель проекта и allowlist агентов/моделей
     * (`null` — секции нет: дефолт инстанса, ограничений нет).
     */
    llm: project.llm ?? null,
    status_messages: (project.statusMessages || []).map((sm: StatusMessage) => ({
      id: sm.id,
      text: sm.text,
      type: sm.type,
      timestamp: sm.timestamp,
    })),
    created_at: project.createdAt,
    updated_at: project.updatedAt,
    /** PROP-154 (Ф1): момент архивации проекта (NULL — не в архиве; «Архив проектов» через `includeArchived`). */
    archived_at: project.archivedAt ?? null,
  };
}

/**
 * DTO метаданных инвариантов → доменная мета (`ProjectInvariantsMeta`).
 *
 * Нужна десериализации импорта архива проекта (портативный импорт, fork
 * удалённого проекта): в DTO поля — camelCase внутри `invariants_meta`.
 * Неизвестные/нестроковые поля отбрасываются; нет объекта — `undefined`.
 */
export function deserializeInvariantsMeta(dto: unknown) {
  if (!dto || typeof dto !== 'object' || Array.isArray(dto)) return undefined;
  const src = dto as Record<string, unknown>;
  const meta = {
    ...(typeof src.createdBy === 'string' ? { createdBy: src.createdBy } : {}),
    ...(typeof src.createdAt === 'string' ? { createdAt: src.createdAt } : {}),
    ...(typeof src.updatedBy === 'string' ? { updatedBy: src.updatedBy } : {}),
    ...(typeof src.updatedAt === 'string' ? { updatedAt: src.updatedAt } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * DTO списка инвариантов (`invariants_list`) → доменный список.
 *
 * Валидация минимальная: элементы-объекты с `text: string` (пустые
 * пропускаются), `id` — строка либо сгенерированный id; мета-поля — строки
 * (camelCase). Не массив → `undefined` (признак legacy-формата).
 */
export function deserializeProjectInvariantsList(dto: unknown): ProjectInvariant[] | undefined {
  if (!Array.isArray(dto)) return undefined;
  const items: ProjectInvariant[] = [];
  for (const raw of dto) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const src = raw as Record<string, unknown>;
    if (typeof src.text !== 'string') continue;
    const text = src.text.trim();
    if (!text) continue;
    const id = typeof src.id === 'string' && src.id.trim() ? src.id : generateId();
    items.push({
      id,
      text,
      ...(typeof src.createdBy === 'string' ? { createdBy: src.createdBy } : {}),
      ...(typeof src.createdAt === 'string' ? { createdAt: src.createdAt } : {}),
      ...(typeof src.updatedBy === 'string' ? { updatedBy: src.updatedBy } : {}),
      ...(typeof src.updatedAt === 'string' ? { updatedAt: src.updatedAt } : {}),
    });
  }
  return items;
}

/**
 * DTO записи журнала → доменная запись (`ProjectLogEntry`).
 *
 * Нужна там, где записи приходят извне (импорт архива проекта, fork
 * удалённого проекта): DTO — snake_case, домен — camelCase. Без маппинга
 * `createdAt`/`sessionId` терялись бы, и запись в журнале выглядела бы
 * «без времени».
 */
export function deserializeLogEntry(dto: Record<string, unknown>) {
  return {
    id: String(dto.id ?? ''),
    text: String(dto.text ?? ''),
    createdAt: String(dto.created_at ?? dto.createdAt ?? ''),
    ...(dto.session_id ?? dto.sessionId
      ? { sessionId: String(dto.session_id ?? dto.sessionId) }
      : {}),
    ...(dto.author ? { author: String(dto.author) } : {}),
    ...(dto.updated_at ?? dto.updatedAt
      ? { updatedAt: String(dto.updated_at ?? dto.updatedAt) }
      : {}),
    ...(dto.updated_by ?? dto.updatedBy
      ? { updatedBy: String(dto.updated_by ?? dto.updatedBy) }
      : {}),
  };
}

/**
 * Полный DTO проекта (деталь `GET /api/v2/projects/:id`, ответы мутаций).
 *
 * = сводка списка + `plan` (ADR-039). Журнала (`log`) здесь **нет**: он
 * вынесен из детали проекта (PROP-054) — единственный источник записей —
 * постраничный endpoint `GET /api/v2/projects/:id/log`.
 *
 * Для портативного архива проекта (экспорт/импорт) журнал нужен — там
 * используется `serializeProjectArchive` (та же сводка + `log`).
 */
export function serializeProject(project: Project) {
  return {
    ...serializeProjectSummary(project),
    plan: project.plan ?? null,
  };
}

/**
 * DTO проекта для **портативного архива** (ADR-091 §6): сводка + `plan` +
 * `log`. Отличается от `serializeProject` (детали API) только журналом —
 * экспорт/импорт проекта переносит журнал целиком.
 *
 * ADR-140 Ф3: состояние доступа (`members`/`group_members`/`everyone_role`/
 * `visibility`) в архив **не попадает** — импорт его и так игнорирует, а id
 * пользователей/групп чужого инстанса в переносимом архиве бессмысленны.
 */
export function serializeProjectArchive(project: Project) {
  const {
    members: _members,
    group_members: _groupMembers,
    everyone_role: _everyoneRole,
    visibility: _visibility,
    ...base
  } = serializeProject(project);
  return {
    ...base,
    log: (project.log || []).map((e) => ({
      id: e.id,
      text: e.text,
      created_at: e.createdAt,
      session_id: e.sessionId || null,
      author: e.author || null,
      updated_at: e.updatedAt || null,
      updated_by: e.updatedBy || null,
    })),
  };
}
