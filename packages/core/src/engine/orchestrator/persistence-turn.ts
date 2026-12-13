/**
 * ADR-095 (шаг O9a): запись в историю по ходу — персисты шага/хода.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции
 * `fn(source, …)`. Методы фасада удалены: вызовы идут напрямую в модуль
 * (`bindSource` в `_depsSource()` для швов фаз).
 *
 * Здесь: результат вызова инструмента (`persistToolResult`), результаты шага
 * (`persistStepToolResults`), метка хода реплики пользователя
 * (`markTurnUserMessage`), снятие вопросов хода (`cancelTurnQuestions`),
 * прерванная генерация (`handleInterruptedGeneration`), служебное сообщение и
 * durable-запись лимита вывода (`appendOutputLimitNotice`/
 * `appendOutputLimitStopRecord`) и state-сообщение смены режима
 * (`appendModeChangeState`).
 *
 * Финальное сообщение хода пишет `./persistence.js` (`saveAssistantMessage`);
 * пошаговые черновики стрима — `./stream-persistence.js`.
 */
import type { Message, PlanMode, PromptMeta, Session, SessionMode, TokenUsage } from '@itphx/synth-shared';
import { MessageRole, STEER_INTERRUPTED_METADATA_KEY, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { LLMMessage } from '../../providers/base.js';
import type { DebugCollector } from '../../debug.js';
import { warning } from '../../logger.js';
import { serializeMessage } from '../../server/serialize.js';
import {
  buildModeChangeContent,
  createStateMessage,
  findLastStateMessage,
  wrapStateContent,
  type UnavailableTool,
} from '../context/state-messages.js';
import {
  MAX_OUTPUT_LIMIT_CONTINUATIONS,
  OUTPUT_LIMIT_NOTICE_TYPE,
  buildOutputLimitNotice,
} from '../output-limit-notice.js';
import type { ReasoningBlockLike } from '../reasoning-blocks.js';
import { appendStopRecord } from '../stop-record.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import { buildPersistenceDeps } from './deps-wiring-turn.js';
import { saveAssistantMessage } from './persistence.js';
import type { StreamMessageDraft } from './stream-persistence.js';
import { publishStepFinished } from './turn-events.js';
import { computeMessageCost, estimateUsage } from './usage.js';

/**
 * ADR-118 §1: результат вызова инструмента пишется **до** `allToolCalls.push`
 * и state-сообщений (`plan_enter`/`plan_exit` и др.), чтобы порядок в истории
 * был assistant(tool_calls) → tool → state.
 */
export async function persistToolResult(
  source: OrchestratorDepsSource,
  sessionId: string,
  streamId: string,
  providerName: string,
  agentRole: string | undefined,
  model: string | undefined,
  toolName: string,
  toolArgs: Record<string, unknown>,
  toolCallId: string,
  toolResult: { content: string; isError?: boolean; metadata?: Record<string, unknown> },
): Promise<boolean> {
  // Сессия могла исчезнуть (гонка с удалением): для tool-результата это
  // диагностика, а не падение шага — мягкий `null` (`appendMessage` бросает).
  const saved = await source.sessionManager
    .appendMessage(sessionId, {
      id: generateId(),
      role: MessageRole.TOOL,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(toolResult.content)],
      content: toolResult.content,
      toolCallId,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      model,
      provider: providerName,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      agentRole,
      metadata: {
        ...(toolResult.metadata ?? {}),
        stream_id: streamId,
        tool_chain: true,
        tool_name: toolName,
        args: toolArgs,
      },
    })
    .catch(() => null);
  if (!saved) {
    // Диагностика: цепочка tool-пар могла остаться разорванной — следующий
    // ход вылечит её `recoverStreamingMessages`, но факт нужно видеть в логе.
    warning(
      'ORCHESTRATOR',
      `tool_result для вызова ${toolCallId} (${toolName}) не сохранён в истории сессии ${sessionId}`,
    );
    return false;
  }
  return true;
}

/**
 * ADR-118 §1: `metadata.tool_results` сообщения **шага** — вызовы этой
 * итерации (`name`/`args`/`id`/`result`/`started_at`/`completed_at`/
 * `iteration`, как в `allToolCalls`). Карточки инструментов рисуются на
 * своём шаге; в финале хода их нет (финал = последний шаг).
 *
 * Запись — **точечная** и **под локом сессии** (`withLock`, как
 * `markTurnUserMessage`): история целиком не переписывается, поэтому
 * параллельные append/update других сообщений не теряются. Меняется
 * только `metadata.tool_results` сообщения с нужным `id`; если ничего не
 * изменилось — записи нет. Best-effort: ошибка хранилища ход не роняет.
 * Идемпотентно — повторная запись пишет тот же массив.
 *
 * Полная перезапись сессии (`saveSession`) здесь не годится: она писала бы
 * всю историю на каждом шаге (лишняя загрузка/запись) и затирала бы
 * параллельные точечные записи других сообщений.
 *
 * ⚠️ Окно между `step.finished` шага и этой записью: `step.finished` для
 * шага с вызовами публикуется **до** запуска тулов (контракт UI: карточка
 * инструмента остаётся видимой, результат приходит позже через
 * `tool_call.result` — `packages/ui/AGENTS.md`, «Чат: рендер хода»).
 * Поэтому после перезагрузки страницы в этом окне карточка тула ещё не
 * подтянута из истории — live-часть (`tool_call.result`) её показывает.
 */
export async function persistStepToolResults(
  source: OrchestratorDepsSource,
  sessionId: string,
  messageId: string,
  toolResults: Array<Record<string, unknown>>,
): Promise<void> {
  if (toolResults.length === 0) return;
  try {
    await source.sessionManager.withLock(sessionId, async (s) => {
      const target = s.messages.find((m) => m.id === messageId);
      if (!target) return;
      const current = target.metadata?.tool_results;
      // Идемпотентно: тот же набор — перезаписи нет.
      if (
        Array.isArray(current)
        && current.length === toolResults.length
        && current.every((item, index) => item === toolResults[index])
      ) {
        return;
      }
      // Точечная запись одного сообщения (порт): историю целиком не
      // переписываем — параллельные append/update не теряются.
      await source.sessionManager.updateMessage(sessionId, {
        ...target,
        metadata: { ...(target.metadata ?? {}), tool_results: toolResults },
      });
    });
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `Не удалось записать результаты вызовов в сообщение шага ${messageId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * ADR-118 §10: метка хода в `currentStream` и в реплике пользователя.
 *
 * `shouldWrite` — только при реальной смене метки: иначе безобидный
 * повторный вход переписывал бы строку сессии впустую. Реплику с уже
 * проставленным `turnId` не перезаписываем (повторный вход в тот же ход) —
 * метка `currentStream` при этом обновляется.
 */
export async function markTurnUserMessage(
  source: OrchestratorDepsSource,
  sessionId: string,
  message: Message,
  turnId: string,
): Promise<void> {
  if (message.role !== MessageRole.USER) return;
  try {
    // ADR-118 §10: метка хода в `currentStream` — UI восстанавливает ход
    // после перезагрузки страницы (`current_stream.turn_id` в DTO).
    await source.sessionManager.mutateMeta(sessionId, (meta) => {
      if (!meta.currentStream || meta.currentStream.turnId === turnId) return false;
      meta.currentStream.turnId = turnId;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });

    if (message.turnId) return;
    const marked = await source.sessionManager.mutateMessage(sessionId, message.id, (target) => {
      if (target.turnId) return false;
      target.turnId = turnId;
      return true;
    }, { touchUpdatedAt: false });
    // В памяти — как раньше: метка появляется только у реально записанной
    // реплики (`found:false` — сообщения нет, объект не трогаем).
    if (marked.found && marked.value) message.turnId = turnId;
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `Не удалось проставить turnId реплике пользователя: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Этап 1 roadmap 0.13 (блок 3): снять открытые вопросы **этого хода**.
 *
 * Вопросы других ходов не трогаем (фильтр по `turnId`): снятие вопроса
 * соседнего хода сломало бы его ожидание ответа. Ошибки не роняют ход.
 */
export async function cancelTurnQuestions(
  source: OrchestratorDepsSource,
  sessionId: string,
  turnId: string,
): Promise<void> {
  const service = source.questionService;
  if (!service) return;
  try {
    const pending = await service.listPending(sessionId);
    for (const record of pending) {
      if (record.turnId !== turnId) continue;
      try {
        await service.cancel(record.id, 'turn_ended');
      } catch {
        // Уже закрыт (ответ пришёл гонкой) — не мешает.
      }
    }
  } catch (err) {
    warning('ORCHESTRATOR', `Не удалось снять вопросы хода: ${String(err)}`);
  }
}

/** Вход `handleInterruptedGeneration` (ADR-104 этап 2). */
export interface InterruptedGenerationArgs {
  session: Session;
  streamId: string;
  /** ADR-118 §1: ход, в котором прервана генерация. */
  turnId: string;
  draft: StreamMessageDraft;
  content: string;
  reasoning: string;
  /**
   * Anthropic: подпись thinking-блока и opaque `redacted_thinking` прерванной
   * генерации — без них следующая итерация tool-loop отвергается API (ход
   * продолжается, thinking обязан вернуться в историю).
   */
  reasoningMeta?: { signature?: string; redacted?: string[] };
  /**
   * Anthropic: блоки reasoning прерванной генерации (каждый со своей
   * подписью) — пишутся в `parts` сообщения.
   */
  reasoningBlocks?: ReasoningBlockLike[];
  model: string | undefined;
  providerName: string;
  agentRole: string | undefined;
  /** Расход текущей итерации (если провайдер успел прислать) — шага. */
  usage: TokenUsage | undefined;
  iteration: number;
  startedAt: number;
  /** Размер промпта итерации (символы) — для оценки usage. */
  promptChars: number;
  debugCollector: DebugCollector;
  promptMeta: PromptMeta | undefined;
  publishChunk: (event: string, data: Record<string, unknown>) => void;
}

/**
 * ADR-104 (этап 2): обрыв генерации по запросу `interrupt`.
 *
 * Отличие от «Стоп» (`cancel`, ADR-005): ход НЕ завершается и НЕ
 * отменяется — обрывается только текущая генерация. Частичный ответ
 * сохраняется отдельным сообщением со статусом `interrupted`
 * (`metadata.interrupted`), публикуется `stream.interrupted` (а НЕ
 * `stream.cancelled`), а цикл Tool Use продолжает работу: на ближайшей
 * границе шага вплетается сообщение пользователя.
 *
 * Пары `toolUse`/`toolResult` не рвутся: прерванная генерация не дала
 * результата (вызов инструмента не выполнялся), поэтому assistant с
 * `toolCalls` в историю не пишется — «висячей» пары не возникает.
 * Результаты уже выполненных инструментов в usage/аналитику прерванного
 * сообщения НЕ включаются: ход продолжается, их usage посчитает итоговое
 * сообщение хода (иначе — двойной счёт).
 */
export async function handleInterruptedGeneration(
  source: OrchestratorDepsSource,
  args: InterruptedGenerationArgs,
): Promise<void> {
  const {
    session, streamId, turnId, draft, content, reasoning, model, providerName, agentRole,
    usage, iteration, startedAt, promptChars, debugCollector, promptMeta, publishChunk,
    reasoningMeta, reasoningBlocks,
  } = args;

  // Частичный текст уже лежит в черновике — дожидаемся записи и заменяем её
  // финальным сообщением (без дубля в истории).
  await draft.dispose();
  const interruptedDraft = draft.ref();

  const durationMs = Date.now() - startedAt;
  // Провайдер при обрыве не отдаёт usage — оцениваем best-effort (как при
  // отмене): input — из размера промпта, output — из накопленного текста.
  const estimated = estimateUsage(usage, promptChars, content.length);
  const cost = computeMessageCost(model, estimated.usage, source.modelPriceLoader);

  // Пустой ответ без черновика — сообщение не создаём (иначе в истории
  // появится пустой assistant). Событие `stream.interrupted` всё равно
  // публикуется — ход продолжается.
  if (content || interruptedDraft) {
    await saveAssistantMessage(
      buildPersistenceDeps(source),
      session.id, content, streamId, agentRole,
      estimated.usage, model, reasoning, debugCollector,
      // `isCancelled = false`: прерывание — не отмена хода (ADR-005 «Стоп»).
      false, providerName,
      MessageRole.ASSISTANT, undefined, false,
      // `toolResults` не передаём — итоговое сообщение хода посчитает их usage.
      undefined, undefined, undefined, undefined,
      {
        // Маркер прерванной генерации (ADR-104): UI рисует его отдельным
        // бейджем, а `resolveAssistantStatus` даёт статус `interrupted`.
        [STEER_INTERRUPTED_METADATA_KEY]: true,
        duration_ms: durationMs,
        ...(estimated.estimated ? { usage_estimated: true } : {}),
      },
      promptMeta,
      cost,
      interruptedDraft ?? undefined,
      // ADR-115: медиа-частей ответа в ветке прерывания нет.
      undefined,
      // Anthropic: подпись thinking-блока прерванной генерации — ход
      // продолжается, следующий запрос обязан вернуть thinking в историю.
      reasoningMeta,
      reasoningBlocks,
      // ADR-118 §1/§5: прерванная генерация — сообщение шага (`step.finished`
      // публикуется со статусом `cancelled` ниже) и часть того же хода.
      { turnId, stepIndex: iteration, status: 'cancelled', messageId: draft.messageId() },
    );
  }

  // ADR-118 §4: прерывание генерации = шаг закрыт статусом `cancelled`
  // (замена удалённого `stream.interrupted`); ход продолжается.
  publishStepFinished(publishChunk, {
    turnId,
    stepIndex: iteration,
    messageId: draft.messageId(),
    status: 'cancelled',
    usage: estimated.usage,
    provider: providerName,
    ...(model ? { model } : {}),
    ...(cost ? { costUsd: cost.costUsd, costCurrency: cost.currency } : {}),
    ...(agentRole ? { agentRole } : {}),
  });
}

/**
 * ADR-041 × continuation: служебное сообщение «продолжай, ответ обрезан
 * лимитом вывода» — в историю хода и в контекст следующего вызова.
 *
 * Роль `user`, автор `System`, `metadata.type: 'output_limit_notice'`:
 * сообщение видно модели и в ленте, но репликой человека не считается
 * (`sessions/user-messages.ts`), ход пользователя не открывает и в текст
 * результата для родителя не попадает.
 *
 * Best-effort: сбой записи не должен ронять ход (продолжение важнее).
 */
export async function appendOutputLimitNotice(
  source: OrchestratorDepsSource,
  session: Session,
  language: string,
  currentMessages: LLMMessage[],
  streamId: string,
  params: { attempt: number; max: number; limit?: number; reasoning?: number; finishReason?: string },
): Promise<void> {
  const content = buildOutputLimitNotice(source.contextConfig, language, {
    attempt: params.attempt,
    max: params.max,
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
    ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
  });
  // Следующий вызов обязан увидеть инструкцию — иначе повтор уйдёт с тем же
  // промптом и упрётся в тот же лимит.
  currentMessages.push({
    id: '',
    role: 'user',
    content,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: '',
  });
  const message: Message = {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'System',
    metadata: {
      type: OUTPUT_LIMIT_NOTICE_TYPE,
      attempt: params.attempt,
      max_attempts: params.max,
      ...(params.finishReason ? { finish_reason: params.finishReason } : {}),
      stream_id: streamId,
    },
  };
  try {
    // ADR-148 (этап 1): точечная дозапись — позиция записи = выданный портом
    // `seq` (он позиционный, `1..n`); полная история для этого не читается.
    const saved = await source.sessionManager.appendMessage(session.id, message);
    session.messages.push(message);
    const idx = Math.max(0, saved.seq - 1);
    source.eventBus.publish(session.id, 'message.added', {
      message: serializeMessage(saved, idx),
      index: idx,
    });
  } catch {
    // служебное сообщение не должно ломать ход
  }
}

/**
 * ADR-041 × continuation: исход `output_limit` — серия обрезанных ответов
 * исчерпала продолжения. Пишет durable-запись причины остановки (ADR-150)
 * с ключом дедупликации хода; ошибка записи ход не ломает.
 *
 * `extra.reasoningOnly` — обрезка «reasoning-only» (весь бюджет вывода ушёл
 * на размышления, видимого текста нет): причина та же (`output_limit`), но в
 * `metadata` аддитивно пишутся `reasoning_only`/`reasoning_tokens` — клиент
 * по ним отличает «модель думала и не ответила» от «ответ обрезан после
 * продолжений». Конверт `execution_stopped` при этом не меняется.
 */
export async function appendOutputLimitStopRecord(
  source: OrchestratorDepsSource,
  session: Session,
  streamId: string,
  attempts: number,
  extra?: { reasoningOnly?: boolean; reasoningTokens?: number },
): Promise<void> {
  try {
    await appendStopRecord({
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      sessionId: session.id,
      input: {
        reason: 'output_limit',
        attempts,
        maxRetries: MAX_OUTPUT_LIMIT_CONTINUATIONS,
        streamId,
        ...(extra?.reasoningOnly !== undefined ? { reasoningOnly: extra.reasoningOnly } : {}),
        ...(extra?.reasoningTokens !== undefined
          ? { reasoningTokens: extra.reasoningTokens }
          : {}),
      },
      dedupeKey: streamId,
    });
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `Не удалось записать причину остановки output_limit: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * ADR-070 §2.8: смена режима в середине хода — добавляет durable
 * `mode_change` state-сообщение в историю и синтетическое user-сообщение с
 * обёрткой `<system-state>` в текущий LLM-диалог (для последующих итераций).
 * System prompt не пересобирается — смена режима его не меняет.
 */
export async function appendModeChangeState(
  source: OrchestratorDepsSource,
  session: Session,
  sessionMode: SessionMode,
  planMode: PlanMode,
  planApproved: boolean,
  language: string,
  currentMessages: LLMMessage[],
  unavailableTools: UnavailableTool[] = [],
): Promise<void> {
  const content = buildModeChangeContent(
    sessionMode, planMode, planApproved, language, source.contextConfig, unavailableTools,
  );
  if (!content) return;
  // Идемпотентно: не дублируем mode_change, если состояние не изменилось
  // (например, plan_enter при уже активном plan-режиме).
  const last = findLastStateMessage(session.messages, 'mode_change');
  if (last && last.content === content) return;
  const stateMsg = createStateMessage('mode_change', content);
  // ADR-148 (этап 1): дозапись без чтения всей истории (она здесь не нужна).
  await source.sessionManager.appendMessage(session.id, stateMsg);
  session.messages.push(stateMsg);
  currentMessages.push({
    id: '',
    role: 'user',
    content: wrapStateContent('mode_change', content),
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: '',
  });
}
