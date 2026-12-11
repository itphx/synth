/**
 * ADR-156: роуты модель-групп (балансиров) — `/api/v2/model-groups`.
 *
 * ## Контракт
 *
 * - `GET /` — постранично (`limit`/`offset`, `next_offset`), только доступные
 *   принципалу группы (ACL группы — та же семантика, что у модели:
 *   `canUseModel`); `?project_id=` — пересечение с проектным allowlist моделей
 *   (группа без единого разрешённого проектом варианта в селекте проекта не
 *   показывается);
 * - `GET /:id` — одна группа (`404 group_not_found`);
 * - `POST /` — upsert по `id` (создание или полная замена);
 * - `PATCH /:id` — частичное обновление (id из пути неизменяем);
 * - `DELETE /:id` — удаление (`204`).
 *
 * ## Валидация (на границе, до записи)
 *
 * Форма (`parseModelGroupInput` из shared): id-slug, 1..16 вариантов,
 * уникальные пары, `strategy` из списка, `access` через `parseModelAccessInput`.
 * Каталог (здесь, потому что фабрика знает реестры): **каждый вариант
 * существует** (провайдер есть и у него есть такая модель) — иначе в селекте
 * появилась бы группа, которая гарантированно не работает.
 *
 * ## Публикация (инвариант 27)
 *
 * Любая мутация публикует `models.updated` (`action: 'group'`): группа — часть
 * каталога выбора модели, и без события селект чата показывал бы старый состав
 * до перезагрузки страницы. Канал — инстансный (тот же шов
 * `modelsChangedPublisher`, новых каналов не заводим).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { createMiddleware as createMiddlewareType } from 'hono/factory';
import type { ModelConfig, ModelGroup, ProjectLlmSettings, ProviderConfig } from '@itphx/synth-shared';
import { nowISO, parseModelGroupInput } from '@itphx/synth-shared';
import type { DocumentRepository } from '../../storage/ports/document-repository.js';
import { canUseModel, type ModelAccessPrincipal } from '../../models/model-access.js';
import type { ModelGroupService } from '../../models/model-groups.js';
import { resetModelGroupRoundRobin } from '../../models/model-groups.js';
import type { ModelsChangedHook } from '../../events/models-events.js';
import { paginate, parseBoundedInt } from '../pagination.js';
// ADR-052: проектная проекция service-key — тот же шов, что у `models`/`providers`.
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ServiceProjectProjectionGuard } from '../service-scope.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddlewareType>;

/** Минимум AuthKit, нужный фабрике. */
export interface ModelGroupRoutesAuth {
  requireAuth: Middleware;
}

/** Переопределяемые сообщения (backend — i18n). */
export interface ModelGroupRouteMessages {
  notFound: (c: Context) => string;
  idRequired: (c: Context) => string;
  variantUnknown: (c: Context, provider: string, model: string) => string;
}

const DEFAULT_MESSAGES: ModelGroupRouteMessages = {
  notFound: () => 'Группа моделей не найдена',
  idRequired: () => 'ID группы обязателен',
  variantUnknown: (_c, provider, model) => `Модели ${provider}/${model} нет в каталоге`,
};

/** Опции фабрики. */
export interface ModelGroupRoutesOptions {
  /** Guard записи (backend — ADMIN, core — requireAuth). */
  writeGuard?: Middleware;
  /** Реестр провайдеров каталога (проверка «пара существует»). */
  providerStore?: Pick<DocumentRepository<ProviderConfig>, 'list'>;
  /** Реестр моделей каталога (проверка «пара существует»). */
  modelStore?: Pick<DocumentRepository<ModelConfig>, 'list'>;
  /**
   * Принципал запроса для ACL группы — берётся на границе (инвариант 16).
   * Не задан — фильтра нет (герметичные тесты, сторонние потребители).
   * Может быть асинхронной (резолв ролей владельца).
   */
  getPrincipal?: (
    c: Context,
  ) => ModelAccessPrincipal | null | undefined | Promise<ModelAccessPrincipal | null | undefined>;
  /**
   * Проектные ограничения моделей (`project.llm`): заданы — `GET /?project_id=`
   * отдаёт только группы, у которых есть хотя бы один разрешённый проектом
   * вариант. Может быть асинхронной (чтение проекта из порта).
   */
  getProjectLlm?: (
    projectId: string,
  ) => ProjectLlmSettings | null | undefined | Promise<ProjectLlmSettings | null | undefined>;
  /** Публикация `models.updated` после успешной записи (инвариант 27). */
  onModelsChanged?: ModelsChangedHook;
  /** Сервис резолва — используется для `GET /:id`-диагностики (необязательно). */
  service?: ModelGroupService;
  messages?: Partial<ModelGroupRouteMessages>;
  /**
   * ADR-052 (**проектная проекция service-key**, `allowedProjects`; дефолт —
   * `checkServiceProjectProjection`, managed — i18n-обёртка).
   *
   * - `GET /?project_id=<id>` — **проектный** адрес (пересечение с allowlist
   *   проекта выдаёт проектную политику моделей): проекция до чтения проекта и
   *   до порта групп, отказ `403 PROJECT_FORBIDDEN`;
   * - `GET /` без проекта и `GET /:id` — каталог инстанса (тот же, что видит
   *   любой участник в селекте модели): оставлены доступными — проектных данных
   *   в них нет;
   * - мутации (`POST /`, `PATCH /:id`, `DELETE /:id`) — **instance-политика**
   *   (группа — часть каталога выбора модели и действует во всех проектах):
   *   для ключа с непустым `allowedProjects` — fail-closed.
   *
   * Для интерактивных кред и ключей без `allowedProjects` — no-op.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

/** Размер страницы по умолчанию и потолок (`GET /model-groups`). */
const DEFAULT_GROUPS_LIMIT = 100;
const MAX_GROUPS_LIMIT = 200;

/**
 * Собрать множество пар «провайдер:модель» из каталога — проверка «вариант
 * существует» без N обращений к портам.
 */
async function loadCatalogPairs(
  opts: ModelGroupRoutesOptions,
): Promise<Set<string> | null> {
  if (!opts.providerStore || !opts.modelStore) return null;
  const [providers, models] = await Promise.all([
    opts.providerStore.list(),
    opts.modelStore.list(),
  ]);
  const names = new Set(providers.map((provider) => provider.name));
  const pairs = new Set<string>();
  for (const model of models) {
    if (!names.has(model.provider)) continue;
    pairs.add(`${model.provider}:${model.name}`);
  }
  return pairs;
}

/** Есть ли у группы хоть один вариант, разрешённый проектом. */
function hasProjectAllowedVariant(group: ModelGroup, llm: ProjectLlmSettings): boolean {
  const allowedModels = llm.allowedModels;
  if (!allowedModels || allowedModels.length === 0) return true;
  const keys = new Set(allowedModels.map((pair) => `${pair.provider}:${pair.model}`));
  return group.variants.some((variant) => keys.has(`${variant.provider}:${variant.model}`));
}

/**
 * Фабрика роутов `/api/v2/model-groups`.
 *
 * `groupStore` — порт хранения (`StorageContext.modelGroups`, инвариант 2):
 * файловая реализация (`JsonStore({subdir:'model-groups'})`), memory или
 * PostgreSQL (`documents(kind='model-group')`).
 */
export function createModelGroupRoutes(
  auth: ModelGroupRoutesAuth,
  groupStore: DocumentRepository<ModelGroup>,
  opts: ModelGroupRoutesOptions = {},
): Hono {
  const app = new Hono();
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
  const messages: ModelGroupRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  const onModelsChanged = opts.onModelsChanged;
  const getPrincipal = opts.getPrincipal;
  const getProjectLlm = opts.getProjectLlm;
  const service = opts.service;
  // ADR-052: граница service-key — проекция `allowedProjects` до RBAC и до порта.
  const projectProjection = opts.serviceProjectProjection ?? checkServiceProjectProjection;

  const publish = (): void => {
    // Группа — часть каталога выбора модели: клиент перечитывает каталог
    // (`GET /model-groups`) по тому же событию, что и модели/провайдеры.
    onModelsChanged?.({ action: 'group' });
  };

  /** Ответ `404` единым кодом. */
  const notFound = (c: Context): Response => c.json({
    error: { code: 'group_not_found', message: messages.notFound(c) },
  }, 404);

  /** Валидация пар по каталогу: `null` — всё существует (или каталога нет). */
  const unknownPair = async (
    group: ModelGroup,
  ): Promise<{ provider: string; model: string } | null> => {
    const pairs = await loadCatalogPairs(opts);
    if (!pairs) return null;
    for (const variant of group.variants) {
      if (!pairs.has(`${variant.provider}:${variant.model}`)) {
        return { provider: variant.provider, model: variant.model };
      }
    }
    return null;
  };

  // `GET /` — постранично, с ACL и проектной проекцией.
  app.get('/', async (c) => {
    // ADR-052: `?project_id=` — проектный адрес (политика моделей проекта):
    // проекция до чтения проекта и до порта групп. Без `project_id` каталог
    // публичный — доступ остаётся (решение, а не забытая дыра), проекция не
    // вызывается (иначе ограниченный ключ потерял бы селект модели).
    const projectIdAddress = (c.req.query('project_id') ?? '').trim() || undefined;
    if (projectIdAddress) {
      const projectProjectionDenied = projectProjection(c, projectIdAddress);
      if (projectProjectionDenied) return projectProjectionDenied;
    }
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_GROUPS_LIMIT, MAX_GROUPS_LIMIT);
    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    if (limit === null || offset === null) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'limit/offset должны быть целыми неотрицательными' },
      }, 400);
    }

    let groups = await groupStore.list();
    if (getPrincipal) {
      const principal = await getPrincipal(c);
      if (principal) groups = groups.filter((group) => canUseModel(group, principal));
    }
    const projectId = c.req.query('project_id');
    if (projectId && getProjectLlm) {
      const llm = await getProjectLlm(projectId);
      if (llm) groups = groups.filter((group) => hasProjectAllowedVariant(group, llm));
    }
    groups.sort((a, b) => a.id.localeCompare(b.id));

    const { page, total, next_offset } = paginate(groups, offset, limit);
    return c.json({ groups: page, total, offset, limit, next_offset });
  });

  app.get('/:id', async (c) => {
    const id = c.req.param('id')?.trim();
    if (!id) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idRequired(c) } }, 400);
    }
    const group = await groupStore.load(id);
    if (!group) return notFound(c);
    if (getPrincipal) {
      const principal = await getPrincipal(c);
      if (principal && !canUseModel(group, principal)) return notFound(c);
    }
    return c.json({ group });
  });

  // Статический диагностический роут объявляем до `/:id`, чтобы он не съедался
  // параметром. Показывает, какие варианты сейчас живы (для админки).
  app.get('/:id/resolution', async (c) => {
    const id = c.req.param('id')?.trim();
    if (!id) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idRequired(c) } }, 400);
    }
    if (!service) return notFound(c);
    const resolution = await service.resolve(id, {
      ...(getPrincipal ? { principal: (await getPrincipal(c)) ?? null } : {}),
    });
    return c.json({ resolution });
  });

  // Чтение — свободно (в пределах `requireAuth` приложения), мутации — под
  // write-guard'ом каталога (инвариант 16: доступ на границе, не в обработчике).
  app.use(createMiddleware(async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') {
      await next();
      return;
    }
    // `writeGuard` может вернуть `TypedResponse` (Hono): приводим к базовому
    // `Response`, иначе middleware-сигнатура не сходится с `app.use`.
    const denied = await writeGuard(c, next);
    return denied as Response | void;
  }));

  // `POST /` — upsert (создание или полная замена записи).
  app.post('/', async (c) => {
    // ADR-052: мутация каталога групп — instance-политика (группа действует во
    // всех проектах): для ограниченного ключа fail-closed до разбора тела.
    const deniedWrite = projectProjection(c);
    if (deniedWrite) return deniedWrite;
    const body: unknown = await c.req.json().catch(() => null);
    const existingId = (body && typeof body === 'object')
      ? (body as Record<string, unknown>).id
      : undefined;
    const existing = typeof existingId === 'string' && existingId.trim()
      ? await groupStore.load(existingId.trim())
      : null;
    const parsed = parseModelGroupInput(body, existing ?? undefined);
    if (!parsed.ok) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.message,
          ...(parsed.field ? { details: { field: parsed.field } } : {}),
        },
      }, 400);
    }
    const unknown = await unknownPair(parsed.group);
    if (unknown) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: messages.variantUnknown(c, unknown.provider, unknown.model),
          details: { field: 'variants', provider: unknown.provider, model: unknown.model },
        },
      }, 400);
    }

    const timestamp = nowISO();
    const record: ModelGroup = {
      ...parsed.group,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    await groupStore.save(record.id, record);
    // Курсор round-robin привязан к составу: после правки начинаем сначала.
    resetModelGroupRoundRobin(record.id);
    publish();
    return c.json({ group: record }, existing ? 200 : 201);
  });

  // `PATCH /:id` — частичное обновление (id из пути неизменяем).
  app.patch('/:id', async (c) => {
    // ADR-052: мутация каталога групп — instance-политика: fail-closed.
    const deniedPatch = projectProjection(c);
    if (deniedPatch) return deniedPatch;
    const id = c.req.param('id')?.trim();
    if (!id) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idRequired(c) } }, 400);
    }
    const existing = await groupStore.load(id);
    if (!existing) return notFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    const parsed = parseModelGroupInput(body, existing, { idFromUrl: id });
    if (!parsed.ok) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.message,
          ...(parsed.field ? { details: { field: parsed.field } } : {}),
        },
      }, 400);
    }
    const unknown = await unknownPair(parsed.group);
    if (unknown) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: messages.variantUnknown(c, unknown.provider, unknown.model),
          details: { field: 'variants', provider: unknown.provider, model: unknown.model },
        },
      }, 400);
    }
    const record: ModelGroup = { ...parsed.group, updatedAt: nowISO() };
    await groupStore.save(record.id, record);
    resetModelGroupRoundRobin(record.id);
    publish();
    return c.json({ group: record });
  });

  app.delete('/:id', async (c) => {
    // ADR-052: удаление группы — instance-политика: fail-closed.
    const deniedDelete = projectProjection(c);
    if (deniedDelete) return deniedDelete;
    const id = c.req.param('id')?.trim();
    if (!id) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.idRequired(c) } }, 400);
    }
    const existing = await groupStore.load(id);
    if (!existing) return notFound(c);
    await groupStore.delete(id);
    resetModelGroupRoundRobin(id);
    publish();
    return c.body(null, 204);
  });

  return app;
}
