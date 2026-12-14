/**
 * Теги фактов памяти (ADR-160, ось `tags` — S5/S12).
 *
 * Теги — **отдельная ось retrieval**: «о чём» факт, а не «кому» и не «где».
 * Они не управляют видимостью и не дают приоритет в блоке фактов; влияют
 * только на фильтр `search` и boost в recall (совпал тег с темой хода —
 * факт поднимается выше).
 *
 * Формат тега — только ASCII, канонически в нижнем регистре:
 * `^[a-z0-9][a-z0-9._-]*$`, не длиннее 32 символов, не больше
 * `settings.tags.max` тегов на факт (S5, решения по открытым вопросам ADR-160).
 */
import { tokenize } from './scoring.js';

/** Шаблон нормализованного тега. */
export const TAG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
/** Максимальная длина тега (символы). */
export const MAX_TAG_LENGTH = 32;
/** Дефолтный лимит тегов на факт (совпадает с `settings.tags.max`). */
export const DEFAULT_TAG_MAX = 8;
/** Надбавка к скору recall за совпадение тега с темой хода. */
export const TAG_BOOST = 0.2;

/** Результат нормализации набора тегов. */
export interface NormalizeTagsResult {
  /** Валидные уникальные нормализованные теги (в порядке первого появления). */
  tags: string[];
  /** Невалидные (формат/длина) и превышающие лимит значения (в исходном виде). */
  invalid: string[];
}

/** Нормализованный тег валиден? (ожидается уже lowercase/trim). */
export function isValidTag(tag: string): boolean {
  if (tag.length === 0 || tag.length > MAX_TAG_LENGTH) return false;
  return TAG_PATTERN.test(tag);
}

/**
 * Нормализовать теги: `trim`, нижний регистр, проверка формата и длины,
 * дедупликация с сохранением порядка, лимит `max`.
 *
 * Превышение лимита считается ошибкой валидации (тег попадает в `invalid`):
 * молча отбрасывать теги нельзя — модель должна знать, что запись не та.
 * Дубликаты валидных тегов не ошибка: они просто схлопываются.
 */
export function normalizeTags(input: unknown, max: number = DEFAULT_TAG_MAX): NormalizeTagsResult {
  if (input === undefined || input === null) return { tags: [], invalid: [] };
  const rawList: unknown[] = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? [input]
      : [input];
  const tags: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  const limit = Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : DEFAULT_TAG_MAX;
  for (const raw of rawList) {
    if (typeof raw !== 'string') {
      invalid.push(String(raw));
      continue;
    }
    const tag = raw.trim().toLowerCase();
    if (!isValidTag(tag)) {
      invalid.push(raw);
      continue;
    }
    if (seen.has(tag)) continue;
    seen.add(tag);
    if (tags.length >= limit) {
      invalid.push(raw);
      continue;
    }
    tags.push(tag);
  }
  return { tags, invalid };
}

/**
 * Совпадает ли тег с темой хода (токенами запроса).
 *
 * Совпадение — точное с токеном запроса либо с одним из сегментов составного
 * тега (`deploy-fleet` → `deploy`, `fleet`): теги пишутся ASCII-словами через
 * разделители, а запрос — обычным текстом.
 */
export function tagMatchesQuery(tag: string, queryTokens: ReadonlySet<string>): boolean {
  if (queryTokens.has(tag)) return true;
  const parts = tag.split(/[._-]+/).filter((part) => part.length > 0);
  return parts.some((part) => queryTokens.has(part));
}

/**
 * Boost тегов для recall: `TAG_BOOST`, если хотя бы один тег факта совпал с
 * темой хода, иначе `0`.
 */
export function tagBoost(tags: readonly string[] | undefined, query: string): number {
  if (!tags || tags.length === 0) return 0;
  const queryTokens = new Set(tokenize(query));
  if (queryTokens.size === 0) return 0;
  return tags.some((tag) => tagMatchesQuery(tag, queryTokens)) ? TAG_BOOST : 0;
}

/**
 * Итоговый балл recall с учётом boost тегов: `min(1, score + boost)`.
 *
 * Теги не отменяют keyword-скоринг — только поднимают совпавший факт (S12).
 */
export function boostedScore(
  score: number,
  tags: readonly string[] | undefined,
  query: string,
): number {
  const total = score + tagBoost(tags, query);
  return Math.min(1, Math.max(0, total));
}
