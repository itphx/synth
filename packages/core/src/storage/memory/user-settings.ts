/**
 * In-memory реализация порта per-user настроек UI (PROP-154, Ф2).
 *
 * Чистая реализация без модулей ФС: состояние — карта `userId → запись` в
 * памяти процесса. Семантика паритетна с файловым стором (`user-settings-store.ts`):
 * `get` отсутствующего ключа — `null` (пустой документ не создаётся),
 * `put` — создаёт/обновляет и ставит `updatedAt` в момент записи, `delete` —
 * `boolean`. Состояние копируется при записи/чтении (алиасинг списков из
 * вызывающего кода не мутирует стор).
 */

import { nowISO } from '@itphx/synth-shared';
import type { UserSettingsDoc, UserSettingsRecord, UserSettingsRepository } from '../ports/user-settings-repository.js';

/** In-memory карта per-user настроек UI (ключ — `userId`). */
export class MemoryUserSettingsRepository implements UserSettingsRepository {
  private readonly _records = new Map<string, UserSettingsRecord>();

  async get(userId: string): Promise<UserSettingsRecord | null> {
    const record = this._records.get(userId);
    if (!record) return null;
    return { userId: record.userId, settings: cloneDoc(record.settings), updatedAt: record.updatedAt };
  }

  async put(userId: string, doc: UserSettingsDoc): Promise<UserSettingsRecord> {
    const record: UserSettingsRecord = { userId, settings: cloneDoc(doc), updatedAt: nowISO() };
    this._records.set(userId, record);
    return { userId: record.userId, settings: cloneDoc(record.settings), updatedAt: record.updatedAt };
  }

  async delete(userId: string): Promise<boolean> {
    return this._records.delete(userId);
  }
}

function cloneDoc(doc: UserSettingsDoc): UserSettingsDoc {
  return {
    ...(doc.pinnedSessions ? { pinnedSessions: [...doc.pinnedSessions] } : {}),
    ...(doc.favoriteProjects ? { favoriteProjects: [...doc.favoriteProjects] } : {}),
    ...(doc.addonRailPins ? { addonRailPins: doc.addonRailPins.map((pin) => ({ ...pin })) } : {}),
    ...(doc.treeSortMode !== undefined ? { treeSortMode: doc.treeSortMode } : {}),
  };
}