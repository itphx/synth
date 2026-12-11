import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { skillBundleSchema, SKILL_NAME_MAX, SKILL_NAME_REGEX } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';
import type { SkillBundleRepository } from '../../storage/ports/skill-bundle-repository.js';
import type { SkillsChangedHook } from '../../events/skills-events.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

export interface SkillBundleRoutesDeps {
  bundleStore: SkillBundleRepository;
  /** Проверка существования скиллов из bundle (обычно `SkillService`). */
  validateSkills?: (names: readonly string[]) => Promise<string[]>;
}

export interface SkillBundleRoutesMessages {
  notFound: string;
  validation: string;
  conflict: string;
  missingSkills: string;
}

const DEFAULT_MESSAGES: SkillBundleRoutesMessages = {
  notFound: 'Bundle не найден',
  validation: 'Некорректные данные bundle',
  conflict: 'Bundle с таким именем уже существует',
  missingSkills: 'Bundle ссылается на несуществующие скиллы',
};

export interface SkillBundleRoutesOptions {
  writeGuard?: MiddlewareHandler;
  messages?: (c: Context) => SkillBundleRoutesMessages;
  /**
   * Бандл создан (`create`), изменён (`update`) или удалён (`delete`).
   *
   * Бандлы — часть реестра скиллов с точки зрения клиента (панель «Команды»
   * показывает их рядом с командами, пикер скиллов видит состав групп),
   * поэтому событие — то же `skills.updated` (инстансный канал), а не свой тип.
   * Вызывается **только после успешной записи**: 400/404/409 событие не
   * порождают. Не задан — фабрика работает как раньше (тесты).
   */
  onSkillsChanged?: SkillsChangedHook;
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`; дефолт —
   * `checkServiceProjectProjection`, managed — i18n-обёртка). Бандл — instance-
   * запись реестра скиллов (включает группы/имена сразу во всех проектах),
   * поэтому адрес инстансный: для ключа с непустым `allowedProjects` все пути
   * закрыты — `403 PROJECT_FORBIDDEN` (инвариант 21, как у instance-операций
   * vault/MCP). Для интерактивных кред и ключей без `allowedProjects` — no-op.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

/**
 * ADR-126 §7/§7.3: CRUD `/api/v2/skill-bundles[/:name]` (instance-хранилище).
 */
export function createSkillBundleRoutes(
  auth: AuthKit,
  deps: SkillBundleRoutesDeps,
  opts?: SkillBundleRoutesOptions,
): Hono {
  const app = new Hono();
  const writeGuard: MiddlewareHandler = opts?.writeGuard ?? (async (_c, next) => { await next(); });
  const messages = (c: Context): SkillBundleRoutesMessages => opts?.messages?.(c) ?? DEFAULT_MESSAGES;
  // ADR-052: бандлы живут в instance-хранилище (адрес инстансный) — проекция без
  // `projectId`, т.е. fail-closed для ограниченного ключа.
  const projectProjection = opts?.serviceProjectProjection ?? checkServiceProjectProjection;

  /** Проекция адреса: у бандла он всегда инстансный. */
  const denyProjection = (c: Context): Response | undefined => projectProjection(c);

  const notFound = (c: Context) => c.json(
    { error: { code: 'NOT_FOUND', message: messages(c).notFound } },
    404,
  );

  const isValidName = (name: string): boolean =>
    name.length > 0 && name.length <= SKILL_NAME_MAX && SKILL_NAME_REGEX.test(name);

  app.get('/', auth.requireAuth, async (c) => {
    const denied = denyProjection(c);
    if (denied) return denied;
    const bundles = await deps.bundleStore.list();
    return c.json({ bundles });
  });

  app.post('/', auth.requireAuth, writeGuard, async (c) => {
    const denied = denyProjection(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => ({}));
    const parsed = skillBundleSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `${messages(c).validation}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        },
      }, 400);
    }
    if (await deps.bundleStore.exists(parsed.data.name)) {
      return c.json({ error: { code: 'CONFLICT', message: messages(c).conflict } }, 409);
    }
    if (deps.validateSkills) {
      const missing = await deps.validateSkills(parsed.data.skills);
      if (missing.length > 0) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: `${messages(c).missingSkills}: ${missing.join(', ')}` },
        }, 400);
      }
    }
    await deps.bundleStore.set(parsed.data);
    opts?.onSkillsChanged?.({ name: parsed.data.name, action: 'create' });
    return c.json(parsed.data, 201);
  });

  app.get('/:name', auth.requireAuth, async (c) => {
    const denied = denyProjection(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidName(name)) return notFound(c);
    const bundle = await deps.bundleStore.get(name);
    if (!bundle) return notFound(c);
    return c.json(bundle);
  });

  app.patch('/:name', auth.requireAuth, writeGuard, async (c) => {
    const denied = denyProjection(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidName(name)) return notFound(c);
    if (!(await deps.bundleStore.exists(name))) return notFound(c);
    const body = await c.req.json().catch(() => ({}));
    const parsed = skillBundleSchema.safeParse({ ...body, name });
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `${messages(c).validation}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        },
      }, 400);
    }
    if (deps.validateSkills) {
      const missing = await deps.validateSkills(parsed.data.skills);
      if (missing.length > 0) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: `${messages(c).missingSkills}: ${missing.join(', ')}` },
        }, 400);
      }
    }
    await deps.bundleStore.set(parsed.data);
    opts?.onSkillsChanged?.({ name: parsed.data.name, action: 'update' });
    return c.json(parsed.data);
  });

  app.delete('/:name', auth.requireAuth, writeGuard, async (c) => {
    const denied = denyProjection(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidName(name)) return notFound(c);
    const removed = await deps.bundleStore.remove(name);
    if (!removed) return notFound(c);
    opts?.onSkillsChanged?.({ name, action: 'delete' });
    return c.json({ status: 'deleted' });
  });

  return app;
}
