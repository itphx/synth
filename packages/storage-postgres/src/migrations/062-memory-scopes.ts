/**
 * Миграция 062_memory_scopes — скоупы факта памяти (ADR-160, S1–S5, S8–S12):
 * `audience`, `scope`, `project_ids`, `agent_role`, `tags` в `memory_facts`.
 *
 * Колонки nullable (отсутствие поля — доменный дефолт: `audience` читается как
 * `shared`, `scope` выводится по `project_id`), добавляются идемпотентно.
 *
 * Индексы:
 * - btree по `audience`, `scope`, `agent_role` — фильтры выборки;
 * - GIN по `project_ids`, `tags` — «содержит» (`@>`).
 *
 * Бэкфилл существующих фактов сохраняет прежнее поведение (все факты были
 * общими и принадлежали проекту/инстансу):
 * - `audience = 'shared'` где NULL;
 * - `scope = 'project'` при `project_id IS NOT NULL`, иначе `'instance'` — где
 *   NULL.
 *
 * Миграция идемпотентна (`IF NOT EXISTS`, `WHERE ... IS NULL`) — повторное
 * применение безопасно.
 */

export const MIGRATION_062_MEMORY_SCOPES = `
-- ADR-160 (Ф6/Ф11): оси видимости и метаданные факта памяти.
ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS audience text;
ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS scope text;
ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS project_ids jsonb;
ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS agent_role text;
ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS tags jsonb;

COMMENT ON COLUMN memory_facts.audience IS 'ADR-160: кому виден факт (agent | shared); NULL читается как shared';
COMMENT ON COLUMN memory_facts.scope IS 'ADR-160: где виден факт (project | projects | instance); NULL выводится по project_id';
COMMENT ON COLUMN memory_facts.project_ids IS 'ADR-160: список id проектов для scope=projects';
COMMENT ON COLUMN memory_facts.agent_role IS 'ADR-160: роль агента-владельца для audience=agent';
COMMENT ON COLUMN memory_facts.tags IS 'ADR-160: метки retrieval (ASCII, нормализованные)';

CREATE INDEX IF NOT EXISTS memory_facts_audience_idx   ON memory_facts (audience);
CREATE INDEX IF NOT EXISTS memory_facts_scope_idx      ON memory_facts (scope);
CREATE INDEX IF NOT EXISTS memory_facts_agent_role_idx ON memory_facts (agent_role);
CREATE INDEX IF NOT EXISTS memory_facts_project_ids_gin_idx ON memory_facts USING gin (project_ids);
CREATE INDEX IF NOT EXISTS memory_facts_tags_gin_idx        ON memory_facts USING gin (tags);

-- Бэкфилл: существующие факты были общими (shared), scope — по project_id.
UPDATE memory_facts
   SET audience = 'shared'
 WHERE audience IS NULL;

UPDATE memory_facts
   SET scope = CASE
     WHEN project_id IS NOT NULL THEN 'project'
     ELSE 'instance'
   END
 WHERE scope IS NULL;
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_062_NAME = '062_memory_scopes';
