/**
 * ADR-160: подстановка плейсхолдеров `{{tool:<local>}}` в текстах блоков
 * плагинов (provenance `plugin:<name>`).
 *
 * Плагин не знает свой namespace в `ToolRegistry`, поэтому в тексте блока
 * (например, инструкции по работе с памятью) имена тулов пишутся локальными
 * плейсхолдерами `{{tool:<local>}}`. Хост заменяет их на полное имя
 * (`pluginToolFullName`), если локальное имя есть в списке тулов плагина.
 *
 * Fail-closed: если после замены остался хоть один `{{tool:…}}`
 * (неизвестное/неразрешённое имя), возвращается `content: null` и список
 * неразрешённых имён — блок не должен попасть в промпт с сырым плейсхолдером.
 */
import { pluginToolFullName } from '@itphx/synth-shared';

/** Результат подстановки плейсхолдеров инструментов плагина. */
export interface PluginToolPlaceholdersResult {
  /** Текст после подстановки; `null` — есть неразрешённые плейсхолдеры. */
  content: string | null;
  /** Неразрешённые локальные имена (порядок первого появления, без дублей). */
  unresolved: string[];
}

/** Плейсхолдер инструмента плагина: `{{tool:<local>}}`. */
const TOOL_PLACEHOLDER_RE = /\{\{tool:([^{}]*)\}\}/g;

/**
 * Заменяет `{{tool:<local>}}` на полное имя тула плагина.
 *
 * @param content текст блока
 * @param pluginName имя плагина (из provenance `plugin:<name>`)
 * @param localTools локальные имена тулов плагина (без namespace)
 */
export function substitutePluginToolPlaceholders(
  content: string,
  pluginName: string,
  localTools: readonly string[],
): PluginToolPlaceholdersResult {
  const known = new Set(localTools);
  const unresolved: string[] = [];
  const seen = new Set<string>();
  const replaced = content.replace(TOOL_PLACEHOLDER_RE, (match, local: string) => {
    if (known.has(local)) return pluginToolFullName(pluginName, local);
    if (!seen.has(local)) {
      seen.add(local);
      unresolved.push(local);
    }
    return match;
  });
  if (unresolved.length > 0) return { content: null, unresolved };
  return { content: replaced, unresolved: [] };
}
