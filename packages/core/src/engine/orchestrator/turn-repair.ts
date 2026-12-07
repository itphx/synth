/**
 * ADR-155 п. 3/4: шов «доигрывание/закрытие открытых tool-вызовов».
 *
 * История сессии — **протокол** (инвариант 38): каждому `tool_call_id` из
 * `assistant(tool_calls)` обязан соответствовать ровно один `tool`-результат, и
 * между вызовом и его результатами нет посторонних сообщений. Обрыв хода
 * (ошибка провайдера, отмена, рестарт инстанса) оставляет хвост
 * `assistant(tool_calls)` **без** результатов, и это ломает две вещи:
 *
 *  1. любой следующий ход получает `400 invalid_request_error` от провайдера
 *     (история пересобирается целиком — разрыв живёт в середине);
 *  2. любая служебная запись (`execution_stopped`) встаёт ровно в этот разрыв
 *     и не даёт его закрыть.
 *
 * Поэтому здесь два действия, оба **идемпотентные** и оба не бросают наружу
 * ошибки хранилища (только `warning` в лог — восстановление хода не должно
 * падать из-за диагностики):
 *
 *  - {@link findOpenToolCalls} — что именно осталось незакрытым в хвосте;
 *  - {@link closeOpenToolCalls} — закрыть их: либо результатом резолвера
 *    (доигрывание), либо tombstone-текстом по стратегии восстановления тула
 *    (`ToolDefinition.recovery`, ADR-155 аддендум: `tombstone` → «проверь
 *    состояние», `replay`/неизвестный → `tool.result_lost`);
 *  - {@link resumeOpenTaskCalls} — специализация для `task`: найти ребёнка по
 *    durable-связке `Session.parentCallId` и записать его итог результатом
 *    **своего** вызова (ADR-155 п. 4/5).
 *
 * **Атомарность (бывшая гонка read-then-write).** Проверка «вызов ещё открыт» и
 * запись результата обязаны быть **одной** операцией: два терминальных пути
 * одной сессии («Стоп» + ошибка провайдера; boot `lost-records` + отказ по
 * бюджету; ручное «Продолжить» + фоновый `replayOpenTaskCalls`) иначе оба видят
 * вызов открытым и пишут **два** `tool`-результата с одним `tool_call_id`.
 * Поэтому запись идёт одной мутацией истории
 * (`SessionManager.mutateHistory` — свежий снимок под локом сессии): внутри
 * мутатора нужные `tool_call_id` определяются **заново** и tombstone'ы
 * дописываются только тем, у кого результата всё ещё нет. Повторный и
 * параллельный вызов второго результата не создаёт, а вызовы, закрытые
 * параллельным путём, считаются пропущенными (`skipped`).
 *
 * Долгие операции (резолвер, доигрывание ребёнка) выполняются **до** мутации:
 * лок сессии на время `resumeChild` держать нельзя — под ним же идёт ход
 * ребёнка/родителя.
 *
 * Стоп-записей шов не пишет: он сам вызывается из `appendStopRecord`, иначе
 * получилась бы рекурсия. Общая часть с писателем стоп-записи — чистая
 * {@link applyTombstones} (одна реализация tombstone на два писателя).
 */
import {
  MESSAGE_REPAIRED_METADATA_KEY,
  MessageRole,
  ORPHAN_TOOL_CALLS_REPAIRED,
  generateId,
  makeTextPart,
  nowISO,
  type Message,
} from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';
import { publishSessionSummary } from '../../sessions/session-events.js';
import { serializeMessage } from '../../server/serialize.js';
import { warning } from '../../logger.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { isApprovalForCallSession, isApprovalTimedOut } from '../permission/approval.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import { findChildSessionByCallId } from '../tools/task/child-session.js';
// ADR-155 (аддендум): стратегия восстановления объявлена у каждого встроенного
// тула (`ToolDefinition.recovery`), каталог наполняет `tools/index.ts`.
// Импорт — из **листового** модуля `tools/recovery.ts`, а не из агрегатора
// `tools/index.ts`: этот файл достижим из `task/tool.ts` → `run-cycle.ts` →
// `stop-record.ts`, и импорт агрегатора замкнул бы цикл, оставляя `undefined`
// в `ALL_BUILTIN_TOOLS` при входе в граф со стороны `task/tool`.
import { builtinToolRecovery } from '../tools/recovery.js';

const LOG_GROUP = 'TURN_REPAIR';

/** Открытый вызов в хвосте истории: id и имя инструмента. */
export interface OpenToolCall {
  id: string;
  name: string;
}

/** Результат, которым можно закрыть вызов (контент + доп. метаданные). */
export interface ToolCallResult {
  content: string;
  metadata?: Record<string, unknown>;
}

/** Резолвер вызова: результат — пишем его, `null` — закрываем tombstone'ом. */
export type ToolCallResolver = (call: OpenToolCall) => Promise<ToolCallResult | null>;

/**
 * Итог закрытия открытых вызовов: сколько всего закрыто и как именно.
 *
 * `closed = resolved + tombstoned` — каждая запись попадает ровно в одну
 * категорию (повторный вызов на уже закрытой истории даёт `closed: 0`).
 * `skipped` присутствует только когда непусто: это вызовы, закрытые
 * параллельным путём, пока готовились результаты (`closed` их не считает —
 * второй результат на тот же `tool_call_id` не пишется).
 */
export interface CloseOpenToolCallsResult {
  closed: number;
  resolved: number;
  tombstoned: number;
  skipped?: number;
}

/**
 * Итог доигрывания `task`-вызовов (ADR-155 п. 4).
 *
 * `skipped` — как у {@link CloseOpenToolCallsResult}: вызов закрыт параллельным
 * путём до нашей мутации, результат ребёнка писать некуда.
 */
export interface ResumeOpenTaskCallsResult {
  /** Итог ребёнка записан результатом вызова. */
  resumed: number;
  /** Ребёнок найден, но доиграть не удалось — записан error-конверт. */
  failed: number;
  /** Прочие инструменты — tombstone по стратегии восстановления тула. */
  tombstoned: number;
  /**
   * Подтверждение истекло, пока инстанс был выключен — вызов закрыт отказом
   * (`permission.repair_expired`), инструмент не исполнялся (ADR-155, аддендум B2).
   */
  expired?: number;
  /** Вызовы, уже закрытые параллельным путём (результат не дописан). */
  skipped?: number;
}

/**
 * Вызовы `assistant`-сообщения в порядке `toolCalls` (детерминизм записи).
 *
 * Вызов без `id` пропускается: сопоставить результат не с чем, и пара для него
 * не строится ни здесь, ни в `repairToolPairing` (там действует то же правило).
 */
function toolCallsOf(message: Message): OpenToolCall[] {
  const calls: OpenToolCall[] = [];
  const seen = new Set<string>();
  for (const raw of message.toolCalls ?? []) {
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const fn = raw.function as { name?: unknown } | undefined;
    calls.push({ id, name: typeof fn?.name === 'string' ? fn.name : '' });
  }
  return calls;
}

/**
 * Найти открытые вызовы в хвосте истории (чистая функция, без хранилища).
 *
 * Открытый вызов — `tool_call_id` из **последнего** `assistant`-сообщения с
 * непустым `toolCalls`, для которого после него нет `tool`-сообщения с этим
 * `toolCallId`. Смотрим именно хвостовой блок: всё, что было раньше, либо
 * закрыто своими результатами, либо стало историей — её разрыв лечит
 * `repairToolPairing` на отправке (страховка, ADR-155 п. 8).
 *
 * Отключённый (`disabled`) или скрытый (`hidden`) шаг тоже считается: история
 * остаётся протоколом независимо от видимости, а пара целиком подавляется
 * контекстом (`suppressDisabledTurns`) — запись результата ничего не ломает.
 */
export function findOpenToolCallsInHistory(messages: readonly Message[]): OpenToolCall[] {
  let tailIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === MessageRole.ASSISTANT && (message.toolCalls?.length ?? 0) > 0) {
      tailIndex = i;
      break;
    }
  }
  if (tailIndex < 0) return [];

  const calls = toolCallsOf(messages[tailIndex]!);
  if (calls.length === 0) return [];

  const closed = new Set<string>();
  for (let i = tailIndex + 1; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === MessageRole.TOOL && message.toolCallId) closed.add(message.toolCallId);
  }
  return calls.filter((call) => !closed.has(call.id));
}

/**
 * Найти открытые вызовы в хвосте истории **сессии**.
 *
 * История читается целиком: путь редкий (терминальная стоп-запись, ручное
 * «Продолжить», boot-восстановление), а позицию хвостового блока без чтения не
 * определить. Ошибка хранилища и отсутствие сессии — `[]` + `warning`: решение
 * «нечего закрывать» безопаснее, чем падение вызывающего.
 *
 * Функция остаётся **дешёвой предварительной** проверкой (и входом boot-логики):
 * решение о записи принимается повторно, внутри мутации (см. заголовок модуля).
 */
export async function findOpenToolCalls(
  sessionManager: SessionManager,
  sessionId: string,
): Promise<OpenToolCall[]> {
  try {
    const session = await sessionManager.getSession(sessionId);
    if (!session) {
      warning(LOG_GROUP, `сессия ${sessionId} не найдена — открытые вызовы не проверялись`);
      return [];
    }
    return findOpenToolCallsInHistory(session.messages);
  } catch (err) {
    warning(LOG_GROUP, `не удалось прочитать историю ${sessionId}: ${errorText(err)}`);
    return [];
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `tool`-сообщение результата вызова (чистая сборка: без хранилища и шины).
 *
 * `role: TOOL`, `toolCallId` вызова, `metadata.type = 'tool_result'` (+
 * `tool_chain`, как у обычных результатов — служебная запись, а не активность
 * хода). `seq`/`ord` выдаст порт при записи (`seq` позиционный, `1..n`).
 */
function buildToolResultMessage(
  call: OpenToolCall,
  content: string,
  extraMetadata: Record<string, unknown>,
): Message {
  return {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    toolCallId: call.id,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    metadata: {
      // Маркер служебного tool-результата (шов восстановления хода).
      type: 'tool_result',
      // Как у обычного результата: служебная запись не считается активностью.
      tool_chain: true,
      ...(call.name ? { tool_name: call.name } : {}),
      ...extraMetadata,
    },
  };
}

/**
 * Тулы с доменным резолвером (ADR-155 п. 4/5): открытый вызов закрывает
 * резолвер (`task` — ребёнок по `Session.parentCallId`, `question` — запись
 * вопроса), а tombstone здесь — только страховка на случай недоступного
 * резолвера. Поэтому текст прежний (`tool.result_lost`): «проверь побочные
 * эффекты» к ним не относится — их состояние durable и доигрывается.
 *
 * Список фиксирован: расширять его — значит добавлять резолвер, а не править
 * текст. Гейт — `engine/tools/recovery-census.test.ts`.
 */
const RESOLVER_TOOLS: ReadonlySet<string> = new Set(['task', 'question']);

/**
 * Тулы, чей открытый вызов закрывает **резолвер в начале хода**, а не boot.
 *
 * `question`: запись вопроса durable (порт `QuestionRepository`), а ожидание
 * ответа живёт в памяти процесса и рестарт не переживает. Boot-доигрывание
 * (`resumeOpenTaskCalls`) такой вызов **не** закрывает: tombstone победил бы
 * резолвер (`createQuestionResolver` в `turn-repair-resolvers.ts`), и агент
 * продолжил бы работу без ответа человека. Вместо этого вызов остаётся
 * открытым — его закроет резолвер в начале хода (ожидание перевзводится, ход
 * ждёт ответа), а если ход так и не стартует — ближайший следующий ход.
 *
 * Tombstone остаётся страховкой: резолвер вернул `null` (записи нет, сервис
 * недоступен) — вызов закрывается по стратегии тула.
 *
 * Список — **только по имени тула**. Подтверждения прав (ADR-155, аддендум B2)
 * в него не входят: их гейт — **наличие durable-записи ожидания** у конкретного
 * вызова (`findPendingApproval`), потому что подтверждение может запросить любой
 * инструмент (`execute_shell`, `write_file`, `task`, MCP), и список имён был бы
 * неполным по определению.
 */
const TURN_RESOLVER_TOOLS: ReadonlySet<string> = new Set(['question']);

/** Tombstone-контент потерянного вызова (тот же текст, что на отправке). */
function tombstoneContent(): string {
  return sm('tool.result_lost');
}

/**
 * Контент и метаданные tombstone-результата по стратегии восстановления тула.
 *
 * - `tombstone` (побочные эффекты) — новый текст `tool.result_unknown_side_effects`:
 *   неизвестно, успел ли вызов выполниться, повтор опасен → сначала проверка
 *   состояния. Метаданные несут `recovery: 'tombstone'` (видно, почему текст такой);
 * - `replay` — переисполнение безопасно, но в этом слайсе его ещё нет: результат
 *   потерян, пишется прежний `tool.result_lost` + `recovery: 'replay'` (следующему
 *   шагу есть за что зацепиться);
 * - тул вне реестра встроенных (MCP/плагин/неизвестный) и тулы с резолвером —
 *   прежний `tool.result_lost` без `recovery` (fail-safe, поведение не меняется).
 */
export function tombstoneFor(call: OpenToolCall): { content: string; metadata: Record<string, unknown> } {
  const recovery = RESOLVER_TOOLS.has(call.name) ? undefined : builtinToolRecovery(call.name);
  if (recovery === 'tombstone') {
    return {
      content: sm('tool.result_unknown_side_effects'),
      metadata: { repair: 'lost', recovery: 'tombstone' },
    };
  }
  return {
    content: tombstoneContent(),
    metadata: { repair: 'lost', ...(recovery ? { recovery } : {}) },
  };
}

/**
 * Дописать tombstone-результаты вызовам, у которых результата нет.
 *
 * **Чистая функция** над массивом истории: дописывает сообщения в `messages` и
 * возвращает добавленные. Общий шов двух писателей — {@link closeOpenToolCalls}
 * (путь восстановления) и `appendStopRecord` (терминальная стоп-запись): одна
 * реализация tombstone вместо двух расходящихся копий.
 */
export function applyTombstones(
  messages: Message[],
  calls: readonly OpenToolCall[],
): Message[] {
  const added: Message[] = [];
  for (const call of calls) {
    const { content, metadata } = tombstoneFor(call);
    const message = buildToolResultMessage(call, content, metadata);
    messages.push(message);
    added.push(message);
  }
  return added;
}

/**
 * Как закрыть один вызов: контент, метаданные и категория итога.
 *
 * `kind` — то, что попадёт в статистику результата (`resolved`/`resumed`,
 * `tombstoned`, `failed`), и он считается **по факту записи**, а не по факту
 * подготовки: вызов, закрытый параллельным путём, в счётчики не попадает.
 */
export interface ClosePlan {
  call: OpenToolCall;
  content: string;
  metadata: Record<string, unknown>;
  /**
   * Категория итога: доменный резолвер, переисполнение (`replayed`), tombstone,
   * отказ по истёкшему подтверждению (`expired`).
   *
   * `replayed` добавляет доигрывание открытых вызовов в начале хода
   * (`turn-repair-replay.ts`): запись та же, отличается только счётчик и
   * метаданные результата.
   */
  kind: 'resolved' | 'replayed' | 'tombstoned' | 'failed' | 'expired';
}

/** Итог записи пачки закрытий: что реально дописано и сколько пропущено. */
export interface ClosePlanOutcome {
  applied: ClosePlan[];
  skipped: number;
}

/** Зависимости записи: история — через менеджер, события — в шину сессии. */
interface RepairDeps {
  sessionManager: SessionManager;
  eventBus?: EventBus;
}

/**
 * Опубликовать изменения истории: `message.added` по каждой добавленной записи
 * (инвариант 27), `message.updated` по каждому изменённому шагу (снят
 * устаревший `disabled` — бейдж «Шаг не отправлен модели» должен исчезнуть у
 * других клиентов) и **одну** сводку сессии без истории (`publishSessionSummary`,
 * ADR-148/155 — `session.updated` руками не собираем). `index` = `seq - 1`:
 * `seq` выдаёт порт позиционно, `1..n`.
 *
 * Сводка публикуется и тогда, когда добавленных сообщений нет, но шаг изменён:
 * видимое состояние сессии изменилось, а сводка — то, что клиенты перечитывают
 * после события.
 *
 * Сбой публикации не отменяет запись (она уже состоялась) — только `warning`.
 */
async function publishRepairChanges(
  deps: RepairDeps,
  sessionId: string,
  added: readonly Message[],
  updated: readonly Message[],
): Promise<void> {
  if (!deps.eventBus) return;
  if (added.length === 0 && updated.length === 0) return;
  try {
    for (const message of added) {
      const index = Math.max(0, message.seq - 1);
      deps.eventBus.publish(sessionId, 'message.added', {
        message: serializeMessage(message, index),
        index,
      });
    }
    for (const message of updated) {
      const index = Math.max(0, message.seq - 1);
      deps.eventBus.publish(sessionId, 'message.updated', {
        message_id: message.id,
        message: serializeMessage(message, index),
        index,
        // Плоское `disabled` — то, что читает UI (`isExcludedFromContext`,
        // `messageVisibility.ts`): без него шаг остался бы зачёркнутым
        // («не уходит модели»), хотя сервер его уже не гасит. Полный DTO
        // (`message`) несёт остальное (метаданные, роль, текст).
        disabled: message.disabled === true,
      });
    }
    await publishSessionSummary(deps.eventBus, deps.sessionManager, sessionId);
  } catch (err) {
    warning(LOG_GROUP, `не удалось опубликовать изменения сессии ${sessionId}: ${errorText(err)}`);
  }
}

/**
 * Снять маркер `metadata.repaired` (boot-метка «осиротевшие вызовы»), не трогая
 * прочие поля метаданных. Если после удаления объект метаданных опустел —
 * удалить его целиком (не оставлять пустой объект без нужды).
 */
function clearOrphanRepairMarker(message: Message): void {
  const metadata = message.metadata;
  if (!metadata) return;
  delete metadata[MESSAGE_REPAIRED_METADATA_KEY];
  if (Object.keys(metadata).length === 0) delete message.metadata;
}

/**
 * Снять устаревший `disabled` с assistant-шагов, чьи «осиротевшие» вызовы
 * доиграны этой мутацией.
 *
 * Маркер `disabled:true` + `metadata.repaired='orphan_tool_calls'` ставит boot
 * (`recoverStreamingMessages`), когда результата вызова ещё нет: подавить шаг
 * нужно, чтобы модель не получила `assistant(tool_calls)` без пары. Но после
 * того как `writeClosePlans` дописал результат (резолвер `question`,
 * доигрывание `task`), маркер устаревает: `suppressDisabledTurns` гасит вместе
 * с шагом и сам `tool`-результат (его `toolCallId` совпадает с вызовом), и
 * модель не видит ответа человека — инцидент с `question` после рестарта.
 *
 * Снимаем `disabled` только когда **все** вызовы шага закрыты и маркер именно
 * `orphan_tool_calls` (ручное отключение шага и прочие причины остаются).
 * Пары ищем только среди **последующих** tool-сообщений (OpenAI-совместимый
 * порядок) — та же семантика, что у `laterToolMessageIds` в `manager.ts`.
 *
 * Возвращает изменённые шаги (порядок — как в истории): по ним вызывающий
 * публикует `message.updated` (инвариант 27 — бейдж «Шаг не отправлен модели»
 * читает `metadata.repaired` и должен исчезнуть у других клиентов).
 */
function clearStaleOrphanDisabled(
  messages: Message[],
  written: ReadonlySet<string>,
): Message[] {
  const cleared: Message[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role !== MessageRole.ASSISTANT) continue;
    if (message.disabled !== true) continue;
    if (message.metadata?.[MESSAGE_REPAIRED_METADATA_KEY] !== ORPHAN_TOOL_CALLS_REPAIRED) continue;

    const calls = toolCallsOf(message);
    if (calls.length === 0) continue;
    // Трогаем шаг только если в этой мутации закрыли хотя бы один его вызов:
    // снятие без записи результата не делаем (иначе повторный проход мог бы
    // «оживить» шаг, вызовы которого закрыл другой, неведомый путь).
    if (!calls.some((call) => written.has(call.id))) continue;

    const laterIds = new Set<string>();
    for (let j = i + 1; j < messages.length; j += 1) {
      const candidate = messages[j]!;
      if (candidate.role === MessageRole.TOOL && candidate.toolCallId) {
        laterIds.add(candidate.toolCallId);
      }
    }
    if (!calls.every((call) => laterIds.has(call.id))) continue;

    message.disabled = false;
    clearOrphanRepairMarker(message);
    cleared.push(message);
  }
  return cleared;
}

/**
 * Записать пачку закрытий **одной** атомарной мутацией истории.
 *
 * Внутри мутатора (свежий снимок под локом сессии) заново определяется, у каких
 * `tool_call_id` результата всё ещё нет: пока готовились результаты (резолвер,
 * доигрывание ребёнка), параллельный терминальный путь мог закрыть вызов своим
 * — второй `tool`-результат на тот же `tool_call_id` сломал бы протокол
 * (инвариант 38). Такие вызовы пропускаются (`skipped`), а не переписываются.
 *
 * `touchUpdatedAt:false` — служебный проход не «оживляет» сессию в списках;
 * `shouldWrite` — запись только если что-то реально дописано или снят
 * устаревший `disabled` (иначе ни история, ни `updatedAt` не меняются).
 *
 * Экспортирован как **единственная** реализация атомарной записи закрытий: её
 * переиспользует доигрывание в начале хода (`turn-repair-replay.ts`), а не
 * копирует проверку «вызов ещё открыт» вместе с публикацией событий.
 */
export async function writeClosePlans(
  deps: RepairDeps,
  sessionId: string,
  plans: readonly ClosePlan[],
): Promise<ClosePlanOutcome> {
  if (plans.length === 0) return { applied: [], skipped: 0 };

  let added: Message[] = [];
  let updated: Message[] = [];
  let applied: ClosePlan[] = [];
  try {
    const result = await deps.sessionManager.mutateHistory(
      sessionId,
      (session) => {
        const open = new Set(findOpenToolCallsInHistory(session.messages).map((call) => call.id));
        const written = new Set<string>();
        const addedMessages: Message[] = [];
        const appliedPlans: ClosePlan[] = [];
        for (const plan of plans) {
          // Уже закрыт параллельным путём или дублируется в этой же пачке.
          if (!open.has(plan.call.id) || written.has(plan.call.id)) continue;
          const message = buildToolResultMessage(plan.call, plan.content, plan.metadata);
          session.messages.push(message);
          addedMessages.push(message);
          appliedPlans.push(plan);
          written.add(plan.call.id);
        }

        // Маркер «осиротел» ставится на boot, когда результата ещё нет; после
        // доигрывания он устаревает. Снимаем `disabled` в **той же** мутации —
        // вторая перезапись истории нарушила бы точечную семантику (ADR-144).
        const clearedMessages = written.size > 0
          ? clearStaleOrphanDisabled(session.messages, written)
          : [];

        return { added: addedMessages, applied: appliedPlans, updated: clearedMessages };
      },
      {
        touchUpdatedAt: false,
        // Запись — если дописано сообщение ИЛИ снят `disabled`. При текущем
        // гейте (снятие возможно только когда `written` непуст, а каждый
        // `written` добавляет сообщение) второй член избыточен, но оставлен
        // явно: решение о записи не должно молча потерять правку шагов, если
        // гейт «только если что-то закрыто» в будущем ослабят. Повторный
        // проход на уже закрытой истории не пишет: `added` пуст и снимать
        // нечего (шаг с маркером либо уже разблокирован, либо его вызовы
        // закрыл не этот шов).
        shouldWrite: (value) => value.added.length > 0 || value.updated.length > 0,
      },
    );
    if (!result.ok) {
      warning(
        LOG_GROUP,
        `история ${sessionId} не изменена (${result.reason}) — закрытие вызовов пропущено`,
      );
      // Сбой записи — не «пропуск из-за параллельного пути»: `skipped` про него
      // не врёт, диагностика ушла в `warning`.
      return { applied: [], skipped: 0 };
    }
    added = result.value.added;
    updated = result.value.updated;
    applied = result.value.applied;
  } catch (err) {
    warning(LOG_GROUP, `не удалось закрыть открытые вызовы сессии ${sessionId}: ${errorText(err)}`);
    return { applied: [], skipped: 0 };
  }

  await publishRepairChanges(deps, sessionId, added, updated);
  return { applied, skipped: plans.length - applied.length };
}

/**
 * Закрыть открытые вызовы tombstone-результатами, кроме тех, что закрыл `resolve`.
 *
 * Порядок записей — порядок `toolCalls` исходного `assistant` (протокол этого не
 * требует, но детерминизм нужен тестам и диффам истории).
 *
 * `resolve` вернул результат — пишем его (`resolved`), вернул `null` или бросил
 * — tombstone (`tombstoned`). Без `resolve` все вызовы закрываются tombstone'ом
 * — это режим стоп-записи: ход терминален, доигрывать нечего (ADR-155 п. 3).
 *
 * Пустой предварительный список — сразу `{closed: 0}`, без записи истории.
 */
export async function closeOpenToolCalls(deps: {
  sessionManager: SessionManager;
  eventBus?: EventBus;
  sessionId: string;
  resolve?: ToolCallResolver;
}): Promise<CloseOpenToolCallsResult> {
  const open = await findOpenToolCalls(deps.sessionManager, deps.sessionId);
  if (open.length === 0) return { closed: 0, resolved: 0, tombstoned: 0 };

  const plans: ClosePlan[] = [];
  for (const call of open) {
    let result: ToolCallResult | null = null;
    if (deps.resolve) {
      try {
        result = await deps.resolve(call);
      } catch (err) {
        // Резолвер — доигрывание: его сбой не должен оставить вызов открытым.
        warning(
          LOG_GROUP,
          `резолвер вызова ${call.id} (${call.name || 'unknown'}) завершился ошибкой: ${errorText(err)}`,
        );
        result = null;
      }
    }
    plans.push(
      result
        ? {
            call,
            content: result.content,
            metadata: { ...(result.metadata ?? {}), repair: 'repaired' },
            kind: 'resolved',
          }
        : { call, ...tombstoneFor(call), kind: 'tombstoned' },
    );
  }

  const outcome = await writeClosePlans(deps, deps.sessionId, plans);
  let resolved = 0;
  let tombstoned = 0;
  for (const plan of outcome.applied) {
    if (plan.kind === 'resolved') resolved += 1;
    else tombstoned += 1;
  }

  return {
    closed: resolved + tombstoned,
    resolved,
    tombstoned,
    ...(outcome.skipped > 0 ? { skipped: outcome.skipped } : {}),
  };
}

/** Конверт ошибки `task`-вызова: разрыв закрывается, но ребёнок не доигран. */
function taskErrorEnvelope(reason: string, childSessionId?: string): string {
  return [
    '<task_result>',
    '<status>error</status>',
    '<resumable>true</resumable>',
    ...(childSessionId ? [`<child_session_id>${childSessionId}</child_session_id>`] : []),
    reason,
    '</task_result>',
  ].join('\n');
}

/**
 * Доиграть открытые `task`-вызовы (ADR-155 п. 4/5).
 *
 * **Две фазы.** (а) Вне лока: `findOpenToolCalls` + `findChildSessionByCallId` +
 * `resumeChild()` — доигрывание ребёнка долгое, лок сессии на это время держать
 * нельзя (под ним идёт ход). Результаты собираются в пачку планов. (б) Одна
 * мутация истории: по каждому **всё ещё открытому** вызову дописывается
 * результат; закрытый параллельным путём вызов пропускается (`skipped`) —
 * второго `tool`-результата на тот же `tool_call_id` не появляется.
 *
 * Итог каждого вызова:
 *  - `task` с найденным ребёнком (`findChildSessionByCallId` по
 *    `Session.parentCallId`) → `resumeChild(childId)`; вернул результат —
 *    пишем его `content` (конверт `<task_result>` приходит от вызывающего: он
 *    оборачивает итог `runSubagentResume`) с `metadata.resumed: true`; вернул
 *    `null` или бросил — error-конверт `task.resume_failed` и
 *    `metadata.resume_failed: true` (сбой резолвера не теряется: пишется
 *    error-конверт, а не tombstone);
 *  - `task` без ребёнка → error-конверт `task.repair_child_unknown`;
 *  - `question` (и будущие тулы с резолвером в начале хода) — вызов **не
 *    трогаем**: его закроет `repairOpenCallsBeforeTurn` резолвером
 *    (`TURN_RESOLVER_TOOLS`);
 *  - вызов с **durable-ожиданием подтверждения** (`findPendingApproval`) — тоже
 *    **не трогаем**: гейт прав стоит до исполнения, значит человек ещё
 *    подтверждение не выдал/не отказал, а tombstone убил бы и вопрос, и
 *    возможное исполнение (ADR-155, аддендум B2). Истёкшее ожидание — отказ,
 *    а не tombstone: инструмент точно не исполнялся;
 *  - любой другой инструмент → tombstone по стратегии восстановления тула
 *    (`tombstoneFor`): для тулов с побочными эффектами — «проверь состояние»,
 *    для read-only и неизвестных — `tool.result_lost`.
 *
 * Порядок записей — порядок `toolCalls` исходного `assistant`.
 */
export async function resumeOpenTaskCalls(deps: {
  sessionManager: SessionManager;
  eventBus?: EventBus;
  sessionId: string;
  /** Возобновление ребёнка (внедряется вызывающим). `null` — недоступно. */
  resumeChild: (childSessionId: string) => Promise<ToolCallResult | null>;
  /**
   * Ожидания подтверждений сессии, индексированные по `tool_call_id`
   * (ADR-155, аддендум B2) — **одно чтение хранилища на проход**.
   *
   * Гейт по **наличию durable-записи**, а не по имени тула (`TURN_RESOLVER_TOOLS`):
   * подтверждения запрашивает почти любой инструмент (`execute_shell`, `write_file`,
   * `task`, MCP), и список имён был бы неполным по определению. Записи нет
   * (legacy без `callId`/ожидание уже снято) — вызов закрывается по стратегии тула.
   *
   * Boot ожидание **не перевзводит** (в отличие от `question`): перевзвод — это
   * ожидание ответа человека, а старт инстанса ждать не должен (UI может быть
   * ещё не подключён, и `permission.asked` ушёл бы в 0 подписок — реестр снял бы
   * такое ожидание как `noSubscribers` и уничтожил бы durable-запись). Поэтому
   * перевзвод живёт в резолвере начала хода: там уже есть живой `abortSignal`
   * («Стоп» снимает ожидание) и подписки сессии.
   */
  loadPendingApprovals?: () => Promise<ReadonlyMap<string, PendingApprovalRecord>>;
  /** Снять истёкшее ожидание (durable-запись); ошибка не ломает boot. */
  dropPendingApproval?: (approvalId: string) => Promise<void>;
}): Promise<ResumeOpenTaskCallsResult> {
  const open = await findOpenToolCalls(deps.sessionManager, deps.sessionId);
  if (open.length === 0) return { resumed: 0, failed: 0, tombstoned: 0 };

  // Одна карта ожиданий на проход (а не поиск на каждый вызов): boot читает
  // хранилище один раз — раньше это было N полных `list(sessionId)`.
  const approvals = await loadPendingApprovalsSafely(deps);

  // Фаза (а): долгие операции — вне лока сессии.
  const plans: ClosePlan[] = [];
  for (const call of open) {
    // Доменный резолвер в начале хода (`question`) — boot его не закрывает:
    // ожидание перевзводится, и человек успевает ответить (см. `TURN_RESOLVER_TOOLS`).
    if (TURN_RESOLVER_TOOLS.has(call.name)) continue;

    // Подтверждение прав (ADR-155, аддендум B2): человеку ещё не ответили или
    // ответ пришёл, но вызов не доигран — закрывать нельзя, иначе подтверждение
    // теряется вместе с возможным исполнением.
    //
    // Миграция 056: ожидание принимается только своим по истории — `callId` не
    // уникален в дереве, а карта может содержать запись чужой сессии (ask
    // ребёнка живёт в скоупе родителя). Иначе boot не закрыл бы свой вызов,
    // приняв чужое ожидание за его подтверждение.
    const candidate = approvals?.get(call.id);
    const pendingApproval = candidate && isApprovalForCallSession(candidate, deps.sessionId)
      ? candidate
      : null;
    if (pendingApproval) {
      // Решение человека **уже зафиксировано** (`decision`) — его исполняет
      // резолвер начала хода, а не boot (исполнение — не дело старта инстанса).
      // Срок здесь не важен: ответ пришёл раньше дедлайна или после — решение
      // важнее таймера.
      if (pendingApproval.decision) continue;
      if (!isApprovalTimedOut(pendingApproval)) continue;
      await dropPendingApprovalSafely(deps, pendingApproval.approvalId);
      plans.push({
        call,
        content: sm('permission.repair_expired'),
        metadata: {
          approval_id: pendingApproval.approvalId,
          is_error: true,
          repair: 'approval_expired',
          i18n: i18nMeta('permission.repair_expired'),
        },
        kind: 'expired',
      });
      continue;
    }

    if (call.name !== 'task') {
      plans.push({ call, ...tombstoneFor(call), kind: 'tombstoned' });
      continue;
    }

    const child = await findChildSessionByCallId(deps.sessionManager, deps.sessionId, call.id);
    if (!child) {
      plans.push({
        call,
        content: taskErrorEnvelope(sm('task.repair_child_unknown', { id: call.id })),
        metadata: { repair: 'child_unknown' },
        kind: 'failed',
      });
      continue;
    }

    let result: ToolCallResult | null = null;
    let resumeError = '';
    try {
      result = await deps.resumeChild(child.id);
    } catch (err) {
      resumeError = errorText(err);
      result = null;
    }
    if (!result) {
      // `null` и исключение равноценны: доиграть не удалось. Причина — общий
      // ключ resume-провала (`task.resume_failed`), текст ошибки — из исключения.
      const reason = sm('task.resume_failed', {
        type: 'resume',
        error: resumeError !== '' ? resumeError : 'resume unavailable',
      });
      plans.push({
        call,
        content: taskErrorEnvelope(reason, child.id),
        metadata: { child_session_id: child.id, resume_failed: true, repair: 'resume_failed' },
        kind: 'failed',
      });
      continue;
    }

    plans.push({
      call,
      content: result.content,
      metadata: {
        child_session_id: child.id,
        resumed: true,
        repair: 'resumed',
        ...(result.metadata ?? {}),
      },
      kind: 'resolved',
    });
  }

  // Фаза (б): одна мутация истории — с повторной проверкой «вызов ещё открыт».
  const outcome = await writeClosePlans(deps, deps.sessionId, plans);
  let resumed = 0;
  let failed = 0;
  let tombstoned = 0;
  let expired = 0;
  for (const plan of outcome.applied) {
    if (plan.kind === 'resolved') resumed += 1;
    else if (plan.kind === 'failed') failed += 1;
    else if (plan.kind === 'expired') expired += 1;
    else tombstoned += 1;
  }

  return {
    resumed,
    failed,
    tombstoned,
    ...(expired > 0 ? { expired } : {}),
    ...(outcome.skipped > 0 ? { skipped: outcome.skipped } : {}),
  };
}

/**
 * Ожидания подтверждений сессии — сбой чтения не должен ломать boot.
 *
 * Ошибка трактуется как «ожиданий нет»: вызовы закроются стратегией тула, а не
 * останутся открытыми навсегда (без результата история сломана сильнее).
 */
async function loadPendingApprovalsSafely(deps: {
  loadPendingApprovals?: () => Promise<ReadonlyMap<string, PendingApprovalRecord>>;
}): Promise<ReadonlyMap<string, PendingApprovalRecord> | null> {
  if (!deps.loadPendingApprovals) return null;
  try {
    return await deps.loadPendingApprovals();
  } catch (err) {
    warning(
      LOG_GROUP,
      `не удалось прочитать ожидания подтверждений сессии: ${errorText(err)}`,
    );
    return null;
  }
}

/** Снять истёкшее ожидание — best-effort: его удалит и следующий restore-цикл. */
async function dropPendingApprovalSafely(
  deps: { dropPendingApproval?: (approvalId: string) => Promise<void> },
  approvalId: string,
): Promise<void> {
  if (!deps.dropPendingApproval) return;
  try {
    await deps.dropPendingApproval(approvalId);
  } catch (err) {
    warning(
      LOG_GROUP,
      `не удалось снять истёкшее ожидание подтверждения ${approvalId}: ${errorText(err)}`,
    );
  }
}
