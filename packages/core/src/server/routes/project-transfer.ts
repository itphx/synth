// HTTP-эндпоинты переноса проектов между мирами (гибрид, UI-слой поверх remote/transfer.ts).
//   POST /api/v2/projects/:id/publish      — локальный проект → удалённый backend;
//   POST /api/v2/projects/:id/fork-local   — удалённый проект → локальный мир.
// «Всегда всё»: сессии и файлы переносятся безусловно (includeFiles/includeSessions=true).
// Сам перенос выполняет transfer.ts in-process (как CLI `synth project publish|fork`);
// роуты лишь резолвят зависимости (store/sessionManager/workspace) и проверяют доступность
// runtime-подключения к backend (getRemoteClient). Монтируется на тот же префикс, что и
// projects-роуты: пути :id/publish и :id/fork-local не конфликтуют с :id (другой сегментный состав).
//
// ADR-052: перенос проекта — это выгрузка/затягивание **всего** проекта на другой
// инстанс, поэтому граница здесь — проектная проекция service-key
// (`allowedProjects`), а не роли: роли `ADMIN` дают сквозной доступ ко всем
// проектам, а сервисный ключ не участник проекта (инвариант 21). Без шва ключ с
// `allowedProjects:['p1']` выгружал чужой проект; теперь проекция применяется к
// `:id` каждой точки (`publish`, `publish/progress`, `fork-local`) до обращения к
// хранилищу и к удалённому backend.

import { stat } from 'node:fs/promises';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AuthKit } from '../../auth/local.js';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { EventBus } from '../../events/bus.js';
import { isRemoteRef, toLocalId, toRemoteRef, remoteErrorToHttp } from '../../remote/aggregate.js';
import { resolveLocalWorkspace, syncProjectToRemote, forkProjectToLocal } from '../../remote/transfer.js';
import {
  TransferProgressRegistry,
  transferProgressKey,
} from '../../remote/transfer-progress.js';
import { serializeProject } from '../serialize.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

/**
 * Реестр прогресса публикации — один на процесс.
 *
 * Ключ записи — `${userId}:${projectId}`: чужой пользователь не видит чужой
 * прогресс (для него запись выглядит как `idle`). Снапшоты in-memory и живут
 * ~10 минут после завершения (см. `TransferProgressRegistry`).
 */
export const projectPublishProgress = new TransferProgressRegistry();

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/** Ответ на ошибку переноса: RemoteError — по HTTP-статусу, прочее — 500 INTERNAL_ERROR. */
function mapTransferError(c: Context, err: unknown): Response {
  const mapped = mapRemoteError(c, err);
  if (mapped) return mapped;
  return c.json(
    { error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } },
    500,
  );
}

/** Опции фабрики переноса проекта (ADR-052 — проектная проекция service-key). */
export interface ProjectTransferRoutesOptions {
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`). Дефолт —
   * core-`checkServiceProjectProjection` (managed подставляет backend-обёртку с
   * i18n). Применяется к `:id` каждой точки (`publish`, `publish/progress`,
   * `fork-local`) **до** обращения к хранилищу, к прогрессу и к удалённому
   * backend: ключ, ограниченный проектами, получает `403 PROJECT_FORBIDDEN` вне
   * `allowedProjects`. Без шва роль `ADMIN` давала сквозной доступ, и ключ
   * с `allowedProjects:['p1']` выгружал чужой проект на другой инстанс
   * (инвариант 21). Для интерактивных кред и ключей без `allowedProjects` —
   * no-op (это не RBAC).
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

export function createProjectTransferRoutes(
  auth: AuthKit,
  store: ProjectRepository,
  sessionManager: SessionManager,
  /** Корень локальных workspace ({dataDir}/workspaces) — для resolveLocalWorkspace и forkProjectToLocal. */
  workspacesRoot: string,
  /** Рабочий каталог по умолчанию (для локальных проектов без workspace). */
  defaultWorkingDir: string,
  /**
   * Геттер текущего клиента к удалённому backend (runtime-подключение):
   * возвращает null, когда гибрид не подключён.
   */
  getRemoteClient?: () => RemoteBackendClient | null,
  /**
   * ADR-089: шина событий локального инстанса — для уведомления WS-хаба о
   * сессиях, импортированных `forkProjectToLocal` (авто-подписка клиентов
   * владельца по `session.created`, без переподключения).
   */
  eventBus?: EventBus,
  /**
   * Реестр прогресса публикации. Дефолт — модульный singleton процесса
   * (`projectPublishProgress`), чтобы `POST /:id/publish` и
   * `GET /:id/publish/progress` видели одну и ту же запись даже при разных
   * экземплярах фабрики.
   */
  progressRegistry: TransferProgressRegistry = projectPublishProgress,
  /** ADR-052: проекция `allowedProjects` (см. `ProjectTransferRoutesOptions`). */
  options: ProjectTransferRoutesOptions = {},
): Hono {
  const app = new Hono();
  const resolveClient = (): RemoteBackendClient | undefined => getRemoteClient?.() ?? undefined;

  // ADR-052: граница service-key — до хранилища и до удалённого backend.
  const projectProjection = options.serviceProjectProjection ?? checkServiceProjectProjection;

  /**
   * `undefined` — проект входит в проекцию ключа (или это не service-key),
   * иначе готовый `403 PROJECT_FORBIDDEN`.
   */
  const projectionDenied = (c: Context, projectId?: string): Response | undefined =>
    projectProjection(c, projectId);

  /** id пользователя запроса — часть ключа прогресса (чужой прогресс не виден). */
  const resolveUserId = async (c: Context): Promise<string> => {
    const user = await Promise.resolve(auth.getCurrentUser?.(c) ?? null);
    return user?.id ?? 'local';
  };

  // POST /api/v2/projects/:id/publish — локальный проект → сервер.
  // Тело: { remote_project_id?: string } — id существующего удалённого проекта (в форме
  // 'remote:<uuid>' или сырой серверный id): задан → обновление, иначе создание нового.
  app.post('/:id/publish', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // ADR-052: проекция `allowedProjects` — до проверок формы, до хранилища и до
    // удалённого backend (проекция — граница доступа, а не RBAC).
    const deniedProject = projectionDenied(c, id);
    if (deniedProject) return deniedProject;
    if (isRemoteRef(id)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'Нельзя опубликовать удалённый проект' },
      }, 400);
    }
    const remoteClient = resolveClient();
    if (!remoteClient) {
      return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
    }
    const project = await store.load(id);
    if (!project) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Проект не найден' } }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const remoteProjectId = typeof body.remote_project_id === 'string' && body.remote_project_id
      ? toLocalId(body.remote_project_id)
      : undefined;

    const localProjectDir = resolveLocalWorkspace(project, workspacesRoot, defaultWorkingDir);
    try {
      const s = await stat(localProjectDir);
      if (!s.isDirectory()) throw new Error('workspace не является директорией');
    } catch {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `Каталог workspace проекта не найден: ${localProjectDir}`,
        },
      }, 400);
    }

    // Публикация переносит **историю** сессий — нужен полный список.
    // Прогресс — в реестре (ключ по пользователю и проекту): с этого момента
    // `GET /:id/publish/progress` отдаёт живые счётчики.
    const userId = await resolveUserId(c);
    const progressKey = transferProgressKey(userId, project.id);
    progressRegistry.begin(progressKey);

    try {
      const localSessions = await sessionManager.listSessionsWithMessages({ projectId: project.id });
      const stats = await syncProjectToRemote({
        localProject: project,
        remoteClient,
        remoteProjectId,
        includeFiles: true,
        includeSessions: true,
        localProjectDir,
        localSessions,
        onProgress: (progress) => { progressRegistry.update(progressKey, progress); },
      });
      progressRegistry.complete(progressKey);
      return c.json({
        ok: true,
        project_id: toRemoteRef(stats.projectId),
        created: stats.created,
        sessions_imported: stats.sessionsImported,
        files_uploaded: stats.filesUploaded,
      }, 201);
    } catch (err) {
      progressRegistry.fail(progressKey, err);
      return mapTransferError(c, err);
    }
  });

  // GET /api/v2/projects/:id/publish/progress — прогресс публикации (опрос UI).
  // Только счётчики: путей/имён файлов и секретов в ответе нет. Неизвестный
  // проект/никогда не публиковали/чужой пользователь → `{active:false, phase:"idle"}`.
  app.get('/:id/publish/progress', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // ADR-052: прогресс адресует проект — чужой не открывается ключу с
    // непустым `allowedProjects`.
    const deniedProject = projectionDenied(c, id);
    if (deniedProject) return deniedProject;
    if (isRemoteRef(id)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'Нельзя опубликовать удалённый проект' },
      }, 400);
    }
    const userId = await resolveUserId(c);
    return c.json(progressRegistry.get(transferProgressKey(userId, id)));
  });

  // POST /api/v2/projects/:id/fork-local — удалённый проект → локальный мир.
  // Тело: { local_name?: string } — имя локальной копии (по умолчанию — имя удалённого).
  app.post('/:id/fork-local', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // ADR-052: проекция `allowedProjects` — до удалённого backend и до создания
    // локальной копии: удалённый проект ключу с непустым `allowedProjects` не
    // принадлежит, поэтому это fail-closed (403), а не «нет гибрида» (502).
    const deniedProject = projectionDenied(c, id);
    if (deniedProject) return deniedProject;
    if (!isRemoteRef(id)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'Склонировать локально можно только удалённый проект' },
      }, 400);
    }
    const remoteClient = resolveClient();
    if (!remoteClient) {
      return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
    }
    const body = await c.req.json().catch(() => ({}));
    const localName = typeof body.local_name === 'string' && body.local_name.trim()
      ? body.local_name.trim()
      : undefined;

    try {
      const stats = await forkProjectToLocal({
        remoteProjectId: toLocalId(id),
        remoteClient,
        localProjectStore: store,
        localSessionManager: sessionManager,
        includeFiles: true,
        includeSessions: true,
        localWorkspacesRoot: workspacesRoot,
        localName,
        eventBus,
      });
      const localProject = await store.load(stats.projectId);
      if (!localProject) {
        return c.json({
          error: { code: 'INTERNAL_ERROR', message: 'Локальный проект не найден после клонирования' },
        }, 500);
      }
      return c.json(serializeProject(localProject), 201);
    } catch (err) {
      return mapTransferError(c, err);
    }
  });

  return app;
}
