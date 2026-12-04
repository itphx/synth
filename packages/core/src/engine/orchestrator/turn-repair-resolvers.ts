/**
 * ADR-155 (аддендум): **доменные резолверы** открытых tool-вызовов —
 * «доиграть по durable-состоянию, а не писать tombstone».
 *
 * Шов `repairOpenCallsBeforeTurn` (`turn-repair-replay.ts`) закрывает открытые
 * вызовы в начале хода: сначала спрашивает резолвер, затем — стратегия
 * восстановления тула (`replay`) и только потом tombstone. Резолвер нужен там,
 * где результат вызова **уже существует** в durable-состоянии и его достаточно
 * прочитать: `task` (итог ребёнка по `Session.parentCallId`, доигрывает
 * `resumeOpenTaskCalls`) и `question` (запись вопроса — этот модуль).
 *
 * ## Почему `question` — резолвер, а не tombstone
 *
 * Вопрос пользователю ждёт ответа **вне хода** (запись `pending` в порту
 * `QuestionRepository`). Рестарт инстанса убивает ожидание в памяти, но не
 * сам вопрос: человек продолжает видеть его в доке (UI восстанавливает док по
 * `GET /sessions/:id/questions?status=pending`), отвечает — и запись получает
 * `answered` с ответами. Tombstone в этом месте — прямая ложь модели («результат
 * потерян») и потеря ответа человека: агент продолжал работу без ответа.
 *
 * Поэтому:
 *  - `answered` — результат берётся из записи (ждать нечего);
 *  - `pending` — ожидание **перевзводится** (`QuestionService.rearmPending`):
 *    ход встаёт и ждёт ответа, как будто рестарта не было;
 *  - `cancelled` — результат с причиной из записи (таймаут/отмена/прерывание);
 *  - записи нет — `null`: закрытие решит стратегия тула (`question` объявлен
 *    `tombstone` — получит tombstone, и это корректно: вопроса нет вовсе).
 *
 * Ошибка чтения/сервиса — `null` (fail-safe: вызов закроется tombstone'ом,
 * разрыв истории не останется, а ход не упадёт).
 *
 * Модуль расширяемый: в B2 сюда добавлен резолвер `approval` (ожидание
 * подтверждения) с той же формой — `create<X>Resolver(deps)`. Одна точка
 * подключения — единая фабрика {@link createTurnRepairResolvers} (ниже): её
 * зовут **оба** цикла (основной ход и прогон саб-агента), поэтому порядок
 * «вопрос → подтверждение» и поиск записи по `tool_call_id` не расходятся.
 *
 * ## Почему deny-результат собирает `tools/deny-result.ts`
 *
 * Этот файл достижим из графа тулов (`task/tool` → `run-cycle` → `stop-record` →
 * `turn-repair`), поэтому импорт полного пути исполнения (`tools/tool-execution.js`)
 * замкнул бы цикл. Сборщик deny-результата вынесен в листовой модуль
 * (`tools/deny-result.ts`) — реализация одна и у цикла шага, и у доигрывания
 * (своя копия уже привела бы к расхождению текста/метаданных отказа).
 */
import type { QuestionRecord } from '@itphx/synth-shared';
import { warning } from '../../logger.js';
import { isApprovalForCallSession, type ApprovalDecision } from '../permission/approval.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import { t as sm, i18n as i18nMeta, type SystemMessageKey } from '../system-messages.js';
import type { QuestionListFilter, QuestionOutcome } from '../question/types.js';
import { formatAnswers } from '../tools/question.js';
import { buildDenyResult } from '../tools/deny-result.js';
import type { ToolCallResult } from './turn-repair.js';
import type { RepairResolveContext, RepairToolCall } from './turn-repair-replay.js';

/**
 * Предел выборки вопросов при поиске записи по `tool_call_id`.
 *
 * Порт не умеет выборку по `toolCallId`, поэтому запись ищется среди свежих
 * вопросов сессии; предел (1000) с запасом покрывает реальное число вопросов
 * одной сессии — они терминальны и вычищаются retention-очисткой.
 */
export const QUESTION_LOOKUP_LIMIT = 1000;

/**
 * Срез сервиса вопросов, которым пользуется резолвер (ADR-155, аддендум B1).
 *
 * Нужны ровно две вещи: прочитать записи сессии (поиск по `tool_call_id` — порт
 * такой выборки не умеет) и перевзвести ожидание. Вопросов резолвер не создаёт
 * и не отвечает за них.
 */
export interface QuestionResolverSource {
  list(filter?: QuestionListFilter): Promise<QuestionRecord[]>;
  rearmPending(id: string, opts?: { signal?: AbortSignal }): Promise<QuestionOutcome | null>;
}

/**
 * Зависимости резолвера `question`.
 *
 * `questionService` — только метод перевзвода (`rearmPending`): резолвер не
 * создаёт вопросы и не отвечает за них, он лишь ждёт исход durable-записи.
 * `findQuestionByCallId` — чтение записи по `tool_call_id` (в сервисе это
 * `list({ sessionId })`, в тестах/других сборках — что есть под рукой).
 */
export interface QuestionResolverDeps {
  questionService?: {
    rearmPending(id: string, opts?: { signal?: AbortSignal }): Promise<QuestionOutcome | null>;
  };
  /** Порт/сервис для чтения записи по `toolCallId`. Нет — резолвер не работает. */
  findQuestionByCallId?: (
    sessionId: string,
    toolCallId: string,
  ) => Promise<QuestionRecord | null>;
}

/** Контекст вызова резолвера: сессия и сигнал отмены хода («Стоп»). */
export type ResolverContext = RepairResolveContext;

/** Форма резолвера: результат закрывает вызов, `null` — решает стратегия тула. */
export type ToolCallResolverFn = (
  call: RepairToolCall,
  ctx: ResolverContext,
) => Promise<ToolCallResult | null>;

/** Результат «вопрос отвечен» — как у тула `question` (текст + метаданные). */
function answeredResult(
  record: QuestionRecord,
  answers: string[][],
): ToolCallResult {
  const summary = formatAnswers(record.questions, answers);
  return {
    content: sm('question.answered', { answers: summary }),
    metadata: {
      question_id: record.id,
      answers,
      // Доигрывание, а не переисполнение: ответ взялся из durable-записи.
      repair: 'resumed',
      i18n: i18nMeta('question.answered', { answers: summary }),
    },
  };
}

/** Результат «вопрос снят» — тот же текст, что отдаёт тул при отмене. */
function cancelledResult(record: QuestionRecord, reason: string): ToolCallResult {
  return {
    content: sm('question.cancelled', { reason }),
    metadata: {
      question_id: record.id,
      reason,
      // Как в туле: отмена — не успешный исход (`isError: true` у результата).
      is_error: true,
      repair: 'cancelled',
      i18n: i18nMeta('question.cancelled', { reason }),
    },
  };
}

/**
 * Создать резолвер `question` (ADR-155, аддендум B1).
 *
 * Правила — по состоянию durable-записи (см. заголовок модуля). Повторная
 * попытка закрыть тот же вызов после ответа безопасна: запись уже `answered`,
 * и результат отдаётся сразу, без ожидания.
 */
export function createQuestionResolver(deps: QuestionResolverDeps): ToolCallResolverFn {
  return async (call, ctx) => {
    const service = deps.questionService;
    const find = deps.findQuestionByCallId;
    if (!service || !find) return null;

    let record: QuestionRecord | null;
    try {
      record = await find(ctx.sessionId, call.id);
    } catch {
      // Чтение не удалось — fail-safe: вызов закроет tombstone (стратегия тула).
      return null;
    }
    if (!record) return null;

    if (record.status === 'answered') {
      return answeredResult(record, record.answers ?? []);
    }
    if (record.status === 'cancelled') {
      return cancelledResult(record, record.cancelReason ?? 'cancelled');
    }

    // Запись открыта — перевзводим ожидание и ждём ответа (как до рестарта).
    let outcome: QuestionOutcome | null;
    try {
      outcome = await service.rearmPending(
        record.id,
        ctx.abortSignal ? { signal: ctx.abortSignal } : undefined,
      );
    } catch {
      return null;
    }
    if (outcome) {
      return outcome.status === 'answered'
        ? answeredResult(outcome.question, outcome.answers)
        : cancelledResult(outcome.question, outcome.reason);
    }

    // `null` — запись закрыли между чтением и перевзводом (ответ/отмена уже
    // пришли): перечитываем один раз, чтобы не писать tombstone вместо ответа.
    let fresh: QuestionRecord | null;
    try {
      fresh = await find(ctx.sessionId, call.id);
    } catch {
      return null;
    }
    if (fresh?.status === 'answered') return answeredResult(fresh, fresh.answers ?? []);
    if (fresh?.status === 'cancelled') return cancelledResult(fresh, fresh.cancelReason ?? 'cancelled');
    return null;
  };
}

// --- ADR-155 (аддендум B2): подтверждение прав как resume-исход ---

/**
 * Доступ резолвера к durable-ожиданиям подтверждения.
 *
 * Узкий срез `PermissionApprovalManager` (а не весь менеджер): резолвер не
 * публикует ask'и и не отвечает за них — он только находит ожидание вызова,
 * перевзводит его и получает решение. Тесты подставляют ровно эти методы.
 */
export interface ApprovalResolverSource {
  /**
   * Ожидания сессии, индексированные по `tool_call_id` вызова.
   *
   * **Одна карта на проход**, а не поиск на каждый вызов (`findByCallId`):
   * раньше резолвер и boot делали по полному `repository.list(sessionId)` на
   * каждый открытый вызов. Legacy-записи (без `callId`) в карте отсутствуют —
   * доигрывать по ним нечего.
   */
  listByCallId(sessionId: string): Promise<Map<string, PendingApprovalRecord>>;
  /**
   * Перевзвести ожидание и дождаться решения; зафиксированное решение
   * (`decision`) возвращается сразу, без повторного ask'а. `null` — записи уже
   * нет (ответили/сняли, пока читали).
   */
  rearmPending(
    record: PendingApprovalRecord,
    opts?: { signal?: AbortSignal },
  ): Promise<ApprovalDecision | null>;
  /** Снять запись ожидания (идемпотентно) — после вынесенного решения. */
  removePending?(approvalId: string): Promise<void>;
}

/** Зависимости резолвера `approval`. */
export interface ApprovalResolverDeps {
  /** Источник ожиданий. Нет — резолвер не работает (`null`). */
  approvals?: ApprovalResolverSource;
  /**
   * Исполнение **подтверждённого** вызова.
   *
   * Внедряется оркестратором: он собирает `ToolContext` сессии так же, как для
   * обычного вызова шага (рабочий каталог, worktree, профили контура, принципал),
   * но **перепроверяет permission-слой** перед исполнением (ADR-025/ADR-029):
   * правила могли измениться после ask'а (`deny` в сессии, `mcpToolSettings`,
   * `toolsDisabled`, режим `plan`, отсутствующий workspace). `deny` → результат
   * отказа, а не исполнение и не tombstone.
   *
   * `null` — исполнить нечем (тула нет в реестре, MCP вне активного набора).
   */
  executeApprovedCall?: (call: RepairToolCall) => Promise<ToolCallResult | null>;
  /**
   * «Разрешить в сессии» после восстановления (ADR-155, аддендум B2): выдать
   * сессионный allow-грант — **тот же шов**, что у живого пути
   * (`grantSessionToolAllow`), с `trigger` из снимка ожидания.
   *
   * Вызывается только когда человек ответил `once: false` (`record.once`) и
   * вызов исполнен. Для `execute_shell` без `trigger` грант не выдаётся
   * (fail-closed внутри шва: паттерн «на всю команду» шире одобренного).
   * Идемпотентен: повторная выдача добавляет те же ключи правил.
   */
  grantSessionAllow?: (record: PendingApprovalRecord) => Promise<void>;
}

/**
 * Тулы, которые после рестарта **не доигрываются** даже с подтверждением
 * (ADR-155, аддендум B2).
 *
 * `send_attachment`: отправка вложения живёт в коллекторе исходящих частей
 * **того хода** (`ToolContext.outboundParts`), которого больше нет — нового
 * коллектора у доигрывания нет. Исполнить тул «наполовину» (без вложения)
 * нельзя: модели ушёл бы ложный «отправлено» без самой отправки. Поэтому такой
 * вызов получает честный отказ «повтори» и запись ожидания снимается — иначе
 * подтверждение висело бы, а исполнить его нечем никогда.
 */
const RESUME_UNSUPPORTED_TOOLS: ReadonlySet<string> = new Set(['send_attachment']);

/**
 * Текст отказа по подтверждению — **тот же сборщик**, что у deny-результата
 * цикла шага (`buildDenyResult`): текст `Permission denied: <причина>`, флаг
 * ошибки и блок `permission` в метаданных одинаковы, чтобы модель/UI не видели
 * двух разных форм отказа (ADR-025/ADR-029).
 */
function approvalDenyResult(
  record: PendingApprovalRecord,
  why: string,
  repair: 'denied' | 'approval_expired',
): ToolCallResult {
  const matchedRule = record.trigger?.matchedRule;
  const deny = buildDenyResult({
    reason: why,
    ...(matchedRule ? { matchedRule } : {}),
  });
  return {
    content: deny.content,
    metadata: {
      ...(deny.metadata ?? {}),
      approval_id: record.approvalId,
      // Отказ — не успешный исход вызова (как у deny-результата шага).
      is_error: true,
      // Маркер исхода: `approval_expired` — срок вышел пока инстанс лежал (тот
      // же маркер, что у boot-пути `turn-repair.ts`): инструмент не исполнялся
      // вовсе, и это видно по метаданным, а не только по тексту.
      repair,
    },
  };
}

/** Причина отказа по решению ожидания — те же тексты, что у цикла хода. */
function denyReason(decision: ApprovalDecision): string {
  if (decision.timeout) return sm('permission.repair_expired');
  if (decision.cancelled) return sm('permission.ask_cancelled');
  if (decision.noSubscribers) return sm('permission.ask_no_subscribers');
  return sm('permission.ask_denied');
}

/**
 * Создать резолвер `approval` (ADR-155, аддендум B2).
 *
 * ## Почему это безопасно для любого тула
 *
 * Гейт прав стоит **до** исполнения инструмента: пока висит ask, вызов не
 * исполнялся. Значит после рестарта доигрывание — не replay с побочными
 * эффектами, а первое исполнение уже одобренного действия. Поэтому здесь нет
 * ни списка «безопасных» тулов, ни стратегии `recovery`: решает решение человека.
 * Само решение при этом **durable** (`record.decision`): HTTP-ответ на
 * восстановленное ожидание фиксирует его и не снимает запись, поэтому исход не
 * зависит от того, успел ли человек ответить до старта хода.
 *
 * ## Исходы
 *
 *  - `approved` → вызов **исполняется один раз** (`executeApprovedCall`);
 *    permission-слой перепроверяется оркестратором (ADR-025/ADR-029) — если
 *    появился `deny`, возвращается результат отказа исполнения **как есть**
 *    (`repair:'denied_after_ask'`, маркер гейта, а не «доиграно»); иначе вызов
 *    закрывается обычным `tool`-результатом с тем же `tool_call_id`
 *    (`metadata.repair: 'resumed'`). Ответ человека `once: false` («Разрешить в
 *    сессии») доводится до правила в сессии (`grantSessionAllow`) — тем же швом,
 *    что живой путь: иначе намерение терялось бы вместе с памятью процесса;
 *  - `denied`/`timeout`/`cancelled` → `tool`-результат-отказ с причиной
 *    (`is_error: true`; маркер `denied` или `approval_expired`), исполнения нет;
 *  - тул не доигрывается после рестарта (`RESUME_UNSUPPORTED_TOOLS`) → честный
 *    отказ «повтори вызов», запись снимается;
 *  - ожидание не решено — **ждём**: резолвер висит на решении, пока человек не
 *    ответит (ход встаёт, как будто рестарта не было). Подписки не проверяются —
 *    так же ведёт себя перевзвод вопроса (`QuestionService.rearmPending`):
 *    человек может подключиться к UI через секунду после старта хода, а
 *    безграничное ожидание ограничено `askTimeoutMs` и кнопкой «Стоп»
 *    (`abortSignal`);
 *  - записи нет (нет `callId`/уже решено) → `null`: решает стратегия тула;
 *  - ошибка чтения/перевзвода → `null` (fail-safe: вызов закроется стратегией,
 *    ход не упадёт);
 *  - исполнение бросило — `null`: состояние побочных эффектов неизвестно,
 *    поэтому нужен tombstone-текст стратегии («проверь состояние»), а не
 *    «не исполнено».
 *
 * ## Идемпотентность и порядок
 *
 * Порядок исхода «одобрено»: **исполнение → грант «в сессии» → снятие записи**
 * (ADR-155, аддендум B2). Запись снимается последней, а не до исполнения:
 * `once: false` — durable-намерение человека, и снятие вперёд теряло бы его при
 * сбое записи правила. Цена порядка — узкое окно: сбой процесса между
 * исполнением и снятием оставит запись с `decision: 'allow'`, и повторный repair
 * исполнил бы вызов снова. Поэтому все **неуспешные** ветки (отказ, «исполнить
 * нечем», брошенное исполнение) снимают запись сразу же: доигрывать по ним
 * нечего, а брошенное исполнение нельзя повторять — состояние побочных эффектов
 * неизвестно. Штатный повтор вообще не доходит до резолвера — вызов к тому
 * моменту закрыт в истории (`writeClosePlans`), а грант правила идемпотентен
 * (те же ключи правил).
 */
export function createApprovalResolver(deps: ApprovalResolverDeps): ToolCallResolverFn {
  /**
   * Карта `callId → запись` на **проход**: резолвер создаётся на один проход
   * восстановления (`_repairOpenCalls`), поэтому одно чтение хранилища
   * обслуживает все открытые вызовы. Ошибку не кешируем — следующий вызов
   * попробует ещё раз (fail-safe у каждого вызова свой).
   */
  let cache: Promise<Map<string, PendingApprovalRecord>> | undefined;

  const load = async (approvals: ApprovalResolverSource, sessionId: string) => {
    if (!cache) {
      cache = approvals.listByCallId(sessionId).catch((err: unknown) => {
        cache = undefined;
        throw err;
      });
    }
    return cache;
  };

  return async (call, ctx) => {
    const approvals = deps.approvals;
    if (!approvals) return null;

    let record: PendingApprovalRecord | undefined;
    try {
      record = (await load(approvals, ctx.sessionId)).get(call.id);
    } catch {
      // Чтение не удалось — fail-safe: вызов закроет стратегия тула.
      return null;
    }
    if (!record) return null;

    // `tool_call_id` не глобально уникален в дереве сессий, а карта ожиданий для
    // ребёнка собирается из **двух** скоупов (`approvalsForChild`: своя сессия +
    // сессия-публикатор). Без проверки владельца истории чужое ожидание с тем же
    // id закрыло бы не свой вызов — человек ответил бы на вопрос, которого этот
    // вызов не задавал. Запись принимается, только если её `callSessionId`
    // совпадает с восстанавливаемой сессией (или не задан — legacy до миграции 056).
    if (!isApprovalForCallSession(record, ctx.sessionId)) return null;

    // Доигрывать нечем по природе тула: спрашивать подтверждение, которое
    // нельзя исполнить, — обман человека, поэтому запись снимаем и говорим
    // правду («повтори вызов»).
    if (RESUME_UNSUPPORTED_TOOLS.has(call.name)) {
      try {
        await approvals.removePending?.(record.approvalId);
      } catch {
        // Идемпотентно: запись могла быть снята параллельным путём.
      }
      return grantedNotExecuted(call, record, 'not_resumable');
    }

    let decision: ApprovalDecision | null;
    try {
      decision = await approvals.rearmPending(
        record,
        ctx.abortSignal ? { signal: ctx.abortSignal } : undefined,
      );
    } catch {
      return null;
    }
    // Запись сняли между чтением и перевзводом (ответ пришёл раньше) — решает
    // стратегия тула: доигрывать не по чему, решения в durable-состоянии нет.
    if (!decision) return null;

    // Ожидание решено — durable-запись больше не нужна при любом исходе.
    // Снимается **в конце** (см. порядок ниже), но исходы без исполнения
    // (отказ, исполнить нечем) снимают её сразу: доигрывать по ним нечего.
    const removeRecord = async (): Promise<void> => {
      try {
        await approvals.removePending?.(record.approvalId);
      } catch {
        // Идемпотентно: запись уже могла быть снята реестром (`finish`).
      }
    };

    if (!decision.approved) {
      await removeRecord();
      return approvalDenyResult(
        record,
        denyReason(decision),
        decision.timeout ? 'approval_expired' : 'denied',
      );
    }

    const executor = deps.executeApprovedCall;
    if (!executor) {
      await removeRecord();
      return grantedNotExecuted(call, record, 'executor_unavailable');
    }
    let executed: ToolCallResult | null = null;
    try {
      executed = await executor(call);
    } catch (err) {
      // Исполнение бросило — неизвестно, успело ли что-то произойти: решение
      // за стратегией тула (`tombstone` для побочных эффектов). Запись снимаем:
      // иначе повторный repair исполнил бы инструмент **второй раз** по уже
      // зафиксированному `decision: 'allow'`.
      await removeRecord();
      warning(
        'TURN_REPAIR',
        `исполнение подтверждённого вызова ${call.id} (${call.name || 'unknown'}) завершилось ошибкой: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
    if (!executed) {
      await removeRecord();
      return grantedNotExecuted(call, record, 'tool_unavailable');
    }

    // Перепроверка прав перед исполнением отказала (`deny`, появившийся, пока
    // висел ask): гейт инструмент **не исполнил**, и маркер исхода принадлежит
    // ему (`denied_after_ask`, `is_error`, блок `permission`). Перезапись
    // `repair`/`approval` здесь была бы ложью — «подтверждение выдано и
    // исполнено» вместо «правила изменились, не исполнялось».
    const refusedByPermission =
      (executed.metadata?.permission as { action?: string } | undefined)?.action === 'deny';

    // «Разрешить в сессии» (ADR-155, аддендум B2): человек ответил `once: false`
    // — правило инструмента пишется в сессию, чтобы следующий такой же вызов не
    // спрашивал заново. Шов тот же, что у живого пути (`grantSessionToolAllow`),
    // trigger — из снимка ожидания (для `execute_shell` без него грант не
    // выдаётся: fail-closed). Отказ перепроверки прав грант не порождает:
    // правила изменились в другую сторону, и писать `allow` поверх `deny` нельзя.
    if (record.once === false && !refusedByPermission) {
      try {
        await deps.grantSessionAllow?.(record);
      } catch (err) {
        // Грант — следствие исполнения, а не его условие: сбой записи правила
        // не отменяет уже выполненный вызов (вопрос зададут в следующий раз).
        warning(
          'TURN_REPAIR',
          `сессионный грант по подтверждению ${record.approvalId} не записан: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Снятие записи — **последним** (порядок «исполнение → грант → снятие»):
    // пока запись жива, намерение человека (`once: false`) и связка с вызовом
    // durable. Снятие до гранта теряло бы намерение при сбое записи правила.
    await removeRecord();

    return {
      content: executed.content,
      metadata: {
        ...(executed.metadata ?? {}),
        approval_id: record.approvalId,
        // Доигрывание, а не replay: подтверждение выдал человек, а исполнение
        // здесь первое (пока висел ask, инструмент не исполнялся).
        ...(refusedByPermission ? {} : { approval: 'granted', repair: 'resumed' }),
      },
    };
  };
}

/** Подтверждение выдано, но исполнить нечем — честный текст, а не tombstone. */
function grantedNotExecuted(
  call: RepairToolCall,
  record: PendingApprovalRecord,
  reason: string,
): ToolCallResult {
  // `not_resumable` — тул после рестарта не доигрывается по природе (вложение
  // хода потеряно): текст говорит «повтори», а не «подтверждение выдано».
  const key: SystemMessageKey = reason === 'not_resumable'
    ? 'permission.repair_not_resumable'
    : 'permission.repair_granted_not_executed';
  const content = sm(key, { tool: call.name });
  return {
    content,
    metadata: {
      approval_id: record.approvalId,
      // `not_resumable` — подтверждение даже не запрашивалось (исполнить было
      // бы нечем), у остальных исходов решение человека уже есть.
      ...(reason === 'not_resumable' ? {} : { approval: 'granted' }),
      // Не исполнено — исход неуспешный и требует действия модели (повторный вызов).
      is_error: true,
      repair: 'not_executed',
      reason,
      i18n: i18nMeta(key, { tool: call.name }),
    },
  };
}

// --- Единая сборка резолверов (основной ход и прогон саб-агента) ---

/**
 * Зависимости единой фабрики резолверов.
 *
 * Все поля — **инъекция цикла**, а не второй экземпляр правил: у основной сессии
 * и у ребёнка свои сервис вопросов, менеджер ожиданий, реестр тулов и грант, но
 * порядок и правила (`question` → `approval`) одни.
 */
export interface TurnRepairResolversDeps {
  /**
   * Сервис вопросов сессии. Не задан — резолвер `question` не работает
   * (открытый вызов закроется по стратегии восстановления тула).
   */
  questionService?: QuestionResolverSource;
  /** Источник durable-ожиданий подтверждения. Не задан — резолвер `approval` молчит. */
  approvals?: ApprovalResolverSource;
  /** Исполнение подтверждённого вызова (права перепроверяет исполнитель). */
  executeApprovedCall?: ApprovalResolverDeps['executeApprovedCall'];
  /** «Разрешить в сессии» после восстановления (ADR-029, `once:false`). */
  grantSessionAllow?: ApprovalResolverDeps['grantSessionAllow'];
}

/**
 * Создать **единственную** цепочку доменных резолверов открытого вызова:
 * `question` → `approval`.
 *
 * ## Почему фабрика, а не сборка по месту
 *
 * Резолверы зовут два цикла — основной ход (`orchestrator._repairOpenCalls`) и
 * прогон саб-агента (`tools/task/run-cycle.ts`, в том числе ребёнок, поднятый
 * boot-восстановлением). Сборка по месту уже дала расхождение: у ребёнка
 * резолверы не подключались вовсе, и подтверждение/вопрос, висевшие в дочерней
 * сессии, закрывались tombstone'ом вместо доигрывания (класс дефекта, закрытый
 * для родителя — ADR-155). Гейт «второй сборки нет» —
 * `engine/orchestrator/turn-repair-resolvers-census.test.ts`.
 *
 * ## Порядок и что он значит
 *
 *  - `question` гейтится **записью вопроса** по `tool_call_id` (durable), при
 *    `pending` ожидание перевзводится — ход встаёт и ждёт ответа;
 *  - `approval` гейтится **записью ожидания подтверждения** по тому же
 *    `tool_call_id`: `approved` → исполнение ровно один раз, `denied` → отказ.
 *
 * Оба возвращают `null`, если записи нет — тогда решает стратегия
 * восстановления тула (`replay`/`tombstone`); ветки не пересекаются, поэтому
 * порядок влияет только на «кто первым прочитает свою таблицу».
 * `RESUME_UNSUPPORTED_TOOLS` (`send_attachment`) действует одинаково в обоих
 * циклах — он внутри резолвера `approval`.
 */
export function createTurnRepairResolvers(
  deps: TurnRepairResolversDeps,
): ToolCallResolverFn {
  // Поиск записи вопроса по `tool_call_id` — один и тот же у обоих циклов
  // (включая предел выборки): раньше он был в оркестраторе, и у ребёнка
  // пришлось бы написать его второй раз.
  const findQuestionByCallId = async (
    sessionId: string,
    toolCallId: string,
  ): Promise<QuestionRecord | null> => {
    const service = deps.questionService;
    if (!service) return null;
    const records = await service.list({ sessionId, limit: QUESTION_LOOKUP_LIMIT });
    return records.find((record) => record.toolCallId === toolCallId) ?? null;
  };

  const questionResolver = createQuestionResolver({
    ...(deps.questionService ? { questionService: deps.questionService } : {}),
    findQuestionByCallId,
  });
  const approvalResolver = createApprovalResolver({
    ...(deps.approvals ? { approvals: deps.approvals } : {}),
    ...(deps.executeApprovedCall ? { executeApprovedCall: deps.executeApprovedCall } : {}),
    ...(deps.grantSessionAllow ? { grantSessionAllow: deps.grantSessionAllow } : {}),
  });

  return async (call, ctx) => {
    const byQuestion = await questionResolver(call, ctx);
    if (byQuestion) return byQuestion;
    return approvalResolver(call, ctx);
  };
}
