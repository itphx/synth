/**
 * Путевые хелперы ФС-роутов (`/api/v2/fs/*`): лексический и реальный
 * контейнмент (симлинки), резолв от базы, разбор `Range` и ETag.
 *
 * Вынесено из `fs.ts` (ADR-095: `fs.ts` на потолке размера) без изменения
 * поведения — чистые функции и бросок `FsError` для хелперов резолва.
 */
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import type { FsError } from '@itphx/synth-shared';
import { FsErrorCode } from '@itphx/synth-shared';
import { checkPath } from '../../engine/security/protected-paths.js';
import type { ProtectedPathsPolicy } from '../../engine/security/protected-paths.js';
import { isInsideReal } from '../../engine/tools/path-utils.js';

/** Брошенный FsError — для хелперов резолва (ловится `fsErrorResponse`). */
export function fsError(code: string, error: string): FsError {
  return { error, code: code as FsErrorCode };
}

/** Резолвит путь относительно root и проверяет, что результат внутри root. */
export function resolveSafe(root: string, p: string): string | null {
  const full = resolve(root, p || '');
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (full !== root && !full.startsWith(prefix)) return null;
  return full;
}

/** true, если `abs` лежит внутри `root` (сам root включительно). */
export function isInsideRoot(root: string, abs: string): boolean {
  return abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Резолв запрошенного пути: абсолютный — как есть, относительный — от `root`. */
export function resolveAgainstRoot(root: string, p: string): string {
  const trimmed = (p || '').trim();
  if (!trimmed) return root;
  return isAbsolute(trimmed) ? normalize(trimmed) : resolve(root, trimmed);
}

/** true, если путь запрещён политикой защищённых путей (`checkPath` → deny). */
export function isPathDenied(abs: string, cwd: string, policy: ProtectedPathsPolicy): boolean {
  return checkPath(abs, cwd, policy).action === 'deny';
}

/**
 * Разобранный диапазон байтов (`Range: bytes=…`).
 *
 * - `none` — заголовка нет/он неразборчив → сервер отдаёт файл целиком (200);
 * - `range` — диапазон в границах файла → `206 Partial Content`;
 * - `unsatisfiable` — диапазон за пределами файла → `416`.
 */
export type ByteRange =
  | { kind: 'none' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * Разобрать заголовок `Range: bytes=…`.
 *
 * Поддерживаются `bytes=start-end`, `bytes=start-` (до конца файла) и
 * `bytes=-suffix` (последние N байт). Неразборчивый заголовок (в т.ч.
 * несколько диапазонов через запятую) игнорируется — файл отдаётся целиком.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange {
  if (!header) return { kind: 'none' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: 'none' };
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (startRaw === '' && endRaw === '') return { kind: 'none' };
  if (size === 0) return { kind: 'unsatisfiable' };

  if (startRaw === '') {
    // `bytes=-suffix` — последние N байт файла.
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'none' };
    return { kind: 'range', start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isFinite(start)) return { kind: 'none' };
  if (start >= size) return { kind: 'unsatisfiable' };
  if (endRaw === '') return { kind: 'range', start, end: size - 1 };

  const end = Number(endRaw);
  if (!Number.isFinite(end)) return { kind: 'none' };
  if (end < start) return { kind: 'none' };
  return { kind: 'range', start, end: Math.min(end, size - 1) };
}

/** ETag файла — по размеру и времени модификации (содержимое не хешируем). */
export function fileEtag(size: number, mtimeMs: number): string {
  return `"${size}-${Math.floor(mtimeMs)}"`;
}

/**
 * Совпадение `If-None-Match` с вычисленным ETag (без учёта префикса `W/`).
 * `*` — совпадает с любым текущим представлением.
 */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const tags = header.split(',').map((t) => t.trim()).filter((t) => t !== '');
  if (tags.includes('*')) return true;
  const strip = (t: string): string => (t.startsWith('W/') ? t.slice(2) : t);
  const target = strip(etag);
  return tags.some((t) => strip(t) === target);
}

/**
 * ADR-075 (managed): безопасный путь внутри workspace проекта (backend-семантика):
 * ведущие `/` срезаются, traversal за пределы workspace → `PATH_TRAVERSAL`.
 */
export function resolveSafeInWorkspace(workspace: string, requestedPath: string): string {
  const normalizedRequest = normalize(requestedPath).replace(/^[/\\]+/, '');
  const fullPath = resolve(workspace, normalizedRequest);

  const rel = relative(workspace, fullPath);
  if (rel.startsWith('..') || rel.startsWith(`${sep}..`)) {
    throw fsError(FsErrorCode.PATH_TRAVERSAL, 'Попытка выхода за пределы workspace');
  }
  return fullPath;
}

/** Плоский (standalone/legacy) резолв: текущий core-контракт — только внутри root. */
export function resolveSafeInRoot(root: string, requestedPath: string): string {
  const full = resolveSafe(root, requestedPath);
  if (!full) throw fsError('FORBIDDEN', 'Доступ запрещён');
  return full;
}

/**
 * Containment с учётом симлинков: после лексической проверки путь не должен
 * вести за пределы базы через симлинк (иначе `link -> /etc` внутри workspace
 * обходил бы каталог). Неразрешимый путь — fail-closed (как выход за пределы).
 */
export function assertRealContained(base: string, fullPath: string, projectAware: boolean): void {
  if (isInsideReal(base, fullPath)) return;
  if (projectAware) throw fsError(FsErrorCode.PATH_TRAVERSAL, 'Попытка выхода за пределы workspace');
  throw fsError('FORBIDDEN', 'Доступ запрещён');
}

/** Резолв пути от базы: project-aware (workspace проекта) либо плоский root. */
export function resolveRequestedPath(base: string, requestedPath: string, projectAware: boolean): string {
  const full = projectAware
    ? resolveSafeInWorkspace(base, requestedPath)
    : resolveSafeInRoot(base, requestedPath);
  assertRealContained(base, full, projectAware);
  return full;
}
