/**
 * Порт per-user настроек UI (PROP-154, Ф2).
 *
 * Один документ на пользователя: закреплённые сессии (`pinnedSessions`),
 * избранные проекты (`favoriteProjects`) и общий режим сортировки дерева
 * (`treeSortMode`). Порядок списка = порядок отображения (добавление в конец;
 * drag&drop — не в объёме). Права: чтение/запись — только сам пользователь
 * (рут проверяет `resolveUserId`); `ADMIN`/`LEAD` сквозного обзора не получают —
 * per-user это личное (инвариант 21: право чтения не расширяет запись).
 *
 * Реализации: файловая (`storage/user-settings-store.ts`, ADR-005 — атомарная
 * запись tmp→rename), in-memory (`storage/memory/user-settings.ts`) и драйвер
 * PostgreSQL (`@itphx/synth-storage-postgres`, таблица `user_settings`,
 * миграция 049).
 */

/** Документ per-user настроек UI. */
export interface UserSettingsDoc {
  /** Закреплённые сессии (порядок = порядок отображения, id один раз). */
  pinnedSessions?: string[];
  /** Избранные проекты (порядок = порядок отображения, id один раз). */
  favoriteProjects?: string[];
  /** Общий режим сортировки дерева (активные/«Избранное»/«Архив»). */
  treeSortMode?: 'added' | 'alpha' | 'updated';
}

/** Запись стора: документ + метка последней записи. */
export interface UserSettingsRecord {
  userId: string;
  settings: UserSettingsDoc;
  /** Момент последней записи (ставится реализацией при `put`). */
  updatedAt: string;
}

/** Порт per-user настроек UI (ключ — `userId`). */
export interface UserSettingsRepository {
  /** Чтение записи; нет файла/строки — `null` (пустой документ не создаётся). */
  get(userId: string): Promise<UserSettingsRecord | null>;
  /**
   * Атомарная запись (tmp→rename, ADR-005): создаёт или обновляет документ.
   * `updatedAt` ставится реализацией в момент записи.
   */
  put(userId: string, doc: UserSettingsDoc): Promise<UserSettingsRecord>;
  /** Удаление записи (нет записи — `false`). */
  delete(userId: string): Promise<boolean>;
}

/** Потолок списка закреплённых/избранных (защита от раздувания документа). */
export const USER_SETTINGS_LIST_MAX = 500;

/** Дефолтный режим сортировки дерева (legacy-записи без поля — «по обновлению»). */
export const USER_SETTINGS_DEFAULT_TREE_SORT_MODE: UserSettingsDoc['treeSortMode'] = 'updated';