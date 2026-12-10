/**
 * Каталог для валидации проектных ограничений LLM (`project.llm`, п.13):
 * агенты реестра, пары каталога моделей и ACL модели для **запрашивающего**.
 *
 * ## Зачем отдельная сборка
 *
 * Один и тот же набор нужен трём фабрикам (`createProjectRoutes` — валидация
 * `defaultAgent`/`allowed*`, `createModelRoutes`/`createAgentRoutes` — фильтры
 * списков по `project_id`) и **двум** точкам сборки (standalone core и
 * managed backend). Копия «как собрать каталог» в каждой = расхождение: роут
 * проекта принял бы агента, которого фильтр списка не показывает.
 *
 * ## Что важно в семантике
 *
 * - агенты — **объединение** встроенных определений и записей стора (та же
 *   merge-семантика, что у `GET /agents` и `synth_agent_list`): выключенный
 *   агент остаётся в каталоге (в проект его можно внести, а ход решит политика
 *   исполнения);
 * - модели — пары `{provider, model}`, где `model` — **имя** модели
 *   (`ModelConfig.name`), а не id каталога: в `settings.model`/LLM-вызов уходит
 *   именно имя (`normalizeAgentModel`, `routeProvider`);
 * - `canUseModel` — ACL `ModelConfig.access` для запрашивающего: недоступную
 *   модель нельзя выбрать в дефолт проекта (иначе дефолт был бы нерабочим для
 *   всех, кому модель запрещена). Не задан (нет `modelAccess`/`principalOf`) —
 *   проверка доступа пропускается, структура тела валидируется всегда.
 */
import type { Context } from 'hono';
import type { AgentDefinition, LlmPairRef, ModelConfig } from '@itphx/synth-shared';
import { loadSystemAgentDefinitions } from '../engine/agents/index.js';
import { canUseModel, type ModelAccessGate, type ModelAccessPrincipal } from './model-access.js';

/** Источники каталога — всё необязательно (герметичные тесты/встраивания). */
export interface ProjectLlmCatalogOptions {
  /** Порт реестра агентов (`StorageContext.agents`); записи дополняют встроенные. */
  agentStore?: { list(): Promise<AgentDefinition[]> } | null;
  /** Каталог моделей (`modelStore`). */
  modelStore?: { list(): Promise<ModelConfig[]> } | null;
  /**
   * Виртуальные модели (remote-зеркала гибрида) — тот же набор, что у
   * `GET /models` (`extraModels` фабрики моделей).
   */
  extraModels?: () => readonly ModelConfig[];
  /**
   * ACL моделей: `lookup` записи каталога по паре. Вместе с `principalOf`
   * включает проверку доступа к модели в `canUseModel`.
   */
  modelAccess?: Pick<ModelAccessGate, 'lookup'> | null;
  /** Принципал запрашивающего (роли/группы из запроса) — для ACL модели. */
  principalOf?: (
    c: Context,
  ) =>
    | ModelAccessPrincipal
    | null
    | undefined
    | Promise<ModelAccessPrincipal | null | undefined>;
}

/**
 * Каталог для `llmCatalog` проекта: `agents`/`models` — снимки на запрос,
 * `canUseModel` — ACL запрашивающего.
 */
export function createProjectLlmCatalog(opts: ProjectLlmCatalogOptions): {
  agents: () => Promise<readonly string[]>;
  models: () => Promise<readonly LlmPairRef[]>;
  canUseModel?: (c: Context, pair: LlmPairRef) => Promise<boolean>;
} {
  const agentIds = async (): Promise<readonly string[]> => {
    const ids = new Set(loadSystemAgentDefinitions().map((agent) => agent.id));
    if (opts.agentStore) {
      const stored = await opts.agentStore.list().catch(() => [] as AgentDefinition[]);
      for (const agent of stored) {
        const id = typeof agent?.id === 'string' ? agent.id.trim() : '';
        if (id) ids.add(id);
      }
    }
    return [...ids];
  };

  const modelPairs = async (): Promise<readonly LlmPairRef[]> => {
    const store = opts.modelStore ? await opts.modelStore.list().catch(() => [] as ModelConfig[]) : [];
    const extra = opts.extraModels?.() ?? [];
    // Дедупликация по `provider/model`: каталог + витрина remote-моделей могут
    // пересекаться, а в ответе валидатора дубли не нужны.
    const pairs = new Map<string, LlmPairRef>();
    for (const model of [...store, ...extra]) {
      const provider = typeof model?.provider === 'string' ? model.provider.trim() : '';
      const name = typeof model?.name === 'string' ? model.name.trim() : '';
      if (!provider || !name) continue;
      pairs.set(`${provider}/${name}`, { provider, model: name });
    }
    return [...pairs.values()];
  };

  const acl = opts.modelAccess && opts.principalOf
    ? {
      canUseModel: async (c: Context, pair: LlmPairRef): Promise<boolean> => {
        const principal = await opts.principalOf!(c);
        const holder = opts.modelAccess!.lookup(pair.provider, pair.model);
        // Записи в каталоге нет — не блокируем (как и в остальных точках ACL:
        // отсутствие записи не повод отказывать).
        return canUseModel(holder, principal);
      },
    }
    : {};

  return { agents: agentIds, models: modelPairs, ...acl };
}
