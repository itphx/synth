import type { Schedule, ScheduleJob, ScheduleJobTrigger } from '@itphx/synth-shared';
import { generateId } from '@itphx/synth-shared';
import type { EventIngress } from '../events/ingest.js';
import type { HookBus } from '../hooks/hook-bus.js';
import type { SchedulerJobMetrics } from '../../metrics/collectors/scheduler.js';
import type { ScheduleRepository } from '../../storage/ports/schedule-repository.js';
import type { JobRepository } from '../../storage/ports/job-repository.js';
import { AlwaysLeader } from './leader.js';
import type { SchedulerLeader } from './leader.js';
import { nextRunAt } from './schedule-time.js';

export interface SchedulerServiceDeps {
  scheduleStore: ScheduleRepository;
  ingress: EventIngress;
  /** История срабатываний (ADR-051); без неё Job не пишутся. */
  jobStore?: JobRepository;
  /** Период тика, мс. По умолчанию 60 000. */
  tickMs?: number;
  /** TTL ephemeral-сессий по умолчанию (когда target его не задаёт). */
  defaultEphemeralTtl?: string;
  /** Дефолт catch-up расписаний (`skip`/`once`). По умолчанию `skip`. */
  catchUp?: 'skip' | 'once';
  /** Срок хранения Job-истории, дни. По умолчанию 30. */
  jobRetentionDays?: number;
  /**
   * ADR-051/ADR-089: лидер-владелец тикера. По умолчанию `AlwaysLeader`
   * (single-process). Иначе — `LeaderCoordinator` (ретрай + heartbeat): тикер
   * стартует всегда, но работу выполняет только текущий лидер.
   */
  leader?: SchedulerLeader;
  /** Источник времени (для тестов). */
  now?: () => Date;
  /** ADR-094: колбэк метрик завершённых Job (`ok`/`error`/`skipped`). */
  onJob?: SchedulerJobMetrics;
  /**
   * ADR-030 (Ф0 ADR-090): hook-шина для эмита `schedule_fired` (async).
   * Не задана — хук не эмитится.
   */
  hooks?: HookBus;
  /**
   * ADR-101: запуск прогона пайплайна для `target.mode === 'pipeline'`.
   *
   * Прямой путь: событие в Router **не** публикуется, шедулер сам запускает
   * прогон и возвращает его id. Не задан — цель `pipeline` недоступна: Job
   * помечается ошибкой (`reason:'pipeline_unavailable'`).
   */
  runPipeline?: (input: {
    projectId: string;
    pipelineId: string;
    version?: number;
    payload: Record<string, unknown>;
    dedupKey: string;
  }) => Promise<{ runId: string }>;
}

/** Дефолтный период тика, если `tickMs` не задан. */
export const DEFAULT_SCHEDULER_TICK_MS = 60_000;

/** Дефолтный срок хранения Job-истории, дни. */
export const DEFAULT_JOB_RETENTION_DAYS = 30;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * ADR-051 / ADR-089: cron/interval-планировщик с Job-историей и catch-up.
 *
 * Не создаёт сессии сам: срабатывание публикует событие `{source:'cron',
 * type:'schedule_fired', payload:{scheduleId, name, text, ...}}` через
 * `EventIngress`; маршрутизацию выполняет `EventRouter` (`SchedulerRuleProvider`).
 *
 * Catch-up после простоя: на старте расписание с `nextRunAt` в прошлом либо
 * догоняется одним срабатыванием (`trigger:'catchup'`), либо помечается Job
 * `skipped` (`reason:'missed'`) с пересчётом `nextRunAt`. Ограничение наложения —
 * in-flight guard по `scheduleId` плюс флаг `_busy` на тик.
 */
export class SchedulerService {
  private _store: ScheduleRepository;
  private _ingress: EventIngress;
  private _jobStore?: JobRepository;
  private _tickMs: number;
  private _defaultEphemeralTtl: string;
  private _catchUp: 'skip' | 'once';
  private _jobRetentionDays: number;
  private _leader: SchedulerLeader;
  private _isLeader = false;
  /** Разовая инициализация лидера (prune + catch-up) уже выполнена. */
  private _initDone = false;
  private _now: () => Date;
  private _onJob?: SchedulerJobMetrics;
  private _hooks?: HookBus;
  private _runPipeline?: SchedulerServiceDeps['runPipeline'];
  private _timer?: ReturnType<typeof setInterval>;
  private _busy = false;
  /** Защита от параллельного запуска одного расписания. */
  private _inFlight = new Set<string>();

  constructor(deps: SchedulerServiceDeps) {
    this._store = deps.scheduleStore;
    this._ingress = deps.ingress;
    this._jobStore = deps.jobStore;
    this._tickMs = deps.tickMs ?? DEFAULT_SCHEDULER_TICK_MS;
    this._defaultEphemeralTtl = deps.defaultEphemeralTtl ?? '24h';
    this._catchUp = deps.catchUp ?? 'skip';
    this._jobRetentionDays = deps.jobRetentionDays ?? DEFAULT_JOB_RETENTION_DAYS;
    this._leader = deps.leader ?? new AlwaysLeader();
    this._now = deps.now ?? (() => new Date());
    this._onJob = deps.onJob;
    this._hooks = deps.hooks;
    this._runPipeline = deps.runPipeline;
  }

  /**
   * Запустить тикер (`unref`). Тикер создаётся **всегда**, независимо от
   * мгновенного результата выбора лидера (ADR-051, дополнение): в multi-replica
   * процесс может проиграть гонку за лок на старте (rolling update) и стать
   * лидером позже — ретрай и heartbeat ведёт `LeaderCoordinator`.
   *
   * Работу выполняет только тот, у кого лидерство есть (`tick`); тяжёлые шаги
   * (retention Job-истории, catch-up расписаний) — один раз при получении
   * лидерства (`_initDone`). Повторный вызов идемпотентен.
   */
  async start(): Promise<void> {
    if (this._timer) return;
    this._initDone = false;
    // Попытка стать лидером сразу — best-effort: у координатора это опрос (его
    // неудача не приговор), у «голого» лока — реальный захват.
    try {
      this._isLeader = await this._leader.acquire();
    } catch (err) {
      console.warn(`[scheduler] первая попытка стать лидером не удалась: ${errorMessage(err)}`);
    }

    this._timer = setInterval(() => {
      void this.tick();
    }, this._tickMs);
    this._timer.unref?.();

    // Немедленный тик: на single-process/file-локе лидерство уже есть, и первый
    // проход планирует расписания сразу (без ожидания периода тика).
    await this.tick();
  }

  /**
   * Остановить тикер. Лок лидерства **не** освобождается: его владелец —
   * `LeaderCoordinator` (он же отпускает его в своём `stop()`); `release()`
   * координатора для сервисов — no-op.
   */
  stop(): void {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = undefined;
    }
    this._isLeader = false;
  }

  /** Список расписаний (проксирует store; `nextRunAt` актуален). */
  async list(): Promise<Schedule[]> {
    return this._store.list();
  }

  /**
   * Один проход по расписаниям: срабатывают включённые, у которых `nextRunAt`
   * уже наступил. Публичный — для тестов. Ошибка одного расписания не роняет тик.
   */
  async tick(at?: Date): Promise<void> {
    if (this._busy) return;
    if (!this._refreshLeadership()) return;
    this._busy = true;
    try {
      // Heartbeat лидерства (best-effort): лок не должен протухнуть между тиками.
      // В multi-replica основной heartbeat ведёт `LeaderCoordinator`.
      await this._leader.touch();
      // Первый тик после получения лидерства — разовая инициализация: retention
      // Job-истории и catch-up расписаний (ровно один раз на период лидерства).
      if (!this._initDone) {
        this._initDone = true;
        await this._initOnce();
      }
      const now = at ?? this._now();
      const schedules = await this._store.list();
      for (const schedule of schedules) {
        if (!schedule.enabled) continue;
        if (!schedule.nextRunAt) {
          await this._ensureNextRun(schedule, now);
          continue;
        }
        const due = new Date(schedule.nextRunAt);
        if (Number.isNaN(due.getTime()) || due.getTime() > now.getTime()) continue;
        await this._runDue(schedule, now);
      }
    } finally {
      this._busy = false;
    }
  }

  /**
   * Принудительный запуск расписания (в т.ч. выключенного — force): ingest с
   * уникальным dedup-ключом, Job `trigger:'manual'`, обновление
   * `lastRunAt`/`nextRunAt`. Возвращает обновлённое расписание либо `null`.
   */
  async runNow(id: string, opts?: { force?: boolean }): Promise<Schedule | null> {
    const schedule = await this._store.get(id);
    if (!schedule) return null;

    const at = this._now();
    const force = opts?.force ?? true;
    const dedupKey = `cron:${schedule.id}:manual:${at.toISOString()}`;
    await this._dispatchSafe(schedule, at, dedupKey, 'manual', { force });
    return this._store.get(id);
  }

  /**
   * Пересчитывает `nextRunAt` расписания (create/update через API). Выключенное
   * расписание теряет `nextRunAt`.
   */
  async refreshNextRun(id: string): Promise<Schedule | null> {
    const schedule = await this._store.get(id);
    if (!schedule) return null;
    if (!schedule.enabled) return this._store.setNextRun(id, undefined);
    await this._ensureNextRun(schedule, this._now());
    return this._store.get(id);
  }

  /**
   * Синхронизирует локальный признак лидерства с источником истины
   * (`SchedulerLeader.isLeader`, если реализация его отдаёт — PG-лок, файловый
   * лок, координатор). Потеря лидерства снимает `_initDone`: после возврата
   * лидерства catch-up выполнится снова.
   */
  private _refreshLeadership(): boolean {
    if (this._leader.isLeader) this._isLeader = this._leader.isLeader();
    if (!this._isLeader && this._initDone) this._initDone = false;
    return this._isLeader;
  }

  /**
   * Разовая инициализация на период лидерства: retention Job-истории (best-effort)
   * и catch-up расписаний. Ошибка prune не роняет сервис.
   */
  private async _initOnce(): Promise<void> {
    const now = this._now();
    if (this._jobStore) {
      try {
        await this._jobStore.prune(this._jobRetentionDays);
      } catch (err) {
        console.warn(`[scheduler] prune Job-истории не удался: ${errorMessage(err)}`);
      }
    }

    const schedules = await this._store.list();
    for (const schedule of schedules) {
      if (!schedule.enabled) continue;
      await this._catchUpOnStart(schedule, now);
    }
  }

  /**
   * Catch-up на старте: расписание без `nextRunAt` — планируется; с `nextRunAt`
   * в будущем — оставляется как есть; с `nextRunAt` в прошлом — либо одно
   * догоняющее срабатывание, либо Job `skipped` (`missed`) + пересчёт.
   */
  private async _catchUpOnStart(schedule: Schedule, now: Date): Promise<void> {
    if (!schedule.nextRunAt) {
      await this._ensureNextRun(schedule, now);
      return;
    }

    const due = new Date(schedule.nextRunAt);
    if (Number.isNaN(due.getTime()) || due.getTime() > now.getTime()) return;

    const mode = schedule.catchUp ?? this._catchUp;
    if (mode === 'once') {
      const dedupKey = `cron:${schedule.id}:catchup:${now.toISOString()}`;
      await this._dispatchSafe(schedule, now, dedupKey, 'catchup');
      return;
    }

    await this._recordJob({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      trigger: 'catchup',
      status: 'skipped',
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      durationMs: 0,
      target: schedule.target,
      reason: 'missed',
    });
    await this._ensureNextRun(schedule, now);
  }

  /** Считает и сохраняет `nextRunAt`; ошибки конфигурации фиксируются как `error`. */
  private async _ensureNextRun(schedule: Schedule, from: Date): Promise<void> {
    try {
      const next = nextRunAt(schedule, from);
      await this._store.setNextRun(schedule.id, next.toISOString());
    } catch (err) {
      await this._store
        .markRun(schedule.id, {
          at: schedule.lastRunAt ?? from.toISOString(),
          status: 'error',
          error: errorMessage(err),
        })
        .catch(() => {});
      console.warn(`[scheduler] расписание "${schedule.id}" не запланировано: ${errorMessage(err)}`);
    }
  }

  /** Обрабатывает наступившее срабатывание; ошибки не выходят наружу. */
  private async _runDue(schedule: Schedule, at: Date): Promise<void> {
    const dedupKey = `cron:${schedule.id}:${at.toISOString().slice(0, 16)}`;
    await this._dispatchSafe(schedule, at, dedupKey, 'cron');
  }

  /**
   * Обёртка над `_dispatch`: при исключении пишет Job `status:'error'` и
   * фиксирует ошибку в расписании (не роняя тик).
   */
  private async _dispatchSafe(
    schedule: Schedule,
    at: Date,
    dedupKey: string,
    trigger: ScheduleJobTrigger,
    opts?: { force?: boolean },
  ): Promise<void> {
    const started = this._now();
    try {
      await this._dispatch(schedule, at, dedupKey, trigger, opts);
    } catch (err) {
      const error = errorMessage(err);
      const finished = this._now();
      await this._recordJob({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        status: 'error',
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: finished.getTime() - started.getTime(),
        target: schedule.target,
        dedupKey,
        error,
      }).catch(() => {});
      this._reportJob('error', finished.getTime() - started.getTime(), at, trigger, started);
      try {
        const next = nextRunAt(schedule, at);
        await this._store.markRun(schedule.id, {
          at: at.toISOString(),
          status: 'error',
          error,
          nextRunAt: next.toISOString(),
        });
      } catch {
        await this._store
          .markRun(schedule.id, { at: at.toISOString(), status: 'error', error })
          .catch(() => {});
      }
      console.warn(`[scheduler] запуск расписания "${schedule.id}" завершился ошибкой: ${error}`);
    }
  }

  /**
   * Публикует событие, пишет Job и фиксирует результат с новым `nextRunAt`.
   * Повторный запуск того же расписания, пока предыдущий не завершён, —
   * Job `skipped` (`reason:'busy'`) без публикации события.
   *
   * ADR-101: для цели `mode:'pipeline'` путь другой — событие в Router **не**
   * публикуется, вместо этого запускается прогон пайплайна (`_dispatchPipeline`).
   */
  private async _dispatch(
    schedule: Schedule,
    at: Date,
    dedupKey: string,
    trigger: ScheduleJobTrigger,
    opts?: { force?: boolean },
  ): Promise<void> {
    // PROP-141: инстансных автоматизаций нет — расписание без проекта не
    // срабатывает (Job `skipped`, причина `project_required`). Запись при этом
    // остаётся в реестре: её можно починить (указать проект).
    if (!schedule.projectId) {
      const atIso = at.toISOString();
      await this._recordJob({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        status: 'skipped',
        startedAt: atIso,
        finishedAt: atIso,
        durationMs: 0,
        target: schedule.target,
        dedupKey,
        reason: 'project_required',
      });
      return;
    }

    if (this._inFlight.has(schedule.id)) {
      const atIso = at.toISOString();
      await this._recordJob({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        status: 'skipped',
        startedAt: atIso,
        finishedAt: atIso,
        durationMs: 0,
        target: schedule.target,
        dedupKey,
        reason: 'busy',
      });
      return;
    }

    this._inFlight.add(schedule.id);
    const started = this._now();
    try {
      const payload: Record<string, unknown> = {
        scheduleId: schedule.id,
        name: schedule.name,
        ...(schedule.payload ?? {}),
        text: schedule.prompt ?? schedule.name,
      };
      if (opts?.force) payload.force = true;

      // ADR-030 (Ф0 ADR-090): `schedule_fired` — неблокирующий эмит **до**
      // публикации события: подписчики видят срабатывание раньше, чем Router
      // материализует доставку. Ошибки/таймауты обработчиков изолирует
      // `HookBus.emitAsync` (fire-and-forget), поэтому публикацию они не ломают.
      // Текст задания (`payload`/`prompt`) в хук не передаётся — только метаданные.
      if (this._hooks?.count('schedule_fired')) {
        this._hooks.emitAsync('schedule_fired', {
          scheduleId: schedule.id,
          name: schedule.name,
          target: schedule.target.mode,
          ...(schedule.cron ? { cron: schedule.cron } : {}),
          trigger,
        });
      }

      // ADR-101: цель `pipeline` — прямой запуск прогона (событие в Router не
      // публикуется, сессия не создаётся).
      if (schedule.target.mode === 'pipeline') {
        await this._dispatchPipeline(schedule, at, dedupKey, trigger, started);
        return;
      }

      const { decision, session } = await this._ingress.ingest({
        source: 'cron',
        type: 'schedule_fired',
        payload,
        identity: schedule.ownerId ? { principalId: schedule.ownerId } : {},
        dedupKey,
      });

      const finished = this._now();
      const dropped = decision.kind === 'drop';
      await this._recordJob({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        status: dropped ? 'skipped' : 'ok',
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: finished.getTime() - started.getTime(),
        target: schedule.target,
        dedupKey,
        decision: decision.kind,
        reason: dropped ? decision.reason : undefined,
        sessionId: session?.id,
      });
      this._reportJob(
        dropped ? 'skipped' : 'ok',
        finished.getTime() - started.getTime(),
        at,
        trigger,
        started,
      );

      await this._markScheduleRun(schedule, at, dropped ? 'skipped' : 'ok');
    } finally {
      this._inFlight.delete(schedule.id);
    }
  }

  /**
   * ADR-101: прямой запуск прогона пайплайна для цели `mode:'pipeline'`.
   *
   * Событие в Router **не** публикуется — прогон запускается шедулером. Payload
   * прогона: `scheduleId`/`name` + `schedule.payload` + `target.payload` (payload
   * цели приоритетнее). Результат — id прогона в Job-истории; сам прогон идёт
   * в фоне, его журнал — в прогоне пайплайна.
   *
   * Ошибка запуска (нет пайплайна/не опубликован/бросок runner'а) → Job
   * `status:'error'`; in-flight guard снимается в `finally` вызывающего `_dispatch`.
   */
  private async _dispatchPipeline(
    schedule: Schedule,
    at: Date,
    dedupKey: string,
    trigger: ScheduleJobTrigger,
    started: Date,
  ): Promise<void> {
    const target = schedule.target;
    if (target.mode !== 'pipeline') return;

    const payload: Record<string, unknown> = {
      scheduleId: schedule.id,
      name: schedule.name,
      ...(schedule.payload ?? {}),
      ...(target.payload ?? {}),
    };

    let outcome: {
      status: 'ok' | 'error';
      decision?: 'pipeline';
      pipelineId?: string;
      runId?: string;
      reason?: string;
      error?: string;
    };

    if (!this._runPipeline) {
      outcome = {
        status: 'error',
        reason: 'pipeline_unavailable',
        error:
          'Запуск пайплайна по расписанию недоступен: движок пайплайнов не подключён к планировщику',
      };
      console.warn(
        `[scheduler] расписание "${schedule.id}": ${outcome.error}`,
      );
    } else {
      try {
        const { runId } = await this._runPipeline({
          projectId: target.projectId,
          pipelineId: target.pipelineId,
          ...(target.version !== undefined ? { version: target.version } : {}),
          payload,
          dedupKey,
        });
        outcome = {
          status: 'ok',
          decision: 'pipeline',
          pipelineId: target.pipelineId,
          runId,
        };
      } catch (err) {
        const error = errorMessage(err);
        outcome = { status: 'error', error };
        console.warn(
          `[scheduler] запуск пайплайна "${target.pipelineId}" по расписанию "${schedule.id}" не удался: ${error}`,
        );
      }
    }

    const finished = this._now();
    await this._recordJob({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      trigger,
      status: outcome.status,
      startedAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      durationMs: finished.getTime() - started.getTime(),
      target: schedule.target,
      dedupKey,
      ...(outcome.decision ? { decision: outcome.decision } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.pipelineId ? { pipelineId: outcome.pipelineId } : {}),
      ...(outcome.runId ? { runId: outcome.runId } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    this._reportJob(outcome.status, finished.getTime() - started.getTime(), at, trigger, started);

    await this._markScheduleRun(schedule, at, outcome.status, outcome.error);
  }

  /**
   * Общий хвост срабатывания: пересчёт `nextRunAt` и фиксация статуса в
   * расписании (`markRun`). Ошибка расчёта/записи — как у обычного пути:
   * пробрасывается наружу (её ловит `_dispatchSafe`).
   */
  private async _markScheduleRun(
    schedule: Schedule,
    at: Date,
    status: ScheduleJob['status'],
    error?: string,
  ): Promise<void> {
    const next = nextRunAt(schedule, at);
    await this._store.markRun(schedule.id, {
      at: at.toISOString(),
      status,
      ...(error ? { error } : {}),
      nextRunAt: next.toISOString(),
    });
  }

  /** Дозапись Job в историю (`job_<uuid>`); без `jobStore` — no-op. */
  private async _recordJob(job: Omit<ScheduleJob, 'id'>): Promise<void> {
    if (!this._jobStore) return;
    try {
      await this._jobStore.append({ id: `job_${generateId()}`, ...job });
    } catch (err) {
      console.warn(`[scheduler] не удалось записать Job: ${errorMessage(err)}`);
    }
  }

  /**
   * ADR-094: метрики завершённого Job. Дрейф — только для `cron` (разница между
   * фактическим стартом и плановым временем); `manual`/`catchup` дрейфа не имеют.
   * Ошибки колбэка не влияют на планировщик.
   */
  private _reportJob(
    status: ScheduleJob['status'],
    durationMs: number,
    at: Date,
    trigger: ScheduleJobTrigger,
    started: Date,
  ): void {
    if (!this._onJob) return;
    let driftSec: number | undefined;
    if (trigger === 'cron') {
      const value = (started.getTime() - at.getTime()) / 1000;
      if (Number.isFinite(value)) driftSec = value;
    }
    try {
      this._onJob({ status, durationMs, ...(driftSec !== undefined ? { driftSec } : {}) });
    } catch {
      // метрики не должны ломать запуск
    }
  }
}

/**
 * Создаёт и запускает `SchedulerService`; ошибки старта логируются и не
 * пробрасываются (сервис не должен ронять процесс).
 */
export function startScheduler(deps: SchedulerServiceDeps): SchedulerService {
  const service = new SchedulerService(deps);
  void service.start().catch((err) => {
    console.warn(`[scheduler] не удалось запустить: ${errorMessage(err)}`);
  });
  return service;
}
