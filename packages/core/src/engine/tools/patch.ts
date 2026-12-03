import { dirname } from 'node:path';
import { z } from 'zod';
import { ToolCapability } from '@itphx/synth-shared';
import type { ToolContext, ToolDefinition, ToolResult } from '@itphx/synth-shared';
import { resolvePath, validateInputPath, isLexicallyInside, toolRoots, pathEscapesWorkspaceResult } from './path-utils.js';
import { deobfuscateText } from './obfuscation.js';
import { isAborted, abortedResult } from './abort.js';
import { MAX_TOOL_FILE_BYTES } from './file-limits.js';
import { generateUnifiedDiff } from './fs-write.js';
import { detectLineEndings, fromLfView, toLfView } from './line-endings.js';
import { withFileLocks } from './file-lock.js';
// ADR-153 §5: секретный режим записи — файл со значением секрета пишется
// `0600`, дифф/содержимое не попадают в результат/метаданные тула.
import { isSecretFileWrite, writeFileViaPort } from './secret-file.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
// PROP-135 (Ф2): пат — целиком в контуре исполнения (в split-топологии рабочий
// каталог живёт на исполнителе, а не в control plane).
import { resolveExecutionPort } from '../../execution/tool-port.js';
import { escapesWorkspace, FS_UNAVAILABLE_TEXT } from '../../execution/fs-perimeter.js';
import { fsCall, statOrNull } from '../../execution/fs-tool-call.js';
import {
  isExecutionFsUnavailableError,
  type ExecutionFs,
} from '../../execution/ports/index.js';

/** Лимит правок за один вызов (защита от «мегапатча» в один tool_call). */
export const MAX_PATCH_EDITS = 50;
/**
 * Предел размера файла для атомарной мультифайловой правки: оригиналы держим
 * в памяти для отката, поэтому «разумный» объём обязателен. Общий предел
 * файловых тулов — `MAX_TOOL_FILE_BYTES` (`tools/file-limits.ts`).
 */
export const MAX_PATCH_FILE_BYTES = MAX_TOOL_FILE_BYTES;

/**
 * Операции патча.
 *
 * - `update` — замена точного текста (операция по умолчанию; старые вызовы
 *   без `op` остаются валидными);
 * - `add` — создание нового файла;
 * - `delete` — удаление существующего файла;
 * - `rename` — перемещение/переименование файла внутри периметра.
 */
export const PATCH_OPS = ['update', 'add', 'delete', 'rename'] as const;
export type PatchOp = (typeof PATCH_OPS)[number];

/**
 * Схема одной правки — дискриминируемое объединение по `op`.
 *
 * Старый вызов (`{file_path, old_string, new_string, replace_all?}`) без поля
 * `op` остаётся валидным: у варианта `update` дискриминатор необязателен
 * (`z.literal('update').optional()`), а перед разбором аргументов отсутствующий
 * `op` дополняется значением `update` (`normalizePatchArgs`).
 */
const patchEditSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('update').optional(),
    file_path: z.string().min(1).describe('Path to the file to patch (absolute or relative to the working directory)'),
    old_string: z.string().min(1).describe('Exact text to replace; must be unique unless replace_all is set'),
    new_string: z.string().describe('Replacement text'),
    replace_all: z.boolean().optional().default(false).describe('Replace all occurrences (default: false)'),
  }),
  z.object({
    op: z.literal('add'),
    file_path: z.string().min(1).describe('Path of the file to create (must not exist)'),
    content: z.string().describe('Full content of the new file'),
  }),
  z.object({
    op: z.literal('delete'),
    file_path: z.string().min(1).describe('Path of the file to delete (must exist)'),
  }),
  z.object({
    op: z.literal('rename'),
    from: z.string().min(1).describe('Current path of the file to move'),
    to: z.string().min(1).describe('New path of the file (must not exist)'),
  }),
]);

/** Разобранная правка — одна из четырёх операций. */
type PatchEdit =
  | { op: 'update'; file_path: string; old_string: string; new_string: string; replace_all: boolean }
  | { op: 'add'; file_path: string; content: string }
  | { op: 'delete'; file_path: string }
  | { op: 'rename'; from: string; to: string };

/** Ключи отказов патча (ADR-041 — строки движка только через i18n-ключи). */
type PatchErrorKey =
  | 'fs.patch_not_found'
  | 'fs.patch_multiple'
  | 'fs.patch_file_missing'
  | 'fs.patch_not_regular'
  | 'fs.patch_too_large'
  | 'fs.patch_binary'
  | 'fs.no_changes'
  | 'fs.mixed_line_endings'
  | 'fs.patch_add_exists'
  | 'fs.patch_delete_missing'
  | 'fs.patch_rename_missing'
  | 'fs.patch_rename_exists'
  | 'fs.patch_path_escapes';

/**
 * Файл в плане патча: итоговое содержимое + оригинал (для отката).
 *
 * Правки всегда идут по LF-виду содержимого (`read_file` отдаёт текст с LF),
 * а в файл попадают в стиле самого файла: CRLF-файл сохраняет `\r\n`.
 */
interface PlannedFile {
  /** Путь для текстов сообщений — из первой правки этого файла (как ввёл агент). */
  displayPath: string;
  /** Итоговый абсолютный путь файла (после возможного переименования). */
  resolvedPath: string;
  /** Итоговое содержимое в LF-виде (для `verbatim` — как есть). */
  content: string;
  /** Оригинал в LF-виде (null — файла на диске не было). */
  original: string | null;
  /** Оригинал в сыром виде — для отката при сбое записи. */
  rawOriginal: string | null;
  /** Стиль переводов строк файла (`mixed` отсекается при загрузке). */
  style: 'lf' | 'crlf';
  /** Содержимое пишется как есть (новый файл со смешанными переводами строк). */
  verbatim: boolean;
  /** Счётчик замен (update). */
  replacements: number;
  /** Файла на диске не было (add или цель rename). */
  isNew: boolean;
  /** Происхождение файла в плане — для отчёта по операциям. */
  origin: 'update' | 'add' | 'rename';
  /** Откуда файл перенесён (rename) — для отчёта и отката. */
  movedFrom?: string;
  /**
   * В файл попадает значение секрета (ADR-153 §5): права `0600`, дифф не
   * выводится. Ставится, если в правке этого файла была v2-ссылка на секрет
   * либо тул вызван с `secret: true`.
   */
  secret: boolean;
}

/**
 * Перенос файла на диске (`op: rename`).
 *
 * Перенос — **не** «записать копию и удалить источник», а настоящий
 * `rename`: файл уезжает целиком (права и содержимое сохраняются), а
 * содержимое цели переписывается только если в этом же вызове файл правили.
 */
interface PatchRename {
  /** Абсолютный путь источника. */
  from: string;
  /** Абсолютный путь цели. */
  to: string;
  /** Оригинал источника (сырой) — для отката. */
  rawOriginal: string | null;
}

/** План патча: итоговое состояние файлов + операции удаления и переноса. */
interface PatchPlan {
  /** Файлы по итоговому пути (порядок — по первой правке). */
  files: Map<string, PlannedFile>;
  /** Физические пути к удалению с диска → оригинал для отката. */
  deletions: Map<string, { rawOriginal: string }>;
  /** Переносы файлов на диске: путь источника → перенос. */
  renames: Map<string, PatchRename>;
}

/** Запись отчёта по операциям (одна на файл/операцию). */
type ReportEntry =
  | { kind: 'update'; resolvedPath: string; path: string; count: number }
  | { kind: 'add'; resolvedPath: string; path: string }
  | { kind: 'delete'; resolvedPath: string; path: string }
  | { kind: 'rename'; from: string; to: string; resolvedPath: string };

function patchError(
  key: PatchErrorKey,
  params: Record<string, string>,
  metadata: Record<string, unknown>,
): ToolResult {
  return {
    content: sm(key, params),
    isError: true,
    metadata: { ...metadata, i18n: i18nMeta(key, params) },
  };
}

/** Ошибка загрузки файла-цели: ключ i18n + параметры + метаданные. */
interface LoadFailure {
  key: PatchErrorKey;
  params: Record<string, string>;
  metadata: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Дополнить правку без `op` значением `update` — обратная совместимость:
 * старые вызовы `{file_path, old_string, new_string}` остаются валидными.
 */
function normalizePatchArgs(args: unknown): unknown {
  if (!isPlainObject(args)) return args;
  const edits = args.edits;
  if (!Array.isArray(edits)) return args;
  return {
    ...args,
    edits: edits.map((edit) => {
      if (!isPlainObject(edit) || typeof edit.op === 'string') return edit;
      return { ...edit, op: 'update' };
    }),
  };
}

export const patchTool: ToolDefinition = {
  name: 'patch',
  description:
    'Apply a set of file operations in one atomic call (all-or-nothing). '
    + 'Provide a JSON list of edits; each edit has an "op" field: '
    + '"update" (default) replaces exact text — file_path, old_string, new_string and optional replace_all; '
    + '"add" creates a new file — file_path and content (fails if the file already exists); '
    + '"delete" removes an existing file — file_path (fails if the file is missing); '
    + '"rename" moves a file — from and to (fails if from is missing or to already exists). '
    + 'Nothing is written unless all edits can be applied: 0 matches or an ambiguous match without replace_all fails the whole call. '
    + 'read_file prefixes every line with its number ("N: "); that prefix is for reading only — never include it in old_string or new_string. '
    + 'Line endings of the file are preserved: an LF file is edited as is, a CRLF file is matched in LF view and written back as CRLF, '
    + 'a file with mixed line endings is refused. '
    + 'Paths are resolved against the project working directory; prefer relative paths. Absolute paths outside the session perimeter are rejected, and paths outside it require explicit user approval and are normally denied.',
  parameters: z.object({
    edits: z
      .array(patchEditSchema)
      .min(1)
      .max(MAX_PATCH_EDITS)
      .describe('1..50 file operations applied in order (op: update|add|delete|rename)'),
    secret: z
      .boolean()
      .optional()
      .describe('Secret file mode (mode 0600) for the whole call: false disables the automatic rule for secret references, true forces it'),
  }),
  capabilities: [ToolCapability.FILE_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx): Promise<ToolResult> {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(normalizePatchArgs(args));
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    // `parameters` — схема произвольной формы (`ToolDefinition`), поэтому
    // результат `safeParse` типизирован как `unknown`: сужаем к форме аргументов.
    const data = parsed.data as { edits: Array<Record<string, unknown>>; secret?: boolean };
    // ADR-153 §5: явный флаг тула — на весь вызов (`false` отключает авторежим,
    // `true` форсирует `0600` всем файлам вызова).
    const secretFlag = data.secret;
    // `op` без значения — это `update` (правка без `op` — старый формат).
    const edits = data.edits.map(
      (edit) => ({ ...edit, op: (typeof edit.op === 'string' ? edit.op : 'update') }) as unknown as PatchEdit,
    );
    const roots = toolRoots(ctx);

    // PROP-135 (Ф2): пат уезжает в контур исполнения целиком — в
    // split-топологии рабочий каталог живёт на исполнителе, а не в control
    // plane. Нет FS в порте — fail-closed (тот же текст, что у прочих
    // файловых тулов).
    const port = resolveExecutionPort(ctx);
    const fs = port.fs;
    if (!fs) {
      return { content: FS_UNAVAILABLE_TEXT, isError: true };
    }

    // ---------------------------------------------------------------------
    // Фаза 0: резолв путей (без чтения файлов и без проверок).
    //
    // Нужен ДО взятия локов: список затрагиваемых путей известен только
    // после резолва, а локи надо взять до первого чтения — иначе
    // read-modify-write патча не сериализован с параллельной правкой того
    // же файла. Порядок отказов не меняется: проверки путей и содержимого
    // по-прежнему идут в порядке правок (внутри лока).
    // ---------------------------------------------------------------------
    const resolvedPaths = edits.map((edit) => resolveEditPaths(edit, ctx.workingDir));

    // ---------------------------------------------------------------------
    // Фазы 1–2 под локами затрагиваемых путей: чтение, расчёт, запись и
    // откат — одна критическая секция. Патч и параллельная правка того же
    // файла не должны перетирать друг друга (оба читали бы одну версию).
    // ---------------------------------------------------------------------
    const lockPaths = resolvedPaths.flatMap((paths) => paths.resolved);
    return withFileLocks(lockPaths, async (): Promise<ToolResult> => {
      // ---------------------------------------------------------------------
      // Фаза 1: валидация и расчёт результата в памяти. Ничего не пишем.
      // ---------------------------------------------------------------------
      const plan: PatchPlan = { files: new Map(), deletions: new Map(), renames: new Map() };
      const report: ReportEntry[] = [];

      for (let index = 0; index < edits.length; index++) {
        const edit = edits[index]!;
        const paths = resolvedPaths[index]!;

        if (edit.op === 'update') {
          const failure = await applyUpdateEdit(edit, index, paths, plan, report, ctx, roots, fs, secretFlag);
          if (failure) return failure;
          continue;
        }
        if (edit.op === 'add') {
          const failure = await applyAddEdit(edit, paths, plan, report, ctx, roots, fs, secretFlag);
          if (failure) return failure;
          continue;
        }
        if (edit.op === 'delete') {
          const failure = await applyDeleteEdit(edit, paths, plan, report, roots, fs);
          if (failure) return failure;
          continue;
        }
        const failure = await applyRenameEdit(edit, paths, plan, report, roots, fs);
        if (failure) return failure;
      }

      // ---------------------------------------------------------------------
      // Фаза 2: запись. Атомарно по файлу (tmp в том же каталоге → rename);
      // при сбое посередине — best-effort откат уже изменённых файлов.
      // ---------------------------------------------------------------------
      let currentPath = '';
      try {
        // Переносы — первыми: файл уезжает на диске (`fs.rename`), а уже
        // затем в цель пишется новое содержимое (правка + переименование в
        // одном вызове).
        for (const rename of plan.renames.values()) {
          currentPath = rename.to;
          // Каталог цели может быть новым (`op: rename` — цель в новом
          // каталоге): `rename` каталога не создаёт.
          await fs.mkdir(dirname(rename.to));
          await fs.rename(rename.from, rename.to);
        }
        for (const file of plan.files.values()) {
          currentPath = file.resolvedPath;
          // CRLF-файл возвращаем в CRLF — ни один `\r\n` не теряется.
          const content = file.verbatim
            ? file.content
            : file.style === 'crlf'
              ? fromLfView(file.content)
              : file.content;
          // Каталоги создаются (op: add/rename — цель может быть в новом каталоге).
          await fs.mkdir(dirname(file.resolvedPath));
          // Запись — через порт: атомарно (tmp → `rename`), права
          // существующего файла сохраняются, симлинк разыменовывается.
          // ADR-153 §5: у секретного файла права явные (`0600`) — они едут в
          // порт, поэтому режим одинаков в inline- и remote-топологии.
          await writeFileViaPort(fs, file.resolvedPath, content, file.secret);
        }
        // Удаление — после записей: перенос уже унёс источник на диске.
        for (const path of plan.deletions.keys()) {
          currentPath = path;
          await fs.remove(path);
        }
      } catch (err) {
        // «FS недоступна» — не сбой записи: контура нет вовсе (удалённый
        // исполнитель без `features.fs`).
        if (isExecutionFsUnavailableError(err)) {
          return { content: FS_UNAVAILABLE_TEXT, isError: true };
        }
        await rollbackPatch(plan, fs);
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: sm('fs.patch_write_failed', { path: currentPath, error: message }),
          isError: true,
          metadata: { path: currentPath, i18n: i18nMeta('fs.patch_write_failed', { path: currentPath, error: message }) },
        };
      }

      // ---------------------------------------------------------------------
      // Успех: сводка + по строке на файл; в metadata — диффы и счётчики.
      // ---------------------------------------------------------------------
      return buildPatchResult(plan, report);
    });
  },
};

/** Разрешённые пути правки (для `rename` — источник и цель). */
interface ResolvedEditPaths {
  /** Абсолютные пути (в порядке: `file_path` либо `from`, `to`). */
  resolved: string[];
}

function resolveEditPaths(edit: PatchEdit, workingDir: string): ResolvedEditPaths {
  if (edit.op === 'rename') {
    return {
      resolved: [resolvePath(edit.from, workingDir), resolvePath(edit.to, workingDir)],
    };
  }
  return {
    resolved: [resolvePath(edit.file_path, workingDir)],
  };
}

/**
 * Периметр операции: путь должен лежать внутри корней сессии.
 *
 * Симлинк наружу — отдельный отказ (`pathEscapesWorkspaceResult`, как у
 * остальных файловых тулов); проверяется он **по реальным путям точки
 * исполнения** (PROP-135) — лексика control plane симлинк наружу не видит.
 * Прочие выходы за периметр (абсолютный путь вне workspace или относительный
 * `..`) — собственный ключ патча.
 */
async function checkPerimeter(
  displayPath: string,
  resolvedPath: string,
  roots: string[],
  fs: ExecutionFs,
): Promise<ToolResult | null> {
  const escape = await fsCall(() => escapesWorkspace(fs, roots, resolvedPath));
  if (!escape.ok) return escape.result;
  if (escape.value) return pathEscapesWorkspaceResult(resolvedPath);
  if (!roots.some((root) => isLexicallyInside(root, resolvedPath))) {
    return patchError('fs.patch_path_escapes', { path: displayPath }, { path: resolvedPath });
  }
  return null;
}

/**
 * Есть ли путь на диске (по `stat` порта).
 *
 * Ошибка чтения (нет доступа и т. п.) — «пути нет», как и раньше: пат
 * разберётся с отказом при записи. «FS недоступна» — отдельно (её видно по
 * `ExecutionFsUnavailableError`).
 */
async function pathExists(fs: ExecutionFs, path: string): Promise<boolean> {
  try {
    return (await statOrNull(fs, path)) !== null;
  } catch (err) {
    if (isExecutionFsUnavailableError(err)) throw err;
    return false;
  }
}

/** `update` — замена точного текста (последовательно, в памяти). */
async function applyUpdateEdit(
  edit: Extract<PatchEdit, { op: 'update' }>,
  editIndex: number,
  paths: ResolvedEditPaths,
  plan: PatchPlan,
  report: ReportEntry[],
  ctx: ToolContext,
  roots: string[],
  fs: ExecutionFs,
  secretFlag?: boolean,
): Promise<ToolResult | null> {
  const displayPath = edit.file_path;
  const resolvedPath = paths.resolved[0]!;
  validateInputPath(displayPath, 'file_path');
  const guard = await checkPerimeter(displayPath, resolvedPath, roots, fs);
  if (guard) return guard;

  let planned = plan.files.get(resolvedPath);
  if (!planned) {
    const loaded = await loadPatchTarget(fs, resolvedPath, displayPath);
    if ('failure' in loaded) return patchError(loaded.failure.key, loaded.failure.params, loaded.failure.metadata);
    planned = loaded.file;
    plan.files.set(resolvedPath, planned);
  }

  // ADR-036: деобфускация в точке потребления — тексты правки могут содержать ⟦SYNTH_SECRET_N⟧
  // ADR-153 §5: секретный режим — по `new_string` (до подстановки), на файл целиком.
  if (isSecretFileWrite([edit.new_string], secretFlag)) planned.secret = true;
  const oldString = await deobfuscateText(ctx, edit.old_string);
  const newString = await deobfuscateText(ctx, edit.new_string);

  // Сопоставление и замена — по LF-виду (в этом виде текст приходит из
  // `read_file`). Поэтому и сравнение «есть ли изменение» — по LF-виду:
  // иначе пара «old с \r\n, new с \n» прошла бы гейт, а после нормализации
  // стала бы no-op — и тул рапортовал бы об успешной правке впустую.
  const oldView = planned.verbatim ? oldString : toLfView(oldString);
  const newView = planned.verbatim ? newString : toLfView(newString);
  if (oldView === newView) {
    return patchError('fs.no_changes', {}, { path: resolvedPath, index: editIndex });
  }

  const occurrences = planned.content.split(oldView).length - 1;
  if (occurrences === 0) {
    return patchError(
      'fs.patch_not_found',
      { path: displayPath, index: String(editIndex + 1) },
      { path: resolvedPath, index: editIndex },
    );
  }
  const replaceAll = edit.replace_all === true;
  if (occurrences > 1 && !replaceAll) {
    return patchError(
      'fs.patch_multiple',
      { path: displayPath, index: String(editIndex + 1), count: String(occurrences) },
      { path: resolvedPath, index: editIndex, count: occurrences },
    );
  }

  // Правки применяются последовательно в памяти: следующая видит результат предыдущей.
  // Замена — функцией-заменителем, а не строкой: в строке замены JS трактует
  // долларовые шаблоны (совпадение, префикс до совпадения, суффикс после,
  // группы, двойной доллар, именованная группа) как подстановки, поэтому
  // new_string с такой последовательностью вставлял бы куски самого файла —
  // доходило до дубликата всего префикса. Функция возвращает текст буквально.
  planned.content = replaceAll
    ? planned.content.replaceAll(oldView, () => newView)
    : planned.content.replace(oldView, () => newView);
  planned.replacements += replaceAll ? occurrences : 1;

  const existing = report.find((entry) => entry.kind === 'update' && entry.resolvedPath === resolvedPath);
  if (existing && existing.kind === 'update') existing.count += replaceAll ? occurrences : 1;
  else report.push({ kind: 'update', resolvedPath, path: displayPath, count: replaceAll ? occurrences : 1 });
  return null;
}

/** `add` — создание нового файла (каталоги создаются). */
async function applyAddEdit(
  edit: Extract<PatchEdit, { op: 'add' }>,
  paths: ResolvedEditPaths,
  plan: PatchPlan,
  report: ReportEntry[],
  ctx: ToolContext,
  roots: string[],
  fs: ExecutionFs,
  secretFlag?: boolean,
): Promise<ToolResult | null> {
  const displayPath = edit.file_path;
  const resolvedPath = paths.resolved[0]!;
  validateInputPath(displayPath, 'file_path');
  const guard = await checkPerimeter(displayPath, resolvedPath, roots, fs);
  if (guard) return guard;

  // Файл уже есть — либо на диске, либо создан/перенесён в этом же вызове.
  if (plan.files.has(resolvedPath) || plan.deletions.has(resolvedPath)) {
    return patchError('fs.patch_add_exists', { path: displayPath }, { path: resolvedPath });
  }
  const existing = await pathExists(fs, resolvedPath);
  if (existing) {
    return patchError('fs.patch_add_exists', { path: displayPath }, { path: resolvedPath });
  }

  // ADR-036: деобфускация в точке потребления — контент может содержать токен секрета (⟦SYNTH_SECRET_N⟧ либо ⟦SYNTH_SECRET:<адрес>⟧)
  // ADR-153 §5: секретный режим — по контенту нового файла (до подстановки).
  const secret = isSecretFileWrite([edit.content], secretFlag);
  const content = await deobfuscateText(ctx, edit.content);
  const bytes = Buffer.byteLength(content, 'utf-8');
  if (bytes > MAX_PATCH_FILE_BYTES) {
    return patchError(
      'fs.patch_too_large',
      { path: displayPath, bytes: String(bytes), limit: String(MAX_PATCH_FILE_BYTES) },
      { path: resolvedPath, bytes, limit: MAX_PATCH_FILE_BYTES },
    );
  }

  // Смешанные переводы строк у нового файла сохраняем как есть (`verbatim`):
  // стиля «как в файле» тут ещё нет, а терять `\r` нельзя.
  const style = detectLineEndings(content);
  const verbatim = style === 'mixed';
  plan.files.set(resolvedPath, {
    displayPath,
    resolvedPath,
    content: verbatim ? content : toLfView(content),
    original: null,
    rawOriginal: null,
    style: verbatim ? 'lf' : style,
    verbatim,
    replacements: 0,
    isNew: true,
    origin: 'add',
    secret,
  });
  report.push({ kind: 'add', resolvedPath, path: displayPath });
  return null;
}

/** `delete` — удаление существующего файла. */
async function applyDeleteEdit(
  edit: Extract<PatchEdit, { op: 'delete' }>,
  paths: ResolvedEditPaths,
  plan: PatchPlan,
  report: ReportEntry[],
  roots: string[],
  fs: ExecutionFs,
): Promise<ToolResult | null> {
  const displayPath = edit.file_path;
  const resolvedPath = paths.resolved[0]!;
  validateInputPath(displayPath, 'file_path');
  const guard = await checkPerimeter(displayPath, resolvedPath, roots, fs);
  if (guard) return guard;

  const planned = plan.files.get(resolvedPath);
  if (planned) {
    if (planned.isNew) {
      // Файл создан в этом же вызове — на диске его нет, удалять нечего.
      plan.files.delete(resolvedPath);
      return null;
    }
    plan.files.delete(resolvedPath);
    plan.deletions.set(resolvedPath, { rawOriginal: planned.rawOriginal ?? '' });
    report.push({ kind: 'delete', resolvedPath, path: displayPath });
    return null;
  }

  if (plan.deletions.has(resolvedPath)) {
    return patchError('fs.patch_delete_missing', { path: displayPath }, { path: resolvedPath });
  }

  const loaded = await loadPatchTarget(fs, resolvedPath, displayPath);
  if ('failure' in loaded) {
    // Отсутствующий файл — «нечего удалять»; остальные отказы (не-обычный
    // файл, бинарь, размер) — как есть.
    if (loaded.failure.key === 'fs.patch_file_missing') {
      return patchError('fs.patch_delete_missing', { path: displayPath }, { path: resolvedPath });
    }
    return patchError(loaded.failure.key, loaded.failure.params, loaded.failure.metadata);
  }
  plan.deletions.set(resolvedPath, { rawOriginal: loaded.file.rawOriginal ?? '' });
  report.push({ kind: 'delete', resolvedPath, path: displayPath });
  return null;
}

/**
 * `rename` — перемещение/переименование файла внутри периметра.
 *
 * Перенос — **настоящий `rename`** (PROP-135, Ф2): файл уезжает на диске
 * целиком (содержимое и права сохраняются). Если в этом же вызове файл
 * правили, содержимое цели переписывается уже после переноса.
 */
async function applyRenameEdit(
  edit: Extract<PatchEdit, { op: 'rename' }>,
  paths: ResolvedEditPaths,
  plan: PatchPlan,
  report: ReportEntry[],
  roots: string[],
  fs: ExecutionFs,
): Promise<ToolResult | null> {
  const fromDisplay = edit.from;
  const toDisplay = edit.to;
  const fromPath = paths.resolved[0]!;
  const toPath = paths.resolved[1]!;
  validateInputPath(fromDisplay, 'from');
  validateInputPath(toDisplay, 'to');
  const guardFrom = await checkPerimeter(fromDisplay, fromPath, roots, fs);
  if (guardFrom) return guardFrom;
  const guardTo = await checkPerimeter(toDisplay, toPath, roots, fs);
  if (guardTo) return guardTo;

  // Цель должна быть свободна: и на диске, и в плане этого вызова.
  if (plan.files.has(toPath) || plan.deletions.has(toPath) || plan.renames.has(toPath)) {
    return patchError('fs.patch_rename_exists', { to: toDisplay }, { path: toPath });
  }
  for (const rename of plan.renames.values()) {
    if (rename.to === toPath) {
      return patchError('fs.patch_rename_exists', { to: toDisplay }, { path: toPath });
    }
  }
  const existingTarget = await pathExists(fs, toPath);
  if (existingTarget) {
    return patchError('fs.patch_rename_exists', { to: toDisplay }, { path: toPath });
  }

  const source = plan.files.get(fromPath);
  if (source) {
    // Источник уже в плане (обновлён или создан в этом вызове) — переносим
    // его состояние на цель.
    plan.files.delete(fromPath);
    plan.files.set(toPath, {
      ...source,
      displayPath: toDisplay,
      resolvedPath: toPath,
      isNew: true,
      origin: 'rename',
      movedFrom: fromDisplay,
    });
    if (!source.isNew) {
      // Файл на диске (обновлённый в этом вызове) — переносится на диске же:
      // сначала `rename`, затем в цель пишется новое содержимое.
      plan.renames.set(fromPath, { from: fromPath, to: toPath, rawOriginal: source.rawOriginal });
    }
    // Записи отчёта по исходному пути теперь относятся к цели.
    for (const entry of report) {
      if ('resolvedPath' in entry && entry.resolvedPath === fromPath) entry.resolvedPath = toPath;
    }
    report.push({ kind: 'rename', from: fromDisplay, to: toDisplay, resolvedPath: toPath });
    return null;
  }

  if (plan.deletions.has(fromPath)) {
    return patchError('fs.patch_rename_missing', { from: fromDisplay }, { path: fromPath });
  }

  const loaded = await loadPatchTarget(fs, fromPath, fromDisplay);
  if ('failure' in loaded) {
    if (loaded.failure.key === 'fs.patch_file_missing') {
      return patchError('fs.patch_rename_missing', { from: fromDisplay }, { path: fromPath });
    }
    return patchError(loaded.failure.key, loaded.failure.params, loaded.failure.metadata);
  }
  // Чистый перенос: файл уезжает на цель целиком — содержимое не переписывается.
  plan.renames.set(fromPath, { from: fromPath, to: toPath, rawOriginal: loaded.file.rawOriginal });
  report.push({ kind: 'rename', from: fromDisplay, to: toDisplay, resolvedPath: toPath });
  return null;
}

/**
 * Прочитать и проверить файл-цель до правок (обычный файл, текст, разумный размер).
 */
async function loadPatchTarget(
  fs: ExecutionFs,
  resolvedPath: string,
  displayPath: string,
): Promise<{ file: PlannedFile } | { failure: LoadFailure }> {
  const info = await statOrNull(fs, resolvedPath);
  if (!info) {
    return {
      failure: {
        key: 'fs.patch_file_missing',
        params: { path: displayPath },
        metadata: { path: resolvedPath },
      },
    };
  }
  if (info.kind !== 'file') {
    return {
      failure: {
        key: 'fs.patch_not_regular',
        params: { path: displayPath },
        metadata: { path: resolvedPath },
      },
    };
  }
  if (info.size > MAX_PATCH_FILE_BYTES) {
    return {
      failure: {
        key: 'fs.patch_too_large',
        params: {
          path: displayPath,
          bytes: String(info.size),
          limit: String(MAX_PATCH_FILE_BYTES),
        },
        metadata: { path: resolvedPath, bytes: info.size, limit: MAX_PATCH_FILE_BYTES },
      },
    };
  }
  const sniff = await fs.sniff(resolvedPath);
  if (sniff.binary) {
    return {
      failure: {
        key: 'fs.patch_binary',
        params: { path: displayPath },
        metadata: { path: resolvedPath },
      },
    };
  }
  // Сырой текст файла (UTF-8, без нумерации строк): правка сопоставляется с
  // **точным** содержимым.
  const raw = await fs.readRawText(resolvedPath, MAX_PATCH_FILE_BYTES);
  const style = detectLineEndings(raw.text);
  // Смешанные переводы строк — отказ: патч всё-или-ничего, стиль файла
  // менять нельзя (иначе часть строк потеряла бы `\r`).
  if (style === 'mixed') {
    return {
      failure: {
        key: 'fs.mixed_line_endings',
        params: {},
        metadata: { path: resolvedPath },
      },
    };
  }
  const view = toLfView(raw.text);
  return {
    file: {
      displayPath,
      resolvedPath,
      rawOriginal: raw.text,
      original: view,
      content: view,
      style,
      verbatim: false,
      replacements: 0,
      isNew: false,
      origin: 'update',
      // Секретный режим решает конкретная правка (в файле может не быть
      // ссылки, а в `new_string` — быть; и наоборот).
      secret: false,
    },
  };
}

/**
 * Откат после сбоя записи (best-effort):
 * - созданные файлы — удаляются;
 * - перенесённые — возвращаются на место (файл уехал на цель);
 * - изменённые существующие — возвращаются к оригиналу;
 * - удалённые/перенесённые — восстанавливаются из памяти.
 */
async function rollbackPatch(plan: PatchPlan, fs: ExecutionFs): Promise<void> {
  for (const file of plan.files.values()) {
    if (!file.isNew) continue;
    await fs.remove(file.resolvedPath).catch(() => undefined);
  }
  for (const rename of plan.renames.values()) {
    // Файл уехал на цель — возвращаем его на место (и восстанавливаем
    // оригинальное содержимое источника).
    await fs.remove(rename.to).catch(() => undefined);
    if (rename.rawOriginal !== null) {
      await fs.writeFile(rename.from, rename.rawOriginal).catch(() => undefined);
    }
  }
  for (const file of plan.files.values()) {
    if (file.isNew || file.rawOriginal === null) continue;
    await fs.writeFile(file.resolvedPath, file.rawOriginal).catch(() => undefined);
  }
  for (const [path, saved] of plan.deletions) {
    await fs.writeFile(path, saved.rawOriginal).catch(() => undefined);
  }
}

/** Сборка успешного результата: сводка, строки по файлам и metadata. */
function buildPatchResult(plan: PatchPlan, report: ReportEntry[]): ToolResult {
  // Операции над файлом, который в итоге удалён, в отчёт не попадают.
  const entries = report.filter((entry) => {
    if (entry.kind === 'update' || entry.kind === 'add') return plan.files.has(entry.resolvedPath);
    return true;
  });

  const updatedFiles = entries.filter((entry): entry is Extract<ReportEntry, { kind: 'update' }> => entry.kind === 'update');
  const totalReplacements = updatedFiles.reduce((sum, entry) => sum + entry.count, 0);
  const added = entries.filter((entry) => entry.kind === 'add').length;
  const deleted = entries.filter((entry) => entry.kind === 'delete').length;
  const renamed = entries.filter((entry) => entry.kind === 'rename').length;
  const touchedFiles = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'rename') {
      // Переименование — один затронутый файл (источник и цель — одна сущность).
      touchedFiles.add(entry.to);
      continue;
    }
    touchedFiles.add(entry.path);
  }

  const lines: string[] = [];
  const appliedParams = { files: String(touchedFiles.size), replacements: String(totalReplacements) };
  lines.push(sm('fs.patch_applied', appliedParams));
  if (added + deleted + renamed > 0) {
    lines.push(
      sm('fs.patch_summary', {
        added: String(added),
        updated: String(updatedFiles.length),
        deleted: String(deleted),
        renamed: String(renamed),
      }),
    );
  }
  for (const entry of entries) {
    if (entry.kind === 'update') {
      lines.push(sm('fs.patch_file_line', { path: entry.path, count: String(entry.count) }));
      continue;
    }
    if (entry.kind === 'add') {
      lines.push(sm('fs.patch_file_added', { path: entry.path }));
      continue;
    }
    if (entry.kind === 'delete') {
      lines.push(sm('fs.patch_file_deleted', { path: entry.path }));
      continue;
    }
    lines.push(sm('fs.patch_file_renamed', { from: entry.from, to: entry.to }));
  }

  const files = entries.map((entry) => {
    if (entry.kind === 'update') {
      const file = plan.files.get(entry.resolvedPath);
      // ADR-153 §5: в секретном файле дифф несёт значение секрета — в
      // метаданные идёт только путь и флаг режима.
      if (file?.secret) {
        return { path: entry.path, replacements: entry.count, secret: true as const };
      }
      return {
        path: entry.path,
        replacements: entry.count,
        diff: file ? generateUnifiedDiff(file.original ?? '', file.content, entry.path) : '',
      };
    }
    if (entry.kind === 'add') {
      const file = plan.files.get(entry.resolvedPath);
      return file?.secret
        ? { path: entry.path, op: 'add' as const, secret: true as const }
        : { path: entry.path, op: 'add' as const };
    }
    if (entry.kind === 'delete') return { path: entry.path, op: 'delete' as const };
    const renamed = plan.files.get(entry.resolvedPath);
    return renamed?.secret
      ? { path: entry.to, op: 'rename' as const, from: entry.from, to: entry.to, secret: true as const }
      : { path: entry.to, op: 'rename' as const, from: entry.from, to: entry.to };
  });

  // ADR-153 §5: признак секретного режима — и в сводке (клиенту/модели видно,
  // что файл закрыт правами `0600`), без какого-либо содержимого.
  const hasSecret = [...plan.files.values()].some((file) => file.secret);

  return {
    content: lines.join('\n'),
    metadata: {
      files,
      totalReplacements,
      summary: { added, updated: updatedFiles.length, deleted, renamed },
      ...(hasSecret ? { secret: true } : {}),
      i18n: i18nMeta('fs.patch_applied', appliedParams),
    },
  };
}
