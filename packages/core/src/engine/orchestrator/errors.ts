/**
 * ADR-095 (шаг 6a): ошибки LLM-стрима оркестратора.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения. Класс
 * `ChatOrchestrator` сохраняет делегации `_formatLlmError`, `_errorTypeI18n`,
 * `_handleLlmFailure`; тип `LlmFailureContext` перенесён сюда.
 *
 * Решение владельца 2026-11-06: терминальная ошибка **основной** сессии больше
 * **не создаёт assistant-сообщение** (в истории/ленте ничего не остаётся);
 * фиксируются `last_error` на user-реплике и aux-расход `llm-error`.
 */
import type { Message, TokenUsage } from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import { ContextLengthExceededError, RemoteAuthExpiredError } from '../../providers/exceptions.js';
import { RemoteError } from '../../remote/types.js';
import { classifyLlmErrorFor, DoomLoopStopError, isLlmErrorRecoverable, LLM_MAX_ATTEMPTS, clampMaxAttempts, retryAfterMsFromError } from '../llm-error.js';
import { WorktreeDirectoryMissingError } from '../worktree/errors.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { warning } from '../../logger.js';
import { estimateUsage, addTokenUsage } from './usage.js';
import type { AuxUsageRecorder } from '../usage-accounting.js';
import { appendStopRecord } from '../stop-record.js';
import { recordLastTurn } from './last-turn.js';

/**
 * Контекст терминальной ошибки LLM основной сессии. Заполняется на месте
 * сбоя (там доступны накопленные usage/контент). Сообщение об ошибке больше не
 * пишется — значения нужны только для учёта расхода и `last_error`.
 */
export interface LlmFailureContext {
  /** Длительность прогона до сбоя (роллап аналитики `usage`). */
  durationMs: number;
  /** Фактический usage, если провайдер успел его отдать (иначе — оценка). */
  usage?: TokenUsage;
  model?: string;
  providerName?: string;
  agentRole?: string;
  /** Частичный ответ до сбоя — база для оценки output-токенов. */
  content?: string;
  /** Размер отправленного промпта в символах — база для оценки input-токенов. */
  promptChars?: number;
  /**
   * Явный тип ошибки (ADR-041). Нужен там, где сообщение локализовано и
   * `classifyLlmError` не может определить тип по тексту (например
   * `provider_not_found`): при переданном значении приоритетнее классификации.
   */
  errorType?: string;
  /**
   * ADR-102: расход **предыдущих** шагов хода (без текущего вызова). Счётчики
   * сессии и аналитика получают `turnUsage + оценка этого вызова` — без потерь
   * и без двойного счёта.
   */
  turnUsage?: TokenUsage;
}

/**
 * Человекочитаемое описание ошибки LLM (таймаут/обрыв соединения, сетевая
 * ошибка). Для остальных ошибок — исходный текст. `i18n` — ключ ADR-041 для
 * metadata (UI локализует сам).
 */
export function formatLlmError(error: unknown): { text: string; i18n?: ReturnType<typeof i18nMeta> } {
  // Гибрид (ADR-042): нет токена к серверу — единый понятный текст и i18n-ключ
  // **только** для этой ошибки (прочие auth_error остаются с сырым текстом).
  if (error instanceof RemoteAuthExpiredError) {
    return {
      text: sm('router.remote_auth_expired'),
      i18n: i18nMeta('router.remote_auth_expired'),
    };
  }
  // Гибрид: сетевой сбой обновления токена — это сетевая ошибка, а не ошибка
  // провайдера. Иначе UI показал бы русский текст «Сервер авторизации
  // недоступен…» как ошибку модели (и без i18n-ключа).
  if (error instanceof RemoteError && error.code === 'OFFLINE') {
    return { text: sm('router.network_error'), i18n: i18nMeta('router.network_error') };
  }
  // ADR-114 §3.2: исчезнувший каталог worktree — fail-closed с i18n-ключом
  // (`worktree.directory_missing`), а не текстом ошибки в лог-формате.
  if (error instanceof WorktreeDirectoryMissingError) {
    const params = { path: error.directory };
    return {
      text: sm('worktree.directory_missing', params),
      i18n: i18nMeta('worktree.directory_missing', params),
    };
  }
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  if (lower.includes('abort') || lower.includes('operation was aborted') || lower.includes('timed out') || lower.includes('timeout')) {
    return { text: sm('router.timeout'), i18n: i18nMeta('router.timeout') };
  }
  if (lower.includes('fetch failed') || lower.includes('network') || lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('eai_again')) {
    return { text: sm('router.network_error'), i18n: i18nMeta('router.network_error') };
  }
  return { text: raw };
}

/**
 * i18n-ключ по типу ошибки (ADR-041). Ранее писался в metadata
 * assistant-сообщения об ошибке; теперь основная сессия сообщения не создаёт,
 * хелпер оставлен для диагностики/внешних потребителей.
 *
 * `ctx.providerName` нужен ключу `router.provider_not_found` (в en-шаблоне есть
 * `{provider}`): без параметра UI показал бы сырой плейсхолдер.
 */
export function errorTypeI18n(
  errorType: string,
  ctx?: { providerName?: string },
): ReturnType<typeof i18nMeta> | undefined {
  switch (errorType) {
    case 'timeout': return i18nMeta('router.timeout');
    case 'network_error': return i18nMeta('router.network_error');
    case 'rate_limit': return i18nMeta('router.rate_limit_exceeded');
    // 403 (аддендум ADR-041): доступ к модели закрыт провайдером — повтор
    // осмыслен, но человеку нужно проверить доступ/тариф или сменить модель.
    case 'access_denied': return i18nMeta('router.access_denied');
    // ADR-150: квота/биллинг провайдера — повтор не помогает.
    case 'quota_exceeded': return i18nMeta('router.quota_exceeded');
    case 'context_length': return i18nMeta('router.context_length_exceeded');
    // Ответ остался обрезанным лимитом вывода (`max_tokens` исчерпан) — повтор
    // того же запроса бессмыслен (сжатие: shorten-повтор уже был).
    case 'output_limit': return i18nMeta('router.output_limit');
    case 'no_user_query': return i18nMeta('router.no_user_query');
    case 'remote_auth_expired': return i18nMeta('router.remote_auth_expired');
    case 'provider_not_found': return ctx?.providerName
      ? i18nMeta('router.provider_not_found', { provider: ctx.providerName })
      : i18nMeta('router.provider_not_found');
    default: return undefined;
  }
}

/**
 * Зависимости `handleLlmFailure`.
 *
 * `recordUsage` — шов aux-учёта (ADR-102): терминальная ошибка основной сессии
 * сообщением не становится, но её расход попадает в счётчики/аналитику с
 * `source: 'llm-error'` (`engine/usage-accounting.ts`, best-effort).
 *
 * `eventBus`/`obfuscate` — ADR-150: durable-запись причины остановки
 * (`engine/stop-record.ts`). Заданы только там, где ошибка **останавливает
 * ход пользователя**: вспомогательные LLM-вызовы (сжатие контекста, debug-эхо)
 * ход не останавливают, и запись для них была бы ложной.
 */
export interface HandleLlmFailureDeps {
  sessionManager: SessionManager;
  recordUsage?: AuxUsageRecorder;
  /** Шина сессии — публикация `message.added` для записи причины остановки. */
  eventBus?: EventBus;
  /** Обфускация тела записи (ADR-036): текст провайдера может нести секреты. */
  obfuscate?: (sessionId: string, message: Message) => Promise<Message>;
  /**
   * Пакет «индивидуальные параметры провайдера»: глобальный дефолт числа
   * попыток (`llm.maxRetries`). Не задан — `LLM_MAX_ATTEMPTS`; эффективное
   * значение хода (`retryPolicy.maxAttempts` из метаданных сессии, записанное
   * процессором на старте хода) приоритетнее — берётся из свежего снимка.
   */
  globalMaxRetries?: number;
}

/**
 * Единая обработка ошибки LLM-стрима основной сессии.
 *
 * Ошибка **не создаёт assistant-сообщение** (решение владельца 2026-11-06): в
 * истории и ленте после reload плашка `stream.error` (UI) исчезает. Здесь
 * фиксируются:
 *  - `last_error` в user-сообщение сессии (по `stream_id`);
 *  - расход неудавшегося вызова как **aux-вызов** `llm-error` (счётчики сессии
 *    + роллап `usage`, без `messages`) — только когда повтор невозможен/исчерпан
 *    (`attempt`); на recoverable-ретраях ничего не пишется, иначе расход
 *    считался бы многократно;
 *  - ADR-150: durable-запись причины остановки (`engine/stop-record.ts`) —
 *    служебное сообщение `execution_stopped` в истории; тоже **только** при
 *    терминальном исходе и **только** если заданы `deps.eventBus`/`deps.obfuscate`
 *    (вспомогательные LLM-вызовы — сжатие контекста, debug-эхо — ход
 *    пользователя не останавливают, запись для них была бы ложной).
 *
 * Возвращает ProcessMessageResult. Публикация финального исхода (stream.retry
 * для recoverable / stream.error для non-recoverable) — зона ответственности
 * QueueProcessor, чтобы не было двойной публикации stream.error. Если ошибка
 * recoverable — session разблокируется на уровне QueueProcessor после
 * исчерпания попыток; сессия не остаётся заблокированной навсегда.
 *
 * Дочерние сессии (саб-агенты) сохраняют ошибку сообщением `role: 'error'` в
 * своём цикле (`engine/tools/task/run-cycle.ts`) — основной агент должен видеть,
 * что была проблема.
 */
export async function handleLlmFailure(
  sessionId: string,
  streamId: string,
  error: unknown,
  attempt: number | undefined,
  ctx: LlmFailureContext | undefined,
  deps: HandleLlmFailureDeps,
): Promise<{ error?: string; errorType?: string; canRetry?: boolean; retryAfterMs?: number }> {
  const rawError = error instanceof Error ? error.message : String(error);
  const formatted = formatLlmError(error);
  const humanError = formatted.text;
  // ADR-114 §3.2: каталог worktree исчез — повтор не поможет (фоллбек в
  // `project.workspace` запрещён), поэтому ход невосстановим.
  const worktreeMissing = error instanceof WorktreeDirectoryMissingError;
  // ContextLengthExceededError несёт русское сообщение («Контекстное окно
  // превышено») — текстовый классификатор его не распознаёт, поэтому тип
  // определяем по классу ошибки, чтобы UI показал дружелюбное сообщение.
  const errorType = ctx?.errorType
    ?? (worktreeMissing
      ? 'worktree_directory_missing'
      : error instanceof ContextLengthExceededError
        ? 'context_length'
        // Объект, а не только текст: RemoteError(OFFLINE) → network_error
        // (recoverable), RemoteError(AUTH)/RemoteAuthExpiredError →
        // remote_auth_expired (терминально, нужен повторный вход в гибрид).
        : classifyLlmErrorFor(error));
  const canRetry = worktreeMissing ? false : isLlmErrorRecoverable(error, rawError, errorType);
  // Doom-loop (hard, `llm.doomLoop.mode`): ход остановлен защитой от
  // зацикливания. Автоматический ретрай бессмысленен (повтор того же запроса
  // снова упрётся в порог), а повтор **человеком** осмыслен — поэтому в
  // durable-записи `retryable: true` (причина `internal` в таблице UI —
  // `resumable`), а `canRetry: false` не даёт `QueueProcessor` тратить попытки.
  const doomLoop = error instanceof DoomLoopStopError;
  // `Retry-After` провайдера (429): значение уезжает в результат вместе с
  // ошибкой — `QueueProcessor` считает по нему паузу (`retryDelayMs`) вместо
  // жёсткой лестницы. Аддитивное поле — существующих потребителей не ломает.
  const retryAfterMs = retryAfterMsFromError(error);
  const effectiveCanRetry = doomLoop ? false : canRetry;
  // Пакет «индивидуальные параметры провайдера»: предел попыток хода —
  // durable-поле сессии `retryPolicy.maxAttempts` (записано процессором на
  // старте хода, переживает reload) → глобальный `llm.maxRetries` →
  // `LLM_MAX_ATTEMPTS`. Тот же источник, что у `QueueProcessor` (там
  // `turnMaxAttempts` решает исчерпание) — расход/запись не расходятся.
  // Читается из меты сессии (не из свежего снимка ниже): значение пишется
  // на старте хода и доступно до загрузки полного снимка.
  const effectiveMaxAttempts = clampMaxAttempts(
    (await deps.sessionManager.getSessionMeta(sessionId))?.retryPolicy?.maxAttempts
      ?? deps.globalMaxRetries ?? LLM_MAX_ATTEMPTS,
  );

  // Расход неудавшегося вызова пишем один раз — когда повтора уже не будет
  // (unrecoverable / последняя попытка / прямой вызов без QueueProcessor).
  // Иначе на каждый recoverable-ретрай счётчики/аналитика получали бы дубль.
  //
  // `attempt` — **всего** попыток хода (её передаёт `QueueProcessor`, счётчик
  // инкрементирован до вызова), поэтому сравнение нестрогое: ровно как у
  // процессора (`retryCount >= turnMaxAttempts`) и у саб-агента
  // (`attempt >= maxRetries`). При `>` третья (последняя) попытка считалась
  // не-терминальной: durable-запись `execution_stopped` не писалась, а
  // процессор ход всё равно закрывал — «тихая остановка» без следа в истории
  // и без видимой ошибки после перезагрузки (репорт владельца: сессия
  // `mx6acwg8-5p4-y0qbntx7`, rate-limit исчерпан на третьей попытке).
  const isTerminal = !effectiveCanRetry || attempt === undefined || attempt >= effectiveMaxAttempts;

  if (isTerminal && ctx && deps.recordUsage) {
    try {
      const estimated = estimateUsage(
        ctx.usage,
        ctx.promptChars ?? 0,
        (ctx.content ?? '').length,
      );
      // ADR-102: расход хода — предыдущие шаги + этот (оценённый) вызов.
      const turnUsage = ctx.turnUsage !== undefined
        ? addTokenUsage(ctx.turnUsage, estimated.usage)
        : estimated.usage;
      // Сообщения нет — aux-запись без `messages`; сессия/аналитика получают
      // расход как обычный вызов провайдера.
      await deps.recordUsage({
        sessionId,
        usage: turnUsage,
        ...(ctx.model !== undefined ? { model: ctx.model } : {}),
        ...(ctx.providerName !== undefined ? { provider: ctx.providerName } : {}),
        ...(ctx.agentRole !== undefined ? { agent: ctx.agentRole } : {}),
        durationMs: ctx.durationMs,
        source: 'llm-error',
      });
    } catch (err) {
      // `recordAuxUsage` сам глотает ошибки хранилища/аналитики; здесь — на
      // случай нестандартного рекордера.
      warning('ORCHESTRATOR', `Не удалось учесть расход ошибки LLM: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Свежий снимок сессии — берётся один раз: по нему и пишется `last_error`,
  // и из него берётся id хода (`currentStream.turnId`) для записи причины
  // остановки (ADR-150).
  let freshSession: Awaited<ReturnType<SessionManager['getSession']>> = null;
  /**
   * Ход принят вопреки превышению окна (`allowOverContext`): авторетраи для
   * него отключены, и в durable-записи стоит `retry_suppressed` — UI по нему не
   * предлагает «Повторить» (решение владельца).
   */
  let retrySuppressed = false;
  try {
    // `last_error` — служебная пометка реплики хода: пишем точечно (по `id`
    // свежего снимка) и **без** `touchUpdatedAt` — сессия не «оживляется» и
    // время настоящего изменения не перебивается. История не перезаписывается.
    freshSession = await deps.sessionManager.getSession(sessionId);
    const userMsg = freshSession?.messages.find(
      (m) => m.role === MessageRole.USER && m.metadata?.stream_id === streamId,
    );
    retrySuppressed = userMsg?.metadata?.context_override === true;
    if (userMsg) {
      await deps.sessionManager.mutateMessage(sessionId, userMsg.id, (target) => {
        target.metadata = { ...target.metadata, last_error: humanError };
      }, { touchUpdatedAt: false });
    }
  } catch (err) {
    warning('ORCHESTRATOR', `Не удалось записать last_error: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ADR-150: durable-запись причины остановки — **только** при терминальном
  // исходе: на recoverable-попытке повтор ещё будет, запись появилась бы
  // раньше времени (и съела бы ключ дедупликации хода).
  //
  // Ключ дедупликации — `streamId` хода: повторный терминальный статус того
  // же хода второй записи не добавляет. Ошибка записи не ломает обработку
  // ошибки (остановка уже состоялась — фиксация best-effort).
  if (isTerminal) {
    // Причина остановки: doom-loop (`hard`) — `internal` (повтор осмыслен для
    // человека, но не автоматически); ответ, остававшийся обрезанным лимитом
    // вывода (после shorten-повтора сжатия), — это `output_limit`, а не сбой
    // провайдера: ход остановлен бюджетом вывода, и UI локализует подпись по
    // `reason`. Прочие причины — прежнее поведение (`provider_error`).
    const outputLimit = errorType === 'output_limit';
    try {
      const turnId = freshSession?.currentStream?.turnId;
      await appendStopRecord({
        sessionManager: deps.sessionManager,
        ...(deps.eventBus ? { eventBus: deps.eventBus } : {}),
        sessionId,
        input: {
          reason: doomLoop ? 'internal' : outputLimit ? 'output_limit' : 'provider_error',
          errorType,
          // Doom-loop: повтор осмысленен для человека («Продолжить»), но не
          // автоматически — см. `doomLoop` выше.
          retryable: doomLoop ? true : canRetry,
          attempts: attempt,
          // Эффективный предел хода (durable-поле сессии → глобальный
          // `llm.maxRetries` → `LLM_MAX_ATTEMPTS`) — тот же, что решал
          // исчерпание выше; голая константа врала бы после reload.
          maxRetries: effectiveMaxAttempts,
          // Тело конверта — сырой текст провайдера (ADR-036: обфускация).
          error: rawError || humanError,
          provider: ctx?.providerName,
          model: ctx?.model,
          agentRole: ctx?.agentRole,
          turnId,
          streamId,
          // Аддитивно: инструмент/счётчик повторов (только metadata записи).
          ...(doomLoop
            ? { doomLoop: { tool: (error as DoomLoopStopError).tool, count: (error as DoomLoopStopError).count } }
            : {}),
          // Аддитивно: ход с отключёнными авторетраями (override контекста).
          ...(retrySuppressed ? { retrySuppressed: true } : {}),
        },
        dedupeKey: streamId,
        ...(deps.obfuscate
          ? { obfuscate: (m: Message) => deps.obfuscate!(sessionId, m) }
          : {}),
      });
    } catch (err) {
      warning(
        'ORCHESTRATOR',
        `Не удалось записать причину остановки: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Durable-исход хода для списков (`status.lastTurn`): ход оборван ошибкой
    // провайдера — левое дерево UI красит сессию как критическую. Обрезанный
    // лимитом вывода ответ — исход `limit` с причиной `output_limit` (ход
    // остановлен бюджетом вывода, а не сбоем). Тоже только при терминальном
    // исходе (на recoverable-попытке ход ещё идёт) и той же точечной мутацией
    // метаданных; ошибка записи не ломает обработку ошибки.
    await recordLastTurn(deps.sessionManager, sessionId, outputLimit
      ? { outcome: 'limit', reason: 'output_limit' }
      : doomLoop
        ? { outcome: 'error', reason: 'internal' }
        : { outcome: 'error', reason: 'provider_error' });
  }

  return { error: humanError, errorType, canRetry: effectiveCanRetry, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}
