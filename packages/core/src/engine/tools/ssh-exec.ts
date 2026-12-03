/**
 * PROP-124 §4: адресный ssh-тул `ssh_exec` — выполнение команды на удалённом
 * хосте по SSH.
 *
 * ## Границы (режим `tools`)
 *
 * - **argv, а не shell.** Команда собирается тулом: `ssh -F /dev/null [-p
 *   <port>] -o BatchMode=yes -o StrictHostKeyChecking=accept-new <user@host> --
 *   <argv…>`. Локальной оболочки нет (`command.kind:'argv'`), поэтому значение
 *   аргумента не может стать инъекцией. `-F /dev/null` отключает чтение
 *   пользовательского `~/.ssh/config` (иначе конфиг хоста мог бы подсунуть
 *   `ProxyCommand`/`LocalCommand` и обойти политику хостов). Разделитель `--`
 *   стоит **после** адреса: ssh трактует всё, что за ним, как удалённую
 *   команду — поэтому `-o`/`-F`/`-J`/`-l`/`-i` в `argv` остаются аргументами
 *   удалённой команды и локальный ssh их не исполнит (адрес/пользователь/порт
 *   задаются только полями).
 * - **Пользователь — обязателен.** Конфиг ssh не читается, поэтому
 *   «умолчательного» пользователя не существует: без явного `user` клиент
 *   подставил бы локального пользователя исполнителя (`node`) и получил бы
 *   `Permission denied (publickey,password)` — выглядит как сломанный тул.
 *   Поэтому `user` — обязательное поле схемы, а адрес всегда `user@host`.
 * - **Ключ — секрет вызова, а не аргумент.** Путь к приватному ключу в argv
 *   утекал бы в `ps`; вместо этого на время вызова поднимается эфемерный
 *   `ssh-agent` (`ExecSecret.mode = 'agent'`, PROP-124 §2), а материал ключа
 *   готовит **точка исполнения** (ADR-077, протокол 4).
 * - **Политика хоста/порта — до запуска.** Единый гейт
 *   (`engine/ssh/access.ts`, PROP-124 §3) проверяет `usages`/`agentIds`/
 *   `allowHosts`/`allowPorts` и **не раскрывает** ключ при отказе. Отказ
 *   возвращается моделью как `ToolResult` с ключом `ssh.access.<code>`;
 *   список ключей в текст не попадает.
 * - **Режим инстанса.** В режиме `ssh.mode = 'agent'` адресные ssh-тулы
 *   недоступны (`unavailable(policy)`, `engine/permission/availability.ts`):
 *   ключ выдаётся командам через `execute_shell`, и двух толкований быть не
 *   должно. В plan-режиме тул блокирует permission-слой (`isPlanBlockedTool`).
 *
 * ## Фон
 *
 * `background: true` — команда уходит в реестр фоновых прогонов
 * (`ProcessService.spawn`) и ход не блокируется. Секреты вызова едут вместе с
 * ней (PROP-124 §7) и в реестр/лог не попадают.
 */
import { z } from 'zod';
import { ToolCapability, normalizeTlsHost } from '@itphx/synth-shared';
import type { ToolContext, ToolDefinition, ToolResult } from '@itphx/synth-shared';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import { toSshSecret } from '../../git/ssh-env.js';
import { DEFAULT_MAX_OUTPUT_BYTES, isExecutionError } from '../../execution/ports/index.js';
import type { ExecSecret } from '../../execution/ports/index.js';
import { resolveExecutionPort } from '../../execution/tool-port.js';
import { resolveSshAccess, SshAccessError } from '../ssh/access.js';
import { sshAccessFailureResult, sshToolFailureResult } from '../ssh/result.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import { TIMEOUT_BG_LIMIT_MESSAGE, TIMEOUT_FG_LIMIT_MESSAGE, timeoutParam } from '../timeout.js';
import { isAborted, abortedResult } from './abort.js';
import { toolRuntimeRequires } from './runtime-deps.js';
import { MAX_OUTPUT_LENGTH } from './shell-detachable.js';
import { isSymlinkEscapeInRoots, pathEscapesWorkspaceResult, toolRoots } from './path-utils.js';
import type { ProcessService } from '../processes/service.js';
import { BackgroundLimitExceededError } from '../background/types.js';
import { BackgroundUnsupportedError } from '../processes/types.js';

/** Имя тула (используется в permission-группах, trust и authority). */
export const SSH_EXEC_TOOL = 'ssh_exec';

/**
 * Таймаут вызова по умолчанию, **секунды** (как у `execute_shell`).
 */
const DEFAULT_TIMEOUT_SEC = 120;

/**
 * Таймаут фонового вызова по умолчанию, секунды (сутки) — фоновый процесс
 * переживает ход агента, но не бесконечно.
 */
const DEFAULT_BACKGROUND_TIMEOUT_SEC = 86_400;

/** Верхняя граница таймаута в foreground, секунды (10 минут). */
const MAX_FG_TIMEOUT_SEC = 600;

/** Верхняя граница таймаута в background, секунды (сутки). */
const MAX_BG_TIMEOUT_SEC = 86_400;

/** Предел длины хоста, символов (RFC 1035 — длина DNS-имени). */
const MAX_HOST_LENGTH = 253;

/** Предел длины одного аргумента удалённой команды, символов. */
const MAX_ARGV_ITEM_LENGTH = 4096;

/** Предел числа аргументов удалённой команды. */
const MAX_ARGV_ITEMS = 256;

/**
 * Допустимые символы хоста.
 *
 * Только буквы/цифры/точка/двоеточие/дефис/подчёркивание: пробел и оболочка
 * исключены, ведущий дефис — тоже (иначе ssh примет хост за опцию).
 */
const HOST_RE = /^[A-Za-z0-9._:-]+$/;

/** Допустимые символы пользователя (POSIX-имя). */
const USER_RE = /^[A-Za-z0-9._-]+$/;

/** Зависимости тула из `ToolContext.extra` (упаковка — оркестратор). */
export interface SshExecExtra {
  /** Порт хранилища SSH-ключей (`StorageContext.sshKeys`, ADR-096/ADR-076). */
  sshKeyStore?: SSHKeyRepository;
  /** Сервис фоновых процессов (PROP-097) — нужен для `background: true`. */
  processService?: ProcessService;
  /** Фоновые прогоны разрешены инстансом (`background.enabled`). */
  backgroundEnabled?: boolean;
}

const sshExecSchema = z
  .object({
    host: z
      .string()
      .min(1)
      .max(MAX_HOST_LENGTH)
      .regex(HOST_RE, 'host may contain only letters, digits, dots, colons, dashes and underscores')
      .refine((value) => !value.startsWith('-'), 'host must not start with a dash')
      .describe('Target host (hostname or IP literal); the port and user are separate fields'),
    user: z
      .string()
      .min(1)
      .max(64)
      .regex(USER_RE, 'user may contain only letters, digits, dots, dashes and underscores')
      .refine((value) => !value.startsWith('-'), 'user must not start with a dash')
      .describe(
        'Remote user account (required — the ssh client config is not read, so there is no default '
        + 'user to fall back to; without it ssh would connect as the local user of the executor)',
      ),
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .optional()
      .describe('SSH port (default: 22; must be allowed by the key policy)'),
    key_id: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Id of the SSH key to use (see ssh_keys_list; omitted — the only suitable key is used)'),
    argv: z
      .array(
        z
          .string()
          .min(1)
          .max(MAX_ARGV_ITEM_LENGTH)
          .refine((value) => !value.includes('\0'), 'argument must not contain NUL characters'),
      )
      .min(1)
      .max(MAX_ARGV_ITEMS)
      .describe('Remote command as an argument list (no shell on the local side)'),
    timeout: timeoutParam({
      max: MAX_BG_TIMEOUT_SEC,
      // Верхняя граница — общий потолок фонового режима: текст отказа
      // говорит про background, а не про foreground (foreground-потолок
      // проверяет `.refine` ниже — по режиму).
      maxMessage: TIMEOUT_BG_LIMIT_MESSAGE,
      description:
        `Timeout in seconds (foreground: default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_FG_TIMEOUT_SEC}; `
        + `background: default ${DEFAULT_BACKGROUND_TIMEOUT_SEC}, max ${MAX_BG_TIMEOUT_SEC})`,
    }),
    background: z
      .boolean()
      .optional()
      .describe('Run the command in the background and return immediately (a notification arrives later)'),
  })
  .strict()
  // Потолок таймаута зависит от режима: foreground — 10 минут, background —
  // сутки. Режим задан соседним полем, поэтому проверка отдельная.
  .refine(
    (value) => value.background === true || value.timeout === undefined || value.timeout <= MAX_FG_TIMEOUT_SEC,
    { message: TIMEOUT_FG_LIMIT_MESSAGE, path: ['timeout'] },
  );

/** Параметры тула после валидации схемой. */
interface SshExecParams {
  host: string;
  user: string;
  port?: number;
  key_id?: string;
  argv: string[];
  timeout?: number;
  background?: boolean;
}

/**
 * Сборка argv-команды `ssh`.
 *
 * Порядок: `-F /dev/null` → `-p <port>` (только при заданном порте) →
 * `-o BatchMode=yes` → `-o StrictHostKeyChecking=accept-new` → адрес → `--` →
 * аргументы команды.
 *
 * - `-F /dev/null` — **пользовательский `~/.ssh/config` не читается**: иначе
 *   конфиг хоста мог бы подсунуть `ProxyCommand`/`LocalCommand`/`IdentityFile`
 *   и обойти политику хостов (PROP-124 §4: локального shell нет — значит, нет
 *   и опций из окружения пользователя);
 * - `-o BatchMode=yes` — без интерактивного пароля (вызов не должен висеть на
 *   prompt'е);
 * - `-o StrictHostKeyChecking=accept-new` — новый хост принимается, known_hosts
 *   обновляется (режим `accept-new` PROP-124 §6).
 * - **адрес — всегда с пользователем** (`user@host`): конфиг ssh не читается,
 *   поэтому «умолчательного» пользователя не существует — без явного `user`
 *   клиент подставил бы локального пользователя исполнителя (`node`) и получил
 *   бы `Permission denied (publickey,password)`.
 */
export function buildSshCommand(params: {
  host: string;
  user: string;
  port?: number;
  argv: string[];
}): { file: string; args: string[] } {
  const args: string[] = [];
  // Конфиг пользователя игнорируется — иначе `ProxyCommand` из `~/.ssh/config`
  // выполнился бы локально.
  args.push('-F', '/dev/null');
  if (params.port !== undefined) args.push('-p', String(params.port));
  args.push('-o', 'BatchMode=yes');
  args.push('-o', 'StrictHostKeyChecking=accept-new');
  args.push(`${params.user}@${params.host}`);
  // Разделитель: всё, что после него, — удалённая команда (опции ssh здесь
  // не действуют).
  args.push('--');
  args.push(...params.argv);
  return { file: 'ssh', args };
}

/** Отображение команды для текста результата и реестра фоновых прогонов. */
function formatCommandDisplay(command: { file: string; args: string[] }): string {
  return [command.file, ...command.args].join(' ');
}

export const sshExecTool: ToolDefinition = {
  name: SSH_EXEC_TOOL,
  description:
    'Run a command on a remote host over SSH (addressed access, instance mode "tools"). '
    + 'The command is passed as an argument list — no local shell is involved, so values cannot be '
    + 'injected. The host, port and user are separate fields; the user is required, because the ssh '
    + 'client config is not read (-F /dev/null) and there is no default user to fall back to — without '
    + 'it ssh would connect as the local user of the executor. The SSH key is chosen by id '
    + '(see ssh_keys_list) or automatically, and the host/port must be allowed by the key policy. '
    + 'The key is delivered through a temporary ssh-agent for the duration of the call — it never '
    + 'appears in the command line. Timeout in seconds: 120 by default (max 600 in foreground, '
    + 'up to 86400 in background mode). '
    + 'Set background=true to run the command in the background: it returns immediately and a '
    + 'notification with the result arrives automatically — do not poll for the status.',
  parameters: sshExecSchema,
  capabilities: [ToolCapability.SSH],
  recovery: 'tombstone',
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    // «Стоп» пришёл до запуска — команду не начинаем (см. tools/abort.ts).
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args ?? {});
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as SshExecParams;

    const host = normalizeTlsHost(params.host);
    if (!host) {
      return argErrorResult(this.name, `host: ${params.host}`);
    }

    const extra = (ctx.extra ?? {}) as SshExecExtra;
    const store = extra.sshKeyStore;
    if (!store) {
      return sshToolFailureResult('sshkeys.tool.deps_unavailable', {});
    }

    // Единый гейт (PROP-124 §3): режим `tools` — политика хостов/портов
    // обязательна; отказ происходит **до** раскрытия ключа и до запуска
    // команды.
    let secret: ExecSecret;
    try {
      const access = await resolveSshAccess({
        store,
        // Адресные тулы — семантика режима `tools`: политика хостов/портов
        // применяется. В режиме `agent` тул недоступен (см. availability.ts).
        mode: 'tools',
        purpose: 'ssh',
        ...(params.key_id ? { keyId: params.key_id } : {}),
        ...(ctx.agentRole ? { agentRole: ctx.agentRole } : {}),
        host,
        ...(params.port !== undefined ? { port: params.port } : {}),
      });
      // Доставка ключа — эфемерный ssh-agent (PROP-124 §2): путь к приватному
      // ключу в argv утекал бы в `ps`.
      secret = toSshSecret(access.key, 'agent');
    } catch (err) {
      if (err instanceof SshAccessError) {
        // Отказ гейта — общий контракт (engine/ssh/result.ts): тот же текст и
        // тот же машинный код, что у остальных адресных ssh-тулов.
        return await sshAccessFailureResult(err, {
          store,
          ...(params.key_id ? { keyId: params.key_id } : {}),
          ...(ctx.agentRole ? { agentRole: ctx.agentRole } : {}),
          host,
          ...(params.port !== undefined ? { port: params.port } : {}),
        });
      }
      // Ошибка хранилища (расшифровка/мастер-ключ) — тот же контракт, что у
      // остальных ssh-тулов.
      return sshToolFailureResult('sshkey.decrypt_failed', {
        id: params.key_id ?? '',
      });
    }

    const secrets = [secret];
    const command = buildSshCommand({
      host,
      user: params.user,
      ...(params.port !== undefined ? { port: params.port } : {}),
      argv: params.argv,
    });
    const displayCommand = formatCommandDisplay(command);
    // Таймаут — **секунды** (входной параметр тула); в порт уходит миллисекунды.
    const timeoutSec = params.background === true
      ? (params.timeout ?? DEFAULT_BACKGROUND_TIMEOUT_SEC)
      : (params.timeout ?? DEFAULT_TIMEOUT_SEC);
    const timeoutMs = timeoutSec * 1000;

    // Рабочий каталог — рабочий каталог сессии (containment как у
    // `execute_shell`): команда исполняется в периметре сессии.
    const cwd = ctx.workingDir;
    if (isSymlinkEscapeInRoots(toolRoots(ctx), cwd)) return pathEscapesWorkspaceResult(cwd);

    if (params.background === true) {
      return await startBackgroundProcess(params, command, displayCommand, cwd, timeoutSec, secrets, ctx);
    }

    try {
      const { stdout, stderr } = await resolveExecutionPort(ctx).execute({
        command: { kind: 'argv', file: command.file, args: command.args },
        // Бинарное требование тула (`ssh`) — в remote-режиме команда уходит в
        // адрес пула, где есть клиент SSH.
        requires: toolRuntimeRequires(SSH_EXEC_TOOL),
        cwd,
        timeoutMs,
        // «Стоп» (POST /sessions/:id/abort) убивает процесс SIGTERM.
        signal: ctx.abortSignal,
        maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
        env: { HOME: process.env.HOME || '/root' },
        // Секрет вызова (PROP-124 §2): ключ — в эфемерном ssh-agent у точки
        // исполнения; в control plane файла с ключом не остаётся.
        secrets,
      });

      let output = '';
      if (stdout) output += stdout;
      if (stderr) output += (output ? '\n--- stderr ---\n' : '') + stderr;

      if (output.length > MAX_OUTPUT_LENGTH) {
        output = output.slice(0, MAX_OUTPUT_LENGTH) + sm('tool.output_truncated');
      }

      return {
        content: output || sm('tool.empty_output'),
        metadata: {
          command: displayCommand,
          host,
          ...(params.port !== undefined ? { port: params.port } : {}),
          exitCode: 0,
          truncated: output.length > MAX_OUTPUT_LENGTH,
        },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены + частичный вывод.
      if (isAborted(ctx)) {
        const execError = err as { stdout?: string; stderr?: string };
        const partial = [execError.stdout, execError.stderr].filter(Boolean).join('\n');
        return abortedResult(this.name, partial || undefined);
      }

      // Нет клиента SSH в окружении исполнения.
      if (isExecutionError(err) && err.code === 'ENOENT') {
        return {
          content: sm('tool.binary_missing', { tool: this.name, binary: 'ssh' }),
          isError: true,
          metadata: {
            command: displayCommand,
            i18n: i18nMeta('tool.binary_missing', { tool: this.name, binary: 'ssh' }),
          },
        };
      }

      // Таймаут — actionable-текст (величина лимита + следующий шаг).
      if (isExecutionError(err) && err.reason === 'timeout') {
        return {
          content: sm('tool.shell_timeout', { timeout: String(timeoutSec) }),
          isError: true,
          metadata: {
            command: displayCommand,
            reason: 'timeout',
            timeout: timeoutSec,
            i18n: i18nMeta('tool.shell_timeout', { timeout: String(timeoutSec) }),
          },
        };
      }

      let output = '';
      if (isExecutionError(err)) {
        if (err.stdout) output += err.stdout;
        if (err.stderr) output += (output ? '\n--- stderr ---\n' : '') + err.stderr;
      }
      const message = isExecutionError(err)
        ? err.message || sm('tool.command_failed_default')
        : err instanceof Error
          ? err.message
          : String(err);
      output += (output ? '\n' : '') + sm('tool.shell_error', { message });

      return {
        content: output.slice(0, MAX_OUTPUT_LENGTH),
        isError: true,
        metadata: { command: displayCommand, exitCode: -1 },
      };
    }
  },
};

/**
 * Фоновый запуск (PROP-097): ход не блокируется, результат придёт
 * уведомлением.
 *
 * Команда уходит в порт **argv-формой** (без локальной оболочки) и несёт те же
 * секреты вызова, что и синхронный путь (PROP-124 §7).
 */
async function startBackgroundProcess(
  params: SshExecParams,
  command: { file: string; args: string[] },
  displayCommand: string,
  cwd: string,
  timeoutSec: number,
  secrets: ExecSecret[],
  ctx: ToolContext,
): Promise<ToolResult> {
  const extra = (ctx.extra ?? {}) as SshExecExtra;
  // Мастер-выключатель фоновой работы (`background.enabled`).
  if (extra.backgroundEnabled === false) {
    return sshToolFailureResult('process.background_disabled', {});
  }
  const service = extra.processService;
  if (!service || !ctx.sessionId) {
    return sshToolFailureResult('process.deps_unavailable', {});
  }

  try {
    const started = await service.spawn({
      sessionId: ctx.sessionId,
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      // Строка команды — только для показа в UI/реестре; исполняется argv.
      command: displayCommand,
      argv: { file: command.file, args: command.args },
      requires: toolRuntimeRequires(SSH_EXEC_TOOL),
      cwd,
      // Таймаут фонового процесса — всегда задан (дефолт — сутки).
      timeoutMs: timeoutSec * 1000,
      env: { HOME: process.env.HOME || '/root' },
      // Секреты вызова — на время жизни фонового процесса; в запись реестра
      // и в лог они не попадают.
      secrets,
    });
    const paramsMap = { id: started.processId, log: started.logPath };
    return {
      content: sm('background.started.process', paramsMap),
      metadata: {
        process_id: started.processId,
        background_run_id: started.runId,
        status: 'running',
        log_path: started.logPath,
        command: displayCommand,
        i18n: i18nMeta('background.started.process', paramsMap),
      },
    };
  } catch (err) {
    if (err instanceof BackgroundLimitExceededError) {
      return sshToolFailureResult('process.background_limit', { limit: String(err.limit) });
    }
    if (err instanceof BackgroundUnsupportedError) {
      return sshToolFailureResult('process.background_unsupported', {});
    }
    throw err;
  }
}
