/**
 * Миграция 040_mcp_registry_scope — проектный скоуп записи реестра MCP
 * (PROP-146, этап 1: модель и слои хранения).
 *
 * Что меняется:
 * - в записи появляется `scopeId` (`scope_id`): `projectId` у проектных записей,
 *   `NULL` у instance-записей. Колонка **nullable без DEFAULT** — instance-запись
 *   и «скоупа нет» выражаются одинаково (`NULL`);
 * - `origin:'user'` (личные серверы, выведенные из обращения решением владельца)
 *   мигрирует в `'instance'`: `scope_id` при этом остаётся `NULL`;
 * - `name UNIQUE` **не** меняется: уникальность имени остаётся глобальной (имя —
 *   ключ менеджера соединений, префикс имён инструментов и цель Authority;
 *   отклонение от `(project_id, name)` PROP-146 зафиксировано в типе
 *   `McpRegistryEntry`).
 *
 * Миграция идемпотентна (`IF NOT EXISTS`, `UPDATE` по условию) — повторное
 * применение безопасно.
 */

export const MIGRATION_040_MCP_REGISTRY_SCOPE = `
-- PROP-146: scope_id = projectId для записей origin=project, NULL для instance.
ALTER TABLE mcp_registry ADD COLUMN IF NOT EXISTS scope_id text;
COMMENT ON COLUMN mcp_registry.scope_id IS 'PROP-146: projectId для записей origin=project, NULL для instance';
-- PROP-146: личный user-скоуп выведен из обращения — legacy-записи становятся instance.
UPDATE mcp_registry SET origin = 'instance' WHERE origin = 'user';
`;
