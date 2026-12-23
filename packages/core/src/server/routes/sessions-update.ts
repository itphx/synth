/**
 * HTTP-контур правки сессии — `PATCH /:id`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S11) вместе с `routes/sessions-crud.ts` и отделён
 * от CRUD на шаге S14 (норма размера). Под-фабрика **монтируется внутрь**
 * приложения сессий (`app.route('/', …)`) ровно на месте прежнего блока —
 * порядок регистрации маршрутов не менялся.
 *
 * Поведение дословно прежнее: гибридный форвард правки в удалённый мир
 * (ADR-042; перенос удалённой сессии → `409`), проекция service-key до порта
 * (ADR-052), архив — read-only кроме переноса (PROP-154 Ф1), валидация тела
 * `sessionUpdateSchema`, ACL модели и allowlist проекта при **фактической**
 * смене («эхо» снимка настроек не 403), каталоги и потолки профилей
 * (PROP-135/ADR-135), перенос между проектами через `SessionMoveService`
 * (ADR-142: блокеры, согласие даёт только человек, порядок эффектов),
 * привязка к worktree (ADR-114 §3.4/§5.2), точечная мутация `mutateMeta`
 * (инвариант 2; пересчёт кэша контекста — ADR-119/ADR-148), журнал
 * `scope:'permission'` (`revoke`/`allow`), регенерация заголовка ВНЕ лока и
 * порядок публикаций `renamed → updated → moved → worktree.updated`.
 *
 * Шаги обработчика (профили, проект-цель, архив, кэш контекста, журнал) и
 * правила переноса/привязки живут в `sessions-update-steps.ts`; таблицы
 * allow-правил — в `sessions-permission-rules.ts`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { SESSION_MODES, nowISO, sessionUpdateSchema } from '@itphx/synth-shared';
import type { Session, SessionWorktree } from '@itphx/synth-shared';
import { reconcilePermissionRuleMeta } from '../../engine/permission/rule-meta.js';
import { applySessionSettingsPatch } from '../../engine/agents/agent-model-policy.js';
import { resolveAgentPairForPolicy } from '../session-agent-model.js';
import type { ChatOrchestrator, ContextOptimizer } from '../../index.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS } from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
import type { EventBus } from '../../events/bus.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
// Инвариант 31 (проекция service-key): доступ к проекту сессии — до порта и RBAC.
import { checkServiceProjectProjection, getServiceCredential } from '../service-scope.js';
import { isRemoteRef, toLocalId, toRemote } from '../../remote/aggregate.js';
import type { SessionMoveResult, SessionMoveService } from '../../sessions/move-service.js';
import { SessionMoveError } from '../../sessions/move-service.js';
import type { WorktreeService } from '../../engine/worktree/service.js';
import { publishWorktreeUpdated, type WorktreeUpdatedInput } from '../../engine/worktree/events.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { applySessionMode } from '../../engine/authority/mode.js';
import { getSessionModeDecision } from '../session-mode-guard.js';
// ACL моделей: общий резолвер доступа — один на приём, создание и правку сессии.
import type { ModelAccessOwnerSubject, ModelPairRef } from '../../models/model-access.js';
import { addedAllowRules, revokedAllowRules } from './sessions-permission-rules.js';
// Шаги правки (каталоги профилей, проект-цель, архив, кэш контекста, журнал
// правил) и правила переноса/привязки — `sessions-update-steps.ts`.
import {
  applySessionProfilePatch,
  ensureSessionProjectTarget,
  isArchivedSessionWriteBlocked,
  normalizeSessionPolicyPatch,
  parseMoveConsent,
  recordSessionAllowRuleAudit,
  resolveContextCacheRecompute,
  resolveWorktreeBinding,
} from './sessions-update-steps.js';
// Общий минимум зависимостей под-фабрик группы и локальный актор standalone.
import { LOCAL_USER_ID } from './sessions-common.js';
import type { Middleware, SessionRoutesCommonDeps } from './sessions-common.js';

/** Зависимости правки сессии (`PATCH /:id`). */
export interface SessionUpdateRoutesDeps extends SessionRoutesCommonDeps {
  eventBus: EventBus;
  orchestrator: ChatOrchestrator;
  /** Реестр агентов для сериализации сводки сессии. */
  agentRegistry?: SerializeSessionOptions['agentRegistry'];
  contextOptimizer?: ContextOptimizer;
  projectStore?: ProjectStoreLike;
  /**
   * ADR-114: сервис worktree — привязка сессии к worktree.
   * Не задан — поле `worktreeId` в PATCH отвечает «недоступно».
   */
  worktreeService?: WorktreeService;
  /** PROP-141 (Часть D): единый шов переноса сессии между проектами. */
  moveService?: SessionMoveService;
  /** Журнал security-аудита: правка сессионных allow-правил (`revoke`/`allow`). */
  securityAudit?: SecurityAuditRepository;
  executionProfileCatalog?: ExecutionProfileCatalog;
  browserProfileCatalog?: ExecutionProfileCatalog;
  /** Публиковать `session.renamed` при смене title. Core — true; backend — false. */
  publishRenamed: boolean;
  /** F-P2: route-level guard security-полей сессии (инвариант 33). */
  sessionSecurityFieldsGuard: Middleware;
  /** ADR-106 Ф4: route-level guard области режима сессии. */
  sessionModeGuard: Middleware;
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
 * Правка сессии (`PATCH /:id`). Монтируется **внутрь** приложения сессий —
 * доступ решает единый prefix-guard (инвариант 16); security-поля и область
 * режима — route-level guard'ы фабрики (инварианты 33, ADR-106 Ф4).
 */
export function createSessionUpdateRoutes(deps: SessionUpdateRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    orchestrator,
    agentRegistry,
    messages,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
    resolveUserId,
    ensureProjectEditAccess,
    ensureModelAccess,
    ensureProjectLlmConstraints,
    sessionSecurityFieldsGuard,
    sessionModeGuard,
    publishRenamed,
  } = deps;

  app.patch(
    '/:id',
    requireAuth,
    scoped('sessions:prompt'),
    // F-P2 (security-аудит, HIGH): security-поля (`permission`/`mcpToolSettings`/
    // `executorProfile`/`browserProfile`) — привилегия владельца/ADMIN/LEAD, а не
    // общего write-доступа к сессии (правило — на границе, инвариант 16).
    sessionSecurityFieldsGuard,
    sessionModeGuard,
    async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = await c.req.json().catch(() => ({}));
      // PROP-141 (Часть D): перенос удалённой сессии не поддерживается —
      // удалённый backend решает это сам, локальный контур не переносит.
      if (body.project_id !== undefined || body.projectId !== undefined) {
        return c.json({
          error: {
            code: 'SESSION_MOVE_REMOTE_UNSUPPORTED',
            message: 'Сессия удалённого инстанса не переносится между проектами',
          },
        }, 409);
      }
      try {
        const updated = (await remoteClient.updateSession(toLocalId(id), body)) as Record<string, unknown>;
        return c.json(toRemote(updated));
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
    const patchDenied = checkServiceProjectProjection(c, session.projectId);
    if (patchDenied) return patchDenied;
    const body = await c.req.json().catch(() => ({}));

    // PROP-154 (Ф1): архивная сессия — read-only; «в теле только перенос» —
    // шов `isArchivedSessionWriteBlocked` (`sessions-update-steps.ts`).
    if (isArchivedSessionWriteBlocked(session, body)) {
      return c.json({ error: { code: 'SESSION_ARCHIVED', message: messages.archived(c) } }, 409);
    }

    // Регенерация заголовка: `title: ""` (пустая строка) — пересобрать имя
    // сессии по диалогу (force). Непустой `title` — обычное переименование.
    const titleRegeneration = typeof body.title === 'string' && body.title.trim() === '';

    // Валидация тела PATCH (sessionUpdateSchema): невалидные settings/name → 400.
    // title/mode/project_id не входят в схему и обрабатываются отдельно ниже из body.
    const parsed = sessionUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Некорректные данные: ' + parsed.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('; '),
        },
      }, 400);
    }

    // ACL модели: смена пары в настройках сессии проверяется **до** записи —
    // иначе сессия сохранила бы пару, которой владелец не вправе пользоваться
    // (сам ход упал бы в движке). Проверяется **только** фактическая смена
    // половины пары: «эхо» текущего значения (UI присылает `settings`
    // снимком) — не повод для 403.
    //
    // Политика пары агента (`applySessionSettingsPatch`): фиксированная модель
    // агента сохраняется в `settings.provider`/`model` с маркером `modelSource`,
    // прежняя пользовательская пара — в `modelBeforeAgent`; переключение на
    // агента без фиксированной модели возвращает прежнюю пару. Проверки ACL и
    // проектных ограничений идут по **эффективной** паре/роли после политики.
    let policyPreview: ReturnType<typeof applySessionSettingsPatch<Session['settings']>> | undefined;
    let nextSettings: Session['settings'] = session.settings;
    let pairChanged = false;
    let agentChanged = false;
    if (parsed.data.settings !== undefined) {
      const incomingSettings = { ...parsed.data.settings } as Partial<Session['settings']>;
      delete incomingSettings.permissionRuleMeta;
      delete incomingSettings.modelSource;
      delete incomingSettings.modelBeforeAgent;
      policyPreview = applySessionSettingsPatch({
        current: session.settings,
        incoming: incomingSettings,
        agentRegistry,
        resolvePair: resolveAgentPairForPolicy,
      });
      nextSettings = policyPreview.settings;
      pairChanged = policyPreview.pairChanged;
      agentChanged = policyPreview.agentChanged;
      if (pairChanged || agentChanged) {
        const pairDenied = await ensureModelAccess(c, session, [{
          provider: nextSettings.provider,
          model: nextSettings.model,
        }]);
        if (pairDenied) return pairDenied;
      }
    }
    if ((pairChanged || agentChanged) && session.projectId) {
      const constraintDenied = await ensureProjectLlmConstraints(c, {
        projectId: session.projectId,
        agentRole: nextSettings.agentRole,
        provider: nextSettings.provider,
        model: nextSettings.model,
      });
      if (constraintDenied) return constraintDenied;
    }

    // PROP-135 Ф6a/ADR-135: каталоги и потолки профилей сессии — шов
    // `applySessionProfilePatch` (`sessions-update-steps.ts`).
    const profileDenied = await applySessionProfilePatch(c, {
      session,
      settings: parsed.data.settings,
      deps,
    });
    if (profileDenied) return profileDenied;

    // ADR-071 §2.3: `''` в `toolsPolicy`/`mcpPolicy`/`toolsMode` — явный сброс
    // override (сессия наследует глобальную политику/режим). Ключи снимаются с
    // `s.settings` после merge — иначе shallow merge оставил бы старое значение.
    const resetPolicyKeys = normalizeSessionPolicyPatch(parsed.data.settings);

    // ADR-040: перенос сессии между проектами (project_id). Валидируем существование
    // нового проекта; сама мутация — единым шовом `SessionMoveService` (PROP-141,
    // Часть D): блокеры, согласие, детерминированный порядок эффектов.
    // (Валидация/авторизация — по предварительному чтению.)
    const projectParam = body.project_id ?? body.projectId;
    if (projectParam !== undefined) {
      if (projectParam) {
        const targetDenied = await ensureSessionProjectTarget(c, {
          session,
          projectParam,
          projectStore: deps.projectStore,
          ensureProjectEditAccess,
          resolveUserId,
        });
        if (targetDenied) return targetDenied;
      }
      // ADR-052 (этап I): проектная проекция — и старая, и новая цель сессии.
      const moveDenied = checkServiceProjectProjection(c, projectParam || undefined);
      if (moveDenied) return moveDenied;
    }

    // Валидация mode — до лока (не зависит от сессии; 400 ничего не пишет).
    if (body.mode !== undefined && !SESSION_MODES.includes(body.mode)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'mode должен быть "plan", "act" или "yolo"' },
      }, 400);
    }

    // ADR-114: привязка сессии к worktree (`worktreeId`).
    //   - `null`      — снять привязку;
    //   - `'<id>'`    — привязать к записи worktree **целевого** проекта сессии
    //                   (запись чужого проекта выглядит как отсутствующая —
    //                   существование не выдаётся, ADR-114 §5.2).
    //
    // Здесь — **только разбор тела** (не зависит от состояния сессии). Резолв
    // записи и проверку принадлежности проекту делаем **под локом** (внутри
    // `withLock`): иначе параллельный перенос сессии в другой проект мог бы
    // привязать worktree прежнего проекта — чтение проекта вне лока races с
    // переносом (ADR-114 §3.4).
    const hasWorktreeParam = Object.prototype.hasOwnProperty.call(body, 'worktreeId');
    const worktreeParam = hasWorktreeParam ? (body as { worktreeId?: unknown }).worktreeId : undefined;
    const worktreeRequest = !hasWorktreeParam
      ? undefined
      : worktreeParam === null
        ? { kind: 'unbind' as const }
        : (typeof worktreeParam === 'string' && worktreeParam.trim().length > 0
          ? { kind: 'bind' as const, id: worktreeParam }
          : null);
    if (hasWorktreeParam && !worktreeRequest) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'worktreeId должен быть строкой или null',
        },
      }, 400);
    }

    // PROP-141 (Часть D): перенос сессии между проектами — единый шов.
    //
    // Порядок: 1) согласие (`move_consent`) — даёт только человек; 2) привязка
    // к worktree резолвится ДО переноса (проект-цель известен из запроса — иначе
    // неудачная привязка откатила бы уже выполненный перенос); 3) сам перенос.
    //
    // Без согласия при блокерах — 409 `SESSION_HAS_ATTACHED_STATE` с `details`
    // (counts + компактный список `{id, kind, name}`).
    let moveResult: SessionMoveResult | null = null;
    let preResolvedWorktree: SessionWorktree | undefined;
    let prevProjectBeforeMove: string | undefined;
    if (projectParam !== undefined) {
      const targetProjectId = projectParam || undefined;
      if (targetProjectId !== session.projectId) {
        // 1. Согласие: service-key согласие не даёт (403).
        const consentRaw = (body as { move_consent?: unknown; moveConsent?: unknown }).move_consent
          ?? (body as { moveConsent?: unknown }).moveConsent;
        const consent = parseMoveConsent(consentRaw);
        if (consent === 'invalid') {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'move_consent должен быть объектом с полями stop_running/cancel_automations',
            },
          }, 400);
        }
        if (consent && getServiceCredential(c)) {
          return c.json({
            error: {
              code: 'FORBIDDEN',
              message: 'Согласие на последствия переноса даёт только человек',
            },
          }, 403);
        }
        // 2. Привязка к worktree — резолвим до переноса.
        if (worktreeRequest?.kind === 'bind') {
          const resolved = await resolveWorktreeBinding(deps.worktreeService, targetProjectId, worktreeRequest.id);
          if ('error' in resolved) {
            return c.json(
              { error: { code: resolved.error.code, message: resolved.error.message } },
              resolved.error.status as 400 | 404 | 409,
            );
          }
          preResolvedWorktree = resolved.binding;
        }
        // 3. Перенос — единый шов. Сервиса нет (деградированный инстанс) —
        // смена проекта выполняется прежним путём (под локом, без проверки
        // привязанного состояния): перенос остаётся доступным.
        if (deps.moveService) {
          prevProjectBeforeMove = session.projectId;
          try {
            moveResult = await deps.moveService.move({
              sessionId: id,
              targetProjectId,
              actor: (await resolveUserId(c)) || LOCAL_USER_ID,
              ...(consent ? { consent } : {}),
            });
          } catch (err) {
            if (err instanceof SessionMoveError) {
              return c.json({
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.details ? { details: err.details } : {}),
                },
              }, err.status as 400 | 404 | 409);
            }
            throw err;
          }
        }
      }
    }

    // ADR-114: привязка worktree — резолв записи **до** мутации: мутатор
    // `mutateMeta` строго синхронный (ждать I/O под локом порта нельзя).
    // Проект-цель известен: при переносе — из запроса, иначе проект сессии из
    // предварительного чтения. Принадлежность проекту перепроверяется внутри
    // мутатора по свежему `projectId` — резолв вне лока не должен привязать
    // worktree прежнего проекта (ADR-114 §3.4).
    let resolvedWorktree: SessionWorktree | undefined;
    let worktreeResolveError: { status: number; code: string; message: string } | undefined;
    if (worktreeRequest?.kind === 'bind') {
      if (preResolvedWorktree) {
        // Перенос проекта уже выполнен — запись worktree разрешена до него
        // (проект-цель известен), резолвить заново не нужно.
        resolvedWorktree = preResolvedWorktree;
      } else {
        const bindingProjectId = projectParam !== undefined
          ? (projectParam || undefined)
          : session.projectId;
        const resolved = await resolveWorktreeBinding(deps.worktreeService, bindingProjectId, worktreeRequest.id);
        if ('error' in resolved) worktreeResolveError = resolved.error;
        else resolvedWorktree = resolved.binding;
      }
    }

    // Правка сессии — **точечно**, под локом порта (`mutateMeta`): полная запись
    // снимка (`saveSession`) затирала параллельную дозапись сообщений и правки
    // других запросов (lost update). `updatedAt` двигается — паритет с прежним
    // `updateSession`.
    //
    // Журнал решений (`scope:'permission'`): снятые и выданные allow-правила
    // считаются **до** мутации (источник «до» — предварительное чтение) и
    // пишутся после успешной записи — отказ по `worktreeError` = правки правил
    // нет, записи нет. F-P3: выдача `allow` (эскалация) журналируется так же,
    // как её снятие — иначе самое опасное действие не попадает в журнал вообще.
    const revokedRules = parsed.data.settings?.permission !== undefined
      ? revokedAllowRules(session.settings.permission, parsed.data.settings.permission)
      : [];
    const addedRules = parsed.data.settings?.permission !== undefined
      ? addedAllowRules(session.settings.permission, parsed.data.settings.permission)
      : [];
    // Автор метаданных allow-правил (ADR-029) — тот же запросивший, что идёт в
    // журнал решений (`recordSessionAllowRuleAudit`), резолвится до мутации:
    // мутатор `mutateMeta` строго синхронный.
    const permissionMetaActor = parsed.data.settings?.permission !== undefined
      ? ((await resolveUserId(c)) || LOCAL_USER_ID)
      : undefined;
    const permissionMetaAt = permissionMetaActor !== undefined ? nowISO() : undefined;
    // P3.2 × ADR-148 (этап 5): кэш занятости контекста при смене пары
    // модель/провайдер **пересчитывается** (не удаляется) — шов
    // `resolveContextCacheRecompute` (`sessions-update-steps.ts`). Считается до
    // мутации: `mutateMeta` строго синхронный. «Эхо» той же пары историю не
    // читает вовсе.
    const contextCacheRecompute = resolveContextCacheRecompute({
      session,
      settings: policyPreview?.settings ?? parsed.data.settings,
      contextOptimizer: deps.contextOptimizer,
    });
    const outcome = await sessionManager.mutateMeta<{
      prevProjectId?: string;
      prevTitle?: string;
      projectChanged: boolean;
      worktreeDetached: boolean;
      worktreeEvents: WorktreeUpdatedInput[];
      worktreeError?: { status: number; code: string; message: string };
    }>(id, (s) => {
      const prevProjectId = s.projectId;
      const prevWorktreeId = s.worktree?.worktreeId;
      let projectChanged = false;
      let worktreeDetached = false;
      const worktreeEvents: WorktreeUpdatedInput[] = [];
      // Ошибка резолва записи worktree (резолв — вне мутатора: `list` это I/O) —
      // сессия не меняется вовсе (в т.ч. перенос проекта): записи и событий нет.
      if (worktreeResolveError) {
        return {
          prevProjectId,
          prevTitle: undefined,
          projectChanged: false,
          worktreeDetached: false,
          worktreeEvents,
          worktreeError: worktreeResolveError,
        };
      }
      if (projectParam !== undefined) {
        const resolved = projectParam || undefined;
        if (prevProjectId !== resolved) {
          s.projectId = resolved;
          s.planApproved = false;
          projectChanged = true;
          // ADR-114 §3.4: worktree принадлежит проекту — при переносе сессии
          // привязка снимается (иначе каталог был бы вне нового проекта).
          if (s.worktree) {
            s.worktree = undefined;
            worktreeDetached = true;
            // Инвентарь **старого** проекта изменился: запись отвязалась.
            if (prevProjectId) {
              worktreeEvents.push({
                projectId: prevProjectId,
                ...(prevWorktreeId !== undefined ? { worktreeId: prevWorktreeId } : {}),
                action: 'detached',
              });
            }
          }
        }
      }
      // Запись чужого проекта: `projectId` сессии мог смениться между резолвом
      // (вне лока) и мутацией — привязку не применяем, сессия не меняется
      // (для запроса это тот же «чужой worktree», что и в отсутствии записи).
      if (resolvedWorktree && resolvedWorktree.projectId !== s.projectId) {
        return {
          prevProjectId,
          prevTitle: undefined,
          projectChanged,
          worktreeDetached,
          worktreeEvents,
          worktreeError: {
            status: 404,
            code: 'WORKTREE_NOT_FOUND',
            message: 'Worktree не найден',
          },
        };
      }
      // ADR-114: привязка/отвязка worktree (после смены проекта: привязка
      // должна принадлежать проекту сессии на момент записи).
      if (resolvedWorktree) {
        s.worktree = resolvedWorktree;
        worktreeEvents.push({
          projectId: s.projectId ?? '',
          worktreeId: resolvedWorktree.worktreeId,
          action: 'attached',
        });
      } else if (worktreeRequest?.kind === 'unbind') {
        s.worktree = undefined;
        // Отвязка без прежней привязки — ничего не изменилось: события нет.
        if (prevWorktreeId && s.projectId) {
          worktreeEvents.push({
            projectId: s.projectId,
            worktreeId: prevWorktreeId,
            action: 'detached',
          });
        }
      }
      if (body.name !== undefined) s.title = body.name;
      let prevTitle: string | undefined;
      if (titleRegeneration) {
        // Регенерация заголовка: имя здесь НЕ меняем — его пересоберёт
        // оркестратор после лока (LLM-вызов под локом сессии запрещён).
        prevTitle = s.title;
      } else if (body.title !== undefined) {
        prevTitle = s.title;
        s.title = body.title;
      }
      if (body.icon !== undefined) s.icon = parsed.data.icon ?? undefined;
      if (body.color !== undefined) s.color = parsed.data.color ?? undefined;
      if (body.mode !== undefined) {
        // ADR-106 Ф4 (шаг C): область режима решает граничный guard — общий
        // режим сессии (одиночная сессия) или режим только этого принципала
        // (многопользовательская сессия: чужие ходы не меняются).
        const modeDecision = getSessionModeDecision(c);
        applySessionMode(s, body.mode, modeDecision?.scope ?? { kind: 'session' });
      }
      if (parsed.data.settings !== undefined) {
        // Семантика прежняя: поверх текущих настроек (merge по ключам верхнего
        // уровня), а не замена объекта целиком.
        const prevModel = s.settings.model;
        const prevProvider = s.settings.provider;
        // `permissionRuleMeta`/`modelSource`/`modelBeforeAgent` — server-managed:
        // клиент шлёт `settings` снимком (эхо), и его устаревшие значения не
        // должны затирать свежие.
        const incoming = { ...parsed.data.settings } as Partial<Session['settings']>;
        delete incoming.permissionRuleMeta;
        delete incoming.modelSource;
        delete incoming.modelBeforeAgent;
        const prevPermission = s.settings.permission;
        const prevPermissionMeta = s.settings.permissionRuleMeta;
        const policy = applySessionSettingsPatch({
          current: s.settings,
          incoming,
          agentRegistry,
          resolvePair: resolveAgentPairForPolicy,
        });
        s.settings = policy.settings;
        for (const key of resetPolicyKeys) delete s.settings[key];
        // ADR-029: метаданные allow-правил пересобираются по факту замены
        // `permission`: снятые удаляются, новые получают автора/время,
        // выжившие сохраняют прежние `by`/`at`.
        if (incoming.permission !== undefined && permissionMetaActor !== undefined && permissionMetaAt !== undefined) {
          const nextMeta = reconcilePermissionRuleMeta(
            prevPermissionMeta,
            prevPermission,
            incoming.permission,
            permissionMetaActor,
            permissionMetaAt,
          );
          if (nextMeta.length > 0) s.settings.permissionRuleMeta = nextMeta;
          else delete s.settings.permissionRuleMeta;
        }
        // ADR-119/ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
        // `contextWindow`) посчитан для окна **прежней** модели. Смена модели или
        // провайдера делает его неверным (замер чужой модели против нового окна),
        // поэтому кэш **пересчитывается** для новой модели (`contextCacheRecompute`,
        // посчитан до мутации): pre-flight приёма сообщения берёт базу оценки
        // именно отсюда, и удаление кэша делало бы его слепым ровно после смены
        // модели. «Эхо» того же значения изменением не считается.
        if (s.settings.model !== prevModel || s.settings.provider !== prevProvider) {
          if (contextCacheRecompute) {
            const { tokens, windowTokens } = contextCacheRecompute;
            // Оценка конечна и неотрицательна — иначе кэш не пишем (DTO/pre-flight
            // посчитают своим путём, как у legacy-сессии без кэша).
            if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
              s.contextTokens = tokens;
            } else {
              delete s.contextTokens;
            }
            // `0` — окно неизвестно: ключ не пишем (DTO отдаст фолбэк-оценку и
            // `estimated: true`, как при удалённом кэше окна).
            if (typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0) {
              s.contextWindow = windowTokens;
            } else {
              delete s.contextWindow;
            }
          } else {
            delete s.contextTokens;
            delete s.contextWindow;
          }
        }
      }
      return {
        prevProjectId,
        prevTitle,
        projectChanged,
        worktreeDetached,
        worktreeEvents,
        worktreeError: undefined,
      };
    }, {
      // Ошибка привязки worktree — записи нет (паритет с прежним ранним выходом).
      shouldWrite: (value) => value.worktreeError === undefined,
    });

    if (!outcome.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (outcome.value.worktreeError) {
      const worktreeError = outcome.value.worktreeError;
      return c.json(
        { error: { code: worktreeError.code, message: worktreeError.message } },
        worktreeError.status as 400 | 404 | 409,
      );
    }
    const { prevProjectId, prevTitle, projectChanged, worktreeDetached, worktreeEvents } = outcome.value;
    // Журнал решений (`scope:'permission'`): снятые и выданные allow-правила
    // считаются **до** мутации (источник «до» — предварительное чтение) и
    // пишутся после успешной записи — шов `recordSessionAllowRuleAudit`
    // (`sessions-update-steps.ts`).
    await recordSessionAllowRuleAudit(c, {
      sessionId: id,
      revoked: revokedRules,
      added: addedRules,
      securityAudit: deps.securityAudit,
      resolveUserId,
    });
    // Свежий полный снимок — для событий и ответа: `mutateMeta` возвращает
    // метаданные без истории, а DTO сессии строится из сессии.
    const updatedSession = await sessionManager.getSession(id);
    if (!updatedSession) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // Регенерация заголовка (`title: ""`) — ПОСЛЕ блока локов: LLM-вызов под
    // локом сессии запрещён. Не удалось пересобрать имя — оставляем текущий
    // заголовок (остальные поля PATCH уже применены).
    let resultSession = updatedSession;
    if (titleRegeneration) {
      let regenerated: Session | null = null;
      try {
        regenerated = await orchestrator.regenerateTitle(id);
      } catch {
        regenerated = null;
      }
      if (regenerated) {
        resultSession = regenerated;
        if (publishRenamed && prevTitle !== undefined && regenerated.title !== prevTitle) {
          eventBus.publish(id, 'session.renamed', {
            session_id: id,
            title: regenerated.title,
            prev_title: prevTitle,
          });
        }
      }
    }

    // Порядок публикации сохранён: renamed → updated → moved.
    if (!titleRegeneration && publishRenamed && prevTitle !== undefined && prevTitle !== body.title) {
      eventBus.publish(updatedSession.id, 'session.renamed', { session_id: updatedSession.id, title: body.title, prev_title: prevTitle });
    }
    eventBus.publish(
      resultSession.id,
      'session.updated',
      serializeSession(resultSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }),
    );
    if (projectChanged) {
      eventBus.publish(updatedSession.id, 'session.moved', {
        session_id: updatedSession.id,
        project_id: updatedSession.projectId ?? null,
        prev_project_id: prevProjectId ?? null,
        // ADR-114 §3.4: привязка к worktree снята (worktree принадлежит
        // старому проекту) — факт снятия виден в событии.
        ...(worktreeDetached ? { worktree_detached: true } : {}),
      });
    }
    // ADR-114 §6: привязка/отвязка worktree — инвентарь проекта изменился
    // (статус записи attached/detached) → событие в канал проекта (ADR-162).
    for (const event of worktreeEvents) {
      await publishWorktreeUpdated({ eventBus }, event);
    }
    // PROP-141 (Часть D): перенос сессии снял привязку к worktree (ADR-114 §3.4)
    // — инвентарь **старого** проекта изменился, событие публикует сервис
    // переноса через effects (сам `worktree.updated` — здесь).
    if (moveResult && prevProjectBeforeMove) {
      for (const effect of moveResult.effects) {
        if (effect.kind !== 'worktree' || effect.action !== 'detached') continue;
        await publishWorktreeUpdated(
          { eventBus },
          { projectId: prevProjectBeforeMove, worktreeId: effect.id, action: 'detached' },
        );
      }
    }
    // Точечный ответ — сводка без истории (история — в `GET /:id/messages`).
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(resultSession, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

  return app;
}
