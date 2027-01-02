/**
 * ADR-126 §2: `@file` — файл из рабочего каталога проекта/сессии.
 *
 * Семантика (решение владельца): `@file` больше **НЕ вклеивает содержимое
 * файла** в промпт. Валидное `@`-упоминание файла даёт в тексте сообщения
 * просто **путь относительно рабочего каталога** (без `@`, POSIX-разделители);
 * агент сам решает, читать ли файл через тул. Невалидное упоминание не ломает
 * приём промпта: текст остаётся как есть, причина попадает в `invalid`
 * (диагностика; 400 роут больше не отвечает).
 *
 * Кандидаты — **все** `@`-упоминания парсера (`parseInput(text).mentions`), в
 * том числе `kind: 'agent'`: вид — лишь эвристика по форме (`@Makefile` без `/`
 * и `.` парсер считает агентом), а файл может называться как угодно.
 *
 * Валидно: `workspace` задан, `id` лексически внутри workspace
 * (`resolveInDir`) и это существующий обычный файл (`stat`). Содержимое файла
 * **не читается** — лимитов размера/бинаря нет. Замена — справа налево (span'ы
 * не съезжают); хвостовая пунктуация (`.`, `,`, `)` и т.п.), не входящая в
 * нормализованный `id`, сохраняется в тексте.
 *
 * Сниппеты (`#`), секреты (`&`) и команды (`/`) сюда не входят: вызывающий
 * передаёт только агентскую часть и раскрывает их отдельно.
 */

import { stat } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { parseInput } from './parser.js';
import { resolveInDir } from '../commands/template.js';

export interface InvalidFileMention {
  /** Исходный `@path` (без префикса). */
  path: string;
  /** Машинная причина: `no_workspace` | `outside` | `not_found` | `not_file` | `read_error`. */
  reason: string;
}

export interface FileMentionsResult {
  /** Текст с заменёнными валидными `@`-упоминаниями на относительные POSIX-пути. */
  text: string;
  /** Валидные пути (относительные POSIX, без `./`), дедуплицированы, в порядке появления. */
  files: string[];
  /** Невалидные упоминания — только диагностика, текст не меняется. */
  invalid: InvalidFileMention[];
}

/** Замена токена `@…` на путь (только `@` + `id`, без хвостовой пунктуации). */
interface MentionReplacement {
  start: number;
  end: number;
  value: string;
}

/**
 * Разрешает `@file`-упоминания: валидные заменяет на относительный путь,
 * невалидные — только в `invalid`.
 *
 * Файлы разрешаются только внутри `workspace` (лексический контейнмент через
 * `resolveInDir`); проверяется существование и обычный файл (`stat`), но не
 * читается содержимое.
 */
export async function resolveFileMentions(
  text: string,
  workspace: string | undefined,
): Promise<FileMentionsResult> {
  const mentions = parseInput(text).mentions;
  if (mentions.length === 0) return { text, files: [], invalid: [] };

  const files: string[] = [];
  const invalid: InvalidFileMention[] = [];
  const seenInvalid = new Set<string>();
  const replacements: MentionReplacement[] = [];
  const base = workspace ? resolve(workspace) : null;

  for (const mention of mentions) {
    const rel = mention.id;
    if (!rel) continue;

    if (!workspace || !base) {
      pushInvalid(invalid, seenInvalid, rel, 'no_workspace');
      continue;
    }
    const target = resolveInDir(base, rel);
    if (!target) {
      pushInvalid(invalid, seenInvalid, rel, 'outside');
      continue;
    }
    let info;
    try {
      info = await stat(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const reason = code === 'ENOENT' || code === 'ENOTDIR' ? 'not_found' : 'read_error';
      pushInvalid(invalid, seenInvalid, rel, reason);
      continue;
    }
    if (!info.isFile()) {
      pushInvalid(invalid, seenInvalid, rel, 'not_file');
      continue;
    }
    const normalized = relative(base, target).split(sep).join('/');
    if (!files.includes(normalized)) files.push(normalized);
    // Меняем только `@id` (хвостовая пунктуация в span парсера — после `id`,
    // её сохраняем как есть).
    const end = Math.min(mention.span.start + 1 + rel.length, mention.span.end);
    replacements.push({ start: mention.span.start, end, value: normalized });
  }

  if (replacements.length === 0) return { text, files, invalid };

  // Справа налево — индексы span'ов не съезжают.
  let result = text;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    result =
      result.slice(0, replacement.start) +
      replacement.value +
      result.slice(replacement.end);
  }
  return { text: result, files, invalid };
}

/** Добавляет невалидное упоминание (дедуп по исходному `path`). */
function pushInvalid(
  invalid: InvalidFileMention[],
  seen: Set<string>,
  path: string,
  reason: string,
): void {
  if (seen.has(path)) return;
  seen.add(path);
  invalid.push({ path, reason });
}
