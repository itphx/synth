/**
 * Миграция 061_drop_builtin_memory_pipelines — удаление уже засидированных
 * встроенных шаблонов пайплайнов памяти (ADR-160, Q6: пайплайны памяти —
 * только плагинные, `builtin:memory-*` из ядра удалены в Ф10).
 *
 * Удаляются определения и их опубликованные версии:
 * - `pipeline_specs` с `id LIKE 'builtin:memory-%'`;
 * - `pipeline_versions` этих пайплайнов (каскад в коде порта, здесь — SQL);
 * - `pipeline_definitions` (legacy-реестр ADR-100, миграция 025) — на случай
 *   остатков: встроенные шаблоны памяти туда не сидировались (`ensureBuiltinPipelines`
 *   писал в `pipeline_specs`), но если запись есть — она тоже битая (ссылается
 *   на старые имена тулов).
 *
 * Прогоны НЕ удаляются: `pipeline_runs` (и legacy `pipeline_instances`) —
 * история, прогон самодостаточен и несёт снимок спецификации.
 *
 * Миграция идемпотентна: повторный прогон не находит записей и ничего не меняет.
 */

export const MIGRATION_061_DROP_BUILTIN_MEMORY_PIPELINES = `
-- ADR-160 (Q6): снести встроенные шаблоны памяти и их версии (история прогонов
-- остаётся: pipeline_runs самодостаточны).
DELETE FROM pipeline_versions
 WHERE pipeline_id LIKE 'builtin:memory-%';

DELETE FROM pipeline_specs
 WHERE id LIKE 'builtin:memory-%';

DELETE FROM pipeline_definitions
 WHERE id LIKE 'builtin:memory-%';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_061_NAME = '061_drop_builtin_memory_pipelines';
