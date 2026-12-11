import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { skillCreateSchema, skillFileWriteSchema, skillUpdateSchema, SKILL_NAME_MAX, SKILL_NAME_REGEX, ToolCapability } from '@itphx/synth-shared';
import type { SkillDetail } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';
import type { SkillService } from '../../engine/skills/service.js';
import type { SkillsChangedHook } from '../../events/skills-events.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

export interface SkillRoutesDeps {
  skillService: SkillService;
  /**
   * ADR-126 §7: резолв абсолютного рабочего каталога проекта по id — для
   * project-скиллов в listing/detail. Не задан — project-скоуп не участвует.
   */
  resolveProjectWorkspace?: (projectId: string) => Promise<string | undefined>;
}

export interface SkillRoutesMessages {
  notFound: string;
  validation: string;
  conflict: string;
  notInstance: string;
}

const DEFAULT_MESSAGES: SkillRoutesMessages = {
  notFound: 'Скилл не найден',
  validation: 'Некорректные данные скилла',
  conflict: 'Скилл уже существует',
  notInstance: 'Скилл не является instance-скиллом и не может быть изменён через API',
};

export interface SkillRoutesOptions {
  /** Guard мутаций (backend — `requireAdmin`); не задан — только requireAuth. */
  writeGuard?: MiddlewareHandler;
  /** Локализованные сообщения (backend — `t()`). */
  messages?: (c: Context) => SkillRoutesMessages;
  /**
   * Реестр скиллов изменился: создан (`create`), обновлён (`update`), удалён
   * (`delete`), изменён supporting-файл (`files`), реестр пересканирован
   * (`reload`).
   *
   * Вызывается **только после успешной записи**: ответы 400/403/404/409
   * событие не порождают.
   *
   * Точка сборки прокидывает сюда `skillsChangedPublisher(eventBus)`
   * (`events/skills-events.ts`). Не задан — фабрика работает как раньше (тесты,
   * сторонние потребители).
   */
  onSkillsChanged?: SkillsChangedHook;
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`; дефолт —
   * `checkServiceProjectProjection`, managed — i18n-обёртка). Скилл — инструкция,
   * которую агент загружает в контекст, поэтому адрес запроса проверяется
   * проекцией **до** чтения проекта/скиллов: `?project_id=` сверяется с
   * `allowedProjects` (`403 PROJECT_FORBIDDEN` вне проекции), а instance-адрес
   * (реестр инстанса: создание/правка/удаление/`reload`, список без проекта) —
   * fail-closed для ключа с непустым `allowedProjects` (инвариант 21). Для
   * интерактивных кред и ключей без `allowedProjects` — no-op.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

/**
 * ADR-126 §7: core API скиллов.
 *
 * `GET /` — реестр (с опциональной диагностикой), `POST /` — создание
 * instance-скилла, `GET/PATCH/DELETE /:name`, `GET/PUT/DELETE /:name/files/*`,
 * `POST /reload` — принудительный ре-скан.
 */
export function createSkillRoutes(
  auth: AuthKit,
  deps: SkillRoutesDeps,
  opts?: SkillRoutesOptions,
): Hono {
  const app = new Hono();
  const writeGuard: MiddlewareHandler = opts?.writeGuard ?? (async (_c, next) => { await next(); });
  const messages = (c: Context): SkillRoutesMessages => opts?.messages?.(c) ?? DEFAULT_MESSAGES;

  // ADR-052: граница service-key — проекция `allowedProjects` до чтения
  // проекта и скиллов (скилл — текст, который агент подставит в контекст).
  const projectProjection = opts?.serviceProjectProjection ?? checkServiceProjectProjection;

  /**
   * Проекция по адресу запроса: `project_id` из query — проектный адрес,
   * отсутствие — инстансный (реестр инстанса → fail-closed для ограниченного ключа).
   */
  const projectionDenied = (c: Context): Response | undefined =>
    projectProjection(c, c.req.query('project_id') || undefined);

  const resolveWorkspace = async (c: Context): Promise<string | undefined> => {
    const projectId = c.req.query('project_id');
    if (!projectId || !deps.resolveProjectWorkspace) return undefined;
    try {
      return await deps.resolveProjectWorkspace(projectId);
    } catch {
      return undefined;
    }
  };

  const notFound = (c: Context) => c.json(
    { error: { code: 'NOT_FOUND', message: messages(c).notFound } },
    404,
  );

  /** Относительный путь supporting-файла из URL (Hono wildcard `*`). */
  const readFileRelPath = (c: Context, name: string): string => {
    const marker = `/${name}/files/`;
    const idx = c.req.path.indexOf(marker);
    if (idx < 0) return '';
    return decodeURIComponent(c.req.path.slice(idx + marker.length));
  };

  /**
   * ADR-126 §13: невалидное имя скилла (не проходит `SKILL_NAME_REGEX`) не
   * является ресурсом → 404 (как у PATCH), без обращения к store и без 500.
   * Единая проверка на уровне роута; `assertSkillName` в store остаётся
   * внутренней защитой от небезопасных имён (`..`/`/`).
   */
  const isValidSkillName = (name: string): boolean =>
    name.length > 0 && name.length <= SKILL_NAME_MAX && SKILL_NAME_REGEX.test(name);

  // Force reload (до параметрических маршрутов).
  app.post('/reload', auth.requireAuth, writeGuard, async (c) => {
    // ADR-052: `reload` пересканирует весь реестр (все проекты и инстанс) —
    // адреса одного проекта нет, для ограниченного ключа fail-closed.
    const denied = projectionDenied(c);
    if (denied) return denied;
    deps.skillService.reload();
    // Реестр пересканирован — состав мог измениться целиком (правка файлов на
    // диске): панели скиллов и долларовый пикер перечитывают его без
    // перезагрузки страницы.
    opts?.onSkillsChanged?.({ action: 'reload' });
    return c.json({ status: 'reloaded' });
  });

  // Реестр скиллов. `?diagnostics=1` — диагностика discovery/валидации.
  app.get('/', auth.requireAuth, async (c) => {
    // ADR-052: проекция `allowedProjects` — до резолва workspace и чтения
    // скиллов; без `project_id` адрес инстансный (fail-closed для ограниченного ключа).
    const denied = projectionDenied(c);
    if (denied) return denied;
    const projectWorkspace = await resolveWorkspace(c);
    const withDiagnostics = c.req.query('diagnostics') === '1';
    // Реестр/админ-просмотр: «доступен» = инстанс в принципе поддерживает
    // capability скилла. Без `capabilities` любой скилл с `requiresCapabilities`
    // помечался бы недоступным (missingCapabilities возвращал бы все требования).
    const { skills, diagnostics } = await deps.skillService.listSummaries({
      projectWorkspace,
      capabilities: Object.values(ToolCapability),
    });
    return c.json({
      skills,
      ...(projectWorkspace ? { workspace: projectWorkspace } : {}),
      ...(withDiagnostics ? { diagnostics } : {}),
    });
  });

  // Создание instance-скилла.
  app.post('/', auth.requireAuth, writeGuard, async (c) => {
    // ADR-052: создание instance-скилла — инстансный адрес (скилл доступен всем
    // проектам) → fail-closed для ограниченного ключа, до чтения тела.
    const denied = projectionDenied(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => ({}));
    const parsed = skillCreateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `${messages(c).validation}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
        },
      }, 400);
    }
    if (await deps.skillService.instanceExists(parsed.data.name)) {
      return c.json({ error: { code: 'CONFLICT', message: messages(c).conflict } }, 409);
    }
    const detail = await deps.skillService.createInstance({
      name: parsed.data.name,
      description: parsed.data.description,
      body: parsed.data.body,
      files: parsed.data.files,
    });
    // Скилл появился → событие в инстансный канал: без него новый скилл не
    // появился бы в пикере до перезагрузки страницы (там список грузился один
    // раз). Содержимое в событие не идёт — только имя и вид мутации.
    opts?.onSkillsChanged?.({ name: parsed.data.name, action: 'create' });
    return c.json(detail, 201);
  });

  // Supporting-файлы: список + чтение/запись/удаление.
  app.get('/:name/files', auth.requireAuth, async (c) => {
    // ADR-052: проекция по адресу запроса — до чтения скиллов.
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    const detail = await deps.skillService.detail(name, { projectWorkspace: await resolveWorkspace(c) });
    if (!detail) return notFound(c);
    return c.json({ name, files: detail.files });
  });

  app.get('/:name/files/*', auth.requireAuth, async (c) => {
    // ADR-052: проекция по адресу запроса — до чтения поддерживающих файлов.
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    const relPath = readFileRelPath(c, name);
    const content = await deps.skillService.readSupportingFile(name, relPath, {
      projectWorkspace: await resolveWorkspace(c),
    });
    if (content === undefined) return notFound(c);
    return c.json({ name, path: relPath, content });
  });

  app.put('/:name/files/*', auth.requireAuth, writeGuard, async (c) => {
    // ADR-052: запись файла instance-скилла — инстансный адрес (fail-closed).
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    const relPath = readFileRelPath(c, name);
    if (!(await deps.skillService.isInstanceSkill(name))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages(c).notInstance } }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = skillFileWriteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages(c).validation } }, 400);
    }
    await deps.skillService.writeInstanceFile(name, relPath, parsed.data.content);
    opts?.onSkillsChanged?.({ name, action: 'files' });
    return c.json({ name, path: relPath });
  });

  app.delete('/:name/files/*', auth.requireAuth, writeGuard, async (c) => {
    // ADR-052: удаление файла instance-скилла — инстансный адрес (fail-closed).
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    const relPath = readFileRelPath(c, name);
    if (!(await deps.skillService.isInstanceSkill(name))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages(c).notInstance } }, 404);
    }
    const deleted = await deps.skillService.deleteInstanceFile(name, relPath);
    if (!deleted) return notFound(c);
    opts?.onSkillsChanged?.({ name, action: 'files' });
    return c.json({ status: 'deleted', name, path: relPath });
  });

  // Деталь скилла (тело + supporting-файлы).
  app.get('/:name', auth.requireAuth, async (c) => {
    // ADR-052: проекция по адресу запроса — до чтения детали скилла.
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    const detail: SkillDetail | undefined = await deps.skillService.detail(name, {
      projectWorkspace: await resolveWorkspace(c),
      // Та же семантика, что у реестра: деталь не должна быть «серой» из-за
      // отсутствия capability-контекста агента (реестр/админ-просмотр).
      capabilities: Object.values(ToolCapability),
    });
    if (!detail) return notFound(c);
    return c.json(detail);
  });

  // Обновление instance-скилла (description/body/metadata).
  app.patch('/:name', auth.requireAuth, writeGuard, async (c) => {
    // ADR-052: правка instance-скилла — инстансный адрес (fail-closed).
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    if (!(await deps.skillService.isInstanceSkill(name))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages(c).notInstance } }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = skillUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `${messages(c).validation}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        },
      }, 400);
    }
    const detail = await deps.skillService.updateInstance(name, parsed.data);
    if (!detail) return notFound(c);
    opts?.onSkillsChanged?.({ name: detail.name, action: 'update' });
    return c.json(detail);
  });

  // Удаление instance-скилла.
  app.delete('/:name', auth.requireAuth, writeGuard, async (c) => {
    // ADR-052: удаление instance-скилла — инстансный адрес (fail-closed).
    const denied = projectionDenied(c);
    if (denied) return denied;
    const name = c.req.param('name');
    if (!isValidSkillName(name)) return notFound(c);
    const removed = await deps.skillService.removeInstance(name);
    if (!removed) return notFound(c);
    opts?.onSkillsChanged?.({ name, action: 'delete' });
    return c.json({ status: 'deleted' });
  });

  return app;
}
