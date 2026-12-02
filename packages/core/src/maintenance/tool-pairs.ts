// ADR-155 п. 9: диагностика целостности истории как протокола — непарные
// tool-пары. Проверка `synth doctor` (`id: 'tool-pairs'`, title «Пары
// tool-вызовов в истории»).
//
// Две категории дефекта (лечатся по-разному, поэтому и категории разные):
//
//  - **(а) хвостовой разрыв** — `assistant(tool_calls)` в хвосте истории без
//    `tool`-результата для какого-то `tool_call_id`. Это штатное состояние
//    прерванного хода: `turn-repair` (`closeOpenToolCalls`) закроет вызов при
//    следующем терминальном переходе/восстановлении. → `warn`
//    («вылечится автоматически»).
//  - **(б) разрыв посреди истории** — результат есть, но не сразу за вызовом;
//    осиротевший `tool` без своего вызова; два результата на один вызов;
//    незакрытый блок, после которого уже пошли другие сообщения. Это данные,
//    которые на месте не починить: их выправляет только `repairToolPairing`
//    на отправке (`GatewayProvider`) — сама история остаётся повреждённой
//    (`400` от провайдера она уже не даёт, но и «здоровой» не становится).
//    → `fail` с перечнем до 5 сессий.
//
// Проверка **read-only** и с бюджетом: обход не более N сессий и не более M
// сообщений на сессию (длинная история обрезается по хвосту — там и живут
// разрывы, которые ломают следующий ход). Превышение бюджета — не `fail`:
// `detail` честно сообщает «проверено N из M сессий». Ошибка чтения одной
// сессии не роняет проверку — она попадает в `detail` как `warn`.
//
// ## Чистка «серединных» разрывов (`repairMessagesToolPairs`)
//
// Разрыв посреди истории лечится **без перестановок и без изменения `ord`** —
// решение владельца. Прежний вариант (поднять результаты к своему `assistant`,
// вклинившиеся записи увести за блок) уже реализован на отправке
// (`providers/tool-pairing.ts`) и остаётся страховкой, но данных не лечит:
// история в хранилище остаётся разорванной навсегда. Здесь — ремонт **самих
// данных**, возможный ровно потому, что `role: INFO` полностью исключается из
// LLM-истории (`engine/orchestrator/prompt-info.ts`: `role === INFO` →
// `continue`). Понижение роли выводит запись из протокола, не удаляя её: контент
// остаётся в ленте/поиске/экспорте.
//
// Что делается (порядок массива сохраняется всегда, `ord`/`seq` прежних записей
// не трогаются — их выдаёт порт хранения):
//
//  1. служебная запись (`role !== 'user'` либо `metadata.type` из
//     `SERVICE_USER_MESSAGE_TYPES`) внутри **открытого** батча
//     `assistant(tool_calls)` → `role: INFO`, `metadata.repair: 'interleaved'`;
//  2. осиротевший `tool` (нет вызова в истории) и `tool` без `toolCallId` →
//     `role: INFO`, `metadata.repair: 'orphaned'`;
//  3. второй результат на один `tool_call_id` → `role: INFO`,
//     `metadata.repair: 'duplicate'`;
//  4. вызов без результата в **хвостовом** блоке → tombstone-результат
//     **дописывается в конец** истории (`repair: 'lost'`), а не вставляется на
//     место: вставка сдвинула бы `seq`/позиции, а правило «порядок не меняем»
//     для ремонта данных абсолютно.
//
// **Что остаётся нефиксируемым** (`unfixable`): настоящая реплика человека
// внутри открытого батча (понизить её — значит выкинуть слова человека из
// контекста модели, а переставить — запрещено решением) и разрыв, который не в
// хвосте (после блока уже идёт своя история — дописать tombstone в конец
// бессмысленно, он окажется не в батче). Такие истории продолжает спасать
// `repairToolPairing` на отправке.
import type { Message } from '@itphx/synth-shared';
import {
  MessageRole,
  SERVICE_USER_MESSAGE_TYPES,
  generateId,
  makeTextPart,
  nowISO,
} from '@itphx/synth-shared';
import { t as sm } from '../engine/system-messages.js';
import type { DoctorCheck } from './doctor.js';

/** Потолок числа обходимых сессий (бюджет проверки). */
export const TOOL_PAIRS_MAX_SESSIONS = 500;

/** Потолок числа сообщений на сессию (история читается по хвосту). */
export const TOOL_PAIRS_MAX_MESSAGES = 2000;

/** Сколько сессий показывать в `detail` при `fail`. */
const TOOL_PAIRS_LIST_LIMIT = 5;

/**
 * Источник истории сессий для диагностики (ADR-096: только через слой
 * хранения — `SessionRepository`/`FileStore`, не файлы напрямую).
 */
export interface SessionHistorySource {
  /** id всех сессий инстанса (порядок не важен, бюджет применяет проверка). */
  listSessionIds(): Promise<string[]>;
  /** История сессии (полная; усечение по бюджету — забота проверки). */
  loadMessages(sessionId: string): Promise<Message[]>;
}

/** Минимальный контракт порта сессий, нужный адаптеру истории. */
export interface SessionRepositoryLike {
  listLight(filter?: unknown): Promise<Array<{ id: string }>>;
  load(sessionId: string): Promise<{ messages: Message[] } | null>;
}

/**
 * Адаптер «порт сессий → источник истории» (`SessionRepository.listLight` +
 * `load`). Точки сборки передают один и тот же порт, что у остального домена.
 */
export function createSessionRepositoryHistorySource(
  repository: SessionRepositoryLike,
): SessionHistorySource {
  return {
    listSessionIds: async () => (await repository.listLight()).map((session) => session.id),
    loadMessages: async (sessionId: string) => (await repository.load(sessionId))?.messages ?? [],
  };
}

/** Итог анализа истории одной сессии. */
export interface ToolPairSummary {
  /** (а) незакрытые вызовы хвостового блока — лечится `turn-repair`. */
  tailOpen: number;
  /** (б) разрывы посреди истории — лечится только `repairToolPairing` на отправке. */
  midBreaks: number;
}

/** Идентификаторы вызовов одного `assistant`-сообщения (без дублей и пустых). */
function callIdsOf(message: Message): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const call of message.toolCalls ?? []) {
    const id = typeof call.id === 'string' ? call.id.trim() : '';
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** `tool_call_id` tool-сообщения (пустая строка — адреса нет). */
function toolCallIdOf(message: Message): string {
  return typeof message.toolCallId === 'string' ? message.toolCallId.trim() : '';
}

/**
 * Чистая функция: анализ пар tool-вызовов в истории (ADR-155 п. 1/8/9).
 *
 * `headLoose` — история прочитана не с начала (срез по бюджету): `tool`
 * перед первым вызовом мог быть закрытием вызова из отрезанной части, поэтому
 * такие «осиротевшие» записи в начале среза дефектом не считаются.
 */
export function analyzeToolPairs(
  messages: readonly Message[],
  options: { headLoose?: boolean } = {},
): ToolPairSummary {
  // Индексы tool-результатов по id: нужны и для «результат есть, но не сразу»,
  // и для дублей.
  const resultIndexes = new Map<string, number[]>();
  messages.forEach((message, index) => {
    if (message.role !== MessageRole.TOOL) return;
    const id = toolCallIdOf(message);
    if (id === '') return;
    const list = resultIndexes.get(id);
    if (list) list.push(index);
    else resultIndexes.set(id, [index]);
  });

  // Блоки вызовов: `assistant` с непустым `toolCalls`.
  const blocks: Array<{ index: number; ids: string[] }> = [];
  messages.forEach((message, index) => {
    if (message.role !== MessageRole.ASSISTANT) return;
    const ids = callIdsOf(message);
    if (ids.length > 0) blocks.push({ index, ids });
  });
  const knownIds = new Set(blocks.flatMap((block) => block.ids));

  let tailOpen = 0;
  let midBreaks = 0;

  // (б) осиротевшие `tool`: вызова с таким id в истории нет вовсе.
  messages.forEach((message, index) => {
    if (message.role !== MessageRole.TOOL) return;
    const id = toolCallIdOf(message);
    // Результат без адреса — пару построить нечем (repairToolPairing его
    // отбрасывает): это тоже разрыв протокола.
    if (id === '') {
      midBreaks += 1;
      return;
    }
    if (knownIds.has(id)) return;
    if (options.headLoose === true && blocks.length > 0 && index < blocks[0]!.index) return;
    midBreaks += 1;
  });

  // (б) два результата на один вызов: протокол требует ровно один.
  for (const id of knownIds) {
    if ((resultIndexes.get(id)?.length ?? 0) > 1) midBreaks += 1;
  }

  blocks.forEach((block, blockIndex) => {
    const isLast = blockIndex === blocks.length - 1;
    // Непрерывный прогон tool-результатов сразу за вызовом. Записи, которые до
    // модели не доходят (`role: INFO`, скрытые, отключённые — `sessionMessagesToLlm`
    // их пропускает), прогон не разрывают: именно на этом держится чистка
    // `repairMessagesToolPairs`, которая понижает роль, не двигая порядок.
    // `tool`-результат считается всегда: если он скрыт/отключён, вызов остаётся
    // без пары на проводе — это по-прежнему разрыв.
    const inOrder = new Set<string>();
    let cursor = block.index + 1;
    while (cursor < messages.length) {
      const message = messages[cursor]!;
      if (isSkippedForProtocol(message)) {
        cursor += 1;
        continue;
      }
      const id = message.role === MessageRole.TOOL ? toolCallIdOf(message) : '';
      if (message.role !== MessageRole.TOOL || !block.ids.includes(id)) break;
      inOrder.add(id);
      cursor += 1;
    }

    const missing = block.ids.filter((id) => !inOrder.has(id));
    if (missing.length === 0) return;

    // Результат существует **после** вызова, но в непрерывный прогон не попал —
    // разрыв в середине (видимое модели сообщение между вызовом и результатом).
    const withLaterResult = missing.filter((id) =>
      (resultIndexes.get(id) ?? []).some((index) => index > block.index),
    );
    if (withLaterResult.length > 0) midBreaks += 1;

    const withoutResult = missing.filter((id) => !withLaterResult.includes(id));
    if (withoutResult.length === 0) return;

    // Хвостовой блок: после него нет ничего, кроме его же tool-результатов —
    // вызов закроет `turn-repair` (ADR-155 п. 4). Иначе запись уже вклинилась
    // в незакрытый батч — на месте это не лечится.
    const trailingOnlyResults = isLast
      && messages.slice(block.index + 1).every(
        (message) => isSkippedForProtocol(message)
          || (message.role === MessageRole.TOOL && block.ids.includes(toolCallIdOf(message))),
      );
    if (trailingOnlyResults) tailOpen += withoutResult.length;
    else midBreaks += 1;
  });

  return { tailOpen, midBreaks };
}

/** Запись о найденном разрыве в середине истории (для `detail`). */
interface MidBreakFinding {
  sessionId: string;
  count: number;
}

/**
 * Проверка `synth doctor` «Пары tool-вызовов в истории» (ADR-155 п. 9).
 *
 * Чисто → `ok`; только хвостовые разрывы → `warn` («вылечится автоматически»);
 * есть разрывы посреди истории → `fail` с перечнем до 5 сессий. Бюджет
 * (N сессий / M сообщений) и ошибки чтения — `detail`, но не `fail`.
 */
export async function inspectToolPairs(
  source: SessionHistorySource | undefined,
  options: { maxSessions?: number; maxMessages?: number } = {},
): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'tool-pairs',
    title: 'Пары tool-вызовов в истории',
  };
  if (!source) {
    return {
      ...base,
      status: 'skipped',
      detail: 'источник истории сессий недоступен в этом режиме',
    };
  }

  let ids: string[];
  try {
    ids = await source.listSessionIds();
  } catch (err) {
    // Хранилище не читается (нет соединения с БД / повреждён каталог) — это
    // неприменимость проверки, а не «история битая».
    return {
      ...base,
      status: 'skipped',
      detail: `не удалось прочитать список сессий: ${errorText(err)}`,
    };
  }

  const maxSessions = Math.max(1, options.maxSessions ?? TOOL_PAIRS_MAX_SESSIONS);
  const maxMessages = Math.max(1, options.maxMessages ?? TOOL_PAIRS_MAX_MESSAGES);
  const scanned = ids.slice(0, maxSessions);

  let tailOpenSessions = 0;
  let tailOpenCalls = 0;
  const midBreakFindings: MidBreakFinding[] = [];
  let readErrors = 0;
  let truncated = 0;

  for (const sessionId of scanned) {
    let messages: Message[];
    try {
      messages = await source.loadMessages(sessionId);
    } catch {
      // Ошибка одной сессии не роняет проверку: остальные читаются, факт — в detail.
      readErrors += 1;
      continue;
    }
    const sliced = messages.length > maxMessages;
    if (sliced) truncated += 1;
    const view = sliced ? messages.slice(messages.length - maxMessages) : messages;
    const summary = analyzeToolPairs(view, { headLoose: sliced });
    if (summary.tailOpen > 0) {
      tailOpenSessions += 1;
      tailOpenCalls += summary.tailOpen;
    }
    if (summary.midBreaks > 0) {
      midBreakFindings.push({ sessionId, count: summary.midBreaks });
    }
  }

  const notes: string[] = [];
  if (ids.length > scanned.length) {
    notes.push(`проверено ${scanned.length} из ${ids.length} сессий`);
  }
  if (truncated > 0) {
    notes.push(`история обрезана по хвосту (${maxMessages} сообщений): ${truncated}`);
  }
  if (readErrors > 0) notes.push(`не прочитано: ${readErrors}`);
  const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';

  if (midBreakFindings.length > 0) {
    const list = midBreakFindings
      .slice(0, TOOL_PAIRS_LIST_LIMIT)
      .map((finding) => `${finding.sessionId} — ${finding.count}`)
      .join(', ');
    const more = midBreakFindings.length > TOOL_PAIRS_LIST_LIMIT
      ? `, и ещё ${midBreakFindings.length - TOOL_PAIRS_LIST_LIMIT}`
      : '';
    return {
      ...base,
      status: 'fail',
      detail: `разрыв пары посреди истории: сессий ${midBreakFindings.length} (${list}${more})`
        + suffix,
      hint: 'отправка защищена `repairToolPairing` (ADR-155 п. 8): модель не получит `400`; '
        + 'чистка самих данных — `synth doctor --fix` (понижение роли до `INFO` и tombstone '
        + 'в хвост, порядок и `ord` не меняются) либо `POST /api/v2/maintenance/tool-pairs/repair`',
    };
  }

  if (tailOpenSessions > 0) {
    return {
      ...base,
      status: 'warn',
      detail: `незакрытых вызовов в хвосте: ${tailOpenCalls} (сессий ${tailOpenSessions})`
        + suffix,
      hint: 'вылечится автоматически: `turn-repair` закроет вызовы при следующем терминальном '
        + 'переходе или восстановлении хода (ADR-155 п. 3/4)',
    };
  }

  return {
    ...base,
    status: 'ok',
    detail: `сессий: ${scanned.length}, непарных tool-вызовов нет${suffix}`,
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- Ремонт «серединных» разрывов (ADR-155 п. 9) ---

/** Метка причины в `metadata.repair` — машинный след ремонта и признак идемпотентности. */
export type ToolPairRepairMark = 'interleaved' | 'orphaned' | 'duplicate' | 'lost';

/** Счётчики ремонта: что именно понижено и что дописано. */
export interface ToolPairRepairStats {
  /** Служебное сообщение внутри батча понижено до `role: INFO`. */
  demotedInterleaved: number;
  /** Осиротевший `tool` (нет вызова) / `tool` без `toolCallId` → `role: INFO`. */
  demotedOrphans: number;
  /** Дубликат результата на один `tool_call_id` → `role: INFO`. */
  demotedDuplicates: number;
  /** Дописан tombstone-результат в хвост (вызов остался без результата). */
  appendedTombstones: number;
  /** Разрыв, который нельзя починить без перестановки (настоящая реплика человека внутри батча / разрыв не в хвосте). */
  unfixable: number;
}

/** Итог ремонта истории одной сессии. */
export interface ToolPairRepairResult {
  /** История после ремонта (`changed: false` — **тот же** массив, что на входе). */
  messages: Message[];
  /** Были ли изменения (понижения ролей и/или дописанные tombstone'ы). */
  changed: boolean;
  stats: ToolPairRepairStats;
}

/** Нулевые счётчики (свежий объект — счётчики агрегируются по сессиям). */
export function emptyToolPairRepairStats(): ToolPairRepairStats {
  return {
    demotedInterleaved: 0,
    demotedOrphans: 0,
    demotedDuplicates: 0,
    appendedTombstones: 0,
    unfixable: 0,
  };
}

/** Сумма счётчиков `source` в `target` (агрегация отчёта по сессиям). */
export function addToolPairRepairStats(
  target: ToolPairRepairStats,
  source: ToolPairRepairStats,
): ToolPairRepairStats {
  target.demotedInterleaved += source.demotedInterleaved;
  target.demotedOrphans += source.demotedOrphans;
  target.demotedDuplicates += source.demotedDuplicates;
  target.appendedTombstones += source.appendedTombstones;
  target.unfixable += source.unfixable;
  return target;
}

/**
 * Сообщение уже вне протокола: `INFO` не уходит модели вовсе, скрытое и
 * отключённое (`hidden`/`disabled`) отбрасываются на сборке контекста. Такие
 * записи разрывом не являются и повторно не понижаются — на этом держится
 * идемпотентность ремонта.
 */
function isProtocolInert(message: Message): boolean {
  return message.role === MessageRole.INFO || message.hidden === true || message.disabled === true;
}

/**
 * Запись, которая до модели не доходит и потому пару не разрывает
 * (`sessionMessagesToLlm`: `role: INFO` — `continue`, `hidden`/`disabled` —
 * тоже пропускаются).
 *
 * `tool`-результат сюда **не** попадает никогда: он часть батча по определению
 * (скрытый/отключённый результат оставляет вызов без пары на проводе).
 */
function isSkippedForProtocol(message: Message): boolean {
  if (message.role === MessageRole.TOOL) return false;
  return isProtocolInert(message);
}

/**
 * Служебная запись (не реплика человека): `role !== 'user'` либо
 * `metadata.type` из общего списка ядра и UI (`SERVICE_USER_MESSAGE_TYPES`).
 *
 * Осознанно **не** используется `isServiceUserMessage` целиком: steer-инъекция
 * (`metadata.steer`) — это слова человека, их понижать нельзя (потеряются в
 * контексте), такая запись остаётся `unfixable`.
 */
function isServiceRecord(message: Message): boolean {
  if (message.role !== MessageRole.USER) return true;
  const type = message.metadata?.type;
  return typeof type === 'string' && SERVICE_USER_MESSAGE_TYPES.has(type);
}

/**
 * Tombstone-результат потерянного вызова — та же форма, что у писателей
 * `engine/orchestrator/turn-repair.ts` и `engine/stop-record.ts`
 * (`sm('tool.result_lost')`, `metadata.type = 'tool_result'`, `tool_chain`,
 * `repair: 'lost'`).
 *
 * Собирается здесь локально осознанно: `maintenance/` — слой диагностики, и
 * импорт `turn-repair` ради 15 строк тянул бы за собой движок (обратная
 * зависимость к `engine/tools/instance-maintenance.ts`, который сам импортирует
 * этот модуль). Паритет формы держит тест.
 */
function buildRepairTombstone(callId: string): Message {
  const content = sm('tool.result_lost');
  return {
    id: generateId(),
    role: MessageRole.TOOL,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    toolCallId: callId,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    metadata: { type: 'tool_result', tool_chain: true, repair: 'lost' },
  };
}

/**
 * Хвост после блока — только свои `tool`-результаты (и записи вне протокола)?
 * Только тогда tombstone можно дописать в конец истории: он окажется внутри
 * батча.
 */
function tailIsPairOnly(
  messages: readonly Message[],
  blockIndex: number,
  blockIds: ReadonlySet<string>,
): boolean {
  for (let index = blockIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === MessageRole.TOOL && blockIds.has(toolCallIdOf(message))) continue;
    if (isProtocolInert(message)) continue;
    return false;
  }
  return true;
}

/**
 * Чистая функция: вылечить «серединные» разрывы tool-пар **без перестановок**
 * (ADR-155 п. 9).
 *
 * Правила — в шапке модуля. Коротко: служебная запись внутри открытого батча,
 * осиротевший `tool` и дубликат результата понижаются до `role: INFO`
 * (`metadata.repair` фиксирует причину), недостающий результат хвостового блока
 * дописывается tombstone'ом **в конец** истории. Порядок массива, `seq` и `ord`
 * не меняются никогда; настоящая реплика человека внутри батча и разрыв не в
 * хвосте остаются `unfixable` — их лечит `repairToolPairing` на отправке.
 *
 * Корректная (или уже вылеченная) история возвращается **тем же** массивом с
 * `changed: false` и нулевыми счётчиками — повторный прогон идемпотентен.
 */
export function repairMessagesToolPairs(messages: Message[]): ToolPairRepairResult {
  const stats = emptyToolPairRepairStats();
  // Порядок и объекты прежних записей сохраняются: копируется только массив
  // (пониженная запись заменяется новым объектом — вход не мутируется).
  const out: Message[] = [...messages];
  const originalLength = messages.length;

  const demote = (index: number, mark: Exclude<ToolPairRepairMark, 'lost'>): void => {
    const source = out[index]!;
    out[index] = {
      ...source,
      role: MessageRole.INFO,
      metadata: { ...(source.metadata ?? {}), repair: mark },
    };
    if (mark === 'interleaved') stats.demotedInterleaved += 1;
    else if (mark === 'duplicate') stats.demotedDuplicates += 1;
    else stats.demotedOrphans += 1;
  };

  // Блоки вызовов: `assistant` с непустым `toolCalls` (id — в порядке `toolUse`).
  const blocks: Array<{ index: number; ids: string[] }> = [];
  messages.forEach((message, index) => {
    if (message.role !== MessageRole.ASSISTANT) return;
    const ids = callIdsOf(message);
    if (ids.length > 0) blocks.push({ index, ids });
  });

  /** `tool_call_id`, результат которых уже принят: второй — дубликат. */
  const closed = new Set<string>();
  /** Индексы, разобранные как часть батча (правило 2 их не трогает). */
  const inBlock = new Set<number>();

  for (let blockPos = 0; blockPos < blocks.length; blockPos += 1) {
    const block = blocks[blockPos]!;
    const blockIds = new Set(block.ids);
    /** Вызовы блока, которые ещё не закрыты своим результатом. */
    const pending = new Set(block.ids);

    // Граница батча — та же, что у `analyzeToolPairs`: следующее `assistant`.
    let boundary = messages.length;
    for (let index = block.index + 1; index < messages.length; index += 1) {
      if (messages[index]!.role === MessageRole.ASSISTANT) {
        boundary = index;
        break;
      }
    }

    /**
     * Встретилась настоящая реплика человека внутри открытого батча: такой блок
     * без перестановки не лечится, поэтому дальше в нём ничего не понижаем
     * (результаты продолжаем учитывать, чтобы не счесть их осиротевшими).
     */
    let humanInside = false;

    for (let index = block.index + 1; index < boundary; index += 1) {
      inBlock.add(index);
      const message = messages[index]!;

      if (message.role === MessageRole.TOOL) {
        const id = toolCallIdOf(message);
        // Результат без адреса пару не строит (`repairToolPairing` его
        // отбрасывает) — это разрыв протокола.
        if (id === '') {
          if (!humanInside) demote(index, 'orphaned');
          continue;
        }
        if (blockIds.has(id) && !closed.has(id)) {
          pending.delete(id);
          closed.add(id);
          continue;
        }
        // Второй результат на один `tool_call_id`: протокол требует ровно один.
        if (closed.has(id)) {
          if (!humanInside) demote(index, 'duplicate');
          continue;
        }
        // Чужой/неизвестный id — пары нет ни здесь, ни на отправке.
        if (!humanInside) demote(index, 'orphaned');
        continue;
      }

      // Запись уже вне протокола (INFO/скрытая/отключённая) — не дефект.
      if (isProtocolInert(message)) continue;
      // Батч закрыт своими результатами — дальше идёт обычная история.
      if (pending.size === 0) continue;
      if (isServiceRecord(message)) {
        if (!humanInside) demote(index, 'interleaved');
        continue;
      }
      if (!humanInside) {
        humanInside = true;
        stats.unfixable += 1;
      }
    }

    if (pending.size === 0 || humanInside) continue;

    // Незакрытые вызовы: дописать tombstone можно только в конец — значит блок
    // обязан быть хвостовым. Иначе разрыв остался посреди истории.
    const isTail = blockPos === blocks.length - 1
      && tailIsPairOnly(out, block.index, blockIds);
    if (!isTail) {
      stats.unfixable += 1;
      continue;
    }
    for (const id of pending) {
      out.push(buildRepairTombstone(id));
      stats.appendedTombstones += 1;
    }
  }

  // Правило 2: `tool` вне любого батча (до первого блока, после чужого блока,
  // без `toolCallId`) — тоже разрыв. Дописанные выше tombstone'ы не в счёт.
  for (let index = 0; index < originalLength; index += 1) {
    const message = out[index]!;
    if (message.role !== MessageRole.TOOL) continue;
    if (inBlock.has(index)) continue;
    const id = toolCallIdOf(message);
    demote(index, id !== '' && closed.has(id) ? 'duplicate' : 'orphaned');
  }

  const changed = stats.demotedInterleaved + stats.demotedOrphans
    + stats.demotedDuplicates + stats.appendedTombstones > 0;
  return { messages: changed ? out : messages, changed, stats };
}
