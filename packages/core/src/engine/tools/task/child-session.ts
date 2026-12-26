/**
 * Дочерняя сессия саб-агента: публикация сообщений/событий и её жизненный цикл
 * (финализация, запись сообщений, накопление usage, metadata финального ответа).
 *
 * ADR-095 (шаг 5): вынесено из `task.ts` без изменения поведения.
 */
import type {
  EventType,
  Message,
  Session,
  SessionMeta,
  SessionOrigin,
  TokenUsage,
  TurnStatus,
} from '@itphx/synth-shared';
import type { EventBus } from '../../../events/bus.js';
import { serializeMessage, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../../../server/serialize.js';
import { computeCacheHitRate, computeUsageCost } from '../../../providers/usage.js';
import type { SessionManager } from '../../../sessions/manager.js';
import type { AssistantMessageStatus } from '../../orchestrator.js';
import { lastTurnOutcomeFor, recordLastTurn } from '../../orchestrator/last-turn.js';
import { publishTurnFinished } from '../../orchestrator/turn-events.js';
import type { TaskExtra } from './types.js';

/**
 * Предел обхода цепочки саб-агентов (защита от длинных/циклических цепочек).
 */
const MAX_SESSION_DEPTH_WALK = 64;

/**
 * Снимок метаданных (`mutateMeta`) → объект `Session` с пустыми child-наборами.
 * Нужен только сериализации события `child.session.updated` (id/настройки):
 * история ребёнка в шину не выкладывается — её везут `message.added`.
 */
function sessionFromMeta(meta: SessionMeta): Session {
  return {
    ...meta,
    messages: [],
    pendingMessages: [],
    checkpoints: [],
    references: [],
    stickyNotes: [],
  };
}

/**
 * Глубина сессии в дереве саб-агентов (`agents.subagentDepth`).
 *
 * Считается число **подряд идущих** сессий с `sessionOrigin === 'subagent'` по
 * цепочке `parentId` вверх, начиная с самой сессии: корневая (или
 * пользовательский форк — `sessionOrigin: 'fork'`, корень своей ветки) — 0,
 * её саб-агент — 1, внук-саб-агент — 2 и т. д. Обход останавливается на первом
 * не-сабагенте: форк/пользовательская сессия глубину не увеличивает, даже
 * если у неё есть `parentId`. Циклы (`parentId` на самого себя) и повторы
 * отсекаются множеством посещённых id, а предел обхода ограничен
 * `MAX_SESSION_DEPTH_WALK`.
 *
 * Нет `sessionManager`/сессии/метаданных — глубина 0 (отказ не блокирует).
 */
export async function resolveSessionDepth(
  sessionManager: SessionManager | undefined,
  sessionId: string | undefined,
): Promise<number> {
  if (!sessionManager || !sessionId) return 0;
  let depth = 0;
  let currentId: string | undefined = sessionId;
  const visited = new Set<string>();
  while (currentId && depth < MAX_SESSION_DEPTH_WALK && !visited.has(currentId)) {
    visited.add(currentId);
    let meta: SessionMeta | null | undefined;
    try {
      // ADR-148: для глубины нужны только `parentId`/`sessionOrigin` — метаданные.
      meta = await sessionManager.getSessionMeta(currentId);
    } catch {
      // Сессия недоступна — глубина неизвестна (считаем корневой).
      break;
    }
    // Цепочка саб-агентов кончилась: сессия не саб-агент (корень/форк/пользовательская).
    if (!meta || meta.sessionOrigin !== 'subagent') break;
    depth += 1;
    currentId = meta.parentId;
  }
  return depth;
}

/**
 * Ссылка на дочернюю сессию, найденную по своему tool-вызову (ADR-155 п. 5).
 * Только то, что нужно восстановлению хода и диагностике: id, название и
 * происхождение (`subagent`/`fork`); истории здесь нет.
 */
export interface ChildSessionByCallId {
  id: string;
  title?: string;
  sessionOrigin?: SessionOrigin;
}

/**
 * Найти дочернюю сессию, созданную конкретным вызовом `task` (ADR-155 п. 5).
 *
 * Зачем: после рестарта инстанса открытый `assistant(tool_calls)` доигрывается
 * результатом **своего** ребёнка. `tool_call_id` живёт только в событиях
 * прогона, поэтому связка хранится в метаданных ребёнка (`Session.parentCallId`)
 * и читается здесь. По ней же UI строит бар саб-агента для незакрытого вызова.
 *
 * Реализация — широкий листинг детей родителя без истории (`listLight`) и
 * сравнение `parentCallId`: у одного родителя детей единицы, отдельный запрос
 * по колонке не нужен и не требует индекса (см. миграцию `052`).
 *
 * Путь **диагностический**: ошибка хранилища и отсутствие зависимостей дают
 * `null`, а не исключение — восстановление хода не должно падать из-за того,
 * что связку не удалось прочитать (в этом случае ребёнок считается неизвестным,
 * и вызов закрывается tombstone-результатом — ADR-155 п. 4).
 */
export async function findChildSessionByCallId(
  sessionManager: SessionManager | undefined,
  parentSessionId: string | undefined,
  callId: string | undefined,
): Promise<ChildSessionByCallId | null> {
  const wantCallId = callId?.trim() ?? '';
  if (!sessionManager || !parentSessionId || wantCallId === '') return null;
  try {
    const children = await sessionManager.getChildren(parentSessionId, { light: true });
    const found = children.find((child) => child.parentCallId === wantCallId);
    if (!found) return null;
    return {
      id: found.id,
      ...(found.title ? { title: found.title } : {}),
      ...(found.sessionOrigin ? { sessionOrigin: found.sessionOrigin } : {}),
    };
  } catch {
    // Диагностический путь: недоступное хранилище = «ребёнок неизвестен».
    return null;
  }
}

export async function publishMessageAdded(
  eventBus: EventBus,
  parentSessionId: string,
  childSessionId: string,
  msg: Message,
  index: number,
  childSession?: Session,
): Promise<void> {
  const serialized = serializeMessage(msg, index);
  const payload = {
    session_id: childSessionId,
    message: serialized,
    index,
  };
  eventBus.publish(childSessionId, 'message.added', payload);
  eventBus.publish(parentSessionId, 'child.message.added', {
    ...payload,
    child_session_id: childSessionId,
  });
  if (childSession) {
    // Сводка, а не документ: потребителю события нужен только id ребёнка
    // (`extractChildSessionId` — авто-подписка хаба на канал дочерней сессии).
    // Историю везут `message.added`/`child.message.added` (ADR-118), поэтому
    // сюда идёт сводка (`SUMMARY_SERIALIZE_OPTS`), а в ADR-148 — и метаданные
    // без истории (`getSessionMeta`: child-таблицы не читаются).
    eventBus.publish(parentSessionId, 'child.session.updated', {
      session: serializeSession(childSession, SUMMARY_SERIALIZE_OPTS),
    });
  }
}

/**
 * ADR-148 (этап 1): дозапись сообщения **дочерней** сессии с публикацией своих
 * событий — единая точка для цикла саб-агента и resume-путей.
 *
 * Зачем отдельный шов: раньше каждый вызов `addMessage` возвращал полную сессию
 * и она же уезжала в `child.session.updated`. Теперь историю не читаем вовсе:
 * сообщение с выданными портом `seq`/`ord` возвращает `appendMessage`, а
 * сводку для события — `getSessionMeta` (`loadLight`, без child-таблиц).
 * Позиция записи — `seq - 1`: `seq` позиционный (`1..n`, поэтому индекс
 * 0-based = `seq - 1`).
 */
export async function appendChildMessage(
  sessionManager: SessionManager,
  eventBus: EventBus | undefined,
  parentSessionId: string,
  childSessionId: string,
  msg: Message,
): Promise<{ message: Message; index: number }> {
  const saved = await sessionManager.appendMessage(childSessionId, msg);
  const index = Math.max(0, saved.seq - 1);
  if (eventBus) {
    // Сессии нет между записью и чтением сводки (гонка с удалением) — событие
    // без `session` уйдёт всё равно: `message.added`/`child.message.added`
    // самодостаточны.
    const meta = await sessionManager.getSessionMeta(childSessionId);
    await publishMessageAdded(eventBus, parentSessionId, childSessionId, saved, index, meta ?? undefined);
  }
  return { message: saved, index };
}

export interface ChildSessionLifecycleOptions {
  /** Дочерняя сессия (если есть) — в неё пишется история саб-агента. */
  childSessionId?: string;
  /** Сессия для child.*-событий (у task — родитель, у resume — родитель resumed-сессии). */
  parentSessionId: string;
  extra: TaskExtra;
  /**
   * Накопленный usage саб-агента — общий mutable-объект с циклом
   * (цикл мутирует его через `accumulateUsage`).
   */
  usage: TokenUsage;
  /** Модель саб-агента — меняется по ходу цикла (последний чанк провайдера). */
  getModel: () => string | undefined;
}

export interface ChildSessionLifecycle {
  /**
   * Финализация дочерней сессии: `updatedAt`, снятие маркера активного
   * прогона (`currentStream`) и терминальные события хода для UI.
   *
   * `status` — терминальный статус хода ребёнка (`turn.finished`, ADR-118):
   * обычное завершение — `completed`, ошибка провайдера — `error`, «Стоп» —
   * `cancelled`. По умолчанию — `completed`.
   */
  finalize(status?: TurnStatus): Promise<void>;
  /** Добавить сообщение в дочернюю сессию + опубликовать события. */
  addMessage(msg: Message): Promise<void>;  /** Session-счётчики usage дочерней сессии — ровно один раз на прогон. */
  commitUsage(): Promise<void>;
  /** Metadata финального assistant-сообщения (status/cost_usd/cost_breakdown). */
  buildAssistantMetadata(
    status: AssistantMessageStatus,
    extraMeta?: Record<string, unknown>,
    /**
     * ADR-102: расход **своего** сообщения/шага. Стоимость (`metadata.cost_*`)
     * считается от него, а не от накопленного `usage` прогона: у прогона из N
     * вызовов N сообщений, у каждого своя стоимость.
     */
    ownUsage?: TokenUsage,
  ): Record<string, unknown>;
}

/**
 * Жизненный цикл дочерней сессии. Вынесен фабрикой, потому что замыкается на
 * мутабельное состояние цикла саб-агента (`childSessionId`, накопленный
 * `subagentUsage`, текущая модель).
 */
export function createChildSessionLifecycle(opts: ChildSessionLifecycleOptions): ChildSessionLifecycle {
  const { childSessionId, parentSessionId, extra, usage, getModel } = opts;

  /**
   * `streamId` прогона: у blocking-прогона — родительский ход, у
   * переведённого в фон — собственный (поле `extra` мутируется при detach,
   * ADR-111 §detach). Маркер `currentStream` снимается только **свой**.
   */
  const ownStreamId = (): string => extra.streamId ?? '';

  // Финализация дочерней сессии: обновление updatedAt + события для UI.
  // Отдельного статусного поля «завершена/прервана» у сессии нет
  // (SessionStatus — только процессная блокировка blocked/blockedAt),
  // поэтому факт прерывания/ошибки фиксируется metadata-маркерами
  // в сообщениях истории дочерней сессии.
  const finalize = async (status: TurnStatus = 'completed'): Promise<void> => {
    if (!childSessionId || !extra.sessionManager) return;
    try {
      // Durable-исход хода ребёнка (`status.lastTurn`, ADR-118 §1) — **раньше**
      // снятия маркера и публикации: сводка `child.sessionupdated`
      // (`sessionFromMeta` ниже) должна нести уже новый исход, иначе клиент
      // видел бы «ход закончился успешно» без него.
      //
      // Зачем ребёнку тот же durable-исход, что основной сессии: карточка
      // саб-агента в родителе — **проекция** этого состояния, а не
      // исторического `tool_result` вызова `task` (`isError`/`attempts` в
      // `metadata.tool_results` никто не переписывает). Без записи карточка не
      // может отличить «сбой был и остался» от «сбой был, прогон продолжился и
      // завершился успешно». Запись — через единственный шов
      // `recordLastTurn` (точечная мутация меты, `touchUpdatedAt:false`; ошибка
      // хранилища ход не роняет).
      await recordLastTurn(extra.sessionManager, childSessionId, lastTurnOutcomeFor(status));
      // Точечная правка метаданных: `currentStream` снимается только свой
      // (ADR-118 §10), а `updatedAt` двигается всегда — паритет с прежним
      // `updatedAt = nowISO()` + `updateSession`. История не читается и не
      // перезаписывается (параллельные точки сообщений не теряются).
      const finalized = await extra.sessionManager.mutateMeta(childSessionId, (meta) => {
        if (meta.currentStream && meta.currentStream.streamId === ownStreamId()) {
          meta.currentStream = undefined;
        }
      });
      // Сессии нет — событий не публикуем (паритет с прежней веткой `else`).
      if (!finalized.found) return;

      if (extra.eventBus) {
        // ADR-118 §1/§4: терминальный статус хода ребёнка — открытая
        // дочерняя сессия гасит живой сегмент и индикатор «идёт»
        // (`turn.finished` закрывает все `streaming`-сегменты своего хода).
        publishTurnFinished(
          (type, data) => extra.eventBus!.publish(childSessionId, type as EventType, data),
          { turnId: childSessionId, status },
        );
        // ADR-070 §2.6: терминальное live-событие дочерней сессии. Дочерний
        // саб-агент не публикует stream.start/stream.done, а его live-статистика
        // идёт только stream.usage. Это событие гарантирует, что открытая
        // дочерняя сессия сбросит live-плейсхолдер после завершения работы
        // (сообщение ребёнка сохраняется отдельно, дубля не возникает).
        extra.eventBus.publish(childSessionId, 'stream.ended', {
          session_id: childSessionId,
          stream_id: extra.streamId,
        });
        extra.eventBus.publish(childSessionId, 'session.updated', {
          session_id: childSessionId,
        });
        extra.eventBus.publish(parentSessionId, 'child.session.updated', {
          // Снимок метаданных: событию нужны id/настройки (подписка хаба,
          // карточка прогона); история ребёнка в шину не выкладывается —
          // она приходит своими `message.added`.
          session: serializeSession(sessionFromMeta(finalized.session)),
        });
      }
    } catch {
      // не фатально
    }
  };

  /** Добавить сообщение в дочернюю сессию + опубликовать события. */
  const addMessage = async (msg: Message): Promise<void> => {
    if (!childSessionId || !extra.sessionManager) return;
    try {
      // ADR-148 (этап 1): история ребёнка не читается — сводка события берётся
      // метаданными (`appendChildMessage` → `appendMessage` + `getSessionMeta`).
      await appendChildMessage(
        extra.sessionManager,
        extra.eventBus,
        parentSessionId,
        childSessionId,
        msg,
      );
    } catch {
      // не фатально
    }
  };

  /**
   * ADR-070 §2.6: metadata финального assistant-сообщения дочерней сессии.
   * Единая точка простановки `status`/`cost_usd`/`cost_breakdown` — как
   * `_saveAssistantMessage` оркестратора: стоимость считается по ценам модели
   * (`extra.modelPriceLoader` + модель саб-агента) **от собственного usage
   * сообщения** (`ownUsage`), не от накопленного расхода прогона.
   * `usage_estimated` здесь НЕ пишется: usage собран из финальных чанков
   * провайдера и потому точен (оценка в live-событиях не персистится).
   */
  const buildAssistantMetadata = (
    status: AssistantMessageStatus,
    extraMeta: Record<string, unknown> = {},
    ownUsage?: TokenUsage,
  ): Record<string, unknown> => {
    const metadata: Record<string, unknown> = { ...extraMeta, status };
    const model = getModel();
    const cost = model && ownUsage && extra.modelPriceLoader
      ? computeUsageCost(ownUsage, extra.modelPriceLoader(model))
      : null;
    if (cost) {
      metadata.cost_usd = cost.costUsd;
      metadata.cost_currency = cost.currency;
      metadata.cost_breakdown = cost.breakdown;
    }
    return metadata;
  };

  // ADR-070 §2.6 / project stats: session-счётчики дочерней сессии обновляются
  // вручную (как `_saveAssistantMessage` оркестратора), потому что task.ts
  // пишет сообщения через `addMessage`, а тот не трогает агрегаты сессии.
  // Иначе `GET /projects/:id/stats` (суммирует `session.inputTokens`) не видит
  // токены саб-агентов. Ровно один раз на прогон саб-агента.
  let usageCommitted = false;
  const commitUsage = async (): Promise<void> => {
    if (usageCommitted) return;
    usageCommitted = true;
    const sessionManager = extra.sessionManager;
    if (!childSessionId || !sessionManager) return;
    try {
      // Счётчики — точечно, `updatedAt` двигается (паритет с прежним
      // `updatedAt = nowISO()` + `saveSession`): история и очередь не
      // перезаписываются, параллельные начисления не теряются.
      await sessionManager.mutateMeta(childSessionId, (meta) => {
        meta.inputTokens += usage.inputTokens || 0;
        meta.outputTokens += usage.outputTokens || 0;
        meta.totalTokens += usage.totalTokens || 0;
        meta.cacheReadTokens += usage.cacheReadTokens || 0;
        meta.cacheWriteTokens += usage.cacheWriteTokens || 0;
        meta.reasoningTokens += usage.reasoningTokens || 0;
        meta.cacheHitRate = computeCacheHitRate(meta.cacheReadTokens, meta.inputTokens);
      });
    } catch {
      // не фатально
    }
  };

  return { finalize, addMessage, commitUsage, buildAssistantMetadata };
}
