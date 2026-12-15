/**
 * ADR-090: адрес npm-реестра плагинов — единственная точка нормализации и
 * проверки (используется конфигом, установщиком и резолвером источника).
 *
 * Модуль browser-safe (только чистые функции): его читают shared-схемы
 * конфигурации и ядро.
 */

/** Реестр npm по умолчанию (прежнее жёстко зашитое значение `sources.ts`). */
export const DEFAULT_PLUGIN_REGISTRY = 'https://registry.npmjs.org';

/**
 * Доверенные реестры плагинов по умолчанию: наш npm-реестр Gitea
 * (нормализованный адрес — без завершающего слэша). Плагины из этих реестров
 * получают trust-уровень `trusted` (ADR-161).
 */
export const DEFAULT_PLUGIN_TRUSTED_REGISTRIES: readonly string[] = [
  'https://git.itphx.ru/api/packages/itphx/npm',
];

/**
 * Проверить, что строка — абсолютный `http(s)`-URL реестра.
 *
 * Пустая строка и относительные ссылки отклоняются; схему `https:` дополнительно
 * требует сетевой слой (`sources.ts` — fail-closed по `http:`).
 */
export function isValidPluginRegistryUrl(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Нормализовать URL реестра для хранения и сравнения:
 * - `trim`;
 * - без завершающего слэша (корень `https://host/` → `https://host`);
 * - хост в нижнем регистре (это делает `URL`);
 * - без `#hash`/`?query` (реестр — базовый адрес, не ссылка с параметрами).
 *
 * Невалидный URL не бросает: возвращается `trim` без завершающих слэшей —
 * проверка валидности отдельная (`isValidPluginRegistryUrl`), а сравнение всё
 * равно канонично для распознанных адресов.
 */
export function normalizePluginRegistry(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    parsed.search = '';
    let value = parsed.toString();
    while (value.endsWith('/')) value = value.slice(0, -1);
    return value;
  } catch {
    let value = trimmed;
    while (value.endsWith('/')) value = value.slice(0, -1);
    return value;
  }
}
