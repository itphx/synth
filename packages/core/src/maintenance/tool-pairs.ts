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
import type { Message } from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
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
    // Непрерывный прогон tool-результатов сразу за вызовом.
    const inOrder = new Set<string>();
    let cursor = block.index + 1;
    while (cursor < messages.length) {
      const message = messages[cursor]!;
      const id = message.role === MessageRole.TOOL ? toolCallIdOf(message) : '';
      if (message.role !== MessageRole.TOOL || !block.ids.includes(id)) break;
      inOrder.add(id);
      cursor += 1;
    }

    const missing = block.ids.filter((id) => !inOrder.has(id));
    if (missing.length === 0) return;

    // Результат существует **после** вызова, но не сразу за ним — разрыв в середине.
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
        (message) => message.role === MessageRole.TOOL && block.ids.includes(toolCallIdOf(message)),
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
        + 'чистка самих данных — отдельная работа (переписывание истории)',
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
