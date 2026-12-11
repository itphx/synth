import { Hono, type Context } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type { DefaultModelPair, DocumentRepository, JsonStoreLike } from '@itphx/synth-core';
import type { RemovedModelRecord } from '@itphx/synth-core';
// ACL моделей: принципал запроса приходит из точки сборки (правило — в core).
import type { ModelAccessPrincipal } from '@itphx/synth-core';
import type { AgentDefinition, ModelConfig, ProviderConfig, ProjectLlmSettings } from '@itphx/synth-shared';
import { createModelRoutes as createCoreModelRoutes } from '@itphx/synth-core';
import type { ModelsChangedHook } from '@itphx/synth-core';
import type { ServiceProjectProjectionGuard } from '@itphx/synth-core';
import { t } from '../lib/i18n.js';
import { createRateLimiter } from '../middleware/rate-limiter.js';

/** Колбэки модели по умолчанию инстанса (runtime-пара provider+model). */
export interface ModelRoutesDefaultOptions {
  getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>;
  setDefaultModel?: (pair: DefaultModelPair) => void | Promise<void>;
  /** Сброс runtime-дефолта инстанса (`DELETE /models/:id?force=1`). */
  clearDefaultModel?: () => void | Promise<void>;
  /** Реестр агентов — ссылки `AgentDefinition.model` при удалении модели. */
  agentStore?: DocumentRepository<AgentDefinition>;
  /** Tombstone удалённых моделей — синхронизация их не воссоздаёт. */
  removals?: DocumentRepository<RemovedModelRecord>;
  /**
   * Каталог провайдеров/моделей изменился — точка сборки передаёт
   * `modelsChangedPublisher(eventBus)` (`models.updated` в инстансный канал
   * шины): селект модели в чате и админ-панели обновляются без перезагрузки
   * страницы.
   */
  onModelsChanged?: ModelsChangedHook;
  /**
   * PROP-145 (шаг 3b): единый резолвер API-ключа провайдера
   * (env > vault > legacy) для `POST /models/fetch` — в конфиге провайдера
   * ключа больше нет, он живёт в vault/окружении.
   */
  resolveApiKey?: (provider: ProviderConfig) => Promise<{ value: string; source: string }>;
  /**
   * Принципал запроса для ACL моделей (`ModelConfig.access`): `GET /` отдаёт
   * только доступные ему модели. Собирается в точке сборки
   * (`app/mount-routes.ts`) — вариантов «кто запрашивает» здесь не разводят.
   */
  getPrincipal?: (
    c: Context,
  ) => ModelAccessPrincipal | null | undefined | Promise<ModelAccessPrincipal | null | undefined>;
  /**
   * п.13: проектные ограничения моделей (`project.llm.allowedModels`).
   * `GET /models?project_id=…` отдаёт пересечение каталога с allowlist проекта
   * (до пагинации). Не задан — параметр игнорируется (поведение прежних версий).
   */
  getProjectLlm?: (
    projectId: string,
  ) => ProjectLlmSettings | null | undefined | Promise<ProjectLlmSettings | null | undefined>;
  /**
   * ADR-052: проектная проекция service-key (`allowedProjects`) — managed-
   * обёртка с i18n (backend `serviceProjectProjection`). Точка сборки передаёт
   * её явно, иначе core-фабрика взяла бы дефолтный `checkServiceProjectProjection`
   * без локализации отказа.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
}

/**
 * Backend-обёртка над core-фабрикой моделей: добавляет только RBAC
 * (мутации и синхронизация — ADMIN), rate limit на `fetch` и `set_as_default`.
 * Логика роутов (GET /, POST /, DELETE /:id, POST /fetch) — в core-фабрике.
 */
export function createModelRoutes(
  kit: AuthKit,
  modelStore: JsonStoreLike<ModelConfig>,
  providerStore: JsonStoreLike<ProviderConfig>,
  modelCache: Map<string, ModelConfig>,
  providerCache: Map<string, ProviderConfig>,
  defaults: ModelRoutesDefaultOptions = {},
): Hono {
  const app = new Hono();

  // Общая логика (GET /, POST /, DELETE /:id, POST /fetch, set_as_default) — в core.
  app.route('/', createCoreModelRoutes(
    { requireAuth: kit.requireAuth },
    modelStore,
    providerStore,
    modelCache,
    {
      writeGuard: kit.requireAdmin,
      fetchGuard: kit.requireAdmin,
      fetchMiddleware: [createRateLimiter(3, 120_000)],
      providerCache,
      supportSetAsDefault: true,
      getDefaultModel: defaults.getDefaultModel,
      setDefaultModel: defaults.setDefaultModel,
      ...(defaults.clearDefaultModel ? { clearDefaultModel: defaults.clearDefaultModel } : {}),
      ...(defaults.agentStore ? { agentStore: defaults.agentStore } : {}),
      ...(defaults.removals ? { removals: defaults.removals } : {}),
      ...(defaults.onModelsChanged ? { onModelsChanged: defaults.onModelsChanged } : {}),
      ...(defaults.resolveApiKey ? { resolveApiKey: defaults.resolveApiKey } : {}),
      // ACL моделей: `GET /` фильтрует каталог по принципалу запроса (недоступная
      // модель не попадает ни в список, ни в `total`, ни в `next_offset`).
      ...(defaults.getPrincipal ? { getPrincipal: defaults.getPrincipal } : {}),
      // п.13: `GET /?project_id=…` — проектный allowlist моделей (тот же фильтр
      // «до пагинации», что и ACL).
      ...(defaults.getProjectLlm ? { getProjectLlm: defaults.getProjectLlm } : {}),
      // ADR-052: проекция `allowedProjects` (managed — с i18n отказа).
      ...(defaults.serviceProjectProjection
        ? { serviceProjectProjection: defaults.serviceProjectProjection }
        : {}),
      messages: {
        idRequired: (c) => t('errors.validation.idRequired', undefined, c),
        modelNotFound: (c) => t('errors.notFound.model', undefined, c),
        fetchError: (c) => t('errors.generic', undefined, c),
      },
    },
  ));

  return app;
}
