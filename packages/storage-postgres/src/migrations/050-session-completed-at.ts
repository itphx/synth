/**
 * Миграция 050_session_completed_at — отметка «сессия завершена» (PROP-154, Ф3).
 *
 * Зачем: серверная отметка «сессия завершена» (рут `POST /sessions/:id/complete`)
 * — видна всем (DTO `completed_at`/`completed_by`, зелёная галочка в дереве),
 * ставится только при всех `todos` в `completed` (пустой список — можно),
 * снимается руками и автоматически в шве записи списка todo.
 *
 * Аддитивна и идемпотентна (`ADD COLUMN IF NOT EXISTS`): `NULL` у существующих
 * сессий = «отметки нет» (legacy).
 */

export const MIGRATION_050_SESSION_COMPLETED_AT = `
-- PROP-154 (Ф3): момент отметки «сессия завершена» (NULL — отметки нет).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS completed_at timestamptz;
-- PROP-154 (Ф3): кто поставил отметку (id пользователя; для баннера резолвится в имя).
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS completed_by text;

COMMENT ON COLUMN sessions.completed_at IS 'PROP-154 (Ф3): момент отметки «сессия завершена» (NULL — отметки нет); видна всем, снимается руками и авто при не-completed todo';
COMMENT ON COLUMN sessions.completed_by IS 'PROP-154 (Ф3): id пользователя, поставившего отметку «завершена» (для баннера «…отметил завершённой <имя>/Вы»); NULL — отметки нет';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_050_NAME = '050_session_completed_at';
