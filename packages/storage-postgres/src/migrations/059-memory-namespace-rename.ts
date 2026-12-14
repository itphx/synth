/**
 * Миграция 059_memory_namespace_rename — переименование провайдера памяти
 * (ADR-160, Ф11: плагин `synth-plugin-memory` → `synth-memory`).
 *
 * Что переносится:
 * - `memory_facts.namespace`, `memory_indexes.namespace`: владелец данных
 *   `plugin:synth-plugin-memory` → `plugin:synth-memory` (иначе старые факты и
 *   индексы «исчезают» для плагина с новым namespace);
 * - `memory_indexes.provider_id` (старый `INDEX_PROVIDER_ID`) — то же
 *   переименование;
 * - ссылки на старые полные имена тулов в сохранённых JSON:
 *   `plugin_synth_plugin_memory_memory_{search,write,forget,index,consolidate,graph}`
 *   → `plugin_synth_memory_{search,write,forget,index,consolidate,graph}`.
 *   Имена без кавычек/спецсимволов JSON, поэтому замена по тексту `jsonb`
 *   (`replace(col::text, old, new)::jsonb`) безопасна и не ломает эскейпинг.
 *
 * Колонки с JSON-правилами/спеками:
 * - `pipeline_specs.draft` и `pipeline_versions.spec` — черновики и
 *   опубликованные версии пайплайнов (узлы `tool` и тексты промптов);
 * - `pipeline_runs.spec` — снимок спецификации прогона (прогон самодостаточен
 *   и может ссылаться на тул старого имени при возобновлении);
 * - `settings.value` для ключей `permission` (правила `permission.rules`) и
 *   `toolsDisabled` (`{capabilities, tools}` — админский выключатель тулов);
 * - `sessions.settings` — сессионные правила `permission.rules` (JSONB
 *   колонка `sessions`).
 *
 * Legaса-правила/специи, где старых имён нет, не трогаются (WHERE по подстроке).
 * Миграция идемпотентна: повторный прогон не находит старых значений и ничего
 * не меняет.
 */

/** Пары «старое полное имя тула → новое» (ADR-160, правило имён PLUGINS §2.3.1). */
export const MEMORY_TOOL_NAME_RENAMES: ReadonlyArray<readonly [string, string]> = [
  ['plugin_synth_plugin_memory_memory_search', 'plugin_synth_memory_search'],
  ['plugin_synth_plugin_memory_memory_write', 'plugin_synth_memory_write'],
  ['plugin_synth_plugin_memory_memory_forget', 'plugin_synth_memory_forget'],
  ['plugin_synth_plugin_memory_memory_index', 'plugin_synth_memory_index'],
  ['plugin_synth_plugin_memory_memory_consolidate', 'plugin_synth_memory_consolidate'],
  ['plugin_synth_plugin_memory_memory_graph', 'plugin_synth_memory_graph'],
];

/** Вложенная цепочка `replace(expr, old, new)` для всех пар имён тулов. */
function replaceToolNames(expression: string): string {
  return MEMORY_TOOL_NAME_RENAMES.reduce(
    (expr, [oldName, newName]) => `replace(${expr}, '${oldName}', '${newName}')`,
    expression,
  );
}

export const MIGRATION_059_MEMORY_NAMESPACE_RENAME = `
-- ADR-160 (Ф11): namespace данных памяти и идентификатор провайдера индексов.
UPDATE memory_facts
   SET namespace = 'plugin:synth-memory'
 WHERE namespace = 'plugin:synth-plugin-memory';

UPDATE memory_indexes
   SET namespace = 'plugin:synth-memory'
 WHERE namespace = 'plugin:synth-plugin-memory';

UPDATE memory_indexes
   SET provider_id = 'plugin:synth-memory'
 WHERE provider_id = 'plugin:synth-plugin-memory';

-- ADR-160 (Ф11): старые полные имена тулов в спецификациях пайплайнов.
UPDATE pipeline_specs
   SET draft = ${replaceToolNames('draft::text')}::jsonb
 WHERE draft IS NOT NULL
   AND draft::text LIKE '%plugin_synth_plugin_memory_%';

UPDATE pipeline_versions
   SET spec = ${replaceToolNames('spec::text')}::jsonb
 WHERE spec::text LIKE '%plugin_synth_plugin_memory_%';

UPDATE pipeline_runs
   SET spec = ${replaceToolNames('spec::text')}::jsonb
 WHERE spec::text LIKE '%plugin_synth_plugin_memory_%';

-- ADR-160 (Ф11): правила permission и админский список отключённых тулов.
UPDATE settings
   SET value = ${replaceToolNames('value::text')}::jsonb
 WHERE key IN ('permission', 'toolsDisabled')
   AND value::text LIKE '%plugin_synth_plugin_memory_%';

-- ADR-160 (Ф11): сессионные правила permission.rules (jsonb sessions.settings).
UPDATE sessions
   SET settings = ${replaceToolNames('settings::text')}::jsonb
 WHERE settings::text LIKE '%plugin_synth_plugin_memory_%';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_059_NAME = '059_memory_namespace_rename';
