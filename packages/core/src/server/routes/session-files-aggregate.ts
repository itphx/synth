/**
 * Агрегация «файлов сессии» (`GET /api/v2/sessions/:id/files`).
 *
 * Чистый разбор истории: сообщения уже прочитаны роутом (постранично, без
 * чтения всего документа в PostgreSQL), здесь — только классификация событий
 * по путям:
 * - упоминания: `metadata.fileMentions` реплики пользователя и `@file`, а также
 *   пути из текста пользователя/ассистента, **существующие** обычным файлом
 *   в рабочем каталоге сессии (`extractPathRefs` + `stat`);
 * - операции инструментов (`metadata.tool_results` шага и/или tool-сообщения):
 *   `read_file` → `read`, `write_file` → `created`/`changed`, `edit_file` →
 *   `changed`, `delete_file` → `deleted`, `patch` → по `metadata.files[]`
 *   (`add`/`update`/`delete`/`rename`), `save_attachment`/`attach_workspace_file`
 *   → `mentioned`. Прочие тулы (`glob`, `grep_files`, `list_directory`,
 *   `execute_shell`, `task`, `create_directory`, …) — не файловые операции и
 *   молчат, чтобы не шуметь.
 *
 * Один и тот же вызов встречается и в `metadata.tool_results`, и в
 * tool-сообщении (`toolCallId`) — дедупликация по id вызова (если id нет —
 * каждая запись считается отдельным событием).
 */
import { stat } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { MessageRole, extractPathRefs } from '@itphx/synth-shared';
import type { Message, SessionFileEntry, SessionFileOp } from '@itphx/synth-shared';
import { isServiceUserMessage } from '../../sessions/user-messages.js';

/** Канонический порядок операций в `ops` (контракт DTO `SessionFileEntry`). */
export const SESSION_FILE_OPS: readonly SessionFileOp[] = [
  'mentioned',
  'read',
  'created',
  'changed',
  'deleted',
];

/** Кап кандидатов-путей из текста одного сообщения (защита от мусора). */
export const MAX_TEXT_PATH_CANDIDATES = 200;

type Actor = 'user' | 'agent';

interface AggregatedEvent {
  path: string;
  op: SessionFileOp;
  actor: Actor;
  /** ISO-время сообщения-источника; `null` — время неизвестно. */
  at: string | null;
}

/** Проверка «путь — существующий обычный файл в workspace». */
export type FileExistsFn = (relPath: string) => Promise<boolean>;

/**
 * Нормализовать путь к относительному POSIX-пути workspace (без ведущего
 * `./`, без `..` за корень). Абсолютный путь переводится в относительный,
 * только если он внутри `workspace`; иначе — `null`.
 */
export function normalizeSessionFilePath(raw: string, workspace?: string): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().replace(/\\/g, '/');
  if (!value) return null;
  if (value.startsWith('/') || /^[a-z]:\//i.test(value)) {
    if (!workspace) return null;
    const rel = relative(resolve(workspace), resolve(value)).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    value = rel;
  }
  while (value.startsWith('./')) value = value.slice(2);
  const normalized = posix.normalize(value);
  if (
    !normalized
    || normalized === '.'
    || normalized === '..'
    || normalized.startsWith('../')
    || normalized.startsWith('/')
  ) {
    return null;
  }
  return normalized.startsWith('./') ? normalized.slice(2) : normalized;
}

/** Проверка существования обычного файла в workspace (с защитой от выхода за корень). */
export function createWorkspaceFileExists(workspace: string | undefined): FileExistsFn {
  if (!workspace) return async () => false;
  const root = resolve(workspace);
  return async (relPath) => {
    const abs = resolve(root, relPath);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
    try {
      return (await stat(abs)).isFile();
    } catch {
      return false;
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Время сообщения в ISO-виде; `null`, если поле отсутствует/невалидно. */
function messageTimeOf(message: Message): string | null {
  const at = message.createdAt;
  if (typeof at !== 'string' || !at) return null;
  return Number.isNaN(Date.parse(at)) ? null : at;
}

function argString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function pickCallId(raw: Record<string, unknown>): string | null {
  const id = raw.id ?? raw.call_id ?? raw.callId;
  return typeof id === 'string' && id ? id : null;
}

/** Источник одного tool-вызова (из `metadata.tool_results` или tool-сообщения). */
interface ToolSource {
  key?: string;
  name: string;
  args: Record<string, unknown>;
  /** Метаданные результата тула (`path`/`files`/`created`/…). */
  resultMeta: Record<string, unknown>;
  isError: boolean;
  at: string | null;
}

function sourceFromToolResult(raw: unknown, at: string | null): ToolSource | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name : undefined;
  if (!name) return null;
  const result = isRecord(raw.result) ? raw.result : undefined;
  const resultMeta = result && isRecord(result.metadata) ? result.metadata : {};
  const key = pickCallId(raw);
  return {
    ...(key ? { key } : {}),
    name,
    args: isRecord(raw.args) ? raw.args : {},
    resultMeta,
    isError: raw.isError === true || result?.isError === true,
    at,
  };
}

function sourceFromToolMessage(message: Message, at: string | null): ToolSource | null {
  const meta = message.metadata;
  if (!meta) return null;
  const name = typeof meta.tool_name === 'string' ? meta.tool_name : undefined;
  if (!name) return null;
  const key = typeof message.toolCallId === 'string' && message.toolCallId ? message.toolCallId : null;
  return {
    ...(key ? { key } : {}),
    name,
    args: isRecord(meta.args) ? meta.args : {},
    // `persistToolResult` разворачивает метаданные результата на верхний
    // уровень metadata tool-сообщения (`path`/`files`/…).
    resultMeta: meta,
    isError: meta.isError === true,
    at,
  };
}

interface PathOp {
  path: string;
  op: SessionFileOp;
}

/** События одного tool-вызова по правилам классификации. */
function eventsForToolSource(source: ToolSource, workspace?: string): PathOp[] {
  const out: PathOp[] = [];
  const push = (rawPath: unknown, op: SessionFileOp): void => {
    if (typeof rawPath !== 'string') return;
    const path = normalizeSessionFilePath(rawPath, workspace);
    if (path) out.push({ path, op });
  };
  const args = source.args;
  const meta = source.resultMeta;

  const pushPatchEdits = (edits: unknown[]): void => {
    for (const edit of edits) {
      if (!isRecord(edit)) continue;
      const op = typeof edit.op === 'string' ? edit.op : 'update';
      if (op === 'add') push(edit.file_path ?? edit.path, 'created');
      else if (op === 'delete') push(edit.file_path ?? edit.path, 'deleted');
      else if (op === 'rename') {
        // rename: старый путь — `deleted`, новый — `changed` (как в патче).
        push(edit.from, 'deleted');
        push(edit.to, 'changed');
      } else push(edit.file_path ?? edit.path, 'changed');
    }
  };

  switch (source.name) {
    case 'read_file':
      push(argString(args, 'file_path', 'path') ?? meta.path, 'read');
      break;
    case 'write_file': {
      // `write_file` не пишет в метаданные результата признак created/existed
      // (`engine/tools/fs-write.ts`: path/lines/bytes) — поэтому по умолчанию
      // `changed`; `created` — только если метаданные явно сообщают о новом файле.
      const created = meta.created === true || meta.existed === false;
      push(argString(args, 'file_path', 'path') ?? meta.path, created ? 'created' : 'changed');
      break;
    }
    case 'edit_file':
      push(argString(args, 'file_path', 'path') ?? meta.path, 'changed');
      break;
    case 'delete_file':
      push(argString(args, 'file_path', 'path') ?? meta.path, 'deleted');
      break;
    case 'patch': {
      const files = meta.files;
      if (Array.isArray(files)) {
        for (const entry of files) {
          if (!isRecord(entry)) continue;
          const op = typeof entry.op === 'string' ? entry.op : 'update';
          if (op === 'add') push(entry.path ?? entry.file_path, 'created');
          else if (op === 'delete') push(entry.path ?? entry.file_path, 'deleted');
          else if (op === 'rename') {
            push(entry.from, 'deleted');
            push(entry.to ?? entry.path, 'changed');
          } else push(entry.path ?? entry.file_path, 'changed');
        }
      } else if (Array.isArray(args.edits)) {
        // Фоллбек для старой записи без `metadata.files` — аргументы патча.
        pushPatchEdits(args.edits);
      }
      break;
    }
    case 'save_attachment':
    case 'attach_workspace_file':
      push(argString(args, 'path', 'file_path') ?? meta.path, 'mentioned');
      break;
    default:
      // create_directory (каталог), glob/grep_files/list_directory/
      // execute_shell/task и прочие тулы — не файловые операции: молчим.
      break;
  }
  return out;
}

/** Вход агрегатора «файлов сессии». */
export interface AggregateSessionFilesInput {
  /** История сессии в хронологическом порядке (старые → новые). */
  messages: Message[];
  /** Рабочий каталог сессии (для проверки существования и относительных путей). */
  workspace?: string;
  /** Подмена проверки существования (тесты/нестандартный workspace). */
  fileExists?: FileExistsFn;
}

interface Accumulator {
  ops: Set<SessionFileOp>;
  count: number;
  lastAt: string | null;
  actor: Actor | null;
}

/**
 * Собрать агрегат «файлов сессии» из истории.
 *
 * События обрабатываются в порядке истории: последнее событие по времени
 * сообщения задаёт `lastAt`/`actor`; `count` — число событий; `ops` —
 * уникальные операции в каноническом порядке. Сортировка результата: `lastAt`
 * по убыванию (`null` — в конце), затем `path` asc.
 */
export async function aggregateSessionFiles(input: AggregateSessionFilesInput): Promise<SessionFileEntry[]> {
  const { messages, workspace } = input;
  const exists = input.fileExists ?? createWorkspaceFileExists(workspace);
  const existsCache = new Map<string, Promise<boolean>>();
  const isFile = (relPath: string): Promise<boolean> => {
    let pending = existsCache.get(relPath);
    if (!pending) {
      pending = exists(relPath);
      existsCache.set(relPath, pending);
    }
    return pending;
  };

  const events: AggregatedEvent[] = [];
  /**
   * Дедупликация tool-вызовов по id: один вызов есть и в
   * `metadata.tool_results` шага, и в tool-сообщении. Источник, давший события
   * (или явную ошибку), закрывает ключ; источник без событий и без ошибки
   * (например, без аргументов) уступает следующему с тем же id.
   */
  const handledCalls = new Map<string, { events: number; error: boolean }>();
  const recordToolSource = (source: ToolSource, seen: Set<string>): void => {
    if (source.key) {
      const prev = handledCalls.get(source.key);
      if (prev && (prev.error || prev.events > 0)) return;
    }
    const produced = source.isError ? [] : eventsForToolSource(source, workspace);
    if (source.key) handledCalls.set(source.key, { events: produced.length, error: source.isError });
    for (const item of produced) {
      pushEvent(seen, { path: item.path, op: item.op, actor: 'agent', at: source.at });
    }
  };

  /**
   * Добавить событие, не дублируя пару «путь + операция» в пределах одного
   * сообщения: одно упоминание приходит и из `metadata.fileMentions`, и из
   * текста (`@file` в тексте уже без `@`), а текст ассистента и
   * `metadata.tool_results` могут назвать один путь с одной операцией.
   * События из разных сообщений не схлопываются — они считаются в `count`.
   */
  const pushEvent = (seen: Set<string>, event: AggregatedEvent): void => {
    const key = `${event.path}\u0000${event.op}`;
    if (seen.has(key)) return;
    seen.add(key);
    events.push(event);
  };

  const mentionFromText = async (
    content: string,
    actor: Actor,
    at: string | null,
    seen: Set<string>,
  ): Promise<void> => {
    if (!content) return;
    const refs = extractPathRefs(content).slice(0, MAX_TEXT_PATH_CANDIDATES);
    for (const ref of refs) {
      const path = normalizeSessionFilePath(ref.path, workspace);
      // Текст может упомянуть что угодно — оставляем только существующие
      // обычные файлы рабочего каталога сессии.
      if (path && (await isFile(path))) {
        pushEvent(seen, { path, op: 'mentioned', actor, at });
      }
    }
  };

  for (const message of messages) {
    const at = messageTimeOf(message);
    const meta = message.metadata;
    // Пары «путь + операция», уже учтённые в этом сообщении (дедуп источников).
    const seen = new Set<string>();

    if (message.role === MessageRole.USER) {
      // Служебные user-сообщения (steer, уведомления фоновых прогонов, таймеры,
      // сводки и т.п.) — не реплики человека: текст не разбираем.
      if (isServiceUserMessage(message)) continue;
      const mentions = meta?.fileMentions;
      if (Array.isArray(mentions)) {
        for (const raw of mentions) {
          if (typeof raw !== 'string') continue;
          const path = normalizeSessionFilePath(raw, workspace);
          if (path) pushEvent(seen, { path, op: 'mentioned', actor: 'user', at });
        }
      }
      await mentionFromText(message.content, 'user', at, seen);
      continue;
    }

    if (message.role === MessageRole.ASSISTANT) {
      // Скрытые/временные сообщения — машинные блоки, не текст диалога.
      if (!message.hidden && !message.ephemeral) {
        await mentionFromText(message.content, 'agent', at, seen);
      }
      const results = meta?.tool_results;
      if (Array.isArray(results)) {
        for (const raw of results) {
          const source = sourceFromToolResult(raw, at);
          if (source) recordToolSource(source, seen);
        }
      }
      continue;
    }

    if (message.role === MessageRole.TOOL) {
      const source = sourceFromToolMessage(message, at);
      if (source) recordToolSource(source, seen);
    }
  }

  const acc = new Map<string, Accumulator>();
  for (const event of events) {
    let entry = acc.get(event.path);
    if (!entry) {
      entry = { ops: new Set<SessionFileOp>(), count: 0, lastAt: null, actor: null };
      acc.set(event.path, entry);
    }
    entry.ops.add(event.op);
    entry.count += 1;
    // История идёт в хронологическом порядке: последнее событие перекрывает
    // предыдущие (в т.ч. время/актора).
    entry.lastAt = event.at;
    entry.actor = event.actor;
  }

  const rank = new Map<SessionFileOp, number>(SESSION_FILE_OPS.map((op, index) => [op, index]));
  const files: SessionFileEntry[] = [...acc.entries()].map(([path, entry]) => ({
    path,
    ops: [...entry.ops].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0)),
    count: entry.count,
    lastAt: entry.lastAt,
    actor: entry.actor,
  }));

  files.sort((a, b) => {
    const aMs = a.lastAt ? Date.parse(a.lastAt) : Number.NaN;
    const bMs = b.lastAt ? Date.parse(b.lastAt) : Number.NaN;
    const aOk = !Number.isNaN(aMs);
    const bOk = !Number.isNaN(bMs);
    if (aOk && bOk && aMs !== bMs) return bMs - aMs;
    if (aOk !== bOk) return aOk ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  return files;
}
