import { Hono } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type { JsonStoreLike } from '@itphx/synth-core';
import type { AgentDefinition, ModelConfig, ProjectLlmSettings } from '@itphx/synth-shared';
import { createAgentRoutes as createCoreAgentRoutes } from '@itphx/synth-core';
import type { AgentRegistry, AgentsChangedHook, ContextFileRepository, ExecutionProfileCatalog } from '@itphx/synth-core';
import { requireAdminRoleOrScope } from '../auth/guards.js';
import { serviceProjectProjection } from '../auth/service-scope.js';
import { t } from '../lib/i18n.js';

/**
 * Backend-обёртка над core-фабрикой агентов: добавляет только RBAC
 * (админ-эндпоинты — ADMIN) и i18n-сообщения. Логика роутов
 * (GET /, GET /all, POST /, GET /:id, DELETE /:id, PATCH /:id/enabled) — в core.
 *
 * `contextFiles` — порт файлов контекста: запись ролевого промпта агента
 * вместе с агентом (ADR-126/ADR-089, поле `role_prompt` в теле POST).
 * Роль пишется тем же guard'ом, что и создание агента (ADMIN).
 *
 * ADR-052: запись агентов (создание + ролевой промпт) — «роль ADMIN **или**
 * scope `automation:install`» (зонтичный скоуп установщика пакетов
 * расширений). Guard `requireAdminRoleOrScope` учитывает и роль ADMIN в
 * service-key, и scope — прежние права не отбираются, новые добавляются.
 *
 * `onAgentsChanged` — реестр агентов изменился (создан/обновлён/удалён/
 * включён-выключен). Точка сборки передаёт сюда `agentsChangedPublisher(eventBus)`:
 * событие `agents.updated` уходит в инстансный канал шины, и админ-панель
 * «Агенты» перечитывает состав без перезагрузки страницы. Не задан — поведение
 * прежнее (тесты, сторонние потребители).
 *
 * `modelCatalog` — каталог моделей (`modelStore.list()`): проверка пары
 * `provider`/`model` агента при записи (в запись попадает **имя** модели, а не
 * id каталога). Не задан — проверка пропускается.
 *
 * ADR-052: обёртка подставляет `serviceProjectProjection` (managed-i18n гейт
 * `allowedProjects`). Реестр агентов **инстансный** (агент и его ролевой промпт
 * исполняются в любом проекте), поэтому для service-key с непустым
 * `allowedProjects` адреса реестра закрыты (`403 PROJECT_FORBIDDEN`), а
 * `GET /?project_id=` сверяется с проекцией. Внутри фабрики гейт применяется до
 * RBAC и до порта — см. `AgentRoutesOptions.serviceProjectProjection`.
 */
export function createAgentRoutes(
  kit: AuthKit,
  agentStore: JsonStoreLike<AgentDefinition>,
  agentRegistry?: AgentRegistry,
  getDefaultAgentId?: () => string | Promise<string>,
  contextFiles?: ContextFileRepository,
  executionProfileCatalog?: ExecutionProfileCatalog,
  browserProfileCatalog?: ExecutionProfileCatalog,
  onAgentsChanged?: AgentsChangedHook,
  modelCatalog?: () => Promise<ModelConfig[]>,
  /** Дефолтная модель провайдера — резолв половины пары агента «провайдер без модели». */
  providerDefaultModel?: (provider: string) => string | undefined,
  /**
   * п.13: проектные ограничения агентов (`project.llm.allowedAgents`) —
   * `GET /agents?project_id=…` отдаёт пересечение с allowlist проекта
   * (`GET /all` не фильтруется: по нему настраивают сам allowlist).
   * Не задан — параметр игнорируется (поведение прежних версий).
   */
  getProjectLlm?: (
    projectId: string,
  ) => ProjectLlmSettings | null | undefined | Promise<ProjectLlmSettings | null | undefined>,
): Hono {
  const app = new Hono();

  app.route('/', createCoreAgentRoutes(
    { requireAuth: kit.requireAuth },
    agentStore,
    agentRegistry,
    getDefaultAgentId,
    {
      writeGuard: requireAdminRoleOrScope('automation:install'),
      allGuard: kit.requireAdmin,
      detailGuard: kit.requireAdmin,
      roleFiles: contextFiles,
      // ADR-052: проекция `allowedProjects` — до RBAC и до порта реестра.
      serviceProjectProjection,
      // PROP-135 Ф6a: каталог профилей — проверка профиля агента при записи.
      ...(executionProfileCatalog ? { executionProfileCatalog } : {}),
      // PROP-135 (браузерный контур): каталог браузерных профилей агента.
      ...(browserProfileCatalog ? { browserProfileCatalog } : {}),
      // Событие `agents.updated` (инстансный канал шины) после мутации реестра.
      ...(onAgentsChanged ? { onAgentsChanged } : {}),
      // Пара `provider`/`model` агента — проверка по каталогу моделей.
      ...(modelCatalog ? { modelCatalog } : {}),
      // Вторая половина пары резолвится при записи (`provider.defaultModel`).
      ...(providerDefaultModel ? { providerDefaultModel } : {}),
      // п.13: `GET /?project_id=…` — проектный allowlist агентов.
      ...(getProjectLlm ? { getProjectLlm } : {}),
      messages: {
        idRequired: (c) => t('errors.validation.idRequired', undefined, c),
        invalidAgentId: (c) => t('errors.validation.invalidAgentId', undefined, c),
        invalidRoleFile: (c) => t('errors.validation.invalidRoleFile', undefined, c),
        invalidEffort: (c) => t('errors.validation.invalidEffort', undefined, c),
        invalidModelPair: (c, params) =>
          t(
            'errors.validation.invalidModelPair',
            { provider: params.provider, model: params.model, available: params.available },
            c,
          ),
        unknownModel: (c, model) => t('errors.validation.unknownModel', { model }, c),
        ambiguousModel: (c, model, providers) =>
          t('errors.validation.ambiguousModel', { model, providers }, c),
        providerWithoutModel: (c, provider) =>
          t('errors.validation.providerWithoutModel', { provider }, c),
        agentNotFound: (c) => t('errors.notFound.agent', undefined, c),
        agentOverrideNotFound: (c) => t('errors.notFound.agentOverride', undefined, c),
      },
    },
  ));

  return app;
}
