/**
 * Миграция 060_project_memory_provider — политика памяти проекта: старый
 * булев флаг `{enabled?: boolean}` → новый вид `{provider?: string}`
 * (ADR-160, решение Q7: `project.memory.enabled` удаляется с миграцией).
 *
 * Правила (совпадают с файловым шагом Ф11):
 * - `memory ? 'enabled'` и `enabled !== false` → `{"provider":"synth-memory"}`
 *   (единственный прежний провайдер — плагин `synth-memory`);
 * - `enabled: false` → `{}` (ключа `enabled` нет; выбор провайдера не задан);
 * - проекты без `memory` (NULL / без ключа `enabled`) не трогаются.
 *
 * Миграция идемпотентна: после первого прогона ключа `enabled` в колонке нет,
 * повторный прогон не выбирает строк.
 */

export const MIGRATION_060_PROJECT_MEMORY_PROVIDER = `
-- ADR-160 (Q7): project.memory.enabled → project.memory.provider.
UPDATE projects
   SET memory = CASE
     WHEN memory->>'enabled' = 'false' THEN '{}'::jsonb
     ELSE jsonb_build_object('provider', 'synth-memory')
   END
 WHERE memory IS NOT NULL
   AND jsonb_typeof(memory) = 'object'
   AND memory ? 'enabled';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_060_NAME = '060_project_memory_provider';
