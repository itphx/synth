import type { PermissionConfig, PermissionRuleMeta, McpServerToolSettings } from './permission.js';
import type { Message, Part } from './message.js';
import type { PromptState } from './prompt.js';
import type { SessionWorktree } from './worktree.js';
// ADR-117: тир усилия (effort) — значение, общее для агента и сессии.
import type { EffortLevel } from './llm.js';
// PROP-145 (шаг 4a): ссылка на запись vault вместо реального значения.
import type { VaultSecretScopeRef } from './vault-secrets.js';

/**
 * PROP-145 (шаг 4a): ссылка из карты обфускации на запись vault.
 *
 * Скоуп + id записи — то, чем потребитель адресует секрет в порту
 * `VaultSecretRepository` (`{ scope, projectId }`, `secretId`). Значения здесь
 * нет и быть не может: оно живёт только в vault и раскрывается на границе
 * (деобфускация в точке потребления) через `reveal()`.
 */
export type ObfuscationSecretRef = VaultSecretScopeRef & { secretId: string };

// --- SessionOrigin ---
export type SessionOrigin = 'user' | 'fork' | 'subagent';

/**
 * Машинный код отказа «пользовательский ввод в дочернюю сессию саб-агента
 * запрещён» (решение владельца: UI + ядро).
 *
 * Дочерняя сессия — ребёнок агента: её ведёт цикл саб-агента, а человек в неё
 * не пишет. Служебные пути (тул `task` с `delivery: steer|queue`,
 * `POST /:id/resume-subagent`, `POST /:id/recovery/retry`) работают через
 * `sessionManager` напрямую и запретом не затрагиваются.
 */
export const SUBAGENT_INPUT_BLOCKED_CODE = 'SUBAGENT_INPUT_BLOCKED' as const;

/**
 * Признак дочерней сессии саб-агента: ребёнок (`parentId`) с происхождением
 * `'subagent'`. Единая проверка для всех точек ввода (HTTP-роут промпта,
 * WS `send_message`, `POST /queue/:sessionId/steer`) — чтобы правило не
 * разъезжалось между ними.
 */
export function isSubagentChildSession(
  session: { parentId?: string | undefined; sessionOrigin?: SessionOrigin | undefined } | null | undefined,
): boolean {
  if (!session) return false;
  return !!session.parentId && session.sessionOrigin === 'subagent';
}

// --- Session ---
export interface SessionStatus {
  blocked?: string;
  blockedAt?: string;
  /**
   * Идентификатор процесса инстанса, поставившего блокировку
   * (`SessionManager.instanceId`). Аддитивное поле: по нему восстановление
   * после рестарта отличает живую блокировку текущего процесса от маркера,
   * оставшегося от убитого (rolling update). Отсутствие = legacy-запись,
   * считается чужой.
   */
  blockedOwner?: string;
  /**
   * Персистентный флаг запроса отмены генерации (кнопка «Стоп», `/stop`).
   * Живёт в JSON-хранилище (ADR-005): позволяет остановить сессию, когда
   * `currentStream`/cancel-token ещё не установлены (очередь, backoff).
   * Сбрасывается процессором очереди после обработки.
   */
  cancelRequested?: boolean;
  /** Время запроса отмены (ISO) — для диагностики/аудита. */
  cancelRequestedAt?: string;
  /**
   * Обработка очереди осознанно остановлена: «Стоп» при непустой очереди или
   * `queue.stalled` (потеря процессора). После рестарта такие сессии **не**
   * автозапускаются — пользователь возобновляет вручную
   * (`POST /queue/:id/resume` или новое сообщение).
   */
  queueStopped?: boolean;
  /** Время остановки обработки очереди (ISO) — для диагностики/аудита. */
  queueStoppedAt?: string;
  /**
   * Durable-счётчик автовосстановления прерванного хода (ADR-149) —
   * бюджет попыток на ход + детект crash-loop. Живёт в JSON-документе сессии
   * (файловое хранилище и PostgreSQL — одно и то же поле), поэтому переживает
   * рестарт инстанса.
   *
   * Сбрасывается терминальным статусом хода (ход завершился — бюджет не
   * израсходован) и ручным повтором восстановления (`recovery/retry`).
   * Отсутствие поля = «автовосстановление ещё не пробовали».
   */
  recovery?: SessionRecoveryState;
  /**
   * Чем закончился **последний** ход сессии — durable-отметка для списков
   * (левое дерево UI красит название сессии, не читая историю).
   *
   * Записывается точечной мутацией метаданных по завершении хода
   * финализатором (`engine/orchestrator/phases/process-finalize.ts`) и
   * обработчиком терминальной ошибки LLM
   * (`engine/orchestrator/errors.ts`). На старте нового хода **не
   * сбрасывается**: клиент показывает цвет только при `activity === 'idle'`,
   * а следующий финализатор перезапишет значение.
   *
   * Поле аддитивное: отсутствие = legacy-сессия (или ход ещё ни разу не
   * завершался) — `last_turn: null` в DTO.
   */
  lastTurn?: SessionLastTurn;
  /**
   * Ключ исхода последнего хода, который **какой-либо** клиент уже просмотрел
   * (серверная метка «просмотрено», ADR-118 §1).
   *
   * Пишется точечной мутацией меты (`mutateMeta`, как `lastTurn`) из
   * `POST /api/v2/sessions/:id/view`; публикуется в `session.updated` сводкой
   * (без истории) — поле доезжает до дерева у всех клиентов без перезагрузки.
   * Формат ключа — `"<outcome>|<at>"` (тот же, что у клиентского `turnKey`):
   * клиент сверяет его с текущим `status.lastTurn` на равенство.
   *
   * `null`/отсутствие — исход не просмотрен (legacy-сессия, ход ни разу не
   * завершался или метку ещё не ставили). Поле аддитивное: старый сервер его
   * не отдаёт, клиент работает от локальной метки (`ackedTurnKey`).
   */
  viewedTurnKey?: string | null;
  /**
   * Ключ исхода последнего хода, для которого человек **снял плашку ошибки**
   * (durable-аналог локальной отметки `dismissedDurableErrorBySession`).
   *
   * Плашка финальной ошибки — проекция серверного `lastTurn`: если повторять
   * уже нечего (`POST /api/v2/sessions/:id/recovery/retry` ответил
   * `200 {status:'nothing_to_resume'}`), сервер исход не меняет, и без отметки
   * плашка возвращалась бы на каждом устройстве и после каждой перезагрузки.
   * Пишется точечной мутацией меты (`mutateMeta`, как `lastTurn`) из
   * `POST /api/v2/sessions/:id/dismiss-error`; публикуется сводкой в
   * `session.updated` (без истории) — отметка видна всем клиентам.
   *
   * Формат ключа — `turnKey` (`"<outcome>|<at>"`, тот же, что у
   * `viewedTurnKey`): клиент сравнивает его с текущим `lastTurn` **на
   * равенство**. Смена исхода (новый `outcome`/`at`) делает отметку
   * недействительной автоматически — плашка показывается снова.
   *
   * `null`/отсутствие — отметки нет (legacy-сессия, сервер старше поля или
   * человек плашку не снимал). Поле аддитивное.
   */
  dismissedErrorTurnKey?: string | null;
}

/**
 * Исход последнего хода сессии: грубый класс + конкретная причина.
 *
 * `outcome` — то, по чему UI принимает решение о цвете (красный — `error`,
 * зелёный — `completed`, нейтрально — `stopped`/`cancelled`/`limit`);
 * `reason` — конкретная причина остановки (union `StopReason` ядра,
 * `engine/stop-reason.ts`; здесь `string`, чтобы shared не зависел от core),
 * если она известна.
 */
export interface SessionLastTurn {
  outcome: SessionLastTurnOutcome;
  /** Конкретная причина (`StopReason`: `provider_error`, `steps_limit`, …). */
  reason?: string;
  /** Момент записи (ISO). */
  at: string;
}

/** Грубый класс исхода хода (`status.lastTurn.outcome`). */
export type SessionLastTurnOutcome =
  /** Ход завершился нормально (ответ модели получен). */
  | 'completed'
  /** Ход оборван ошибкой (провайдер/движок/пустой ответ) — критический исход. */
  | 'error'
  /** Ход остановлен лимитом (шаги/итерации/бюджет вывода). */
  | 'limit'
  /** Ход остановлен решением (пользовательский «Стоп», отказ прав). */
  | 'stopped'
  /** Ход отменён внешней причиной (остановка стрима/инстанса). */
  | 'cancelled';

/**
 * Состояние автовосстановления прерванного хода (ADR-149).
 *
 * - `attempts` — сколько раз инстанс автоматически возобновлял прерванный ход;
 * - `attemptsAt` — метки попыток (ISO), хранится хвост (≤ 10 записей): по ним
 *   считается crash-loop (N попыток за M минут);
 * - `lastAt` — момент последней попытки (ISO).
 */
export interface SessionRecoveryState {
  /** Сколько раз инстанс автоматически возобновлял прерванный ход. */
  attempts: number;
  /** Моменты попыток (ISO, храним последние ≤10) — детект crash-loop. */
  attemptsAt: string[];
  /** Момент последней попытки (ISO). */
  lastAt?: string;
}

export const PLAN_MODES = ['auto', 'strict', 'off'] as const;
export type PlanMode = (typeof PLAN_MODES)[number];

export const SESSION_MODES = ['plan', 'act', 'yolo'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

/**
 * Instance-wide дефолты оптимизации контекста для **новых** сессий.
 *
 * Источник — `context.defaults` (config.yaml) с runtime-override
 * (`/api/v2/settings/context-defaults`). Применяются только при создании
 * сессии: явные `settings` запроса приоритетнее, существующие сессии не
 * меняются.
 */
export interface ContextDefaults {
  /**
   * Режим сжатия контекста:
   * - `summarization` — итоги беседы (обобщённые выводы, в т.ч. по tool-вызовам);
   * - `compaction` — рабочее состояние по коду/проекту (детали, пути, команды);
   * - `none`/`sliding_window` — без сжатия в SUMMARY.
   *
   * `sticky_notes` — legacy-значение сессий, в дефолтах и UI не предлагается:
   * заметки работают независимо от стратегии.
   */
  contextOptimization: 'none' | 'sliding_window' | 'summarization' | 'compaction';
  summarizationEnabled: boolean;
  summarizationTriggerMode: 'messages' | 'tokens';
  /** Число сообщений до запуска суммаризации. */
  summarizeAfterN: number;
  /** Порог суммаризации в процентах окна модели (1..100). */
  summarizeTokenThreshold: number;
  /**
   * @deprecated Новый движок сжатия не использует head/tail: граница хвоста
   * считается по токенам (`summarizationKeepTokens`/`compactionKeepTokens`).
   * Поле оставлено для обратной совместимости схем/сохранённых настроек.
   */
  summarizationHeadMessages: number;
  /** @deprecated См. `summarizationHeadMessages`. */
  summarizationTailMessages: number;
  /** Хвост дословно для режима суммаризации (токены); `0` — без хвоста. */
  summarizationKeepTokens: number;
  /** Хвост дословно для режима компактизации (токены). */
  compactionKeepTokens: number;
  /** Порог компактизации в процентах окна модели (1..100). */
  compactionTokenThreshold: number;
  slidingWindowMode: 'messages' | 'tokens';
  slidingWindowMessageLimit: number;
  /** Порог скользящего окна в процентах окна модели (1..100). */
  slidingWindowTokenThreshold: number;
}

/**
 * ADR-071 §2.3: политика включения инструментов в запрос.
 * - `consistency` — в запрос идут все определения, недоступность кодируется
 *   permission-слоем (`unavailable(mode|role)`); приоритет — валидность кэша;
 * - `available` — в запрос идут только доступные агенту/режиму/роли тулы;
 *   приоритет — экономия контекстного окна;
 * - `auto` — выбор по провайдеру/модели: локальные → `available`, облачные → `consistency`.
 */
export const TOOLS_POLICIES = ['consistency', 'available', 'auto'] as const;
export type ToolsPolicy = (typeof TOOLS_POLICIES)[number];

/**
 * Режим предъявления инструментов модели (ортогонален политикам
 * `tools.policy`/`mcp.policy`, которые отвечают на вопрос «какие тулы
 * допустимы»):
 * - `direct` — все допустимые схемы в `tools` (прежнее поведение);
 * - `search` — always-on набор + каталог `tools.catalog` + тул `tool_search`;
 * - `auto` — `search`, если число допустимых тулов больше `tools.modeThreshold`,
 *   иначе `direct`.
 */
export const TOOLS_MODES = ['direct', 'search', 'auto'] as const;
export type ToolsMode = (typeof TOOLS_MODES)[number];

export const TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export const TODO_PRIORITIES = ['high', 'medium', 'low'] as const;
export type TodoPriority = (typeof TODO_PRIORITIES)[number];

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  /** Приоритет пункта; отсутствует — «без приоритета» (снят пользователем). */
  priority?: TodoPriority;
  /** Связь с пунктом плана проекта (ADR-039). */
  planItemId?: string;
  /**
   * Кто создал пункт (userId принципала хода/запроса либо `local`). Ставит
   * сервер при создании; у старых (legacy) пунктов поле отсутствует.
   * Аддитивное поле — правка пункта (`update`) его не меняет.
   */
  createdBy?: string;
  /**
   * Когда создан пункт (ISO). Ставит сервер при создании; у старых пунктов
   * отсутствует. Аддитивное поле — `update`/`reorder` его не меняют.
   */
  createdAt?: string;
}

export const REASONING_LEVELS = ['default', 'none', 'low', 'medium', 'high'] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export interface SessionSettings {
  provider?: string;
  model?: string;
  /**
   * Кто выставил эффективную пару `provider`/`model`:
   * - `'agent'` — пара зафиксирована агентом с фиксированной моделью
   *   (`AgentDefinition.provider`/`model`), прежняя пользовательская пара
   *   сохранена в `modelBeforeAgent`;
   * - `'user'` — пара выбрана пользователем (или восстановлена из
   *   `modelBeforeAgent` при переключении на агента без фиксированной модели).
   *
   * Server-managed: клиент это поле не задаёт (PATCH его игнорирует).
   */
  modelSource?: 'agent' | 'user';
  /**
   * Прежняя пользовательская пара `provider`/`model`, сохранённая при
   * фиксации модели агентом (для возврата при переключении на агента без
   * фиксированной модели). Server-managed.
   */
  modelBeforeAgent?: { provider?: string; model?: string };
  /**
   * ADR-156: id модель-группы (балансира), выбранной в чате.
   *
   * Группа задана — пара `provider`/`model` хранит **фактический результат**
   * резолва варианта (выбор делается на границе хода и фиксируется в этих же
   * полях): в историю, счётчики и события идёт фактическая пара, а группа —
   * только «как выбрано». Правило приоритета: явная пара агента сильнее
   * группы (агент объявил модель — балансир не участвует).
   */
  modelGroup?: string;
  /** Уровень размышлений модели. Для openai/generic — reasoning_effort, anthropic — thinking, ollama — think. */
  reasoningLevel?: ReasoningLevel;
  /**
   * ADR-117: явный тир усилия (effort) сессии — `low|medium|high|xhigh|max`.
   *
   * Приоритет при выборе тира на LLM-вызов:
   * `ChatOptions.effort` → `agent.effort` → это поле →
   * `effortForReasoningLevel(agent.reasoningLevel ?? reasoningLevel)`.
   * Нужен для `xhigh`/`max`: из `reasoningLevel` они не выводятся (шкалы не
   * совпадают). Параметр уходит провайдеру только при
   * `compatibility.supportsEffortUpdates` у модели.
   */
  effort?: EffortLevel;
  /**
   * Температура генерации. `undefined` — дефолт модели: поле `temperature`
   * вообще не отправляется провайдеру (не подменяется на 0.7).
   */
  temperature?: number;
  maxTokens: number;
  systemPrompt?: string;
  debugEnabled: boolean;
  streamEnabled: boolean;
  agentRole?: string;
  /**
   * PROP-135 Ф4a: имя профиля исполнения сессии (`execution.remote.profiles`).
   *
   * Порт тулов сессии выбирает роутер по этому имени (см.
   * `packages/core/src/execution/router.ts`). Не задан — профиль по умолчанию
   * (`execution.remote.defaultProfile`). Полный binding профиля
   * (`task.executor_profile` → `agentDefinition.executorProfile` →
   * `project.executor.profile`) — Ф6; на этом шаге поле только в типах.
   */
  executorProfile?: string;
  /**
   * PROP-135 (браузерный контур): профиль браузерного пула сессии
   * (`execution.remote.browserProfiles`). Не задан — наследуется профиль
   * агента/проекта/инстанса (`execution.remote.browserProfile`).
   */
  browserProfile?: string;
  /** ADR-071 §2.4: явно включённые в сессии серверы (session level). */
  mcpServers?: string[];
  /**
   * ADR-071 §2.4: явные opt-out серверы сессии (включая системные). Вычитаются
   * из эффективного набора (`(seed ∪ enabled) − disabled`).
   */
  mcpDisabledServers?: string[];
  /**
   * ADR-071 §2.4: СНАПШОТ MCP-серверов «по умолчанию» на момент создания сессии
   * (снимок `project.defaultOn` либо системного дефолта `enabledByDefault`).
   * Изменение дефолта проекта/системы не влияет на существующие сессии.
   */
  mcpDefaultOn?: string[];
  /**
   * `sticky_notes` — legacy-значение сессий (сохранённые сессии продолжают
   * валидироваться), в дефолтах и UI не предлагается: заметки работают
   * независимо от стратегии.
   */
  contextOptimization: 'none' | 'sliding_window' | 'summarization' | 'compaction' | 'sticky_notes';
  slidingWindowMode: 'messages' | 'tokens';
  slidingWindowMessageLimit: number;
  slidingWindowTokenThreshold: number;
  summarizationEnabled: boolean;
  summarizationTriggerMode: 'messages' | 'tokens';
  summarizeAfterN: number;
  summarizeTokenThreshold: number;
  /** @deprecated Новый движок сжатия не использует head/tail (см. `summarizationKeepTokens`). */
  summarizationHeadMessages: number;
  /** @deprecated См. `summarizationHeadMessages`. */
  summarizationTailMessages: number;
  /** Хвост дословно для режима суммаризации (токены); `0` — без хвоста. */
  summarizationKeepTokens: number;
  /** Хвост дословно для режима компактизации (токены). */
  compactionKeepTokens: number;
  /** Порог компактизации в процентах окна модели (1..100). */
  compactionTokenThreshold: number;
  showInterview: boolean;
  websocketEnabled: boolean;
  language?: string;
  // === Роутинг (ADR-034) ===
  routingEnabled: boolean;
  routingStrategy: 'content' | 'cost' | 'content+cost' | 'auto';
  routingContent: {
    coding?: { provider: string; model: string };
    chat?: { provider: string; model: string };
    research?: { provider: string; model: string };
  };
  routingEscalation: {
    enabled: boolean;
    fallbackProvider: string;
    fallbackModel: string;
    checks: ('min_length' | 'constraint' | 'self_check')[];
    minLength: number;
  };
  routingCost: {
    enabled: boolean;
    cheapProvider: string;
    cheapModel: string;
    maxCheapTokens: number;
  };
  subagentRouting: {
    enabled: boolean;
    model?: string;
    provider?: string;
  };
  /** Категория, установленная моделью через classify_conversation. Приоритет над keyword-классификатором. */
  routingCategory?: 'coding' | 'chat' | 'research';
  // === Микро-слой (ADR-035) ===
  /** Включить микро-слой: обработка простых запросов без LLM (приветствия, классификация, enum-решения). */
  microFirst: boolean;
  /** Порог уверенности микро-слоя. confidence >= порог → OK, иначе UNSURE → LLM fallback. */
  microConfidenceThreshold: number;
  /** Включить embedding-слой в микро-каскаде. */
  embeddingEnabled: boolean;
  /** Провайдер для embedding-модели. */
  embedProvider?: string;
  /** Модель для embedding. */
  embedModel?: string;
  /**
   * ADR-084: включить decision-уровень в микро-каскаде (перед локальной LLM).
   * Не задано — берётся `config.decision.enabled`; `false` — принудительное
   * отключение уровня в сессии.
   */
  decisionFirst?: boolean;
  // === Permissions (ADR-029) ===
  /** Гранулярные permissions сессии. Приоритетнее глобальной секции permission в config.yaml. */
  permission?: PermissionConfig;
  /**
   * Авторство и время выдачи сессионных allow-правил (ADR-029).
   * Server-managed, аддитивное: пишется ядром рядом с правкой
   * `settings.permission`; у старых сессий поля нет — UI показывает «—».
   */
  permissionRuleMeta?: PermissionRuleMeta[];
  /** Доступность MCP-инструментов по режимам plan/act (serverName → настройки). */
  mcpToolSettings?: Record<string, McpServerToolSettings>;
  // === Инструменты (ADR-071 §2.3) ===
  /**
   * Per-session override политики включения **встроенных** инструментов. Если
   * задан — перекрывает глобальную `tools.policy` из config.yaml. `auto`
   * резолвится по провайдеру/модели текущего запроса.
   */
  toolsPolicy?: ToolsPolicy;
  /**
   * Per-session override политики включения **MCP**-инструментов. Если задан —
   * перекрывает глобальную `mcp.policy` из config.yaml. Независима от
   * `toolsPolicy`; `auto` резолвится по провайдеру/модели текущего запроса.
   */
  mcpPolicy?: ToolsPolicy;
  /**
   * Per-session override режима предъявления инструментов (`tools.mode`).
   * Если задан — перекрывает глобальный `tools.mode` из config.yaml.
   */
  toolsMode?: ToolsMode;
  /**
   * Режим `search`: имена deferred-тулов, загруженных через `tool_search`
   * (порядок — от старых к новым; потолок — `tools.maxLoaded`). Сбрасывается
   * при компактизации/суммаризации контекста.
   */
  deferredToolsLoaded?: string[];
  // === Plan/Act (ADR-025, ADR-028) ===
  /** Строгость цикла Plan→Build: auto — модель сама решает, strict — план обязателен, off — планирование отключено. */
  planMode?: PlanMode;
  // === Скиллы (ADR-126 §11) ===
  /** ADR-126: явно включённые в сессии имена скиллов (session level, volatile-каталог). */
  skills?: string[];
  /** ADR-126: opt-out сессии — имена, категории или группы скиллов (volatile-каталог). */
  skillsDisabled?: string[];
  /**
   * ADR-126: СНАПШОТ скиллов «по умолчанию» на момент создания сессии (снимок
   * `project.skills.defaultOn` либо системного дефолта). Изменение дефолта
   * проекта/системы не влияет на существующие сессии.
   */
  skillsDefaultOn?: string[];
  // === LLM Gateway (ADR-036) ===
  /** Per-session override LLM Gateway (ADR-036). */
  llmGateway?: { enabled?: boolean };
}

export interface StreamInfo {
  streamId: string;
  message: string;
  agentRole?: string;
  startedAt: string;
  cancelled: boolean;
  /**
   * ADR-118 §10: идентификатор хода (`turn_...`), которому принадлежит
   * живой стрим. UI восстанавливает ход после перезагрузки страницы по этой
   * метке (в DTO — `current_stream.turn_id`); без неё группировка сегментов
   * хода и индикаторы «ход идёт» после reload ломаются.
   */
  turnId?: string;
  /**
   * Идентификатор процесса инстанса, ведущего стрим (`SessionManager.instanceId`).
   * Аддитивное поле: восстановление после рестарта снимает маркеры только
   * чужого процесса. Отсутствие = legacy-запись, считается чужой.
   */
  owner?: string;
}

/**
 * ADR-118 §5: снимок **живого шага** (in-memory, отдаётся в
 * `GET /api/v2/sessions/:id` → `current_stream.live`).
 *
 * Пока шаг стримится, его содержимое у клиента складывается из дельт. Снимок
 * позволяет открыть сессию посреди хода и увидеть всё до текущего момента, не
 * ожидая следующей дельты. `parts` — те же части, что в `part.delta`/
 * `part.updated` (детерминированные id), поэтому клиент мержит их без дублей.
 */
export interface StreamLiveSnapshot {
  /** Id сообщения шага (assistant). */
  messageId: string;
  /** Индекс шага в ходе. */
  stepIndex?: number;
  /** Id хода (`turn_...`), если известен. */
  turnId?: string;
  /** Накопленный текст шага. */
  content: string;
  /** Накопленные рассуждения шага. */
  reasoning?: string;
  /** Части шага (текст/reasoning/вызовы инструментов). */
  parts: Part[];
  /** Момент последнего обновления (ISO). */
  updatedAt: string;
}

/**
 * Персистентное состояние ретрая сессии (LLM-вызов упал с восстанавливаемой
 * ошибкой, процессор ждёт backoff перед следующей попыткой).
 *
 * Хранится вместе с сессией (файловое хранилище — поле `retry`; PostgreSQL —
 * jsonb-колонка `sessions.retry`), поэтому после перезагрузки страницы или
 * рестарта сервера клиент видит «повтор», а не «пусто». Снимается при новом
 * `stream.start`, успехе, терминальной ошибке и отмене/сбросе очереди.
 */
export interface SessionRetryState {
  /** Идентификатор стрима, чья попытка повторяется. */
  streamId: string;
  /** Номер попытки (1-based) — уже совершённых неудачных попыток. */
  attempt: number;
  /** Предел попыток (`LLM_MAX_ATTEMPTS`). */
  maxRetries: number;
  /** ISO — когда будет следующая попытка. */
  retryAt: string;
  /** Текст последней ошибки (может содержать детали провайдера). */
  error?: string;
  /**
   * ADR-041: классификация ошибки (`classifyLlmError`) — по ней плашка
   * автоповтора показывает **локализованную причину**, а не только сырой текст.
   * Аддитивное поле: у записей до его появления отсутствует (UI берёт `error`).
   */
  errorType?: string;
}

export interface Branch {
  id: string;
  parentId?: string;
  name: string;
  messages: Message[];
  createdAt: string;
}

export interface Checkpoint {
  id: string;
  sessionId: string;
  messages: Message[];
  createdAt: string;
}

export interface StickyNote {
  id: string;
  content: string;
  createdAt: string;
  updatedAt: string;
  disabled: boolean;
}

/**
 * Instance-wide лимиты заметок сессии (`context.stickyNotes`).
 *
 * Это **ограничения инстанса**, а не дефолты сессии: применяются ко всем
 * сессиям при создании/изменении заметки. Уже существующие заметки не
 * удаляются и не обрезаются — лимит действует только на новые записи.
 */
export interface StickyNotesLimits {
  /** Максимум заметок на сессию (1..1000, дефолт 50). */
  maxCount: number;
  /** Максимум символов в одной заметке (1..100000, дефолт 2000). */
  maxChars: number;
}

export interface SessionReference {
  type: 'session_reference';
  sessionId: string;
  label: string;
  messageRange: [number, number];
  autoSummary?: string;
  createdAt: string;
}

/**
 * ADR-106 Ф4: роль участника сессии — потолок хода по роли.
 *
 * Значения совпадают с ролями участника проекта (`ProjectRole`): `owner`
 * мутирует всё, `editor` мутирует, `viewer` — только чтение (инвариант 21:
 * право чтения не расширяет права на изменение).
 */
export type SessionParticipantRole = 'viewer' | 'editor' | 'owner';

/**
 * ADR-106 Ф4: участник сессии.
 *
 * Поле **аддитивное**: его отсутствие = прежнее поведение (участников нет,
 * потолок хода не сужается по роли). Для проектной сессии участники
 * **выводятся** из проекта (владелец + участники) при чтении — дублировать
 * вручную не нужно; для личной сессии участник — только владелец.
 */
export interface SessionParticipant {
  /** Идентификатор пользователя (тот же id, что у владельца сессии/проекта). */
  userId: string;
  /** Роль участника (потолок хода). */
  role: SessionParticipantRole;
  /** ISO-8601 — когда участник добавлен (для явного списка). */
  addedAt?: string;
}

export interface Session {
  id: string;
  title?: string;
  /** Канонический ключ иконки (PROJECT_ICON_KEYS); legacy-значения → undefined. */
  icon?: string;
  /** Канонический ключ цвета (PROJECT_COLOR_KEYS); невалидные значения сбрасываются. */
  color?: string;
  sessionOrigin: SessionOrigin;
  parentId?: string;
  /**
   * ADR-155 п. 5: id `tool_call_id` вызова `task` **в родителе**, которым создана
   * эта дочерняя сессия (`parentId` — родитель, это поле — конкретный вызов).
   *
   * Зачем durable-связка: id вызова живёт только в событиях прогона, а после
   * рестарта инстанса открытый `assistant(tool_calls)` надо **доиграть** —
   * закрыть свой вызов результатом ребёнка ровно с тем же `tool_call_id`
   * (ADR-155 п. 4). Без этой записи непонятно, какой ребёнок закрывает какой
   * вызов; по ней же строится бар саб-агента в UI после рестарта.
   *
   * Пишется только при создании ребёнка тулом `task` (`engine/tools/task/`),
   * в том числе в режимах контекста с форком. У сессий, созданных до ADR-155
   * (и у сессий, созданных человеком/внешним событием), поля нет — это
   * аддитивное поле, отсутствие = «связки нет».
   */
  parentCallId?: string;
  branchPoint?: string;
  /** Флаг «план утверждён через plan_exit» (ADR-039), нужен для strict-режима ADR-028. */
  planApproved?: boolean;
  /** Текущий runtime-режим сессии (ADR-025): 'plan' — только чтение, 'act' — полный доступ. */
  mode?: SessionMode;
  /**
   * ADR-106 Ф4 (шаг C): режим **по принципалу** — переопределения режима сессии
   * для отдельных участников (ключ — id пользователя-участника).
   *
   * Режим — свойство хода, а не только сессии: `yolo`, выставленный одним
   * участником, действует **только на его ходы** и не снимает подтверждения у
   * других участников. Пусто/отсутствует — у всех участников режим сессии
   * (`mode`), т.е. прежнее поведение.
   */
  modeByPrincipal?: Record<string, SessionMode>;
  /** Todo-список сессии (тул todo_write), как в OpenCode. */
  todos?: TodoItem[];
  /**
   * ADR-070 §2.4/§2.7: состояние промпта per-agent (ключ — agentRole или
   * `__default__`). Пишется только при смене generation.
   */
  promptStates?: Record<string, PromptState>;
  /**
   * Карта обфускации LLM Gateway (ADR-036). Живёт всю сессию независимо от
   * глобального тумблера.
   *
   * **Legacy-носитель значений.** Здесь лежат только значения, задетектированные
   * паттернами (`secret-detector`) и не найденные в vault: другой записи для них
   * нет, и без значения плейсхолдер не восстановить. Значения, пришедшие из
   * vault (PROP-145 шаг 4a), пишутся **ссылками** в `obfuscationRefs` — новое
   * поведение только туда, `obfuscationMap` не пополняется.
   */
  obfuscationMap?: Record<string, string>;
  /**
   * PROP-145 (шаг 4a): «плейсхолдер → ссылка на запись vault».
   *
   * Значение плейсхолдера берётся из vault в момент деобфускации (кэш значений —
   * `engine/gateway/secret-values-cache.ts`), поэтому документ сессии секретов не
   * содержит: удаление секрета в vault делает плейсхолдер нерасшифровываемым
   * (он остаётся как есть, без падения). Поле аддитивное: у сессий, созданных до
   * шага 4a, его нет — работает legacy-карта.
   */
  obfuscationRefs?: Record<string, ObfuscationSecretRef>;
  userId?: string;
  ownerId?: string;
  projectId?: string;
  /**
   * Маркер источника при переносе между инстансами (publish/import): id сессии
   * в исходном мире. Используется как **ключ дедупликации повторного импорта** —
   * повторная загрузка той же сессии в тот же проект обновляет существующую
   * запись, а не создаёт дубль. Поле аддитивное: у сессий, созданных локально
   * (и у записей до появления поля), оно отсутствует.
   */
  sourceSessionId?: string;
  /**
   * ADR-114: привязка сессии к git-worktree — рабочий каталог сессии.
   * Аддитивное поле: сессии, созданные до ADR-114, его не имеют и работают
   * как прежде (каталог — `project.workspace`).
   */
  worktree?: SessionWorktree;
  /**
   * ADR-106 Ф4: участники сессии (потолок хода по роли). Аддитивное поле:
   * отсутствие = прежнее поведение. Для проектной сессии участники выводятся
   * из проекта при чтении (`engine/authority/participants.ts`).
   */
  participants?: SessionParticipant[];
  messages: Message[];
  pendingMessages: Message[];
  /**
   * ADR-104: очередь инъекций (steering) — сообщения, отправленные во время
   * активного хода (`mode: 'steer'`). Отдельно от `pendingMessages`: оркестратор
   * вычитывает её на границе шага и вплетает в контекст текущего хода.
   * Необязательное поле — сессии, созданные до ADR-104, его не имеют.
   */
  steerInbox?: Message[];
  status: SessionStatus;
  settings: SessionSettings;
  mcpServers?: string[];
  checkpoints: Checkpoint[];
  stickyNotes: StickyNote[];
  references: SessionReference[];
  currentStream?: StreamInfo;
  /**
   * Состояние ретрая сессии (персистентное) — см. `SessionRetryState`.
   * Поле аддитивное: его отсутствие = «ретрая нет».
   */
  retry?: SessionRetryState;
  /**
   * Пакет «индивидуальные параметры провайдера»: эффективное число попыток
   * ретрая хода (`retry.maxAttempts` записи провайдера сессии → глобальный
   * `llm.maxRetries` → `LLM_MAX_ATTEMPTS`), записанное **на старте хода**
   * (`QueueProcessor.claimPending`, аддитивное durable-поле). Переживает
   * reload процесса; из него `max_retries` stop-reason/события `stream.retry`
   * берут значение (а не из голой константы 3). Отсутствие — прежнее
   * поведение: рантайм добирает значение из записи провайдера/глобального
   * дефолта при каждом ходе.
   */
  retryPolicy?: { maxAttempts: number };
  summarizationPending: boolean;
  canSummarize: boolean;
  createdAt: string;
  updatedAt: string;
  /**
   * ADR-089: ISO-8601 — время авто-архивации ephemeral-сессии (server-managed,
   * клиент задать не может). Задан — сессия скрывается из списков по умолчанию.
   */
  expiresAt?: string;
  /** ADR-089: ISO-8601 — время архивации сессии (server-managed). */
  archivedAt?: string;
  /**
   * PROP-154 (Ф4): сессия заархивирована **каскадом** архивации проекта
   * (`POST /projects/:id/archive`). Маркер нужен, чтобы разархивация проекта
   * поднимала только те сессии, которые он сам и погасил: заархивированные
   * вручную остаются в архиве.
   *
   * Снимается вместе с `archivedAt` (разархивация сессии или проекта); у сессий,
   * заархивированных вручную, не ставится никогда (остаётся `undefined`).
   * Аддитивное поле: сессии, созданные до появления поля, читаются как «не
   * каскадная».
   */
  archivedByProject?: boolean;
  /**
   * PROP-154 (Ф3): момент отметки «сессия завершена» (server-managed, рут
   * `POST /sessions/:id/complete`). Видна всем (DTO `completed_at`), в дереве —
   * зелёная галочка. Снимается руками (тот же рут) и автоматически при
   * появлении не-`completed` пункта ToDo (шов записи списка todo).
   */
  completedAt?: string;
  /**
   * PROP-154 (Ф3): id пользователя, поставившего отметку «завершена»
   * (для баннера «Сессию отметил завершённой <имя>/Вы»). `undefined` — отметки
   * нет (legacy). Аддитивное поле.
   */
  completedBy?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  /**
   * ADR-070 §2.3: доля кэшированных входных токенов сессии —
   * `cacheReadTokens / inputTokens` (0 при `inputTokens === 0`).
   */
  cacheHitRate?: number;
  /**
   * ADR-148 (этап 5) + ADR-119: **кэш** занятости контекста «прямо сейчас» —
   * `ContextOptimizer.estimatePromptTokens(session)`, то есть ровно тот счётчик,
   * что триггерит авто-сжатие (после компактизации значение отражает текущее
   * состояние, а не до-сжатый usage последнего ответа).
   *
   * Зачем в записи сессии: `context_usage` в DTO `GET /sessions/:id` раньше
   * считался на каждом чтении и проходил по всей истории — O(длины истории)
   * CPU на «лёгкий» роут. Значение пишется в двух точках хода (финализация
   * хода и успешная компактизация) точечной мутацией метаданных, а чтение
   * берёт его из записи; нет поля (legacy-сессия/до первого хода) — прежний
   * расчёт по истории.
   *
   * Поле **аддитивное**: отсутствие = кэша нет.
   */
  contextTokens?: number;
  /**
   * ADR-148 (этап 5) + ADR-119: **окно** модели на момент оценки
   * (`getContextWindow(model)`), парное к {@link contextTokens}.
   *
   * `0`/отсутствие — окно неизвестно: DTO отдаёт фолбэк-оценку
   * (`DEFAULT_CONTEXT_WINDOW`) и `estimated: true`, как и при расчёте на месте.
   */
  contextWindow?: number;
}

/**
 * Метаданные сессии — документ без истории и child-наборов.
 *
 * Используется атомарной операцией порта `SessionRepository.mutateMeta`
 * (ADR-096): «чтение → изменение → запись» метаданных под одним локом, без
 * чтения и перезаписи истории (`messages`/`checkpoints`) и связей
 * (`references`). `stickyNotes` намеренно **не входит**: в PostgreSQL это
 * отдельная child-таблица, а `mutateMeta` не имеет права её трогать
 * (иначе файловая и SQL-реализации разошлись бы по семантике).
 *
 * `pendingMessages`/`steerInbox` остаются частью метаданных: это jsonb-колонки
 * самой записи сессии (не child-таблица), малы и нужны recovery/автозапуску.
 */
export type SessionMeta = Omit<Session, 'messages' | 'checkpoints' | 'references' | 'stickyNotes'>;

// --- Queue ---
export interface QueueItem {
  message: Message;
  streamId: string;
  enqueuedAt: string;
}
