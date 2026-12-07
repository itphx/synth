/**
 * Этап 1 roadmap 0.13 (блок 16): тулы реестра фоновых прогонов —
 * `process_list`, `process_logs`, `process_stop`, `process_delete`.
 *
 * Паритет с UI-вкладкой «Процессы» (ADR-111/PROP-097) и с opencode: агент
 * видит **тот же** реестр фоновой работы, что и человек, и может читать лог
 * фонового процесса, не выходя в HTTP API.
 *
 * ## Границы
 *
 * - **Скоуп — «своя сессия + дочерние».** Видны прогоны текущей сессии и
 *   прогонов её дочерних сессий (саб-агенты: у фонового прогона-саб-агента
 *   `sessionId` — родитель, `childSessionId` — ребёнок; у фонового процесса,
 *   запущенного внутри ребёнка, `sessionId` — сам ребёнок). Чужой прогон
 *   выглядит как отсутствующий (`process.tool.not_found`) — существование
 *   чужого ресурса не раскрывается.
 * - **Чтение и управление.** `process_list`/`process_logs` ничего не мутируют
 *   и разрешены в plan-режиме; `process_stop`/`process_delete` мутирующие и в
 *   plan-режиме заблокированы (`PLAN_BLOCKED_AUTOMATION_TOOLS`), удаление —
 *   только терминальных записей.
 * - **Лог есть только у `kind: 'process'`.** У фонового саб-агента лога нет:
 *   его история живёт в дочерней сессии (`read_session_reference`).
 * - Тексты — только через ключи `shared/i18n` (ADR-041).
 */
import { z } from 'zod';
import { ToolCapability } from '@itphx/synth-shared';
import type {
  BackgroundRunKind,
  BackgroundRunRecord,
  BackgroundRunStatus,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '@itphx/synth-shared';
import type { BackgroundRunService } from '../background/service.js';
import type { ProcessService } from '../processes/service.js';
import type { SessionManager } from '../../sessions/manager.js';
import { isAborted, abortedResult } from './abort.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';

/**
 * Зависимости тулов из `ToolContext.extra` (упаковка — оркестратор).
 *
 * - `backgroundService` — реестр фоновых прогонов (ADR-111): список и запись
 *   прогона. Не задан — реестр недоступен (`process.tool.deps_unavailable`).
 * - `processService` — сервис фоновых шелл-процессов (PROP-097): чтение лога.
 *   Не задан — лог процесса недоступен (`process.tool.deps_unavailable`).
 * - `sessionManager` — менеджер сессий: дочерние сессии (расширение скоупа).
 *   Не задан — виден только прогон текущей сессии.
 */
export interface ProcessToolsExtra {
  backgroundService?: BackgroundRunService;
  processService?: ProcessService;
  sessionManager?: SessionManager;
}

/** Дефолтный размер выборки реестра. */
const DEFAULT_LIMIT = 20;

/** Абсолютный потолок выборки реестра. */
const MAX_LIMIT = 100;

/** Дефолтный предел выдачи лога, байт. */
const DEFAULT_LOG_LIMIT = 16_384;

/** Абсолютный потолок выдачи лога за один вызов, байт. */
const MAX_LOG_LIMIT = 65_536;

/** Предел длины команды/описания прогона в строке списка, символов. */
const MAX_TEXT_CHARS = 80;

/** Предел длины summary прогона-саб-агента, символов. */
const MAX_SUMMARY_CHARS = 2_000;

/** Статусы прогона (фильтр `process_list`). */
const RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled', 'limit', 'orphaned'] as const;

/** Виды фоновой работы (фильтр `process_list`). */
const RUN_KINDS = ['subagent', 'process'] as const;

/** Единый отказ «реестр недоступен» (сервис/реестр не подключены). */
function depsUnavailable(): ToolResult {
  return {
    content: sm('process.tool.deps_unavailable'),
    isError: true,
    metadata: { i18n: i18nMeta('process.tool.deps_unavailable') },
  };
}

/**
 * Единый отказ «прогон не найден» (нет такого **или** он вне скоупа).
 *
 * Одинаковый текст для обоих случаев: существование чужого прогона не
 * раскрывается (то же правило, что у `schedule.tool.not_found`).
 */
function runNotFound(runId: string): ToolResult {
  return {
    content: sm('process.tool.not_found', { id: runId }),
    isError: true,
    metadata: { i18n: i18nMeta('process.tool.not_found', { id: runId }) },
  };
}

/**
 * Найти прогон по id записи реестра (`bgr_…`) либо, для совместимости, по id
 * процесса у порта исполнения (`proc_…`).
 *
 * Зачем: уведомление о завершении процесса раньше несло в конверте
 * `processID="proc_…"`, а тулы ищут запись по `bgr_…` — модель, передавшая
 * `proc_…`, получала «не найден». Новые уведомления отдают `bgr_…`, но уже
 * записанные в историю уведомления могут нести `proc_…`, поэтому тулы
 * принимают оба id.
 */
async function resolveRun(
  registry: BackgroundRunService,
  runId: string,
): Promise<BackgroundRunRecord | null> {
  return (await registry.get(runId)) ?? (await registry.getByProcessId(runId));
}

/** Привести `limit` к допустимому виду: дефолт 20, потолок 100. */
function resolveLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(limit), MAX_LIMIT);
}

/** Привести предел лога к допустимому виду: дефолт 16 КиБ, потолок 64 КиБ. */
function resolveLogLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LOG_LIMIT;
  return Math.min(Math.floor(limit), MAX_LOG_LIMIT);
}

/** Обрезать текст до предела (многоточие — «обрезано»). */
function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Скоуп видимости: текущая сессия + её дочерние сессии.
 *
 * Дочерние сессии — саб-агенты (`task`): у фонового процесса, запущенного
 * внутри ребёнка, запись реестра принадлежит ребёнку (`sessionId` = id
 * ребёнка), поэтому без детей родитель не увидел бы свой же прогон.
 *
 * Сбой чтения детей не ломает тул — скоуп сужается до текущей сессии.
 */
async function resolveScope(ctx: ToolContext, extra?: ProcessToolsExtra): Promise<Set<string>> {
  const scope = new Set<string>();
  if (ctx.sessionId) scope.add(ctx.sessionId);
  const manager = extra?.sessionManager;
  if (!manager || !ctx.sessionId) return scope;
  try {
    const children = await manager.getChildren(ctx.sessionId, { light: true });
    for (const child of children) scope.add(child.id);
  } catch {
    // Скоуп сужаем до текущей сессии (fail-closed по видимости).
  }
  return scope;
}

/** Строка прогона для списка: машиночитаемые `key=value`. */
function formatRunLine(record: BackgroundRunRecord): string {
  const title = record.command ?? record.description ?? '';
  const exitCode = record.exitCode !== undefined ? String(record.exitCode) : '-';
  const signal = record.signal ?? '-';
  return [
    `- ${record.id}`,
    `kind=${record.kind}`,
    `status=${record.status}`,
    `cmd=${title ? truncate(title, MAX_TEXT_CHARS) : '-'}`,
    `started=${record.startedAt}`,
    `finished=${record.finishedAt ?? '-'}`,
    `exit_code=${exitCode}`,
    `signal=${signal}`,
    `child_session=${record.childSessionId ?? '-'}`,
  ].join(' | ');
}

/** Поля прогона для метаданных (id/status/kind — для UI и отладки). */
function runMetadata(record: BackgroundRunRecord): Record<string, unknown> {
  return { id: record.id, status: record.status, kind: record.kind };
}

// ─────────────────────────────── process_list ───────────────────────────────

const processListSchema = z
  .object({
    status: z
      .enum(RUN_STATUSES)
      .optional()
      .describe('Filter by status (running, completed, failed, cancelled, orphaned)'),
    kind: z
      .enum(RUN_KINDS)
      .optional()
      .describe('Filter by kind (subagent — background subagent, process — background shell command)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(`Maximum number of runs to return (default: ${DEFAULT_LIMIT}, max: ${MAX_LIMIT})`),
  })
  .strict();

export const processListTool: ToolDefinition = {
  name: 'process_list',
  description:
    'List background runs of the current session and its child sessions: background subagents and background shell commands. '
    + 'Returns the id, kind, status, command or description, start/finish time, exit code and the child session id. '
    + 'Use it to check whether a background job is still running or has finished; do not poll in a loop — '
    + 'a notification with the result arrives automatically. For a background subagent its history is available via read_session_reference.',
  parameters: processListSchema,
  capabilities: [ToolCapability.PROCESS],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);

    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      status?: BackgroundRunStatus;
      kind?: BackgroundRunKind;
      limit?: number;
    };

    const extra = ctx.extra as ProcessToolsExtra | undefined;
    const registry = extra?.backgroundService;
    if (!registry) return depsUnavailable();

    const limit = resolveLimit(params.limit);
    const scope = await resolveScope(ctx, extra);

    // Реестр фильтрует по одной сессии за раз — собираем по скоупу и сливаем.
    const collected: BackgroundRunRecord[] = [];
    for (const sessionId of scope) {
      const runs = await registry.list({
        sessionId,
        ...(params.status !== undefined ? { status: params.status } : {}),
        ...(params.kind !== undefined ? { kind: params.kind } : {}),
      });
      collected.push(...runs);
    }
    const runs = collected
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || a.id.localeCompare(b.id))
      .slice(0, limit);

    if (runs.length === 0) {
      return {
        content: sm('process.tool.empty'),
        metadata: { count: 0, runs: [], i18n: i18nMeta('process.tool.empty') },
      };
    }

    const lines = [
      sm('process.tool.header', { count: String(runs.length) }),
      ...runs.map(formatRunLine),
    ];
    return {
      content: lines.join('\n'),
      metadata: {
        count: runs.length,
        runs: runs.map(runMetadata),
      },
    };
  },
};

// ─────────────────────────────── process_logs ───────────────────────────────

const processLogsSchema = z
  .object({
    process_id: z
      .string()
      .min(1)
      .describe('Id of the background run record (bgr_...) or the process id at the execution port (proc_...); both are accepted'),
    stream: z
      .enum(['stdout', 'stderr', 'combined'])
      .optional()
      .describe(
        'Stream of the log to read: combined (default) — stdout and stderr interleaved in arrival order; '
        + 'stdout/stderr — the separate per-stream log (available for runs started after the streams '
        + 'were separated; older runs have no per-stream file)',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Offset in bytes from the beginning of the log'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LOG_LIMIT)
      .optional()
      .describe(`Maximum number of bytes of the log to return (default: ${DEFAULT_LOG_LIMIT}, max: ${MAX_LOG_LIMIT})`),
  })
  .strict();

export const processLogsTool: ToolDefinition = {
  name: 'process_logs',
  description:
    'Read the log of a background shell process by the id of its background run record (from process_list). '
    + 'A background subagent has no log: its history is in the child session (read_session_reference). '
    + 'By default the log is combined (stdout and stderr interleaved in arrival order). For runs started '
    + 'after the streams were separated you can also read stdout or stderr separately; older runs have no '
    + 'per-stream log file.',
  parameters: processLogsSchema,
  capabilities: [ToolCapability.PROCESS],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);

    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      process_id: string;
      stream?: 'stdout' | 'stderr' | 'combined';
      offset?: number;
      limit?: number;
    };

    const extra = ctx.extra as ProcessToolsExtra | undefined;
    const registry = extra?.backgroundService;
    if (!registry) return depsUnavailable();

    const record = await resolveRun(registry, params.process_id);
    if (!record) return runNotFound(params.process_id);

    // Скоуп: прогон другой сессии выглядит как отсутствующий (без утечки).
    const scope = await resolveScope(ctx, extra);
    if (!scope.has(record.sessionId)) return runNotFound(params.process_id);

    // У фонового саб-агента лога нет — отдаём summary и id дочерней сессии.
    if (record.kind === 'subagent') {
      const lines = [
        sm('process.tool.no_log'),
        formatRunLine(record),
        record.summary ? `summary: ${truncate(record.summary, MAX_SUMMARY_CHARS)}` : '',
        record.childSessionId
          ? sm('process.tool.child_history', { child_session: record.childSessionId })
          : '',
      ].filter((line) => line.length > 0);
      return {
        content: lines.join('\n'),
        metadata: {
          run_id: record.id,
          kind: record.kind,
          status: record.status,
          ...(record.childSessionId ? { child_session_id: record.childSessionId } : {}),
        },
      };
    }

    const service = extra?.processService;
    if (!service) return depsUnavailable();

    const offset = params.offset !== undefined && Number.isFinite(params.offset)
      ? Math.max(0, Math.floor(params.offset))
      : 0;
    const limit = resolveLogLimit(params.limit);
    const stream = params.stream ?? 'combined';
    const logs = await service.logs(record.id, { offset, limit, stream });
    if (!logs) {
      // Файла потока нет (прогон старше разделения потоков) — понятный ответ,
      // а не падение: модель видит, чего именно не хватает.
      if (stream !== 'combined') {
        return {
          content: [
            sm('process.tool.no_log'),
            `requested_stream=${stream} | log_stream=missing`,
            formatRunLine(record),
          ].join('\n'),
          metadata: {
            run_id: record.id,
            kind: record.kind,
            status: record.status,
            stream,
            i18n: i18nMeta('process.tool.no_log'),
          },
        };
      }
      return {
        content: sm('process.tool.no_log'),
        metadata: {
          run_id: record.id,
          kind: record.kind,
          status: record.status,
          i18n: i18nMeta('process.tool.no_log'),
        },
      };
    }

    const lines = [
      formatRunLine(record),
      `requested_stream=${stream} | log_stream=${stream}`,
      `next_offset=${logs.nextOffset} | total_bytes=${logs.totalBytes} | truncated=${logs.truncated === true}`,
      '--- log ---',
      logs.content,
      '--- end of log ---',
    ];
    return {
      content: lines.join('\n'),
      metadata: {
        run_id: record.id,
        kind: record.kind,
        status: record.status,
        next_offset: logs.nextOffset,
        total_bytes: logs.totalBytes,
        truncated: logs.truncated === true,
      },
    };
  },
};

// ─────────────────────────────── process_stop ───────────────────────────────

const processRefSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .describe('Id of the background run record (bgr_...) or the process id at the execution port (proc_...); both are accepted'),
  })
  .strict();

/** Прогон не выполняется (терминальный или без живого хэндла отмены). */
function notRunning(runId: string): ToolResult {
  return {
    content: sm('process.tool.not_running', { id: runId }),
    isError: true,
    metadata: { i18n: i18nMeta('process.tool.not_running', { id: runId }) },
  };
}

/** Прогон ещё выполняется — сначала `process_stop`. */
function stillRunning(runId: string): ToolResult {
  return {
    content: sm('process.tool.running', { id: runId }),
    isError: true,
    metadata: { i18n: i18nMeta('process.tool.running', { id: runId }) },
  };
}

/**
 * Найти прогон в скоупе «своя сессия + дочерние».
 *
 * `null` — прогона нет или он чужой (одинаковый ответ `process.tool.not_found`,
 * существование чужого ресурса не раскрывается).
 */
async function findRunInScope(
  ctx: ToolContext,
  extra: ProcessToolsExtra | undefined,
  registry: BackgroundRunService,
  runId: string,
): Promise<BackgroundRunRecord | null> {
  const record = await resolveRun(registry, runId);
  if (!record) return null;
  const scope = await resolveScope(ctx, extra);
  return scope.has(record.sessionId) ? record : null;
}

export const processStopTool: ToolDefinition = {
  name: 'process_stop',
  description:
    'Stop a running background run (a background subagent or a background shell command) by the id of its '
    + 'background run record (from process_list). The registry scope is the current session and its child sessions. '
    + 'Only running runs can be stopped; events process.stopped/process.exited are published by the service.',
  parameters: processRefSchema,
  capabilities: [ToolCapability.PROCESS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);

    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { id: string };

    const extra = ctx.extra as ProcessToolsExtra | undefined;
    const registry = extra?.backgroundService;
    if (!registry) return depsUnavailable();

    const record = await findRunInScope(ctx, extra, registry, params.id);
    if (!record) return runNotFound(params.id);
    if (record.status !== 'running') return notRunning(params.id);

    // Останавливаем/читаем по `record.id` (адрес записи реестра): `params.id`
    // мог быть `proc_…` (старый формат уведомления) — хэндлы и записи в порту
    // адресуются только по `bgr_…`.
    const stopped = await registry.stop(record.id);
    if (!stopped) return notRunning(params.id);

    // Статус мог обновиться асинхронно (терминальный переход публикует сервис).
    const updated = (await registry.get(record.id)) ?? record;
    return {
      content: sm('process.tool.stopping', { id: params.id }),
      metadata: {
        id: params.id,
        status: updated.status,
        kind: updated.kind,
        i18n: i18nMeta('process.tool.stopping', { id: params.id }),
      },
    };
  },
};

// ────────────────────────────── process_delete ──────────────────────────────

export const processDeleteTool: ToolDefinition = {
  name: 'process_delete',
  description:
    'Delete a finished background run record by its id (from process_list). Only terminal runs can be deleted; '
    + 'a running run must be stopped first with process_stop. The registry scope is the current session and its child sessions.',
  parameters: processRefSchema,
  capabilities: [ToolCapability.PROCESS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);

    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { id: string };

    const extra = ctx.extra as ProcessToolsExtra | undefined;
    const registry = extra?.backgroundService;
    if (!registry) return depsUnavailable();

    const record = await findRunInScope(ctx, extra, registry, params.id);
    if (!record) return runNotFound(params.id);
    if (record.status === 'running') return stillRunning(params.id);

    // Guard — в туле (сервисный `remove` намеренно тонкий делегат порта).
    // Удаляем по `record.id`: `params.id` мог быть `proc_…` (старый формат).
    const removed = await registry.remove(record.id);
    if (!removed) return runNotFound(params.id);

    return {
      content: sm('process.tool.deleted', { id: params.id }),
      metadata: {
        id: params.id,
        kind: record.kind,
        status: record.status,
        i18n: i18nMeta('process.tool.deleted', { id: params.id }),
      },
    };
  },
};
