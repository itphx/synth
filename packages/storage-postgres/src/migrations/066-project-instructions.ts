/**
 * Миграция 066_project_instructions — переопределение лимитов инструкций проекта.
 *
 * Зачем: `Project.instructions` (`maxChars`/`lazyMaxChars`) — проектная настройка,
 * видимая во всех сессиях проекта (приоритет: проект > runtime инстанса >
 * config.yaml > дефолт схемы). Без колонки backend `postgres` молча терял бы её
 * при чтении (паритет с файловым хранилищем: секция `instructions` — обычное
 * поле проекта).
 *
 * `totalMaxChars` сюда не входит: это порог предупреждения о суммарном объёме
 * инструкций — настройка инстанса, проект его не перекрывает.
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`): `NULL` = секции нет
 * (действуют дефолты инстанса) — ровно как `undefined` в файловом backend.
 */

export const MIGRATION_066_PROJECT_INSTRUCTIONS = `
-- Переопределение лимитов инструкций проекта (maxChars/lazyMaxChars).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS instructions jsonb;

COMMENT ON COLUMN projects.instructions IS 'Переопределение лимитов проектных инструкций (maxChars/lazyMaxChars); NULL — секции нет (дефолты инстанса)';
`;

/** Откат миграции (drop column) — для ручных процедур. */
export const MIGRATION_066_DOWN = `
ALTER TABLE projects DROP COLUMN IF EXISTS instructions;
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_066_NAME = '066_project_instructions';
