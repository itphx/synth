/**
 * ADR-095 (шаг O5a): **вызов инструмента и его исход** — форма данных
 * (`ToolCall*`) и рантайм результата (события `tool_call.*`, фильтр контента
 * инструментов, ленивые проектные инструкции, heartbeat длительности).
 *
 * Модуль — лист батча тулов: им пользуются и план вызова
 * (`tool-loop-plan.ts`), и фиксация (`tool-loop-commit.ts`), и исполнение батча
 * (`tool-loop-execute.ts`). Решений здесь нет — только «что такое вызов и его
 * исход» и «как результат доводится до модели»:
 *
 * - `publishStarted`/`publishResult`/`publishProgress` — ADR-118: события по
 *   факту, а не по фазам шага (`started` — в момент старта вызова, `result` —
 *   сразу как готов **его** исход, `progress` — heartbeat, пока он идёт, иначе
 *   индикатор работы гас на легальной тишине долгого инструмента);
 * - `finalize` — ADR-146 (единый слой фильтрации контента инструментов) и
 *   ADR-069 §4 (ленивая догрузка вложенных инструкций; очередь сохраняет
 *   прежнюю семантику без гонок при параллельных вызовах батча);
 * - `instrument` — обёртка исполнения: событийная пара ровно один раз и
 *   результат тем же контентом, что уйдёт в историю.
 *
 * Логика перенесена дословно: порядок публикаций, условия, тексты и
 * комментарии не менялись. Изменились способ доступа к среде оркестратора
 * (`deps.*` вместо `this._X`) и то, что «живые» значения хода (рабочий каталог
 * и периметр доверия) читаются геттерами: их меняет вызов `project_*` того же
 * батча, а финальная обработка идёт уже после него.
 */
import type {
  PermissionConfig,
  PermissionDecision,
  Project,
  PromptInjectionConfig,
  Session,
  ToolDefinition,
} from '@itphx/synth-shared';
import type { EventType } from '@itphx/synth-shared';
import type { DictionaryRepository } from '../../../storage/ports/dictionary-repository.js';
import type { LiveInstructionsLimits } from '../../../storage/runtime-settings.js';
import type { LazyInstructionsLoader } from '../../context/lazy-instructions.js';
import type { InstructionsUsageRegistry } from '../../context/instructions-usage.js';
import type { InjectionPolicy } from '../../security/prompt-injection.js';
import type { ApprovalRequest, ApprovalWaiter } from '../../permission/approval.js';
import type { PermissionCheckInput } from '../../permission/evaluator.js';
import { applyToolContentFilter } from '../../security/tool-content.js';
import { TOOL_PROGRESS_INTERVAL_MS } from '../../turn-heartbeat.js';
import { warning } from '../../../logger.js';
import { t as sm, i18n as i18nMeta } from '../../system-messages.js';
import type { ToolLoopState } from '../tool-loop/cycle-state.js';

/**
 * PROP-127 (этап T2): результат вызова инструмента в том виде, в котором его
 * видит цикл шага.
 *
 * Именно type-alias (не interface): алиас объектного типа получает неявную
 * индексную сигнатуру — результат тула остаётся совместим с
 * `Record<string, unknown>` (например, для debug-коллектора).
 */
export type ToolCallOutcome = {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
};

/**
 * PROP-127 (этап T2): исход исполнения вызова — результат тула и признак
 * отмены, зафиксированный **сразу после** его завершения (как в
 * последовательном цикле, где проверка отмены шла вплотную к исполнению).
 */
export interface ToolCallExecution {
  result: ToolCallOutcome;
  cancelled: boolean;
  /**
   * Результат уже прошёл финальную обработку (IPI-обёртка, ленивые
   * инструкции) в фазе исполнения — фиксации остаётся только запись.
   * `false` — результат пришёл извне исполнения (сбой батча): финальную
   * обработку делает фаза фиксации, как прежде.
   */
  finalized: boolean;
}

/**
 * Сырой исход исполнения вызова (до финальной обработки): его отдаёт
 * исполнитель, обёртка исполнения (`instrumentToolRun`) доводит его до
 * `ToolCallExecution`.
 */
export type ToolCallRawExecution = Omit<ToolCallExecution, 'finalized'>;

/**
 * ADR-118: события вызова публикуются по факту, а не по фазам шага.
 *
 * `tool_call.started` — вызов **реально стартовал** (обёртка исполнения),
 * `tool_call.result` — готов **исход этого вызова** (там же). Вызовы, которые
 * не исполняются вовсе (`short-circuit`, отказ прав, отказ в подтверждении),
 * получают событийную пару в фазе фиксации: «старт» у них фиктивный, но без
 * пары UI оставил бы карточку без результата.
 */
export interface ToolCallEvents {
  started: boolean;
  result: boolean;
}

/**
 * PROP-127 (этап T2): общие поля плана **исполняемого** вызова.
 *
 * Вызов с `kind: 'ask'` — тот же исполняемый вызов, но с ожиданием
 * подтверждения: решение приходит в параллельной фазе (PROP-127 T5).
 */
export interface ToolCallExecBase {
  tcId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  toolDef: ToolDefinition | undefined;
  /** Исполнитель вызова: свой контекст, свои аргументы. */
  run: () => Promise<ToolCallExecution>;
  /** Что уже опубликовано по этому вызову (см. `ToolCallEvents`). */
  events: ToolCallEvents;
  /** Момент начала вызова — в `allToolCalls.started_at`. */
  startedAt: string;
  /** Замер длительности вызова для `post_tool_use`. */
  startedMs: number;
  /** Тул исполнен — хук `post_tool_use` эмитится. */
  executed: boolean;
  /**
   * Снимок прав вызова на момент подготовки.
   *
   * Грант «Разрешить в сессии» обновляет снимок у вызовов, идущих **после**
   * него (в последовательном цикле они готовились уже после гранта) — снимок
   * хранится по ссылке, поэтому обновление видно и в контексте вызова.
   */
  permissionRef: { config: PermissionConfig };
}

/**
 * PROP-127 (этап T2): план одного вызова инструмента.
 *
 * - `short-circuit` — вызов, который не исполняется и не проходит хвост фазы
 *   фиксации (лимит шагов, «кривой» вызов, doom-loop): результат публикуется
 *   и пишется в историю как есть.
 * - `resolved` — вызов, решённый без исполнения (отказ прав, блокировка
 *   хуком `pre_tool_use`): результат известен, но вызов проходит общий хвост
 *   фазы фиксации (в `allToolCalls` он попадает).
 * - `ask` — вызов, ждущий подтверждения пользователя: решение принимается в
 *   параллельной фазе (PROP-127 T5), затем вызов становится `execute`
 *   (одобрен) или `resolved` (отказ/таймаут/каскад).
 * - `execute` — вызов, который исполняется в фазе исполнения батча; у него
 *   свой `ToolContext` и свой исполнитель.
 */
export type ToolCallPlan =
  | {
      kind: 'short-circuit';
      tcId: string;
      /** Имя тула в событии и истории (`unknown` — для «кривого» вызова). */
      name: string;
      /** Аргументы вызова в истории (у «кривого»/лимит-шагов — пустые). */
      args: Record<string, unknown>;
      result: ToolCallOutcome;
      /** События — пара публикуется фазой фиксации (вызов не исполнялся). */
      events: ToolCallEvents;
    }
  | {
      kind: 'resolved';
      tcId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
      toolDef: ToolDefinition | undefined;
      result: ToolCallOutcome;
      /** Что уже опубликовано по этому вызову (см. `ToolCallEvents`). */
      events: ToolCallEvents;
      /** Момент начала вызова — в `allToolCalls.started_at`. */
      startedAt: string;
      /** Замер длительности вызова для `post_tool_use`. */
      startedMs: number;
      /** Отмена зафиксирована в момент решения по правам. */
      cancelled: boolean;
      /** Тул не исполнялся — хук `post_tool_use` не эмитится. */
      executed: false;
    }
  | (ToolCallExecBase & {
      kind: 'ask';
      /** Ожидание подтверждения (публикуется и ждётся в параллельной фазе). */
      waiter: ApprovalWaiter;
      /** Запрос подтверждения — публикуется как `permission.asked`. */
      approval: ApprovalRequest;
      /** Вход проверки прав — переоценка после гранта «в сессии». */
      checkInput: PermissionCheckInput;
      /** Решение permission-слоя — из него собирается текст отказа. */
      permissionDecision: PermissionDecision;
    })
  | (ToolCallExecBase & { kind: 'execute' });

/**
 * PROP-127 (этап T2): результат тула для исключения исполнения — тот же
 * `tool.exec_error`, что и у обёртки вызова в цикле шага. Исключение тула не
 * роняет шаг и не роняет остальные вызовы батча.
 */
export function toolExecErrorResult(toolName: string, errorText: string): ToolCallOutcome {
  const params = { tool: toolName, error: errorText };
  return {
    content: sm('tool.exec_error', params),
    isError: true,
    metadata: { i18n: i18nMeta('tool.exec_error', params) },
  };
}

/**
 * Входы рантайма вызова: накопители шага и адрес канала, куда идут события.
 *
 * `workingDir`/`allowedRoots` — геттеры, а не значения: вызов `project_*` того
 * же батча меняет рабочий каталог и периметр, а финальная обработка результата
 * (фильтр контента, ленивые инструкции) идёт уже после него.
 */
export interface ToolCallRuntimeArgs {
  st: ToolLoopState;
  session: Session;
  streamId: string;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  /** Роль агента хода — `metadata.context.instructions_loaded` (ADR-069 §4). */
  agentRole: string | undefined;
  /** Язык хода — шаблон блока ленивых инструкций. */
  language: string;
  workingDir: () => string;
  allowedRoots: () => string[] | undefined;
  /** Текущий проект хода (может меняться `project_*` того же батча) — для лимитов инструкций. */
  project: () => Project | null;
}

/** Зависимости рантайма вызова — среда оркестратора явно (швы замыканиями). */
export interface ToolCallRuntimeDeps {
  /** ADR-146: политика фильтрации контента инструментов (`security.promptInjection`). */
  promptInjection: PromptInjectionConfig;
  /** ADR-036: источник словарной детекции (один на инстанс). */
  dictionaryStore: DictionaryRepository;
  /** ADR-069 §4: догрузка вложенных проектных инструкций в результат тула. */
  lazyInstructions: LazyInstructionsLoader | null;
  /** Реестр фактически использованных инструкций (для `GET /context/instructions/used`). */
  instructionsUsage: InstructionsUsageRegistry | null;
  /** ADR-069: live-резолвер instance-wide лимитов проектных инструкций. */
  instructionsLimits: LiveInstructionsLimits | null;
  /** Политика вставки инструкций (`instructions.*`). */
  instructionsInjectionPolicy: () => { enabled: boolean; mode: InjectionPolicy };
  /** Событие в канал сессии (`context.instructions_loaded`). */
  publish: (sessionId: string, event: EventType, data: Record<string, unknown>) => void;
}

/** Рантайм вызова: события, финальная обработка результата и обёртка исполнения. */
export interface ToolCallRuntime {
  publishStarted: (callId: string, name: string, args: Record<string, unknown>) => void;
  publishResult: (callId: string, name: string, result: ToolCallOutcome) => void;
  publishProgress: (callId: string, name: string, elapsedMs: number) => void;
  finalize: (
    toolName: string,
    toolDef: ToolDefinition | undefined,
    toolArgs: Record<string, unknown>,
    raw: ToolCallOutcome,
  ) => Promise<ToolCallOutcome>;
  instrument: (
    call: {
      tcId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
      toolDef: ToolDefinition | undefined;
    },
    events: ToolCallEvents,
    execute: () => Promise<ToolCallRawExecution>,
  ) => () => Promise<ToolCallExecution>;
}

/**
 * Собрать рантайм вызова.
 *
 * Очередь lazy-догрузки (`lazyQueue`) — на батч: вызовы одного сегмента доходят
 * до финальной обработки параллельно, а состояние загрузчика рассчитано на
 * последовательный резолв. Очередь внутри замыкания сохраняет прежнюю
 * семантику.
 */
export function createToolCallRuntime(
  args: ToolCallRuntimeArgs,
  deps: ToolCallRuntimeDeps,
): ToolCallRuntime {
  const { st, session, streamId, publishChunk, agentRole, language, workingDir, allowedRoots, project } = args;
  const { promptInjection, dictionaryStore, lazyInstructions, instructionsUsage, instructionsLimits, instructionsInjectionPolicy, publish } = deps;

  /**
   * ADR-118: `tool_call.started` — вызов **реально стартовал**.
   *
   * Публикуется обёрткой исполнения конкретного вызова, а не фазой
   * подготовки: иначе быстрый вызов висел «выполняется» всё время работы
   * медленного соседа по батчу (PROP-127 T2).
   */
  const publishToolCallStarted = (
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): void => {
    publishChunk('tool_call.started', {
      stream_id: streamId,
      session_id: session.id,
      call_id: callId,
      name,
      arguments: args,
      iteration: st.toolIteration,
    });
  };

  /** ADR-118: `tool_call.result` — готов **исход этого вызова**. */
  const publishToolCallResult = (
    callId: string,
    name: string,
    result: ToolCallOutcome,
  ): void => {
    publishChunk('tool_call.result', {
      stream_id: streamId,
      session_id: session.id,
      call_id: callId,
      name,
      result,
      iteration: st.toolIteration,
    });
  };

  /**
   * ADR-118 §5 (addendum «живость хода»): `tool_call.progress` — вызов ещё
   * **исполняется** (heartbeat длительности, не терминальное событие).
   *
   * Зачем: между `tool_call.started` и `tool_call.result` событий хода нет
   * по построению (идёт `await execute()`), а легальная тишина
   * foreground-инструмента — до 10 минут (`TIMEOUT_FG_MAX_SEC`). Без этого
   * кадра индикатор работы гас на 120-й секунде (`STALE_TURN_SILENCE_MS` в
   * UI) — ровно на легальной работе.
   */
  const publishToolCallProgress = (
    callId: string,
    name: string,
    elapsedMs: number,
  ): void => {
    publishChunk('tool_call.progress', {
      stream_id: streamId,
      session_id: session.id,
      call_id: callId,
      name,
      iteration: st.toolIteration,
      elapsed_ms: elapsedMs,
    });
  };

  /**
   * Очередь lazy-догрузки инструкций (ADR-069 §4).
   *
   * Состояние загрузчика (`loaded`/`claims`) — per-session и рассчитано
   * на последовательный резолв («один раз на assistant-сообщение»,
   * sha256-дедуп). С переносом финальной обработки в фазу исполнения
   * вызовы одного батча доходят до неё параллельно — очередь сохраняет
   * прежнюю семантику без гонок.
   */
  let lazyQueue: Promise<void> = Promise.resolve();

  /**
   * Финальная обработка результата вызова: IPI-обёртка (ADR-146) и
   * ленивые вложенные инструкции (ADR-069 §4).
   *
   * Живёт в фазе исполнения: `tool_call.result` публикуется сразу, как
   * только исход **этого** вызова готов, и несёт ровно тот контент,
   * который ляжет в историю (`metadata.tool_results` и tool-сообщение).
   *
   * IPI-обёртка идемпотентна и не имеет общего состояния; lazy-догрузка
   * сериализуется очередью (см. `lazyQueue`).
   */
  const finalizeToolResult = async (
    toolName: string,
    toolDef: ToolDefinition | undefined,
    toolArgs: Record<string, unknown>,
    raw: ToolCallOutcome,
  ): Promise<ToolCallOutcome> => {
    let toolResult = raw;
    // IPI-защита: единый слой фильтрации контента инструментов
    // (`engine/security/tool-content.ts`) — матрица доверия, экранирование
    // маркеров блока, словарная детекция и политика flag/sanitize/block.
    // Один и тот же слой применяют цикл саб-агента и шаг пайплайна.
    if (promptInjection.enabled) {
      const filtered = applyToolContentFilter({
        toolName,
        toolDef,
        args: toolArgs,
        content: toolResult.content,
        isError: toolResult.isError === true,
        metadata: toolResult.metadata,
        workingDir: workingDir(),
        // ADR-114: периметр доверия — рабочий каталог + корень проекта.
        allowedRoots: allowedRoots(),
        config: promptInjection,
        dictionaryStore: dictionaryStore,
        language: session.settings.language || 'ru',
      });
      // Прочие поля результата (`attachments` ADR-115 и др.) сохраняются.
      toolResult = {
        ...toolResult,
        content: filtered.content,
        isError: filtered.isError,
        ...(filtered.metadata !== undefined ? { metadata: filtered.metadata } : {}),
      };
    }

    // ADR-069 §4: lazy-догрузка вложенных проектных инструкций в результат
    // file/shell-тула. Контент инструкций сканируется внутри загрузчика
    // (ADR-036) и вставляется ПОСЛЕ IPI-обёртки базового tool-контента —
    // сам базовый контент под обёрткой, скан не обходится.
    if (!toolResult.isError && lazyInstructions) {
      const previous = lazyQueue;
      let release!: () => void;
      lazyQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
      await previous;
      try {
        const lazy = await lazyInstructions.resolve({
          sessionId: session.id,
          messageId: streamId,
          toolName,
          toolArgs,
          toolResultMetadata: toolResult.metadata,
          workspace: workingDir(),
          language,
          injection: instructionsInjectionPolicy(),
          // Эффективный лимит lazy-догрузки (`lazyMaxChars`): project > runtime >
          // config > default — тем же резолвером, что у merged-цепочки.
          maxChars: instructionsLimits?.resolveWithProject(project()?.instructions).value.lazyMaxChars,
        });
        if (lazy.block) {
          toolResult = {
            ...toolResult,
            content: `${toolResult.content}\n\n${lazy.block}`,
            metadata: {
              ...toolResult.metadata,
              instructions_loaded: lazy.files.filter((f) => !f.blocked).map((f) => f.path),
            },
          };
          publish(session.id, 'context.instructions_loaded', {
            session_id: session.id,
            source: 'lazy',
            tool: toolName,
            agent: agentRole,
            files: lazy.files,
            // Суммарный объём lazy-блока (после обрезки) — для таблицы в UI;
            // баннер считает только `initial` (merged-цепочка).
            total_chars: lazy.files.reduce((sum, file) => sum + file.chars, 0),
          });
          // Реестр использования — для `GET /context/instructions/used`.
          instructionsUsage?.record(session.id, {
            files: lazy.files.map((file) => ({
              path: file.path,
              chars: file.chars,
              truncated: file.truncated,
              scanned: file.scanned,
              blocked: file.blocked,
            })),
          });
        }
      } catch (e) {
        warning('ORCHESTRATOR', `Lazy-инструкции не загружены: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        release();
      }
    }

    return toolResult;
  };

  /**
   * Обёртка исполнения вызова: события — по факту, а не по фазам шага.
   *
   * `started` — в момент фактического старта (вызов батча), `result` —
   * сразу как готов исход **этого** вызова (после IPI-обёртки и ленивых
   * инструкций, тем же контентом, что уйдёт в историю). Отменённый вызов
   * не оборачивается — фиксация отмены пишет результат как есть, как и
   * прежде.
   *
   * ADR-118 §5 (addendum «живость хода»): пока вызов исполняется, раз в
   * `TOOL_PROGRESS_INTERVAL_MS` публикуется `tool_call.progress` — иначе
   * долгий инструмент был бы «тишиной» и индикатор работы гас. Таймер гасится
   * в `finally` (успех, ошибка, отмена): публикаций после `result` нет.
   */
  const instrumentToolRun = (
    call: {
      tcId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
      toolDef: ToolDefinition | undefined;
    },
    events: ToolCallEvents,
    execute: () => Promise<ToolCallRawExecution>,
  ): (() => Promise<ToolCallExecution>) => async () => {
    if (!events.started) {
      events.started = true;
      publishToolCallStarted(call.tcId, call.toolName, call.toolArgs);
    }
    const startedAt = Date.now();
    const progressTimer = setInterval(() => {
      publishToolCallProgress(call.tcId, call.toolName, Date.now() - startedAt);
    }, TOOL_PROGRESS_INTERVAL_MS);
    // `unref` есть у таймеров Node; в тестовых средах может отсутствовать.
    if (typeof progressTimer.unref === 'function') progressTimer.unref();
    try {
      const execution = await execute();
      const result = execution.cancelled
        ? execution.result
        : await finalizeToolResult(call.toolName, call.toolDef, call.toolArgs, execution.result);
      if (!events.result) {
        events.result = true;
        publishToolCallResult(call.tcId, call.toolName, result);
      }
      return { result, cancelled: execution.cancelled, finalized: !execution.cancelled };
    } finally {
      clearInterval(progressTimer);
    }
  };

  return {
    publishStarted: publishToolCallStarted,
    publishResult: publishToolCallResult,
    publishProgress: publishToolCallProgress,
    finalize: finalizeToolResult,
    instrument: instrumentToolRun,
  };
}
