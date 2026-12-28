/**
 * Порт per-user настроек UI (PROP-154, Ф2).
 *
 * Один документ на пользователя: закреплённые сессии (`pinnedSessions`),
 * избранные проекты (`favoriteProjects`), закрепления панелей аддонов на
 * рейках (`addonRailPins`, ADR-166 §3) и общий режим сортировки дерева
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

/** Сторона рейки панелей, за которую закреплена панель аддона (ADR-166 §3). */
export type AddonRailPinSide = 'left' | 'right' | 'none';

/**
 * Закрепление панели аддона на рейке (ADR-166 §3): только ключи
 * `pack`/`panel`/`side` — кнопка резолвится по реестру паков, удалённый
 * аддон/панель исчезает из рейки сам. Дефолт для панели без записи — `left`
 * (в документе хранится только явное закрепление).
 */
export interface AddonRailPin {
  /** Имя пака (как в реестре установок). */
  pack: string;
  /** id панели из `provides.ui.panels[]`. */
  panel: string;
  /** Сторона рейки (`none` — явно откреплена). */
  side: AddonRailPinSide;
}

/** Документ per-user настроек UI. */
export interface UserSettingsDoc {
  /** Закреплённые сессии (порядок = порядок отображения, id один раз). */
  pinnedSessions?: string[];
  /** Избранные проекты (порядок = порядок отображения, id один раз). */
  favoriteProjects?: string[];
  /** Закрепления панелей аддонов на рейках (порядок = порядок отображения, `pack+panel` один раз). */
  addonRailPins?: AddonRailPin[];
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