/**
 * ADR-155 п. 6: **применение** плана boot-восстановления — один шов на оба
 * boot-контура (`server/app/deps.ts` в core и `backend/app/deps.ts`).
 *
 * Почему отдельный модуль: раньше блок применения был скопирован в двух точках
 * сборки, и семантика расходилась (одна точка читала сессию целиком, другая —
 * метаданные). Теперь планировщик (`recovery-boot.ts`) — чистая функция,
 * применение — этот модуль, а boot-контуры передают только колбэки своего
 * окружения (очередь, info-блок, отказ по бюджету). Заодно применение стало
 * покрываемым юнит-тестом без подъёма приложения.
 *
 * Дерево от корня (ADR-155 п. 6):
 *  - `resume-main` — сначала `replayOpenTaskCalls` (дети оживают как завершение
 *    **своих** вызовов у родителя), затем прежний путь продолжения хода;
 *    последняя запись остановки этого хода помечается `superseded_by_resume`
 *    (ход продолжен — это больше не финальная ошибка, ADR-150);
 *  - `replay-by-parent` — ничего не делаем: ребёнка доиграет родитель;
 *  - `repair-only` — закрыть открытые вызовы ребёнка tombstone'ами и записать
 *    остановку (`restart`), прогон **не** запускать;
 *  - `deny` — прежний след отказа по бюджету (`orphaned`).
 *
 * Двойных доигрываний не бывает по двум причинам: (1) ребёнок с открытым
 * вызовом родителя вообще не запускается сам (`replay-by-parent`), (2) и
 * закрытие вызовов, и доигрывание идемпотентны — после первой записи
 * `tool`-результата вызов в хвосте истории больше не «открыт».
 */
import type { Message, Session } from '@itphx/synth-shared';
import type { EventBus } from '../events/bus.js';
import { appendStopRecord, markLastStopRecordSuperseded } from '../engine/stop-record.js';
import { closeOpenToolCalls, findOpenToolCalls } from '../engine/orchestrator/turn-repair.js';
import type { SessionManager } from './manager.js';
import { recordRecoveryAttempt } from './recovery.js';
import type { BootRecoveryPlan, BootRecoverySession } from './recovery-boot.js';

/**
 * Итог доигрывания открытых `task`-вызовов (`orchestrator.replayOpenTaskCalls`).
 *
 * Объявлен здесь, чтобы boot-контур зависел от контракта, а не от класса
 * оркестратора: тесту применения достаточно мока с этими счётчиками.
 */
export interface ReplayOpenTaskCallsResult {
  resumed: number;
  failed: number;
  tombstoned: number;
}

/** Зависимости применения плана — то, что умеет конкретный boot-контур. */
export interface BootRecoveryApplyDeps {
  /** Менеджер сессий — точечные записи ремонта и остановки (ADR-144). */
  sessionManager: SessionManager;
  /** Шина сессии — события записей (инвариант 27). Не задана — без событий. */
  eventBus?: EventBus;
  /** Доигрывание открытых `task`-вызовов — `orchestrator.replayOpenTaskCalls`. */
  replayOpenTaskCalls: (sessionId: string) => Promise<ReplayOpenTaskCallsResult>;
  /** Info-блок «ход продолжен после рестарта» (роль INFO, в контекст не идёт). */
  addRestartResumedNotice: (sessionId: string, streamId: string | undefined) => Promise<void>;
  /** Продолжение основной сессии — процессор очереди с resume-сообщением. */
  resumeMain: (sessionId: string, resumeMessage: Message) => void;
  /** След отказа по бюджету: `orphaned`, дедуп по `dedupeKey` (ADR-150). */
  recordRecoveryDenied: (sessionId: string, reason: string, dedupeKey: string) => Promise<void>;
  /** Диагностика (у boot-контуров — `console.warn`). */
  warn?: (message: string) => void;
}

/** Вход применения: решение плана + контекст прерванного хода. */
export interface BootRecoveryApplyParams {
  sessionId: string;
  plan: BootRecoveryPlan;
  /** Resume-сообщение прерванного хода (есть — ход продолжается). */
  resumeMessage?: Message;
  /** `streamId` прерванного хода — дедуп info-блока и стоп-записи. */
  streamId?: string;
  /** `turnId` прерванного хода — метаданные стоп-записи (ADR-150). */
  turnId?: string;
  deps: BootRecoveryApplyDeps;
}

/**
 * Вход планировщика для **одной** сессии: метаданные + открытые вызовы родителя.
 *
 * История сессии не читается (ADR-148): планировщику нужны `parentId`/
 * `sessionOrigin`/`parentCallId`/`status.recovery`. Открытые вызовы родителя
 * читаются **только** ребёнку с durable-связкой: без `parentCallId` сопоставлять
 * нечего, а чтение всей истории родителя — дорогая операция на boot.
 *
 * Ошибка хранилища не роняет boot: сессия считается «без дополнительных
 * сведений» — планировщик даст `repair-only` (безопасный исход: история станет
 * валидной, прогон не запустится).
 */
export async function buildBootRecoveryInput(params: {
  sessionManager: SessionManager;
  sessionId: string;
  /** Диагностика (у boot-контуров — `console.warn`). */
  warn?: (message: string) => void;
}): Promise<BootRecoverySession> {
  const { sessionManager, sessionId } = params;
  const warn = params.warn ?? (() => {});

  let meta: Session | null = null;
  try {
    meta = await sessionManager.getSessionMeta(sessionId);
  } catch (err) {
    warn(`[sessions] метаданные ${sessionId} не прочитаны: ${err instanceof Error ? err.message : String(err)}`);
    return { id: sessionId };
  }
  if (!meta) return { id: sessionId };

  const parentCallId = meta.parentCallId?.trim();
  let parentOpenCalls: string[] | undefined;
  if (meta.parentId && parentCallId) {
    parentOpenCalls = (await findOpenToolCalls(sessionManager, meta.parentId)).map((call) => call.id);
  }

  return {
    id: sessionId,
    ...(meta.parentId ? { parentId: meta.parentId } : {}),
    ...(meta.sessionOrigin ? { sessionOrigin: meta.sessionOrigin } : {}),
    ...(parentCallId ? { parentCallId } : {}),
    ...(parentOpenCalls ? { parentOpenCalls } : {}),
    ...(meta.status.recovery ? { recovery: meta.status.recovery } : {}),
  };
}

/** Ключ дедупликации служебных записей восстановления — на один прерванный ход. */
function recoveryDedupeKey(params: { turnId?: string; sessionId: string }): string {
  return `recovery:${params.turnId ?? params.sessionId}`;
}

/**
 * Применить решение плана к одной сессии.
 *
 * Вызывающий boot-контур держит `try/catch` вокруг одной сессии (сбой одной
 * сессии не должен ломать старт инстанса), поэтому здесь перехватываются только
 * те сбои, после которых остальная часть решения всё равно полезна (ремонт
 * истории перед стоп-записью, доигрывание перед продолжением хода).
 */
export async function applyBootRecoveryPlan(params: BootRecoveryApplyParams): Promise<void> {
  const { sessionId, plan, deps } = params;
  const warn = deps.warn ?? (() => {});
  const dedupeKey = recoveryDedupeKey({ turnId: params.turnId, sessionId });

  if (plan.action === 'deny') {
    // Бюджет исчерпан: ход терминализируется, след — в истории.
    await deps.recordRecoveryDenied(sessionId, plan.reason, dedupeKey);
    return;
  }

  if (plan.action === 'replay-by-parent') {
    // Ребёнка доиграет родитель (дерево от корня): своего прогона у ребёнка быть
    // не должно — два прогона конкурировали бы за одну историю, а маркер
    // активности ребёнка UI показал бы как «работает сам по себе».
    return;
  }

  if (plan.action === 'repair-only') {
    // Сирота (вызов родителя закрыт или связка неизвестна): результат родителю
    // не нужен, автоподъёма нет. История ребёнка должна стать валидной, а след
    // прогона — durable: иначе модель увидит разрыв, а человек — «работающую»
    // сессию без активности.
    try {
      const repair = await closeOpenToolCalls({
        sessionManager: deps.sessionManager,
        ...(deps.eventBus ? { eventBus: deps.eventBus } : {}),
        sessionId,
      });
      if (repair.closed > 0) {
        warn(`[sessions] ${sessionId}: закрыто открытых вызовов без прогона — ${repair.closed}`);
      }
    } catch (err) {
      // Ремонт — страховка протокола, а не условие стоп-записи: её пишем ниже
      // (она сама повторит закрытие).
      warn(`[sessions] ${sessionId}: ремонт истории не выполнен: ${err instanceof Error ? err.message : String(err)}`);
    }
    await appendStopRecord({
      sessionManager: deps.sessionManager,
      ...(deps.eventBus ? { eventBus: deps.eventBus } : {}),
      sessionId,
      input: {
        reason: 'restart',
        ...(params.turnId ? { turnId: params.turnId } : {}),
        ...(params.streamId ? { streamId: params.streamId } : {}),
      },
      dedupeKey,
    });
    return;
  }

  // resume-main: дерево от корня — сначала доигрываем детей как открытые вызовы
  // родителя, затем продолжаем собственный ход (прежний путь).
  try {
    const replayed = await deps.replayOpenTaskCalls(sessionId);
    if (replayed.resumed + replayed.failed + replayed.tombstoned > 0) {
      warn(
        `[sessions] ${sessionId}: доиграно вызовов — resumed ${replayed.resumed}, `
          + `failed ${replayed.failed}, tombstone ${replayed.tombstoned}`,
      );
    }
  } catch (err) {
    // Сбой доигрывания не отменяет продолжение хода: защитный слой на отправке
    // (`repairToolPairing`) не даст уйти повреждённой истории провайдеру.
    warn(`[sessions] ${sessionId}: доигрывание открытых вызовов не выполнено: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Продолжать нечего (прерванный ход не имеет in-flight реплики) — но открытые
  // вызовы уже закрыты, история валидна.
  if (!params.resumeMessage) return;

  await recordRecoveryAttempt(deps.sessionManager, sessionId);
  // Автопродолжение: info-блок в истории (в LLM-контекст не попадает —
  // роль INFO исключена из промпта) и resume-сообщение процессору.
  await deps.addRestartResumedNotice(sessionId, params.streamId);
  // Ход продолжен автоматически — прежняя запись остановки перестаёт быть
  // финальной ошибкой: в ленте рядом с «Работа восстановлена после рестарта»
  // висела красная карточка «Остановлено: ошибка провайдера» (сам факт
  // остановки остаётся durable, ADR-150). Best-effort: пометка не должна
  // отменять уже принятое решение о продолжении хода.
  try {
    await markLastStopRecordSuperseded({
      sessionManager: deps.sessionManager,
      ...(deps.eventBus ? { eventBus: deps.eventBus } : {}),
      sessionId,
      ...(params.turnId ? { turnId: params.turnId } : {}),
      ...(params.streamId ? { streamId: params.streamId } : {}),
      resumedMessageId: params.resumeMessage.id,
    });
  } catch (err) {
    warn(`[sessions] ${sessionId}: пометка продолженной остановки не поставлена: ${err instanceof Error ? err.message : String(err)}`);
  }
  deps.resumeMain(sessionId, params.resumeMessage);
}
