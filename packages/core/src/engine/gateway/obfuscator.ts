/**
 * Обфускация секретов и работа с картой плейсхолдеров (ADR-036, ADR-153).
 *
 * Два формата плейсхолдера:
 *
 * - **v2** (ADR-153 §1) — `⟦SYNTH_SECRET:<проект>/<имя>[:<ключ>]⟧`: адрес записи
 *   vault внутри токена, поэтому ссылка самодостаточна (работает в дочерних
 *   сессиях, форках и после копирования текста). Пишется для значения, у
 *   которого есть запись vault (`refsByValue`);
 * - **legacy** — `⟦SYNTH_SECRET_N⟧`: номер, значение лежит в
 *   `Session.obfuscationMap`. Создаётся только для значений, найденных
 *   паттерн-детектом **без** записи в vault (адресовать их нечем) и для
 *   vault-значений, у которых по какой-то причине не нашлось имени записи
 *   (обратная совместимость вызовов без каталога имён). Читается бессрочно.
 *
 * PROP-145 (шаг 4a): значение, известное из vault, маскируется **ссылкой** —
 * в `refs` попадает `{ scope, projectId, secretId }`, а не реальное значение.
 * Значение живёт только в vault и подставляется при деобфускации
 * (`deobfuscateSecrets` с уже разрешёнными значениями).
 */

import { formatVaultSecretToken, parseVaultSecretToken, type ObfuscationSecretRef } from '@itphx/synth-shared';

import { detectSecrets } from './secret-detector.js';
import type { SecretPattern } from './secret-pattern-store.js';

/** Одиночный паттерн legacy-плейсхолдера (для поиска номера). */
export const PLACEHOLDER_PATTERN = /⟦SYNTH_SECRET_(\d+)⟧/;
/** Глобальный паттерн legacy-плейсхолдера (для replace). */
export const PLACEHOLDER_REGEX = /⟦SYNTH_SECRET_(\d+)⟧/g;

/**
 * Любой токен в тексте: legacy-номерной либо v2-адресный.
 *
 * Один проход по тексту вместо последовательных `replace` — подставленное
 * значение не может быть повторно обработано как токен.
 */
const ANY_SECRET_TOKEN_REGEX = /⟦SYNTH_SECRET(?::[^⟧]*|_\d+)⟧/g;

/**
 * Значение → адрес записи vault (ADR-153 §2).
 *
 * `name` — имя записи: из него собирается v2-токен. Поле **необязательное**:
 * без имени (вызов без каталога имён) значение маскируется прежним номерным
 * путём со ссылкой в `refs` — обратная совместимость и отсутствие утечки
 * (значение всё равно остаётся в vault, а не в документе сессии).
 */
export type ObfuscationValueRef = ObfuscationSecretRef & { name?: string };

/** Следующий свободный номер legacy-плейсхолдера: max существующих + 1. */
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
 * v2-токен для значения с vault-ссылкой; `null` — имени нет/оно невалидно
 * (тогда остаётся legacy-номерной путь).
 */
function _addressOf(valueRef: ObfuscationValueRef | undefined): string | null {
  if (!valueRef) return null;
  const name = typeof valueRef.name === 'string' ? valueRef.name.trim() : '';
  if (name === '') return null;
  try {
    return formatVaultSecretToken({
      projectId: valueRef.scope === 'project' ? (valueRef.projectId ?? null) : null,
      name,
    });
  } catch {
    // Невалидное имя (импорт, ручная правка хранилища) — не повод падать на
    // обфускации: значение всё равно маскируется, ссылка пишется номером.
    return null;
  }
}

/**
 * Необязательные параметры обфускации.
 *
 * `patterns` — тот же список детекции, что и раньше (override ?? дефолт).
 * `knownSecrets` — значения доступных сессии секретов vault: маскируются даже
 * если паттерн их не ловит (например, произвольный пароль без узнаваемого
 * префикса). `refsByValue` — соответствие «значение → адрес записи vault»
 * (`ссылка + имя`): по нему решается, писать v2-токен, номерной плейсхолдер или
 * значение в `map`. `refs` — уже известные ссылки сессии (ключ — плейсхолдер
 * либо готовый v2-токен): нужны, чтобы повторное значение переиспользовало
 * свой токен.
 */
export interface ObfuscateOptions {
  patterns?: SecretPattern[];
  knownSecrets?: readonly string[];
  refsByValue?: ReadonlyMap<string, ObfuscationValueRef>;
  refs?: Readonly<Record<string, ObfuscationSecretRef>>;
}

export interface ObfuscateResult {
  text: string;
  /** Legacy-карта: плейсхолдер → реальное значение (паттерн-детекты). */
  map: Record<string, string>;
  /** PROP-145 шаг 4a: плейсхолдер (номер либо v2-токен) → ссылка на запись vault. */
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
 * Ищет секреты в тексте и заменяет их на токены.
 *
 * Уже известное значение получает существующий токен (из `map` — по значению,
 * из `refs` — по ссылке или по готовому v2-токену). Новое значение:
 *
 * - есть ссылка **и имя** записи → v2-токен `⟦SYNTH_SECRET:<проект>/<имя>⟧`
 *   (ADR-153 §2); ключом `refs` становится сам токен — он остаётся индексом для
 *   GC и переименования;
 * - ссылки/имени нет → `⟦SYNTH_SECRET_{next}⟧`; значение уходит в `map` только
 *   если записи vault у него нет вовсе (иначе — ссылка в `refs`, PROP-145 4a).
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
    // ADR-153 §2: тот же секрет → тот же v2-токен (дедупликация по адресу).
    const address = _addressOf(ref);
    if (address && address in newRefs) return address;
    const byRef = Object.keys(newRefs).find((key) => _sameRef(newRefs[key], ref));
    return byRef;
  };

  for (const secret of secrets) {
    // Секрет уже заменён как часть более длинного секрета (например, Bearer+token).
    if (!result.includes(secret)) continue;

    let placeholder = placeholderFor(secret);
    if (!placeholder) {
      const ref = options.refsByValue?.get(secret);
      const address = _addressOf(ref);
      if (address && ref) {
        // v2: адрес самодостаточен и не тратит номер (гонки нумерации нет).
        placeholder = address;
        // Форма **сохранённой** ссылки не меняется (ADR-153 §2): в документе
        // сессии только скоуп/проект/id записи — имени там нет, оно уже в
        // ключе-токене.
        newRefs[address] = { scope: ref.scope, projectId: ref.projectId, secretId: ref.secretId };
      } else {
        placeholder = `⟦SYNTH_SECRET_${next}⟧`;
        next++;
        // Vault-значение: ссылка вместо значения — документ сессии секрета не знает.
        if (ref) newRefs[placeholder] = { scope: ref.scope, projectId: ref.projectId, secretId: ref.secretId };
        else newMap[placeholder] = secret;
      }
    }

    found.push(secret);
    result = result.split(secret).join(placeholder);
  }

  return { text: result, map: newMap, refs: newRefs, found };
}

/** Итог деобфускации: текст и v2-токены, для которых значение не нашлось. */
export interface DeobfuscateResult {
  text: string;
  /**
   * v2-токены, которые остались в тексте (значение не разрешилось). Именно они
   * включают fail-closed в точке потребления (ADR-153 §4): вызывающий слой
   * обязан не исполнять инструмент. Legacy-номера сюда не попадают — у них
   * значение есть всегда (`obfuscationMap`).
   */
  unresolvedTokens: string[];
}

/**
 * Подставляет значения вместо токенов (legacy-номера и v2-адреса) и сообщает
 * о неразрешённых v2-токенах.
 *
 * Порядок для legacy: `map` (значение карты) → `refValues` (разрешённая ссылка).
 * Для v2 — `refValues` по ключу-токену. Неизвестный токен остаётся как есть:
 * текст не портится, а решение «что делать» принимает вызывающий слой
 * (`SECRET_UNRESOLVED` в точке потребления).
 */
export function deobfuscateSecretTokens(
  text: string,
  map: Record<string, string>,
  refValues?: ReadonlyMap<string, string>,
): DeobfuscateResult {
  const unresolvedTokens: string[] = [];
  if (!text) return { text, unresolvedTokens };

  const restored = text.replace(ANY_SECRET_TOKEN_REGEX, (match) => {
    const fromMap = map[match];
    if (fromMap !== undefined) return fromMap;
    const fromRefs = refValues?.get(match);
    if (fromRefs !== undefined) return fromRefs;
    // v2-адрес без значения — fail-closed кандидат; legacy-номер просто остаётся.
    if (parseVaultSecretToken(match) !== null && !unresolvedTokens.includes(match)) {
      unresolvedTokens.push(match);
    }
    return match;
  });

  return { text: restored, unresolvedTokens };
}

/**
 * Заменяет известные токены обратно на значения (совместимая форма:
 * только текст). Неразрешённые v2-токены остаются в тексте — за fail-closed
 * отвечает `deobfuscateSecretTokens` (см. `ObfuscationMapStore`).
 */
export function deobfuscateSecrets(
  text: string,
  map: Record<string, string>,
  refValues?: ReadonlyMap<string, string>,
): string {
  // Быстрый выход: в тексте нет ни одного токена — регулярку не гоняем
  // (деобфускация вызывается на каждый вывод/аргумент инструмента).
  if (!text || !text.includes('⟦SYNTH_SECRET')) return text;
  return deobfuscateSecretTokens(text, map, refValues).text;
}

/** Итог рекурсивной деобфускации аргументов. */
export interface RestoreResult {
  value: unknown;
  unresolvedTokens: string[];
}

/**
 * Рекурсивная деобфускация строк внутри объектов/массивов с отчётом о
 * неразрешённых v2-токенах (для аргументов инструментов и MCP-вызовов).
 */
export function restoreSecretTokens(
  input: unknown,
  map: Record<string, string>,
  refValues?: ReadonlyMap<string, string>,
): RestoreResult {
  const unresolvedTokens: string[] = [];
  const collect = (tokens: readonly string[]): void => {
    for (const token of tokens) {
      if (!unresolvedTokens.includes(token)) unresolvedTokens.push(token);
    }
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const result = deobfuscateSecretTokens(node, map, refValues);
      collect(result.unresolvedTokens);
      return result.text;
    }
    if (Array.isArray(node)) return node.map((item) => walk(item));
    if (node !== null && typeof node === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) {
        result[key] = walk(value);
      }
      return result;
    }
    return node;
  };

  return { value: walk(input), unresolvedTokens };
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
  return restoreSecretTokens(input, map, refValues).value;
}

/**
 * Все v2-токены внутри значения (строка/массив/объект), в порядке появления и
 * без повторов: по ним точка потребления заранее разрешает значения
 * (`obfuscationRefs` → адрес → права → `reveal`).
 */
export function collectSecretTokens(input: unknown): string[] {
  const tokens: string[] = [];
  const add = (text: string): void => {
    for (const match of text.matchAll(new RegExp(ANY_SECRET_TOKEN_REGEX.source, 'g'))) {
      const token = match[0];
      if (parseVaultSecretToken(token) === null) continue;
      if (!tokens.includes(token)) tokens.push(token);
    }
  };

  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      add(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        // Ключи объекта тоже могут нести токен (например, имя переменной env).
        add(key);
        walk(value);
      }
    }
  };

  walk(input);
  return tokens;
}

/** Итог замены токенов: новое значение (copy-on-write) и число замен. */
export interface RewriteSecretTokensResult {
  /** Значение с переписанными токенами; неизменённые узлы — те же объекты. */
  value: unknown;
  /** Сколько вхождений токенов реально переписано (для отчёта/лимитов). */
  replaced: number;
}

/**
 * Заменяет известные токены на другие (ADR-153 §5–6): переименование секрета и
 * перенос сессии переписывают адрес внутри плейсхолдера, а не значение.
 *
 * Замены — явная карта `старый токен → новый токен`: адрес нового токена
 * собирает вызывающий (`formatVaultSecretToken` — единственное место формата),
 * потому что только он знает, в каком проекте теперь живёт запись.
 *
 * Обход — как у {@link collectSecretTokens}: строки внутри массивов/объектов
 * (значения), **не** ключи объектов — переименование ключа сломало бы форму
 * документа. Замена — `split`/`join`, а не регулярка: токены содержат
 * юникод-скобки, экранировать их незачем.
 *
 * Идемпотентность: пара `from → from` пропускается, поэтому повторный проход по
 * уже переписанному сообщению ничего не меняет.
 */
export function rewriteSecretTokens(
  input: unknown,
  replacements: ReadonlyMap<string, string>,
): RewriteSecretTokensResult {
  const pairs = [...replacements].filter(([from, to]) => from !== '' && from !== to);
  if (pairs.length === 0) return { value: input, replaced: 0 };

  let replaced = 0;

  const rewriteText = (text: string): string => {
    if (!text.includes('⟦SYNTH_SECRET')) return text;
    let out = text;
    for (const [from, to] of pairs) {
      const parts = out.split(from);
      if (parts.length === 1) continue;
      replaced += parts.length - 1;
      out = parts.join(to);
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const next = rewriteText(node);
      return next === node ? node : next;
    }
    if (Array.isArray(node)) {
      let changed = false;
      const out = node.map((item) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : node;
    }
    if (node !== null && typeof node === 'object') {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) {
        const next = walk(value);
        if (next !== value) changed = true;
        out[key] = next;
      }
      return changed ? out : node;
    }
    return node;
  };

  const value = walk(input);
  return { value, replaced };
}
