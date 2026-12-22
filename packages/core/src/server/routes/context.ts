import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Project, Session } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { InstructionsInfo, InstructionsInfoResolver } from '../../engine/context/instructions.js';
import type { InstructionsUsageSnapshot } from '../../engine/context/instructions-usage.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { isRemoteRef, toLocalId, toRemoteRef, remoteErrorToHttp } from '../../remote/aggregate.js';
import { checkServiceProjectProjection } from '../service-scope.js';

const LOCAL_USER_ID = 'local';

/** Структурный контракт хранилища проектов (core/backend реализации совместимы). */
export interface ContextProjectStore {
  load(id: string): Promise<Project | null>;
}

export interface ContextRoutesMessages {
  missingScope: string;
  sessionNotFound: string;
  projectNotFound: string;
  forbiddenSession: string;
  forbiddenProject: string;
  internal: string;
  /** `remote:`-сущность запрошена без подключённого гибрида (502). */
  remoteUnavailable: string;
}

const DEFAULT_MESSAGES: ContextRoutesMessages = {
  missingScope: 'Укажите session_id или project_id',
  sessionNotFound: 'Сессия не найдена',
  projectNotFound: 'Проект не найден',
  forbiddenSession: 'Недостаточно прав для доступа к сессии',
  forbiddenProject: 'Недостаточно прав для доступа к проекту',
  internal: 'Хранилище не настроено',
  remoteUnavailable: 'Гибридный режим не настроен',
};

export interface ContextRoutesOptions {
  /**
   * Резолвер снимка проектных инструкций (ADR-069 Фаза 2a) — общий core-модуль.
   * Для сессии без проекта вызывается с `workspace: undefined`.
   */
  resolveInstructions: InstructionsInfoResolver;
  /**
   * Реестр **фактически использованных** инструкций (движок пишет его там же,
   * где публикует `context.instructions_loaded`). Не задан — `/instructions/used`
   * отдаёт пустой снимок.
   */
  getInstructionsUsage?: (sessionId: string) => InstructionsUsageSnapshot | null;
  sessionManager?: SessionManager;
  projectStore?: ContextProjectStore;
  /** Резолв абсолютного рабочего каталога проекта по id (как в skills-роутах). */
  resolveProjectWorkspace?: (projectId: string) => Promise<string | undefined>;
  /** Окно модели для капа (по умолчанию — динамический кап от дефолтного окна). */
  resolveContextWindow?: (session: Session | null, project: Project | null) => number | undefined;
  /** Резолв id текущего пользователя (standalone — `local`). */
  resolveUserId?: (c: Context) => string | Promise<string>;
  /** Доступ к сессии (владелец|ADMIN). Standalone — owner local/none. */
  canAccess?: (session: Session, c: Context, userId: string) => boolean | Promise<boolean>;
  /** Доступ к проекту (owner/LEAD/ADMIN). Standalone — разрешено. */
  canAccessProject?: (project: Project, c: Context, userId: string) => boolean | Promise<boolean>;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`)
   * при доступе к сессии. Managed не задаёт (id реальные).
   */
  localOwnerResolver?: LocalOwnerResolver;
  /** Локализованные сообщения (backend — `t()`). */
  messages?: (c: Context) => ContextRoutesMessages;
  /**
   * Гибрид (ADR-042): клиент удалённого backend. Передан — `remote:`-сущности
   * форвардятся на сервер; не передан (managed backend) — remote-ветки выключены.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}

/**
 * ADR-069 §9.3: read-only прозрачность проектных инструкций.
 *
 * `GET /instructions?session_id=<id>` — снимок для workspace проекта сессии
 * (сессия без проекта → пустой результат с причиной `no-project`).
 * `GET /instructions?project_id=<id>` — снимок для проекта.
 *
 * RBAC — как у аналогов: сессия — владелец|ADMIN (`canAccess`), проект —
 * owner/LEAD/ADMIN (`canAccessProject`). Резолвер (discovery/threat-scan)
 * не дублируется — передан через `opts.resolveInstructions`.
 *
 * **service-key (ADR-052): проектная проекция `allowedProjects`.** Ключ — не
 * участник проекта, а роль `ADMIN` даёт ему сквозной проектный доступ, поэтому
 * единственная граница машинного ключа — проекция; применяется до RBAC и до
 * чтения файлов (шов `checkServiceProjectProjection`).
 */
export function createContextRoutes(auth: AuthKit, opts: ContextRoutesOptions): Hono {
  const app = new Hono();
  const messages = (c: Context): ContextRoutesMessages => opts.messages?.(c) ?? DEFAULT_MESSAGES;
  const resolveUserId = opts.resolveUserId ?? (() => LOCAL_USER_ID);

  // Standalone: владелец `local`/без владельца — доступен; backend переопределяет
  // `opts.canAccess` (владелец|ADMIN), как в session-роутах.
  const canAccess = async (session: Session, c: Context, userId: string): Promise<boolean> => {
    if (opts.canAccess) return opts.canAccess(session, c, userId);
    const owner = session.ownerId ?? session.userId;
    // ADR-043 (гибрид): «своя» сессия доступна самому пользователю (owner === userId).
    if (!owner || owner === LOCAL_USER_ID || owner === userId) return true;
    // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) — доступен.
    return opts.localOwnerResolver ? opts.localOwnerResolver.isLocalOwner(owner) : false;
  };

  // Standalone — однопользовательский режим; backend переопределяет
  // `opts.canAccessProject` (owner/LEAD/ADMIN), как project-роуты.
  const canAccessProject = async (project: Project, c: Context, userId: string): Promise<boolean> => {
    if (opts.canAccessProject) return opts.canAccessProject(project, c, userId);
    return true;
  };

  const fail = (c: Context, status: 400 | 403 | 404 | 500, code: string, message: string) =>
    c.json({ error: { code, message } }, status);

  app.get('/instructions', auth.requireAuth, async (c) => {
    const sessionId = c.req.query('session_id');
    const projectId = c.req.query('project_id');

    // ADR-052: проекция `allowedProjects` — первой строкой обработчика, до RBAC,
    // до загрузки проекта и до чтения файлов инструкций. Прямой адрес проекта
    // (`?project_id=`) проверяется сразу; сессия адресует проект через привязку —
    // проверка ниже, сразу после загрузки меты. Запрос без адреса (ни проекта, ни
    // сессии) для ограниченного ключа — fail-closed (инвариант 21).
    if (!sessionId) {
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;
    }

    // Гибрид (ADR-042/ADR-069): `remote:`-сущность живёт на сервере — запрос
    // форвардится как есть (id — без префикса), ответ возвращается с `remote:`-
    // ссылкой. Локальная сущность (даже при подключённом гибриде) резолвится
    // локальным core.
    const remoteScope: 'session' | 'project' | null =
      sessionId && isRemoteRef(sessionId)
        ? 'session'
        : projectId && isRemoteRef(projectId)
          ? 'project'
          : null;
    if (remoteScope) {
      // ADR-052: удалённая сессия адресует проект на сервере — ограниченный ключ
      // не выходит за проекцию и здесь (прямой `remote:`-адрес проекта проверен
      // выше, fail-closed: в `allowedProjects` попадает и `remote:`-id).
      if (remoteScope === 'session') {
        const deniedRemote = checkServiceProjectProjection(c, sessionId);
        if (deniedRemote) return deniedRemote;
      }
      let client: RemoteBackendClient | null;
      try {
        client = opts.getRemoteClient?.() ?? null;
      } catch {
        client = null;
      }
      if (!client) {
        return c.json(
          { error: { code: 'REMOTE_UNAVAILABLE', message: messages(c).remoteUnavailable } },
          502,
        );
      }
      const localId = toLocalId(remoteScope === 'session' ? sessionId! : projectId!);
      const idKey = remoteScope === 'session' ? 'session_id' : 'project_id';
      try {
        const data = await client.request<Record<string, unknown>>(
          'GET',
          `/api/v2/context/instructions?${idKey}=${encodeURIComponent(localId)}`,
        );
        const remoteId = typeof data[idKey] === 'string' ? (data[idKey] as string) : localId;
        data[idKey] = toRemoteRef(remoteId);
        return c.json(data);
      } catch (err) {
        const http = remoteErrorToHttp(err);
        if (http) {
          return c.json(
            { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
            http.status as 400 | 401 | 403 | 404 | 409 | 500 | 502,
          );
        }
        throw err;
      }
    }

    const userId = await resolveUserId(c);

    if (sessionId) {
      if (!opts.sessionManager) return fail(c, 500, 'INTERNAL_ERROR', messages(c).internal);
      // ADR-148 этап 4: истории здесь не нужны — только `projectId`, привязка к
      // worktree и настройки (`settings.model` в `resolveContextWindow`).
      const session = await opts.sessionManager.getSessionMeta(sessionId);
      if (!session) return fail(c, 404, 'NOT_FOUND', messages(c).sessionNotFound);
      // ADR-052: проекция — по проекту сессии, ДО RBAC (`canAccess`) и до чтения
      // файлов: инструкции чужого проекта — тоже исполняемый в следующем ходе
      // текст. Сессия без проекта для ограниченного ключа — fail-closed.
      const denied = checkServiceProjectProjection(c, session.projectId);
      if (denied) return denied;
      if (!(await canAccess(session, c, userId))) {
        return fail(c, 403, 'FORBIDDEN', messages(c).forbiddenSession);
      }

      const linkedProjectId = session.projectId;
      const project = linkedProjectId && opts.projectStore
        ? await opts.projectStore.load(linkedProjectId).catch(() => null)
        : null;
      // Рабочий каталог сессии — как у оркестратора: привязка к worktree
      // (ADR-114) приоритетнее каталога проекта, иначе панель показывает не ту
      // цепочку инструкций.
      const workspace = session.worktree?.directory
        ?? (linkedProjectId && opts.resolveProjectWorkspace
          ? await opts.resolveProjectWorkspace(linkedProjectId).catch(() => undefined)
          : undefined);

      const info: InstructionsInfo = await opts.resolveInstructions({
        workspace,
        projectId: linkedProjectId,
        contextWindow: opts.resolveContextWindow?.(session, project),
      });
      return c.json({ session_id: sessionId, ...info });
    }

    if (projectId) {
      if (!opts.projectStore) return fail(c, 500, 'INTERNAL_ERROR', messages(c).internal);
      const project = await opts.projectStore.load(projectId);
      if (!project) return fail(c, 404, 'NOT_FOUND', messages(c).projectNotFound);
      if (!(await canAccessProject(project, c, userId))) {
        return fail(c, 403, 'FORBIDDEN', messages(c).forbiddenProject);
      }

      const workspace = opts.resolveProjectWorkspace
        ? await opts.resolveProjectWorkspace(projectId).catch(() => undefined)
        : project.workspace || undefined;

      const info: InstructionsInfo = await opts.resolveInstructions({
        workspace,
        projectId,
        contextWindow: opts.resolveContextWindow?.(null, project),
      });
      return c.json({ project_id: projectId, ...info });
    }

    return fail(c, 400, 'VALIDATION_ERROR', messages(c).missingScope);
  });

  /**
   * `GET /instructions/used?session_id=<id>` — **фактически использованные**
   * инструкции последнего хода (реестр движка), а не скан каталога.
   *
   * Зачем: таблица «Статистика → Проектные инструкции» живёт на событиях
   * `context.instructions_loaded`, а события не воспроизводятся после
   * перезагрузки страницы — без этого роута стор пуст до следующего хода.
   * Скан (`/instructions`) отвечает на другой вопрос («что будет загружено»),
   * поэтому его для таблицы не используем.
   */
  app.get('/instructions/used', auth.requireAuth, async (c) => {
    const sessionId = c.req.query('session_id');
    if (!sessionId) return fail(c, 400, 'VALIDATION_ERROR', messages(c).missingScope);

    // Гибрид (ADR-042): `remote:`-сессия живёт на сервере — форвардим.
    if (isRemoteRef(sessionId)) {
      const deniedRemote = checkServiceProjectProjection(c, sessionId);
      if (deniedRemote) return deniedRemote;
      let client: RemoteBackendClient | null;
      try {
        client = opts.getRemoteClient?.() ?? null;
      } catch {
        client = null;
      }
      if (!client) {
        return c.json(
          { error: { code: 'REMOTE_UNAVAILABLE', message: messages(c).remoteUnavailable } },
          502,
        );
      }
      const localId = toLocalId(sessionId);
      try {
        const data = await client.request<Record<string, unknown>>(
          'GET',
          `/api/v2/context/instructions/used?session_id=${encodeURIComponent(localId)}`,
        );
        const remoteId = typeof data.session_id === 'string' ? data.session_id : localId;
        data.session_id = toRemoteRef(remoteId);
        return c.json(data);
      } catch (err) {
        const http = remoteErrorToHttp(err);
        if (http) {
          return c.json(
            { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
            http.status as 400 | 401 | 403 | 404 | 409 | 500 | 502,
          );
        }
        throw err;
      }
    }

    const userId = await resolveUserId(c);
    if (!opts.sessionManager) return fail(c, 500, 'INTERNAL_ERROR', messages(c).internal);
    const session = await opts.sessionManager.getSessionMeta(sessionId);
    if (!session) return fail(c, 404, 'NOT_FOUND', messages(c).sessionNotFound);
    // ADR-052: проекция — по проекту сессии, до RBAC.
    const denied = checkServiceProjectProjection(c, session.projectId);
    if (denied) return denied;
    if (!(await canAccess(session, c, userId))) {
      return fail(c, 403, 'FORBIDDEN', messages(c).forbiddenSession);
    }

    const snapshot = opts.getInstructionsUsage?.(sessionId) ?? null;
    return c.json({
      session_id: sessionId,
      files: snapshot?.files ?? [],
      total_chars: snapshot?.totalChars ?? 0,
      total_raw_chars: snapshot?.totalRawChars ?? 0,
      total_limited: snapshot?.totalLimited ?? false,
      updated_at: snapshot?.updatedAt ?? null,
    });
  });

  return app;
}
