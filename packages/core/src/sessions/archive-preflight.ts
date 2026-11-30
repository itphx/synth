/**
 * PROP-154 (Ф1): preflight архивации — «архивные нельзя менять» + блок на вход
 * в архив при живых привязках (решение владельца: таймеры/будильники,
 * расписания, незавершённые процессы, живые терминалы блокируют архивацию;
 * при архивации проекта привязки **отключаются**, при разархивации не
 * восстанавливаются).
 *
 * Чистая логика: считает блокеры по переданным lookup'ам (хранилища/сервис
 * живут в `server/app/deps.ts` и передаются в фабрики роутов через опции).
 * Никаких портов напрямую — только вызовы, чтобы модуль оставался тестируемым
 * без БД и не тянул циклов импортов.
 */

import type { Schedule, Session } from '@itphx/synth-shared';
import type { TimerRepository } from '../storage/ports/timer-repository.js';
import type { ScheduleRepository } from '../storage/ports/schedule-repository.js';

/** Класс блокера: что именно держит объект вне архива (для 409 с перечнем). */
export type ArchiveBlockerKind = 'timer' | 'schedule' | 'process' | 'terminal';

export interface ArchiveBlocker {
  kind: ArchiveBlockerKind;
  /** Человекочитаемая причина (идёт в `details` ответа 409 `ARCHIVE_BLOCKED`). */
  reason: string;
  /** Сколько ресурсов этого класса держат объект (для агрегации). */
  count: number;
}

export interface SessionPreflightLookups {
  /** Активные таймеры/будильники на сессию (`TimerRepository.countActive`). */
  countActiveTimers(sessionId: string): Promise<number>;
  /** Включённое расписание с target на сессию (`ScheduleRepository.hasEnabledTargetFor`). */
  hasEnabledScheduleFor(sessionId: string): Promise<boolean>;
  /** Запущенные фоновые прогоны (subagent/процесс) на сессию. */
  countRunningRuns(sessionId: string): Promise<number>;
  /** Живые терминалы, привязанные к сессии. */
  countLiveTerminals(sessionId: string): Promise<number>;
}

export interface ProjectPreflightLookups extends SessionPreflightLookups {
  /**
   * Сессии проекта (для агрегации блокеров по сессиям и гашения привязок).
   *
   * Второй параметр — `includeArchived`: блокеры считаются по активным сессиям
   * (их гасит каскад), а привязки гасятся по **всем** сессиям проекта, включая
   * архивные (иначе расписание с target на архивную сессию осталось бы живым).
   */
  listSessions(
    filter: { projectId?: string },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]>;
  /** Все расписания (для агрегации по проекту: enabled + target на сессии проекта). */
  listSchedules(): Promise<Schedule[]>;
}

export interface ProjectBindingRepos {
  /** Таймеры проекта: `list({ projectId, status: 'active' })` → отключить. */
  timers: TimerRepository;
  schedules: ScheduleRepository;
}

/**
 * Источники счётчиков для preflight (`createArchiveLookups`) — ровно то, что
 * нужно четырём проверкам: два порта, реестр фоновых прогонов и счётчик живых
 * терминалов сессии.
 *
 * Тип **структурный** (не импорт конкретных сервисов): модуль остаётся без
 * зависимостей от `server/app/deps.ts`/`engine/terminal`, а тесты подставляют
 * обычные объекты.
 */
export interface ArchiveLookupDeps {
  /** Порт таймеров/будильников (`countActive` + `list`/`update` для гашения). */
  timers: TimerRepository;
  /** Порт расписаний (`hasEnabledTargetFor` + `list`/`update` для гашения). */
  schedules: ScheduleRepository;
  /** Реестр фоновых прогонов: незавершённые (`status: 'running'`) блокируют архив. */
  backgroundRuns: {
    list(filter: { sessionId: string; status: 'running' }): Promise<readonly unknown[]>;
  };
  /** Живые терминалы сессии (`TerminalService.countLiveTerminalsForSession`, sync). */
  countSessionTerminals: (sessionId: string) => number;
  /** Сессии проекта — нужен проектному варианту (агрегация/гашение привязок). */
  listSessions?: (
    filter: { projectId?: string },
    options?: { includeArchived?: boolean },
  ) => Promise<Session[]>;
  /** Все расписания — нужен проектному варианту (агрегация по target/проекту). */
  listSchedules?: () => Promise<Schedule[]>;
}

/**
 * Готовый набор lookup'ов: четыре сессионные проверки (+ проектные, если заданы
 * `listSessions`/`listSchedules`).
 */
export type ArchiveLookups = SessionPreflightLookups & Partial<ProjectPreflightLookups>;

/**
 * Фабрика preflight-lookup'ов — один шов вместо копии из четырёх замыканий в
 * каждой точке сборки (`core/server/app/deps.ts`, `backend/app/deps.ts`).
 *
 * Поведение прежнее: таймеры — `countActive` сессии, расписание — включённое с
 * target на сессию, прогоны — `list({ sessionId, status: 'running' })`, живые
 * терминалы — синхронный счётчик сервиса терминалов.
 */
export function createArchiveLookups(deps: ArchiveLookupDeps): ArchiveLookups {
  const sessionLookups: SessionPreflightLookups = {
    countActiveTimers: (sessionId) => deps.timers.countActive(sessionId),
    hasEnabledScheduleFor: (sessionId) => deps.schedules.hasEnabledTargetFor(sessionId),
    countRunningRuns: (sessionId) =>
      deps.backgroundRuns.list({ sessionId, status: 'running' }).then((runs) => runs.length),
    countLiveTerminals: (sessionId) => Promise.resolve(deps.countSessionTerminals(sessionId)),
  };
  return {
    ...sessionLookups,
    ...(deps.listSessions ? { listSessions: deps.listSessions } : {}),
    ...(deps.listSchedules ? { listSchedules: deps.listSchedules } : {}),
  };
}

/**
 * Проектный набор lookup'ов: четыре сессионные проверки + агрегация по сессиям
 * проекта (`listSessions`) и полный список расписаний (`listSchedules`).
 *
 * Отдельная фабрика, а не overload `createArchiveLookups`: тип результата
 * проекта **требует** этих двух источников, и промах одного из них должен быть
 * ошибкой компиляции, а не runtime-«undefined is not a function».
 */
export function createProjectArchiveLookups(
  deps: ArchiveLookupDeps & Required<Pick<ArchiveLookupDeps, 'listSessions' | 'listSchedules'>>,
): ProjectPreflightLookups {
  return {
    ...createArchiveLookups(deps),
    listSessions: deps.listSessions,
    listSchedules: deps.listSchedules,
  };
}

const REASONS: Record<ArchiveBlockerKind, string> = {
  timer: 'активный таймер/будильник на сессию',
  schedule: 'включённое расписание с target на сессию',
  process: 'незавершённый фоновый прогон (subagent/процесс) на сессию',
  terminal: 'живой терминал, привязанный к сессии',
};

/** Сколько блокеров каждого класса — один элемент на класс (не на ресурс). */
function countBlocker(kind: ArchiveBlockerKind, count: number): ArchiveBlocker | null {
  return count > 0 ? { kind, count, reason: REASONS[kind] } : null;
}

/** Preflight одной сессии: пустой массив — можно архивировать. */
export async function sessionArchiveBlockers(
  sessionId: string,
  lookups: SessionPreflightLookups,
): Promise<ArchiveBlocker[]> {
  const blockers: ArchiveBlocker[] = [];
  const activeTimers = await lookups.countActiveTimers(sessionId);
  const timerBlocker = countBlocker('timer', activeTimers);
  if (timerBlocker) blockers.push(timerBlocker);
  if (await lookups.hasEnabledScheduleFor(sessionId)) {
    blockers.push({ kind: 'schedule', count: 1, reason: REASONS.schedule });
  }
  const runningRuns = await lookups.countRunningRuns(sessionId);
  const runBlocker = countBlocker('process', runningRuns);
  if (runBlocker) blockers.push(runBlocker);
  const liveTerminals = await lookups.countLiveTerminals(sessionId);
  const terminalBlocker = countBlocker('terminal', liveTerminals);
  if (terminalBlocker) blockers.push(terminalBlocker);
  return blockers;
}

/** Preflight проекта: агрегация по видимым сессиям проекта. Привязки не блокируют (см. disable). */
export async function projectArchiveBlockers(
  projectId: string,
  lookups: ProjectPreflightLookups,
): Promise<ArchiveBlocker[]> {
  const blockers: ArchiveBlocker[] = [];
  // Архивные сессии **осознанно** не запрашиваются (и строкой ниже отсеиваются):
  // каскад архивации проекта гасит только активные (`sessions/project-archive.ts`,
  // `if (session.archivedAt) continue`), то есть preflight сторожит ровно тот
  // набор, который операция заморозит. Архивная сессия свой preflight прошла при
  // собственной архивации (таймеры/расписания/прогоны/терминалы), а новые
  // привязки в read-only она не заводит — блокировать проект по ней значило бы
  // отдавать 409 за состояние, которое человек уже согласовал. Остаточные
  // привязки архивных сессий при этом не теряются: их гасит
  // `disableProjectBindings` ниже (`includeArchived: true`).
  const sessions = await lookups.listSessions({ projectId });
  for (const session of sessions) {
    if (session.archivedAt) continue;
    blockers.push(...(await sessionArchiveBlockers(session.id, lookups)));
  }
  // Схлопываем по классам: N таймеров в двух сессиях → один блокер с count.
  const byKind = new Map<ArchiveBlockerKind, ArchiveBlocker>();
  for (const blocker of blockers) {
    const existing = byKind.get(blocker.kind);
    if (existing) existing.count += blocker.count;
    else byKind.set(blocker.kind, { ...blocker });
  }
  return [...byKind.values()];
}

/**
 * Отключить привязки проекта перед архивацией (решение владельца: «отключаем
 * привязанные расписания, будильники и таймеры»; не удаляем — флаг).
 *
 * Возвращает, сколько чего отключено (для журнала/диагностики). Включённые
 * расписания с target на сессии проекта и активные таймеры проекта.
 * При разархивации **не восстанавливаются** — включение руками.
 *
 * `includeArchived: true` — канал/набор адресатов здесь это **каждая** сессия
 * проекта: расписание с target на уже архивную сессию остаётся живым и
 * продолжает срабатывать в read-only сессию (инвариант 37), если её id не попал
 * в `sessionIds`. Фильтр по умолчанию скрывал архивные, и привязка оставалась
 * включённой после архивации проекта.
 */
export async function disableProjectBindings(
  projectId: string,
  lookups: Pick<ProjectPreflightLookups, 'listSessions' | 'listSchedules'>,
  repos: ProjectBindingRepos,
): Promise<{ timers: number; schedules: number }> {
  const sessions = await lookups.listSessions({ projectId }, { includeArchived: true });
  const sessionIds = new Set(sessions.map((s) => s.id));
  let disabledTimers = 0;
  const timers = await repos.timers.list({ projectId, status: 'active' });
  for (const timer of timers) {
    if (await repos.timers.update(timer.id, { enabled: false })) disabledTimers += 1;
  }
  let disabledSchedules = 0;
  const schedules = await lookups.listSchedules();
  for (const schedule of schedules) {
    if (!schedule.enabled) continue;
    const target = schedule.target as { sessionId?: string } | undefined;
    const belongs =
      schedule.projectId === projectId ||
      (target?.sessionId !== undefined && sessionIds.has(target.sessionId));
    if (!belongs) continue;
    if (await repos.schedules.update(schedule.id, { enabled: false })) disabledSchedules += 1;
  }
  return { timers: disabledTimers, schedules: disabledSchedules };
}
