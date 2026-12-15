/**
 * ADR-090 (WP-F) / ADR-160 (Ф5, S6): настройки плагина —
 * чтение (`facade.getSettings`) **и запись** (`writePluginSettings`, API/UI).
 *
 * Источник — **запись своего плагина** в `plugins.json`
 * (`PluginLayout.settingsPath`): `plugins[<имя плагина>].settings`
 * (`PluginRuntimeOverride`, ADR-090). Имя плагина задаёт хост (из активации),
 * а не плагин: настройки чужого плагина не видны.
 *
 * Запись — атомарная (tmp → rename, ADR-005) и read-modify-write: сохраняются
 * записи **других** плагинов и поле `enabled` этого плагина. Файл меньше
 * читается на каждый вызов `getSettings`, поэтому изменения видны без рестарта.
 *
 * **Персистентность `enabled` владельца** (ADR-090): та же запись
 * `plugins[<имя плагина>].enabled` — запрет активации на старте
 * (`PluginRuntime.activateInstalled` пропускает плагин с `enabled === false`).
 * `enabled` живёт **рядом** с `settings`, а не внутри них: схема настроек
 * плагина (`provides.settings`, `validateSettingsValue`) его не видит и не может
 * отвергнуть/перезаписать. Писатели (`writePluginSettings`/`writePluginEnabled`)
 * оба читаются-изменяют-пишут и сохраняют чужое поле.
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { AsyncLock, atomicWrite, PLUGIN_SETTINGS_FILE_VERSION } from '@itphx/synth-shared';
import type { PluginRuntimeOverride, PluginSettingsFile } from '@itphx/synth-shared';

import type { PluginSettingsReader } from './activation.js';

/** Параметры ридера настроек плагинов. */
export interface PluginSettingsReaderOptions {
  /** Путь к файлу `plugins.json` (`PluginLayout.settingsPath`). */
  path: string;
}

/** Параметры чтения флага `enabled` плагина (`plugins.json`). */
export interface PluginEnabledReaderOptions {
  /** Путь к файлу `plugins.json` (`PluginLayout.settingsPath`). */
  path: string;
}

/** Параметры записи флага `enabled` плагина (`plugins.json`). */
export interface WritePluginEnabledOptions {
  /** Путь к файлу `plugins.json` (`PluginLayout.settingsPath`). */
  path: string;
  /** Имя плагина (запись `plugins[<имя>]`). */
  plugin: string;
  /** Новое значение флага (`false` — плагин выключен владельцем). */
  enabled: boolean;
}

/** Параметры записи настроек плагина. */
export interface WritePluginSettingsOptions {
  /** Путь к файлу `plugins.json` (`PluginLayout.settingsPath`). */
  path: string;
  /** Имя плагина (запись `plugins[<имя>]`). */
  plugin: string;
  /** Новый объект настроек (заменяет `settings` записи целиком). */
  settings: Record<string, unknown>;
}

/**
 * Собрать ридер настроек плагинов по файлу `plugins.json`.
 *
 * Любая ошибка (нет файла, битый JSON, неожиданная структура) — **пустые
 * настройки** (`{}`), а не исключение: сервис настроек не должен ломать
 * активацию плагина.
 */
export function createPluginSettingsReader(
  options: PluginSettingsReaderOptions,
): PluginSettingsReader {
  return (plugin: string): Record<string, unknown> => {
    let raw: string;
    try {
      raw = readFileSync(options.path, 'utf-8');
    } catch {
      return {};
    }
    let parsed: PluginSettingsFile;
    try {
      parsed = JSON.parse(raw) as PluginSettingsFile;
    } catch {
      return {};
    }
    const settings = parsed?.plugins?.[plugin]?.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return {};
    }
    // Копия + заморозка: плагин не может изменить снимок чужого вызова.
    return Object.freeze({ ...settings });
  };
}

/**
 * Прочитать флаг `enabled` плагина из `plugins.json` (ADR-090).
 *
 * **Включён по умолчанию:** отсутствие файла/записи/поля, битый JSON или
 * неожиданная структура — `true` (как у нового установленного плагина).
 * Выключен только явный `enabled: false` (решение владельца).
 *
 * Функция синхронная (как `createPluginSettingsReader`): файл маленький,
 * читается на каждую проверку при старт-активации.
 */
export function readPluginEnabled(
  options: PluginEnabledReaderOptions & { plugin: string },
): boolean {
  let raw: string;
  try {
    raw = readFileSync(options.path, 'utf-8');
  } catch {
    return true;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (!isRecord(parsed) || !isRecord(parsed.plugins)) return true;
  const entry = parsed.plugins[options.plugin];
  if (!isRecord(entry)) return true;
  return entry.enabled !== false;
}

/** Блокировки записи по пути файла (сериализация read-modify-write в процессе). */
const writeLocks = new Map<string, AsyncLock>();

function lockFor(path: string): AsyncLock {
  let lock = writeLocks.get(path);
  if (!lock) {
    lock = new AsyncLock();
    writeLocks.set(path, lock);
  }
  return lock;
}

/** Обычный объект (не массив, не null). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Прочитать текущий `plugins.json` (нет файла/битый/неожиданная структура —
 * пустой файл с текущей версией формата).
 */
async function readSettingsFile(path: string): Promise<PluginSettingsFile> {
  const empty: PluginSettingsFile = { version: PLUGIN_SETTINGS_FILE_VERSION, plugins: {} };
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch {
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!isRecord(parsed) || !isRecord(parsed.plugins)) return empty;
  const plugins: Record<string, PluginRuntimeOverride> = {};
  for (const [name, entry] of Object.entries(parsed.plugins)) {
    if (!isRecord(entry)) continue;
    const normalized: PluginRuntimeOverride = {};
    if (typeof entry.enabled === 'boolean') normalized.enabled = entry.enabled;
    if (isRecord(entry.settings)) normalized.settings = entry.settings;
    plugins[name] = normalized;
  }
  return {
    version:
      typeof parsed.version === 'number' && Number.isInteger(parsed.version)
        ? parsed.version
        : PLUGIN_SETTINGS_FILE_VERSION,
    plugins,
  };
}

/**
 * Записать настройки плагина в `plugins.json` (ADR-160 Ф5, S6).
 *
 * - чтение-изменение-запись: сохраняет записи других плагинов и поле
 *   `enabled` этого плагина; создаёт запись плагина при отсутствии;
 * - атомарная запись tmp → rename (ADR-005): читатель видит либо старый, либо
 *   новый файл целиком, tmp-файл после записи не остаётся;
 * - файл не существует — создаётся (`{ version: 1, plugins: {} }`);
 * - возвращает записанный объект настроек.
 */
export async function writePluginSettings(
  options: WritePluginSettingsOptions,
): Promise<Record<string, unknown>> {
  const lock = lockFor(options.path);
  await lock.acquire();
  try {
    const file = await readSettingsFile(options.path);
    const current = file.plugins[options.plugin] ?? {};
    // Копия значения: вызывающий не может изменить записанный снимок.
    const settings: Record<string, unknown> = { ...options.settings };
    file.plugins[options.plugin] = { ...current, settings };
    await persistSettingsFile(options.path, file);
    return settings;
  } finally {
    lock.release();
  }
}

/**
 * Записать флаг `enabled` плагина в `plugins.json` (ADR-090, персистентность
 * включения/выключения).
 *
 * - read-modify-write: настройки плагина (`settings`) и записи других
 *   плагинов сохраняются; запись плагина создаётся при отсутствии;
 * - атомарная запись tmp → rename (ADR-005), файл не существует — создаётся;
 * - возвращает записанное значение флага.
 */
export async function writePluginEnabled(
  options: WritePluginEnabledOptions,
): Promise<boolean> {
  const lock = lockFor(options.path);
  await lock.acquire();
  try {
    const file = await readSettingsFile(options.path);
    const current = file.plugins[options.plugin] ?? {};
    file.plugins[options.plugin] = { ...current, enabled: options.enabled };
    await persistSettingsFile(options.path, file);
    return options.enabled;
  } finally {
    lock.release();
  }
}

/** Атомарно записать файл `plugins.json` (каталог создаётся при отсутствии). */
async function persistSettingsFile(path: string, file: PluginSettingsFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await atomicWrite(
    (p, d) => writeFile(p, d, 'utf-8'),
    (o, n) => rename(o, n),
    path,
    JSON.stringify(file, null, 2),
  );
}
