/**
 * HTTP-контур создания сессии — `POST /`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S11) вместе с `routes/sessions-crud.ts` и отделён
 * от CRUD на шаге S14 (норма размера). Под-фабрика **монтируется внутрь**
 * приложения сессий (`app.route('/', …)`) ровно на месте прежнего блока —
 * порядок регистрации маршрутов не менялся.
 *
 * Поведение дословно прежнее: гибридный форвард создания в удалённый мир
 * (ADR-042), проекция `allowedProjects` до RBAC и до порта (ADR-052),
 * проверки идентификаторов **из тела** — `parentId` (доступ на запись,
 * инвариант 32) и `projectId` (право редактирования; архивный проект →
 * `409 PROJECT_ARCHIVED`), ACL модели и allowlist проекта до создания,
 * канонические `icon`/`color`, создание через funnel `RequestSessionService`
 * (ADR-089; без него — прямой materialization-примитив), точечная запись
 * `ownerId` (`mutateMeta`, инвариант 2) и `session.created` в шину после
 * подписки EventHub (инвариант 18).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  isProjectColorKey,
  isProjectIconKey,
  PROJECT_COLOR_KEYS,
  PROJECT_ICON_KEYS,
} from '@itphx/synth-shared';
import type { SessionSettings } from '@itphx/synth-shared';
import type { ContextOptimizer, RequestSessionService } from '../../index.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
import {
  applyAgentModelPolicy,
  assignAgentModelSettings,
  resolveAgentDefinitionForRole,
} from '../../engine/agents/agent-model-policy.js';
import { resolveAgentPairForPolicy } from '../session-agent-model.js';
import {
  projectDefaultAgentIfAllowed,
  resolveProjectConstraints,
} from '../../models/project-llm.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
// Инвариант 31 (проекция service-key): доступ к проекту сессии — до порта и RBAC.
import { checkServiceProjectProjection } from '../service-scope.js';
import { toLocalId, toRemote } from '../../remote/aggregate.js';
// ACL моделей: общий резолвер доступа — один на приём, создание и правку сессии.
import type { ModelAccessOwnerSubject, ModelPairRef } from '../../models/model-access.js';
import type { EventBus } from '../../events/bus.js';
import type { SessionRoutesCommonDeps } from './sessions-common.js';

/** Сообщение о недопустимом значении метаданных с перечнем допустимых ключей. */
function invalidMetaMessage(label: 'icon' | 'color', value: unknown, allowed: readonly string[]): string {
  return `Недопустимое значение ${label}: "${String(value)}". Допустимые: ${allowed.join(', ')}`;
}

/** Зависимости создания сессии (`POST /`). */
export interface SessionCreateRoutesDeps extends SessionRoutesCommonDeps {
  eventBus: EventBus;
  /** Реестр агентов для сериализации сводки созданной сессии. */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  contextOptimizer?: ContextOptimizer;
  /** Хранилище проектов (дефолтный агент проекта при создании сессии). */
  projectStore?: ProjectStoreLike;
  /** ADR-089: единый funnel создания сессий (не задан — прямой `createSession`). */
  requestSessionService?: RequestSessionService;
  /** Владелец при создании сессии (по умолчанию `resolveUserId`). */
  resolveOwner: (c: Context) => string | Promise<string>;
  /** Агент по умолчанию для новой сессии без `settings.agentRole`. */
  resolveDefaultAgent: () => string | Promise<string>;
  /** EventHub-хук (backend): подписка до publish. */
  onSessionCreated?: (userId: string, sessionId: string) => void | Promise<void>;
  /** F-P1 (инвариант 32): доступ к `parentId` из тела (вид доступа — write). */
  ensureParentAccess: (c: Context, parentId: string, owner: string) => Promise<Response | null>;
  /** F-P1b (инвариант 32): право редактирования проекта из тела. */
  ensureProjectEditAccess: (
    c: Context,
    projectId: string | undefined,
    userId: string,
    checkOpts?: { rejectArchived?: boolean },
  ) => Promise<Response | null>;
  /** ACL моделей (шов фабрики сессий). */
  ensureModelAccess: (
    c: Context,
    subject: ModelAccessOwnerSubject,
    pairs: readonly ModelPairRef[],
  ) => Promise<Response | null>;
  /** Ограничения проекта (`project.llm`) — allowlist агента/модели. */
  ensureProjectLlmConstraints: (
    c: Context,
    args: {
      projectId: string | undefined;
      agentRole?: string | undefined;
      provider?: string | undefined;
      model?: string | undefined;
    },
  ) => Promise<Response | null>;
}

/**
 * Создание сессии (`POST /`). Монтируется **внутрь** приложения сессий —
 * доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionCreateRoutes(deps: SessionCreateRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    agentRegistry,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
    resolveUserId,
    resolveOwner,
    resolveDefaultAgent,
    ensureParentAccess,
    ensureProjectEditAccess,
    ensureModelAccess,
    ensureProjectLlmConstraints,
    onSessionCreated,
  } = deps;

  app.post('/', requireAuth, scoped('sessions:create'), async (c) => {
    const body = await c.req.json().catch(() => ({}));

    // Гибрид: создание удалённой сессии на backend (только при настроенном геттере).
    if (hasRemoteGetter && body.origin === 'remote') {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const forwarded: Record<string, unknown> = { ...body };
      delete forwarded.origin;
      if (typeof forwarded.project_id === 'string') forwarded.project_id = toLocalId(forwarded.project_id);
      if (typeof forwarded.projectId === 'string') forwarded.projectId = toLocalId(forwarded.projectId);
      try {
        const created = (await remoteClient.createSession(forwarded)) as Record<string, unknown>;
        return c.json(toRemote(created), 201);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const owner = await resolveOwner(c);

    // F-P1 (security-аудит, HIGH): `parentId` — ссылка на ресурс, приходящая в
    // ТЕЛЕ запроса; проверка доступа к родителю — ДО создания сессии (инвариант
    // 16). Иначе автор наследует правила чужой сессии (ADR-029) и получает
    // запись грантов в неё. Нестроковое/пустое значение — «родителя нет»
    // (ссылка на ресурс — строковый id; такая форма вне контракта).
    const parentIdRaw = body.parent_id || body.parentId;
    const parentId = typeof parentIdRaw === 'string' && parentIdRaw !== '' ? parentIdRaw : undefined;
    if (parentId) {
      const parentDenied = await ensureParentAccess(c, parentId, owner);
      if (parentDenied) return parentDenied;
    }

    // ADR-052 (этап I): проектная проекция — сессия адресует проект
    // (`project_id`/`projectId`); при заданном `allowedProjects` чужой проект → 403.
    const createDenied = checkServiceProjectProjection(c, body.project_id || body.projectId || undefined);
    if (createDenied) return createDenied;

    // F-P1b (security-аудит): `projectId` — идентификатор чужого ресурса в теле
    // запроса; право на проект проверяем ДО создания сессии (инвариант 16):
    // сессия получает рабочую директорию проекта, то есть её file/shell/git-тулы
    // работают в дереве проекта.
    const createProjectIdRaw = body.project_id || body.projectId;
    const createProjectDenied = await ensureProjectEditAccess(
      c,
      typeof createProjectIdRaw === 'string' && createProjectIdRaw !== '' ? createProjectIdRaw : undefined,
      await resolveUserId(c),
      { rejectArchived: true },
    );
    if (createProjectDenied) return createProjectDenied;

    // Политика пары агента: фиксированная модель агента сохраняется в
    // `settings.provider`/`model` с маркером `modelSource`, прежняя
    // пользовательская пара — в `modelBeforeAgent`. Эффективная роль агента:
    // явный `settings.agentRole` → дефолтный агент проекта → дефолт инстанса.
    const incomingSettings: Partial<SessionSettings> = {
      ...((body.settings && typeof body.settings === 'object'
        ? body.settings
        : {}) as Partial<SessionSettings>),
    };
    delete incomingSettings.modelSource;
    delete incomingSettings.modelBeforeAgent;
    const createProjectId = typeof createProjectIdRaw === 'string' && createProjectIdRaw !== ''
      ? createProjectIdRaw
      : undefined;
    let effectiveAgentRole = typeof incomingSettings.agentRole === 'string'
      && incomingSettings.agentRole.trim() !== ''
      ? incomingSettings.agentRole.trim()
      : undefined;
    if (!effectiveAgentRole) {
      let projectDefaultAgent: string | undefined;
      if (deps.projectStore && createProjectId) {
        const project = await deps.projectStore.load(createProjectId).catch(() => null);
        projectDefaultAgent = projectDefaultAgentIfAllowed(resolveProjectConstraints(project));
      }
      effectiveAgentRole = projectDefaultAgent ?? await resolveDefaultAgent();
    }
    const agentDef = resolveAgentDefinitionForRole(agentRegistry, effectiveAgentRole, {
      fallbackDefault: true,
    });
    const policy = applyAgentModelPolicy({
      current: { ...incomingSettings, agentRole: effectiveAgentRole },
      agent: agentDef,
      resolvePair: resolveAgentPairForPolicy,
    });
    const explicitSettings: Partial<SessionSettings> = {
      ...policy.settings,
      agentRole: effectiveAgentRole,
    };

    // ACL модели: создаваемая сессия сразу адресует эффективную пару
    // `provider/model` (владелец известен — сама сессия ещё нет). Проверка — до
    // создания: иначе сессия была бы создана с парой, которой владелец не вправе
    // пользоваться, и первый же ход упал бы в движке.
    const createModelDenied = await ensureModelAccess(c, { ownerId: owner }, [{
      provider: explicitSettings.provider,
      model: explicitSettings.model,
    }]);
    if (createModelDenied) return createModelDenied;

    // п.13: ограничения проекта (allowlist агента/модели) — до создания: иначе
    // сессия появилась бы с парой/агентом, которых в проекте быть не может.
    const createProjectLlmDenied = await ensureProjectLlmConstraints(c, {
      projectId: createProjectId,
      agentRole: effectiveAgentRole,
      provider: explicitSettings.provider,
      model: explicitSettings.model,
    });
    if (createProjectLlmDenied) return createProjectLlmDenied;

    // Метаданные (icon/color): только канонические ключи; null/undefined — сброс.
    if (body.icon !== undefined && body.icon !== null && !isProjectIconKey(body.icon)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('icon', body.icon, PROJECT_ICON_KEYS) },
      }, 400);
    }
    if (body.color !== undefined && body.color !== null && !isProjectColorKey(body.color)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('color', body.color, PROJECT_COLOR_KEYS) },
      }, 400);
    }

    // ADR-089: создание сессии — тоже событие. При заданном funnel идём через
    // `RequestSessionService.request` (эмит `session_requested`, единые правила);
    // иначе — прямой materialization-примитив `SessionManager.createSession`.
    // п.13: приоритет дефолтов (явный запрос > дефолт проекта > дефолт
    // инстанса) применяет **funnel** (`RequestSessionService`): здесь только
    // явные значения тела — иначе дефолт инстанса, проставленный в роуте,
    // выглядел бы «явным» и перебивал дефолт проекта.
    //
    // Прямой путь (`createSession` без funnel — деградированный инстанс/тесты)
    // сохраняет прежнее поведение: агент инстанса проставляется здесь.
    const created = deps.requestSessionService
      ? await deps.requestSessionService.request(
          {
            initiator: 'user',
            intent: 'explicit',
            title: body.name || body.title || undefined,
            icon: body.icon ?? undefined,
            color: body.color ?? undefined,
            projectId: body.project_id || body.projectId || undefined,
            parentId,
            sessionOrigin: body.session_origin || body.sessionOrigin || undefined,
            settings: explicitSettings,
          },
          { userId: owner },
        )
      : await sessionManager.createSession({
          title: body.name || body.title || undefined,
          icon: body.icon ?? undefined,
          color: body.color ?? undefined,
          projectId: body.project_id || body.projectId || undefined,
          parentId,
          sessionOrigin: body.session_origin || body.sessionOrigin || undefined,
          settings: {
            ...explicitSettings,
            agentRole: explicitSettings.agentRole ?? await resolveDefaultAgent(),
          },
          userId: owner,
        });
    if (!created) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Не удалось создать сессию' } }, 500);
    }
    const session = created;
    // ADR-075/D5: createSession сам проставляет ownerId из userId; выставляем
    // явно для совместимости и чтобы serializeSession отдавал owner_id.
    // Правка — точечная: полная запись снимка затёрла бы параллельную
    // дозапись сообщений (порт `mutateMeta`, `updatedAt` двигается — паритет
    // с прежним `updateSession`).
    session.ownerId = owner;
    const owned = await sessionManager.mutateMeta(session.id, (meta) => {
      meta.ownerId = owner;
      // Повторно применяем политику к сохранённым настройкам: funnel мог
      // добрать дефолтную пару, а при неразрешимой паре агента должны
      // сохраниться именно объявленные половины.
      const finalPolicy = applyAgentModelPolicy({
        current: meta.settings,
        agent: resolveAgentDefinitionForRole(
          agentRegistry,
          meta.settings.agentRole ?? effectiveAgentRole,
          { fallbackDefault: true },
        ),
        resolvePair: resolveAgentPairForPolicy,
      });
      assignAgentModelSettings(meta.settings, finalPolicy.settings);
      assignAgentModelSettings(session.settings, finalPolicy.settings);
    });
    if (owned.found) session.updatedAt = owned.session.updatedAt;
    // Хук подписки EventHub вызываем ДО publish: EventBus не буферизует события,
    // и `session.created` с 0 подписчиков теряется (backend подписывал клиента раньше).
    await onSessionCreated?.(await resolveUserId(c), session.id);
    eventBus.publish(session.id, 'session.created', serializeSession(session, { agentRegistry }));
    // Точечный ответ — сводка без истории (история — в `GET /:id/messages`).
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(session, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
      201,
    );
  });

  return app;
}
