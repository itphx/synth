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
  /** Сессии проекта (для агрегации блокеров по сессиям). */
  listSessions(filter: { projectId?: string }): Promise<Session[]>;
  /** Все расписания (для агрегации по проекту: enabled + target на сессии проекта). */
  listSchedules(): Promise<Schedule[]>;
}

export interface ProjectBindingRepos {
  /** Таймеры проекта: `list({ projectId, status: 'active' })` → отключить. */
  timers: TimerRepository;
  schedules: ScheduleRepository;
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
 */
export async function disableProjectBindings(
  projectId: string,
  lookups: Pick<ProjectPreflightLookups, 'listSessions' | 'listSchedules'>,
  repos: ProjectBindingRepos,
): Promise<{ timers: number; schedules: number }> {
  const sessions = await lookups.listSessions({ projectId });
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
