import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import {
  skillsDisabledSchema,
  skillsSystemSettingsSchema,
  sessionSkillUpdateSchema,
  projectSkillUpdateSchema,
  ToolCapability,
} from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { SkillService } from '../../engine/skills/service.js';
import type { SettingsRepository } from '../../storage/ports/settings-repository.js';
import type { Project, PermissionConfig, Session, SkillsDisabledRequest } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';
import { resolveSkillRule } from '../../engine/permission/evaluator.js';
import { resolveSkillAvailability } from '../../engine/skills/scope.js';
import type { SkillScopeOptions } from '../../engine/skills/types.js';
import { accessKindOf, createSessionAccessPredicate } from '../session-access-guard.js';
import type { SessionAccessKind } from '../session-access-guard.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import { isRemoteRef, remoteErrorToHttp, toLocalId, toRemote } from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { SkillsChangedHook, SessionEventPublisherLike } from '../../events/skills-events.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

const LOCAL_USER_ID = 'local';

/** Структурный контракт хранилища проектов (core/backend реализации совместимы). */
export interface SkillScopeProjectStore {
  load(id: string): Promise<Project | null>;
  save(project: Project): Promise<void>;
}

export interface SkillScopeRoutesDeps {
  sessionManager: SessionManager;
  /** Для project-скоупа и effective-списка. */
  skillService?: SkillService;
  settingsStore?: SettingsRepository;
  projectStore?: SkillScopeProjectStore;
  /** Глобальный permission-конфиг (fallback, если у сессии нет своего). */
  permissionConfig?: PermissionConfig;
  /** Резолв рабочего каталога проекта по id (project-скиллы). */
  resolveProjectWorkspace?: (projectId: string) => Promise<string | undefined>;
  /**
   * Capabilities агента сессии для capability-гейта эффективного списка
   * (ADR-126 §10). Не задан — гейт не применяется (как в рантайме без
   * контекста агента); реестр/проектный список передают полный набор
   * `ToolCapability` — «доступен» = инстанс в принципе поддерживает.
   */
  resolveAgentCapabilities?: (role?: string) => readonly string[] | undefined;
  /**
   * ADR-126/ADR-069: `config.yaml` `skills.trustedProjectDirs` — дефолт
   * project-trust гейта; runtime-значение (`settings.json`/PG) приоритетнее.
   */
  trustedProjectDirsDefaults?: readonly string[];
}

export interface SkillScopeRoutesOptions {
  writeGuard?: MiddlewareHandler;
  /** Резолв id текущего пользователя (standalone — `local`). */
  resolveUserId?: (c: Context) => string | Promise<string>;
  /** Доступ к сессии (владелец|ADMIN). Standalone — owner local/none. */
  canAccess?: (session: Session, c: Context, userId: string) => boolean | Promise<boolean>;
  /**
   * Доп. правило доступа к сессии (например, участие в проекте) — та же семантика,
   * что у `createSessionRoutes` (единая точка истины на ресурс сессии). `access`
   * различает чтение (`GET`) и мутацию (`PUT`).
   */
  resolveCanAccessExtra?: (
    session: Session,
    c: Context,
    userId: string,
    access: SessionAccessKind,
  ) => boolean | Promise<boolean>;
  /** Сквозной обзор (ADMIN/LEAD) — доступ ко всем сессиям (единая семантика). */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** Доступ к управлению проектом (owner/LEAD/ADMIN). Standalone — разрешено. */
  canAccessProject?: (project: Project, c: Context, userId: string) => boolean | Promise<boolean>;
  /** ADR-126 §11: live-обновление системного hard-gate скиллов (оркестратор). */
  onSkillsDisabledChange?: (disabled: SkillsDisabledRequest) => void;
  /**
   * Реестр/скоуп скиллов изменился: смена скоупа сессии/проекта или
   * instance-wide гейтов и политики.
   *
   * Вызывается **только после успешной записи**: 400/403/404 событие не
   * порождают. Payload — `{ action: 'scope', scope, ... }`: содержимого скиллов
   * в событии нет.
   *
   * Точка сборки прокидывает сюда `skillsChangedPublisher(eventBus)`
   * (`events/skills-events.ts`). Не задан — поведение прежнее (тесты).
   */
  onSkillsChanged?: SkillsChangedHook;
  /**
   * Шина для публикации в **канал сессии** (`EventBus.publish`):
   * `PUT /sessions/:id/skills` меняет скоуп сессии и публикует
   * `session.updated` — тот же путь, что у тула `synth_mcp_enable`
   * (`level: 'session'`), иначе открытая вкладка показывала бы старый скоуп.
   *
   * Не задана — публикации нет (тесты, сторонние потребители).
   */
  eventBus?: SessionEventPublisherLike;
  /**
   * Проект изменён (`PUT /projects/:id/skills`) — `project.updated` в канал
   * каждой сессии проекта (тот же путь, что у `PUT /projects/:id` и
   * `PUT /projects/:id/mcp`): иначе проектная панель и вкладка сессии
   * показывали бы старый жёсткий гейт скиллов до перезагрузки.
   *
   * Не задан — публикации нет (тесты, сторонние потребители).
   */
  onProjectChanged?: (projectId: string) => void | Promise<void>;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`)
   * при доступе к сессии. Managed не задаёт (id реальные).
   */
  localOwnerResolver?: LocalOwnerResolver;
  /**
   * Гибрид (ADR-042): клиент удалённого backend. Проектный скоуп скиллов
   * удалённого проекта проксируется на сервер; не задан (managed) —
   * remote-ветки выключены, `remote:`-id отвечают 502 `REMOTE_UNAVAILABLE`.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`; дефолт —
   * `checkServiceProjectProjection`, managed — i18n-обёртка). Проектный hard-gate
   * скиллов — тоже исполняемый контент: включённый в чужом проекте скилл
   * загружается агентом в его следующем ходе.
   *
   * - `/projects/:id/skills` — проекция на `:id` **до** загрузки проекта и до
   *   RBAC-колбэка (`canAccessProject`) → `403 PROJECT_FORBIDDEN`;
   * - `/sessions/:id/skills` — проекция по проекту сессии (сессия без проекта и
   *   instance-настройки `/settings/skills` для ограниченного ключа — fail-closed,
   *   инвариант 21).
   *
   * Для интерактивных кред и ключей без `allowedProjects` — no-op.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

interface EffectiveSkill {
  name: string;
  description: string;
  level: string;
  scope: string;
  trusted: boolean;
  available: boolean;
  unavailableReason?: string;
  /** Какие именно capability не хватает (`unavailableReason: 'capabilities'`). */
  missingCapabilities?: string[];
  enabled: boolean;
  disabled: boolean;
  disabledReason?: 'system' | 'project' | 'session';
}

async function listEffectiveSkills(
  deps: SkillScopeRoutesDeps,
  opts: {
    projectWorkspace?: string;
    sessionEnabled: string[];
    sessionDisabled: string[];
    /** Hard-gate проекта (`project.skills.enabled`); undefined — без гейта. */
    projectEnabled?: string[];
    /** Снапшот/сид новых сессий; undefined — legacy-режим. */
    defaultOn?: string[];
    /** Effective permission-конфиг (session.settings.permission ?? global). */
    permissionConfig?: PermissionConfig;
    /** Capabilities агента (capability-гейт, ADR-126 §10); undefined — без гейта. */
    capabilities?: readonly string[];
  },
): Promise<EffectiveSkill[]> {
  if (!deps.skillService) return [];
  const { skills } = await deps.skillService.listSummaries({
    projectWorkspace: opts.projectWorkspace,
    capabilities: opts.capabilities,
  });
  const systemDisabled = await deps.settingsStore?.getSkillsDisabled();
  const scope: SkillScopeOptions = {
    systemDisabled,
    projectEnabled: opts.projectEnabled,
    defaultOn: opts.defaultOn,
    sessionEnabled: opts.sessionEnabled,
    sessionDisabled: opts.sessionDisabled,
  };

  return skills
    // ADR-126 §10: `deny` скрывает скилл из выдачи (в отличие от disabled).
    .filter((s) => resolveSkillRule(opts.permissionConfig, s.name)?.action !== 'deny')
    .map((s) => {
      const availability = resolveSkillAvailability(
        { name: s.name, category: s.category, groups: s.groups },
        scope,
      );
      const sessionOn = opts.sessionEnabled.includes(s.name);
      return {
        name: s.name,
        description: s.description,
        level: sessionOn ? 'session' : s.level,
        scope: s.scope,
        trusted: s.trusted,
        available: s.available,
        ...(s.unavailableReason ? { unavailableReason: s.unavailableReason } : {}),
        ...(s.missingCapabilities?.length ? { missingCapabilities: s.missingCapabilities } : {}),
        enabled: availability.enabled,
        disabled: !availability.enabled,
        ...(availability.reason ? { disabledReason: availability.reason } : {}),
      };
    });
}

/**
 * ADR-126 §11: scope-API скиллов (аналог MCP).
 * - `/sessions/:id/skills` — per-session enable/disable + effective;
 * - `/projects/:id/skills` — проектный скоуп (owner/lead);
 * - `/settings/skills` — instance-wide группы/имена + policy.
 */
export function createSessionSkillScopeRoutes(
  auth: AuthKit,
  deps: SkillScopeRoutesDeps,
  opts?: SkillScopeRoutesOptions,
): Hono {
  const app = new Hono();
  const writeGuard = opts?.writeGuard ?? (async (_c, next) => { await next(); });
  const resolveUserId = opts?.resolveUserId ?? (() => LOCAL_USER_ID);
  // ADR-052: граница service-key — проекция `allowedProjects` до RBAC и до сборки
  // эффективного списка скиллов сессии.
  const projectProjection = opts?.serviceProjectProjection ?? checkServiceProjectProjection;
  // Единая с `createSessionRoutes` семантика доступа к сессии: elevated
  // (ADMIN/LEAD) → всё; иначе владелец|ADMIN (`canAccess`) либо участник проекта
  // (`resolveCanAccessExtra`); standalone-дефолт — владелец `local`/без владельца.
  // Маршруты скиллов монтируются отдельной фабрикой (не под prefix-guard'ом
  // сессий), поэтому используют ровно тот же предикат, чтобы правила не расходились.
  const accessPredicate = createSessionAccessPredicate({
    canAccess: opts?.canAccess,
    resolveCanAccessExtra: opts?.resolveCanAccessExtra,
    localUserId: LOCAL_USER_ID,
    localOwnerResolver: opts?.localOwnerResolver,
  });
  const canAccess = async (session: Session, c: Context, userId: string): Promise<boolean> => {
    if ((await opts?.resolveElevated?.(c)) ?? false) return true;
    return accessPredicate(session, c, userId, accessKindOf(c.req.method));
  };
  const forbidden = (c: Context) => c.json(
    { error: { code: 'FORBIDDEN', message: 'Недостаточно прав для доступа к сессии' } },
    403,
  );

  /** Загружает сессию и проверяет доступ; `null` — ответ уже сформирован. */
  const loadAccessibleSession = async (c: Context): Promise<Session | Response> => {
    const id = c.req.param('id') ?? '';
    // ADR-148: доступ решают `ownerId`/`userId`/`projectId`, эндпоинтам нужны
    // `settings` сессии — история не читается.
    const session = await deps.sessionManager.getSessionMeta(id);
    if (!session) return c.json({ error: { code: 'NOT_FOUND', message: 'Сессия не найдена' } }, 404);
    // ADR-052: проекция `allowedProjects` — по проекту сессии, ДО RBAC (`canAccess`)
    // и до сборки эффективного списка скиллов. Сессия без проекта для
    // ограниченного ключа — fail-closed (инвариант 21).
    const denied = projectProjection(c, session.projectId);
    if (denied) return denied;
    const userId = await resolveUserId(c);
    if (!(await canAccess(session, c, userId))) return forbidden(c);
    return session;
  };

  const effective = async (c: Context) => {
    const id = c.req.param('id') ?? '';
    const loaded = await loadAccessibleSession(c);
    if (loaded instanceof Response) return loaded;
    const session = loaded;
    const projectId = session.projectId;
    const project = projectId && deps.projectStore
      ? await deps.projectStore.load(projectId).catch(() => null)
      : null;
    const workspace = projectId && deps.resolveProjectWorkspace
      ? await deps.resolveProjectWorkspace(projectId).catch(() => undefined)
      : undefined;
    const skills = await listEffectiveSkills(deps, {
      projectWorkspace: workspace,
      sessionEnabled: session.settings.skills ?? [],
      sessionDisabled: session.settings.skillsDisabled ?? [],
      projectEnabled: project?.skills ? project.skills.enabled : undefined,
      defaultOn: session.settings.skillsDefaultOn,
      permissionConfig: session.settings.permission ?? deps.permissionConfig,
      // «Как в рантайме»: capability-гейт считается по агенту сессии.
      capabilities: deps.resolveAgentCapabilities?.(session.settings.agentRole),
    });
    return c.json({
      session_id: id,
      skills,
      enabled: session.settings.skills ?? [],
      disabled: session.settings.skillsDisabled ?? [],
    });
  };

  app.get('/:id/skills', auth.requireAuth, effective);
  app.get('/:id/skills/effective', auth.requireAuth, effective);

  app.put('/:id/skills', auth.requireAuth, writeGuard, async (c) => {
    const loaded = await loadAccessibleSession(c);
    if (loaded instanceof Response) return loaded;
    const session = loaded;
    const body = await c.req.json().catch(() => ({}));
    const parsed = sessionSkillUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Некорректные данные скиллов сессии' } }, 400);
    }
    const { name, enabled, skills, skillsDisabled } = parsed.data;
    // read-modify-write сессии — точечно, под локом порта (`mutateMeta`): без
    // этого параллельные PUT/PATCH на одной сессии затирают правки друг друга
    // (lost update — победитель сохраняет свой снапшот целиком), а полный снимок
    // затирал бы и параллельную дозапись сообщений. `updatedAt` двигается —
    // паритет с прежним `updateSession`.
    const mutated = await deps.sessionManager.mutateMeta(session.id, (s) => {
      if (name !== undefined) {
        const enabledList = new Set(s.settings.skills ?? []);
        const disabledList = new Set(s.settings.skillsDisabled ?? []);
        if (enabled) { enabledList.add(name); disabledList.delete(name); }
        else { enabledList.delete(name); disabledList.add(name); }
        s.settings.skills = [...enabledList];
        s.settings.skillsDisabled = [...disabledList];
      }
      if (skills !== undefined) s.settings.skills = skills;
      if (skillsDisabled !== undefined) s.settings.skillsDisabled = skillsDisabled;
    });
    if (mutated.found) {
      // Скоуп сессии изменился → `session.updated` в канал **этой** сессии (тот
      // же путь публикации, что у тула `synth_mcp_enable`, `level: 'session'`):
      // иначе открытая вкладка настроек показывала бы старые переключатели.
      // `updated_at` берём из точечной правки (мутация его двигает).
      opts?.eventBus?.publish(session.id, 'session.updated', {
        session_id: session.id,
        settings: mutated.session.settings,
        updated_at: mutated.session.updatedAt,
      });
      // Плюс инстансное `skills.updated` со `scope: 'session'`: панели скиллов
      // видят, что смена пришла из уровневой операции (перечитывают эффективные
      // списки своей сессии, чужие события не трогают).
      opts?.onSkillsChanged?.({
        ...(name !== undefined ? { name } : {}),
        action: 'scope',
        scope: 'session',
        sessionId: session.id,
      });
    }
    return effective(c);
  });

  return app;
}

export function createProjectSkillScopeRoutes(
  auth: AuthKit,
  deps: SkillScopeRoutesDeps,
  opts?: SkillScopeRoutesOptions,
): Hono {
  const app = new Hono();
  const writeGuard = opts?.writeGuard ?? (async (_c, next) => { await next(); });
  const resolveUserId = opts?.resolveUserId ?? (() => LOCAL_USER_ID);
  /** Гибрид (ADR-042): клиент удалённого backend (managed не передаёт). */
  const resolveRemoteClient = (): RemoteBackendClient | null => opts?.getRemoteClient?.() ?? null;
  // ADR-052: граница service-key — проекция `allowedProjects` до загрузки проекта
  // и до RBAC-колбэка (`canAccessProject`).
  const projectProjection = opts?.serviceProjectProjection ?? checkServiceProjectProjection;
  /** RemoteError → HTTP-ответ (тот же формат, что у project-роутов). */
  const mapRemoteError = (c: Context, err: unknown): Response | undefined => {
    const http = remoteErrorToHttp(err);
    if (!http) return undefined;
    return c.json(
      { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
      http.status as 400 | 401 | 404 | 409 | 500 | 502,
    );
  };
  // Standalone — однопользовательский режим; backend переопределяет
  // `opts.canAccessProject` (owner/LEAD/ADMIN), как project-роуты.
  const canAccessProject = async (project: Project, c: Context, userId: string): Promise<boolean> => {
    if (opts?.canAccessProject) return opts.canAccessProject(project, c, userId);
    return true;
  };
  const forbidden = (c: Context) => c.json(
    { error: { code: 'FORBIDDEN', message: 'Недостаточно прав для доступа к проекту' } },
    403,
  );

  /** Загружает проект и проверяет доступ; `null` — ответ уже сформирован. */
  const loadAccessibleProject = async (c: Context): Promise<Project | Response> => {
    const id = c.req.param('id') ?? '';
    // ADR-052: проекция `allowedProjects` — до порта проектов и до RBAC: чужой
    // проектный hard-gate скиллов не читается и не меняется.
    const denied = projectProjection(c, id);
    if (denied) return denied;
    if (!deps.projectStore) return c.json({ error: { code: 'INTERNAL_ERROR', message: 'projectStore не настроен' } }, 500);
    const project = await deps.projectStore.load(id);
    if (!project) return c.json({ error: { code: 'NOT_FOUND', message: 'Проект не найден' } }, 404);
    const userId = await resolveUserId(c);
    if (!(await canAccessProject(project, c, userId))) return forbidden(c);
    return project;
  };

  const read = async (c: Context) => {
    const id = c.req.param('id') ?? '';
    // Гибрид (ADR-042): проектный скоуп скиллов удалённого проекта живёт на
    // сервере — проксируем целиком (локальный SkillService его не знает).
    if (isRemoteRef(id)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        return c.json(toRemote((await remoteClient.getProjectSkills(toLocalId(id))) as Record<string, unknown>));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const loaded = await loadAccessibleProject(c);
    if (loaded instanceof Response) return loaded;
    const project = loaded;
    const workspace = deps.resolveProjectWorkspace
      ? await deps.resolveProjectWorkspace(id).catch(() => undefined)
      : project.workspace;
    const skills = await listEffectiveSkills(deps, {
      projectWorkspace: workspace,
      sessionEnabled: [],
      sessionDisabled: [],
      projectEnabled: project.skills ? project.skills.enabled : undefined,
      defaultOn: project.skills ? project.skills.defaultOn : undefined,
      permissionConfig: deps.permissionConfig,
      // У проекта нет агента — «доступен» = инстанс в принципе поддерживает
      // capability (проектная страница не должна быть серой).
      capabilities: Object.values(ToolCapability),
    });
    return c.json({
      project_id: id,
      skills,
      enabled: project.skills?.enabled ?? [],
      defaultOn: project.skills?.defaultOn ?? [],
    });
  };

  app.get('/:id/skills', auth.requireAuth, read);

  app.put('/:id/skills', auth.requireAuth, writeGuard, async (c) => {
    const putId = c.req.param('id') ?? '';
    const body = await c.req.json().catch(() => ({}));
    const parsed = projectSkillUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Некорректные данные скиллов проекта' } }, 400);
    }
    // Гибрид (ADR-042): права проверяет сервер проекта, локальный стор не трогаем.
    if (isRemoteRef(putId)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        return c.json(toRemote(
          (await remoteClient.updateProjectSkills(toLocalId(putId), parsed.data)) as Record<string, unknown>,
        ));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const loaded = await loadAccessibleProject(c);
    if (loaded instanceof Response) return loaded;
    const project = loaded;
    project.skills = {
      enabled: parsed.data.enabled ?? project.skills?.enabled ?? [],
      defaultOn: parsed.data.defaultOn ?? project.skills?.defaultOn ?? [],
    };
    project.updatedAt = new Date().toISOString();
    await deps.projectStore!.save(project);
    // Мутация видна другому клиенту (инвариант 27): `project.updated` в канал
    // каждой сессии проекта — тот же путь, что у `PUT /:id` и
    // `PUT /projects/:id/mcp`. Жёсткий гейт проекта влияет на эффективные
    // списки его сессий, поэтому проектная панель и вкладка сессии должны
    // перечитать списки.
    await opts?.onProjectChanged?.(project.id);
    // Плюс инстансное `skills.updated` со `scope: 'project'`.
    opts?.onSkillsChanged?.({ action: 'scope', scope: 'project', projectId: project.id });
    return read(c);
  });

  return app;
}

export function createSkillSettingsRoutes(
  auth: AuthKit,
  deps: Pick<SkillScopeRoutesDeps, 'settingsStore' | 'trustedProjectDirsDefaults'>,
  opts?: SkillScopeRoutesOptions,
): Hono {
  const app = new Hono();
  const writeGuard = opts?.writeGuard ?? (async (_c, next) => { await next(); });

  // ADR-052: instance-настройки скиллов действуют на все проекты сразу (hard-gate,
  // политика, trust-каталоги) — для ключа с непустым `allowedProjects` адрес
  // инстансный и fail-closed (инвариант 21).
  const projectProjection = opts?.serviceProjectProjection ?? checkServiceProjectProjection;

  /** Максимум элементов и длина одного пути в runtime-trust (валидация входа). */
  const MAX_TRUSTED_DIRS = 100;
  const MAX_TRUSTED_DIR_LENGTH = 4096;

  /** Полный ответ `GET/PUT /settings/skills` (trust-блок включён). */
  const buildSettingsResponse = async () => {
    const disabled = (await deps.settingsStore?.getSkillsDisabled()) ?? { categories: [], groups: [], skills: [] };
    const disabledForNewProjects = (await deps.settingsStore?.getSkillsDisabledForNewProjects())
      ?? { categories: [], groups: [], skills: [] };
    const policy = (await deps.settingsStore?.getSkillsPolicy()) ?? 'auto';
    // Trust-гейт: runtime (settings.json/PG) приоритетнее config.yaml; `undefined`
    // — runtime не задан. Уровень 3 — дефолт (config пуст).
    const trustedProjectDirsDefaults = [...(deps.trustedProjectDirsDefaults ?? [])];
    const runtimeTrusted = await deps.settingsStore?.getSkillsTrustedProjectDirs();
    const trustedProjectDirs = runtimeTrusted ?? trustedProjectDirsDefaults;
    const trustedProjectDirsSource: 'runtime' | 'config' | 'default' =
      runtimeTrusted !== undefined
        ? 'runtime'
        : trustedProjectDirsDefaults.length > 0 ? 'config' : 'default';
    return {
      disabled,
      disabledForNewProjects,
      policy,
      trustedProjectDirs,
      trustedProjectDirsDefaults,
      trustedProjectDirsSource,
      // Инвариант 24: резолверы trust-гейта собираются на старте процесса.
      restartRequired: true,
    };
  };

  /**
   * Нормализует `trustedProjectDirs` из тела PUT: trim, пустые отбрасываются,
   * не более 100 элементов, каждый ≤ 4096 символов. `null` — сброс runtime.
   */
  const normalizeTrustedProjectDirs = (
    value: unknown,
  ): { dirs: string[] } | { error: string } => {
    if (!Array.isArray(value)) return { error: 'trustedProjectDirs должен быть массивом строк' };
    const dirs: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') return { error: 'trustedProjectDirs должен быть массивом строк' };
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (trimmed.length > MAX_TRUSTED_DIR_LENGTH) {
        return { error: `Элемент trustedProjectDirs длиннее ${MAX_TRUSTED_DIR_LENGTH} символов` };
      }
      dirs.push(trimmed);
    }
    if (dirs.length > MAX_TRUSTED_DIRS) {
      return { error: `trustedProjectDirs: не более ${MAX_TRUSTED_DIRS} элементов` };
    }
    return { dirs };
  };

  app.get('/skills', auth.requireAuth, async (c) => {
    const denied = projectProjection(c);
    if (denied) return denied;
    return c.json(await buildSettingsResponse());
  });

  app.put('/skills', auth.requireAuth, writeGuard, async (c) => {
    const denied = projectProjection(c);
    if (denied) return denied;
    if (!deps.settingsStore) return c.json({ error: { code: 'INTERNAL_ERROR', message: 'settingsStore не настроен' } }, 500);
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const parsed = skillsSystemSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Некорректные данные отключения скиллов' } }, 400);
    }
    // Trust-гейт: отсутствие поля — не трогаем; `null` — сброс runtime к config;
    // массив — замена runtime. Валидируем до любых мутаций.
    const hasTrusted = body !== null && typeof body === 'object'
      && Object.prototype.hasOwnProperty.call(body, 'trustedProjectDirs');
    const trustedRaw = hasTrusted ? body.trustedProjectDirs : undefined;
    let trustedDirs: string[] | undefined;
    if (hasTrusted && trustedRaw !== null) {
      const normalized = normalizeTrustedProjectDirs(trustedRaw);
      if ('error' in normalized) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: normalized.error } }, 400);
      }
      trustedDirs = normalized.dirs;
    }
    if (parsed.data.disabled) {
      await deps.settingsStore.setSkillsDisabled(parsed.data.disabled);
    } else if (body.disabled === undefined) {
      // Legacy-совместимость: тело-бакет `{categories,groups,skills}`.
      // Только при наличии хотя бы одного из этих полей — иначе `{}` (или тело
      // с новыми полями, напр. `trustedProjectDirs`) сбрасывало бы hard-gate.
      const legacyShape = ['categories', 'groups', 'skills'].some((key) => key in body);
      if (legacyShape) {
        const legacy = skillsDisabledSchema.safeParse(body);
        if (legacy.success) await deps.settingsStore.setSkillsDisabled(legacy.data);
      }
    }
    if (parsed.data.disabledForNewProjects) {
      await deps.settingsStore.setSkillsDisabledForNewProjects(parsed.data.disabledForNewProjects);
    }
    if (typeof parsed.data.policy === 'string') {
      await deps.settingsStore.setSkillsPolicy(parsed.data.policy as never);
    }
    if (hasTrusted) {
      if (trustedRaw === null) await deps.settingsStore.clearSkillsTrustedProjectDirs();
      else if (trustedDirs) await deps.settingsStore.setSkillsTrustedProjectDirs(trustedDirs);
    }
    const disabled = (await deps.settingsStore.getSkillsDisabled()) ?? { categories: [], groups: [], skills: [] };
    opts?.onSkillsDisabledChange?.(disabled);
    // Instance-wide гейты/политика изменились → `skills.updated`
    // (`action: 'scope'`, `scope: 'instance'`): панели скиллов и пикер в
    // композере перечитывают состав и доступность без перезагрузки страницы.
    opts?.onSkillsChanged?.({ action: 'scope', scope: 'instance' });
    return c.json(await buildSettingsResponse());
  });

  app.delete('/skills', auth.requireAuth, writeGuard, async (c) => {
    const denied = projectProjection(c);
    if (denied) return denied;
    await deps.settingsStore?.clearSkillsDisabled();
    await deps.settingsStore?.clearSkillsDisabledForNewProjects();
    await deps.settingsStore?.clearSkillsPolicy();
    opts?.onSkillsDisabledChange?.({ categories: [], groups: [], skills: [] });
    opts?.onSkillsChanged?.({ action: 'scope', scope: 'instance' });
    return c.json({ status: 'reset' });
  });

  return app;
}
