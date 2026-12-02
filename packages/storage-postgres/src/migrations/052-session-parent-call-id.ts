/**
 * Миграция 052_session_parent_call_id — durable-связка «tool-вызов ↔ ребёнок»
 * (ADR-155 п. 5, `Session.parentCallId`).
 *
 * Зачем: `assistant(tool_calls)` открывает вызов `task`, а закрывает его
 * `tool`-результат ровно с тем же `tool_call_id`. Id вызова живёт только в
 * событиях прогона, поэтому после рестарта инстанса доиграть незакрытый вызов
 * было нельзя — непонятно, какой дочерний ребёнок закрывает какой вызов. Поле
 * пишется при создании дочерней сессии тулом `task`; по нему же строится бар
 * саб-агента в UI после рестарта.
 *
 * Колонка nullable: у сессий, созданных человеком/внешним событием, и у записей
 * до появления поля связки нет. Индекс не нужен — поиск идёт по `parentId`
 * (`SELECT … WHERE parent_id = $1`, порт `listLight`), а `parent_call_id`
 * сравнивается уже в памяти на нескольких детях.
 *
 * Миграция идемпотентна (`IF NOT EXISTS`) — повторное применение безопасно.
 */

export const MIGRATION_052_SESSION_PARENT_CALL_ID = `
-- ADR-155 п. 5: id tool-вызова task, которым создана дочерняя сессия.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parent_call_id text;
COMMENT ON COLUMN sessions.parent_call_id IS 'ADR-155: tool_call_id вызова task в родителе, которым создана дочерняя сессия (доигрывание незакрытого вызова после рестарта)';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_052_NAME = '052_session_parent_call_id';
