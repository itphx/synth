/**
 * HTTP-контур скоупа сессии: MCP-скоуп (`GET/PUT /:id/mcp`), карта обфускации
 * (`GET /:id/secrets`) и дерево сессий (`GET /:id/children`, `GET /:id/tree`).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S12). Под-фабрики **монтируются внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанных блоков, поэтому:
 * - `GET /:id/secrets` — две привилегии по инварианту 36: карту (плейсхолдеры и
 *   маски) видит владелец/`ADMIN` **и** `AUDITOR`, значения — только владелец/
 *   `ADMIN` по явному `?with_secrets=1` (ADR-151, аудит F-4: `with_secrets` —
 *   намерение, а не право); форма ответа — единый шов
 *   `server/session-secrets.ts` (тот же у backend);
 * - `PUT /:id/mcp` — `settings.mcpToolSettings`-контур (`mcpServers`/
 *   `mcpDisabledServers`) — security-поле сессии (инвариант 33): managed backend
 *   регистрирует собственный `/:id/mcp` **раньше** core-фабрики и сохраняет
 *   прежнюю, более строгую политику (владелец|ADMIN) — порядок регистрации
 *   оставляет её в силе;
 * - `children`/`tree` — лёгкие ответы: дети сериализуются тем же
 *   `serializeForReader` (своя привилегия раскрытия у каждого ребёнка, ADR-036),
 *   дерево отдаёт **сырые** сессии с вычищенными значениями секретов (та же
 *   привилегия раскрытия, что и в `GET /:id`);
 * - доступ к самой сессии решает прежний prefix-guard (инвариант 16), гибрид
 *   форвардится на сторону сессии (ADR-042, инвариант 7 — id в ответе
 *   нормализуются в `remote:`).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { sessionMcpUpdateSchema } from '@itphx/synth-shared';
import type { Session } from '@itphx/synth-shared';
import type { SessionManager, SessionTree } from '../../sessions/manager.js';
import type { ChatOrchestrator } from '../../index.js';
import type { EventBus } from '../../events/bus.js';
import { redactSessionSecretValues, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
// PROP-145 (закрытие долга): DTO `GET /:id/secrets` — один шов для core и backend
// (плейсхолдеры с источником + значения только по `?with_secrets=1`).
import { buildSessionSecretsPayload, wantsSessionSecretValues } from '../session-secrets.js';
import { isRemoteRef, toLocalId, toRemote, toRemoteRef } from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { SessionRemoteForward } from './remote-forward.js';
import type { SerializeSessionForReader } from './sessions-common.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * Минимум сессии для решения о раскрытии значений секретов (`ownerId`/`userId`) —
 * тот же структурный тип, что `SessionSecretsSubject` в `routes/sessions.ts`
 * (импорт оттуда дал бы цикл «фабрика ↔ под-фабрика»).
 */
export type SessionSecretsSubject = Pick<Session, 'ownerId' | 'userId'>;

/** Тексты ответов группы скоупа (i18n инстанса, `SessionRouteMessages`). */
export interface SessionScopeRouteMessages {
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
}

/** Право раскрыть значения секретов сессии (шов фабрики сессий, ADR-036). */
type ResolveCanRevealSecrets = (
  c: Context,
  session: SessionSecretsSubject,
  userId?: string,
) => Promise<boolean>;

/** Право читать саму карту обфускации (плейсхолдеры/маски, ADR-151). */
type ResolveCanReadSecretMasks = (
  c: Context,
  session: Session,
  userId?: string,
) => Promise<boolean>;

/** Зависимости скоупа сессии (`mcp`/`secrets`). */
export interface SessionScopeRoutesDeps {
  requireAuth: Middleware;
  sessionManager: SessionManager;
  orchestrator: ChatOrchestrator;
  eventBus: EventBus;
  /** Реестр агентов для сериализации сводки сессии. */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  messages: SessionScopeRouteMessages;
  hasRemoteGetter: boolean;
  resolveClient: () => RemoteBackendClient | undefined;
  /** Преобразовать `RemoteError` в HTTP-ответ API v2 (общий шов фабрики). */
  mapRemoteError: (c: Context, err: unknown) => Response | undefined;
  resolveCanRevealSecrets: ResolveCanRevealSecrets;
  resolveCanReadSecretMasks: ResolveCanReadSecretMasks;
}

/** Зависимости дерева сессий (`children`/`tree`). */
export interface SessionTreeRoutesDeps {
  requireAuth: Middleware;
  sessionManager: SessionManager;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  /** Ответ сессии с очисткой значений секретов по праву раскрытия. */
  serializeForReader: SerializeSessionForReader;
  /** Право раскрытия значений секретов (та же привилегия, что у `GET /:id`). */
  resolveCanRevealSecrets: ResolveCanRevealSecrets;
}

/**
 * API скоупа сессии (MCP + карта обфускации). Монтируется **внутрь** приложения
 * сессий (`app.route('/', …)`) — доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionScopeRoutes(deps: SessionScopeRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    orchestrator,
    eventBus,
    agentRegistry,
    messages,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    resolveCanRevealSecrets,
    resolveCanReadSecretMasks,
  } = deps;

  // ===== ADR-071 §2.4: MCP-скоуп сессии (вкладка «Сессия»/MCP) =====
  //
  // Общая реализация для standalone/гибрида. Managed backend регистрирует
  // собственные `/:id/mcp` РАНЬШЕ core-фабрики и сохраняет прежнюю, более
  // строгую политику (владелец|ADMIN) — порядок регистрации оставляет её в силе.
  // Доступ core-версии — prefix-guard ресурса (инвариант 16).

  /** Эффективный MCP-скоуп сессии (включая отключённые серверы с причиной). */
  const buildSessionMcpPayload = async (session: Session) => {
    const servers = await orchestrator.resolveMcpServers(session);
    return {
      servers,
      enabled: servers.filter((s) => s.enabled).map((s) => s.name),
      disabled: servers.filter((s) => !s.enabled).map((s) => s.name),
      mcpServers: session.settings.mcpServers ?? [],
      mcpDisabledServers: session.settings.mcpDisabledServers ?? [],
    };
  };

  app.get('/:id/mcp', requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.getSessionMcp(toLocalId(id));
        return c.json(remote as Record<string, unknown>);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 этап 2: MCP-скоуп считается по настройкам/проекту сессии — истории
    // не требует (метаданные с очередью вместо полного документа).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    return c.json(await buildSessionMcpPayload(session));
  });

  app.put('/:id/mcp', requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        const remote = await remoteClient.updateSessionMcp(toLocalId(id), body);
        return c.json(remote as Record<string, unknown>);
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

    const body = await c.req.json().catch(() => ({}));
    const parsed = sessionMcpUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }

    const { name, enabled, mcpServers, mcpDisabledServers } = parsed.data;
    const known = new Set((await orchestrator.resolveMcpServers(session)).map((s) => s.name));
    const toValidate = name !== undefined
      ? [name]
      : [...(mcpServers ?? []), ...(mcpDisabledServers ?? [])];
    for (const serverName of toValidate) {
      if (!known.has(serverName)) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: `MCP-сервер "${serverName}" не найден` },
        }, 400);
      }
    }

    // Тоггл/список — метаданные сессии: точечная правка под локом порта
    // (история и очередь не перезаписываются). `updatedAt` двигается — паритет
    // с прежним `updateSession` (вкладка MCP меняет состояние хода).
    const scoped = await sessionManager.mutateMeta(id, (meta) => {
      if (name !== undefined) {
        // Точечный toggle: enabled → session.enabled; disabled → opt-out.
        const enabledList = new Set(meta.settings.mcpServers ?? []);
        const disabledList = new Set(meta.settings.mcpDisabledServers ?? []);
        if (enabled === false) {
          enabledList.delete(name);
          disabledList.add(name);
        } else {
          enabledList.add(name);
          disabledList.delete(name);
        }
        meta.settings.mcpServers = [...enabledList];
        meta.settings.mcpDisabledServers = [...disabledList];
      } else {
        if (mcpServers !== undefined) meta.settings.mcpServers = mcpServers;
        if (mcpDisabledServers !== undefined) meta.settings.mcpDisabledServers = mcpDisabledServers;
      }
      return meta.settings;
    });
    if (!scoped.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Свежий снимок — для события и ответа (запись могла пройти после чтения).
    const updatedSession = (await sessionManager.getSession(id)) ?? session;
    eventBus.publish(updatedSession.id, 'session.updated', serializeSession(updatedSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }));
    const payload = await buildSessionMcpPayload(updatedSession);
    // Живое обновление: включённые в сессии серверы подключаются сразу
    // (best-effort, вне хода) — панель показывает «подключён» без ожидания
    // первого сообщения; статусы уходят событием `mcp.updated` (`status`).
    // try/catch — моки/встраивания без метода не должны валить PUT.
    try {
      void orchestrator.ensureMcpServersConnected(payload.enabled).catch(() => {});
    } catch {
      /* необязательный шов: без него сервер подключится в начале хода */
    }
    return c.json(payload);
  });

  // ===== ADR-036: карта обфускации сессии (вкладка «Безопасность») =====
  //
  // Managed backend регистрирует собственный `/:id/secrets` раньше core-фабрики
  // (`createSessionSecretsGuard` — владелец|ADMIN значения, +AUDITOR маски) и
  // сохраняет эту политику. Core-версия обслуживает standalone/гибрид: право —
  // `resolveCanReadSecretMasks` (маски) и `resolveCanRevealSecrets` (значения).
  // Нет права на маски → 403; нет права на значения при `?with_secrets=1` → 403.
  //
  // PROP-145 (закрытие долга): форма ответа — `{sessionId, placeholders[], secrets}`
  // (`server/session-secrets.ts`, тот же шов у backend): по умолчанию `secrets`
  // содержит маски для legacy-значений и пусто для vault-ссылок; значения — только
  // по явному `?with_secrets=1` И при праве раскрытия (ADR-151, аудит F-4:
  // `with_secrets` — намерение, а не право).
  app.get('/:id/secrets', requireAuth, async (c) => {
    const id = c.req.param('id');
    const withSecrets = wantsSessionSecretValues(c.req.query('with_secrets'));
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        // Право раскрытия удалённой сессии решает её стор (там же и её роли);
        // `sessionId` в ответе — ссылка на сущность удалённого мира.
        const remote = (await remoteClient.getSessionSecrets(toLocalId(id), { withSecrets })) as Record<string, unknown>;
        return c.json({ ...remote, sessionId: toRemoteRef(toLocalId(id)) });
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
    // Две привилегии (инвариант 16: проверка — на границе, а не в сборке ответа).
    const canReadMasks = await resolveCanReadSecretMasks(c, session);
    if (!canReadMasks) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    }
    const canReveal = await resolveCanRevealSecrets(c, session);
    if (withSecrets && !canReveal) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    }
    return c.json(buildSessionSecretsPayload(session, { withSecrets: withSecrets && canReveal }));
  });
  return app;
}

/**
 * API дерева сессий (`GET /:id/children`, `GET /:id/tree`). Монтируется
 * **внутрь** приложения сессий — доступ решает единый prefix-guard
 * (инвариант 16); гибрид форвардится на сторону сессии (ADR-042).
 */
export function createSessionTreeRoutes(deps: SessionTreeRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    forwardRemoteSession,
    serializeForReader,
    resolveCanRevealSecrets,
    requireAuth,
  } = deps;

  app.get('/:id/children', requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: дети — сущности своего мира, id возвращаются с `remote:`.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.getSessionChildren(localId),
      (result) => (Array.isArray(result) ? result : []).map((child) => toRemote(child as Record<string, unknown>)),
    );
    if (forwarded) return forwarded;
    const children = await sessionManager.getChildren(id);
    // ADR-036: у детей своя привилегия раскрытия (владелец — свой).
    return c.json(await Promise.all(children.map((s) => serializeForReader(c, s))));
  });

  app.get('/:id/tree', requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: дерево — сырые сессии удалённого мира. `toRemote` переписывает
    // `id`, а `projectId`/`parentId` (camelCase сырой сессии) — отдельно.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.getSessionTree(localId),
      (result) => {
        const mapNode = (node: unknown): unknown => {
          if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
          const record = { ...(node as Record<string, unknown>) };
          const raw = record.session;
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const session = toRemote(raw as Record<string, unknown>) as Record<string, unknown>;
            if (typeof session.projectId === 'string') session.projectId = toRemoteRef(session.projectId);
            if (typeof session.parentId === 'string') session.parentId = toRemoteRef(session.parentId);
            record.session = session;
          }
          if (Array.isArray(record.children)) record.children = record.children.map(mapNode);
          return record;
        };
        return mapNode(result);
      },
    );
    if (forwarded) return forwarded;
    const tree = await sessionManager.getSessionTree(id);
    // ADR-036: дерево отдаёт СЫРЫЕ сессии — значения секретов вычищаются
    // на копии (та же привилегия раскрытия, что и в `GET /:id`).
    const redactNode = async (node: SessionTree): Promise<SessionTree> => {
      const session = node.session;
      let visible = session;
      if (session) {
        const canReveal = await resolveCanRevealSecrets(c, session);
        visible = canReveal ? session : redactSessionSecretValues(session);
      }
      return {
        session: visible,
        children: await Promise.all(node.children.map(redactNode)),
      };
    };
    return c.json(await redactNode(tree));
  });
  return app;
}
