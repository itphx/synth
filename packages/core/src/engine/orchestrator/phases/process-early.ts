/**
 * ADR-095 (шаг 6b-1): ранние выходы `_processMessage` — системные сообщения
 * (суммаризация/отладка), `/`-команды и micro-first.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: порядок
 * проверок, условия, тексты, события и порядок side-effect'ов сохранены
 * дословно. `_processMessage` вызывает фазу до `try` и при непустом результате
 * возвращает его как есть (в т.ч. `{}` от micro-first). Внутренние `this._X`
 * заменены явными зависимостями (`ProcessEarlyDeps`).
 */
import type {
  DecisionConfig,
  Message,
  PlanMode,
  ReasoningLevel,
  Session,
  SessionMode,
  TokenUsage,
} from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { DebugCollector } from '../../../debug.js';
import type { SessionManager } from '../../../sessions/manager.js';
import type { PermissionEvaluator } from '../../permission/evaluator.js';
import type { AuthorityTurnContext } from '../../authority/turn.js';
import type { MicroPipeline } from '../../router/micro/index.js';
import type { AuxUsageRecorder } from '../../usage-accounting.js';
import type { UsageCost } from '../../../providers/usage.js';
import { info } from '../../../logger.js';
import { i18n as i18nMeta } from '../../system-messages.js';

/** Результат фаз `_processMessage` (структурно = `ProcessMessageResult`). */
export interface ProcessEarlyResult {
  error?: string;
  errorType?: string;
  canRetry?: boolean;
}

/** Аргументы раннего резолвинга `/`-команды (ADR-126 §1). */
export interface ProcessCommandArgs {
  session: Session;
  message: Message;
  signal: AbortSignal;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  debugCollector: DebugCollector;
  streamId: string;
  effectiveAgentRole: string | undefined;
  workingDir: string;
  /**
   * ADR-114: периметр сессии (рабочий каталог + корень проекта для сессии в
   * worktree). Передаётся в inline-shell тем же permission-слоем.
   */
  allowedRoots?: readonly string[];
  permissionEvaluator: PermissionEvaluator;
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  attempt?: number;
  /**
   * ADR-106 Ф4 (шаг B2): контекст хода (потолок + оси, посчитанные один раз
   * на ход). Inline shell проверяется тем же permission-слоем, что и обычные
   * тулы, — потолок хода для него такой же.
   */
  authorityTurn?: AuthorityTurnContext;
}

/** Зависимости `runProcessEarly`. */
export interface ProcessEarlyDeps {
  handleSummarization: (
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    debugCollector: DebugCollector,
    streamId: string,
    attempt: number | undefined,
  ) => Promise<ProcessEarlyResult>;
  handleDebugSystemMessage: (
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    debugCollector: DebugCollector,
    streamId: string,
    reasoningLevel: ReasoningLevel | undefined,
    attempt: number | undefined,
  ) => Promise<ProcessEarlyResult>;
  handleCommand: (args: ProcessCommandArgs) => Promise<ProcessEarlyResult | null>;
  /**
   * ADR-126 §3: пользовательский вызов скиллов через `$name` — резолвится
   * в тексте обычного сообщения (не `/`-команды: в шаблонах `$ARGUMENTS` —
   * не токен скилла). `null` — продолжаем обычный путь (LLM).
   */
  handleDollarSkills?: (args: ProcessCommandArgs) => Promise<ProcessEarlyResult | null>;
  /**
   * ADR-126 §5: запуск объявленного скрипта проекта по `!name args` —
   * резолвится в тексте обычного сообщения (не `/`-команды). `null` —
   * продолжаем обычный путь (LLM).
   */
  handleScriptRun?: (args: ProcessCommandArgs) => Promise<ProcessEarlyResult | null>;
  microPipeline: MicroPipeline | null;
  decisionConfig: DecisionConfig | null;
  publishLocalCompletion: (
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    streamId: string,
    content: string,
    opts?: {
      model?: string;
      provider?: string;
      usage?: TokenUsage;
      durationMs?: number;
      metadata?: Record<string, unknown>;
      messageIndex?: number;
      messageId?: string;
    },
  ) => void;
  sessionManager: SessionManager;
  /** ADR-102: aux-учёт (micro/decision) — счётчики сессии + роллап usage. */
  recordAuxUsage?: AuxUsageRecorder;
  /** ADR-102: стоимость сообщения (провайдер/каталог) для metadata.cost_*. */
  computeMessageCost?: (model: string | undefined, usage: TokenUsage | undefined) => UsageCost | null;
}

/** Аргументы `runProcessEarly` (пролог `_processMessage` до LLM). */
export interface ProcessEarlyArgs {
  session: Session;
  message: Message;
  signal: AbortSignal;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  debugCollector: DebugCollector;
  streamId: string;
  effectiveAgentRole: string | undefined;
  effectiveReasoningLevel: ReasoningLevel | undefined;
  workingDir: string;
  /** ADR-114: периметр сессии (рабочий каталог + корень проекта для worktree). */
  allowedRoots?: readonly string[];
  attempt: number | undefined;
  permissionEvaluator: PermissionEvaluator;
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  /** ADR-070 §2.6: старт прогона (для `duration_ms` локального ответа). */
  streamStartedAt: number;
  /**
   * У эффективного агента задана своя пара `provider`/`model` — пара агента
   * авторитетна: микро-слой (ADR-035) ход **не** перехватывает, иначе ответ шёл
   * бы «без модели», хотя агент выбрал модель (флаг `microFirst` всё равно
   * остаётся включённым для агентов без пары). Локальные ответы `/`-команд,
   * `!`-скриптов и `$`-скиллов — действие пользователя, а не ответ модели —
   * остаются как есть (выше по коду).
   * Не задано — прежнее поведение (микро-слой работает по флагу сессии).
   */
  agentModelPairDeclared?: boolean;
  /**
   * ADR-106 Ф4 (шаг B2): контекст хода (потолок + оси, посчитанные один раз
   * на ход) — передаётся в резолвинг `/`-команды (inline shell).
   */
  authorityTurn?: AuthorityTurnContext;
}

/**
 * Ранние ответы без основного LLM-цикла: системные сообщения, `/`-команды,
 * micro-first. Возвращает результат хода (в т.ч. `{}`) — вызывающий обязан
 * вернуть его; `null` — продолжаем обычный путь (router → LLM).
 */
export async function runProcessEarly(
  args: ProcessEarlyArgs,
  deps: ProcessEarlyDeps,
): Promise<ProcessEarlyResult | null> {
  const {
    session, message, signal, publishChunk, debugCollector, streamId,
    effectiveAgentRole, effectiveReasoningLevel, workingDir, attempt,
    allowedRoots,
    permissionEvaluator, sessionMode, planMode, planApproved, streamStartedAt,
    authorityTurn, agentModelPairDeclared,
  } = args;

  // --- Обработка системных сообщений (суммаризация, шедулер, etc.) ---
  if (message.role === MessageRole.SYSTEM && message.metadata?.type === 'summarization_request') {
    return deps.handleSummarization(session, message, signal, publishChunk, debugCollector, streamId, attempt);
  }
  if (message.role === MessageRole.SYSTEM && message.metadata?.type === 'debug_system_message') {
    return deps.handleDebugSystemMessage(session, message, signal, publishChunk, debugCollector, streamId, effectiveReasoningLevel, attempt);
  }

  // --- ADR-126 §1: резолвинг `/`-команд в core, до LLM ---
  // Флаг считается **до** разбора команды: prompt-команда (template/skill/
  // bundle) подменяет содержимое сообщения, а `$`-скиллы в `/`-сообщении
  // не разбираются (ADR-126 §3: `$ARGUMENTS` в шаблоне — не скилл).
  const isSlashCommand = message.role === MessageRole.USER
    && (message.content ?? '').trimStart().startsWith('/');
  if (isSlashCommand) {
    const commandResult = await deps.handleCommand({
      session, message, signal, publishChunk, debugCollector, streamId,
      effectiveAgentRole, workingDir, attempt,
      ...(allowedRoots ? { allowedRoots } : {}),
      permissionEvaluator, sessionMode, planMode, planApproved,
      authorityTurn,
    });
    if (commandResult) return commandResult;
    // prompt-команда (template/skill/bundle): сообщение заменено, идём в LLM.
  }

  // --- ADR-126 §5: `!`-скрипт в тексте сообщения ---
  // Порядок: после `/`-команды и **до** `$`-скиллов. Токен `!name` — первый
  // непробельный токен сообщения, поэтому обычный текст сюда не попадает.
  if (message.role === MessageRole.USER && deps.handleScriptRun) {
    const scriptResult = await deps.handleScriptRun({
      session, message, signal, publishChunk, debugCollector, streamId,
      effectiveAgentRole, workingDir, attempt,
      ...(allowedRoots ? { allowedRoots } : {}),
      permissionEvaluator, sessionMode, planMode, planApproved,
      authorityTurn,
    });
    if (scriptResult) return scriptResult;
    // Скрипт не найден/запрещён — ответ локальный; `null` — обычный путь.
  }

  // --- ADR-126 §3: `$`-скиллы в тексте сообщения (только не `/`-команда) ---
  if (!isSlashCommand && message.role === MessageRole.USER && deps.handleDollarSkills) {
    const dollarResult = await deps.handleDollarSkills({
      session, message, signal, publishChunk, debugCollector, streamId,
      effectiveAgentRole, workingDir, attempt,
      ...(allowedRoots ? { allowedRoots } : {}),
      permissionEvaluator, sessionMode, planMode, planApproved,
      authorityTurn,
    });
    if (dollarResult) return dollarResult;
    // Тело скилла подставлено в сообщение — идём в LLM.
  }

  // --- ADR-035: Micro-first — пробуем ответить без LLM ---
  // Пара агента авторитетна: выбрана модель — микро-слой не подменяет ответ
  // (иначе ход отвечал бы «без модели», хотя модель объявлена). Локальные
  // ответы команд/скриптов/скиллов выше — это действие пользователя, не ответ
  // модели, и они работают независимо от пары агента.
  if (deps.microPipeline && session.settings.microFirst && agentModelPairDeclared !== true) {
    const microResult = await deps.microPipeline.handle({
      userMessage: message.content,
      language: session.settings.language,
      sessionSettings: session.settings,
      embedProvider: session.settings.embedProvider,
      embedModel: session.settings.embedModel,
    });
    if (microResult.handled && microResult.microResult?.answer) {
      // Микрослой уверен — возвращаем ответ без вызова LLM
      const finalContent = microResult.microResult.answer;
      const finalModel = `micro:${microResult.microResult.taskClass}`;

      // ADR-084: метрики decision-уровня. Если победил decision-сигнал
      // (`decision:<label>`) — фиксируем его в debug-контексте (`extra_context`)
      // и дополняем `metadata.micro_first` (не дублируя сам `micro_first`).
      const decisionSignal = microResult.microResult.signals.find((s) => s.startsWith('decision:'));
      const microDecision = decisionSignal
        ? {
            label: decisionSignal.slice('decision:'.length),
            confidence: microResult.microResult.confidence,
            ...(deps.decisionConfig?.model ? { model: deps.decisionConfig.model } : {}),
          }
        : null;
      if (microDecision) {
        debugCollector.addContext('decision', {
          where: 'micro',
          ...microDecision,
          latencyMs: microResult.microResult.latencyMs,
          taskClass: microResult.microResult.taskClass,
        });
      }
      const answeredUsage = microResult.microResult.usage;
      const finalUsage: TokenUsage = answeredUsage
        ? {
            ...answeredUsage,
            totalTokens: answeredUsage.totalTokens
              || (answeredUsage.inputTokens || 0) + (answeredUsage.outputTokens || 0),
          }
        : { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

      deps.publishLocalCompletion(publishChunk, streamId, finalContent, {
        model: finalModel,
        provider: 'micro',
        usage: finalUsage,
        durationMs: Date.now() - streamStartedAt,
      });

      // Сохраняем сообщение ассистента
      const microMetadata: Record<string, unknown> = {
        stream_id: streamId,
        duration_ms: Date.now() - streamStartedAt,
        ...(microResult.microResult.i18nKey
          ? { i18n: i18nMeta(microResult.microResult.i18nKey) }
          : {}),
        micro_first: {
          label: microResult.microResult.label,
          confidence: microResult.microResult.confidence,
          latencyMs: microResult.microResult.latencyMs,
          signals: microResult.microResult.signals,
          taskClass: microResult.microResult.taskClass,
          ...(microDecision ? { decision: microDecision } : {}),
        },
      };

      const assistantMsg: Message = {
        id: generateId(),
        role: MessageRole.ASSISTANT,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(finalContent)],
        content: finalContent,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        model: finalModel,
        provider: 'micro',
        usage: finalUsage,
        agentRole: effectiveAgentRole,
        metadata: microMetadata,
        // ADR-084: debug-контекст (в т.ч. `extra_context.decision`) виден в
        // `GET /messages/:id/:index/debug`; микро-путь сохраняет сообщение
        // напрямую, минуя `_saveAssistantMessage`, поэтому ставим здесь.
        debugData: debugCollector.getDebugInfo() ?? undefined,
      };
      const finalCost = deps.computeMessageCost?.(finalModel, finalUsage) ?? null;
      if (finalCost) {
        assistantMsg.metadata = {
          ...microMetadata,
          cost_usd: finalCost.costUsd,
          cost_currency: finalCost.currency,
          cost_breakdown: finalCost.breakdown,
        };
      }

      // ADR-148 (этап 1): дозапись без чтения всей истории — возвращённая
      // сессия здесь не нужна.
      await deps.sessionManager.appendMessage(session.id, assistantMsg);

      // ADR-102: сообщение микро-ответа — запись usage (`messages=1`), а
      // отклонённые/UNSURE вызовы каскада — aux (`requests=1`, без `messages`).
      if (deps.recordAuxUsage) {
        await deps.recordAuxUsage({
          sessionId: session.id,
          usage: finalUsage,
          provider: 'micro',
          model: finalModel,
          agent: effectiveAgentRole,
          source: 'micro-message',
          messages: 1,
          cost: finalCost,
        });
        if (microResult.auxUsage) {
          void deps.recordAuxUsage({
            sessionId: session.id,
            usage: microResult.auxUsage,
            agent: effectiveAgentRole,
            source: 'micro',
          });
        }
      } else {
        // Фоллбек без шва (тесты/старые вызовы) — только счётчики.
        // Этап 2b-1: точечная мутация метаданных (инкременты по свежему
        // чтению под локом). Паритет: старый код `updatedAt` **не** менял —
        // `touchUpdatedAt:false`; писал всегда (ранних return нет).
        await deps.sessionManager.mutateMeta(session.id, (s) => {
          s.inputTokens += finalUsage.inputTokens;
          s.outputTokens += finalUsage.outputTokens;
          s.totalTokens += finalUsage.totalTokens;
          s.cacheReadTokens += finalUsage.cacheReadTokens ?? 0;
          s.cacheWriteTokens += finalUsage.cacheWriteTokens ?? 0;
          s.reasoningTokens += finalUsage.reasoningTokens ?? 0;
        }, { touchUpdatedAt: false });
      }

      info('MICRO', `Ответ через микро-слой: ${microResult.microResult.taskClass} (${microResult.microResult.latencyMs}ms, confidence=${microResult.microResult.confidence.toFixed(2)})`);
      return {};
    }

    // Если handled=false — продолжаем обычный путь (router → LLM).
    // ADR-102: все опрошенные вызовы микро-слоя (включая отклонённые) — aux.
    if (microResult.auxUsage) {
      void deps.recordAuxUsage?.({
        sessionId: session.id,
        usage: microResult.auxUsage,
        agent: effectiveAgentRole,
        source: 'micro',
      });
    }
    if (microResult.fallbackSignals?.length) {
      debugCollector.addContext('micro_first', {
        status: 'fallback',
        signals: microResult.fallbackSignals,
        taskClass: microResult.microResult?.taskClass ?? 'llm_task',
      });

      // ADR-084: метрики decision-уровня на фоллбеке. `decision_disabled`
      // исключаем, чтобы выключенный (или незаданный) decision-слой не
      // засорял метрики. Остальные сигналы (`decision:<label>` при отсечении
      // по порогу микро-слоя, `decision_low_confidence`, `decision_error:*`, …)
      // показывают реальное участие decision-модели.
      const decisionFallbackSignals = microResult.fallbackSignals.filter(
        (s) => /^decision[:_]/.test(s) && s !== 'decision_disabled',
      );
      if (decisionFallbackSignals.length) {
        debugCollector.addContext('decision', {
          where: 'micro',
          status: 'fallback',
          signals: decisionFallbackSignals,
        });
      }
    }
  }

  return null;
}
