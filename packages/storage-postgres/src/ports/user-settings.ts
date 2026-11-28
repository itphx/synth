/**
 * PG-реализация порта per-user настроек UI (PROP-154, Ф2; ADR-097).
 *
 * Таблица `user_settings` (миграция 049): `user_id` PK, `settings jsonb`,
 * `created_at`/`updated_at`. Один документ на пользователя — upsert
 * (`INSERT ... ON CONFLICT (user_id) DO UPDATE SET settings=..., updated_at=...`);
 * `created_at` при обновлении не трогается (дефолт `now()` первой вставки).
 * Маппинг строки → `UserSettingsRecord` (`updatedAt` из `updated_at`).
 *
 * Семантика паритетна с файловым (`core: FileUserSettingsStore`) и in-memory
 * реализациями: `get` отсутствующего ключа — `null` (пустой документ не
 * создаётся), `put` — создаёт/обновляет атомарно (один SQL-вызов), `delete` —
 * `boolean`.
 */

import type { StorageContext, UserSettingsDoc, UserSettingsRecord, UserSettingsRepository } from '@itphx/synth-core';
import { jsonbParam } from '../json-param.js';
import type { PortDeps } from './deps.js';

/** Часть `StorageContext`, которой владеет группа «per-user настройки UI». */
export type UserSettingsPorts = Pick<StorageContext, 'userSettings'>;

interface UserSettingsRow {
  user_id: string;
  settings: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

function toRecord(row: UserSettingsRow): UserSettingsRecord {
  return {
    userId: row.user_id,
    settings: (row.settings ?? {}) as UserSettingsDoc,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

/** Порт per-user настроек UI поверх таблицы `user_settings` (миграция 049). */
export class PgUserSettingsRepository implements UserSettingsRepository {
  private readonly _deps: PortDeps;

  constructor(deps: PortDeps) {
    this._deps = deps;
  }

  async get(userId: string): Promise<UserSettingsRecord | null> {
    const rows = await this._deps.connection.query<UserSettingsRow>(
      'SELECT user_id, settings, created_at, updated_at FROM user_settings WHERE user_id = $1 LIMIT 1',
      [userId],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async put(userId: string, doc: UserSettingsDoc): Promise<UserSettingsRecord> {
    // Один запрос: upsert + `RETURNING` (прежде был отдельный `SELECT` — лишний
    // круг до БД и гонка с параллельной записью того же пользователя).
    const rows = await this._deps.connection.query<UserSettingsRow>(
      `INSERT INTO user_settings (user_id, settings, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()
       RETURNING user_id, settings, created_at, updated_at`,
      [userId, jsonbParam(doc)],
    );
    return rows[0] ? toRecord(rows[0]) : { userId, settings: doc, updatedAt: new Date().toISOString() };
  }

  async delete(userId: string): Promise<boolean> {
    const rows = await this._deps.connection.query<{ user_id: string }>(
      'DELETE FROM user_settings WHERE user_id = $1 RETURNING user_id',
      [userId],
    );
    return rows.length > 0;
  }
}

/** Собрать порты группы «per-user настройки UI» (PROP-154, Ф2). */
export function buildUserSettingsPorts(deps: PortDeps): UserSettingsPorts {
  return {
    userSettings: new PgUserSettingsRepository(deps),
  };
}
