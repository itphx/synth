/**
 * ADR-095 (шаг O5b-1): **обработчики команд и `!`-скриптов** — ранний путь
 * распознавания пользовательского ввода до micro-first/LLM: `/`-команды
 * (ADR-126 §1), `$name`-скиллы (§3) и запуск объявленного скрипта проекта
 * `!name args` (§5), вместе с их приватными хелперами.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: порядок
 * проверок, условия, тексты (ключи `shared/i18n`, ADR-041), события
 * (`command.invoked`, `command.inline_shell`, `skill.invoked`), журналы
 * (решения по правам `scope:'permission'`, аудит исполнений ADR-136) и режимы
 * прав (`plan`/`strict`, ADR-025/ADR-029) сохранены дословно. Внутренние
 * `this._X` заменены явными зависимостями (`CommandHandlerDeps`), а методы
 * класса остались тонкими делегатами с теми же сигнатурами.
 *
 * Константы и хелперы переехали к единственному читателю: префикс `!`
 * (`SCRIPT_COMMAND_PREFIX`), ключи локального ответа (`ScriptReplyKey`),
 * таблица кодов доменной ошибки скриптов (`SCRIPT_ERROR_I18N`), число
 * аргументов для аудита (`countScriptArguments`), гейт ручного сжатия
 * (`canRunManualCompression`, ADR-119) и подстановка блока скилла в текст
 * сообщения с сохранением медиа-частей (`replaceTextPart`, ADR-115).
 *
 * Контур прав не изменился: inline shell `` !`cmd` `` решается **только**
 * permission-слоем хода (`PermissionEvaluator`, тот же периметр
 * `allowedRoots`, тот же потолок authority), `ask` трактуется как отказ (в
 * начале хода подтверждать некому), а неразрешённый вызов в аудит-решение не
 * попадает.
 */
import type {
  AgentDefinition,
  CommandRuntime,
  Message,
  Part,
  PermissionConfig,
  Project,
  Session,
} from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import { randomUUID } from 'node:crypto';
import type { DebugCollector } from '../../debug.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { ExecutionPort } from '../../execution/ports/index.js';
import type { CompressionMode, ContextOptimizer } from '../context/optimizer.js';
import type { ScriptService } from '../scripts/service.js';
import type { CommandAuditLog } from '../security/command-audit.js';
import { sha256Hex } from '../security/command-audit.js';
import type { PermissionAuditSink } from '../permission/permission-audit.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import type { SkillRuntime, SkillScopeOptions } from '../skills/types.js';
import type { RuntimeDeps } from '../tools/runtime-deps.js';
import { warning } from '../../logger.js';
import { resolveTurnPrincipal } from '../authority/principal.js';
import { runInlineShell } from '../commands/inline-shell.js';
import { TEMPLATE_SHELL_MAX_BYTES } from '../commands/template.js';
import { resolveDollarSkills } from '../commands/dollar-skills.js';
import { parseInput } from '../input-surface/parser.js';
import { resolveScriptRule } from '../permission/evaluator.js';
import { ScriptError, type ScriptErrorCode } from '../scripts/types.js';
import { splitScriptArguments } from '../scripts/args.js';
import { t as sm } from '../system-messages.js';
import type { LocalCommandDescriptor } from './commands.js';
import type { ProcessCommandArgs } from './phases/process-early.js';
import type { ProcessMessageResult } from '../orchestrator.js';

/**
 * Зависимости обработчиков — среда оркестратора явно.
 *
 * Функции-швы приходят замыканиями сборщика (`ChatOrchestrator._commandHandlerDeps`),
 * поэтому модуль не знает класса и не держит ссылки на него. Значения читаются в
 * момент вызова: позднее связывание (тумблеры, живые права сессии, каталог
 * скриптов) ведёт себя ровно как прежнее обращение к `this._X`.
 */
export interface CommandHandlerDeps {
  /** ADR-126 §1: резолвер `/`-команд. Не задан — контур команд выключен. */
  commandRuntime: CommandRuntime | null;
  /** ADR-126 §3: рантайм скиллов (`$name`). Не задан — токены не резолвятся. */
  skillRuntime: SkillRuntime | null;
  /** ADR-126 §5: реестр скриптов проекта (`!name`). Не задан — контур недоступен. */
  scriptService: ScriptService | null;
  /** ADR-136: журнал исполнений (пара `started`/`finished` по `execution_id`). */
  commandAudit: CommandAuditLog | null | undefined;
  /** Журнал решений по правам (`scope:'permission'`) — inline shell пишется им. */
  permissionAudit: PermissionAuditSink | null;
  eventBus: EventBus;
  /** ADR-135: порт исполнения — inline shell идёт тем же контуром, что тулы. */
  executionPort: ExecutionPort;
  runtimeDeps: RuntimeDeps;
  sessionManager: SessionManager;
  /** ADR-119: оптимизатор контекста (ручное сжатие `/summary`, `/compact`). */
  optimizer: ContextOptimizer | null;
  resolveAgentDefinition: (agentRole: string | undefined) => AgentDefinition | undefined;
  effectivePermission: (session: Session) => Promise<PermissionConfig>;
  loadProject: (session: Session) => Promise<Project | null>;
  publishFsChange: (
    session: Session,
    toolName: string,
    toolResult: { isError?: boolean; metadata?: Record<string, unknown> },
    workingDir: string,
    args?: Record<string, unknown>,
  ) => void;
  getProtectedPaths: () => ProtectedPathsPolicy | null;
  getProtectedPathsEnabled: () => boolean;
  /** ADR-126 §14: локальный ответ команды (`stream.chunk` + `stream.done`). */
  finishLocalCommand: (
    session: Session,
    userMessage: Message,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    output: string,
    streamId: string,
    command?: LocalCommandDescriptor,
  ) => Promise<ProcessMessageResult>;
  /** ADR-119: прямой ручной запуск сжатия (`/summary`, `/compact`). */
  handleSummarization: (
    session: Session,
    message: Message,
    signal: AbortSignal,
    publishChunk: (event: string, data: Record<string, unknown>) => void,
    debugCollector: DebugCollector,
    streamId: string,
    attempt: number | undefined,
  ) => Promise<ProcessMessageResult>;
  /** ADR-126 §11: scope-гейты скиллов сессии. */
  skillScopeFor: (session: Session, project: Project | null) => SkillScopeOptions;
}

/**
 * ADR-126 §5: префикс вызова скрипта в локальном ответе (`!name`).
 *
 * Имя команды в `metadata.commandName` — с префиксом, чтобы UI отрисовал
 * вызов как команду, а не как текст.
 */
const SCRIPT_COMMAND_PREFIX = '!';

/**
 * ADR-126 §5: ключи локального ответа по `!`-скрипту.
 *
 * Ответ всегда локальный (ход LLM не запускается) — ключ берётся из
 * `shared/i18n` (ADR-041).
 */
type ScriptReplyKey =
  | 'script.plan_blocked'
  | 'script.gateway_unsupported'
  | 'script.tool.deps_unavailable'
  | 'script.not_found'
  | 'script.untrusted'
  | 'script.denied'
  | 'script.args_not_allowed'
  | 'script.args_invalid'
  | 'script.cwd_outside'
  | 'script.background_disabled';

/**
 * ADR-126 §5: таблица кодов доменной ошибки скриптов → ключ локального ответа.
 *
 * Единственное место маппинга: сервис знает коды, но не знает форму ответа.
 */
const SCRIPT_ERROR_I18N: Record<ScriptErrorCode, ScriptReplyKey> = {
  script_not_found: 'script.not_found',
  script_untrusted: 'script.untrusted',
  script_args_not_allowed: 'script.args_not_allowed',
  script_args_invalid: 'script.args_invalid',
  script_cwd_outside: 'script.cwd_outside',
  script_background_disabled: 'script.background_disabled',
};

/**
 * ADR-136: число аргументов скрипта — только для аудита (сами аргументы не
 * пишутся).
 *
 * Разбор лексером скриптов: неразобранные аргументы дают `0` — сервис вернёт
 * ошибку разбора отдельно.
 */
function countScriptArguments(args: string | undefined): number {
  if (!args || !args.trim()) return 0;
  try {
    return splitScriptArguments(args).length;
  } catch {
    return 0;
  }
}

/**
 * ADR-126 §1: раннее разрешение `/`-команды до micro-first/LLM.
 *
 * - builtin/unknown/denied/unavailable — локальный ответ (user+assistant
 *   помечаются `ephemeral`, исключаются из LLM-контекста), ранний возврат;
 * - template/skill/bundle — рендер подставляется в пользовательское сообщение
 *   как явный контекст, управление возвращается обычному пути (LLM);
 * - `/summary` — прямая ручная суммаризация; `null` — не команда.
 */
export async function handleCommand(
  args: ProcessCommandArgs,
  deps: CommandHandlerDeps,
): Promise<ProcessMessageResult | null> {
  if (!deps.commandRuntime) return null;
  const { session, message, signal, publishChunk, debugCollector, streamId, effectiveAgentRole, workingDir, allowedRoots, permissionEvaluator, sessionMode, planMode, planApproved, attempt, authorityTurn } = args;
  const input = (message.content ?? '').trim();
  if (!input.startsWith('/')) return null;

  const agentDef = deps.resolveAgentDefinition(effectiveAgentRole);
  const permissionConfig = await deps.effectivePermission(session);

  // ADR-126 §15: inline shell `` !`cmd` `` исполняется только через
  // PermissionEvaluator (ADR-029) — как обычный `execute_shell`. allow —
  // исполняем; deny/ask — отказ БЕЗ интерактива: inline shell не поднимает
  // диалог одобрения, а молчаливый auto-approve `ask` был бы обходом прав.
  // Аудит — событие `command.inline_shell` (рядом с `command.invoked`).
  const runShell = async (command: string): Promise<{ output: string; isError: boolean }> => {
    const decision = permissionEvaluator.check({
      toolName: 'execute_shell',
      params: { command },
      workingDir,
      // ADR-114: тот же периметр, что у обычных тулов (worktree + корень проекта).
      ...(allowedRoots ? { allowedRoots } : {}),
      sessionMode,
      planMode,
      planApproved,
      // ADR-106 Ф1: контекст хода для shadow-наблюдения (на решение не влияет).
      authorityContext: {
        sessionId: session.id,
        // ADR-106 Ф4: принципал хода — зафиксирован при приёме ввода
        // (на сообщении); для старых сообщений — владелец сессии.
        principal: resolveTurnPrincipal(session, args.message),
        ...(effectiveAgentRole ? { agentId: effectiveAgentRole } : {}),
        turnId: streamId,
        // ADR-106 Ф4 (шаг B2): потолок хода — один раз на ход.
        ...(authorityTurn ? { turnContext: authorityTurn } : {}),
      },
      shellPolicy: deps.getProtectedPaths() ?? undefined,
      protectedPaths: deps.getProtectedPaths() ?? undefined,
      protectedPathsEnabled: deps.getProtectedPathsEnabled(),
      runtimeDeps: deps.runtimeDeps,
    });
    // Журнал решений по правам (`scope:'permission'`, режим `all`): inline
    // shell решается **только** правилами (интерактива нет), поэтому это
    // решение по правилу (`outcome:'rule'`). `ask` записью не является: он
    // здесь и не является решением (ниже трактуется как отказ).
    if (decision.action !== 'ask') {
      deps.permissionAudit?.rule({
        sessionId: session.id,
        toolName: 'execute_shell',
        action: decision.action,
        ...(decision.matchedRule ? { matchedRule: decision.matchedRule } : {}),
        turnId: streamId,
        command,
      });
    }
    if (decision.action !== 'allow') {
      deps.eventBus.publish(session.id, 'command.inline_shell', {
        session_id: session.id,
        command,
        denied: true,
        reason: decision.reason,
      });
      return {
        output: sm('command.inline_shell_denied', { command, reason: decision.reason }),
        isError: true,
      };
    }
    const exec = await runInlineShell({ command, workingDir, abortSignal: signal, execution: deps.executionPort });
    deps.eventBus.publish(session.id, 'command.inline_shell', {
      session_id: session.id,
      command,
      exitCode: exec.exitCode,
      truncated: Buffer.byteLength(exec.output, 'utf-8') > TEMPLATE_SHELL_MAX_BYTES,
      ...(exec.isError ? { failed: true } : {}),
    });
    // fs.changed: inline shell мог изменить файлы workspace — обновляем UI.
    if (!exec.isError) {
      deps.publishFsChange(session, 'execute_shell', { isError: false }, workingDir, { command });
    }
    return { output: exec.output, isError: exec.isError };
  };

  let result;
  try {
    result = await deps.commandRuntime.resolve(input, {
      projectWorkspace: workingDir,
      capabilities: agentDef?.capabilities,
      agent: { id: effectiveAgentRole, groups: agentDef?.groups },
      sessionEnabled: session.settings.skills,
      sessionDisabled: session.settings.skillsDisabled,
      permissionConfig,
      runShell,
    });
  } catch {
    return null;
  }
  if (!result) return null;

  deps.eventBus.publish(session.id, 'command.invoked', {
    session_id: session.id,
    command: result.name,
    args: result.args,
    actor: message.source === 'cli' ? 'cli' : 'user',
  });

  // `/summary` и `/compact` — ручной запуск сжатия контекста (ADR-119).
  // Профиль задан командой (`compressionMode`): `summarization` — итоги
  // беседы, `compaction` — рабочее состояние по коду/проекту (ADR-126 §1).
  if (result.status === 'summarization') {
    const mode: CompressionMode = result.compressionMode === 'compaction' ? 'compaction' : 'summarization';
    if (!canRunManualCompression(session, mode, deps)) {
      const unavailableKey = mode === 'compaction'
        ? 'command.compact_unavailable' as const
        : 'command.summary_unavailable' as const;
      return deps.finishLocalCommand(
        session,
        message,
        publishChunk,
        sm(unavailableKey),
        streamId,
        { name: result.name, args: result.args, i18nKey: unavailableKey },
      );
    }
    const sysMsg: Message = {
      id: generateId(),
      role: MessageRole.SYSTEM,
      seq: 0,
      origin: 'local',
      parts: [{ id: generateId(), type: 'text', data: '' }],
      content: '',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { type: 'summarization_request', reason: 'manual', mode, stream_id: streamId },
    };
    return deps.handleSummarization(session, sysMsg, signal, publishChunk, debugCollector, streamId, attempt);
  }

  // template/skill/bundle: инжектируем рендер в пользовательское сообщение.
  if (result.prompt !== undefined) {
    message.content = result.prompt;
    message.parts = [makeTextPart(result.prompt)];
    message.metadata = {
      ...(message.metadata ?? {}),
      command: { name: result.name, kind: result.kind, args: result.args },
    };
    const idx = session.messages.findIndex((m) => m.id === message.id);
    if (idx >= 0) session.messages[idx] = { ...session.messages[idx]!, ...message };
    // Точечная запись реплики (только `content`/`parts`/`metadata`): полная
    // запись снимка теряла параллельные точки истории. `updatedAt` двигается
    // (паритет с прежним `updateSession`) — инжект команды меняет сообщение.
    await deps.sessionManager.mutateMessage(session.id, message.id, (target) => {
      target.content = message.content;
      target.parts = message.parts;
      target.metadata = message.metadata;
    }).catch(() => {});
    for (const skillName of result.skills ?? []) {
      deps.eventBus.publish(session.id, 'skill.invoked', {
        session_id: session.id,
        name: skillName,
        source: 'user',
        ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
        ...(result.kind === 'bundle' ? { bundle: result.name } : {}),
      });
    }
    return null;
  }

  return deps.finishLocalCommand(session, message, publishChunk, result.output ?? '', streamId, {
    name: result.name,
    args: result.args,
  });
}

/**
 * ADR-126 §3: пользовательский вызов скиллов через `$name`.
 *
 * Тело скилла (`<skill_content>`) добавляется к user-сообщению; исходный
 * текст пользователя сохраняется. Гейты — ADR-126 §9 (trust), §11 (scope),
 * §9 (binding), §10 (capabilities, `permission.rules.skill`): недоверенный,
 * отключённый scope'ом, не привязанный к агенту или не покрытый capabilities
 * скилл не грузится (имя — в `unavailable`).
 *
 * Вызывается только для обычного сообщения пользователя: в `/`-шаблонах
 * `$ARGUMENTS`/`$1` — не токен скилла (ADR-126 §3).
 */
export async function handleDollarSkills(
  args: ProcessCommandArgs,
  deps: CommandHandlerDeps,
): Promise<ProcessMessageResult | null> {
  if (!deps.skillRuntime) return null;
  const { session, message, effectiveAgentRole, workingDir } = args;
  const text = message.content ?? '';
  if (!text) return null;
  // `$`-токенов нет — резолвер не зовём (обычный текст — обычный путь).
  if (parseInput(text).skills.length === 0) return null;

  const agentDef = deps.resolveAgentDefinition(effectiveAgentRole);
  const permissionConfig = await deps.effectivePermission(session);
  const project = await deps.loadProject(session);

  const result = await resolveDollarSkills({
    text,
    projectWorkspace: workingDir,
    capabilities: agentDef?.capabilities,
    agent: { id: effectiveAgentRole, groups: agentDef?.groups },
    sessionEnabled: session.settings.skills,
    sessionDisabled: session.settings.skillsDisabled,
    permissionConfig,
    skillRuntime: deps.skillRuntime,
    scope: deps.skillScopeFor(session, project),
  });

  if (result.unavailable.length > 0) {
    const details = Object.entries(result.reasons ?? {})
      .map(([name, reason]) => `${name}:${reason}`)
      .join(', ');
    warning(
      'ORCHESTRATOR',
      `ADR-126: скиллы по $ недоступны — ${details || result.unavailable.join(', ')}`,
    );
  }
  if (!result.prompt || result.skills.length === 0) return null;

  // Блок скилла — перед исходным текстом; текст пользователя не меняется.
  const content = `${result.prompt}\n\n${text}`;
  message.content = content;
  message.parts = replaceTextPart(message.parts, content);
  message.metadata = {
    ...(message.metadata ?? {}),
    dollarSkills: { names: result.skills },
  };
  const idx = session.messages.findIndex((m) => m.id === message.id);
  if (idx >= 0) session.messages[idx] = { ...session.messages[idx]!, ...message };
  // Точечная запись реплики (только `content`/`parts`/`metadata`); `updatedAt`
  // двигается — паритет с прежним `updateSession`.
  await deps.sessionManager.mutateMessage(session.id, message.id, (target) => {
    target.content = message.content;
    target.parts = message.parts;
    target.metadata = message.metadata;
  }).catch(() => {});

  for (const skillName of result.skills) {
    deps.eventBus.publish(session.id, 'skill.invoked', {
      session_id: session.id,
      name: skillName,
      source: 'user',
      ...(effectiveAgentRole ? { agent: effectiveAgentRole } : {}),
    });
  }
  return null;
}

/**
 * ADR-126 §5: запуск объявленного скрипта проекта по `!name args`.
 *
 * Резолвинг — **в core** (ранний путь, рядом с `/` и `$`), а не в UI:
 * иначе CLI, гибрид и шлюзы увидели бы разное поведение.
 *
 * Ход LLM не запускается: ответ — локальный (`finishLocalCommand`), в ленте
 * он помечен `ephemeral` + `commandPrompt` (реплика пользователя не уходит
 * в историю как обычный текст).
 *
 * Гейты (все — локальный ответ, без хода LLM):
 * - **режим плана** — скрипты не запускаются (доступен только список);
 * - **внешний канал** (мессенджер/шедулер) — `!` это действие человека в
 *   UI: ограничение по источнику сообщения, а не по тексту;
 * - **нет сервиса скриптов** — контур недоступен в этой сборке.
 */
export async function handleScriptRun(
  args: ProcessCommandArgs,
  deps: CommandHandlerDeps,
): Promise<ProcessMessageResult | null> {
  const {
    session, message, publishChunk, streamId, workingDir, allowedRoots,
    sessionMode, planMode, planApproved,
  } = args;
  const text = message.content ?? '';
  if (!text) return null;

  // ADR-126 §5: `!name` — первый непробельный токен сообщения; `!` в
  // середине текста — обычный символ (токена нет → обычный путь).
  const scriptRun = parseInput(text).scriptRun;
  if (!scriptRun) return null;

  const { name } = scriptRun;
  const scriptArgs = scriptRun.args;

  /** Локальный ответ по ключу i18n (ADR-041) + имя/аргументы команды. */
  const reply = (
    key: ScriptReplyKey,
    params?: Record<string, string>,
  ): Promise<ProcessMessageResult> => deps.finishLocalCommand(
    session,
    message,
    publishChunk,
    sm(key, params),
    streamId,
    {
      name: `${SCRIPT_COMMAND_PREFIX}${name}`,
      args: scriptArgs,
      i18nKey: key,
      ...(params ? { i18nParams: params } : {}),
      metadata: { script: name },
    },
  );

  // В режиме плана скрипты не запускаются (ADR-126 §5: «в `plan` — только
  // список»). Явный режим сессии — всегда; строгий режим (`strict`) — пока
  // план не утверждён (ADR-025).
  if (sessionMode === 'plan' || (planMode === 'strict' && !planApproved)) {
    return reply('script.plan_blocked');
  }

  // ADR-126 §5: `!` из мессенджеров не исполняется — действие человека в
  // UI. Признак внешнего источника — metadata сообщения (ADR-089/ADR-051).
  const metadata = message.metadata;
  if (
    metadata?.principal_id
    || metadata?.chat_key
    || metadata?.thread_key
    || metadata?.scheduler
  ) {
    return reply('script.gateway_unsupported');
  }

  const service = deps.scriptService;
  if (!service) {
    return reply('script.tool.deps_unavailable');
  }

  const detail = await service.get(name, { projectWorkspace: workingDir });
  if (!detail) {
    return reply('script.not_found', { name });
  }
  // Недоверенный каталог источника: скрипт виден, но не запускается
  // (ADR-126 §9) — причина «trusted», отдельная от запрета правилом прав.
  if (detail.trusted === false) {
    return reply('script.untrusted', { name });
  }
  // Право `permission.rules.script = deny` (ADR-029) — скрипт запрещён.
  const permissionConfig = await deps.effectivePermission(session);
  const denied = resolveScriptRule(permissionConfig, name)?.action === 'deny'
    || detail.available === false;
  if (denied) {
    return reply('script.denied', { name });
  }

  // ADR-136: журнал исполнений — запись `started` **до** запуска (пара
  // `started`/`finished` одним `execution_id`). Только метаданные: имя
  // скрипта, cwd, число аргументов, origin.
  //
  // `execution_id` — один на пару: тот же id уходит в запись реестра прогона
  // (`metadata.audit_id`), по нему терминальный переход дописывает парную
  // запись `finished`.
  //
  // В отличие от HTTP-роута (`server/routes/session-scripts.ts`) ошибка
  // записи **не** превращается в отказ запуска: это контур сессии, а не
  // HTTP-ответ (503 там — fail-closed по контракту роута). Здесь след в логе
  // обязателен, запуск продолжается.
  const audit = deps.commandAudit;
  let auditId: string | undefined;
  if (audit && audit.enabled) {
    const executionId = randomUUID();
    auditId = executionId;
    const description = `script.run name=${name} args=${countScriptArguments(scriptArgs)} origin=user`;
    try {
      await audit.append({
        id: executionId,
        ts: new Date().toISOString(),
        sessionId: session.id,
        ...(session.projectId ? { projectId: session.projectId } : {}),
        ...(session.ownerId ?? session.userId
          ? { actor: session.ownerId ?? session.userId }
          : {}),
        tool: 'script.run',
        command: description,
        commandHash: sha256Hex(description),
        cwd: workingDir,
        background: true,
        decision: 'allow',
        decidedBy: 'permission',
        phase: 'started',
      });
    } catch (auditErr) {
      const reason = auditErr instanceof Error ? auditErr.message : String(auditErr);
      warning(
        'ORCHESTRATOR',
        `Command audit write failed for script "${name}": ${reason} — script run continues`,
      );
    }
  }

  try {
    const result = await service.run({
      name,
      args: scriptArgs,
      sessionId: session.id,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      workingDir,
      ...(allowedRoots ? { allowedRoots: [...allowedRoots] } : {}),
      // ADR-126 §5: запуск человеком — origin `user` (агент не будится).
      origin: 'user',
      projectWorkspace: workingDir,
      ...(auditId ? { auditId } : {}),
    });
    return deps.finishLocalCommand(
      session,
      message,
      publishChunk,
      sm('script.started', { name, run: result.log_path }),
      streamId,
      {
        name: `${SCRIPT_COMMAND_PREFIX}${name}`,
        args: scriptArgs,
        i18nKey: 'script.started',
        i18nParams: { name, run: result.log_path },
        metadata: { script: name },
      },
    );
  } catch (err) {
    // Неизвестная ошибка — пробросить как есть (не подменять «не найден»).
    if (!(err instanceof ScriptError)) throw err;
    return reply(SCRIPT_ERROR_I18N[err.code], { name });
  }
}

/**
 * ADR-119: доступен ли ручной запуск сжатия контекста в указанном профиле.
 *
 * Профиль задан явно (`/summary` — `summarization`, `/compact` —
 * `compaction`, ADR-126 §1), поэтому проверка **не зависит** от
 * авто-стратегии сессии (`contextOptimization`): явная команда пользователя
 * работает всегда, когда есть что покрывать, и не меняет настройки сессии.
 * Провайдер/модель нужны для вызова сжатия — без них сжимать нечем.
 */
function canRunManualCompression(
  session: Session,
  mode: CompressionMode,
  deps: CommandHandlerDeps,
): boolean {
  const optimizer = deps.optimizer;
  if (!optimizer) return false;
  if (!session.settings.provider || !session.settings.model) return false;
  if (typeof optimizer.canCompress === 'function') {
    return optimizer.canCompress(session, mode);
  }
  // Старый оптимизатор без mode-aware проверки — прежний гейт.
  return optimizer.canSummarize(session);
}

/**
 * Заменяет текстовую часть сообщения, сохраняя медиа-части (ADR-115):
 * вложение — отдельная часть, её нельзя терять при подстановке блока
 * скилла в текст сообщения (ADR-126 §3).
 */
function replaceTextPart(parts: Part[] | undefined, content: string): Part[] {
  const list = parts ?? [];
  const index = list.findIndex((p) => p.type === 'text');
  if (index === -1) return [makeTextPart(content), ...list];
  const next = [...list];
  next[index] = { ...next[index]!, data: content };
  return next;
}
