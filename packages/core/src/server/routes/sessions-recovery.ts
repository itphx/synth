/**
 * HTTP-контур фоновых действий и восстановления сессии —
 * `POST /:id/background` (ADR-111 §detach), `POST /:id/resume-subagent`
 * (ADR-149) и `POST /:id/recovery/retry` (ADR-149/ADR-155).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S8). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - пути, коды (`202` с `{status:'started'|'resumed'|'retried'|'queued'}`,
 *   `200 {status:'nothing_to_resume'}`, `400 DETACH_UNSUPPORTED`/
 *   `VALIDATION_ERROR`, `404 NOT_FOUND`, `409 LOCKED`/коды `SubagentResumeError`,
 *   `500 INTERNAL_ERROR`) и гибридные ветки — дословно прежние;
 * - **detach** переводит идущие блокирующие прогоны в фон (`activeRuns.detachAll`):
 *   перевод односторонний, у `remote:`-сессии живого хэндла нет — fail-closed
 *   (`400 DETACH_UNSUPPORTED`), а не «тихий» ответ;
 * - **resume-subagent** — внутренний адаптер транспорта к единому шву
 *   «Продолжить» (`sessions/continue-work.ts`, `intent:'continue'`), а не своя
 *   копия правил: у него две особенности — необязательные указания ребёнку
 *   (`prompt`/`model`/`provider`) и «только дочерняя сессия» (у основной нет
 *   продолжения резюмом саб-агента — `NO_PARENT`);
 * - **recovery/retry** — адаптер того же шва с `intent:'retry'`: сброс бюджета
 *   попыток, доигрывание открытых `task`-вызовов (ADR-155 п. 4/6) и продолжение
 *   (`child_started` у ребёнка, `resumed`/`retried`/`queued` у основной);
 *   занятость проверяется здесь (у «Повторить» сброс ждал бы конца хода) —
 *   `409 LOCKED`;
 * - информация о сессии читается **метаданными** (ADR-148) — истории для
 *   решения не нужно;
 * - доступ решает существующий prefix-guard сессий
 *   (`server/session-access-guard.ts`, вид `write` из метода); проверок доступа
 *   в обработчиках нет (инвариант 16).
 *
 * Зависимости переданы явным объектом (`SessionRecoveryRoutesDeps`) — только то,
 * что нужно группе: auth-middleware и scope-гейт service-key, гибридный форвард
 * и геттер клиента (у `background` свой ответ — `DETACH_UNSUPPORTED`),
 * менеджер сессий, шина событий, очередь и оркестратор (прогоны, резюм
 * саб-агента, доигрывание открытых вызовов), тексты группы и помощник
 * «ход идёт» (`isTurnActive` — правило одно с прежним местом, копии нет).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { isSubagentChildSession } from '@itphx/synth-shared';
import type { Session } from '@itphx/synth-shared';
import { SubagentResumeError } from '../../index.js';
import type { ChatOrchestrator, QueueProcessorManager } from '../../index.js';
// ADR-149/ADR-155: единый шов «Продолжить»/«Повторить» — правила живут в нём.
import { continueWork } from '../../sessions/continue-work.js';
// ADR-111 §detach: вид блокирующего прогона (`{type?: 'subagent'|'process'}`).
import type { ActiveRunKind } from '../../engine/background/active-runs.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { RemoteBackendClient } from '../../remote/client.js';
// Инвариант 7: id удалённых сущностей — `remote:` (запрос снимает префикс).
import { isRemoteRef } from '../../remote/aggregate.js';
import type { ScopeGuardFactory } from '../service-scope.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * ADR-149: тело `POST /:id/resume-subagent` — необязательные указания
 * продолжения: `{prompt?, model?, provider?}`.
 *
 * Пустое тело — «никаких указаний» (прежнее поведение: только маркер resume).
 * Невалидный тип поля — 400 `VALIDATION_ERROR`: молча игнорировать нельзя
 * (клиент думает, что пара сменилась, а прогон пошёл со старой).
 */
export type SubagentResumeBody = {
  /** Новые указания для ребёнка (текст) — обычное user-сообщение в его истории. */
  prompt?: string;
  /** Новая модель прогона ребёнка. */
  model?: string;
  /** Новый провайдер прогона ребёнка. */
  provider?: string;
};

/**
 * Разбор тела resume-subagent. `null` — тело невалидно (400).
 * Пустая строка — «указание не задано» (поле игнорируется, как отсутствующее).
 */
function parseSubagentResumeBody(body: unknown): SubagentResumeBody | null {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const result: SubagentResumeBody = {};
  const prompt = record.prompt;
  if (prompt !== undefined && prompt !== null) {
    if (typeof prompt !== 'string') return null;
    result.prompt = prompt;
  }
  const model = record.model;
  if (model !== undefined && model !== null) {
    if (typeof model !== 'string') return null;
    result.model = model;
  }
  const provider = record.provider;
  if (provider !== undefined && provider !== null) {
    if (typeof provider !== 'string') return null;
    result.provider = provider;
  }
  return result;
}

/**
 * Тексты ответов группы фоновых действий/восстановления (i18n инстанса,
 * `SessionRouteMessages`).
 *
 * `detachInvalidType`/`detachUnsupported` в фабрике сессий — опциональные;
 * дефолты `DEFAULT_MESSAGES` подставляются при **проводке** (`opts.messages` уже
 * слит с дефолтами), поэтому здесь они обязательны. `recoveryLocked`
 * остаётся опциональным: русский текст — тот же inline-фоллбек, что был в
 * обработчике (паритет с `DEFAULT_MESSAGES`).
 */
export interface SessionRecoveryRouteMessages {
  sessionNotFound: (c: Context) => string;
  /** ADR-111 §detach: неизвестный `type` в теле перевода в фон (400). */
  detachInvalidType: (c: Context) => string;
  /** ADR-111 §detach: перевод в фон в этой сборке не поддержан (400). */
  detachUnsupported: (c: Context) => string;
  /** ADR-149: ручной повтор восстановления, пока сессия занята (409 `LOCKED`). */
  recoveryLocked?: (c: Context) => string;
}

/** Зависимости контура фоновых действий и восстановления (узкий интерфейс группы). */
export interface SessionRecoveryRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  /**
   * Оркестратор: реестр живых прогонов (`activeRuns.detachAll`), резюм
   * саб-агента (`startSubagentResume`) и доигрывание открытых `task`-вызовов
   * (`replayOpenTaskCalls`, ADR-155).
   */
  orchestrator: ChatOrchestrator;
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionRecoveryRouteMessages;
  /**
   * ADR-104: идёт ли сейчас ход сессии — помощник фабрики сессий (одна копия
   * правила на «Повторить» и «Продолжить»; см. `isTurnActive` в
   * `routes/sessions.ts`).
   */
  isTurnActive: (session: Pick<Session, 'id' | 'status'>, queueManager: QueueProcessorManager) => boolean;
  /**
   * Гибрид (ADR-042): геттер клиента удалённого backend. Нужен только
   * `background` — у `remote:`-сессии живого хэндла прогона нет (fail-closed
   * `400 DETACH_UNSUPPORTED`). Не передан (managed) — ветка выключена.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}

/**
 * API фоновых действий и восстановления сессии. Монтируется **внутрь**
 * приложения сессий (`app.route('/', …)`), чтобы доступ решал единый
 * prefix-guard.
 */
export function createSessionRecoveryRoutes(deps: SessionRecoveryRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    processMessage,
    messages,
    orchestrator,
    isTurnActive,
  } = deps;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;

  // POST /api/v2/sessions/:id/background — перевести идущие **блокирующие**
  // прогоны сессии в фон (ADR-111 §detach).
  //
  // Перевод односторонний: прогон продолжается уже как фоновый (свой
  // `AbortController`/`streamId`, публикация в родительский стрим отключена), а
  // блокирующее ожидание тула возвращает модели «переведено в фон». Доступ
  // проверяет граничный prefix-guard (`/:id/*`, вид доступа `write` из метода) —
  // в обработчике проверок нет (инвариант 16).
  app.post('/:id/background', deps.requireAuth, deps.scope('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: detach требует ЖИВОЙ хэндл прогона в этом процессе. Удалённая
    // сессия его не даёт (и маршрута у remote-клиента нет) — fail-closed, без
    // «тихого» ответа: иначе пользователь считал бы прогон переведённым.
    if (hasRemoteGetter && isRemoteRef(id)) {
      return c.json({
        error: {
          code: 'DETACH_UNSUPPORTED',
          message: messages.detachUnsupported(c),
        },
      }, 400);
    }
    // ADR-148: detach работает с реестром живых прогонов — нужен только факт
    // существования сессии (метаданные).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // Тело необязательно: `{type?: 'subagent'|'process'}`; нет тела/поля — все
    // блокирующие прогоны сессии.
    let type: ActiveRunKind | undefined;
    const raw = await c.req.text().catch(() => '');
    if (raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.detachInvalidType(c),
          },
        }, 400);
      }
      if (parsed !== null && typeof parsed === 'object' && 'type' in parsed) {
        const value = (parsed as { type?: unknown }).type;
        if (value !== undefined && value !== null) {
          if (value !== 'subagent' && value !== 'process') {
            return c.json({
              error: {
                code: 'VALIDATION_ERROR',
                message: messages.detachInvalidType(c),
              },
            }, 400);
          }
          type = value;
        }
      }
    }

    const result = await orchestrator.activeRuns.detachAll(id, type ? { type } : {});
    // Пустой `detached` — штатный исход (нечего переводить), не ошибка.
    // `failed` не включаем пустым массивом, чтобы не менять контракт ответа.
    return c.json({
      sessionId: id,
      detached: result.detached,
      ...(result.failed.length > 0 ? { failed: result.failed } : {}),
    });
  });

  // POST /api/v2/sessions/:id/resume-subagent — возобновить прерванную/ошибочную
  // дочернюю сессию саб-агента (B2). Валидация + блокировка синхронно, прогон —
  // в фоне; итог resume пишется в родительскую сессию.
  //
  // ADR-149: тело необязательное — `{prompt?, model?, provider?}`: новые
  // указания (текст) и (необязательно) новая пара прогона ребёнка.
  app.post('/:id/resume-subagent', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Тело: пустое — «никаких указаний» (прежнее поведение).
    const rawBody = await c.req.text().catch(() => '');
    let resumeBody: SubagentResumeBody | null = {};
    if (rawBody.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'Некорректное тело запроса' },
        }, 400);
      }
      resumeBody = parseSubagentResumeBody(parsed);
      if (!resumeBody) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Поля prompt, model и provider должны быть строками',
          },
        }, 400);
      }
    }
    // Гибрид: прогон дочерней сессии живёт в процессе своего backend. Тело
    // уезжает как есть (старый сервер его игнорирует — совместимо); указаний
    // нет — запрос без тела (как раньше).
    const hasResumeBody = Object.keys(resumeBody).length > 0;
    const forwarded = await deps.forwardRemoteSession(
      c,
      id,
      (client, localId) => (hasResumeBody
        ? client.resumeSubagent(localId, resumeBody)
        : client.resumeSubagent(localId)),
      undefined,
      202,
    );
    if (forwarded) return forwarded;
    // Продолжать нечего — новый прогон не запускается (см.
    // `subagentHasNothingToResume` — правило живёт в шве `continueWork`):
    // последний ход ребёнка **успешно** завершился.
    //
    // Этот роут — **внутренний адаптер транспорта** к тому же шву «Продолжить»
    // (`sessions/continue-work.ts`), что баннер очереди и «Повторить»: у него
    // две особенности, которых нет у основных входов, — необязательные указания
    // ребёнку (`prompt`/`model`/`provider`) и «только дочерняя сессия»
    // (у основной нет продолжения резюмом саб-агента — `400 NO_PARENT`).
    // Своих правил продолжения здесь нет — иначе они разъезжались бы с
    // кнопками (репорт владельца: две кнопки, два разных последствия).
    const resumeChildMeta = await sessionManager.getSessionMeta(id);
    if (!resumeChildMeta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    try {
      // Не ребёнок — валидатор самого пути (`startSubagentResume`) откажет с
      // `NO_PARENT`/`NOT_FOUND` (прежние коды ответа не меняются).
      if (!isSubagentChildSession(resumeChildMeta)) {
        const result = await orchestrator.startSubagentResume(id, resumeBody);
        return c.json(result, 202);
      }
      const outcome = await continueWork(
        {
          sessionManager,
          queueManager,
          eventBus,
          processMessage,
          // Тело (указания ребёнку) передаётся только когда оно есть: пустой
          // объект неотличим от «никаких указаний», а лишний аргумент
          // раздувает контракт вызова.
          startSubagentResume: (childId, body) => (body
            ? orchestrator.startSubagentResume(childId, body)
            : orchestrator.startSubagentResume(childId)),
          replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
        },
        id,
        { intent: 'continue', continuation: resumeBody },
      );
      if (outcome.status === 'child_started') {
        return c.json({
          status: 'started',
          child_session_id: outcome.childSessionId,
          stream_id: outcome.streamId,
        }, 202);
      }
      return c.json({ status: 'nothing_to_resume' }, 200);
    } catch (err) {
      if (err instanceof SubagentResumeError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400 | 404 | 409);
      }
      return c.json({ error: { code: 'INTERNAL_ERROR', message: String(err) } }, 500);
    }
  });

  // POST /api/v2/sessions/:id/recovery/retry — ручной повтор восстановления
  // после терминализации (ADR-149).
  //
  // **Адаптер транспорта** к единому шву восстановления
  // (`sessions/continue-work.ts`, `intent:'retry'`): сброс бюджета попыток,
  // доигрывание открытых `task`-вызовов (ADR-155 п. 4/6), затем продолжение —
  // дочерняя сессия циклом саб-агента (`child_started`), основная — in-flight
  // ходом (`resumed`), упавшим ходом (`retried`) или очередью. Правила живут
  // в шве: у «Повторить» и «Продолжить» одна копия, иначе кнопки расходятся.
  //
  // Идемпотентность: сессия занята (идёт ход) → 409 `LOCKED`; восстанавливать
  // нечего → 200 `{status:'nothing_to_resume'}`. Занятость проверяется здесь:
  // у «Повторить» сброс бюджета ждал бы конца хода, в отличие от «Продолжить».
  //
  // Доступ — граничный prefix-guard (вид `write` из HTTP-метода); проверок
  // доступа в обработчике нет (инвариант 16).
  app.post('/:id/recovery/retry', deps.requireAuth, deps.scope('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: восстановление живёт на стороне владельца данных — форвард.
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.retrySessionRecovery(localId), undefined, 202,
    );
    if (forwarded) return forwarded;
    // ADR-148: решению о повторе нужны `currentStream`/`status`/`parentId`/
    // `sessionOrigin`/`pendingMessages` — метаданные без истории.
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Занята — повтор невозможен (ход идёт; сброс счётчика ждал бы его конца).
    if (session.currentStream || session.status?.blocked || isTurnActive(session, queueManager)) {
      return c.json({
        error: {
          code: 'LOCKED',
          message: messages.recoveryLocked?.(c) ?? 'Сессия занята — повтор восстановления невозможен',
        },
      }, 409);
    }
    let outcome: Awaited<ReturnType<typeof continueWork>>;
    try {
      outcome = await continueWork(
        {
          sessionManager,
          queueManager,
          eventBus,
          processMessage,
          // Тело (указания ребёнку) передаётся только когда оно есть: пустой
          // объект неотличим от «никаких указаний», а лишний аргумент
          // раздувает контракт вызова.
          startSubagentResume: (childId, body) => (body
            ? orchestrator.startSubagentResume(childId, body)
            : orchestrator.startSubagentResume(childId)),
          replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
        },
        id,
        { intent: 'retry' },
      );
    } catch (err) {
      // Дочерняя сессия: валидация/запуск прогона — `startSubagentResume`.
      if (err instanceof SubagentResumeError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400 | 404 | 409);
      }
      return c.json({ error: { code: 'INTERNAL_ERROR', message: String(err) } }, 500);
    }
    switch (outcome.status) {
      case 'child_started':
        return c.json({
          status: 'started',
          child_session_id: outcome.childSessionId,
          stream_id: outcome.streamId,
        }, 202);
      case 'resumed':
        return c.json({ status: 'resumed', stream_id: outcome.streamId }, 202);
      case 'retried':
        return c.json({
          status: 'retried',
          message_id: outcome.messageId,
          stream_id: outcome.streamId,
        }, 202);
      case 'queued':
        return c.json({ status: 'queued' }, 202);
      default:
        return c.json({ status: 'nothing_to_resume' }, 200);
    }
  });

  return app;
}
