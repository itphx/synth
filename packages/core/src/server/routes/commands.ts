import { Hono } from 'hono';
import type { Context } from 'hono';
import type { CommandSummary } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';
import type { CommandService } from '../../engine/commands/service.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

export interface CommandRoutesDeps {
  commandService: CommandService;
  /** Резолв рабочего каталога проекта по id (project-команды/скиллы). */
  resolveProjectWorkspace?: (projectId: string) => Promise<string | undefined>;
  /**
   * Контекст агента сессии/запроса (binding + capabilities) для capability-aware.
   * Не задан — без фильтра по возможностям.
   */
  resolveContext?: (c: Context) => Promise<{
    capabilities?: readonly string[];
    agent?: { id?: string; groups?: string[] };
    sessionEnabled?: string[];
    sessionDisabled?: string[];
  } | undefined>;
}

export interface CommandRoutesMessages {
  notFound: string;
}

export interface CommandRoutesOptions {
  messages?: (c: Context) => CommandRoutesMessages;
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`; дефолт —
   * `checkServiceProjectProjection`, managed — i18n-обёртка). Команда проекта —
   * шаблон, который агент исполняет по `$name`, поэтому адрес запроса
   * проверяется проекцией **до** резолва workspace и чтения каталога:
   * `?project_id=` сверяется с `allowedProjects` (`403 PROJECT_FORBIDDEN` вне
   * проекции), а список без проекта (builtin + шаблоны инстанса) — fail-closed
   * для ключа с непустым `allowedProjects` (инвариант 21). Для интерактивных
   * кред и ключей без `allowedProjects` — no-op.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

/**
 * ADR-126 §7: `GET /api/v2/commands` — встроенные + шаблонные команды +
 * bundles. Скиллов здесь нет: вызов — только `$name`, список — `/skills`.
 * `?diagnostics=1` — shadowed/ошибки.
 */
export function createCommandRoutes(
  auth: AuthKit,
  deps: CommandRoutesDeps,
  opts?: CommandRoutesOptions,
): Hono {
  const app = new Hono();
  // ADR-052: граница service-key — проекция `allowedProjects` (no-op для
  // интерактивных кред и ключей без проекции).
  const projectProjection = opts?.serviceProjectProjection ?? checkServiceProjectProjection;

  const resolveWorkspace = async (c: Context): Promise<string | undefined> => {
    const projectId = c.req.query('project_id');
    if (!projectId || !deps.resolveProjectWorkspace) return undefined;
    try {
      return await deps.resolveProjectWorkspace(projectId);
    } catch {
      return undefined;
    }
  };

  app.get('/', auth.requireAuth, async (c) => {
    // ADR-052: проекция `allowedProjects` — первой строкой обработчика, до
    // резолва workspace и чтения каталога команд; без `project_id` адрес
    // инстансный → для ограниченного ключа fail-closed (инвариант 21).
    const denied = projectProjection(c, c.req.query('project_id') || undefined);
    if (denied) return denied;
    const projectWorkspace = await resolveWorkspace(c);
    const ctx = await deps.resolveContext?.(c);
    const withDiagnostics = c.req.query('diagnostics') === '1';
    const { commands, diagnostics } = await deps.commandService.list({
      projectWorkspace,
      capabilities: ctx?.capabilities,
      agent: ctx?.agent,
      sessionEnabled: ctx?.sessionEnabled,
      sessionDisabled: ctx?.sessionDisabled,
    });
    const summaries: CommandSummary[] = commands;
    return c.json({
      commands: summaries,
      ...(projectWorkspace ? { workspace: projectWorkspace } : {}),
      ...(withDiagnostics ? { diagnostics } : {}),
    });
  });

  return app;
}
