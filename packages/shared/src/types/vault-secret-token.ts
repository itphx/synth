/**
 * ADR-153 §1: **самодостаточная ссылка на секрет** — токен с адресом внутри.
 *
 * Прежний (legacy) номерной вид `⟦SYNTH_SECRET_N⟧` адреса не несёт: по нему
 * нельзя ни осмысленно сослаться на секрет, ни перенести текст в другую сессию,
 * ни отладить подстановку. Формат v2 несёт адрес записи:
 *
 * ```
 * ⟦SYNTH_SECRET:<target>⟧
 * target := [ <projectId> "/" ] <name> [ ":" <key> ]
 * name   := [A-Za-z0-9][A-Za-z0-9._-]{0,127}
 * key    := [A-Za-z_][A-Za-z0-9_]{0,63}
 * ```
 *
 * Правила (ADR-153):
 *
 * - нет `/` — **инстансный** секрет (`scope: 'instance'`); с `/` — проектный,
 *   проект адресуется **id** (uuid), а не именем: имена проектов не уникальны, а
 *   переименование проекта не должно менять адрес;
 * - `:` справа — конкретный ключ `kv`-секрета (`kind: 'kv'`), значение берётся из
 *   разобранного материала (`parseVaultKvValue`);
 * - литерал `instance/<имя>` — та же инстансная запись, что и `<имя>` без
 *   префикса: обфускатор пишет полную форму (`instance/gitverse-pat`), а руками
 *   набранная короткая форма читается тоже. `instance` не может быть id проекта
 *   (id — uuid), поэтому разбор остаётся однозначным;
 * - юникод-скобки U+27E6/27E7 сохраняются (markdown-эмфазис и code-блоки не
 *   ломаются);
 * - `/` и `:` **исключены** из charset имени — разбор однозначен.
 *
 * Legacy-формат `⟦SYNTH_SECRET_N⟧` отличается одним символом (`_` вместо `:`),
 * этим модулем не разбирается и остаётся **legacy навсегда** (миграция
 * документов сессий не делается): он создаётся только для значений, найденных
 * паттерн-детектом без записи в vault — адресовать их нечем.
 *
 * Модуль browser-safe (без `node:*`): тот же разбор нужен ядру (резолв в точках
 * потребления, чипы в истории) и UI (подсветка/копирование ссылки).
 */

import { VAULT_KV_KEY_PATTERN, VAULT_SECRET_NAME_PATTERN } from './vault-secrets.js';

/** Открывающая часть токена (юникод-скобка U+27E6 + префикс + разделитель). */
export const VAULT_SECRET_TOKEN_PREFIX = '⟦SYNTH_SECRET:';

/** Закрывающая юникод-скобка токена (U+27E7). */
export const VAULT_SECRET_TOKEN_SUFFIX = '⟧';

/**
 * Литерал инстансного скоупа в адресе (`instance/<имя>`).
 *
 * Специальное значение, а не имя проекта: id проекта — uuid, поэтому коллизии
 * «проект с id `instance`» не бывает (ADR-153 §1).
 */
export const VAULT_SECRET_TOKEN_INSTANCE = 'instance';

/**
 * Адрес секрета внутри токена. `projectId: null` — инстансный секрет;
 * `key: null` — весь секрет (для `kv` — материал целиком).
 */
export interface VaultSecretTokenRef {
  /** id проекта для проектного секрета; `null` — инстансный скоуп. */
  projectId: string | null;
  /** Имя записи в скоупе. */
  name: string;
  /** Ключ `kv`-секрета (`kind: 'kv'`); `null` — весь секрет. */
  key: string | null;
}

/** Найденный в тексте токен: сам литерал + разобранный адрес. */
export interface VaultSecretTokenMatch extends VaultSecretTokenRef {
  /** Токен как он записан в тексте (для замены/подсветки). */
  token: string;
}

/** Скомпилированные шаблоны (без флага `g`: `test` не хранит состояние). */
const NAME_RE = new RegExp(VAULT_SECRET_NAME_PATTERN);
const KEY_RE = new RegExp(VAULT_KV_KEY_PATTERN);

/**
 * Идентификатор проекта в адресе. Требовать форму `sec_`/uuid не нужно (ADR-153
 * §1): достаточно, чтобы значение было безопасным сегментом — тот же charset,
 * что у имени. `sec_`-id принимается как есть, uuid — тоже.
 */
const PROJECT_ID_RE = NAME_RE;

/**
 * Глобальный шаблон v2-токена (для `replace`/поиска).
 *
 * Внимание: у глобального регулярного выражения есть состояние (`lastIndex`),
 * поэтому для многократных проходов берите копию (`new RegExp(SOURCE, 'g')`) или
 * готовый {@link findVaultSecretTokens}. Legacy-вид `⟦SYNTH_SECRET_1⟧` этим
 * шаблоном **не** ловится (там `_`, а не `:`).
 */
export const VAULT_SECRET_TOKEN_REGEX = /⟦SYNTH_SECRET:([^⟧]*)⟧/g;

/** Исходник глобального шаблона (для независимых копий). */
const VAULT_SECRET_TOKEN_SOURCE = VAULT_SECRET_TOKEN_REGEX.source;

/**
 * Разбирает адрес без обёртки токена (`instance/gitverse-pat`, `proj/kv:KEY`).
 * Невалидный адрес — `null` (исключения наружу не бросаются: вход приходит из
 * текста модели).
 */
export function parseVaultSecretTarget(target: string): VaultSecretTokenRef | null {
  if (typeof target !== 'string') return null;
  const text = target.trim();
  if (text === '') return null;

  // Первый `/` делит адрес на «проект» и «имя:ключ»; в имени `/` запрещён, так
  // что позиция однозначна.
  const slash = text.indexOf('/');
  const projectPart = slash === -1 ? '' : text.slice(0, slash);
  const rest = slash === -1 ? text : text.slice(slash + 1);
  if (rest === '') return null;

  let projectId: string | null = null;
  if (slash !== -1) {
    if (projectPart === VAULT_SECRET_TOKEN_INSTANCE) {
      projectId = null;
    } else if (PROJECT_ID_RE.test(projectPart)) {
      projectId = projectPart;
    } else {
      return null;
    }
  }

  // Ключ `kv` — после первого `:`; в имени `:` запрещён, поэтому позиция однозначна.
  const colon = rest.indexOf(':');
  const name = colon === -1 ? rest : rest.slice(0, colon);
  const key = colon === -1 ? null : rest.slice(colon + 1);

  if (!NAME_RE.test(name)) return null;
  if (key !== null && !KEY_RE.test(key)) return null;

  return { projectId, name, key };
}

/**
 * Разбирает **полный** токен (`⟦SYNTH_SECRET:instance/gitverse-pat⟧`).
 * `null` — не токен v2 (в т.ч. legacy-номерной вид) либо адрес невалиден.
 */
export function parseVaultSecretToken(token: string): VaultSecretTokenRef | null {
  if (typeof token !== 'string') return null;
  const text = token.trim();
  if (!text.startsWith(VAULT_SECRET_TOKEN_PREFIX)) return null;
  if (!text.endsWith(VAULT_SECRET_TOKEN_SUFFIX)) return null;
  const inner = text.slice(VAULT_SECRET_TOKEN_PREFIX.length, -VAULT_SECRET_TOKEN_SUFFIX.length);
  // `⟧` внутри адреса недопустим: иначе токен разбирался бы неоднозначно.
  if (inner.includes('⟧')) return null;
  return parseVaultSecretTarget(inner);
}

/** Строка является v2-токеном с валидным адресом (legacy-вид — `false`). */
export function isVaultSecretToken(value: unknown): value is string {
  return typeof value === 'string' && parseVaultSecretToken(value) !== null;
}

/**
 * Собирает токен из адреса (единственное место формата — здесь).
 *
 * Инстансный секрет форматируется полной формой `instance/<имя>`: адрес
 * самодостаточен и не зависит от того, помнит ли читатель про скоуп по
 * умолчанию. Короткая форма (`<имя>`) при разборе равнозначна.
 *
 * Невалидный адрес — исключение: собрать заведомо нечитаемую ссылку хуже, чем
 * упасть на ошибке программиста (вход приходит из кода, а не от модели).
 */
export function formatVaultSecretToken(ref: {
  projectId?: string | null;
  name: string;
  key?: string | null;
}): string {
  const name = typeof ref?.name === 'string' ? ref.name.trim() : '';
  if (!NAME_RE.test(name)) throw new Error(`Недопустимое имя секрета в ссылке: ${name}`);

  const projectId = (ref.projectId ?? '').trim();
  let scopePart = VAULT_SECRET_TOKEN_INSTANCE;
  if (projectId !== '' && projectId !== VAULT_SECRET_TOKEN_INSTANCE) {
    if (!PROJECT_ID_RE.test(projectId)) {
      throw new Error(`Недопустимый id проекта в ссылке: ${projectId}`);
    }
    scopePart = projectId;
  }

  const key = ref.key ?? null;
  if (key !== null && !KEY_RE.test(key)) {
    throw new Error(`Недопустимый ключ секрета в ссылке: ${key}`);
  }

  const target = `${scopePart}/${name}${key === null ? '' : `:${key}`}`;
  return `${VAULT_SECRET_TOKEN_PREFIX}${target}${VAULT_SECRET_TOKEN_SUFFIX}`;
}

/**
 * Все v2-токены в тексте (в порядке появления), с разобранным адресом.
 * Невалидные по адресу литералы пропускаются, legacy-номерные — не находятся.
 */
export function findVaultSecretTokens(text: string): VaultSecretTokenMatch[] {
  if (typeof text !== 'string' || text === '') return [];
  const re = new RegExp(VAULT_SECRET_TOKEN_SOURCE, 'g');
  const found: VaultSecretTokenMatch[] = [];
  for (const match of text.matchAll(re)) {
    const token = match[0];
    const address = parseVaultSecretToken(token);
    if (!address) continue;
    found.push({ token, ...address });
  }
  return found;
}
