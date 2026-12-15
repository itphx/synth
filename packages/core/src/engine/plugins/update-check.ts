/**
 * ADR-090: обнаружение доступных обновлений npm-плагинов (`outdated`).
 *
 * Вынесено из установщика отдельным швом (как `deploy.ts`): чтение реестра
 * версий — **только чтение**, без записи в lock/раскладку и без аудита.
 *
 * Правила:
 * - обходятся записи lock с `source === 'npm'` (у `local`/`url`/`deploy` нет
 *   реестра версий — они в результат не входят);
 * - реестр — `entry.registry` → `plugins.registry` → дефолтный
 *   (`DEFAULT_PLUGIN_REGISTRY`), адрес нормализуется;
 * - доступная версия — `dist-tags.latest`, иначе старшая по `compareVersions`
 *   среди версий пакета (не-semver ключи `versions` отбрасываются);
 * - `available` — только если кандидат **строго больше** установленной
 *   (`compareVersions`), иначе `null` (откат молча не предлагается);
 * - сбой сети/реестра по одному плагину не роняет вызов: `available: null` и
 *   `error` (текст без секретов: в адресе реестра нет креденшелов, он
 *   нормализован без query/hash).
 */
import { compareVersions, normalizePluginRegistry, parseSemver } from '@itphx/synth-shared';
import type { PluginLockEntry, PluginOutdatedItem } from '@itphx/synth-shared';

import type { NpmPackument, PluginSourceContext } from './sources.js';
import { fetchNpmPackument } from './sources.js';

/** Параметры обнаружения обновлений (`PluginInstaller.outdated`). */
export interface PluginOutdatedOptions {
  /** Инъекция сети/лимитов источника (тесты, CLI); по умолчанию — `egressFetch`. */
  sourceContext?: PluginSourceContext;
}

/** Вход обнаружения обновлений (записи lock + реестр из конфига). */
export interface FindOutdatedPluginsInput {
  /** Записи lock (порядок результата — по имени плагина). */
  entries: readonly PluginLockEntry[];
  /** Реестр по умолчанию из конфига (`plugins.registry`). */
  defaultRegistry?: string;
  /** Инъекция сети/лимитов/логгера источника. */
  sourceContext?: PluginSourceContext;
}

/**
 * Доступная версия из packument npm: `dist-tags.latest`, иначе старшая по
 * `compareVersions` (не-semver ключи `versions` отбрасываются — реестр может
 * содержать служебные метки).
 */
export function latestAvailableVersion(packument: NpmPackument): string | undefined {
  const latest = packument.distTags.latest;
  if (latest) return latest;
  let best: string | undefined;
  for (const version of Object.keys(packument.versions)) {
    if (!parseSemver(version)) continue;
    if (best === undefined || compareVersions(version, best) > 0) best = version;
  }
  return best;
}

/**
 * Найти доступные обновления npm-плагинов (ADR-090).
 *
 * Список детерминирован (по имени плагина); ошибка одного плагина попадает в
 * его `error` и не прерывает обход остальных.
 */
export async function findOutdatedPlugins(
  input: FindOutdatedPluginsInput,
): Promise<PluginOutdatedItem[]> {
  const entries = [...input.entries].sort((a, b) => a.name.localeCompare(b.name));
  const result: PluginOutdatedItem[] = [];
  for (const entry of entries) {
    // Реестр версий есть только у npm-источника.
    if (entry.source !== 'npm') continue;
    const registry =
      normalizePluginRegistry(entry.registry ?? input.defaultRegistry ?? '') || undefined;
    const base = {
      name: entry.name,
      current: entry.version,
      ...(registry ? { registry } : {}),
    };
    const identifier = entry.identifier?.trim();
    if (!identifier) {
      result.push({
        ...base,
        available: null,
        error: 'в записи lock плагина нет npm-пакета (identifier) — доступную версию не узнать',
      });
      continue;
    }
    try {
      const packument = await fetchNpmPackument(identifier, {
        ...(registry ? { registry } : {}),
        ctx: input.sourceContext ?? {},
      });
      const candidate = latestAvailableVersion(packument);
      if (!candidate) {
        result.push({
          name: entry.name,
          current: entry.version,
          available: null,
          registry: packument.registry,
          error: 'в ответе реестра нет версий пакета',
        });
        continue;
      }
      result.push({
        name: entry.name,
        current: entry.version,
        available: compareVersions(candidate, entry.version) > 0 ? candidate : null,
        registry: packument.registry,
      });
    } catch (err) {
      result.push({
        ...base,
        available: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}
