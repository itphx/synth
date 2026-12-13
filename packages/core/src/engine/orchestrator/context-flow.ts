/**
 * ADR-095 (шаг O9d): контекст, overflow и steering — проверка окна, ручная
 * компактизация, предупреждение о заполненности, остановка по бюджету и
 * применение инъекций на границе шага.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичные члены фасада (`checkContextFit`, `compactSessionContext`) остались
 * тонкими делегатами с теми же сигнатурами — публичная поверхность класса не
 * меняется.
 *
 * Здесь:
 *  - pre-flight проверка объёма промпта (`checkContextFit`) — единый шов
 *    `assertContextFits` для приёма сообщения и страховки на старте хода;
 *  - резерв под вывод (`resolveContextFitReserve`) — тот же расчёт, что у
 *    предохранителя в шаге цикла;
 *  - ручная компактизация контекста (`compactSessionContext`) — через тот же
 *    `forceCompression`, что у overflow-восстановления (второго пути сжатия
 *    не появляется);
 *  - предупреждение о заполненности окна (`publishContextLimitWarning`);
 *  - фиксация исчерпания бюджета (`applyBudgetStop`);
 *  - применение очереди инъекций на границе шага (`applySteerInjectionsFlow`).
 *
 * Инварианты: ADR-119 (mid-turn сжатие — единственный путь сжатия), ADR-157
 * (бюджет: durable-причина `budget_exhausted` + `status.queueStopped`),
 * ADR-104 (steering применяется МЕЖДУ шагами — пары `toolUse`/`toolResult`
 * не рвутся), ADR-148 (история без полного документа в событиях: занятость
 * контекста публикуется сводкой `SUMMARY_SERIALIZE_OPTS`).
 */
import type { Message, Session } from '@itphx/synth-shared';
import { MessageRole, nowISO } from '@itphx/synth-shared';
import type { BudgetStepVerdict } from '../../budgets/types.js';
import { warning } from '../../logger.js';
import { resolveProviderCompatibility } from '../../providers/base.js';
import type { LLMMessage } from '../../providers/base.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS } from '../../server/serialize.js';
import { assertContextFits, resolveContextWindowInfo } from '../context/context-fit.js';
import type { ContextFitResult } from '../context/context-fit.js';
// ADR-119: занятость контекста — тот же расчёт, что у `context_usage` в DTO.
import { computeContextUsage } from '../context/context-usage.js';
import { estimateTokens, DEFAULT_CHARS_PER_TOKEN } from '../context/token-ratio.js';
import { applySteerInjections } from '../steering/apply.js';
import { appendStopRecord } from '../stop-record.js';
import {
  compressionFailureReason,
  createCompressionSummarySaver,
  forceCompression,
} from './compression.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import { resolveMaxOutputTokens } from './max-output.js';
import { sessionMessagesToLlm as sessionMessagesToLlmFn } from './prompt-info.js';
import { resolveModelContextWindow } from './routing.js';

/** Порог заполненности контекстного окна (%), после которого публикуем context.limit_warning. */
const CONTEXT_LIMIT_WARNING_PERCENT = 90;

/**
 * Требует ли модель обязательного reasoning (adaptive thinking в том же
 * `max_tokens`).
 *
 * Источник ровно тот же, что у создания провайдера
 * (`routing.ts: callMaxOutputTokens`): явное значение модели в каталоге →
 * явное значение провайдера → эвристика протокола/хоста. Нужен везде, где
 * считается резерв под вывод (предохранитель окна, pre-flight приёма
 * сообщения): reasoning-пол `REASONING_MIN_OUTPUT_TOKENS` — часть резерва, и
 * без него `allowLimit` завышается.
 */
export function resolveRequiresReasoning(
  source: OrchestratorDepsSource,
  providerName: string,
  modelName: string,
): boolean {
  const providerConfig = source.providerLoader(providerName);
  if (!providerConfig) return false;
  try {
    return resolveProviderCompatibility({
      type: providerConfig.type,
      name: providerConfig.name,
      url: providerConfig.baseUrl,
      model: modelName,
      compatibility: source.resolveModelCompatibility?.(providerName, modelName)
        ?? providerConfig.compatibility,
    }).requireReasoning;
  } catch {
    // Эвристика сломаться не должна, но резерв без пола — не повод падать.
    return false;
  }
}

/**
 * Резерв под вывод для проверки окна — единый расчёт для предохранителя в
 * шаге цикла и для pre-flight приёма сообщения.
 *
 * В шаге цикла есть только оценка промпта (точный `usage` предыдущего вызова
 * — забота провайдера), поэтому `inputMeasuredTokens` не передаётся.
 * `requireReasoning` обязателен: у reasoning-модели пол
 * `REASONING_MIN_OUTPUT_TOKENS` входит в фактический `max_tokens` запроса, и
 * `allowLimit` без него завышается ровно на эту разницу.
 */
export function resolveContextFitReserve(
  source: OrchestratorDepsSource,
  args: {
    session: Pick<Session, 'settings'>;
    providerName: string;
    modelName: string;
    windowTokens: number;
    estimatedTokens: number;
  },
): number {
  return resolveMaxOutputTokens({
    sessionMax: args.session.settings.maxTokens,
    modelMax: source.resolveModelMaxOutputTokens?.(args.providerName, args.modelName),
    configMax: source.defaultMaxOutputTokens,
    requireReasoning: resolveRequiresReasoning(source, args.providerName, args.modelName),
    ...(args.windowTokens > 0 ? { contextWindow: args.windowTokens } : {}),
    ...(args.estimatedTokens > 0 ? { inputEstimatedTokens: args.estimatedTokens } : {}),
  });
}

/**
 * Pre-flight проверка объёма промпта относительно окна модели — **единый
 * шов** (`assertContextFits`) для приёма сообщения (`POST /sessions/:id/prompt`)
 * и страховки на старте хода.
 *
 * Оценка: база — либо готовая (`estimatedTokens` — вызывающий уже посчитал
 * по истории), либо кэш занятости сессии (`contextTokens`, ADR-148 этап 5:
 * то же значение `estimatePromptTokens`, записанное в конце хода), плюс
 * оценка новых символов сообщения тем же chars-per-token, что у промпта
 * (`estimateTokens`).
 *
 * Блокировка — только реальное превышение по окну ИЗ КАТАЛОГА и только при
 * политике `enforce` (решение владельца); «примерное» окно не блокирует.
 */
export async function checkContextFit(
  source: OrchestratorDepsSource,
  input: {
    session: Pick<Session, 'settings' | 'contextTokens'>;
    /** Готовая оценка промпта (токены) — если посчитана по истории. */
    estimatedTokens?: number;
    /** Дополнительные символы нового сообщения (оценка `chars / ratio`). */
    incomingChars?: number;
  },
): Promise<ContextFitResult> {
  const policy = source.contextWindowPolicy?.() ?? 'warn';
  const modelName = input.session.settings.model ?? '';
  const providerName = input.session.settings.provider ?? '';
  const windowInfo = resolveContextWindowInfo(source.optimizer, modelName);

  let estimatedTokens = input.estimatedTokens ?? input.session.contextTokens ?? 0;
  if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) estimatedTokens = 0;
  const incomingChars = input.incomingChars ?? 0;
  if (incomingChars > 0) {
    // ADR-071 §2.6: chars-per-token модели; нет калибровки — дефолт 4
    // (тонкий делегат фасада `_resolveTokenRatio` инлайнен).
    const ratio = (await source.loadTokenRatio(modelName)) ?? DEFAULT_CHARS_PER_TOKEN;
    estimatedTokens += estimateTokens(incomingChars, ratio);
  }

  const reserveTokens = resolveContextFitReserve(source, {
    session: input.session,
    providerName,
    modelName,
    windowTokens: windowInfo.windowTokens,
    estimatedTokens,
  });

  return assertContextFits({
    policy,
    estimatedTokens,
    windowTokens: windowInfo.windowTokens,
    reserveTokens,
    windowSource: windowInfo.windowSource,
    ...(modelName ? { model: modelName } : {}),
  });
}

/**
 * Ручная компактизация контекста сессии (`POST /sessions/:id/context/compact`).
 *
 * Вызов **не отправляет сообщение** и не начинает ход: это служебная
 * операция обслуживания контекста (кнопка «Сжать контекст»). Работа идёт
 * через тот же `forceCompression`, что у overflow-восстановления — второго
 * пути сжатия не появляется.
 *
 * После успеха: кэш занятости (`contextTokens`/`contextWindow`, ADR-148 этап
 * 5) обновляется точечной мутацией метаданных и в канал сессии уходит
 * `session.updated` **без истории** (инвариант 27) — иначе DTO показывал бы
 * до-сжатый уровень до финализации следующего хода.
 *
 * Ошибки сжатия (нечего сжимать, выключенный режим, недоступный провайдер,
 * обрезка лимитом вывода) — не 500: возвращается штатный ответ с
 * `compressed: false` и машинной причиной.
 */
export async function compactSessionContext(
  source: OrchestratorDepsSource,
  sessionId: string,
): Promise<{
  compressed: boolean;
  before_tokens?: number;
  after_tokens?: number;
  reason?: string;
}> {
  const optimizer = source.optimizer;
  if (!optimizer) return { compressed: false, reason: 'unavailable' };

  const session = await source.sessionManager.getSession(sessionId);
  if (!session) return { compressed: false, reason: 'not_found' };

  const beforeUsage = computeContextUsage(optimizer, session);
  // M4: выключенный режим сжатия — честная причина, без вызова LLM.
  if (!optimizer.effectiveMode(session)) {
    return { compressed: false, before_tokens: beforeUsage.tokens, reason: 'mode_disabled' };
  }

  try {
    const result = await forceCompression(
      session,
      {
        optimizer,
        sessionManager: source.sessionManager,
        eventBus: source.eventBus,
        saveSummary: createCompressionSummarySaver((...args) =>
          source.saveAssistantMessage(...args)),
      },
      { reason: 'manual' },
    );

    const afterUsage = computeContextUsage(optimizer, result.session);
    // ADR-148 этап 5: кэш занятости — точечная мутация метаданных (ADR-144),
    // значения те же, что у `context_usage` в DTO (`computeContextUsage`).
    await source.sessionManager.mutateMeta(sessionId, (s) => {
      s.contextTokens = afterUsage.tokens;
      // `estimated` — окно модели неизвестно: в кэш пишем `0` (= неизвестно),
      // и DTO снова отдаст фолбэк-оценку и `estimated: true`.
      s.contextWindow = afterUsage.estimated ? 0 : afterUsage.limit;
    }, { touchUpdatedAt: false });

    // Инвариант 27: занятость контекста видна другому клиенту — сводка без
    // истории (`SUMMARY_SERIALIZE_OPTS` = `includeMessages: false`).
    const meta = await source.sessionManager.getSessionMeta(sessionId);
    if (meta) {
      source.eventBus.publish(
        sessionId,
        'session.updated',
        serializeSession(meta, SUMMARY_SERIALIZE_OPTS),
      );
    }

    return { compressed: true, before_tokens: beforeUsage.tokens, after_tokens: afterUsage.tokens };
  } catch (e) {
    // Штатный ответ вместо 500: «сжать нечего», гонка с авто-сжатием,
    // недоступный провайдер — ожидаемые исходы ручной операции.
    const reason = compressionFailureReason(e);
    warning(
      'CONTEXT',
      `Manual compaction failed (${reason}): ${e instanceof Error ? e.message : String(e)}`,
    );
    return { compressed: false, before_tokens: beforeUsage.tokens, reason };
  }
}

/**
 * Публикует context.limit_warning, когда оценка токенов контекста достигла
 * порога (CONTEXT_LIMIT_WARNING_PERCENT) от окна модели. Уведомление не
 * блокирует вызов LLM — это fire-and-forget сигнал для UI.
 */
export function publishContextLimitWarning(
  source: OrchestratorDepsSource,
  sessionId: string,
  modelName: string,
  messages: Message[],
): void {
  if (!source.optimizer) return;
  const contextWindow = resolveModelContextWindow(modelName, source.optimizer);
  if (!(contextWindow > 0)) return;

  const estimatedTokens = source.optimizer.estimateTokens(messages);
  if (estimatedTokens <= 0) return;

  const percent = Math.round((estimatedTokens / contextWindow) * 100);
  if (percent >= CONTEXT_LIMIT_WARNING_PERCENT) {
    source.eventBus.publish(sessionId, 'context.limit_warning', {
      percent,
      context_window: contextWindow,
      estimated_tokens: estimatedTokens,
    });
  }
}

/**
 * ADR-157: зафиксировать исчерпание бюджета после финала хода.
 *
 * Два действия, оба best-effort:
 * 1. **Durable-причина** `budget_exhausted` (`appendStopRecord`) — следующая
 *    модель видит, почему ход оборвался, а UI рисует плашку по `metadata.reason`.
 * 2. **`status.queueStopped`** — следующий ход не стартует сам: очередь ждёт
 *    человека (`POST /queue/:id/resume`) или нового ввода. Без этого очередь
 *    запускала бы ходы подряд, каждый из которых не мог бы пройти лимит.
 *
 * Дедупликация — `streamId` хода: повторный терминальный статус записи не
 * добавляет. Ошибки не пробрасываются (финализация уже завершена).
 */
export async function applyBudgetStop(
  source: OrchestratorDepsSource,
  args: {
    sessionId: string;
    streamId: string;
    turnId: string;
    providerName?: string;
    model?: string;
    agentRole?: string;
    verdict: BudgetStepVerdict;
  },
): Promise<void> {
  const { verdict } = args;
  try {
    await appendStopRecord({
      sessionManager: source.sessionManager,
      eventBus: source.eventBus,
      sessionId: args.sessionId,
      input: {
        reason: 'budget_exhausted',
        limit: verdict.limit,
        budgetScope: verdict.scope,
        budgetPeriod: verdict.period,
        budgetUsed: verdict.used,
        ...(verdict.currency ? { budgetCurrency: verdict.currency } : {}),
        turnId: args.turnId,
        streamId: args.streamId,
        ...(args.providerName ? { provider: args.providerName } : {}),
        ...(args.model ? { model: args.model } : {}),
        ...(args.agentRole ? { agentRole: args.agentRole } : {}),
      },
      dedupeKey: args.streamId,
      obfuscate: (m) => source.obfuscateUserMessageForHistory(args.sessionId, m),
    });
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `Не удалось записать причину остановки (budget_exhausted): `
        + `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    await source.sessionManager.mutateMeta(args.sessionId, (meta) => {
      meta.status.queueStopped = true;
      meta.status.queueStoppedAt = nowISO();
    }, { touchUpdatedAt: false });
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `Не удалось остановить очередь после исчерпания бюджета: `
        + `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * ADR-104: применить очередь инъекций (steering) на границе шага.
 *
 * Вызывается в начале итерации цикла Tool Use — МЕЖДУ шагами: результаты
 * инструментов предыдущей итерации к этому моменту уже дописаны в
 * `currentMessages`, поэтому пары `toolUse`/`toolResult` не рвутся и модель
 * получает цепочку инструментов без «висячих» вызовов.
 *
 * Инъекция персистится как обычное user-сообщение с `metadata.steer=true`
 * (автор, время) — значит, она видна в истории и попадает в LLM-контекст
 * следующих ходов штатно. Текущий ход получает её через `currentMessages`.
 */
export async function applySteerInjectionsFlow(
  source: OrchestratorDepsSource,
  session: Session,
  currentMessages: LLMMessage[],
  publishChunk: (event: string, data: Record<string, unknown>) => void,
  agentRole: string | undefined,
  author: string,
  streamId: string,
  turnId?: string,
): Promise<void> {
  // Общая точка применения инъекций (ADR-104) — её же использует цикл
  // саб-агента (`engine/tools/task/run-cycle.ts`): семантика инъекции
  // (лимит, порядок, маркеры, payload событий) не должна расходиться
  // между основной сессией и дочерней.
  //
  // ADR-118 §4: `message.injected` удалён без dual-emit — материализация
  // сообщения в истории публикуется как `message.delivered` (id, `ord`,
  // роль, автор; без текста — текст в канал сессии не уходит).
  let deliveredOrd: number | undefined;
  await applySteerInjections({
    sessionManager: source.sessionManager,
    sessionId: session.id,
    llmMessages: currentMessages,
    toLlmMessages: (message) => sessionMessagesToLlmFn([message], agentRole, author),
    persist: async (message) => {
      const stored = await source.sessionManager
        .appendMessage(session.id, message)
        .catch(() => null);
      // ADR-118 §2: `ord` — монотонный порядок записи в истории.
      deliveredOrd = stored?.ord ?? message.ord;
      // Позиция сообщения в истории (0-based) — как в `GET /:id/messages`,
      // чтобы UI мог добавить его в ленту без полной перезагрузки.
      return { index: (stored?.seq ?? message.seq) - 1 };
    },
    publishInjected: (event) => {
      publishChunk('message.delivered', {
        messageId: event.message_id,
        ord: deliveredOrd ?? 0,
        role: MessageRole.USER,
        ...(event.author ? { author: event.author } : {}),
        // ADR-118 §4 (аддитивно): ход, в который вмешались, — клиент
        // привязывает инъекцию к нему (группировка по `turn_id`).
        ...(turnId ? { turnId } : {}),
      });
    },
    publishDropped: (event) => publishChunk('steer.dropped', event),
    streamId,
  });
}
