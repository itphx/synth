/**
 * ADR-160 (Ф11): файловые миграции данных памяти и связанных настроек.
 *
 * Эквивалент PG-миграций 059–063 (ADR-160 «Последствия» → «Миграции»):
 * - `memory-namespace-rename-v1` — namespace фактов/индексов, `providerId`
 *   индексов и старые полные имена тулов памяти в сохранённых JSON (настройки
 *   инстанса `permission.rules`/`toolsDisabled`, правила сессий
 *   `sessions/<id>.json → settings.permission`, спецификации и версии
 *   пайплайнов, legacy-определения пайплайнов);
 * - `project-memory-provider-v1` — `project.memory.enabled` → `{provider}`;
 * - `drop-builtin-memory-pipelines-v1` — удаление `builtin:memory-*` шаблонов и
 *   их версий (прогоны-история не трогаются);
 * - `memory-scopes-v1` — бэкфилл `audience`/`scope` у существующих фактов.
 *
 * Отчёт по секретам (PG 063) файловым шагом не дублируется: его даёт
 * `synth doctor` (`memory-secrets`) — он работает поверх порта фактов на любом
 * backend и не меняет данные.
 *
 * Идемпотентность: каждая миграция закрывается маркером в runtime-настройках
 * (`settingsStore.getMigrationMarker`/`setMigrationMarker`), а преобразования
 * проверяют фактическое наличие старых значений (повтор без маркера — 0).
 *
 * Файлы фактов/индексов не переименовываются: `FileMemoryFactStore` хранит
 * факты в `{dataDir}/memory/facts.json`, `FileMemoryIndexStore` — в
 * `{dataDir}/memory/indexes.json` (чанки — `memory/chunks/<id>/g<gen>.json`),
 * namespace/providerId лежат **в записях**, а не в путях.
 */
import type {
  PermissionRule,
  PipelineSpec,
  PipelineStep,
  ToolsDisabledConfig,
} from '@itphx/synth-shared';
import type { SessionManager } from '../sessions/manager.js';
import type {
  MemoryFactAudience,
  MemoryFactRecord,
  MemoryFactRepository,
  MemoryFactScope,
} from './ports/memory-fact-repository.js';
import type {
  MemoryIndexRecord,
  MemoryIndexRepository,
} from './ports/memory-index-repository.js';
import type { PipelineRepository } from './ports/pipeline-repository.js';
import type { ProjectRepository } from './ports/project-repository.js';
import type { ProjectPipelineRepository } from './ports/project-pipeline-repository.js';
import type { SettingsRepository } from './ports/settings-repository.js';

/** Старый namespace владельца данных памяти (плагин `synth-plugin-memory`). */
export const OLD_MEMORY_NAMESPACE = 'plugin:synth-plugin-memory';
/** Новый namespace владельца данных памяти (плагин `synth-memory`, ADR-160). */
export const NEW_MEMORY_NAMESPACE = 'plugin:synth-memory';

/** Пары «старое полное имя тула → новое» (правило имён PLUGINS §2.3.1). */
export const MEMORY_TOOL_NAME_RENAMES: ReadonlyArray<readonly [string, string]> = [
  ['plugin_synth_plugin_memory_memory_search', 'plugin_synth_memory_search'],
  ['plugin_synth_plugin_memory_memory_write', 'plugin_synth_memory_write'],
  ['plugin_synth_plugin_memory_memory_forget', 'plugin_synth_memory_forget'],
  ['plugin_synth_plugin_memory_memory_index', 'plugin_synth_memory_index'],
  ['plugin_synth_plugin_memory_memory_consolidate', 'plugin_synth_memory_consolidate'],
  ['plugin_synth_plugin_memory_memory_graph', 'plugin_synth_memory_graph'],
];

/** Маркеры разовых миграций (в `settings.json → migrations`). */
export const MEMORY_NAMESPACE_RENAME_MIGRATION = 'memory-namespace-rename-v1';
export const PROJECT_MEMORY_PROVIDER_MIGRATION = 'project-memory-provider-v1';
export const DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION = 'drop-builtin-memory-pipelines-v1';
export const MEMORY_SCOPES_MIGRATION = 'memory-scopes-v1';

/** Зависимости файловых миграций памяти (порты слоя хранения). */
export interface MemoryMigrationDeps {
  settingsStore: SettingsRepository;
  sessionManager?: SessionManager;
  memoryFacts?: MemoryFactRepository;
  memoryIndexes?: MemoryIndexRepository;
  projects?: ProjectRepository;
  projectPipelines?: ProjectPipelineRepository;
  pipelines?: PipelineRepository;
}

/** Страница выборки коллекций портов (потолок `resolveCollectionLimit`). */
const PAGE_LIMIT = 1000;

/** Переименовать строку по таблице старых/новых имён тулов. */
function renameToolNamesInString(value: string): string {
  let out = value;
  for (const [from, to] of MEMORY_TOOL_NAME_RENAMES) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  return out;
}

/**
 * Рекурсивно заменить старые полные имена тулов в JSON-значении (ключи и
 * строки). Возвращает новое значение и признак реального изменения.
 *
 * Конфликт ключей (в объекте уже есть новый ключ): приоритет у нового —
 * старое правило отбрасывается, а не перетирает новое.
 */
export function renameMemoryToolNames(value: unknown): { value: unknown; changed: boolean } {
  let changed = false;

  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') {
      const next = renameToolNamesInString(input);
      if (next !== input) changed = true;
      return next;
    }
    if (Array.isArray(input)) return input.map(walk);
    if (input !== null && typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(source)) {
        const nextKey = renameToolNamesInString(key);
        if (nextKey !== key) changed = true;
        if (nextKey !== key && Object.prototype.hasOwnProperty.call(source, nextKey)) continue;
        out[nextKey] = walk(item);
      }
      return out;
    }
    return input;
  };

  return { value: walk(value), changed };
}

/** Все факты порта (пагинация по 1000; порядок порта стабилен). */
async function listAllFacts(repo: MemoryFactRepository): Promise<MemoryFactRecord[]> {
  const all: MemoryFactRecord[] = [];
  let offset = 0;
  for (;;) {
    const page = await repo.list({ limit: PAGE_LIMIT, offset });
    all.push(...page);
    if (page.length < PAGE_LIMIT) break;
    offset += page.length;
  }
  return all;
}

/** Все индексы порта (пагинация по 1000). */
async function listAllIndexes(repo: MemoryIndexRepository): Promise<MemoryIndexRecord[]> {
  const all: MemoryIndexRecord[] = [];
  let offset = 0;
  for (;;) {
    const page = await repo.listIndexes({ limit: PAGE_LIMIT, offset });
    all.push(...page);
    if (page.length < PAGE_LIMIT) break;
    offset += page.length;
  }
  return all;
}

/**
 * Переименование tool-имён в настройках сессий (`settings.permission.rules`).
 * Запись — точечная (`mutateMeta`, `touchUpdatedAt:false`), только изменённые
 * сессии; история не перезаписывается.
 */
async function migrateSessionPermissionRules(sessionManager: SessionManager): Promise<number> {
  const sessions = await sessionManager.listSessions(undefined, { includeArchived: true });
  let updated = 0;
  for (const summary of sessions) {
    const rules = summary.settings.permission?.rules;
    if (!rules) continue;
    if (!renameMemoryToolNames(rules).changed) continue;
    const result = await sessionManager.mutateMeta(
      summary.id,
      (meta) => {
        const current = meta.settings.permission?.rules;
        if (!current) return false;
        const migrated = renameMemoryToolNames(current);
        if (!migrated.changed || !meta.settings.permission) return false;
        meta.settings.permission.rules = migrated.value as Record<string, PermissionRule>;
        return true;
      },
      { touchUpdatedAt: false, shouldWrite: (changed) => changed },
    );
    if (result.found && result.value) updated++;
  }
  return updated;
}

/**
 * ADR-160 (Ф11): переименование namespace данных памяти, providerId индексов и
 * старых полных имён тулов в сохранённых JSON (эквивалент PG 059).
 *
 * @returns число изменённых записей (0 — миграция уже выполнялась или менять
 *   нечего).
 */
export async function migrateMemoryNamespaceRename(deps: MemoryMigrationDeps): Promise<number> {
  if (await deps.settingsStore.getMigrationMarker(MEMORY_NAMESPACE_RENAME_MIGRATION)) return 0;

  let updated = 0;

  // Факты памяти: namespace владельца данных.
  if (deps.memoryFacts) {
    for (const fact of await listAllFacts(deps.memoryFacts)) {
      if (fact.namespace !== OLD_MEMORY_NAMESPACE) continue;
      await deps.memoryFacts.save({ ...fact, namespace: NEW_MEMORY_NAMESPACE });
      updated++;
    }
  }

  // Индексы памяти: namespace и providerId.
  if (deps.memoryIndexes) {
    for (const index of await listAllIndexes(deps.memoryIndexes)) {
      const namespace = index.namespace === OLD_MEMORY_NAMESPACE ? NEW_MEMORY_NAMESPACE : index.namespace;
      const providerId = index.providerId === OLD_MEMORY_NAMESPACE ? NEW_MEMORY_NAMESPACE : index.providerId;
      if (namespace === index.namespace && providerId === index.providerId) continue;
      await deps.memoryIndexes.saveIndex({ ...index, namespace, providerId });
      updated++;
    }
  }

  // Runtime-настройки: правила permission.rules и админский toolsDisabled.
  const permissionRules = await deps.settingsStore.getPermissionRules();
  if (permissionRules !== undefined) {
    const migrated = renameMemoryToolNames(permissionRules);
    if (migrated.changed) {
      await deps.settingsStore.setPermissionRules(migrated.value as Record<string, PermissionRule>);
      updated++;
    }
  }

  const toolsDisabled = await deps.settingsStore.getToolsDisabled();
  if (toolsDisabled !== undefined) {
    const migrated = renameMemoryToolNames(toolsDisabled);
    if (migrated.changed) {
      await deps.settingsStore.setToolsDisabled(migrated.value as ToolsDisabledConfig);
      updated++;
    }
  }

  // Спецификации и опубликованные версии пайплайнов (JSON-файлы pipelines/*).
  if (deps.projectPipelines) {
    const pipelines = await deps.projectPipelines.listPipelines();
    for (const pipeline of pipelines) {
      if (pipeline.draft) {
        const migrated = renameMemoryToolNames(pipeline.draft);
        if (migrated.changed) {
          await deps.projectPipelines.savePipeline({
            ...pipeline,
            draft: migrated.value as PipelineSpec,
          });
          updated++;
        }
      }
      for (const version of await deps.projectPipelines.listVersions(pipeline.id)) {
        const migrated = renameMemoryToolNames(version.spec);
        if (!migrated.changed) continue;
        await deps.projectPipelines.saveVersion({
          ...version,
          spec: migrated.value as PipelineSpec,
        });
        updated++;
      }
    }
  }

  // Legacy-определения пайплайнов (ADR-051/ADR-100) — тексты шагов.
  if (deps.pipelines) {
    for (const definition of await deps.pipelines.listDefinitions()) {
      const migrated = renameMemoryToolNames(definition.steps);
      if (!migrated.changed) continue;
      await deps.pipelines.saveDefinition({
        ...definition,
        steps: migrated.value as PipelineStep[],
      });
      updated++;
    }
  }

  // Сессии: правила permission.rules (точечная мутация метаданных).
  if (deps.sessionManager) {
    updated += await migrateSessionPermissionRules(deps.sessionManager);
  }

  await deps.settingsStore.setMigrationMarker(MEMORY_NAMESPACE_RENAME_MIGRATION);
  return updated;
}

/**
 * ADR-160 (Q7/Ф11): `project.memory.enabled` → `project.memory.provider`
 * (эквивалент PG 060).
 *
 * - `enabled !== false` → `{"provider":"synth-memory"}`;
 * - `enabled: false` → `{}` (ключа `enabled` нет);
 * - проекты без `memory` / без ключа `enabled` не трогаются.
 */
export async function migrateProjectMemoryProvider(deps: MemoryMigrationDeps): Promise<number> {
  if (await deps.settingsStore.getMigrationMarker(PROJECT_MEMORY_PROVIDER_MIGRATION)) return 0;

  let updated = 0;
  if (deps.projects) {
    for (const project of await deps.projects.list()) {
      const memory = project.memory as unknown;
      if (!memory || typeof memory !== 'object' || Array.isArray(memory)) continue;
      const record = memory as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, 'enabled')) continue;
      const next = record.enabled === false ? {} : { provider: 'synth-memory' };
      await deps.projects.save({ ...project, memory: next });
      updated++;
    }
  }

  await deps.settingsStore.setMigrationMarker(PROJECT_MEMORY_PROVIDER_MIGRATION);
  return updated;
}

/**
 * ADR-160 (Q6/Ф11): удаление засидированных встроенных шаблонов пайплайнов
 * памяти (`builtin:memory-*`) и их версий (эквивалент PG 061).
 *
 * Прогоны (`pipelineRuns`) не удаляются — история самодостаточна. Legacy-
 * определения (порт `pipelines`) с тем же префиксом тоже убираются, экземпляры
 * остаются.
 */
export async function migrateDropBuiltinMemoryPipelines(
  deps: MemoryMigrationDeps,
): Promise<number> {
  if (await deps.settingsStore.getMigrationMarker(DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION)) return 0;

  let updated = 0;
  if (deps.projectPipelines) {
    for (const pipeline of await deps.projectPipelines.listPipelines()) {
      if (!pipeline.id.startsWith('builtin:memory-')) continue;
      const versions = await deps.projectPipelines.listVersions(pipeline.id);
      if (await deps.projectPipelines.deletePipeline(pipeline.id)) {
        updated += 1 + versions.length;
      }
    }
  }
  if (deps.pipelines) {
    for (const definition of await deps.pipelines.listDefinitions()) {
      if (!definition.id.startsWith('builtin:memory-')) continue;
      if (await deps.pipelines.deleteDefinition(definition.id)) updated++;
    }
  }

  await deps.settingsStore.setMigrationMarker(DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION);
  return updated;
}

/**
 * ADR-160 (Ф6/Ф11): бэкфилл `audience`/`scope` у существующих фактов памяти
 * (эквивалент PG 062 без DDL: файловые записи — JSON).
 *
 * - `audience` отсутствует (NULL/undefined) → `shared` (прежнее поведение);
 * - `scope` отсутствует → `project` при заданном `projectId`, иначе `instance`.
 */
export async function migrateMemoryScopes(deps: MemoryMigrationDeps): Promise<number> {
  if (await deps.settingsStore.getMigrationMarker(MEMORY_SCOPES_MIGRATION)) return 0;

  let updated = 0;
  if (deps.memoryFacts) {
    for (const fact of await listAllFacts(deps.memoryFacts)) {
      const audience: MemoryFactAudience = fact.audience ?? 'shared';
      const scope: MemoryFactScope =
        fact.scope ?? (fact.projectId !== undefined && fact.projectId !== null ? 'project' : 'instance');
      if (fact.audience === audience && fact.scope === scope) continue;
      await deps.memoryFacts.save({ ...fact, audience, scope });
      updated++;
    }
  }

  await deps.settingsStore.setMigrationMarker(MEMORY_SCOPES_MIGRATION);
  return updated;
}
