// Черновик политики слоя плагинов (ADR-090/ADR-161): реестр плагинов и
// доверенные реестры в `GET/PUT /api/v2/settings/plugins`.
//
// Чистые функции вынесены из `PluginsSettings.tsx` отдельным швом (ADR-095):
// компонент уже большой, а нормализация списка реестров и сборка тела `PUT`
// тестируются без рендера.

import type { PluginsPolicyPatch, PluginsPolicyValues } from '@/lib/api/synthApi'

/**
 * Список URL реестров из редактора «Доверенные реестры» (textarea):
 * по одному URL в строке; `trim`, пустые строки отбрасываются, дубликаты
 * схлопываются (порядок сохраняется).
 */
export function parseRegistryList(input: readonly string[] | string): string[] {
  const raw = typeof input === 'string' ? input.split(/\r?\n/) : input
  const result: string[] = []
  for (const line of raw) {
    const value = line.trim()
    if (value && !result.includes(value)) result.push(value)
  }
  return result
}

/** Обратное к {@link parseRegistryList}: массив URL → текст textarea (по одному в строке). */
export function formatRegistryList(values: readonly string[] | undefined | null): string {
  return (values ?? []).join('\n')
}

/**
 * Тело `PUT /settings/plugins` из черновика политики.
 *
 * Схема роута (`pluginsSettingsPatchSchema`, `.strict()`) принимает частичный
 * патч секции `plugins` и требует абсолютный `http(s)`-URL для `registry`, а
 * `trustedRegistries` — массив таких URL. Поэтому:
 * - пустое поле реестра **не отправляется** (иначе `400 VALIDATION_ERROR`: пустая
 *   строка не URL) — действует сохранённое значение/дефолт;
 * - строки доверенных реестров нормализуются (trim, без пустых и дублей);
 *   пустой список отправляется как `[]` (явно «доверенных реестров нет»).
 */
export function buildPolicyPatch(policy: PluginsPolicyValues): PluginsPolicyPatch {
  const { registry, trustedRegistries, ...rest } = policy
  const patch: PluginsPolicyPatch = { ...rest }
  const registryValue = (registry ?? '').trim()
  if (registryValue) patch.registry = registryValue
  if (trustedRegistries !== undefined) {
    patch.trustedRegistries = parseRegistryList(trustedRegistries)
  }
  return patch
}
