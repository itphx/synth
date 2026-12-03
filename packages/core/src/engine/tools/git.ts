import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ToolCapability } from '@itphx/synth-shared';
import type { ToolDefinition, ToolContext, ToolResult } from '@itphx/synth-shared';
import { resolvePath, validateInputPath, isSymlinkEscapeInRoots, toolRoots, isInsideReal, pathEscapesWorkspaceResult } from './path-utils.js';
import { deobfuscateArgs } from './obfuscation.js';
import { isAborted, abortedResult } from './abort.js';
import { resolveRepoGitEnv, resolveProjectRepoEntry } from './git-ssh.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import type { SystemMessageKey } from '../system-messages.js';
import { resolveExecutionPort } from '../../execution/tool-port.js';
import { InlineExecutionPort } from '../../execution/inline-execution-port.js';
import { runtimeRequires } from './runtime-deps.js';
import { DEFAULT_MAX_OUTPUT_BYTES, isExecutionError, type ExecutionError, type ExecutionPort, type ExecSecret } from '../../execution/ports/index.js';
import { TIMEOUT_FG_MAX_SEC, msToTimeoutSec, timeoutParam } from '../timeout.js';

const MAX_GIT_OUTPUT = 20_000;

/**
 * Предел read-only git-операций (status/diff/log/show/blame/branch_list), мс.
 *
 * Чтение репозитория в норме укладывается в секунды; 30 с — предохранитель от
 * «зависшего» вызова (огромный репозиторий, сетевой файловый том), а не
 * нормальный лимит работы. Локальные изменяющие и сетевые операции имеют свои
 * пределы (`git.localTimeoutMs`/`git.networkTimeoutMs` из конфига).
 */
export const GIT_READ_TIMEOUT_MS = 30_000;

/**
 * Предел локальных изменяющих git-операций (commit/checkout/stash), мс —
 * дефолт, если инстанс не задал `git.localTimeoutMs`.
 */
const GIT_LOCAL_TIMEOUT_DEFAULT_MS = 120_000;

/**
 * Предел сетевых git-операций (push/pull), мс — дефолт, если инстанс не
 * задал `git.networkTimeoutMs`.
 */
const GIT_NETWORK_TIMEOUT_DEFAULT_MS = 300_000;

/**
 * Описание параметра `timeout` у git-тулов — одинаковое для всех (класс
 * операции задаёт дефолт, per-call — переопределяет).
 */
const GIT_TIMEOUT_DESCRIPTION =
  'Timeout in seconds. Defaults: 30 s for read-only commands, 120 s for local changes, 300 s for push/pull. '
  + 'Raise it for large repositories (max 600).';

/**
 * Схема параметра `timeout` git-тулов (одинаковая для всех): целое число
 * **секунд**, `1`…`600` (10 минут — дальше «фоновый запуск», а не ожидание).
 */
const gitTimeoutSchema = timeoutParam({
  max: TIMEOUT_FG_MAX_SEC,
  description: GIT_TIMEOUT_DESCRIPTION,
});

/**
 * Таймауты git-тулов из `ToolContext.extra` (конфиг инстанца).
 *
 * `gitLocalTimeoutMs` — локальные изменяющие операции; `gitNetworkTimeoutMs` —
 * сетевые (push/pull). Не заданы — дефолты класса (2 и 5 минут).
 */
interface GitTimeoutExtra {
  gitLocalTimeoutMs?: number;
  gitNetworkTimeoutMs?: number;
}

/** Предел локальных изменяющих операций — конфиг инстанса, иначе дефолт. */
function localTimeoutMs(ctx: { extra?: Record<string, unknown> }): number {
  const extra = ctx.extra as GitTimeoutExtra | undefined;
  return extra?.gitLocalTimeoutMs ?? GIT_LOCAL_TIMEOUT_DEFAULT_MS;
}

/** Предел сетевых операций (push/pull) — конфиг инстанса, иначе дефолт. */
function networkTimeoutMs(ctx: { extra?: Record<string, unknown> }): number {
  const extra = ctx.extra as GitTimeoutExtra | undefined;
  return extra?.gitNetworkTimeoutMs ?? GIT_NETWORK_TIMEOUT_DEFAULT_MS;
}

/**
 * Обёртка git-команд: signal (если передан) убивает процесс SIGTERM по «Стоп».
 * `env` (ADR-076 §T6) — дополнительные переменные окружения (например
 * `GIT_SSH_COMMAND`): объединяются с `process.env`, а не заменяют его.
 *
 * ADR-077: исполнение — через порт (`execution`). По умолчанию — inline:
 * те же argv без shell, `cwd`, таймаут 30 с, `maxBuffer` 10 МБ и окружение
 * `{...process.env, ...env}`.
 *
 * `timeoutMs` — последний необязательный аргумент (позиционные параметры
 * сохранены, чтобы не ломать существующие вызовы). `0` — без таймаута.
 *
 * `secrets` (ADR-077, протокол 4) — SSH-ключ как **секрет вызова**: он
 * доставляется точке исполнения на время вызова (в inline-режиме
 * материализуется локально, в remote-режиме — исполнителем). Путь к
 * временному файлу в control plane в контейнере исполнителя не существует,
 * поэтому прописывать его в `env` нельзя.
 */
export async function runGit(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  env?: Record<string, string>,
  execution?: ExecutionPort,
  secrets?: ExecSecret[],
  timeoutMs: number = GIT_READ_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await (execution ?? new InlineExecutionPort()).execute({
    command: { kind: 'argv', file: 'git', args },
    // ADR-077: бинарное требование (`git`) — в remote-режиме команда уходит в
    // адрес пула, где git есть. Все git-тулы в карте `TOOL_RUNTIME_DEP` → `git`.
    requires: runtimeRequires('git'),
    cwd,
    timeoutMs,
    signal,
    env,
    ...(secrets && secrets.length > 0 ? { secrets } : {}),
    maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
  });
  return { stdout, stderr };
}

/** ADR-076 §T6: `repo_path` выходит за пределы workspace проекта. */
export class RepoPathError extends Error {
  readonly code = 'git.repo_path_invalid';
  constructor(readonly repoPath: string) {
    super(`Invalid repository path: ${repoPath}`);
    this.name = 'RepoPathError';
  }
}

/**
 * Резолвит `repo_path` ОТНОСИТЕЛЬНО корня project.workspace. Путь не может
 * выходить за пределы workspace (containment): абсолютный либо `..`-выход →
 * `RepoPathError`. `.`/пустая строка — сам workspace.
 *
 * Containment учитывает симлинки: каталог репозитория не может быть (или
 * проходить через) симлинк, ведущий за пределы workspace — иначе git-операции
 * выполнялись бы во внешнем каталоге. Неразрешимый путь (битый симлинк/цикл) —
 * fail-closed (`RepoPathError`).
 */
export function resolveRepoCwd(repoPath: string, workingDir: string): string {
  if (isAbsolute(repoPath)) throw new RepoPathError(repoPath);
  const base = resolve(workingDir);
  const abs = resolve(base, repoPath);
  const rel = relative(base, abs);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new RepoPathError(repoPath);
  }
  if (!isInsideReal(base, abs)) throw new RepoPathError(repoPath);
  return abs;
}

/**
 * Рабочий каталог git-тула: приоритетно `repo_path` (относительно workspace,
 * containment), иначе legacy `path` (прежнее поведение `resolvePath`).
 *
 * ADR-114 §4: в сессии, привязанной к worktree, `repo_path` допускается
 * **только** `.` (или пусто) — корень worktree. Любой другой путь
 * (в т.ч. `..` и абсолютный) → `git.repo_path_invalid`: worktree — это
 * вторичная копия того же репозитория, отдельного вложенного репозитория
 * в ней нет. `path` (путь внутри репозитория) резолвится от `ctx.workingDir`
 * как обычно — база отсчёта теперь каталог worktree.
 */
function resolveGitCwd(
  params: { path?: string; repo_path?: string },
  ctx: ToolContext,
): string | ToolResult {
  if (params.repo_path !== undefined) {
    if (ctx.worktreeId !== undefined && params.repo_path !== '' && params.repo_path !== '.') {
      return {
        content: sm('git.repo_path_invalid', { path: params.repo_path }),
        isError: true,
        metadata: { i18n: i18nMeta('git.repo_path_invalid', { path: params.repo_path }) },
      };
    }
    try {
      return resolveRepoCwd(params.repo_path, ctx.workingDir);
    } catch {
      return {
        content: sm('git.repo_path_invalid', { path: params.repo_path }),
        isError: true,
        metadata: { i18n: i18nMeta('git.repo_path_invalid', { path: params.repo_path }) },
      };
    }
  }
  if (params.path !== undefined) validateInputPath(params.path, 'path');
  const resolved = resolvePath(params.path, ctx.workingDir);
  if (isSymlinkEscapeInRoots(toolRoots(ctx), resolved)) return pathEscapesWorkspaceResult(resolved);
  return resolved;
}

function truncateOutput(output: string): string {
  if (output.length <= MAX_GIT_OUTPUT) return output;
  return output.slice(0, MAX_GIT_OUTPUT) + '\n... (вывод обрезан)';
}

/** Первые `max` строк вывода (пустой хвост после последнего перевода строки не считается). */
function firstLines(output: string, max: number): string {
  const lines = output.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(0, max).join('\n');
}

/** Ошибка запуска процесса из-за отсутствия бинарника в окружении (ENOENT). */
function isBinaryMissing(err: unknown): boolean {
  return (err as ExecutionError | null)?.code === 'ENOENT';
}

/**
 * Fallback, если детекция окружения не сработала, а `git` не установлен:
 * локализованное `tool.binary_missing` вместо сырой ошибки запуска.
 */
function gitBinaryMissingResult(name: string, cwd: string): ToolResult {
  return {
    content: sm('tool.binary_missing', { tool: name, binary: 'git' }),
    isError: true,
    metadata: { cwd, i18n: i18nMeta('tool.binary_missing', { tool: name, binary: 'git' }) },
  };
}

/**
 * Результат таймаута git-тула — actionable-текст (величина лимита + что делать
 * дальше), а не «Command failed»: модель должна понять причину и следующий шаг.
 * Частичный вывод команды (если есть) сохраняется.
 */
function gitTimeoutResult(
  name: string,
  cwd: string,
  timeoutSec: number,
  err: ExecutionError,
): ToolResult {
  const partial = [err.stdout, err.stderr].filter(Boolean).join('\n');
  const message = sm('git.timeout', { tool: name, timeout: String(timeoutSec) });
  return {
    content: partial ? `${partial}\n${message}` : message,
    isError: true,
    metadata: {
      cwd,
      reason: 'timeout',
      timeout: timeoutSec,
      i18n: i18nMeta('git.timeout', { tool: name, timeout: String(timeoutSec) }),
    },
  };
}

/**
 * Значения параметров git-тулов, попадающие в argv, проверяются ДО запуска git.
 *
 * Git запускается без shell (`execFile` + массив argv), поэтому классическая
 * shell-инъекция невозможна — но значение, попавшее в argv отдельным элементом,
 * может оказаться НЕ аргументом, а git-флагом: `commit: "--output=/tmp/x"`
 * превращает `git diff` в писателя произвольного файла, `--ext-diff`/`--textconv`
 * запускают внешнюю команду, а `remote: "https://attacker.example/x"` уводит
 * push на произвольный хост. Значение приходит от модели, а модель может быть
 * направлена недоверенным содержимым (файл, документ, веб-страница) — значит
 * это расширение полномочий агента.
 *
 * Две линии защиты:
 *  1) allowlist формы значения (не может выразить флаг);
 *  2) явный запрет опасных опций (остаётся в силе, если allowlist ослабят).
 *
 * Строгость allowlist'а зависит от вида значения: `branch` — имя ветки,
 * `ref` — ревизия (с суффиксами `~`/`^`), `object` — объект `git show`
 * (`rev:path`).
 */
const GIT_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@+-]*$/;

/** Ревизия (`ref`): имя ветки + суффиксы `~`/`^` (`HEAD~1`, `main^2`). */
const GIT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@+~^-]*$/;

/**
 * Имя объекта для `git show`: дополнительно `:` (разделитель «ревизия:путь» —
 * `HEAD:src/file.ts` отдаёт blob/tree, это чтение) и ревизионные суффиксы
 * `~`/`^`. Ведущий `-` по-прежнему запрещён, поэтому значение не станет
 * опцией git (`--output=…` остаётся вне allowlist).
 */
const GIT_OBJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@+~^:-]*$/;

/** Имя remote: буквы/цифры и `._-` — без `/`, `:`, `@` (URL невозможен). */
const GIT_REMOTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Явно запрещённые опции git: произвольная запись файла (`--output`), запуск
 * внешних команд (`--ext-diff`, `--textconv`, `--exec`), принудительные
 * refspec-операции (`--mirror`, `--force`, `--delete`) и прочие.
 */
const FORBIDDEN_GIT_OPTIONS = new Set([
  '--output',
  '--ext-diff',
  '--textconv',
  '--no-index',
  '--exec',
  '--upload-pack',
  '--receive-pack',
  '--force',
  '--force-with-lease',
  '--mirror',
  '--all',
  '--prune',
  '--delete',
  '--orphan',
  '--detach',
  '--set-upstream',
  '--push-option',
]);

/** Тип значения параметра git-тула (определяет allowlist). */
export type GitValueKind = 'ref' | 'branch' | 'remote' | 'object';

/**
 * Проверяет значение параметра git-тула. `null` — значение допустимо, иначе
 * причина отказа (без префикса с именем параметра).
 */
export function validateGitValue(value: string, kind: GitValueKind): string | null {
  if (!value) return 'must not be empty';

  // Значение, начинающееся с `-`, git прочитает как опцию — запрещаем явно.
  if (value.startsWith('-')) {
    const option = value.split('=', 1)[0] ?? value;
    if (FORBIDDEN_GIT_OPTIONS.has(option)) {
      return `the git option "${option}" is not allowed here`;
    }
    return 'must not start with "-" (git would read it as an option)';
  }

  // Refspec (`src:dst`) — не имя ветки: mirror-push, удаление ветки на remote.
  // Исключение — вид `object` (`git show HEAD:src/file.ts`): двоеточие там
  // разделяет ревизию и путь, а не описывает направление записи.
  if ((kind === 'ref' || kind === 'branch') && value.includes(':')) {
    return 'must be a plain name, not a refspec (":" is not allowed)';
  }

  const pattern = kind === 'remote'
    ? GIT_REMOTE_PATTERN
    : kind === 'object'
      ? GIT_OBJECT_PATTERN
      : kind === 'branch' ? GIT_BRANCH_PATTERN : GIT_REF_PATTERN;
  if (!pattern.test(value)) {
    if (kind === 'remote') {
      return 'must be a remote name (letters, digits, ".", "_", "-") — a URL is not allowed';
    }
    if (kind === 'object') {
      return 'must be an object name: a commit/branch name (letters, digits, ".", "_", "/", "@", "+", "-", "~", "^") '
        + 'or "revision:path" ("HEAD:src/file.ts")';
    }
    if (kind === 'branch') {
      return 'must be a branch name (letters, digits, ".", "_", "/", "@", "+", "-")';
    }
    return 'must be a commit/branch name (letters, digits, ".", "_", "/", "@", "+", "-", "~", "^")';
  }
  return null;
}

/** Сравнение URL репозитория: хвостовой `/` и `.git` несущественны. */
function sameGitUrl(a: string, b: string): boolean {
  const normalize = (url: string): string => url.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  return normalize(a) === normalize(b);
}

/**
 * ADR-076: проверка remote для сетевых git-тулов (`git_push`/`git_pull`).
 *
 * Remote обязан существовать в репозитории И указывать на репозиторий,
 * зарегистрированный в проекте (`project.repos`) — иначе содержимое репозитория
 * можно выгрузить на произвольный хост в обход egress-адресной политики
 * (ADR-099): git-дочерние процессы через неё не идут. `null` — remote корректен.
 */
async function resolveRegistryRemote(
  ctx: ToolContext,
  cwd: string,
  remote: string,
  mode: 'push' | 'pull',
): Promise<string | null> {
  const lookup = await resolveProjectRepoEntry(ctx, cwd);
  if (lookup.kind === 'no_project') {
    return 'the session has no project — the remote cannot be verified against the project registry';
  }
  if (lookup.kind === 'not_registered') {
    return 'the repository is not registered in the project — register it first';
  }
  const registeredUrl = lookup.url;
  if (!registeredUrl) {
    return 'the repository is registered in the project without a URL — there is no configured remote';
  }

  let url = '';
  try {
    const { stdout } = await runGit(
      mode === 'push' ? ['remote', 'get-url', '--push', remote] : ['remote', 'get-url', remote],
      cwd,
      ctx.abortSignal,
      undefined,
      resolveExecutionPort(ctx),
    );
    url = stdout.trim().split('\n')[0]?.trim() ?? '';
  } catch (err: unknown) {
    if (isBinaryMissing(err)) return 'the git binary is not available in the environment';
    url = '';
  }
  if (!url) return `remote "${remote}" is not configured in the repository`;
  if (!sameGitUrl(url, registeredUrl)) {
    return `remote "${remote}" does not point to the repository registered for the project`;
  }
  return null;
}

export const gitStatusTool: ToolDefinition = {
  name: 'git_status',
  description: 'Show the working tree status — current branch, staged/unstaged changes, untracked files.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_READ],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : GIT_READ_TIMEOUT_MS;

    try {
      const { stdout } = await runGit(['status', '--porcelain', '--branch'], cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      // `--branch` печатает шапку `## <ветка>` всегда, даже в чистом репозитории:
      // наличие вывода ≠ наличие изменений. Считаем по строкам, кроме шапки.
      // Саму шапку из `content` не убираем — она полезна модели.
      const changeLines = stdout
        .split('\n')
        .filter((line) => line.trim().length > 0 && !line.startsWith('##'));
      return {
        content: stdout || '(чистая рабочая директория)',
        metadata: { cwd, hasChanges: changeLines.length > 0 },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git status: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitDiffTool: ToolDefinition = {
  name: 'git_diff',
  description: 'Show changes between commits, commit and working tree, etc. Shows unstaged diff by default.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    staged: z.boolean().optional().describe('Show staged changes (default: false)'),
    commit: z.string().optional().describe('Compare with specific commit hash (a commit/branch name — not a git option)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_READ],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; staged?: boolean; commit?: string; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : GIT_READ_TIMEOUT_MS;

    // Значение от модели не должно стать флагом git (`--output=…`, `--ext-diff`).
    // Пустая строка — как и раньше, просто не попадает в argv.
    if (params.commit) {
      const commitError = validateGitValue(params.commit, 'ref');
      if (commitError) return argErrorResult(this.name, `commit: ${commitError}`);
    }

    try {
      // `--` перед commit НЕ ставим: в `git diff` он переключает разбор на
      // pathspec (`git diff -- <rev>` — уже не ревизия, а путь). Защита — allowlist.
      // `--no-ext-diff`/`--no-textconv` — внешние diff-драйверы и textconv
      // (в т.ч. из `.gitattributes` недоверенного репозитория) не запускаются.
      const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
      if (params.staged) diffArgs.push('--staged');
      if (params.commit) diffArgs.push(params.commit);

      const { stdout } = await runGit(diffArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      const output = stdout || '(нет изменений)';

      return {
        content: output.length > 20_000 ? output.slice(0, 20_000) + '\n... (diff обрезан)' : output,
        metadata: { cwd, hasChanges: stdout.length > 0 },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git diff: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitLogTool: ToolDefinition = {
  name: 'git_log',
  description: 'Show commit logs. Compact one-line output: short hash and subject for each commit.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    max_count: z.number().int().min(1).max(100).optional().default(10)
      .describe('Maximum number of commits to show (default: 10)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_READ],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; max_count?: number; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : GIT_READ_TIMEOUT_MS;

    try {
      const { stdout } = await runGit(
        ['log', `-${params.max_count ?? 10}`, '--oneline', '--decorate'],
        cwd,
        ctx.abortSignal,
        undefined,
        execution,
        undefined,
        timeoutMs,
      );
      return {
        content: stdout || '(нет коммитов)',
        metadata: { cwd, count: stdout.split('\n').filter(Boolean).length },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git log: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitCommitTool: ToolDefinition = {
  name: 'git_commit',
  description: 'Create a new commit with all staged changes. Uses git commit -m.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    message: z.string().describe('Commit message'),
    allow_empty: z.boolean().optional().default(false).describe('Allow empty commit (default: false)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; message: string; allow_empty?: boolean; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    // Локальная изменяющая операция — предел из конфига инстанца
    // (`git.localTimeoutMs`), иначе дефолт класса.
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : localTimeoutMs(ctx);

    // ADR-036: деобфускация в точке потребления — message может содержать токен секрета (⟦SYNTH_SECRET_N⟧ либо ⟦SYNTH_SECRET:<адрес>⟧)
    const restored = (await deobfuscateArgs(ctx, params)) as { path?: string; repo_path?: string; message: string; allow_empty?: boolean; timeout?: number };

    try {
      const commitArgs = ['commit', '-m', restored.message];
      if (restored.allow_empty) commitArgs.push('--allow-empty');

      const { stdout, stderr } = await runGit(commitArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      return {
        content: stdout || stderr || 'Коммит создан',
        metadata: { cwd, message: params.message },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git commit: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitPushTool: ToolDefinition = {
  name: 'git_push',
  description: 'Push commits to the remote repository. Uses git push.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    remote: z.string().optional().default('origin')
      .describe('Remote name (default: origin). Must be a remote configured in the repository and registered in the project — a URL is not allowed'),
    branch: z.string().optional().describe('Branch name to push (default: current branch). A plain branch name — a refspec is not allowed'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; remote?: string; branch?: string; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    // Сетевая операция — предел из конфига инстанса (`git.networkTimeoutMs`),
    // иначе дефолт класса.
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : networkTimeoutMs(ctx);

    // ADR-036: деобфускация в точке потребления — remote/branch могут содержать ⟦SYNTH_SECRET_N⟧
    const restored = (await deobfuscateArgs(ctx, params)) as { path?: string; repo_path?: string; remote?: string; branch?: string; timeout?: number };

    const remote = restored.remote ?? 'origin';
    const branch = restored.branch;

    // Значения от модели не должны стать флагом git (`--force`) или refspec
    // (`+refs/heads/*:refs/heads/*` — mirror-push, `:refs/heads/x` — удаление ветки).
    const remoteError = validateGitValue(remote, 'remote');
    if (remoteError) return argErrorResult(this.name, `remote: ${remoteError}`);
    if (branch) {
      const branchError = validateGitValue(branch, 'branch');
      if (branchError) return argErrorResult(this.name, `branch: ${branchError}`);
    }

    // ADR-076: remote обязан быть зарегистрирован в проекте — иначе push ушёл бы
    // на произвольный хост (обход egress-адресной политики, ADR-099).
    const registryError = await resolveRegistryRemote(ctx, cwd, remote, 'push');
    if (registryError) return argErrorResult(this.name, `remote: ${registryError}`);

    // ADR-076 §T6: SSH-окружение по реестру проекта (сетевой тул).
    const ssh = await resolveRepoGitEnv(ctx, cwd);
    if (ssh.error) {
      return {
        content: sm(ssh.error as SystemMessageKey, ssh.errorParams),
        isError: true,
        metadata: { cwd, i18n: i18nMeta(ssh.error, ssh.errorParams) },
      };
    }

    try {
      // `--` перед remote: git push/pull принимают его как конец опций, поэтому
      // remote/branch не могут быть прочитаны как флаги; смысл команды тот же.
      const pushArgs = ['push', '--', remote];
      if (branch) pushArgs.push(branch);

      const { stdout, stderr } = await runGit(pushArgs, cwd, ctx.abortSignal, undefined, execution, ssh.secrets, timeoutMs);
      return {
        content: stdout || stderr || 'git push выполнен',
        metadata: { cwd, remote: params.remote, branch: params.branch },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git push: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    } finally {
      await ssh.cleanup();
    }
  },
};

export const gitPullTool: ToolDefinition = {
  name: 'git_pull',
  description: 'Pull changes from the remote repository. Uses git pull.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    remote: z.string().optional().default('origin')
      .describe('Remote name (default: origin). Must be a remote configured in the repository and registered in the project — a URL is not allowed'),
    branch: z.string().optional().describe('Branch name to pull (default: current tracking branch). A plain branch name — a refspec is not allowed'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; remote?: string; branch?: string; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    // Сетевая операция — предел из конфига инстанса (`git.networkTimeoutMs`),
    // иначе дефолт класса.
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : networkTimeoutMs(ctx);

    // ADR-036: деобфускация в точке потребления — remote/branch могут содержать ⟦SYNTH_SECRET_N⟧
    const restored = (await deobfuscateArgs(ctx, params)) as { path?: string; repo_path?: string; remote?: string; branch?: string; timeout?: number };

    const remote = restored.remote ?? 'origin';
    const branch = restored.branch;

    // Значения от модели не должны стать флагом git или refspec'ом.
    const remoteError = validateGitValue(remote, 'remote');
    if (remoteError) return argErrorResult(this.name, `remote: ${remoteError}`);
    if (branch) {
      const branchError = validateGitValue(branch, 'branch');
      if (branchError) return argErrorResult(this.name, `branch: ${branchError}`);
    }

    // ADR-076: remote обязан быть зарегистрирован в проекте — иначе pull ушёл бы
    // на произвольный хост (обход egress-адресной политики, ADR-099).
    const registryError = await resolveRegistryRemote(ctx, cwd, remote, 'pull');
    if (registryError) return argErrorResult(this.name, `remote: ${registryError}`);

    // ADR-076 §T6: SSH-окружение по реестру проекта (сетевой тул).
    const ssh = await resolveRepoGitEnv(ctx, cwd);
    if (ssh.error) {
      return {
        content: sm(ssh.error as SystemMessageKey, ssh.errorParams),
        isError: true,
        metadata: { cwd, i18n: i18nMeta(ssh.error, ssh.errorParams) },
      };
    }

    try {
      // `--` перед remote: конец опций — remote/branch не читаются как флаги.
      const pullArgs = ['pull', '--', remote];
      if (branch) pullArgs.push(branch);

      const { stdout, stderr } = await runGit(pullArgs, cwd, ctx.abortSignal, undefined, execution, ssh.secrets, timeoutMs);
      return {
        content: stdout || stderr || 'git pull выполнен',
        metadata: { cwd, remote: params.remote, branch: params.branch },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git pull: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    } finally {
      await ssh.cleanup();
    }
  },
};

export const gitCheckoutTool: ToolDefinition = {
  name: 'git_checkout',
  description: 'Switch branches or restore files. Uses git checkout.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    target: z.string().describe('Branch name or commit hash to checkout (not a git option)'),
    create_branch: z.boolean().optional().default(false).describe('Create a new branch before checkout (-b flag)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; target: string; create_branch?: boolean; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    // Локальная изменяющая операция — предел из конфига инстанца
    // (`git.localTimeoutMs`), иначе дефолт класса.
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : localTimeoutMs(ctx);

    // ADR-036: деобфускация в точке потребления — target может содержать токен секрета (⟦SYNTH_SECRET_N⟧ либо ⟦SYNTH_SECRET:<адрес>⟧)
    const restored = (await deobfuscateArgs(ctx, params)) as { path?: string; repo_path?: string; target: string; create_branch?: boolean; timeout?: number };

    // Значение от модели не должно стать флагом git (`-f`, `-B`, `--orphan`).
    const targetError = validateGitValue(restored.target, 'ref');
    if (targetError) return argErrorResult(this.name, `target: ${targetError}`);

    try {
      // `--` перед target НЕ ставим: в `git checkout` он означает «восстановить
      // пути», а не «вот ветка» (`git checkout -- <branch>` — pathspec, не ветка).
      const checkoutArgs = ['checkout'];
      if (restored.create_branch) checkoutArgs.push('-b');
      checkoutArgs.push(restored.target);

      const { stdout, stderr } = await runGit(checkoutArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      return {
        content: stdout || stderr || `Переключён на ${params.target}`,
        metadata: { cwd, target: params.target, createdBranch: params.create_branch },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git checkout: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitBranchListTool: ToolDefinition = {
  name: 'git_branch_list',
  description: 'List all branches in the repository. Marks the current branch with an asterisk.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    all: z.boolean().optional().default(false).describe('Include remote branches (default: false)'),
    verbose: z.boolean().optional().default(false).describe('Show last commit and tracking info (default: false)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_READ],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; all?: boolean; verbose?: boolean; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : GIT_READ_TIMEOUT_MS;

    try {
      const branchArgs = ['branch'];
      // `--all` и `-v`/`-vv` независимы: раньше при `verbose` уходил только
      // `-vv`, и remote-ветки из вывода пропадали (`all` игнорировался).
      if (params.all) branchArgs.push('--all');
      if (params.verbose) {
        branchArgs.push(params.all ? '-vv' : '-v');
      } else if (!params.all) {
        branchArgs.push('--format=%(refname:short)');
      }

      const { stdout, stderr } = await runGit(branchArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      if (stderr) {
        return { content: `Ошибка git branch: ${stderr.trim()}`, isError: true, metadata: { cwd } };
      }

      if (!stdout.trim()) {
        return { content: '(веток не найдено)', metadata: { cwd } };
      }

      let output = stdout.trimEnd();
      if (!params.verbose && !params.all) {
        const current = (await runGit(['branch', '--show-current'], cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs)).stdout.trim();
        if (current) {
          output = stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => (line === current ? `* ${line}` : `  ${line}`))
            .join('\n');
        }
      }

      return { content: truncateOutput(output), metadata: { cwd, count: stdout.split('\n').filter(Boolean).length } };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git branch: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitShowTool: ToolDefinition = {
  name: 'git_show',
  description: 'Show various types of git objects (commits, tags, trees, blobs).',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    object: z.string().optional().default('HEAD')
      .describe('Object name — commit hash, tag, branch, revision with suffix ("HEAD~1", "HEAD^2") or "revision:path" for a tree/blob ("HEAD:src/file.ts") (default: HEAD). Not a git option'),
    stat: z.boolean().optional().default(true).describe('Show diffstat summary (default: true)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_READ],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; object?: string; stat?: boolean; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : GIT_READ_TIMEOUT_MS;

    // Значение от модели не должно стать флагом git (`--output=…`, `--ext-diff`).
    // Вид `object` дополнительно разрешает `HEAD:src/file.ts` (blob/tree) и
    // ревизионные суффиксы `HEAD~1`/`HEAD^2` — то, что обещает описание тула.
    const object = params.object ?? 'HEAD';
    const objectError = validateGitValue(object, 'object');
    if (objectError) return argErrorResult(this.name, `object: ${objectError}`);

    try {
      // `--` перед object НЕ ставим: в `git show` он переключает разбор на
      // pathspec (`git show -- <obj>` — уже не объект, а путь). Защита — allowlist.
      // `--no-ext-diff`/`--no-textconv` — внешние diff-драйверы и textconv не запускаются.
      const showArgs = ['show', '--no-ext-diff', '--no-textconv'];
      if (params.stat) showArgs.push('--stat');
      showArgs.push(object);

      const { stdout, stderr } = await runGit(showArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      if (stderr) {
        return { content: `Ошибка git show: ${stderr.trim()}`, isError: true, metadata: { cwd } };
      }

      return {
        content: truncateOutput(stdout || '(объект пуст)'),
        metadata: { cwd, object: params.object },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git show: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};

export const gitBlameTool: ToolDefinition = {
  name: 'git_blame',
  description: 'Show what revision and author last modified each line of a file.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    file: z.string().describe('Path to the file to blame (relative to the repository root)'),
    max_count: z.number().int().min(1).optional()
      .describe('Limit the number of lines to show (with line_range — truncate its output)'),
    line_range: z.string().optional().describe('Line range to blame, e.g. "1,10"'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_READ],
  recovery: 'replay',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as { path?: string; repo_path?: string; file: string; max_count?: number; line_range?: string; timeout?: number };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : GIT_READ_TIMEOUT_MS;

    try {
      const blameArgs = ['blame'];
      // `--max-count` у `git blame` считает КОММИТЫ, а не строки (одна запись
      // на коммит → все его строки). Лимит строк выражается только диапазоном:
      // без `line_range` — `-L 1,<N>`; с `line_range` — диапазон остаётся
      // пользовательским, а вывод обрезается до N строк ниже.
      if (params.max_count && !params.line_range) blameArgs.push('-L', `1,${params.max_count}`);
      if (params.line_range) blameArgs.push('-L', params.line_range);
      blameArgs.push('--', params.file);

      const { stdout, stderr } = await runGit(blameArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      if (stderr) {
        return { content: `Ошибка git blame: ${stderr.trim()}`, isError: true, metadata: { cwd, file: params.file } };
      }

      const output = params.max_count && params.line_range
        ? firstLines(stdout, params.max_count)
        : stdout;

      return {
        content: truncateOutput(output || '(нет данных blame)'),
        metadata: { cwd, file: params.file, count: output.split('\n').filter(Boolean).length },
      };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git blame: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd, file: params.file },
      };
    }
  },
};

export const gitStashTool: ToolDefinition = {
  name: 'git_stash',
  description: 'Stash changes in the working directory for later use. Actions: push, pop, list, show, drop, apply.',
  parameters: z.object({
    path: z.string().optional().describe('Path to the git repository (absolute or relative to the working directory; defaults to working directory)'),
    repo_path: z.string().optional().describe('Repository path relative to the project workspace (must stay inside it; "." — workspace root)'),
    action: z.enum(['push', 'pop', 'list', 'show', 'drop', 'apply']).optional().default('push')
      .describe('Stash action (default: push)'),
    message: z.string().optional().describe('Stash message (for push)'),
    stash_index: z.number().int().min(0).optional().describe('Stash index (for pop, show, drop, apply)'),
    include_untracked: z.boolean().optional().default(false).describe('Include untracked files in stash (default: false)'),
    timeout: gitTimeoutSchema,
  }),
  capabilities: [ToolCapability.GIT_WRITE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    // «Стоп» пришёл до запуска — git-команда не стартует (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return { content: `Ошибка аргументов инструмента "${this.name}": ${parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`, isError: true };
    }
    const params = parsed.data as {
      path?: string;
      repo_path?: string;
      action?: 'push' | 'pop' | 'list' | 'show' | 'drop' | 'apply';
      message?: string;
      stash_index?: number;
      include_untracked?: boolean;
      timeout?: number;
    };
    const cwd = resolveGitCwd(params, ctx);
    if (typeof cwd !== 'string') return cwd;
    // ADR-077: порт исполнения (внедрённый — из `ctx.extra`, иначе inline).
    const execution = resolveExecutionPort(ctx);
    const action = params.action ?? 'push';
    // Локальная изменяющая операция (apply/pop меняют рабочее дерево) —
    // предел из конфига инстанца (`git.localTimeoutMs`), иначе дефолт класса.
    const timeoutMs = params.timeout !== undefined ? params.timeout * 1000 : localTimeoutMs(ctx);

    // ADR-036: деобфускация в точке потребления — message может содержать токен секрета (⟦SYNTH_SECRET_N⟧ либо ⟦SYNTH_SECRET:<адрес>⟧)
    const restored = (await deobfuscateArgs(ctx, params)) as typeof params;

    try {
      const stashArgs = ['stash'];
      let result: { stdout: string; stderr: string };

      if (action === 'list') {
        stashArgs.push('list');
        result = await runGit(stashArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
        if (result.stderr) {
          return { content: `Ошибка git stash: ${result.stderr.trim()}`, isError: true, metadata: { cwd } };
        }
        return { content: truncateOutput(result.stdout.trim() || '(нет stash-записей)'), metadata: { cwd } };
      }

      if (action === 'show') {
        stashArgs.push('show');
        if (restored.stash_index !== undefined) stashArgs.push(`stash@{${restored.stash_index}}`);
        result = await runGit(stashArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
        if (result.stderr) {
          return { content: `Ошибка git stash: ${result.stderr.trim()}`, isError: true, metadata: { cwd } };
        }
        return { content: truncateOutput(result.stdout.trim() || '(пусто)'), metadata: { cwd } };
      }

      if (action === 'drop' || action === 'pop' || action === 'apply') {
        stashArgs.push(action);
        if (restored.stash_index !== undefined) stashArgs.push(`stash@{${restored.stash_index}}`);
        result = await runGit(stashArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
        if (result.stderr) {
          return { content: `Ошибка git stash: ${result.stderr.trim()}`, isError: true, metadata: { cwd } };
        }
        return { content: truncateOutput(result.stdout.trim() || `${action} выполнен`), metadata: { cwd } };
      }

      // Порядок важен: `stash push` — подкоманда, опции идут ПОСЛЕ неё
      // (`stash --include-untracked push` → «subcommand wasn't specified»).
      stashArgs.push('push');
      if (restored.include_untracked) stashArgs.push('--include-untracked');
      if (restored.message) stashArgs.push('-m', restored.message);
      result = await runGit(stashArgs, cwd, ctx.abortSignal, undefined, execution, undefined, timeoutMs);
      if (result.stderr) {
        return { content: `Ошибка git stash: ${result.stderr.trim()}`, isError: true, metadata: { cwd } };
      }
      return { content: truncateOutput(result.stdout.trim() || 'Изменения сохранены в stash'), metadata: { cwd } };
    } catch (err: unknown) {
      // Прерывание по «Стоп» — единый маркер отмены, не «ошибка git»
      if (isAborted(ctx)) return abortedResult(this.name);
      if (isBinaryMissing(err)) return gitBinaryMissingResult(this.name, cwd);
      // Таймаут — actionable-текст (величина лимита + следующий шаг), не «ошибка git».
      if (isExecutionError(err) && err.reason === 'timeout') {
        return gitTimeoutResult(this.name, cwd, msToTimeoutSec(timeoutMs), err);
      }
      return {
        content: `Ошибка git stash: ${(err as Error).message}`,
        isError: true,
        metadata: { cwd },
      };
    }
  },
};
