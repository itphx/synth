/**
 * Обфускация секретов и работа с картой плейсхолдеров (ADR-036).
 * Плейсхолдер: ⟦SYNTH_SECRET_N⟧ (юникод-скобки U+27E6/27E7, префикс SYNTH_).
 *
 * PROP-145 (шаг 4a): значение, известное из vault, маскируется **ссылкой** —
 * `refs[плейсхолдер] = { scope, projectId, secretId }`, а не реальным значением
 * в `map`. Значение живёт только в vault и подставляется при деобфускации
 * (`deobfuscateSecrets` с уже разрешёнными значениями). Паттерн-детекты без
 * vault-совпадения идут прежним путём — значение в `map` (legacy).
 */

import type { ObfuscationSecretRef } from '@itphx/synth-shared';

import { detectSecrets } from './secret-detector.js';
import type { SecretPattern } from './secret-pattern-store.js';

/** Одиночный паттерн плейсхолдера (для поиска номера). */
export const PLACEHOLDER_PATTERN = /⟦SYNTH_SECRET_(\d+)⟧/;
/** Глобальный паттерн плейсхолдера (для replace). */
export const PLACEHOLDER_REGEX = /⟦SYNTH_SECRET_(\d+)⟧/g;

/** Следующий свободный номер плейсхолдера: max существующих + 1. */
function _nextPlaceholderIndex(keys: readonly string[]): number {
  let max = 0;
  for (const key of keys) {
    const match = key.match(PLACEHOLDER_PATTERN);
    if (match) {
      const num = parseInt(match[1] ?? '0', 10);
      if (num > max) max = num;
    }
  }
  return max + 1;
}

/** Ссылки описывают одну и ту же запись vault (значение уже замаскировано). */
function _sameRef(a: ObfuscationSecretRef | undefined, b: ObfuscationSecretRef | undefined): boolean {
  if (!a || !b) return false;
  return a.scope === b.scope
    && (a.projectId ?? '') === (b.projectId ?? '')
    && a.secretId === b.secretId;
}

/**
 * Необязательные параметры обфускации.
 *
 * `patterns` — тот же список детекции, что и раньше (override ?? дефолт).
 * `knownSecrets` — значения доступных сессии секретов vault: маскируются даже
 * если паттерн их не ловит (например, произвольный пароль без узнаваемого
 * префикса). `refsByValue` — соответствие «значение → ссылка на запись vault»:
 * по нему решается, писать ссылку в `refs` или значение в `map`.
 * `refs` — уже известные ссылки сессии: нужны, чтобы повторное значение
 * переиспользовало свой плейсхолдер и нумерация не сталкивалась.
 */
export interface ObfuscateOptions {
  patterns?: SecretPattern[];
  knownSecrets?: readonly string[];
  refsByValue?: ReadonlyMap<string, ObfuscationSecretRef>;
  refs?: Readonly<Record<string, ObfuscationSecretRef>>;
}

export interface ObfuscateResult {
  text: string;
  /** Legacy-карта: плейсхолдер → реальное значение (паттерн-детекты). */
  map: Record<string, string>;
  /** PROP-145 шаг 4a: плейсхолдер → ссылка на запись vault. */
  refs: Record<string, ObfuscationSecretRef>;
  found: string[];
}

/** Старый вызов `obfuscateSecrets(text, map, patterns)` — тоже валиден. */
function _normalizeOptions(
  patternsOrOptions?: SecretPattern[] | ObfuscateOptions,
): ObfuscateOptions {
  if (!patternsOrOptions) return {};
  if (Array.isArray(patternsOrOptions)) return { patterns: patternsOrOptions };
  return patternsOrOptions;
}

/**
 * Ищет секреты в тексте и заменяет их на плейсхолдеры.
 *
 * Уже известное значение получает существующий плейсхолдер (из `map` — по
 * значению, из `refs` — по ссылке), новое — `⟦SYNTH_SECRET_{next}⟧`. В `map`
 * попадают только значения без vault-ссылки: значения из vault пишутся
 * ссылкой в `refs` (PROP-145 шаг 4a).
 *
 * Возвращает обновлённый текст, карту, ссылки и список реально заменённых
 * значений (в аудит они идут только маской).
 */
export function obfuscateSecrets(
  text: string,
  map: Record<string, string>,
  patternsOrOptions?: SecretPattern[] | ObfuscateOptions,
): ObfuscateResult {
  const options = _normalizeOptions(patternsOrOptions);
  const knownRefs = options.refs ?? {};
  if (!text) return { text, map: { ...map }, refs: { ...knownRefs }, found: [] };

  const detected = new Set(detectSecrets(text, options.patterns));
  // PROP-145 шаг 4a: значения из vault маскируются даже без совпадения паттерна.
  for (const value of options.knownSecrets ?? []) {
    if (value && value.trim() !== '' && text.includes(value)) detected.add(value);
  }
  const secrets = [...detected].sort((a, b) => b.length - a.length);
  if (secrets.length === 0) return { text, map: { ...map }, refs: { ...knownRefs }, found: [] };

  const newMap = { ...map };
  const newRefs: Record<string, ObfuscationSecretRef> = { ...knownRefs };
  let next = _nextPlaceholderIndex([...Object.keys(newMap), ...Object.keys(newRefs)]);
  let result = text;
  const found: string[] = [];

  const placeholderFor = (secret: string): string | undefined => {
    const byMap = Object.keys(newMap).find((key) => newMap[key] === secret);
    if (byMap) return byMap;
    const ref = options.refsByValue?.get(secret);
    if (!ref) return undefined;
    const byRef = Object.keys(newRefs).find((key) => _sameRef(newRefs[key], ref));
    return byRef;
  };

  for (const secret of secrets) {
    // Секрет уже заменён как часть более длинного секрета (например, Bearer+token).
    if (!result.includes(secret)) continue;

    let placeholder = placeholderFor(secret);
    if (!placeholder) {
      placeholder = `⟦SYNTH_SECRET_${next}⟧`;
      next++;
      const ref = options.refsByValue?.get(secret);
      // Vault-значение: ссылка вместо значения — документ сессии секрета не знает.
      if (ref) newRefs[placeholder] = { ...ref };
      else newMap[placeholder] = secret;
    }

    found.push(secret);
    result = result.split(secret).join(placeholder);
  }

  return { text: result, map: newMap, refs: newRefs, found };
}

/**
 * Заменяет известные плейсхолдеры обратно на значения.
 *
 * Порядок: сначала `map` (legacy-значения), затем `refValues` — значения,
 * разрешённые по `obfuscationRefs` сессии (PROP-145 шаг 4a; разрешение
 * асинхронное и живёт в `ObfuscationMapStore`/кэше значений). Неизвестный
 * плейсхолдер (нет ни в карте, ни среди разрешённых ссылок) остаётся как есть.
 */
export function deobfuscateSecrets(
  text: string,
  map: Record<string, string>,
  refValues?: ReadonlyMap<string, string>,
): string {
  if (!text || (Object.keys(map).length === 0 && !refValues?.size)) return text;

  return text.replace(PLACEHOLDER_REGEX, (match) => {
    const fromMap = map[match];
    if (fromMap !== undefined) return fromMap;
    return refValues?.get(match) ?? match;
  });
}

/**
 * Рекурсивно деобфусцирует строки внутри объектов/массивов
 * (для аргументов инструментов и точек потребления).
 */
export function restoreSecrets(
  input: unknown,
  map: Record<string, string>,
  refValues?: ReadonlyMap<string, string>,
): unknown {
  if (typeof input === 'string') return deobfuscateSecrets(input, map, refValues);
  if (Array.isArray(input)) return input.map((item) => restoreSecrets(item, map, refValues));
  if (input !== null && typeof input === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      result[key] = restoreSecrets(value, map, refValues);
    }
    return result;
  }
  return input;
}
