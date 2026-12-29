/**
 * PROP-145 (шаг 2b): managed-монтаж HTTP-контура секретов («Секреты»).
 *
 * Логика одна — core-фабрика `createSecretsRoutes`; здесь только managed-RBAC
 * (`projectAccess` из PROP-133, тот же резолвер, что у проектных ресурсов) и
 * i18n-сообщения (ADR-041). Право проверяется на границе (инвариант 16):
 * instance-скоуп — `ADMIN` (чтение ещё `LEAD`/`AUDITOR`), проектный — право
 * чтения/редактирования проекта (`VIEWER` читает, но не мутирует, инвариант 21).
 *
 * ADR-052: проекция `allowedProjects` — core-шов `checkServiceProjectProjection`
 * (service-key не участник проекта, поэтому его граница держится на проекции, а
 * не на ролевых проверках); текст 403 локализует middleware приложения.
 *
 * Значение секрета не отдаётся ни одним ответом фабрики — обфускация здесь не
 * нужна по конструкции: наружу идёт только `VaultSecretMeta`.
 */
import { Hono } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type { ProjectRepository, VaultSecretRepository } from '@itphx/synth-core';
import {
  createSecretsRoutes as createCoreSecretsRoutes,
  type SecretsRoutesOptions,
} from '@itphx/synth-core';
import { createProjectAccess } from './projects.js';
import { t } from '../lib/i18n.js';

export type { SecretsRoutesOptions } from '@itphx/synth-core';

export interface BackendSecretsRoutesDeps {
  /** Порт секретов vault (`StorageContext.secrets`, ADR-096). */
  secrets: VaultSecretRepository;
  /** Порт проектов — по нему резолвятся права на проектный скоуп секрета. */
  projectStore: ProjectRepository;
  /**
   * Остальные опции core-фабрики (реестр MCP, журнал `scope:'vault'`, каталог
   * данных/ключ для ротации). RBAC-опции (`canReadProject`/`canEditProject`) и
   * `messages` перекрываются managed-правилом ниже.
   */
  options?: Omit<
    SecretsRoutesOptions,
    'canReadProject' | 'canEditProject' | 'messages'
  >;
}

/** Агрегатор `/api/v2/secrets`: RBAC + i18n вокруг общей core-фабрики. */
export function createSecretsRoutes(kit: AuthKit, deps: BackendSecretsRoutesDeps): Hono {
  const app = new Hono();
  const projectAccess = createProjectAccess(kit);
  // `Context` core-фабрики и backend AuthKit структурно совпадают (оба Hono).
  type Ctx = Parameters<typeof projectAccess.canReadProject>[0];

  app.route('/', createCoreSecretsRoutes(
    { requireAuth: kit.requireAuth, isAdmin: (c) => kit.isAdmin(c) },
    deps.secrets,
    {
      ...deps.options,
      // PROP-154: мутации секретов проектного скоупа в архивном проекте — 409.
      projectStore: deps.projectStore,
      // Право участника проекта — на границе, тот же резолвер, что у проектных
      // записей MCP/таймеров (PROP-133): `VIEWER` читает, но не мутирует.
      canReadProject: async (c, projectId) => {
        const user = await kit.getCurrentUser(c);
        if (!user?.id) return false;
        const project = await deps.projectStore.load(projectId);
        return project ? projectAccess.canReadProject(c as Ctx, project, user.id) : false;
      },
      canEditProject: async (c, projectId) => {
        const user = await kit.getCurrentUser(c);
        if (!user?.id) return false;
        const project = await deps.projectStore.load(projectId);
        return project ? projectAccess.canEditProjectContent(c as Ctx, project, user.id) : false;
      },
      // i18n (ADR-041): тексты отказов — через `t()`.
      messages: {
        forbidden: (c) => t('auth.forbidden', undefined, c),
      },
    },
  ));
  return app;
}
