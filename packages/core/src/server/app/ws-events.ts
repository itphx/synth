// WebSocket-канал событий `/ws/events` standalone-core (ADR-008/009/024):
// аутентификация (Bearer api-key или cookie-сессия), подписка на события сессий,
// приём `send_message`/`cancel`/`permission_reply`/`ping`.
// Вынесено из `server/app.ts` (ADR-095, шаг 4a) — «вынос по швам», без изменения поведения.
import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import { MessageRole, generateStreamId, nowISO, makeTextPart, isSteerMode, DEFAULT_STEER_MODE, MAX_STEER_INJECTIONS_PER_TURN, STEERING_ERROR_CODES, SUBAGENT_INPUT_BLOCKED_CODE, isSubagentChildSession } from '@itphx/synth-shared';
import type { BusEvent, Message } from '@itphx/synth-shared';
import type { AuthorityPrincipal } from '@itphx/synth-shared';
import { enqueueUserMessage, enqueueSteerMessage } from '../../index.js';
import type { EventBus, SessionManager, QueueProcessorManager, ChatOrchestrator } from '../../index.js';
import type { RemoteConnection } from '../../remote/connection.js';
import type { LocalAuthKit } from '../../auth/local.js';
import { hasSessionCookieHeader } from '../../auth/local.js';
import { isRemoteRef, toLocalId } from '../../remote/aggregate.js';
import { extractChildSessionId, extractCreatedSession } from '../../events/child-session.js';
import { parsePermissionPrincipal, type ApprovalRegistry } from '../../engine/permission/approval.js';
import { resolveUserPrincipal } from '../../engine/authority/principal.js';
import {
  buildRemotePermissionReplyBody,
  relayRemotePermissionReply,
} from './permission-relay.js';
import {
  INSTANCE_EVENT_CHANNEL,
  MESSAGE_MODEL_QUERY_PARAM,
  MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE,
  MESSAGE_MODEL_UNSUPPORTED_REASON,
  SESSION_EXPIRED_CLOSE_CODE,
  SESSION_EXPIRED_CLOSE_REASON,
  isSupportedMessageModelParam,
  parseSinceParam,
} from '../../events/bus.js';
import { LOCAL_USER_ID } from '../local-owner.js';
import type { LocalOwnerResolver } from '../local-owner.js';
// ACL модели: тот же резолвер доступа, что у HTTP-приёма промпта и движка.
import { findForbiddenModelAccess, type ModelAccessGate } from '../../models/model-access.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
// ADR-157: отказ приёма по hard-бюджету (кадр `error`).
import { BudgetExhaustedError } from '../../budgets/types.js';

/**
 * Такт **таймерной** переаутентификации WS-канала `/ws/events`, мс (B1).
 *
 * Переаутентификация «на входящем кадре» недостаточна: клиент шлёт `ping`
 * только при простое ≥ 25 с (`ui/src/lib/api/transport.ts`,
 * `HEARTBEAT_INTERVAL`), а при живом потоке событий (активный ход, фоновая
 * работа) кадров нет вовсе — канал не проверялся бы никогда и `4401` не
 * приходил бы (инцидент владельца 2026-12-07: cookie истекла, UI не разлогинило).
 *
 * 60 с — обнаружение истечения в пределах минуты без лишних запросов к auth:
 * клиентский пульс `/auth/status` — 180 с (`SESSION_PULSE_INTERVAL_MS`), `ping`
 * — 25 с, то есть таймер в 3 раза реже пульса и в 2.4 раза реже ping'а.
 */
const REAUTH_INTERVAL_MS = 60_000;

export interface EventWebSocketDeps {
  /** HTTP-сервер, на `upgrade` которого вешается обработчик. */
  server: Server;
  /** Локальная аутентификация: cookie-сессия v2 для браузера (WS не ставит Authorization). */
  auth: LocalAuthKit;
  /** Runtime-подключение к удалённому backend (гибрид). */
  connection: RemoteConnection;
  eventBus: EventBus;
  sessionManager: SessionManager;
  queueManager: QueueProcessorManager;
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  orchestrator: ChatOrchestrator;
  /**
   * ADR-089: реестр подписок активных клиентов. Funnel (`RequestSessionService`)
   * через `onSessionMaterialized`, роуты через `onSessionCreated`/`onSessionForked`
   * и сам хаб (по событиям `session.created`/`child.*`/`subagent.resume.*`)
   * подписывают клиентов владельца на сессии, созданные ПОСЛЕ их подключения
   * (паритет с managed `EventHub.subscribeToSession` + автоподписка на child).
   */
  subscriptions: EventWebSocketSubscriptions;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`,
   * созданный до фикса резолвера внешней идентичности): при снимке подписок
   * `connect` legacy-сессии попадают в `listSessions` владельца `local`, а
   * авто-подписки нормализуют владельца из payload. Managed не задаёт.
   */
  localOwnerResolver?: LocalOwnerResolver;
  /**
   * ADR-106 Ф3: реестр подтверждений. Задан — ответ на `permission_reply`
   * принимает только **носитель покрывающего гранта** (реестр проверяет
   * привязку к ходу и право носителя). Не задан — поведение прежнее.
   */
  approvalRegistry?: ApprovalRegistry;
  /**
   * ADR-094: реестр метрик (задан только при `metrics.enabled`). Используется для
   * `synth_http_streams_active`: WS-апгрейд не проходит через Hono-middleware,
   * поэтому активные соединения учитываются здесь.
   */
  metrics?: MetricsRegistry;
  /**
   * B1: такт таймерной переаутентификации cookie-сессии, мс (по умолчанию
   * `REAUTH_INTERVAL_MS` = 60 000). Параметр существует для тестов — как
   * `keepaliveMs` у SSE-хаба (`sse-events.ts`).
   */
  reauthIntervalMs?: number;
  /**
   * Шов **ACL моделей** (`ModelConfig.access`) — тот же объект, что у HTTP-фабрик
   * и движка (`ModelAccessGate`).
   *
   * Зачем WS проверяет сам: `send_message` минует HTTP-приём промпта, и без
   * проверки ограничение обходилось бы одним кадром (сообщение ставилось бы в
   * очередь, а отказ приходил бы только с хода). Отказ —
   * `{type:'error', data:{code:'MODEL_FORBIDDEN', details}}` **до** постановки в
   * очередь; принципал — тот же (владелец сессии). Не задан — проверки нет.
   */
  modelAccess?: ModelAccessGate;
  /**
   * ADR-157: проверка hard-бюджета на кадре `send_message`. WS минует HTTP-приём
   * промпта, поэтому без неё лимит обходился бы одним кадром. Отказ — кадр
   * `{type:'error', data:{code:'BUDGET_EXHAUSTED', details}}` **до** постановки в
   * очередь. Не задана — проверки нет (герметичные тесты, прежнее поведение).
   */
  budgetAdmission?: (sessionId: string, message?: Message) => Promise<Error | null>;
}

/** Активный WS-клиент standalone в реестре подписок (ADR-089). */
export interface EventWsClient {
  /** Владелец клиента (в standalone — `local` либо серверная личность гибрида). */
  userId: string;
  /**
   * Подписать клиента на сессию (идемпотентно у клиента).
   * @returns `true` — подписка установлена впервые.
   */
  subscribe: (sessionId: string) => boolean;
  /** Отправить событие клиенту (WS-кадр; форвард полезной нагрузки авто-подписки). */
  send: (event: BusEvent) => void;
}

/**
 * Реестр подписок WS-клиентов standalone (`/ws/events`), ADR-089.
 *
 * Паритет с managed `EventHub`: подписка на сессию ставится персонально клиенту
 * владельца (`subscribeToSession`), когда funnel материализует сессию после
 * подключения. Раньше подписка бралась **снимком** `listSessions` на момент
 * `connect`, поэтому сессии, созданные позже (events-funnel `ephemeral`/`bind`,
 * явный `POST /api/v2/sessions`, тул `task`), оставались без подписчиков —
 * `event.routed`/`session.created`/стрим ответа терялись («0 subscribers —
 * EVENT LOST»), и дерево сессий в UI обновлялось только после перезагрузки.
 *
 * Дополнительно (инвариант «путь, публикующий `session.created`, уведомляет
 * хаб»): дочерние сессии саб-агентов и импортированные сессии подписываются
 * автоматически — см. `subscribeToNewSession` и обработчик в `attachEventWebSocket`.
 */
export class EventWebSocketSubscriptions {
  private _clients = new Set<EventWsClient>();
  /**
   * ADR-089 (standalone): нормализация id владельца (legacy-UUID профиля `local`
   * → `local`). По умолчанию — тождество; задаётся `setOwnerNormalizer`.
   */
  private _normalizeOwner: (owner: string) => string = (owner) => owner;

  /** Задать нормализацию владельца (standalone: legacy-UUID профиля `local`). */
  setOwnerNormalizer(fn: (owner: string) => string): void {
    this._normalizeOwner = fn;
  }

  /** Зарегистрировать подписку клиента пользователя; возвращает снятие регистрации. */
  register(client: EventWsClient): () => void {
    this._clients.add(client);
    return () => { this._clients.delete(client); };
  }

  /** Подписать всех активных клиентов пользователя на сессию (идемпотентно у клиента). */
  subscribeToSession(userId: string, sessionId: string): void {
    const owner = this._normalizeOwner(userId);
    for (const client of this._clients) {
      if (client.userId === owner) client.subscribe(sessionId);
    }
  }

  /**
   * Авто-подписка владельца на новую сессию, о которой хаб узнал из события,
   * опубликованного в **её собственный** канал (`session.created` /
   * `session.fork.created`; так публикуют `remote/transfer.ts` и роуты).
   * Событие-триггер форвардится клиентам, подписанным впервые, — иначе первый
   * кадр `session.created` потерялся бы у клиента, не подписанного заранее
   * (роуты/снимок подписывают клиента до publish — тогда форварда нет: `subscribe`
   * возвращает `false`, дублей не возникает).
   *
   * Видимость не расширяется: подписываются только клиенты, чей `userId` совпал
   * с владельцем из payload (`owner_id`/`user_id`).
   */
  subscribeToNewSession(userId: string, sessionId: string, event: BusEvent): void {
    const owner = this._normalizeOwner(userId);
    for (const client of this._clients) {
      if (client.userId !== owner) continue;
      if (client.subscribe(sessionId)) client.send(event);
    }
  }

  /** Число активных клиентов (диагностика/тесты). */
  get clientCount(): number {
    return this._clients.size;
  }
}

/**
 * Подключить обработчик `upgrade` для `/ws/events` (прочие пути → 404).
 * Возвращает `WebSocketServer` (поле `wss` хэндла приложения).
 */
export function attachEventWebSocket(deps: EventWebSocketDeps): WebSocketServer {
  const { server, auth, connection, eventBus, sessionManager, queueManager, processMessage, orchestrator, subscriptions, localOwnerResolver } = deps;
  // ADR-089 (standalone): нормализация владельца для авто-подписок (legacy-UUID
  // профиля `local` → `local`). Использует уже разрешённый набор id (sync-кэш,
  // наполняется снимком `connect`/`onSessionMaterialized`); до первого разрешения
  // — тождество (fail-safe, видимость не расширяется).
  if (localOwnerResolver) {
    subscriptions.setOwnerNormalizer((owner) =>
      localOwnerResolver.isLocalOwnerCached(owner) ? LOCAL_USER_ID : owner,
    );
  }
  // WebSocket /ws/events
  const wss = new WebSocketServer({ noServer: true });

  // ADR-089 (инвариант): новая сессия, о которой хаб узнаёт из
  // `session.created`/`session.fork.created` в **её собственном** канале
  // (импорт `remote/transfer.ts`, роуты), автоматически подписывает клиентов
  // владельца — без переподключения. Роуты и снимок подписывают клиента ДО
  // publish → форварда нет, дублей не возникает. Записи, опубликованные в канал
  // родителя (тул `task`), обрабатывает per-client `handler` выше.
  const unsubCreatedSession = eventBus.subscribeAll((event) => {
    const created = extractCreatedSession(event);
    if (!created || created.id !== event.sessionId) return;
    subscriptions.subscribeToNewSession(created.owner, created.id, event);
  });
  wss.on('close', () => unsubCreatedSession());

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '', `http://${request.headers.host}`);

    if (url.pathname === '/ws/events') {
      // Аутентификация: либо валидный Bearer API-ключ (CLI/API-клиенты), либо
      // cookie-сессия v2 (server-identity/local) — браузер не может ставить
      // Authorization-заголовок на WebSocket, поэтому UI полагается на cookie.
      const cookieContext = {
        req: {
          header: (name: string): string | undefined => {
            const v = request.headers[name.toLowerCase()];
            return Array.isArray(v) ? v[0] : v;
          },
        },
      };
      const user = auth.getCurrentUser(cookieContext);

      if (!user) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      // B1: долгоживущий канал переаутентифицируется на каждом такте (клиент
      // шлёт `ping` раз в 30 с). Перепроверяем **только** cookie-сессию: Bearer
      // api-key/service-key срока жизни не имеет и закрытию по TTL не подлежит.
      const sessionBound = hasSessionCookieHeader(request.headers.cookie);

      wss.handleUpgrade(request, socket, head, async (ws: WebSocket) => {
        const clientId = `ws-events-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        // ADR-118 §8: гейт минимальной версии клиента (fail-closed).
        // Клиент обязан заявить модель сообщений (`messageModel=2`) — иначе
        // соединение не устанавливается: молча работать со старым протоколом
        // нельзя (расхождение порядка и догона даёт тихо испорченную ленту).
        if (!isSupportedMessageModelParam(url.searchParams.get(MESSAGE_MODEL_QUERY_PARAM))) {
          try {
            ws.close(MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE, MESSAGE_MODEL_UNSUPPORTED_REASON);
          } catch { /* ignore */ }
          return;
        }

        // ADR-118 §6: догон — клиент передаёт номер последнего виденного
        // события (`since`); сервер сначала отдаёт журнал строго после него,
        // затем живые события (без разрыва и без дублей).
        const sinceSeq = parseSinceParam(url.searchParams.get('since'));

        // ADR-094: активное WS-соединение — в streams_active (не в гистограмме).
        const streams = deps.metrics?.gauge(
          'synth_http_streams_active',
          'Number of active long-lived streams (SSE/WebSocket).',
        );
        streams?.inc();
        let streamReleased = false;
        const releaseStream = (): void => {
          if (streamReleased) return;
          streamReleased = true;
          streams?.dec();
        };

        const unsubs: Array<() => void> = [];
        /** Уже подписанные сессии клиента (идемпотентность точечной подписки). */
        const subscribed = new Set<string>();

        /**
         * ADR-118 §6: догон без разрыва и без дублей.
         * - `replaying` — идёт воспроизведение журнала: живые события
         *   складываются в `pending` (порядок «сначала журнал, потом живое»);
         * - `sentSeq` — максимальный номер события, уже отправленный клиенту
         *   по каждой сессии: события из журнала и живые не дублируются.
         */
        let replaying = sinceSeq !== null;
        const pending: BusEvent[] = [];
        const sentSeq = new Map<string, number>();

        const send = (event: BusEvent): void => {
          try {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify(event));
            }
          } catch { /* ignore */ }
        };

        /** Отправить событие, если оно ещё не было отправлено (дедуп по `eventSeq`). */
        const sendIfNew = (event: BusEvent): void => {
          const seq = event.eventSeq;
          if (typeof seq === 'number') {
            const last = sentSeq.get(event.sessionId) ?? 0;
            if (seq <= last) return;
            sentSeq.set(event.sessionId, seq);
          }
          send(event);
        };

        /** Доставка события: во время догона — в буфер, иначе — сразу. */
        const deliver = (event: BusEvent): void => {
          if (replaying) {
            pending.push(event);
            return;
          }
          sendIfNew(event);
        };

        /**
         * Обработчик событий подписанных сессий: доставка + авто-подписка на
         * дочернюю сессию саб-агента (паритет с managed `EventHub`). Тул `task`
         * публикует `session.created`/`child.message.added`/`subagent.resume.*` в
         * канал родителя — клиент на них уже подписан, а на ребёнка — нет.
         */
        const handler = (event: BusEvent): void => {
          deliver(event);
          const childId = extractChildSessionId(event);
          if (childId && childId !== event.sessionId) {
            // Владелец ребёнка — владелец родителя (fork.ts наследует userId/ownerId),
            // поэтому подписываем клиентов того же пользователя, что получил событие:
            // это не расширяет видимость (клиент уже видел родителя).
            subscriptions.subscribeToSession(user.id, childId);
          }
        };

        /** Точечная подписка клиента на сессию (idempotent); true — подписка новая. */
        const subscribe = (sessionId: string): boolean => {
          if (subscribed.has(sessionId)) return false;
          subscribed.add(sessionId);
          // ADR-118 §4: адресная доставка — событие с `recipient` получает
          // только подписчик с совпадающим `userId`.
          unsubs.push(eventBus.subscribe(sessionId, handler, { userId: user.id }));
          return true;
        };

        // Снятие регистрации в реестре подписок (ADR-089) — на close/error.
        let unregister: (() => void) | null = null;

        if (connection.connected) {
          // Гибрид: события удалённых сессий (remote:<id>) публикует мост —
          // подписываемся на все события (без дублей для локальных).
          // `userFacing`: это UI-клиент — он может ответить на `permission.asked`.
          // Личный канал пользователя (события `user_settings.updated`, канал = id
          // пользователя) этой подпиской уже покрыт: `subscribeAll` отдаёт всё.
          unsubs.push(eventBus.subscribeAll(handler, { userFacing: true }));
        } else {
          // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) входит в
          // снимок подписок — иначе такие сессии остаются без подписчиков.
          const ownerIds = localOwnerResolver
            ? [...(await localOwnerResolver.resolveLocalOwnerIds())]
            : undefined;
          // Нужны только id сессий владельца — лёгкая выборка (без истории).
          // `includeArchived: true`: подписка — по владельцу, а не по активности;
          // иначе клиент, подключившийся после архивации (в т.ч. каскадной),
          // не получал бы события канала архивной сессии (инвариант 27).
          const allSessions = await sessionManager.listSessions(
            { userId: 'local', ownerIds },
            { includeArchived: true },
          );
          for (const s of allSessions) {
            subscribe(s.id);
          }
          // ADR-101: инстансные события (прогон пайплайна) — прогон не сессия,
          // поэтому per-session подписки его не касаются. Клиент подписывается на
          // инстансный канал шины (в гибриде его покрывает `subscribeAll`).
          subscribe(INSTANCE_EVENT_CHANNEL);
          // PROP-154 (Ф2): личный канал пользователя (`channelId = id
          // пользователя`) — сюда публикуется `user_settings.updated`. Без этой
          // подписки событие не доходило никому (0 subscribers) и второй клиент
          // того же пользователя не обновлял списки «Избранного». Только
          // **свой** канал: чужой id канала клиент не подписывает (в managed-хабе
          // то же правило — `EventHub._subscribeClientToUserChannel`).
          subscribe(user.id);
          // ADR-089: сессии, материализованные funnel'ом (`RequestSessionService`)
          // ПОСЛЕ этого снимка, доставляются точечной подпиской владельца —
          // `onSessionMaterialized` → `subscribeToSession`.
          unregister = subscriptions.register({ userId: user.id, subscribe, send });
        }

        ws.send(JSON.stringify({
          type: 'connected',
          client_id: clientId,
        }));

        // ADR-118 §6: догон — сначала журнал сессии (строго после `since`),
        // затем живые события. Подписка к этому моменту уже зарегистрирована
        // (иначе был бы пропуск), а события, пришедшие за время воспроизведения,
        // лежат в буфере и уйдут следом — дубли отсекаются по `eventSeq`.
        if (sinceSeq !== null) {
          // Номер события глобальный (ADR-118 §6) — журналы разных сессий
          // сливаются в один порядок по номеру (иначе порядок между сессиями
          // был бы произвольным).
          const replay: BusEvent[] = [];
          for (const sessionId of subscribed) {
            replay.push(...eventBus.since(sessionId, sinceSeq));
          }
          replay.sort((a, b) => (a.eventSeq ?? 0) - (b.eventSeq ?? 0));
          for (const event of replay) sendIfNew(event);
        }
        replaying = false;
        for (const event of pending) sendIfNew(event);
        pending.length = 0;

        /**
         * B1: срок cookie-сессии истёк? Переаутентификация идёт через тот же
         * `getCurrentUser`, который читает **живой** TTL
         * (`LocalAuthConfig.sessionMaxAgeSeconds` → `auth.sessionMaxAgeMinutes`):
         * сокращение TTL в админке действует и на уже открытые каналы.
         */
        const sessionExpired = (): boolean =>
          sessionBound && auth.getCurrentUser(cookieContext) === null;

        /** Закрыть канал кодом `4401` и снять подписки (B1). */
        const closeExpiredSession = (): void => {
          // Подписки снимаем сразу (cleanup идемпотентен): события не должны
          // продолжать течь в сокет, который уже закрывается.
          cleanup();
          try {
            ws.close(SESSION_EXPIRED_CLOSE_CODE, SESSION_EXPIRED_CLOSE_REASON);
          } catch { /* уже закрыт */ }
        };

        /**
         * B1: переаутентификация **по таймеру**, независимо от входящих кадров.
         * Клиент шлёт `ping` только при простое ≥ 25 с, поэтому при живом потоке
         * событий (активный ход, фоновая работа) канал не проверялся вообще и
         * `4401` не приходил никогда. Таймер снимается в `cleanup()` (в т.ч. из
         * `closeExpiredSession`), `unref()` — чтобы не держать процесс при
         * завершении (как у остальных таймеров проекта, `engine/turn-heartbeat.ts`).
         */
        const reauthTimer = setInterval(() => {
          if (sessionExpired()) closeExpiredSession();
        }, deps.reauthIntervalMs ?? REAUTH_INTERVAL_MS);
        // `unref` есть у таймеров Node; в тестовых средах может отсутствовать.
        if (typeof reauthTimer.unref === 'function') reauthTimer.unref();

        ws.on('message', (raw: Buffer) => {
          // B1: истёкшая сессия — кадр не обрабатывается вообще: `send_message`/
          // `permission_reply` не должны попасть в очередь, а `ping` (такт
          // клиента) закрывает канал.
          if (sessionExpired()) {
            closeExpiredSession();
            return;
          }
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'ping') {
              ws.send(JSON.stringify({ type: 'pong' }));
            } else if (msg.type === 'send_message') {
              const sid = msg.session_id;
              if (!sid || !msg.content?.trim()) return;

              const streamId = msg.stream_id || generateStreamId();

              // ADR-104: режим отправки. `steer` — вмешательство в активный
              // ход, `interrupt` — прерывание текущей генерации (ход при этом
              // НЕ завершается).
              const mode = isSteerMode(msg.mode) ? msg.mode : DEFAULT_STEER_MODE;
              // Для `steer`/`interrupt` подтверждение уходит после приёма
              // сообщения (иначе «queued» означало бы принятое, но отброшенное).
              const steerMode = mode !== 'queue';

              (async () => {
                // Гибрид: remote-сессия (`remote:<id>`) — промпт уходит на удалённый
                // backend (raw Response, тело не читаем), события возвращаются через
                // RemoteEventBridge. Локальный оркестратор не запускается.
                if (isRemoteRef(sid)) {
                  const remote = connection.client;
                  if (!remote) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: { error: 'Удалённый сервер не подключён' },
                      timestamp: nowISO(),
                    }));
                    return;
                  }
                  // Ack обычной отправки уходит сразу (как в локальной ветке):
                  // тип удалённой сессии локальная сторона не знает — запрет
                  // ввода в ребёнка решает **удалённый** backend (он же
                  // отвечает 403 `SUBAGENT_INPUT_BLOCKED`, а этот код
                  // проксируется клиенту как есть).
                  if (!steerMode) {
                    ws.send(JSON.stringify({
                      type: 'queued',
                      session_id: sid,
                      stream_id: streamId,
                      mode,
                      // ADR-104 (этап 3): единый контракт режима — клиенту всегда
                      // видно, какой режим применён и применился ли он.
                      mode_applied: true,
                      timestamp: nowISO(),
                    }));
                  }
                  try {
                    // ADR-104 (этап 3): режим доезжает до удалённой стороны —
                    // раньше WS-путь терял `mode`, и удалённая сессия всегда
                    // работала как `queue`.
                    const response = await remote.promptSession(toLocalId(sid), {
                      content: msg.content.trim(),
                      messageId: streamId,
                      ...(msg.agent_role ? { agent: msg.agent_role } : {}),
                      ...(msg.provider ? { provider: msg.provider } : {}),
                      ...(msg.model ? { model: msg.model } : {}),
                      ...(steerMode ? { mode } : {}),
                    });
                    if (steerMode) {
                      // Удалённая сторона применила режим → отвечает `202`
                      // (ack без SSE-тела); иначе режим не применён (нет
                      // активного хода на удалённой стороне или старая версия) —
                      // сообщение ушло обычной очередью.
                      const modeApplied = response.status === 202;
                      await response.body?.cancel().catch(() => {});
                      ws.send(JSON.stringify({
                        type: 'queued',
                        session_id: sid,
                        stream_id: streamId,
                        mode,
                        mode_applied: modeApplied,
                        timestamp: nowISO(),
                      }));
                    }
                  } catch (err) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: { error: err instanceof Error ? err.message : String(err) },
                      timestamp: nowISO(),
                    }));
                  }
                  return;
                }

                // ADR-148 (этап 4): приёму нужны только метаданные (тип сессии,
                // настройки, `status`, `currentStream`, очередь) — история в этом
                // обработчике не используется (длина — `countMessages`).
                const session = await sessionManager.getSessionMeta(sid);
                if (!session) {
                  ws.send(JSON.stringify({
                    type: 'error',
                    session_id: sid,
                    data: { error: 'Session not found' },
                    timestamp: nowISO(),
                  }));
                  return;
                }

                // Решение владельца: пользовательский ввод в дочернюю сессию
                // саб-агента запрещён (UI + ядро). WS-путь минует HTTP-роут
                // промпта, поэтому проверка здесь — та же по типу сессии.
                // Отказ — **до** построения сообщения и постановки в очередь.
                if (isSubagentChildSession(session)) {
                  ws.send(JSON.stringify({
                    type: 'error',
                    session_id: sid,
                    data: {
                      error: 'Ввод пользователя в дочернюю сессию саб-агента запрещён — указания передаёт родительский агент',
                      code: SUBAGENT_INPUT_BLOCKED_CODE,
                    },
                    timestamp: nowISO(),
                  }));
                  return;
                }

                // ACL модели: кадр `send_message` минует HTTP-приём промпта,
                // поэтому проверка — здесь, **до** постановки в очередь. Принципал
                // тот же, что у HTTP и движка (владелец сессии; снимок запроса —
                // только если это он самый), код отказа тот же.
                if (deps.modelAccess) {
                  const forbidden = await findForbiddenModelAccess({
                    gate: deps.modelAccess,
                    session,
                    snapshot: {
                      userId: user.id,
                      roles: user.roles ?? [],
                      groups: user.groups ?? [],
                    },
                    pairs: [{
                      provider: msg.provider || session.settings.provider,
                      model: msg.model || session.settings.model,
                    }],
                  });
                  if (forbidden) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: {
                        error: 'Модель недоступна этому пользователю — выберите другую',
                        code: 'MODEL_FORBIDDEN',
                        details: forbidden,
                      },
                      timestamp: nowISO(),
                    }));
                    return;
                  }
                }

                // Ack `queued` отправляется **после успешной постановки** в
                // очередь (см. блок ниже): иначе клиент получил бы «принято» и
                // следом «ошибка» (тип сессии, ACL модели, **hard-бюджет**).
                // `seq` — позиционный номер; фактическое значение выдаёт порт при
                // материализации записи (`storage/message-write.ts`,
                // `prepareMessageForAppend`), здесь достаточно счётчика истории.
                const messageCount = (await sessionManager.countMessages(sid)) ?? 0;
                const message: Message = {
                  id: streamId,
                  role: MessageRole.USER,
                  seq: messageCount + 1,
                  origin: 'local',
                  parts: [makeTextPart(msg.content.trim())],
                  content: msg.content.trim(),
                  createdAt: nowISO(),
                  disabled: false,
                  pinned: false,
                  hidden: false,
                  author: 'local',
                  agentRole: msg.agent_role || session.settings.agentRole,
                  provider: msg.provider || session.settings.provider,
                  model: msg.model || session.settings.model,
                  metadata: { stream_id: streamId },
                };

                // ADR-106 Ф4: принципал ввода фиксируется **при приёме ввода**
                // (постановка в очередь) — не пересчитывается при исполнении.
                // ADR-140 Ф2: вместе с принципалом — снимок групп пользователя
                // (локальная cookie-сессия; claim'а IdP в standalone нет, но
                // контракт группы единый).
                const turnPrincipal = resolveUserPrincipal(user.id, user.roles ?? [], user.groups ?? []);

                // ADR-104: `steer` — вмешательство в активный ход, `interrupt` —
                // прерывание текущей генерации (ход НЕ завершается). Если хода
                // нет — обычная очередь (сообщение начнёт новый ход).
                if (steerMode && (session.status?.blocked || queueManager.isRunning(sid))) {
                  const interruptMode = mode === 'interrupt';
                  const steerResult = await enqueueSteerMessage(
                    sessionManager, eventBus, sid, message, MAX_STEER_INJECTIONS_PER_TURN,
                    (msgSid, steerMsg) => orchestrator.obfuscateUserMessageForHistory(msgSid, steerMsg),
                    // ADR-106 Ф4: принципал ввода фиксируется при постановке в
                    // очередь; инъекция не создаёт новый ход (ADR-104).
                    {
                      interrupt: interruptMode,
                      ...(turnPrincipal ? { principal: turnPrincipal } : {}),
                    },
                  );
                  if (!steerResult.accepted) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: {
                        error: `Достигнут лимит вмешательств в ход (макс. ${MAX_STEER_INJECTIONS_PER_TURN})`,
                        code: STEERING_ERROR_CODES.limitExceeded,
                      },
                      timestamp: nowISO(),
                    }));
                    return;
                  }
                  if (interruptMode) {
                    // Прерываем текущую генерацию (ход продолжается) — сообщение
                    // уже в очереди инъекций, поэтому инъекция гарантированно
                    // попадёт в ход на ближайшей границе шага.
                    const liveStreamId = session.currentStream?.streamId;
                    if (liveStreamId) orchestrator.interrupt(liveStreamId);
                  }
                  ws.send(JSON.stringify({
                    type: 'queued',
                    session_id: sid,
                    stream_id: streamId,
                    mode,
                    // ADR-104 (этап 3): локальная сторона применила режим сама.
                    mode_applied: true,
                    timestamp: nowISO(),
                  }));
                  return;
                }

                let result: Awaited<ReturnType<typeof enqueueUserMessage>>;
                try {
                  result = await enqueueUserMessage(
                    sessionManager, eventBus, sid, message, queueManager, processMessage,
                    (msgSid, msg) => orchestrator.obfuscateUserMessageForHistory(msgSid, msg),
                    {
                      ...(turnPrincipal ? { principal: turnPrincipal } : {}),
                      ...(deps.budgetAdmission
                        ? { admission: (sidInner: string, msg: Message) => deps.budgetAdmission!(sidInner, msg) }
                        : {}),
                    },
                  );
                } catch (err) {
                  // ADR-157: hard-бюджет — кадр ошибки вместо постановки в очередь.
                  if (err instanceof BudgetExhaustedError) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: { error: err.message, code: err.code, details: err.details },
                      timestamp: nowISO(),
                    }));
                    return;
                  }
                  throw err;
                }

                // Ack `queued` — только теперь, когда сообщение реально лежит в
                // очереди: отказ шва бюджета (`BudgetExhaustedError`) или
                // переполнение очереди уже отправили свой кадр, и «принято»
                // рядом с ним было бы ложью (клиент нарисовал бы реплику,
                // которой не существует).
                if (!steerMode && result) {
                  ws.send(JSON.stringify({
                    type: 'queued',
                    session_id: sid,
                    stream_id: streamId,
                    mode,
                    // ADR-104 (этап 3): единый контракт режима — клиенту всегда
                    // видно, какой режим применён и применился ли он.
                    mode_applied: true,
                    timestamp: nowISO(),
                  }));
                }

                if (!result) {
                  ws.send(JSON.stringify({
                    type: 'queue.stalled',
                    session_id: sid,
                    data: { pending_count: session.pendingMessages.length },
                    timestamp: nowISO(),
                  }));
                }
              })().catch(() => {});
            } else if (msg.type === 'cancel') {
              const sid = msg.session_id;
              if (!sid) return;

              (async () => {
                // ADR-148: нужен только `currentStream.streamId` — метаданные.
                const session = await sessionManager.getSessionMeta(sid);
                if (session?.currentStream) {
                  const streamId = session.currentStream.streamId;
                  // Правка — точечная, под локом порта (`mutateMeta`): полный
                  // снимок затирал конкурентную запись процессора (частичный
                  // ответ/дозапись сообщений). `currentStream` перечитывается
                  // мутатором: если стрим уже завершён — ничего не пишем.
                  // `updatedAt` двигается — паритет с прежним `updateSession`.
                  const cancelled = await sessionManager.mutateMeta(sid, (meta) => {
                    if (!meta.currentStream) return false;
                    meta.currentStream.cancelled = true;
                    return true;
                  });
                  if (cancelled.found && cancelled.value) orchestrator.cancel(streamId);
                }
                queueManager.stop(sid);
              })().catch(() => {});
            } else if (msg.type === 'permission_reply') {
              const sid = msg.session_id;
              const approvalId = msg.approval_id;
              if (!sid || !approvalId) return;

              // Новый формат: { action: 'allow'|'deny', once?: boolean }.
              // Старый формат { approved: boolean } остаётся совместимым.
              const action = msg.action === 'allow' || msg.action === 'deny' ? msg.action : undefined;
              // ADR-106 Ф0: аддитивные поля `principal`/`turn_id` — ответ
              // привязывается к принципалу и ходу. Невалидные/отсутствующие →
              // поля не публикуются, поведение прежнее.
              const principal = parsePermissionPrincipal(msg.principal);
              const turnId = typeof msg.turn_id === 'string' && msg.turn_id.trim() !== '' ? msg.turn_id : undefined;

              // Гибрид: ожидающий ask живёт на удалённом backend (`remote:<id>`).
              // Ответ пересылается туда; локальный `permission.replied` не
              // публикуется — удалённая сторона опубликует его сама, а мост
              // событий принесёт `session.updated` в UI.
              if (isRemoteRef(sid)) {
                const remote = connection.client;
                if (!remote) {
                  ws.send(JSON.stringify({
                    type: 'error',
                    session_id: sid,
                    data: { error: 'Удалённый сервер не подключён' },
                    timestamp: nowISO(),
                  }));
                  return;
                }
                const relayBody = buildRemotePermissionReplyBody({
                  action,
                  approved: msg.approved,
                  once: msg.once,
                  turn_id: turnId,
                  digest: msg.digest,
                });
                (async () => {
                  const result = await relayRemotePermissionReply(remote, toLocalId(sid), approvalId, relayBody);
                  if (!result.ok) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: {
                        error: result.error,
                        ...(result.code ? { code: result.code } : {}),
                      },
                      timestamp: nowISO(),
                    }));
                  }
                })().catch(() => {});
                return;
              }

              // ADR-106 Ф3: ответ принимает только **носитель покрывающего
              // гранта** (реестр подтверждений). Реестр не задан — слой
              // Authority выключен/в shadow, поведение прежнее.
              const registry = deps.approvalRegistry;
              if (!registry) {
                eventBus.publish(sid, 'permission.replied', {
                  approval_id: approvalId,
                  session_id: sid,
                  approved: action !== undefined ? action === 'allow' : msg.approved === true,
                  ...(action ? { action } : {}),
                  ...(typeof msg.once === 'boolean' ? { once: msg.once } : {}),
                  ...(principal ? { principal } : {}),
                  ...(turnId ? { turn_id: turnId } : {}),
                });
                return;
              }

              (async () => {
                // Принципал-отвечающий — **аутентифицированный** (клиенту не
                // доверяем): подтверждать может только носитель гранта.
                const responder: AuthorityPrincipal = {
                  kind: 'user',
                  id: user.id,
                  roles: user.roles ?? [],
                  groups: user.groups ?? [],
                };
                const claim = await registry.claim(approvalId, sid, responder, {
                  ...(turnId ? { turnId } : {}),
                  ...(typeof msg.digest === 'string' && msg.digest !== '' ? { digest: msg.digest } : {}),
                });
                if (!claim.ok) {
                  // Отказ: подтверждение не принимается (нет гранта / повторный
                  // ответ / чужой ход) — действие не выполняется.
                  eventBus.publish(sid, 'permission.replied', {
                    approval_id: approvalId,
                    session_id: sid,
                    approved: false,
                    action: 'deny',
                    reason: claim.reason,
                  });
                  ws.send(JSON.stringify({
                    type: 'error',
                    session_id: sid,
                    data: {
                      error: `Подтверждение не принято: ${claim.reason}`,
                      code: 'APPROVAL_DENIED',
                    },
                    timestamp: nowISO(),
                  }));
                  return;
                }
                eventBus.publish(sid, 'permission.replied', {
                  approval_id: approvalId,
                  session_id: sid,
                  approved: action !== undefined ? action === 'allow' : msg.approved === true,
                  ...(action ? { action } : {}),
                  ...(typeof msg.once === 'boolean' ? { once: msg.once } : {}),
                  // Привязка — из реестра (серверный источник истины).
                  principal: responder,
                  turn_id: claim.binding?.turnId,
                  digest: claim.binding?.digest,
                });
              })().catch(() => {});
            } else if (msg.type === 'permission_hold') {
              const sid = msg.session_id;
              const approvalId = msg.approval_id;
              if (!sid || !approvalId) return;

              // «Остановить таймер»: удалённая сессия — пересылаем hold туда
              // (там живёт ожидающий ask); локальная — паритет с backend
              // (`permission.hold` в шину сессии).
              if (isRemoteRef(sid)) {
                const remote = connection.client;
                if (!remote) {
                  ws.send(JSON.stringify({
                    type: 'error',
                    session_id: sid,
                    data: { error: 'Удалённый сервер не подключён' },
                    timestamp: nowISO(),
                  }));
                  return;
                }
                (async () => {
                  const result = await relayRemotePermissionReply(
                    remote,
                    toLocalId(sid),
                    approvalId,
                    { action: 'hold' },
                  );
                  if (!result.ok) {
                    ws.send(JSON.stringify({
                      type: 'error',
                      session_id: sid,
                      data: {
                        error: result.error,
                        ...(result.code ? { code: result.code } : {}),
                      },
                      timestamp: nowISO(),
                    }));
                  }
                })().catch(() => {});
                return;
              }

              eventBus.publish(sid, 'permission.hold', {
                approval_id: approvalId,
                session_id: sid,
              });
            }
          } catch { /* ignore parse errors */ }
        });

        const cleanup = (): void => {
          // B1: таймер переаутентификации снимается здесь же, иначе после
          // закрытия сокета он продолжал бы тикать (утечка на каждое соединение).
          clearInterval(reauthTimer);
          releaseStream();
          unregister?.();
          unregister = null;
          for (const unsub of unsubs) unsub();
          unsubs.length = 0;
        };

        ws.on('close', cleanup);

        ws.on('error', cleanup);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });
  return wss;
}
