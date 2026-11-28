/**
 * Миграция 049_user_settings — per-user настройки UI (PROP-154, Ф2).
 *
 * Зачем: закреплённые сессии / избранные проекты и режим сортировки дерева —
 * per-user (видны конкретному пользователю на любом устройстве), а не свойство
 * объекта и не локальный стор (не синхронизируется между вкладками/машинами).
 * До этого per-user настроек в инстансе не было (`RuntimeSettings` — инстансные).
 *
 * Один документ на пользователя: `user_id` PK, `settings jsonb`
 * (`{pinnedSessions: string[], favoriteProjects: string[], treeSortMode?:
 * 'added'|'alpha'|'updated'}` — порядок списка = порядок отображения).
 * Запись — только сам пользователь (рут проверяет `resolveUserId`); обзор
 * списка — `ADMIN`/`LEAD` (сквозной доступ, инвариант 21: чтение не даёт записи).
 *
 * Аддитивна и идемпотентна (`CREATE TABLE IF NOT EXISTS`): существующие
 * пользователи получают пустой документ по требованию (первый `PUT`).
 */

export const MIGRATION_049_USER_SETTINGS = `
-- PROP-154 (Ф2): per-user настройки UI (порядок списков = порядок отображения).
CREATE TABLE IF NOT EXISTS user_settings (
  user_id    text PRIMARY KEY,
  settings   jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE user_settings IS 'PROP-154 (Ф2): per-user настройки UI (pinnedSessions / favoriteProjects / treeSortMode). Запись — только владелец; обзор — ADMIN/LEAD';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_049_NAME = '049_user_settings';
