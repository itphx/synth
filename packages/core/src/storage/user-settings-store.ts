/**
 * Файловая реализация порта per-user настроек UI (PROP-154, Ф2; ADR-005).
 *
 * Раскладка: `{dataDir}/user-settings/<userId>.json` — один документ на
 * пользователя (ключ — `userId`, не путь сессии/проекта). Каталог создаётся
 * **только при записи** (`mkdir -p` в `put`); чтение отсутствующего файла —
 * `null` (нет настроек), каталог при чтении не создаётся.
 *
 * Запись атомарная: временный файл `.tmp.<uuid>` рядом с целевым → `rename()`
 * (тот же примитив, что у `JsonStore`/`FileStore`); оборванная запись не
 * оставляет битый документ — `get` читает `null` и вызывающий перезапишет.
 * `updatedAt` ставится в момент записи (не из тела документа).
 *
 * `userId` валидируется (нет `..`/`\`/`/`) — защита от path traversal: ключ
 * приходит из `resolveUserId` рута, но стор не доверяет и границе.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, nowISO } from '@itphx/synth-shared';
import type { UserSettingsDoc, UserSettingsRecord, UserSettingsRepository } from './ports/user-settings-repository.js';

export interface UserSettingsStoreConfig {
  /** Каталог данных инстанса (`storage.dataDir`); не глобальный, из конструктора. */
  dataDir: string;
}

interface SerializedUserSettingsRecord {
  user_id: string;
  settings: UserSettingsDoc;
  updated_at: string;
}

function filePath(dataDir: string, userId: string): string {
  validateUserId(userId);
  return join(dataDir, 'user-settings', `${userId}.json`);
}

function validateUserId(userId: string): void {
  if (userId.includes('..') || userId.includes('\\') || userId.includes('/')) {
    throw new Error(`Недопустимый userId: ${userId}`);
  }
}

/** Файловый стор per-user настроек UI (`{dataDir}/user-settings/<userId>.json`). */
export class FileUserSettingsStore implements UserSettingsRepository {
  private readonly _dataDir: string;

  constructor(config: UserSettingsStoreConfig) {
    this._dataDir = config.dataDir;
  }

  async get(userId: string): Promise<UserSettingsRecord | null> {
    try {
      const data = await readFile(filePath(this._dataDir, userId), 'utf-8');
      const parsed = JSON.parse(data) as SerializedUserSettingsRecord;
      if (!parsed?.user_id) return null;
      return { userId: parsed.user_id, settings: parsed.settings ?? {}, updatedAt: parsed.updated_at };
    } catch {
      return null;
    }
  }

  async put(userId: string, doc: UserSettingsDoc): Promise<UserSettingsRecord> {
    const path = filePath(this._dataDir, userId);
    // Каталог — только при записи (чтение отсутствующего файла не создаёт его).
    await mkdir(join(this._dataDir, 'user-settings'), { recursive: true });
    const record: UserSettingsRecord = { userId, settings: doc, updatedAt: nowISO() };
    const data = JSON.stringify({ user_id: userId, settings: doc, updated_at: record.updatedAt }, null, 2);
    try {
      await atomicWrite((p, d) => writeFile(p, d, 'utf-8'), (o, n) => rename(o, n), path, data);
    } catch {
      throw new Error(`Не удалось записать настройки пользователя ${userId}`);
    }
    return record;
  }

  async delete(userId: string): Promise<boolean> {
    const path = filePath(this._dataDir, userId);
    try {
      await unlink(path);
      return true;
    } catch {
      return false;
    }
  }
}