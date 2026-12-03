import { z } from 'zod';
import { ToolCapability } from '@itphx/synth-shared';
import type { ToolContext, ToolDefinition, ToolResult } from '@itphx/synth-shared';
import { resolvePath, validateInputPath, isSymlinkEscapeInRoots, toolRoots, pathEscapesWorkspaceResult } from './path-utils.js';
import { deobfuscateText } from './obfuscation.js';
import { isAborted, abortedResult } from './abort.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import { resolveExecutionPort } from '../../execution/tool-port.js';
import { toolRuntimeRequires } from './runtime-deps.js';
import { DEFAULT_MAX_OUTPUT_BYTES, isExecutionError, type ExecSecret, type ExecutionError } from '../../execution/ports/index.js';
import { BackgroundLimitExceededError } from '../background/types.js';
import type { ActiveRunRegistry } from '../background/active-runs.js';
import { BackgroundUnsupportedError } from '../processes/types.js';
import type { ProcessService } from '../processes/service.js';
import { MAX_OUTPUT_LENGTH, combineShellStreams, isDetachableShellEnabled, runDetachableShell, stripShellStreams } from './shell-detachable.js';
import {
  TIMEOUT_BG_DEFAULT_SEC,
  TIMEOUT_BG_LIMIT_MESSAGE,
  TIMEOUT_BG_MAX_SEC,
  TIMEOUT_FG_DEFAULT_SEC,
  TIMEOUT_FG_LIMIT_MESSAGE,
  TIMEOUT_FG_MAX_SEC,
  timeoutParam,
} from '../timeout.js';

/**
 * Предел времени блокирующей shell-команты по умолчанию, **секунды**.
 *
 * 30 с оказывалось мало для обычной работы (сборка, тесты, `npm ci`), поэтому
 * дефолт — 2 минуты. Per-call параметр `timeout` (секунды) переопределяет его;
 * потолок зависит от режима: foreground — 10 минут (дальше — фоновый запуск,
 * а не ожидание), background — сутки (`0`/«без лимита» больше нет).
 */
const DEFAULT_TIMEOUT_SEC = TIMEOUT_FG_DEFAULT_SEC;

/** Таймаут фонового шелла по умолчанию, секунды (сутки). */
const DEFAULT_BACKGROUND_TIMEOUT_SEC = TIMEOUT_BG_DEFAULT_SEC;

/**
 * Зависимости тула из `ToolContext.extra` (упаковка — оркестратор).
 *
 * `processService` — сервис фоновых шелл-процессов (PROP-097). Не задан —
 * режим `background: true` недоступен (`process.deps_unavailable`).
 *
 * `backgroundEnabled` — фоновые прогоны разрешены инстансом (`background.enabled`).
 * `false` — режим `background: true` отказывает (`process.background_disabled`),
 * а detach-путь (ADR-113) не включается.
 *
 * `activeRuns` — реестр активных (блокирующих) прогонов сессии (ADR-111
 * §detach): вместе с `processService` делает foreground-запуск detach-готовым
 * (команда идёт через `spawnBackground`, `POST /sessions/:id/background`
 * переводит её в фон без перезапуска).
 *
 * `sshSecrets` — резолвер секретов вызова для режима `ssh.mode = 'agent'`
 * (PROP-124 §2): ключи роли агента доставляются точке исполнения на время
 * вызова (эфемерный `ssh-agent`). Резолвер собирает оркестратор — он же
 * решает политику (режим инстанса, роль агента, plan-режим). Не задан или
 * вернул пустой список — вызов идёт без ключей (обычное поведение).
 */
export interface ShellToolExtra {
  processService?: ProcessService;
  backgroundEnabled?: boolean;
  activeRuns?: ActiveRunRegistry;
  sshSecrets?: () => Promise<ExecSecret[]>;
}

export const executeShellTool: ToolDefinition = {
  name: 'execute_shell',
  description:
    'Execute a shell command (bash) and return its output (stdout and stderr). Use only for legitimate development tasks. '
    + 'Commands run in the project working directory, or in `cwd` when given (absolute or relative to the working directory). '
    + 'Timeout in seconds: 120 by default (set timeout to change it); at most 600 seconds in foreground, '
    + 'up to 86400 seconds in background mode. Do not use sleep to wait - run the command in the background instead. '
    + 'The interpreter is bash ([[ … ]], arrays, pipefail, ${var,,} work). If bash is not installed in the environment, the tool is unavailable. '
    + 'Prefer dedicated tools over shell commands when possible (read_file/list_directory/glob/grep_files and the git_* tools): they are safer and their output is structured. '
    + 'Large output is truncated (a truncation marker is appended) — filter the output in the command instead of dumping everything. '
    + 'Set background=true to run the command in the background: it returns immediately, the full output is written to a log file, and a notification with the result arrives automatically — do not poll for the status.',
  parameters: z.object({
    command: z.string().describe('The command to execute (e.g., "npm test", "ls -la")'),
    timeout: timeoutParam({
      max: TIMEOUT_BG_MAX_SEC,
      // Верхняя граница — общий потолок фонового режима: текст отказа
      // говорит про background, а не про foreground (foreground-потолок
      // проверяет `.refine` ниже — по режиму).
      maxMessage: TIMEOUT_BG_LIMIT_MESSAGE,
      description:
        'Timeout in seconds (foreground: default 120, max 600; background: default 86400, max 86400)',
    }),
    cwd: z.string().optional()
      .describe('Working directory for the command (absolute or relative to the working directory; defaults to working directory)'),
    background: z.boolean().optional()
      .describe('Run the command in the background and return immediately; a notification with the result arrives automatically (do not poll for the status)'),
  })
    // Потолок таймаута зависит от режима исполнения: в foreground — 10 минут
    // (дальше ход агента «подвесит»), в background — сутки. Отдельная проверка
    // нужна, потому что режим задан соседним полем, а не самим `timeout`.
    .refine(
      (value) => value.background === true || value.timeout === undefined || value.timeout <= TIMEOUT_FG_MAX_SEC,
      { message: TIMEOUT_FG_LIMIT_MESSAGE, path: ['timeout'] },
    ),
  capabilities: [ToolCapability.SHELL],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { command: string; timeout?: number; cwd?: string; background?: boolean };
    // Таймаут — **секунды** (входной параметр тула). В порт уходит миллисекунды:
    // перевод на границе, внутренние контракты остаются в мс.
    const timeoutSec = params.background === true
      ? (params.timeout ?? DEFAULT_BACKGROUND_TIMEOUT_SEC)
      : (params.timeout ?? DEFAULT_TIMEOUT_SEC);
    const timeoutMs = timeoutSec * 1000;
    if (params.cwd !== undefined) validateInputPath(params.cwd, 'cwd');
    const cwd = resolvePath(params.cwd, ctx.workingDir);
    if (isSymlinkEscapeInRoots(toolRoots(ctx), cwd)) return pathEscapesWorkspaceResult(cwd);

    // ADR-036: деобфускация в точке потребления — команда может содержать токен секрета (⟦SYNTH_SECRET_N⟧ либо ⟦SYNTH_SECRET:<адрес>⟧)
    const command = await deobfuscateText(ctx, params.command);

    // PROP-124 §2: секреты вызова (режим `ssh.mode = 'agent'`) — резолвит
    // оркестратор (политика: режим инстанса, роль агента, plan-режим).
    // Резолв — **один на вызов**: секреты одинаковы для синхронного,
    // фонового и detach-пути.
    const secrets = await resolveShellSecrets(ctx);

    // PROP-097: фоновый запуск — команда не блокирует ход, результат придёт
    // уведомлением (см. engine/processes).
    if (params.background === true) {
      return await startBackgroundProcess(params, command, cwd, ctx, secrets, timeoutSec);
    }

    // ADR-113 §«Detach идущего шелла»: когда хэндл процесса доступен (есть
    // реестр активных прогонов, сервис фоновых процессов и `spawnBackground`
    // у порта), команда идёт через `spawnBackground` — тот же результат в
    // обычном случае и возможность перевести её в фон без перезапуска.
    // Иначе — прежний путь через `execute` (поведение не меняется).
    const port = resolveExecutionPort(ctx);
    if (isDetachableShellEnabled(ctx, port)) {
      return await runDetachableShell({
        ctx,
        port,
        command,
        displayCommand: params.command,
        cwd,
        timeoutMs,
        secrets,
      });
    }

    try {
      // ADR-077: исполнение — через порт (inline-реализация повторяет
      // прежнее поведение: тот же бинарь, таймаут, maxBuffer 10 МБ и окружение
      // `{...process.env, HOME: process.env.HOME || '/root'}`).
      // Оболочка — **bash** явно: `/bin/sh` в образах это dash/busybox ash,
      // bash-синтаксис агентских команд там не работает.
      const { stdout, stderr } = await port.execute({
        command: { kind: 'shell', command, shell: 'bash' },
        // ADR-077: бинарное требование тула (`bash`) — в remote-режиме команда
        // уходит в адрес пула, где оболочка есть. Inline-режим поле игнорирует.
        requires: toolRuntimeRequires('execute_shell'),
        cwd,
        timeoutMs,
        // «Стоп» (POST /sessions/:id/abort → toolAbortController.abort) убивает
        // процесс SIGTERM — зомби-процессов не остаётся.
        signal: ctx.abortSignal,
        maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
        env: { HOME: process.env.HOME || '/root' },
        // Секреты вызова (PROP-124 §2) — ключи режима `ssh-агента` на время
        // вызова; при пустом списке поле в запрос не попадает.
        ...(secrets.length > 0 ? { secrets } : {}),
      });

      // Модели — текст **без** служебного ANSI-шума: shell идёт в PTY с
      // `TERM=xterm-256color`, поэтому программы включают цвета, а модель
      // получала `ESC[…m` (шум в контексте, лишние токены, искажённые
      // сравнения с путями/кодом). Нормализация — эталонная
      // (`stripTerminalAnsi`), raw остаётся в логе фонового прогона.
      const streams = stripShellStreams(stdout, stderr);
      let output = combineShellStreams(streams.stdout, streams.stderr);

      if (output.length > MAX_OUTPUT_LENGTH) {
        output = output.slice(0, MAX_OUTPUT_LENGTH) + sm('tool.output_truncated');
      }

      return {
        content: output || sm('tool.empty_output'),
        metadata: {
          command: params.command,
          exitCode: 0,
          truncated: output.length > MAX_OUTPUT_LENGTH,
          // Признак «цвет был снят осознанно»: иначе потеря цвета при разборе
          // выглядит как «команда его не печатала».
          ...(streams.ansiStripped ? { ansi_stripped: true } : {}),
        },
      };
    } catch (err: unknown) {
      const execError = err as ExecutionError;

      // Прерывание по «Стоп» — вернуть единый маркер отмены + частичный вывод
      if (isAborted(ctx)) {
        // Частичный вывод модели — тоже без служебного шума (формат прежний).
        const partialStreams = stripShellStreams(execError.stdout ?? '', execError.stderr ?? '');
        const partial = [partialStreams.stdout, partialStreams.stderr].filter(Boolean).join('\n');
        return abortedResult(this.name, partial || undefined);
      }

      // Fallback, если детекция окружения не сработала, а `bash` не установлен.
      if (execError.code === 'ENOENT') {
        return {
          content: sm('tool.binary_missing', { tool: this.name, binary: 'bash' }),
          isError: true,
          metadata: {
            command: params.command,
            i18n: i18nMeta('tool.binary_missing', { tool: this.name, binary: 'bash' }),
          },
        };
      }

      // Таймаут — actionable-текст (величина лимита + следующий шаг), а не
      // generic «Command failed»: модель должна понять причину и что делать.
      if (isExecutionError(err) && err.reason === 'timeout') {
        const streams = stripShellStreams(execError.stdout ?? '', execError.stderr ?? '');
        const partial = combineShellStreams(streams.stdout, streams.stderr);
        const message = sm('tool.shell_timeout', { timeout: String(timeoutSec) });
        return {
          content: (partial ? `${partial}\n` : '') + message,
          isError: true,
          metadata: {
            command: params.command,
            reason: 'timeout',
            timeout: timeoutSec,
            ...(streams.ansiStripped ? { ansi_stripped: true } : {}),
            i18n: i18nMeta('tool.shell_timeout', { timeout: String(timeoutSec) }),
          },
        };
      }

      const streams = stripShellStreams(execError.stdout ?? '', execError.stderr ?? '');
      let output = combineShellStreams(streams.stdout, streams.stderr);
      output += (output ? '\n' : '') + sm('tool.shell_error', { message: execError.message || sm('tool.command_failed_default') });

      return {
        content: output.slice(0, MAX_OUTPUT_LENGTH),
        isError: true,
        metadata: {
          command: params.command,
          exitCode: execError.code ?? -1,
          killed: execError.killed,
          ...(streams.ansiStripped ? { ansi_stripped: true } : {}),
        },
      };
    }
  },
};

/**
 * Фоновый запуск команды (PROP-097).
 *
 * Ход **не блокируется**: тул возвращает управление сразу, вывод процесса
 * пишется в лог, а по завершении приходит уведомление в сессию (сообщение
 * роли USER + автоход) и событие `process.exited`.
 *
 * Таймаут в фоне — по умолчанию сутки (86 400 с); явный `timeout` (секунды)
 * переопределяет его.
 */
async function startBackgroundProcess(
  params: { command: string; timeout?: number; background?: boolean },
  command: string,
  cwd: string,
  ctx: ToolContext,
  secrets: ExecSecret[],
  timeoutSec: number,
): Promise<ToolResult> {
  const extra = ctx.extra as ShellToolExtra | undefined;
  // Мастер-выключатель фоновой работы (`background.enabled`) — гейтит и
  // фоновый shell, не только фоновых саб-агентов (тул `task`).
  if (extra?.backgroundEnabled === false) {
    return {
      content: sm('process.background_disabled'),
      isError: true,
      metadata: { i18n: i18nMeta('process.background_disabled') },
    };
  }
  const service = extra?.processService;
  if (!service || !ctx.sessionId) {
    return {
      content: sm('process.deps_unavailable'),
      isError: true,
      metadata: { i18n: i18nMeta('process.deps_unavailable') },
    };
  }

  try {
    const started = await service.spawn({
      sessionId: ctx.sessionId,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      command,
      cwd,
      // Таймаут фонового процесса — всегда задан: дефолт — сутки, «без
      // лимита» больше нет (потолок фона — 86 400 с).
      timeoutMs: timeoutSec * 1000,
      env: { HOME: process.env.HOME || '/root' },
      // Секреты вызова (PROP-124 §7) — на время жизни фонового процесса;
      // в запись реестра и в лог они не попадают.
      ...(secrets.length > 0 ? { secrets } : {}),
    });
    return {
      content: sm('background.started.process', { id: started.processId, log: started.logPath }),
      metadata: {
        process_id: started.processId,
        background_run_id: started.runId,
        status: 'running',
        log_path: started.logPath,
        command: params.command,
        i18n: i18nMeta('background.started.process', { id: started.processId, log: started.logPath }),
      },
    };
  } catch (err) {
    if (err instanceof BackgroundLimitExceededError) {
      return {
        content: sm('process.background_limit', { limit: String(err.limit) }),
        isError: true,
        metadata: {
          background_run_limit: err.limitKind,
          i18n: i18nMeta('process.background_limit', { limit: String(err.limit) }),
        },
      };
    }
    if (err instanceof BackgroundUnsupportedError) {
      return {
        content: sm('process.background_unsupported'),
        isError: true,
        metadata: { i18n: i18nMeta('process.background_unsupported') },
      };
    }
    throw err;
  }
}

/**
 * Секреты вызова для текущего шелл-вызова (PROP-124 §2).
 *
 * Резолвер приходит из `ctx.extra.sshSecrets` (его собирает оркестратор) —
 * тул не знает ни режима инстанса, ни роли агента, ни режима хода: политику
 * решает вызывающий. Резолвера нет → вызов без секретов (обычное поведение).
 *
 * Ошибка резолвера **не роняет вызов**: команда уходит без ключа (гейт сам
 * логирует свои сбои) — иначе модель видела бы «ошибку» вместо результата
 * команды, хотя ключ был лишь дополнением.
 */
async function resolveShellSecrets(ctx: ToolContext): Promise<ExecSecret[]> {
  const extra = ctx.extra as ShellToolExtra | undefined;
  const resolver = extra?.sshSecrets;
  if (!resolver) return [];
  try {
    return (await resolver()) ?? [];
  } catch {
    return [];
  }
}
