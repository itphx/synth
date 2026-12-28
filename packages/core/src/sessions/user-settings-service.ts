/**
 * Сервис per-user настроек UI (PROP-154, Ф2).
 *
 * Тонкий доменный слой над портом `UserSettingsRepository`:
 * - чтение с дефолтами (нет записи — пустой документ с `treeSortMode:'updated'`,
 *   **не сохраняется**; legacy-запись без поля — тот же дефолт при отдаче);
 * - запись мержем поверх существующего документа с нормализацией
 *   (списки — только массивы строк, дубликаты обрезаются, потолок 500;
 *   `treeSortMode` — только enum, иначе поле не пишется);
 *   **валидация тела — на HTTP-границе** (`server/routes/user-settings.ts`:
 *   `wireToDoc` отдаёт 400 на невалидное поле, а не молча его глотает);
 * - toggle закреплённой сессии / избранного проекта (добавление в конец
 *   списка / удаление по id, порядок = порядок отображения);
 * - событие `user_settings.updated` в **личный канал** пользователя после
 *   мутации (пишет сервис; кто публикует — решает владелец через опцию
 *   `publishUserEvent`, шина не тянется в порт хранения).
 *
 * Права сервис НЕ проверяет (рут проверяет только «сам пользователь» —
 * `resolveUserId`; списки `pin`/`favorite` принимают любой id, фильтрация
 * видимости — на стороне чтения UI, не здесь).
 */

import { PACK_UI_PANEL_ID_REGEX, packNameSchema } from '@itphx/synth-shared';
import type { AddonRailPin, AddonRailPinSide, UserSettingsDoc, UserSettingsRepository } from '../storage/ports/user-settings-repository.js';
import { USER_SETTINGS_DEFAULT_TREE_SORT_MODE, USER_SETTINGS_LIST_MAX } from '../storage/ports/user-settings-repository.js';

/** Полный документ с применёнными дефолтами (форма отдачи наружу). */
export type UserSettingsView = Required<
  Pick<UserSettingsDoc, 'pinnedSessions' | 'favoriteProjects' | 'addonRailPins'>
> &
  Pick<UserSettingsDoc, 'treeSortMode'>;

export interface UserSettingsServiceOptions {
  userSettings: UserSettingsRepository;
  /**
   * Публикация `user_settings.updated` в личный канал пользователя
   * (канал = userId; инстансный канал не используется — чужим дерево не
   * перестраивается). Не задан — событие не публикуется (тесты/контур без шины).
   */
  publishUserEvent?: (userId: string, event: string, payload: unknown) => void | Promise<void>;
}

const EMPTY_DOC: UserSettingsDoc = { pinnedSessions: [], favoriteProjects: [], addonRailPins: [], treeSortMode: 'updated' };

/** Нормализация списка строк: только строки, без дубликатов (порядок сохранён), потолок 500. `undefined` — значение невалидно (не массив) → поле не пишется. */
function normalizeList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    if (seen.has(item)) continue;
    seen.add(item);
    if (out.length >= USER_SETTINGS_LIST_MAX) break;
    out.push(item);
  }
  return out;
}

function normalizeTreeSortMode(value: unknown): UserSettingsDoc['treeSortMode'] {
  if (value === 'added' || value === 'alpha' || value === 'updated') return value;
  return undefined;
}

function isAddonRailPinSide(value: unknown): value is AddonRailPinSide {
  return value === 'left' || value === 'right' || value === 'none';
}

/**
 * Нормализация закреплений панелей аддонов (ADR-166 §3): только валидные
 * записи (`pack` — имя пака, `panel` — kebab-case id панели, `side` — enum),
 * дедупликация по `pack+panel` (первая запись побеждает), порядок сохранён,
 * потолок 500. `undefined` — значение невалидно (не массив) → поле не пишется.
 */
export function normalizeAddonRailPins(value: unknown): AddonRailPin[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AddonRailPin[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    const pack = candidate.pack;
    const panel = candidate.panel;
    const side = candidate.side;
    if (typeof pack !== 'string' || !packNameSchema.safeParse(pack).success) continue;
    if (typeof panel !== 'string' || !PACK_UI_PANEL_ID_REGEX.test(panel)) continue;
    if (!isAddonRailPinSide(side)) continue;
    const key = `${pack}\u0000${panel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= USER_SETTINGS_LIST_MAX) break;
    out.push({ pack, panel, side });
  }
  return out;
}

/** Дефолты для отдачи: отсутствующие поля — пустые списки / 'updated'. */
function withDefaults(doc: UserSettingsDoc): UserSettingsView {
  return {
    pinnedSessions: normalizeList(doc.pinnedSessions) ?? [],
    favoriteProjects: normalizeList(doc.favoriteProjects) ?? [],
    addonRailPins: normalizeAddonRailPins(doc.addonRailPins) ?? [],
    treeSortMode: normalizeTreeSortMode(doc.treeSortMode) ?? USER_SETTINGS_DEFAULT_TREE_SORT_MODE,
  };
}

export class UserSettingsService {
  private readonly _repo: UserSettingsRepository;
  private readonly _publish?: (userId: string, event: string, payload: unknown) => void | Promise<void>;

  constructor(options: UserSettingsServiceOptions) {
    this._repo = options.userSettings;
    this._publish = options.publishUserEvent;
  }

  /**
   * Чтение настроек пользователя. Записи нет — пустой документ с дефолтами
   * (`treeSortMode:'updated'`); **не сохраняется**. Legacy-запись без
   * `treeSortMode` отдаёт дефолт (поле в сторе не трогается).
   */
  async getUserSettings(userId: string): Promise<UserSettingsView> {
    const record = await this._repo.get(userId);
    return withDefaults(record?.settings ?? EMPTY_DOC);
  }

  /**
   * Запись мержем поверх существующего документа (или пустого). Валидацию
   * тела делает HTTP-граница (`wireToDoc` → 400); здесь только нормализация
   * валидных значений. После записи публикуется `user_settings.updated` в
   * личный канал пользователя.
   */
  async putUserSettings(userId: string, patch: Partial<UserSettingsDoc>): Promise<UserSettingsView> {
    // PROP-154 (Ф2): PUT — **замена** списков (отсутствующий список в теле → пустой,
    // не «сохранить старый»). `treeSortMode`: валидный enum пишется, невалидный —
    // отбрасывается (остаётся прежний/дефолт). База — существующий документ или {}.
    const base = (await this._repo.get(userId))?.settings ?? {};
    const next: UserSettingsDoc = { ...base };
    next.pinnedSessions = normalizeList(patch.pinnedSessions) ?? [];
    next.favoriteProjects = normalizeList(patch.favoriteProjects) ?? [];
    // ADR-166 §3: пины рейки — отсутствие поля в патче список не меняет;
    // семантику замены задаёт HTTP-граница (`wireToDoc`: отсутствующее поле → []).
    if (patch.addonRailPins !== undefined) {
      next.addonRailPins = normalizeAddonRailPins(patch.addonRailPins) ?? [];
    }
    if (patch.treeSortMode !== undefined) {
      const mode = normalizeTreeSortMode(patch.treeSortMode);
      if (mode !== undefined) next.treeSortMode = mode;
    }
    await this._repo.put(userId, next);
    const view = withDefaults(next);
    await this._publish?.(userId, 'user_settings.updated', { user_id: userId, settings: view });
    return view;
  }

  /**
   * Закрепить/снять закрепление сессии. `pinned:true` — id в конец списка
   * (один раз, дубликат обрезается); `pinned:false` — удалить по id.
   * Порядок = порядок отображения. Потолок 500.
   */
  async togglePinnedSession(userId: string, sessionId: string, pinned: boolean): Promise<UserSettingsView> {
    return this._toggleList(userId, 'pinnedSessions', sessionId, pinned);
  }

  /**
   * Добавить/убрать проект в «Избранное». `favorite:true` — id в конец списка
   * (один раз); `favorite:false` — удалить по id. Потолок 500.
   */
  async toggleFavoriteProject(userId: string, projectId: string, favorite: boolean): Promise<UserSettingsView> {
    return this._toggleList(userId, 'favoriteProjects', projectId, favorite);
  }

  private async _toggleList(
    userId: string,
    key: 'pinnedSessions' | 'favoriteProjects',
    id: string,
    add: boolean,
  ): Promise<UserSettingsView> {
    const record = await this._repo.get(userId);
    const base: UserSettingsDoc = record?.settings ?? {};
    const list = normalizeList(base[key]) ?? [];
    const next: UserSettingsDoc = { ...base, [key]: list };
    if (add) {
      if (!list.includes(id)) {
        if (list.length >= USER_SETTINGS_LIST_MAX) list.pop();
        list.push(id);
      }
    } else {
      let i = list.indexOf(id);
      while (i !== -1) {
        list.splice(i, 1);
        i = list.indexOf(id);
      }
    }
    await this._repo.put(userId, next);
    const view = withDefaults(next);
    await this._publish?.(userId, 'user_settings.updated', { user_id: userId, settings: view });
    return view;
  }
}