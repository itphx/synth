// ADR-155 п. 9: чистка «серединных» разрывов tool-пар в историях сессий.
//
// Проверка (`inspectToolPairs`) только **сообщает** о разрывах; здесь —
// сервисный слой, который их **лечит данными**: понижает роль служебных записей
// внутри открытого батча и осиротевших/дублирующих `tool`-результатов до
// `role: INFO` и дописывает tombstone'ы недостающим хвостовым вызовам. Правила и
// обоснование — в шапке `maintenance/tool-pairs.ts`; чистая функция там же
// (`repairMessagesToolPairs`), здесь только хранилище, шина и отчёт.
//
// **Порядок и `ord` не меняются.** Ремонт — это правка роли/типа и дописывание в
// хвост, а не перестановка: `ord` иммутабелен после выдачи (ADR-118 §2), `seq`
// нормализует порт позиционно. Вставка результата «на своё место» сдвинула бы
// позиции всех последующих записей и переписала бы историю UI/поиска — поэтому
// выбран вариант, который чинит **протокол** (что видит провайдер), не трогая
// данные.
//
// **Одна атомарная мутация на сессию.** Чтение истории и запись результата
// выполняются внутри `SessionManager.mutateHistory`: свежий снимок читается под
// локом сессии, поэтому параллельная дозапись (`appendMessage`) не теряется, а
// решение «есть что чинить» принимается по актуальной истории (паритет с
// `turn-repair`/`stop-record`, ADR-155).
//
// Публикация — только после успешной записи (инвариант 27): `message.updated` по
// каждому понижённому сообщению, `message.added` по каждому дописанному
// tombstone'у и **одна** сводка `publishSessionSummary` (ADR-148/155). Сбой
// публикации не отменяет запись (warning).
import type { Message } from '@itphx/synth-shared';
import type { SessionManager } from '../sessions/manager.js';
import type { EventBus } from '../events/bus.js';
import { publishSessionSummary } from '../sessions/session-events.js';
import { serializeMessage } from '../server/serialize.js';
import { warning } from '../logger.js';
import {
  TOOL_PAIRS_MAX_SESSIONS,
  addToolPairRepairStats,
  emptyToolPairRepairStats,
  repairMessagesToolPairs,
  type SessionHistorySource,
  type ToolPairRepairStats,
} from './tool-pairs.js';

const LOG_GROUP = 'TOOL_PAIRS_REPAIR';

/** Бюджет сессий по умолчанию (тот же, что у проверки `tool-pairs`). */
export const TOOL_PAIR_REPAIR_MAX_SESSIONS = TOOL_PAIRS_MAX_SESSIONS;

/** Вход сервиса ремонта. */
export interface RepairToolPairsOptions {
  /** Менеджер сессий: чтение истории и запись результата одной мутацией. */
  sessionManager: SessionManager;
  /** Шина сессий: события `message.updated`/`message.added`/`session.updated`. */
  eventBus?: EventBus;
  /** Источник списка сессий (тот же, что у проверки `tool-pairs`). */
  sessionHistory?: SessionHistorySource;
  /** Явный список сессий — приоритетнее источника. */
  sessionIds?: string[];
  /** Бюджет сессий за прогон (default 500). */
  limit?: number;
  /** `true` — только отчёт: ничего не пишем. */
  dryRun?: boolean;
}

/** Итог ремонта по одной сессии. */
export interface ToolPairRepairSessionReport {
  sessionId: string;
  /** Были ли изменения (в `dryRun` — «были бы»). */
  changed: boolean;
  dryRun: boolean;
  stats: ToolPairRepairStats;
  /** Текст ошибки: сессия не прочитана/не записана (`failed`). */
  error?: string;
}

/** Отчёт прогона ремонта (`synth doctor --fix`, `POST /maintenance/tool-pairs/repair`). */
export interface ToolPairRepairReport {
  /** Сколько сессий просмотрено. */
  checked: number;
  /** В скольких истории изменения (или были бы, в `dryRun`). */
  repaired: number;
  /** Пропущено (сессии уже нет / нечего читать / чистка неприменима). */
  skipped: number;
  /** Ошибки чтения/записи (не мешают остальным сессиям). */
  failed: number;
  /** Суммарные счётчики по всем сессиям. */
  stats: ToolPairRepairStats;
  /** Пофайловый отчёт по сессиям. */
  sessions: ToolPairRepairSessionReport[];
  /** Список сессий обрезан бюджетом (`limit`). */
  truncated: boolean;
}

/** Сколько записей понижено (для компактной строки отчёта). */
export function countDemoted(stats: ToolPairRepairStats): number {
  return stats.demotedInterleaved + stats.demotedOrphans + stats.demotedDuplicates;
}

/** Результат одной мутации истории: что изменилось и какие записи затронуты. */
interface SessionRepairOutcome {
  changed: boolean;
  stats: ToolPairRepairStats;
  /** Понижённые записи (для `message.updated`). */
  demoted: Message[];
  /** Дописанные tombstone'ы (для `message.added`). */
  added: Message[];
}

/** Список сессий: явный список приоритетнее источника истории. */
async function resolveSessionIds(opts: RepairToolPairsOptions): Promise<string[]> {
  if (opts.sessionIds) return opts.sessionIds;
  if (!opts.sessionHistory) {
    throw new Error('источник списка сессий не задан (sessionIds или sessionHistory)');
  }
  return opts.sessionHistory.listSessionIds();
}

/**
 * Починить историю **одной** сессии (в `dryRun` — только посчитать).
 *
 * `dryRun` читает историю `getSession` и гоняет чистую функцию на снимке: ничего
 * не пишется, `updatedAt` не двигается.
 */
async function repairOneSession(
  opts: RepairToolPairsOptions,
  sessionId: string,
  dryRun: boolean,
): Promise<SessionRepairOutcome | null> {
  const { sessionManager } = opts;

  if (dryRun) {
    const session = await sessionManager.getSession(sessionId);
    if (!session) return null;
    const result = repairMessagesToolPairs(session.messages);
    return { changed: result.changed, stats: result.stats, demoted: [], added: [] };
  }

  const mutation = await sessionManager.mutateHistory(
    sessionId,
    (session): SessionRepairOutcome => {
      // Свежий снимок под локом сессии — решение о записи принимается по нему.
      const before = session.messages;
      const result = repairMessagesToolPairs(before);
      if (!result.changed) {
        return { changed: false, stats: result.stats, demoted: [], added: [] };
      }

      const known = new Map(before.map((message) => [message.id, message] as const));
      const demoted = result.messages.filter((message) => {
        const source = known.get(message.id);
        return source !== undefined && source.role !== message.role;
      });
      const added = result.messages.filter((message) => !known.has(message.id));

      // Содержимое истории заменяется целиком: порядок прежних записей тот же,
      // `ord` они сохраняют, новым (tombstone) `ord`/`seq` выдаёт порт.
      session.messages.splice(0, before.length, ...result.messages);

      return { changed: true, stats: result.stats, demoted, added };
    },
    // Служебная правка протокола: сессию в списках не «оживляем» (паритет со
    // сжатием контекста/state-сообщениями), нет изменений — записи нет вовсе.
    { touchUpdatedAt: false, shouldWrite: (value) => value.changed },
  );

  if (!mutation.ok) return null;
  return mutation.value;
}

/**
 * Опубликовать результат ремонта: `message.updated` по понижённым записям,
 * `message.added` по tombstone'ам, одна сводка сессии без истории
 * (`publishSessionSummary`, ADR-148/155). Сбой публикации запись не отменяет.
 */
async function publishRepair(
  opts: RepairToolPairsOptions,
  sessionId: string,
  outcome: SessionRepairOutcome,
): Promise<void> {
  const { eventBus, sessionManager } = opts;
  if (!eventBus) return;
  try {
    for (const message of outcome.demoted) {
      const index = Math.max(0, message.seq - 1);
      eventBus.publish(sessionId, 'message.updated', {
        message_id: message.id,
        message: serializeMessage(message, index),
        index,
      });
    }
    for (const message of outcome.added) {
      const index = Math.max(0, message.seq - 1);
      eventBus.publish(sessionId, 'message.added', {
        message: serializeMessage(message, index),
        index,
      });
    }
    await publishSessionSummary(eventBus, sessionManager, sessionId);
  } catch (err) {
    // Запись состоялась — сбой события её не отменяет.
    warning(LOG_GROUP, `не удалось опубликовать ремонт сессии ${sessionId}: ${errorText(err)}`);
  }
}

/**
 * Вылечить «серединные» разрывы tool-пар в историях сессий (ADR-155 п. 9).
 *
 * Порядок массива и `ord` не меняются: служебные записи и осиротевшие результаты
 * понижаются до `role: INFO` (вне LLM-истории, но в ленте остаются), недостающие
 * результаты хвостового блока дописываются tombstone'ами в конец.
 *
 * Ошибка одной сессии не мешает остальным (паритет с `inspectToolPairs`):
 * факт попадает в `failed` и в `sessions[].error`. `truncated` — сессий больше
 * бюджета.
 */
export async function repairToolPairs(
  opts: RepairToolPairsOptions,
): Promise<ToolPairRepairReport> {
  const dryRun = opts.dryRun === true;
  const limit = Math.max(1, opts.limit ?? TOOL_PAIR_REPAIR_MAX_SESSIONS);
  const ids = await resolveSessionIds(opts);
  const scanned = ids.slice(0, limit);

  const report: ToolPairRepairReport = {
    checked: 0,
    repaired: 0,
    skipped: 0,
    failed: 0,
    stats: emptyToolPairRepairStats(),
    sessions: [],
    truncated: ids.length > scanned.length,
  };

  for (const sessionId of scanned) {
    report.checked += 1;
    try {
      const outcome = await repairOneSession(opts, sessionId, dryRun);
      if (!outcome) {
        report.skipped += 1;
        continue;
      }
      addToolPairRepairStats(report.stats, outcome.stats);
      if (outcome.changed) report.repaired += 1;
      report.sessions.push({
        sessionId,
        changed: outcome.changed,
        dryRun,
        stats: outcome.stats,
      });
      if (!dryRun && outcome.changed) await publishRepair(opts, sessionId, outcome);
    } catch (err) {
      report.failed += 1;
      report.sessions.push({
        sessionId,
        changed: false,
        dryRun,
        stats: emptyToolPairRepairStats(),
        error: errorText(err),
      });
    }
  }

  return report;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
