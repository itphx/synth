/**
 * «Продолжить работу» — **один шов** на все входы восстановления.
 *
 * Решение владельца 2026-12-05: у человека есть ровно **два** действия —
 * «Продолжить» (работа должна идти дальше) и «Повторить» (повторить упавший
 * вызов/ход). Пока логика жила в роутах, они расходились: `recovery/retry`
 * продолжал упавший ход, но **не снимал** маркер остановки очереди (жёлтый
 * баннер продолжал висеть с «Продолжить»), а `queue/resume` снимал маркер, но
 * запускал **очередь**, оставляя упавший ход без ответа. Человек видел два
 * баннера, нажимал любую кнопку и получал разные последствия.
 *
 * Теперь вход один (`continueWork`) с намерением (`intent`), а роуты
 * (`POST /queue/:id/resume`, `POST /sessions/:id/recovery/retry`,
 * `POST /sessions/:id/resume-subagent`) — **тонкие адаптеры** транспорта:
 * проверки доступа, гибридный форвард, разбор тела и коды ответа. Правила
 * ниже — единственная их копия; в роутах своих веток нет.
 *
 * ## Правила (по порядку)
 *
 * **Дочерняя сессия** (`parentId` задан) — прогон ведёт цикл саб-агента:
 *   1. последний ход завершился **успешно** (`status.lastTurn.outcome ===
 *      'completed'`) → `nothing_to_resume`: продолжения не существует, новый
 *      прогон ребёнка — токены и побочные эффекты без эффекта для человека
 *      (решение владельца; см. `subagentHasNothingToResume`);
 *   2. `retry` — сброс бюджета автовосстановления (`resetRecoveryState`):
 *      явная просьба человека начинает отсчёт заново (ADR-149);
 *   3. возобновление прогона — `startSubagentResume` (валидация, блокировка,
 *      маркер/указания, итог в родителя) → `child_started`.
 *
 * **Основная сессия** — прогон ведёт процессор очереди:
 *   1. `retry` — сброс бюджета восстановления **и** доигрывание открытых
 *      `task`-вызовов (ADR-155 п. 4/6): итог ребёнка пишется результатом своего
 *      вызова, а не отдельной записью в родителя. Идемпотентно, сбой доигрывания
 *      продолжение не отменяет;
 *   2. снять маркер осознанной остановки очереди (`queueStopped`) — это явное
 *      действие человека; сводка публикуется сразу (инвариант 27 — маркер виден
 *      в дереве);
 *   3. незавершённый in-flight ход (сообщение уже в истории) → продолжаем его
 *      как resume, иначе сообщение материализуется повторно;
 *   4. терминально упавший ход → продолжаем **тот же** ход с точки обрыва
 *      (шаги и их tool-результаты остаются в контексте, второй реплики нет);
 *   5. иначе — обычный запуск процессора очереди (`queued`);
 *   6. продолжать нечего — `nothing_to_resume`.
 *
 * Занятость сессии проверяет вызывающий (`409 LOCKED` у `retry`) либо снимает
 * лок (`forceReleaseLock` у `continue`) — это разные намерения человека, и
 * решение принимается на границе, а не здесь. Для дочерней сессии блокировку и
 * валидацию делает `startSubagentResume`.
 */
import type { Session } from '@itphx/synth-shared';
import { isSubagentChildSession } from '@itphx/synth-shared';
import type { SessionManager } from './manager.js';
import type { QueueProcessorManager, ProcessMessageFn } from '../queue/processor.js';
import type { EventBus } from '../events/bus.js';
import { publishSessionSummary } from './session-events.js';
import { resetRecoveryState } from './recovery.js';
import { subagentHasNothingToResume } from '../engine/tools/task/resume-target.js';
import type { ReplayOpenTaskCallsResult } from './recovery-boot-apply.js';
import { warning } from '../logger.js';

/** Намерение входа восстановления: «Продолжить» | «Повторить». */
export type WorkResumeIntent = 'continue' | 'retry';

/**
 * Новые указания продолжаемому ребёнку (ADR-149): текст реплики и, при
 * необходимости, новая пара прогона. Разбор тела — на транспорте.
 */
export interface SubagentContinuationBody {
  prompt?: string;
  model?: string;
  provider?: string;
}

/** Зависимости шва «продолжить работу». */
export interface ContinueWorkDeps {
  sessionManager: SessionManager;
  queueManager: QueueProcessorManager;
  eventBus: EventBus;
  processMessage: ProcessMessageFn;
  /**
   * Внутренний вход возобновления дочерней сессии — `orchestrator.startSubagentResume`.
   * Единственная точка запуска прогона ребёнка: валидация (`NOT_FOUND`/
   * `NO_PARENT`/`LOCKED`), блокировка и `currentStream` — внутри неё.
   *
   * Не задан (lightweight-стенды без оркестратора) — дочерняя сессия через
   * этот вход не продолжается (fail-closed `nothing_to_resume`).
   */
  startSubagentResume?: (
    sessionId: string,
    opts?: SubagentContinuationBody,
  ) => Promise<{ child_session_id: string; stream_id: string }>;
  /**
   * Внутренний вход доигрывания открытых `task`-вызовов —
   * `orchestrator.replayOpenTaskCalls` (ADR-155 п. 4/6). Не задан — шаг
   * доигрывания пропускается (продолжение всё равно выполняется).
   */
  replayOpenTaskCalls?: (sessionId: string) => Promise<ReplayOpenTaskCallsResult>;
}

/** Исход «продолжить работу» — то, что роуты отдают клиенту. */
export type ContinueWorkResult =
  | { status: 'resumed'; streamId: string | null }
  | { status: 'retried'; messageId: string | null; streamId: string | null }
  | { status: 'queued' }
  /** Дочерняя сессия: прогон ребёнка возобновлён (`startSubagentResume`). */
  | { status: 'child_started'; childSessionId: string; streamId: string }
  | { status: 'nothing_to_resume' };

/** Опции шва: намерение и (только для ребёнка) новые указания. */
export interface ContinueWorkOptions {
  /**
   * `continue` — «Продолжить» (работа должна идти дальше; снимает остановку
   * очереди, бюджет **не** сбрасывает), `retry` — «Повторить» (повтор упавшего
   * вызова/хода: сброс бюджета + доигрывание открытых вызовов).
   */
  intent?: WorkResumeIntent;
  /** Новые указания ребёнку (`intent: 'continue'`, дочерняя сессия). */
  continuation?: SubagentContinuationBody;
}

/**
 * Продолжить работу сессии: дочерняя — прогон ребёнка, основная — ход/очередь.
 *
 * Идемпотентно по смыслу: повторный вызов при уже идущем ходе ничего не ломает
 * (вызывающий отсекает занятую сессию до вызова — `409 LOCKED`, либо снимает
 * лок у `continue`). Сессия не найдена — `nothing_to_resume` (роут отвечает
 * `404` по своему чтению метаданных, здесь решение не дублируется).
 */
export async function continueWork(
  deps: ContinueWorkDeps,
  sessionId: string,
  opts: ContinueWorkOptions = {},
): Promise<ContinueWorkResult> {
  const { sessionManager } = deps;
  const intent = opts.intent ?? 'continue';

  const meta = await sessionManager.getSessionMeta(sessionId);
  if (!meta) return { status: 'nothing_to_resume' };

  if (isSubagentChildSession(meta)) {
    return continueChildSession(deps, meta, intent, opts.continuation);
  }
  return continueMainSession(deps, sessionId, intent);
}

/**
 * Дочерняя сессия: прогон возобновляет цикл саб-агента (`startSubagentResume`).
 *
 * Успешно завершённый последний ход продолжать нечем (`nothing_to_resume`) —
 * проверка стоит **до** сброса бюджета и запуска: новый прогон ребёнка это
 * расход токенов без эффекта для человека.
 */
async function continueChildSession(
  deps: ContinueWorkDeps,
  child: Session,
  intent: WorkResumeIntent,
  continuation: SubagentContinuationBody | undefined,
): Promise<ContinueWorkResult> {
  if (subagentHasNothingToResume(child.status?.lastTurn)) {
    return { status: 'nothing_to_resume' };
  }
  // Входа ребёнка нет (стенд без оркестратора) — fail-closed: продолжение
  // недоступно, а не «молча ничего не произошло».
  const startResume = deps.startSubagentResume;
  if (!startResume) return { status: 'nothing_to_resume' };
  // Сброс бюджета — только у явного повтора: «Продолжить» бюджет уважает
  // (иначе кнопка обходила бы предохранитель автовосстановления).
  if (intent === 'retry') {
    try {
      await resetRecoveryState(deps.sessionManager, child.id);
    } catch {
      // Сессия могла исчезнуть между чтением и сбросом — решение ниже по
      // фактическому состоянию (`startSubagentResume` ответит NOT_FOUND).
    }
  }
  const started = continuation && Object.keys(continuation).length > 0
    ? await startResume(child.id, continuation)
    : await startResume(child.id);
  return {
    status: 'child_started',
    childSessionId: started.child_session_id,
    streamId: started.stream_id,
  };
}

/** Основная сессия: снять остановку очереди и продолжить ход либо очередь. */
async function continueMainSession(
  deps: ContinueWorkDeps,
  sessionId: string,
  intent: WorkResumeIntent,
): Promise<ContinueWorkResult> {
  const { sessionManager, queueManager, eventBus, processMessage } = deps;

  // 1. Повтор: бюджет восстановления заново + доигрывание открытых вызовов.
  //    Порядок важен: доигрывание кладёт итоги детей результатами их вызовов,
  //    иначе «Повторить» на упавшем ходе оставил бы открытую пару tool-вызовов.
  if (intent === 'retry') {
    try {
      await resetRecoveryState(sessionManager, sessionId);
    } catch {
      // Сессия могла исчезнуть между чтением и сбросом — решение ниже по
      // фактическому состоянию (ошибка не должна ронять ручной повтор).
    }
    await replayOpenTaskCalls(deps, sessionId);
  }

  // 2. Явное действие человека снимает осознанную остановку очереди. Сводка —
  // сразу: `queue_stopped` виден в дереве (тон/точка), без неё клиент держал бы
  // «требуется действие» уже после возобновления.
  const cleared = await sessionManager.mutateMeta(sessionId, (meta) => {
    const changed = meta.status.queueStopped !== undefined;
    meta.status.queueStopped = undefined;
    meta.status.queueStoppedAt = undefined;
    return changed;
  }, { touchUpdatedAt: false });
  if (cleared.found && cleared.value) {
    await publishSessionSummary(eventBus, sessionManager, sessionId);
  }

  // 3. Незавершённый in-flight ход (сообщение уже в истории).
  const resume = await sessionManager.takePendingInFlight(sessionId);
  if (resume) {
    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
      resumeMessage: resume,
    });
    return {
      status: 'resumed',
      streamId: (resume.metadata?.stream_id as string | undefined) ?? null,
    };
  }

  // 4. Терминально упавший ход — продолжаем тот же ход с точки обрыва.
  const retried = await sessionManager.takeRetryableFailedTurn(sessionId);
  if (retried) {
    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage, {
      resumeMessage: retried,
    });
    return {
      status: 'retried',
      messageId: retried.id ?? null,
      streamId: (retried.metadata?.stream_id as string | undefined) ?? null,
    };
  }

  // 5. Очередь без активного хода — обычный запуск процессора.
  const fresh = await sessionManager.getSessionMeta(sessionId);
  if (fresh && fresh.pendingMessages.length > 0) {
    queueManager.createProcessor(sessionId, sessionManager, eventBus, processMessage);
    return { status: 'queued' };
  }

  return { status: 'nothing_to_resume' };
}

/**
 * Доигрывание открытых `task`-вызовов (ADR-155 п. 4/6) — часть «Повторить».
 *
 * Сбой доигрывания продолжение **не** отменяет: вызов безопасен на любом
 * исходе (закрытые вызовы в следующий раз не находятся), а отказ по одному
 * ребёнку не должен оставлять человека без кнопки продолжения.
 */
async function replayOpenTaskCalls(
  deps: ContinueWorkDeps,
  sessionId: string,
): Promise<void> {
  const replay = deps.replayOpenTaskCalls;
  if (!replay) return;
  try {
    const replayed = await replay(sessionId);
    if (replayed.resumed + replayed.failed + replayed.tombstoned > 0) {
      warning(
        'SESSIONS',
        `recovery/retry ${sessionId}: доиграно вызовов — resumed ${replayed.resumed}, `
          + `failed ${replayed.failed}, tombstone ${replayed.tombstoned}`,
      );
    }
  } catch (err) {
    warning(
      'SESSIONS',
      `recovery/retry ${sessionId}: доигрывание открытых вызовов не выполнено: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
