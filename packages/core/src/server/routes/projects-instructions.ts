/**
 * Переопределение лимитов проектных инструкций
 * (`/api/v2/projects/:id/instructions`).
 *
 * Единая core-фабрика (standalone и managed — одна реализация; backend
 * добавляет только RBAC/i18n через `opts`).
 *
 * Контракт (согласован с UI):
 * - `GET    /api/v2/projects/:id/instructions` — эффективные лимиты проекта,
 *   сохранённый проектный патч, база инстанса и источник;
 * - `PUT    /api/v2/projects/:id/instructions` `{limits: {maxChars?, lazyMaxChars?}}`
 *   — частичный патч проектного слоя (`null` — сброс поля к дефолту инстанса);
 * - `DELETE /api/v2/projects/:id/instructions` — снять проектный слой целиком.
 *
 * Ответ (все три метода):
 * ```
 * { limits: {maxChars, lazyMaxChars},          // эффективные (project > runtime > config > default)
 *   saved: {maxChars?, lazyMaxChars?} | null,  // сохранённый проектный патч
 *   defaults: {maxChars, lazyMaxChars},        // база инстанса без проекта
 *   source: 'project'|'runtime'|'config'|'default',
 *   restartRequired: false }
 * ```
 *
 * `totalMaxChars` в контракте **нет**: это порог предупреждения о суммарном
 * объёме инструкций — настройка инстанса (`/settings/instructions`), проект её
 * не перекрывает.
 *
 * Приоритет эффективного значения — **проект > runtime инстанса > config.yaml >
 * дефолт схемы**; резолвер один (`resolveEffectiveInstructionsLimits`), поэтому
 * движок и этот роут не могут разъехаться. Применяется **сразу**: оркестратор
 * читает резолвер при каждой сборке блока инструкций (рестарт не нужен).
 *
 * Права (инвариант 21): чтение — право чтения проекта (`canRead`), запись —
 * право изменения содержимого (`canEditProjectContent`). Аудит —
 * `scope:'instructions'`, `action:'update'|'reset'`, `source:'project'`.
 *
 * Гибрид (ADR-042): для `remote:`-проекта запрос **форвардится** на удалённый
 * backend (права и валидация — там); без клиента — `502 REMOTE_UNAVAILABLE`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  generateId,
  nowISO,
  projectInstructionsUpdateSchema,
  ProjectArchivedError,
} from '@itphx/synth-shared';
import type {
  InstructionsLimits,
  ProjectInstructionsSettings,
  SecurityAuditEntry,
} from '@itphx/synth-shared';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  resolveEffectiveInstructionsLimits,
  type EffectiveInstructionsLimitsSource,
  type LiveInstructionsLimits,
} from '../../storage/runtime-settings.js';
import { publishProjectUpdated } from '../../engine/project/events.js';
import type { EventBus } from '../../events/bus.js';
import {
  createProjectWorkAccess,
  type ProjectWorkRouteMessages,
  type ProjectWorkRoutesAuth,
  type ProjectWorkRoutesOptions,
} from './project-work.js';
// ADR-052: проектная проекция service-key — тот же шов, что у журнала/инвариантов.
import { checkServiceProjectProjection, projectProjectionMiddleware } from '../service-scope.js';

/** Поля лимитов, которые проект может перекрывать (`totalMaxChars` — нет). */
export interface ProjectInstructionsLimitsView {
  maxChars: number;
  lazyMaxChars: number;
}

/** Ответ GET/PUT/DELETE — контракт с UI. */
export interface ProjectInstructionsView {
  /** Эффективные лимиты (project > runtime > config > default). */
  limits: ProjectInstructionsLimitsView;
  /** Сохранённый проектный патч (`null` — проектного слоя нет). */
  saved: ProjectInstructionsSettings | null;
  /** База инстанса без проектного слоя (к чему вернёт `DELETE`). */
  defaults: ProjectInstructionsLimitsView;
  /** Источник эффективного значения. */
  source: EffectiveInstructionsLimitsSource;
  /** Применяется сразу — рестарт не требуется. */
  restartRequired: false;
}

/** Зависимости фабрики. */
export interface ProjectInstructionsRoutesDeps {
  /**
   * Живое состояние лимитов инстанса (runtime + config) — **тот же** экземпляр,
   * что читает оркестратор. Не задан — берётся `config` (без runtime-слоя).
   */
  live?: LiveInstructionsLimits;
  /** Значение `instructions` из config.yaml (без runtime) — если `live` не задан. */
  config?: Partial<InstructionsLimits>;
  /** Аудит изменений (best-effort). */
  securityAudit?: SecurityAuditRepository;
}

/** Опции фабрики: RBAC, i18n, гибрид, шина. */
export interface ProjectInstructionsRoutesOptions extends ProjectWorkRoutesOptions {
  /** Шина событий (`project.updated` в канал проекта, ADR-162). */
  eventBus?: EventBus;
  /** Локализуемое сообщение о невалидных лимитах. */
  messages?: Partial<ProjectWorkRouteMessages> & {
    invalidLimits?: (c: Context, detail: string) => string;
  };
}

/** Только проектно-перекрываемые поля (без `totalMaxChars`). */
function pickLimits(value: InstructionsLimits): ProjectInstructionsLimitsView {
  return { maxChars: value.maxChars, lazyMaxChars: value.lazyMaxChars };
}

/**
 * Фабрика роутов `/api/v2/projects/:id/instructions`.
 * Монтируется в core и backend на `/api/v2/projects`.
 */
export function createProjectInstructionsRoutes(
  auth: ProjectWorkRoutesAuth,
  store: ProjectRepository,
  deps: ProjectInstructionsRoutesDeps = {},
  opts: ProjectInstructionsRoutesOptions = {},
): Hono {
  const app = new Hono();
  const access = createProjectWorkAccess(store, opts);
  const invalidLimits =
    opts.messages?.invalidLimits ?? ((_c: Context, detail: string) => `instructions: ${detail}`);

  // PROP-154 (Ф1): шов хранения бросает `ProjectArchivedError` на мутации
  // архивного проекта — маппим в 409 здесь (guard на `/:id` отдаёт 409 до
  // хендлера; это — второй путь). Обработчик узкий: всё прочее пробрасывается.
  app.onError((err, c) => {
    if (err instanceof ProjectArchivedError) {
      return c.json(
        { error: { code: 'PROJECT_ARCHIVED', message: 'Проект в архиве — изменения запрещены' } },
        409,
      );
    }
    throw err;
  });

  // ADR-052: проекция `allowedProjects` — prefix-guard до загрузки проекта, до
  // RBAC и до порта (лимиты инструкций — часть модели проекта).
  const projectionGuard = projectProjectionMiddleware(checkServiceProjectProjection);
  app.use('/:id/instructions', projectionGuard);

  /** Эффективные лимиты с проектным слоем (единый резолвер). */
  const resolveFor = (project?: ProjectInstructionsSettings) =>
    deps.live
      ? deps.live.resolveWithProject(project)
      : resolveEffectiveInstructionsLimits({ project, config: deps.config });

  /** Снимок: эффективные значения, проектный патч, база инстанса, источник. */
  const buildView = (project: ProjectInstructionsSettings | undefined): ProjectInstructionsView => {
    const effective = resolveFor(project);
    return {
      limits: pickLimits(effective.value),
      saved: project && Object.keys(project).length > 0 ? project : null,
      defaults: pickLimits(resolveFor(undefined).value),
      source: effective.source,
      restartRequired: false,
    };
  };

  /** Best-effort аудит изменения: ошибка записи не ломает операцию. */
  const audit = async (
    actor: string,
    action: 'update' | 'reset',
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    const sink = deps.securityAudit;
    if (!sink) return;
    try {
      const entry: SecurityAuditEntry = {
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor,
        scope: 'instructions',
        action,
        source: 'project',
        before,
        after,
        version: 1,
      };
      await sink.append(entry);
    } catch (err) {
      console.warn(
        `[projects] аудит лимитов инструкций не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // GET /api/v2/projects/:id/instructions — эффективные лимиты проекта.
  app.get('/:id/instructions', auth.requireAuth, async (c) => {
    const projectId = c.req.param('id');
    const forwarded = await access.forwardRemote(c, projectId, 'GET', '/instructions');
    if (forwarded) return forwarded;
    const guard = await access.authorize(c, projectId, 'read');
    if (guard instanceof Response) return guard;
    return c.json(buildView(guard.project.instructions));
  });

  // PUT /api/v2/projects/:id/instructions — частичный патч проектного слоя.
  app.put('/:id/instructions', auth.requireAuth, async (c) => {
    const projectId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const forwarded = await access.forwardRemote(c, projectId, 'PUT', '/instructions', body);
    if (forwarded) return forwarded;

    const raw = (body as { limits?: unknown }).limits;
    const parsed = projectInstructionsUpdateSchema.safeParse(raw);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: invalidLimits(c, detail || 'ожидается объект с полями maxChars/lazyMaxChars'),
          },
        },
        400,
      );
    }

    const guard = await access.authorize(c, projectId, 'write');
    if (guard instanceof Response) return guard;
    const before = guard.project.instructions ?? null;

    // Патч: отсутствующее поле не меняет значение, `null` — снимает поле
    // (проектный слой для него перестаёт действовать).
    const next: ProjectInstructionsSettings = { ...(before ?? {}) };
    for (const [key, value] of Object.entries(parsed.data) as [
      'maxChars' | 'lazyMaxChars',
      number | null | undefined,
    ][]) {
      if (value === undefined) continue;
      if (value === null) delete next[key];
      else next[key] = value;
    }
    const saved: ProjectInstructionsSettings | undefined =
      Object.keys(next).length > 0 ? next : undefined;

    const updated = await store.mutate(projectId, (project) => {
      if (saved) project.instructions = saved;
      else delete project.instructions;
      project.updatedAt = new Date().toISOString();
    });
    if (!updated) return access.jsonNotFound(c);

    await audit(guard.userId, 'update', before, saved ?? null);
    await publishProjectUpdated({ eventBus: opts.eventBus }, projectId, 'updated');
    return c.json(buildView(saved));
  });

  // DELETE /api/v2/projects/:id/instructions — снять проектный слой целиком.
  app.delete('/:id/instructions', auth.requireAuth, async (c) => {
    const projectId = c.req.param('id');
    const forwarded = await access.forwardRemote(c, projectId, 'DELETE', '/instructions');
    if (forwarded) return forwarded;
    const guard = await access.authorize(c, projectId, 'write');
    if (guard instanceof Response) return guard;
    const before = guard.project.instructions ?? null;

    const updated = await store.mutate(projectId, (project) => {
      delete project.instructions;
      project.updatedAt = new Date().toISOString();
    });
    if (!updated) return access.jsonNotFound(c);

    await audit(guard.userId, 'reset', before, null);
    await publishProjectUpdated({ eventBus: opts.eventBus }, projectId, 'updated');
    return c.json(buildView(undefined));
  });

  return app;
}
