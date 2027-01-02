/**
 * Распознавание путей-ссылок в тексте — **browser-safe** (чистые функции, без
 * `node:*` и без zod): общий шов UI (кликабельные пути в сообщениях) и ядра
 * (агрегация «файлов сессии»).
 *
 * Модуль отвечает только на вопрос «похож ли токен на путь к файлу проекта»
 * (эвристика, без обращения к ФС — существование проверяет вызывающий).
 * Markdown/HTML/DOM здесь не разбираются: содержимое явных URL пропускается
 * целиком, а разметку на уровне DOM/рендера обрабатывают вызывающие.
 */
import { fileKind } from '../types/file-kind.js';

/**
 * Совпадение пути-ссылки в тексте. `index`/`end` — позиции в исходном тексте
 * (UTF-16, 0-based, `end` исключительно): `text.slice(index, end) === raw`.
 * Границы совпадения — сам кандидат (без окружающей пунктуации и кавычек),
 * чтобы UI мог обернуть ровно его, а не соседний знак препинания.
 */
export interface PathRefMatch {
  /** Исходный срез текста: например `src/app.ts:12`. */
  raw: string;
  /** Нормализованный путь: без `./`, `:line(:col)` и краевой пунктуации. */
  path: string;
  /** Начало совпадения в исходном тексте (UTF-16, 0-based). */
  index: number;
  /** Конец совпадения в исходном тексте (UTF-16, исключительно). */
  end: number;
}

/** Предельная длина кандидата (защита от «путей» из длинных блобов текста). */
export const MAX_PATH_REF_LENGTH = 400;

/**
 * Хвостовая пунктуация, отрезаемая от кандидата: `.,;:!?)]}'"` (плюс обратная
 * кавычка markdown-кода — иначе `` `src/app.ts` `` не распознался бы вовсе).
 */
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', "'", '"', '`']);

/**
 * Симметричная ведущая пунктуация (парная к хвостовой): `(src/app.ts)`,
 * `[src/app.ts]`, `` `src/app.ts` `` — обрамление пути, а не его часть.
 */
const LEADING_PUNCTUATION = new Set(['(', '[', '{', '<', "'", '"', '`']);

/** Суффикс `:line` / `:line:col` в конце кандидата. */
const LINE_SUFFIX = /:\d+(?::\d+)?$/;

/** Символы, которых в пути проекта быть не может (разметка, пробелы, мусор). */
const FORBIDDEN_CHARS = /[\s[\]<>"'`*|]/;

/** Признаки URL/адреса/почты — такие токены путями не считаются. */
function looksLikeUrlOrAddress(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower.includes('://')) return true;
  if (lower.includes('@')) return true;
  if (lower.startsWith('mailto:')) return true;
  if (lower.startsWith('www')) return true;
  return false;
}

/** Абсолютный путь (POSIX `/…` или диск `C:/…`) либо выход за корень (`..`). */
function isAbsoluteOrParentPath(path: string): boolean {
  if (path.startsWith('/')) return true;
  if (path.startsWith('..')) return true;
  return /^[a-z]:\//i.test(path);
}

/** Отрезает хвостовую пунктуацию (возможно, несколько символов подряд). */
function stripTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(value[end - 1]!)) end--;
  return value.slice(0, end);
}

interface TrimmedCandidate {
  /** Кандидат без краевой пунктуации. */
  value: string;
  /** Смещение начала внутри исходного токена. */
  start: number;
  /** Смещение конца внутри исходного токена (исключительно). */
  end: number;
}

/** Снимает краевую пунктуацию токена и возвращает его границы внутри токена. */
function trimEdges(token: string): TrimmedCandidate | null {
  let start = 0;
  let end = token.length;
  let changed = true;
  while (changed) {
    changed = false;
    while (start < end && LEADING_PUNCTUATION.has(token[start]!)) {
      start++;
      changed = true;
    }
    while (end > start && TRAILING_PUNCTUATION.has(token[end - 1]!)) {
      end--;
      changed = true;
    }
  }
  if (start >= end) return null;
  return { value: token.slice(start, end), start, end };
}

/**
 * Похож ли токен на путь к файлу (эвристика, без обращения к ФС).
 *
 * Токен считается путём, если он без пробелов и либо (а) содержит `/`
 * (`src/app.ts`, `docs/guide`), либо (б) имеет известное файловое расширение
 * по `fileKind` (`README.md`; файл без расширения вроде `Makefile` без `/` —
 * не путь). Отбрасываются URL/адреса/почта (`://`, `mailto:`, `www…`, `@`),
 * абсолютные пути и `..`-выходы, токены с символами разметки и всё длиннее
 * `MAX_PATH_REF_LENGTH`.
 */
export function isFileLikePathToken(token: string): boolean {
  if (!token || token.length > MAX_PATH_REF_LENGTH) return false;
  if (looksLikeUrlOrAddress(token)) return false;
  const normalized = token.replaceAll('\\', '/');
  if (isAbsoluteOrParentPath(normalized)) return false;
  if (FORBIDDEN_CHARS.test(normalized)) return false;
  if (normalized.includes('/')) return true;
  return fileKind(normalized) !== 'binary';
}

/**
 * Нормализовать кандидата в путь проекта; `null` — это не путь.
 *
 * Снимаются краевая пунктуация, суффикс `:line`/`:line:col` и ведущий `./`,
 * обратные слэши нормализуются в `/`. Отклоняются URL/адреса/почта,
 * абсолютные пути (`/…`, `C:/…`) и `..`-выходы за корень, токены с пробелами
 * или разметкой, длиннее `MAX_PATH_REF_LENGTH`, а также всё, что не проходит
 * `isFileLikePathToken`.
 */
export function normalizePathRef(raw: string): string | null {
  if (!raw) return null;
  const trimmedRaw = trimEdges(raw.trim());
  if (!trimmedRaw) return null;
  if (trimmedRaw.value.length > MAX_PATH_REF_LENGTH) return null;
  if (looksLikeUrlOrAddress(trimmedRaw.value)) return null;

  let candidate = trimmedRaw.value.replaceAll('\\', '/');
  while (candidate.startsWith('./')) candidate = candidate.slice(2);
  candidate = stripTrailingPunctuation(candidate);
  candidate = candidate.replace(LINE_SUFFIX, '');
  candidate = stripTrailingPunctuation(candidate);

  if (!candidate || candidate.length > MAX_PATH_REF_LENGTH) return null;
  if (isAbsoluteOrParentPath(candidate)) return null;
  if (!isFileLikePathToken(candidate)) return null;
  return candidate;
}

/**
 * Выделить из текста кандидатов-пути в порядке появления.
 *
 * Токен — непрерывная последовательность не-пробельных символов: пробел рвёт
 * токен, поэтому путь с пробелом не распознаётся. Дубли схлопываются по
 * нормализованному `path` — остаётся первое вхождение. Явные URL/адреса
 * отбрасываются целиком, их содержимое не разбирается.
 */
export function extractPathRefs(text: string): PathRefMatch[] {
  const matches: PathRefMatch[] = [];
  if (!text) return matches;
  const seen = new Set<string>();
  const tokenRe = /\S+/g;
  let token: RegExpExecArray | null = tokenRe.exec(text);
  while (token !== null) {
    const edges = trimEdges(token[0]);
    const path = edges ? normalizePathRef(edges.value) : null;
    if (edges && path !== null && !seen.has(path)) {
      seen.add(path);
      const index = token.index + edges.start;
      const end = token.index + edges.end;
      matches.push({ raw: text.slice(index, end), path, index, end });
    }
    token = tokenRe.exec(text);
  }
  return matches;
}
