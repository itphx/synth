/**
 * Миграция 057_project_llm — дефолтный агент/модель проекта и allowlist (п.13).
 *
 * Зачем: `Project.llm` (`defaultAgent`/`defaultModel`/`allowedAgents`/
 * `allowedModels`) — проектная настройка, видимая во всех сессиях проекта.
 * Без колонки backend `postgres` молча терял бы её при чтении (паритет с
 * файловым хранилищем: секция `llm` — обычное поле проекта).
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`): `NULL` = секции нет
 * (ограничений и дефолтов проекта нет) — ровно как `undefined` в файловом
 * backend.
 */

export const MIGRATION_057_PROJECT_LLM = `
-- п.13: дефолтный агент/модель проекта и allowlist агентов/моделей.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS llm jsonb;

COMMENT ON COLUMN projects.llm IS 'п.13: дефолтный агент/модель проекта (defaultAgent/defaultModel) и allowlist (allowedAgents/allowedModels); NULL — секции нет';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_057_NAME = '057_project_llm';
