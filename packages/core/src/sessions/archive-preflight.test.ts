/**
 * PROP-154 (Ф1): preflight архивации — фабрика lookup'ов `createArchiveLookups`.
 *
 * Фабрика — единый шов вместо копии четырёх замыканий в каждой точке сборки
 * (`core/server/app/deps.ts`, `backend/app/deps.ts`), поэтому проверяется её
 * контракт: какие счётчики она читает и как агрегирует блокеры проекта.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Schedule, Session } from '@itphx/synth-shared';
import type { TimerRepository } from '../storage/ports/timer-repository.js';
import type { ScheduleRepository } from '../storage/ports/schedule-repository.js';
import {
  createArchiveLookups,
  createProjectArchiveLookups,
  disableProjectBindings,
  projectArchiveBlockers,
  sessionArchiveBlockers,
} from './archive-preflight.js';
import type { ArchiveLookupDeps } from './archive-preflight.js';

function makeDeps(overrides: Partial<ArchiveLookupDeps> = {}) {
  const counts = { timers: 0, schedules: false, runs: 0, terminals: 0 };
  const deps: ArchiveLookupDeps = {
    timers: {
      countActive: vi.fn(async () => counts.timers),
    } as never,
    schedules: {
      hasEnabledTargetFor: vi.fn(async () => counts.schedules),
    } as never,
    backgroundRuns: {
      list: vi.fn(async () => Array.from({ length: counts.runs }, () => ({}))),
    },
    countSessionTerminals: vi.fn(() => counts.terminals),
    ...overrides,
  };
  return { deps, counts };
}

describe('createArchiveLookups (PROP-154 Ф1)', () => {
  it('четыре сессионных lookup-функции читают порты и счётчик терминалов', async () => {
    const { deps, counts } = makeDeps();
    const lookups = createArchiveLookups(deps);

    counts.timers = 2;
    counts.schedules = true;
    counts.runs = 3;
    counts.terminals = 1;

    expect(await lookups.countActiveTimers('s1')).toBe(2);
    expect(await lookups.hasEnabledScheduleFor('s1')).toBe(true);
    expect(await lookups.countRunningRuns('s1')).toBe(3);
    expect(await lookups.countLiveTerminals('s1')).toBe(1);

    // Параметры проброшены в порты как есть (filter прогонов — «running»).
    expect(deps.timers.countActive).toHaveBeenCalledWith('s1');
    expect(deps.schedules.hasEnabledTargetFor).toHaveBeenCalledWith('s1');
    expect(deps.backgroundRuns.list).toHaveBeenCalledWith({ sessionId: 's1', status: 'running' });
  });

  it('preflight сессии собирает по одному блокеру на класс с count', async () => {
    const { deps, counts } = makeDeps();
    counts.timers = 2;
    counts.runs = 1;
    const blockers = await sessionArchiveBlockers('s1', createArchiveLookups(deps));
    expect(blockers.map((b) => [b.kind, b.count])).toEqual([['timer', 2], ['process', 1]]);
  });

  it('проектный вариант получает listSessions/listSchedules и агрегирует по классам', async () => {
    const sessions: Session[] = [
      { id: 's1' } as Session,
      { id: 's2' } as Session,
      { id: 's-archived', archivedAt: '2026-01-01T00:00:00.000Z' } as Session,
    ];
    const schedules: Schedule[] = [];
    const listSessions = vi.fn(async () => sessions);
    const listSchedules = vi.fn(async () => schedules);
    const { deps, counts } = makeDeps({ listSessions, listSchedules });
    counts.timers = 1;

    // Проектный набор — отдельная фабрика: `listSessions`/`listSchedules`
    // обязательны (без них агрегация по сессиям проекта невозможна).
    const lookups = createProjectArchiveLookups({ ...deps, listSessions, listSchedules });
    const blockers = await projectArchiveBlockers('p1', lookups);

    // Две активные сессии × 1 активный таймер = один блокер класса с count 2
    // (архивная сессия не считается — её гасит не этот каскад; обоснование —
    // в `projectArchiveBlockers`).
    expect(blockers).toEqual([
      { kind: 'timer', count: 2, reason: expect.any(String) },
    ]);
    expect(listSessions).toHaveBeenCalledWith({ projectId: 'p1' });
  });
});

/**
 * `disableProjectBindings` — набор сессий проекта для распознавания привязок.
 *
 * Дефект (тот же класс, что у сборки каналов событий): список брался без
 * `includeArchived`, поэтому расписание с target на **архивную** сессию проекта
 * не опознавалось как привязка проекта и оставалось включённым после архивации —
 * оно продолжало срабатывать в read-only сессию (инвариант 37).
 */
describe('disableProjectBindings включает архивные сессии проекта', () => {
  it('гасит расписание с target на архивную сессию и таймеры проекта', async () => {
    const active = { id: 's1' } as Session;
    const archived = { id: 's-archived', archivedAt: '2026-01-01T00:00:00.000Z' } as Session;
    const schedules: Schedule[] = [
      // Цель — активная сессия проекта.
      { id: 'sch-active', projectId: 'p1', enabled: true, target: { sessionId: active.id } } as Schedule,
      // Цель — **архивная** сессия проекта (сессия погашена раньше, расписание
      // осталось включённым) — именно этот случай терялся без includeArchived.
      { id: 'sch-archived', projectId: 'p1', enabled: true, target: { sessionId: archived.id } } as Schedule,
      // Чужой проект — не трогаем.
      { id: 'sch-foreign', projectId: 'p2', enabled: true, target: { sessionId: 'x' } } as Schedule,
    ];
    const listSessions = vi.fn(async () => [active, archived]);
    const listSchedules = vi.fn(async () => schedules);
    const lookups = createProjectArchiveLookups({
      ...makeDeps({ listSessions, listSchedules }).deps,
      listSessions,
      listSchedules,
    });

    const timers = {
      list: vi.fn(async () => [{ id: 'tmr-1' }]),
      update: vi.fn(async () => true),
    } as unknown as TimerRepository;
    const scheduleRepo = {
      update: vi.fn(async () => true),
    } as unknown as ScheduleRepository;

    const result = await disableProjectBindings('p1', lookups, {
      timers,
      schedules: scheduleRepo,
    });

    // Сессии запрошены вместе с архивными — иначе `sch-archived` не опознаётся.
    expect(listSessions).toHaveBeenCalledWith({ projectId: 'p1' }, { includeArchived: true });
    expect(result).toEqual({ timers: 1, schedules: 2 });
    expect(scheduleRepo.update).toHaveBeenCalledTimes(2);
    expect(scheduleRepo.update).toHaveBeenCalledWith('sch-archived', { enabled: false });
    expect(scheduleRepo.update).not.toHaveBeenCalledWith('sch-foreign', { enabled: false });
  });
});
