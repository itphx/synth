/**
 * HTTP-контур подтверждений прав в сессии — `POST /:id/permissions/:approvalId`,
 * `GET /:id/permissions` (ADR-029, ADR-106 Ф3, ADR-155 аддендум B2).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S6). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - пути, коды (`400 VALIDATION_ERROR`, `403 APPROVAL_DENIED`, `404 NOT_FOUND`,
 *   `409 APPROVAL_NOT_REPLAYABLE`, `500 APPROVAL_NOT_RECORDED`, `502
 *   REMOTE_UNAVAILABLE`), payload'ы событий (`permission.replied`,
 *   `permission.hold`) и гибридные ветки — дословно прежние;
 * - **ответ пользователя принимается только через реестр** — единственная точка
 *   решения (`ApprovalRegistry.claim`, ADR-106 Ф3). Повторный ответ —
 *   `already_decided`/отказ реестра (`403 APPROVAL_DENIED`), а не «принято»;
 *   `hold` («остановить таймер») реестр не трогает. Реестр не задан (слой
 *   Authority выключен или в `shadow`) — поведение прежнее: ответ принимается по
 *   факту доступа к сессии, публикация остаётся той же;
 * - `GET` — источник истины для восстановления карточки подтверждения после
 *   перезагрузки страницы: живые ожидания реестра в памяти процесса плюс
 *   восстановленные после рестарта (`restored: true`). DTO — **snake_case, как
 *   payload события `permission.asked`** (`toPendingPermissionDto` уехал вместе с
 *   роутами — его единственный потребитель);
 * - доступ решает существующий prefix-guard сессий
 *   (`server/session-access-guard.ts`): `GET` — чтение (`sessions:read`), `POST` —
 *   запись (вид выводится из HTTP-метода); проверок доступа в обработчиках нет
 *   (инвариант 16).
 *
 * Зависимости переданы явным объектом (`SessionPermissionsRoutesDeps`) — только
 * то, что нужно группе: auth-middleware, scope-гейт service-key, гибридный
 * форвард (общий шов) и геттер клиента (у `POST` свой провод — ответ удалённой
 * стороны возвращается как есть), менеджер сессий, шина событий, оркестратор
 * (реестр ожиданий/durable-решения) и принципал-отвечающий (ADR-106 Ф3).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { AuthorityPrincipal } from '@itphx/synth-shared';
import type { ChatOrchestrator } from '../../index.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ApprovalRegistry, PendingApproval } from '../../engine/permission/approval.js';
import type { RemoteBackendClient } from '../../remote/client.js';
// Инвариант 7: id удалённых сущностей — `remote:` (запрос снимает префикс).
import { isRemoteRef, remoteErrorToHttp, toLocalId } from '../../remote/aggregate.js';
import type { ScopeGuardFactory } from '../service-scope.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * DTO ожидающего подтверждения (ADR-029) — восстановление полосы
 * подтверждения после перезагрузки страницы.
 *
 * Формат — **snake_case, как payload события `permission.asked`**
 * (`approval_id`/`tool`/`arguments`/`reason`/`ask_timeout_ms`), чтобы клиент
 * переиспользовал разбор карточки. Дополнительно:
 * - `asked_at` — ISO-8601 момент публикации запроса (от него клиент считает
 *   остаток таймера: `asked_at + ask_timeout_ms`);
 * - `held` — пользователь нажал «Остановить таймер» (`permission.hold`):
 *   запрос живёт до ответа, таймер не ставится.
 *
 * `preview`/`save` — **только если они есть** в запросе (аддитивно, как в
 * событии `permission.asked`).
 *
 * `trigger` — структурная причина ask'а («виновник»): machine-readable id
 * сообщения + параметры; аддитивно, поле появляется только если оно есть.
 */
function toPendingPermissionDto(pending: PendingApproval): Record<string, unknown> {
  const { request } = pending;
  return {
    approval_id: request.approvalId,
    tool: request.toolName,
    arguments: request.arguments,
    reason: request.reason,
    asked_at: pending.askedAt,
    ask_timeout_ms: pending.timeoutMs,
    held: pending.held,
    ...(request.preview ? { preview: request.preview } : {}),
    ...(request.save ? { save: request.save } : {}),
    ...(request.commands ? { commands: request.commands } : {}),
    ...(request.saveDirectories ? { saveDirectories: request.saveDirectories } : {}),
    ...(request.trigger ? { trigger: request.trigger } : {}),
    // ADR-029: ожидание, восстановленное после рестарта инстанса: живого
    // waiter'а нет, но связка durable (`call_id`) — ответ фиксирует решение, а
    // исполняет его шов восстановления хода. `held` — **из записи** (durable
    // пауза «Остановить таймер»), для legacy-записей — след паузы по
    // `timeoutMs: 0`; константы здесь быть не должно.
    ...(pending.restored ? { restored: true } : {}),
  };
}

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/**
 * Тексты ответов группы подтверждений (i18n инстанса, `SessionRouteMessages`).
 *
 * `permissionNotReplayable`/`permissionNotRecorded` в фабрике сессий —
 * опциональные; дефолты `DEFAULT_MESSAGES` подставляются при **проводке**
 * (`opts.messages` уже слит с дефолтами), поэтому здесь они обязательны.
 */
export interface SessionPermissionsRouteMessages {
  sessionNotFound: (c: Context) => string;
  /** Невалидный ответ на подтверждение: неизвестный `action` или пустой `approvalId` (400). */
  permissionInvalid: (c: Context) => string;
  /** Отказ реестра подтверждений (403 `APPROVAL_DENIED`): ответ не принят. */
  permissionDenied: (c: Context, reason: string) => string;
  /** ADR-155 (аддендум B2): ответ на восстановленное ожидание некуда применить (409). */
  permissionNotReplayable: (c: Context) => string;
  /** ADR-155 (аддендум B2): решение не удалось сохранить durable (500). */
  permissionNotRecorded: (c: Context) => string;
}

/** Зависимости контура подтверждений (узкий интерфейс группы роутов). */
export interface SessionPermissionsRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052) — только у `GET`. */
  scope: ScopeGuardFactory;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  sessionManager: SessionManager;
  eventBus: EventBus;
  /**
   * Оркестратор (ADR-029/ADR-155): реестр ожиданий (`listPendingApprovals`,
   * `resolvePendingApproval`), durable-решения (`answerRestoredApproval`,
   * `holdPendingApproval`) и грант сессии (`grantSessionToolAllow`).
   */
  orchestrator: ChatOrchestrator;
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionPermissionsRouteMessages;
  /**
   * Принципал-отвечающий (ADR-106 Ф3) — **аутентифицированный** пользователь
   * запроса, а не присланный клиентом. Фабрика сессий передаёт
   * `opts.resolvePermissionResponder ?? defaultPermissionResponder` (standalone —
   * локальный пользователь с ролью `ADMIN`).
   */
  resolvePermissionResponder: (c: Context) => AuthorityPrincipal | Promise<AuthorityPrincipal>;
  /**
   * ADR-106 Ф3: реестр подтверждений. Не задан — слой Authority выключен/в
   * shadow, поведение прежнее (ответ принимается по факту доступа к сессии).
   */
  approvalRegistry?: ApprovalRegistry;
  /**
   * Гибрид (ADR-042): геттер клиента удалённого backend — **свой провод у
   * `POST`** (ответ удалённой стороны возвращается как есть, включая статус
   * `>= 400`). Не передан (managed) — `remote:`-ответ пересылается не будет;
   * передан, но вернул `null` — `502 REMOTE_UNAVAILABLE`.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}

/**
 * API подтверждений прав в сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionPermissionsRoutes(deps: SessionPermissionsRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, messages, orchestrator } = deps;
  const resolveClient = (): RemoteBackendClient | undefined => deps.getRemoteClient?.() ?? undefined;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;

  // POST /api/v2/sessions/:id/permissions/:approvalId — ответ на запрос
  // подтверждения **по HTTP** (ADR-029/ADR-106 Ф3).
  //
  // Зачем: WS-кадр `permission_reply` существует только в WS-транспорте. Клиент
  // на SSE/HTTP (фоллбек после падения WS) не мог ответить вовсе — запрос висел
  // до ask-таймаута. Семантика та же, что у WS: `allow|deny` проходят через
  // реестр подтверждений (ответ принимает носитель покрывающего гранта), `hold`
  // («остановить таймер») реестр не трогает.
  //
  // Тело: `{action: 'allow'|'deny'|'hold', once?: boolean, turn_id?: string,
  // digest?: string}`. Доступ — граничный prefix-guard (`/:id/*`, вид доступа
  // `write` из метода); в обработчике проверок нет (инвариант 16).
  app.post('/:id/permissions/:approvalId', deps.requireAuth, async (c) => {
    const id = c.req.param('id');
    const approvalId = (c.req.param('approvalId') ?? '').trim();
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const rawAction = body?.action;
    const action = rawAction === 'allow' || rawAction === 'deny' || rawAction === 'hold'
      ? rawAction
      : undefined;
    if (!approvalId || !action) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.permissionInvalid(c) } },
        400,
      );
    }

    // Гибрид: ожидающий ask живёт на удалённом backend (`remote:<id>`) —
    // пересылаем решение туда (включая `hold`). Локальный `permission.replied`
    // не публикуется: событие/`session.updated` придёт по мосту.
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const once = typeof body?.once === 'boolean' ? body.once : undefined;
      const turnId = typeof body?.turn_id === 'string' && body.turn_id.trim() !== ''
        ? body.turn_id
        : undefined;
      try {
        const res = await remoteClient.permissionReply(toLocalId(id), approvalId, {
          action,
          ...(once !== undefined ? { once } : {}),
          ...(turnId ? { turn_id: turnId } : {}),
          ...(typeof body?.digest === 'string' ? { digest: body.digest } : {}),
        });
        if (res.status >= 400) {
          return c.json(
            res.body ?? { error: { code: 'REMOTE_ERROR', message: 'Ошибка удалённого сервера' } },
            res.status as 400 | 401 | 403 | 404 | 409 | 500 | 502,
          );
        }
        return c.json(res.body ?? { status: 'ok', action });
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // ADR-029: вид ожидания — живое / уже закрытое в этом процессе /
    // восстановленное после рестарта инстанса (снимок из **хранилища
    // ожиданий**, а не из документа сессии).
    const resolution = orchestrator.resolvePendingApproval?.(session, approvalId);

    // Восстановленное ожидание (ADR-155, аддендум B2): живого waiter'а нет
    // (процесс, который его ждал, умер). Ответ **фиксирует durable-решение**
    // (`record.decision`) и не снимает запись: исполнение (или отказ) делает
    // резолвер начала хода — с исходным `tool_call_id`, ровно один раз.
    //
    // Почему не грант в сессии, как было раньше: грант покрывает любые будущие
    // вызовы инструмента, а человек одобрил конкретный; при этом запись
    // снималась и открытый `tool_call` закрывался tombstone'ом — одобренный
    // инструмент не исполнялся вовсе. Исход зависел от того, успел ли человек
    // ответить до старта хода.
    if (resolution?.kind === 'restored') {
      // «Остановить таймер» теперь осмыслен: запись живёт, а её срок считается
      // при перевзводе из `askedAt` + `timeoutMs`. Пауза пишется durable
      // (`timeoutMs: 0`), иначе ближайший ход снял бы ожидание по истёкшему сроку.
      if (action === 'hold') {
        const held = await orchestrator.holdPendingApproval?.(id, approvalId);
        if (!held) {
          return c.json(
            { error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } },
            404,
          );
        }
        eventBus.publish(id, 'permission.hold', { approval_id: approvalId, session_id: id });
        return c.json({ status: 'ok', action: 'hold', restored: true });
      }

      const decision = action === 'allow' ? 'allow' : 'deny';
      // Атрибуция решения: отвечающий — **аутентифицированный** принципал
      // (клиенту не доверяем). Сбой резолва не должен ломать ответ — атрибуция
      // необязательна.
      let decidedBy: string | undefined;
      try {
        const responder = await deps.resolvePermissionResponder(c);
        decidedBy = responder?.id;
      } catch {
        decidedBy = undefined;
      }
      const once = typeof body?.once === 'boolean' ? body.once : undefined;
      const outcome = await orchestrator.answerRestoredApproval(session, approvalId, decision, {
        ...(decidedBy ? { decidedBy } : {}),
        // ADR-155 (аддендум B2): режим ответа — тоже durable-намерение. `once: false`
        // («Разрешить в сессии») после восстановления даёт грант **после** исполнения;
        // без проброса из тела запроса намерение терялось и правило не писалось.
        ...(once !== undefined ? { once } : {}),
      });

      // Legacy-запись (без `callId`, опубликована до B2): связки «ожидание ↔
      // вызов» нет — доигрывать нечего. Остаётся прежнее поведение: `allow`
      // применяется как **грант в сессии** (единственный способ разблокировать
      // повторный вызов), `deny` просто снимает ожидание.
      if (outcome.kind === 'legacy') {
        if (decision === 'allow') {
          // ADR-029: грант считается по **той же** схеме, что у живой ветки
          // («Разрешить в сессии»): структурная причина ask'а («виновник») берётся
          // из снимка ожидания (`record.trigger`) — только `params`/`askKind`.
          //
          // У старых записей (снимок без trigger'а) виновник неизвестен → для
          // `execute_shell` грант **не выдаётся** (fail-closed в оркестраторе:
          // паттерн «на всю команду» шире одобренного — для `rm -rf /srv/data`
          // это вечный `rm *`). Одобрение снимает вопрос, правило в сессию не
          // пишется. Для не-shell тулов поведение прежнее (грант по путям).
          const record = outcome.record;
          const trigger = record.trigger
            ? { params: record.trigger.params, askKind: record.trigger.askKind }
            : undefined;
          await orchestrator.grantSessionToolAllow(
            session,
            record.toolName,
            record.arguments ?? {},
            trigger,
            decidedBy,
          );
        }
        await orchestrator.clearPendingApproval?.(id, approvalId);
        eventBus.publish(id, 'permission.replied', {
          approval_id: approvalId,
          session_id: id,
          approved: decision === 'allow',
          action,
          restored: true,
          legacy: true,
        });
        return c.json({ status: 'ok', action });
      }

      if (outcome.kind === 'not_replayable') {
        // Связка есть, но открытого вызова в истории уже нет — исполнить
        // решение не на чем. Честный отказ, а не тихое «принято».
        eventBus.publish(id, 'permission.replied', {
          approval_id: approvalId,
          session_id: id,
          approved: false,
          action: 'deny',
          restored: true,
          reason: 'not_replayable',
        });
        return c.json({
          error: {
            code: 'APPROVAL_NOT_REPLAYABLE',
            message: messages.permissionNotReplayable(c),
          },
        }, 409);
      }

      if (outcome.kind === 'not_recorded') {
        // Решение не сохранилось — «принято» отвечать нельзя: после рестарта
        // оно бы исчезло, а вызов закрылся бы tombstone'ом.
        return c.json({
          error: {
            code: 'APPROVAL_NOT_RECORDED',
            message: messages.permissionNotRecorded(c),
          },
        }, 500);
      }

      // `deferred` — решение durable, исполнит ближайший ход; `already_decided` —
      // первое решение в силе (двойной клик/два клиента). Карточка снимается у
      // всех клиентов: `permission.replied` — тот же сигнал, что у живой ветки.
      const stored = outcome.record.decision ?? decision;
      eventBus.publish(id, 'permission.replied', {
        approval_id: approvalId,
        session_id: id,
        approved: stored === 'allow',
        action: stored,
        restored: true,
        ...(outcome.kind === 'deferred' ? { deferred: true } : { already_decided: true }),
      });
      return c.json({ status: 'ok', action: stored, deferred: outcome.kind === 'deferred' });
    }

    // «Остановить таймер»: авто-отклонение по таймауту снимается, запрос ждёт
    // ответа. Реестр не трогаем — привязка ещё нужна для ответа.
    if (action === 'hold') {
      eventBus.publish(id, 'permission.hold', { approval_id: approvalId, session_id: id });
      return c.json({ status: 'ok', action: 'hold' });
    }

    const approved = action === 'allow';
    const once = typeof body?.once === 'boolean' ? body.once : undefined;
    const turnId = typeof body?.turn_id === 'string' && body.turn_id.trim() !== ''
      ? body.turn_id
      : undefined;

    // Реестр не задан (слой Authority выключен/в shadow) — поведение прежнее:
    // ответ принимается по факту доступа к сессии.
    const registry = deps.approvalRegistry;
    if (!registry) {
      eventBus.publish(id, 'permission.replied', {
        approval_id: approvalId,
        session_id: id,
        approved,
        action,
        ...(once !== undefined ? { once } : {}),
        ...(turnId ? { turn_id: turnId } : {}),
      });
      return c.json({ status: 'ok', action });
    }

    // Принципал-отвечающий — **аутентифицированный** (клиенту не доверяем).
    const responder = await deps.resolvePermissionResponder(c);
    const claim = await registry.claim(approvalId, id, responder, {
      ...(turnId ? { turnId } : {}),
      ...(typeof body?.digest === 'string' && body.digest !== '' ? { digest: body.digest } : {}),
    });
    if (!claim.ok) {
      // Отказ (нет гранта / повторный ответ / чужой ход): подтверждение не
      // принимается, действие не выполняется.
      eventBus.publish(id, 'permission.replied', {
        approval_id: approvalId,
        session_id: id,
        approved: false,
        action: 'deny',
        reason: claim.reason,
      });
      return c.json({
        error: {
          code: 'APPROVAL_DENIED',
          message: messages.permissionDenied(c, claim.reason),
          details: { reason: claim.reason },
        },
      }, 403);
    }
    eventBus.publish(id, 'permission.replied', {
      approval_id: approvalId,
      session_id: id,
      approved,
      action,
      ...(once !== undefined ? { once } : {}),
      // Привязка — из реестра (серверный источник истины).
      principal: responder,
      turn_id: claim.binding?.turnId,
      digest: claim.binding?.digest,
    });
    return c.json({ status: 'ok', action });
  });

  // GET /api/v2/sessions/:id/permissions — ожидающие ответа подтверждения
  // сессии (ADR-029).
  //
  // Зачем: запрос подтверждения (`permission.asked`) существует только как
  // live-событие — после перезагрузки страницы (или протухшей аутентификации)
  // клиент ничего не знает: карточка подтверждения пропадает, а инструмент
  // висит до ask-таймаута. Этот эндпоинт — источник истины для восстановления
  // карточки: тот же снимок запроса, что уходил в событии.
  //
  // Формат ответа — snake_case, как payload события `permission.asked`
  // (`approval_id`/`tool`/`arguments`/`reason`/`ask_timeout_ms`), чтобы клиент
  // переиспользовал разбор. Дополнительно `asked_at` (ISO-8601 — от него
  // клиент считает остаток таймера) и `held` (пользователь нажал «Остановить
  // таймер» — запрос живёт до ответа, таймер не ставится).
  //
  // Доступ — граничный prefix-guard (`/:id/*`, вид доступа `read` из метода);
  // в обработчике проверок нет (инвариант 16).
  app.get('/:id/permissions', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: ожидание живёт на стороне сессии — форвард на удалённый backend
    // (права/валидация — на удалённой стороне, как у прочих форвардов).
    const forwarded = await deps.forwardRemoteSession(
      c,
      id,
      (client, localId) => client.listSessionPermissions(localId),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, permissions: Array.isArray(dto.permissions) ? dto.permissions : [] };
      },
    );
    if (forwarded) return forwarded;
    // ADR-029: живые ожидания (реестр в памяти процесса) + восстановленные
    // после рестарта инстанса (снимок из хранилища ожиданий; `restored: true`).
    const pending = orchestrator.listPendingApprovals(id);
    return c.json({ permissions: pending.map(toPendingPermissionDto) });
  });


  return app;
}
