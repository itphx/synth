import { relative, normalize } from 'node:path';
import { globMatch, ToolCapability } from '@itphx/synth-shared';
import type { PermissionAction, PermissionConfig, PermissionDecision, PermissionRule, PlanMode, SessionMode, McpServerToolSettings, McpToolAvailability, ToolSource } from '@itphx/synth-shared';
import { resolvePath, isLexicallyInside, isInsideReal, isInsideAnyRoot } from '../tools/path-utils.js';
import { t as sm } from '../system-messages.js';
import { computeToolAvailability, isWorkspaceDependentTool, isToolAvailableInDegradedMode } from './availability.js';
import { isStorageDegraded } from './storage-state.js';
import {
  isRuntimeDepAvailable,
  RUNTIME_DEP_BINARY,
  runtimeDepUnavailableDetail,
  TOOL_RUNTIME_DEP,
  type RuntimeDeps,
} from '../tools/runtime-deps.js';
import {
  extractPathParams,
  getToolGroups,
  PIPELINE_WRITE_TOOLS,
  SCHEDULE_WRITE_TOOLS,
  SECRETS_WRITE_TOOLS,
  SSH_TOOLS,
  INSTANCE_WRITE_TOOLS,
  AGENTS_WRITE_TOOLS,
  SESSIONS_WRITE_TOOLS,
  TERMINAL_TOOLS,
} from './groups.js';

// Реэкспорт: историческое место `extractPathParams` — этот модуль (его
// импортировали тесты и внешние потребители). Реализация — в `groups.ts`,
// чтобы Authority-слой и trust не тянули permission-evaluator.
export { extractPathParams };
import type {
  AuthorityGateHook,
  AuthorityGateResult,
  AuthorityShadowHook,
  AuthorityShadowContext,
} from '../authority/hook.js';
import { warning } from '../../logger.js';
import { checkShellCommand, isMutatingCommand, isShellCommandGranted, isPerimeterExempt, shellGrantPlan, tokenizeCommand, matchShellCommandPattern } from '../security/shell-guard.js';
import type { ShellPolicy } from '../security/shell-guard.js';
import { checkPath } from '../security/protected-paths.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';

/**
 * Периметр сессии: рабочий каталог + дополнительные корни (`allowedRoots`,
 * ADR-114 — сессия в worktree считает корнем и основной checkout проекта).
 * Единая точка: используется и правилами (`external_directory`), и shell-guard.
 */
function perimeterRoots(workingDir: string, allowedRoots?: readonly string[]): string[] {
  return allowedRoots && allowedRoots.length > 0 ? [workingDir, ...allowedRoots] : [workingDir];
}

export interface PermissionCheckInput {
  toolName: string;
  params: Record<string, unknown>;
  workingDir: string;
  /**
   * Дополнительные абсолютные корни perimeter'а сессии (например
   * `project.workspace` для сессии в git-worktree, ADR-114): путь внутри них
   * **не** считается внешним и не уходит в ветку `external_directory`.
   *
   * Сами пути из параметров по-прежнему резолвятся от `workingDir`.
   */
  allowedRoots?: readonly string[];
  capabilities?: readonly string[];
  /**
   * ADR-090: источник тула (`ToolDefinition.source`).
   * `plugin` — инструмент плагина, попадает в группу `plugin` (правило
   * `permission.rules.plugin` запрещает все плагинные инструменты сразу).
   * Не задан — встроенный/MCP (поведение прежнее).
   */
  toolSource?: ToolSource;
  /** Текущий runtime-режим сессии (ADR-025): 'plan' — только чтение. */
  sessionMode?: SessionMode;
  /** Строгость цикла Plan→Build (ADR-028): auto | strict | off. */
  planMode?: PlanMode;
  /** Утверждён ли план в сессии (после plan_exit). */
  planApproved?: boolean;
  /** Доступность MCP-инструментов по режимам plan/act (serverName → настройки). */
  mcpToolSettings?: Record<string, McpServerToolSettings>;
  /** Политика безопасности execute_shell (денлист путей/команд). Опционально. */
  shellPolicy?: ShellPolicy;
  /** Единая политика защищённых путей (AD: ProtectedPaths) для всех файловых тулов. Опционально. */
  protectedPaths?: ProtectedPathsPolicy;
  /** Тумблер полного отключения защищённых путей (default true). false — проверка путей пропускается. */
  protectedPathsEnabled?: boolean;
  /**
   * ADR-070 §2.9.1: capabilities агента, выполняющего tool_call. Если заданы и
   * ни одна из них не пересекается с capabilities тула — тул недоступен по роли
   * (`unavailable(role)`), а не жёстко запрещён.
   */
  agentCapabilities?: readonly string[];
  /**
   * Доступность внешних программ окружения (git/rg/sh). Не задана — fail-open
   * (тул доступен). При отсутствии программы тул получает `deny` с
   * `unavailable(dependency)`.
   */
  runtimeDeps?: RuntimeDeps;
  /**
   * ADR-075: задан ли рабочий каталог проекта. `false` — file/shell/git-тулы
   * получают `deny` с `unavailable(workspace)` (относительные пути не имеют
   * базы). `true`/`undefined` — fail-open (обратная совместимость).
   */
  workspaceReady?: boolean;
  /**
   * ADR-106 Ф1/Ф2: контекст хода для Authority-слоя
   * (принципал/сессия/агент/ход). Не задан — слой не считает решение.
   *
   * В shadow-режиме (Ф1) поля **не влияют** на решение permission-слоя — они
   * нужны только для записи shadow-решения в журнал. В enforced-режиме (Ф2)
   * принципал и ход участвуют в решении слоя (потолок хода, подтверждения).
   */
  authorityContext?: AuthorityShadowContext;
}

/**
 * ADR-025: активна ли рестрикция write-тулов.
 * - mode === 'plan' — сессия в режиме планирования (plan_enter).
 * - planMode === 'strict' и план не утверждён — принудительный план перед записью.
 * - planMode === 'off' — планирование отключено, рестрикция никогда не активна.
 */
export function isPlanRestricted(
  sessionMode: SessionMode | undefined,
  planMode: PlanMode | undefined,
  planApproved: boolean | undefined,
): boolean {
  if (planMode === 'off') return false;
  if (sessionMode === 'plan') return true;
  if (planMode === 'strict' && !planApproved) return true;
  return false;
}

/** Является ли тул write/edit/delete (группа edit по ADR-029). */
export function isEditTool(toolName: string, capabilities?: readonly string[]): boolean {
  return getToolGroups(toolName, capabilities).includes('edit');
}

/**
 * ADR-025: тулы, блокируемые в plan-режиме (и strict без утверждённого плана):
 * edit-группа (write/edit/delete файлов) + git-запись (git_commit/git_push/...).
 * Read-only git-тулы (git_status/git_diff/...) в группу не входят и остаются доступны.
 *
 * ADR-101/ADR-051: мутирующие тулы пайплайнов и расписаний — **явный список
 * имён**. Они не входят в группы `edit`/`git_write` (у них собственные
 * capability `pipeline`/`schedule`), поэтому без явного списка plan-режим
 * разрешал бы публикацию версии и запуск прогона. Read-тулы пайплайнов и
 * расписаний (список/деталь/журнал/шаблоны) в plan-режиме **остаются
 * доступны** — планирование часто требует их увидеть.
 */
const PLAN_BLOCKED_AUTOMATION_TOOLS: ReadonlySet<string> = new Set([
  ...PIPELINE_WRITE_TOOLS,
  ...SCHEDULE_WRITE_TOOLS,
  // Управление фоновыми прогонами (ADR-111): чтение разрешено, мутации — нет.
  'process_stop',
  'process_delete',
  // PROP-135 слайс 5a: `sandbox_exec` — выполнение команд в отдельном пуле.
  // План ничего не исполняет, поэтому тул блокируется в plan-режиме **целиком**
  // (группа `shell` сама по себе план не блокирует — `execute_shell` в плане
  // разрешён для read-only команд, а песочный запуск такой проверки не имеет).
  'sandbox_exec',
  // PROP-132 (Ф5): запуск команды в интерактивном терминале — исполнение.
  // План ничего не исполняет, поэтому запуск блокируется в plan-режиме
  // целиком (оба режима `terminal_run` — с ожиданием и фоновый;
  // чтение вывода — `terminal_read` — остаётся разрешённым).
  'terminal_run',
  // ADR-126 §5: запуск объявленного скрипта проекта (`!`) — исполнение.
  // План ничего не исполняет: в plan-режиме доступен только список
  // скриптов (`script_list`), запуск — нет.
  'script_run',
]);

/**
 * PROP-124 §9: адресные ssh-тулы (`ssh_exec`) в plan-режиме — **отказ целиком**.
 *
 * Явный список имён, как у `PLAN_BLOCKED_AUTOMATION_TOOLS`: capability у них
 * своя (`ssh`), а не `edit`/`git_write`, поэтому без явного списка plan-режим
 * разрешил бы выполнение команды на удалённом хосте. Отказ — **существующим
 * эффектом** permission-слоя (`plan.deny`, `unavailable(mode)`), а не проверкой
 * внутри тула: проверки прав в тулах не заводят (ADR-025/ADR-029).
 */
const PLAN_BLOCKED_SSH_TOOLS: ReadonlySet<string> = new Set(SSH_TOOLS);

/**
 * PROP-132 (Ф5): мутирующие тулы интерактивных терминалов в plan-режиме —
 * **отказ целиком**.
 *
 * Явный список имён, как у `PLAN_BLOCKED_AUTOMATION_TOOLS`: capability у них
 * своя (`terminal`), а не `edit`/`git_write`, поэтому без явного списка
 * plan-режим разрешил бы открыть терминал и писать в него. Отказ — **существующим
 * эффектом** permission-слоя (`plan.deny`, `unavailable(mode)`), а не проверкой
 * внутри тула: проверки прав в тулах не заводят (ADR-025/ADR-029).
 *
 * Сигнал терминала (`terminal_signal`) блокируется тем же списком: отправка
 * `^C`/`^\`/`^Z` — исполнение, а не наблюдение.
 *
 * Чтение (`terminal_list`/`terminal_read`/`terminal_snapshot`) в plan-режиме
 * разрешено — планирование часто требует увидеть состояние терминала.
 */
const PLAN_BLOCKED_TERMINAL_TOOLS: ReadonlySet<string> = new Set(
  TERMINAL_TOOLS.filter(
    (name) => name !== 'terminal_list' && name !== 'terminal_read' && name !== 'terminal_snapshot',
  ),
);

export function isPlanBlockedTool(toolName: string, capabilities?: readonly string[]): boolean {
  if (PLAN_BLOCKED_AUTOMATION_TOOLS.has(toolName)) return true;
  if (PLAN_BLOCKED_SSH_TOOLS.has(toolName)) return true;
  if (PLAN_BLOCKED_TERMINAL_TOOLS.has(toolName)) return true;
  // Workstream A1: write-тулы инстанса/MCP (пока список пуст) — блокируются в
  // plan-режиме, read-тулы (`synth_info`/`synth_mcp_list`/`synth_mcp_test`) — нет.
  if (INSTANCE_WRITE_TOOLS.includes(toolName)) return true;
  // Самообслуживание реестра агентов: мутации реестра/ролей — это запись, план
  // ничего не меняет; чтения (`synth_agent_list`/`synth_agent_get`) остаются.
  if (AGENTS_WRITE_TOOLS.includes(toolName)) return true;
  // ADR-092: управление сессиями инстанса (`synth_session_stop`/
  // `synth_session_resume`) прерывает/запускает работу — это не планирование.
  // Снимок `synth_sessions_active` остаётся доступен: план часто требует знать,
  // что сейчас работает.
  if (SESSIONS_WRITE_TOOLS.includes(toolName)) return true;
  // ADR-151: мутации vault (`synth_secret_create|update|rotate|revoke|restore|delete`) —
  // запись в доменное хранилище секретов: в plan-режиме блокируются целиком.
  // Чтения (`synth_secret_list|get|refs`) остаются доступны — план часто
  // требует знать, какие записи есть и кто на них ссылается.
  if (SECRETS_WRITE_TOOLS.includes(toolName)) return true;
  const groups = getToolGroups(toolName, capabilities);
  return groups.includes('edit') || groups.includes('git_write');
}

/**
 * Достаёт настройку доступности MCP-инструмента по имени сервера и локальному имени
 * тула (без префикса). Полное имя инструмента: "{serverName}_{toolName}".
 * Возвращает undefined, если для сервера/тула нет настроек (доступен по умолчанию).
 */
export function getMcpToolAvailability(
  settings: Record<string, McpServerToolSettings> | undefined,
  fullToolName: string,
): McpToolAvailability | undefined {
  if (!settings) return undefined;
  const idx = fullToolName.indexOf('_');
  if (idx === -1) return undefined;
  const serverName = fullToolName.slice(0, idx);
  const localName = fullToolName.slice(idx + 1);
  const server = settings[serverName];
  if (!server) return undefined;
  return server.tools?.[localName] ?? server.default;
}

/**
 * ADR-029: PermissionEvaluator — вычисление решения для одного tool_call.
 *
 * Приоритет правил:
 *   1. Правило по конкретному имени тула (специфичный файловый паттерн > '*')
 *   2. external_directory (только для путей вне workingDir; при отсутствии правила
 *      или непокрытом паттерном внешнем пути — fail-closed дефолт: `ask`, в plan —
 *      `deny`; пути внутри workingDir не затрагиваются)
 *   3. Групповые правила (read/edit/shell/...): специфичный паттерн > '*'
 *   4. Глобальный '*'
 *   5. Дефолт: allow
 *
 * Файловые паттерны применяются к абсолютному пути файла (resolvePath) и к
 * относительному пути от workingDir (для внутренних файлов). Это позволяет
 * использовать как простые паттерны вида `*.env`, так и абсолютные `/tmp/*`.
 */
export class PermissionEvaluator {
  constructor(
    private readonly _config: PermissionConfig,
    /**
     * ADR-106 Ф1/Ф2: швы Authority-слоя.
     *
     * - `authorityShadow` — наблюдение (Ф1): решение считается и пишется в
     *   журнал (`{dataDir}/audit/authority.jsonl`), но **не меняет** решение
     *   слоя;
     * - `authorityGate` — решение Authority-слоя (Ф2): считается всегда, а
     *   при `authority.enabled` **без** `authority.shadow` — **применяется**:
     *   сужает решение слоя (`deny`/`ask`). Потолок сессии в enforced-режиме
     *   не снимается режимом `yolo` (ADR-106 §«Многопользовательская
     *   сессия»).
     *
     * Если задан `authorityGate` — шов наблюдения не используется: журнал
     *   решений ведёт сам guard (иначе запись продублируется).
     */
    private readonly _options: {
      authorityShadow?: AuthorityShadowHook;
      authorityGate?: AuthorityGateHook;
    } = {},
  ) {}

  get config(): PermissionConfig {
    return this._config;
  }

  /**
   * Правила конфига, устойчиво к `permission: {}` (пустой объект без `rules`):
   * настройки сессии могут прийти из JSON без нормализации схемой, поэтому
   * отсутствующий `rules` трактуется как «нет правил».
   */
  private get _rules(): Record<string, PermissionRule> {
    return this._config.rules ?? {};
  }

  check(input: PermissionCheckInput): PermissionDecision {
    const parts = this._computeDecisionParts(input);

    // ADR-025-yolo: в режиме yolo все ask-запросы автоматически подтверждаются
    // (allow) без события permission.asked и без ожидания пользователя.
    // deny-правила остаются deny — трансформируется только действие ask.
    const lifted = this._yoloLift(input, parts.decision);

    // ADR-106 Ф1/Ф2: Authority-слой.
    //
    // - шов **решения** (`authorityGate`): guard считает решение и ведёт
    //   журнал решений; при `authority.enabled` **без** `authority.shadow`
    //   решение **применяется** (сужает решение permission-слоя);
    // - шов **наблюдения** (`authorityShadow`, Ф1): только считает и пишет.
    //
    // Шов решения заменяет шов наблюдения: журнал ведёт сам guard (иначе
    // запись была бы продублирована).
    const gate = this._options.authorityGate;
    if (!gate) {
      this._recordShadow(input, lifted);
      return lifted;
    }

    const result = this._callGate(gate, input, lifted);
    if (!result?.enforced) {
      // Режим наблюдения (shadow): решение прав не меняется, журнал ведёт
      // guard.
      return lifted;
    }
    return this._applyAuthority(parts, lifted, result);
  }

  /**
   * ADR-025-yolo: `ask` → `allow` (только действие `ask`; `deny` остаётся).
   */
  private _yoloLift(input: PermissionCheckInput, decision: PermissionDecision): PermissionDecision {
    if (decision.action !== 'ask' || input.sessionMode !== 'yolo') return decision;
    return {
      ...decision,
      action: 'allow',
      reason: sm('permission.yolo_auto_approved', { reason: decision.reason }),
    };
  }

  /**
   * Вызов шва Authority-слоя. Ошибка слоя не ломает ход — решение
   * permission-слоя остаётся в силе (fail-safe: слой не может «разрешить»).
   */
  private _callGate(
    gate: AuthorityGateHook,
    input: PermissionCheckInput,
    decision: PermissionDecision,
  ): AuthorityGateResult | undefined {
    try {
      return gate({
        toolName: input.toolName,
        params: input.params,
        workingDir: input.workingDir,
        ...(input.allowedRoots ? { allowedRoots: input.allowedRoots } : {}),
        capabilities: input.capabilities,
        toolSource: input.toolSource,
        sessionMode: input.sessionMode,
        planMode: input.planMode,
        planApproved: input.planApproved,
        sessionId: input.authorityContext?.sessionId,
        principal: input.authorityContext?.principal,
        agentId: input.authorityContext?.agentId,
        turnId: input.authorityContext?.turnId,
        // ADR-106 Ф4 (шаг B2): контекст хода (потолок + оси, посчитанные один
        // раз на ход).
        turnContext: input.authorityContext?.turnContext,
        config: this._config,
        decision,
      });
    } catch {
      // Ошибка слоя не влияет на решение прав.
      return undefined;
    }
  }

  /**
   * Применение решения Authority-слоя (Ф2).
   *
   * Слой может только **сужать**: `deny` → `deny`, `ask` → `ask`. `allow` не
   * разрешает ничего сверх permission-слоя (жёсткие слои — защищённые пути,
   * shell-policy, зависимости окружения — в резолвер не попадают).
   *
   * Порядок:
   * 1. `deny` слоя → `deny` (запрет сильнее всего);
   * 2. `ask` слоя → `ask`: это требование **потолка** (ось ≠ «пользователь»),
   *    и `yolo` его **не снимает** (ADR-106 §«Многопользовательская
   *    сессия»: «`yolo` не снимает `ask`, если этого требует потолок сессии»);
   * 3. `allow` слоя → решение permission-слоя; но в enforced-режиме `yolo`
   *    **не снимает** `ask` жёсткого слоя (защищённые пути, shell-policy) —
   *    иначе участник с write-доступом снимал бы подтверждения для всех,
   *    включая тех, кто в этом ходу не участвовал.
   */
  private _applyAuthority(
    parts: { decision: PermissionDecision; hard: boolean },
    lifted: PermissionDecision,
    result: AuthorityGateResult,
  ): PermissionDecision {
    if (result.effect === 'deny' && lifted.action !== 'deny') {
      return {
        action: 'deny',
        reason: sm(authorityDenyMessageKey(result.reason), { action: result.action }),
        matchedRule: 'authority.deny',
      };
    }
    if (result.effect === 'ask' && lifted.action !== 'deny') {
      // Уже требовалось подтверждение permission-слоем — причина точнее
      // («путь вне рабочего каталога», «защищённый путь»).
      if (parts.decision.action === 'ask') return parts.decision;
      return {
        action: 'ask',
        reason: sm('permission.authority_ask', { action: result.action }),
        matchedRule: 'authority.ask',
      };
    }
    // Слой разрешил — действует решение permission-слоя. `ask` жёсткого слоя
    // режим `yolo` не снимает.
    if (parts.hard && parts.decision.action === 'ask') return parts.decision;
    return lifted;
  }

  /**
   * ADR-106 Ф1: передать решение в shadow-слой (если он подключён).
   *
   * Ошибка shadow-не должна ломать ход — вызов защищён.
   */
  private _recordShadow(input: PermissionCheckInput, decision: PermissionDecision): void {
    const hook = this._options.authorityShadow;
    if (!hook) return;
    try {
      hook({
        toolName: input.toolName,
        params: input.params,
        workingDir: input.workingDir,
        ...(input.allowedRoots ? { allowedRoots: input.allowedRoots } : {}),
        capabilities: input.capabilities,
        toolSource: input.toolSource,
        sessionMode: input.sessionMode,
        planMode: input.planMode,
        planApproved: input.planApproved,
        sessionId: input.authorityContext?.sessionId,
        principal: input.authorityContext?.principal,
        agentId: input.authorityContext?.agentId,
        turnId: input.authorityContext?.turnId,
        // ADR-106 Ф4 (шаг B2): контекст хода (потолок + оси, посчитанные один
        // раз на ход).
        turnContext: input.authorityContext?.turnContext,
        config: this._config,
        decision,
      });
    } catch {
      // Shadow-ошибка не влияет на решение прав.
    }
  }

  /**
   * Решение слоя: жёсткие слои → правила сессии.
   *
   * `hard` — признак того, что решение вынесено **жёстким слоем** над
   * правилами (режим, роль агента, зависимости окружения, рабочий каталог,
   * shell-policy, защищённые пути). В enforced-режиме Authority-слоя (Ф2)
   * `yolo` не снимает такой `ask` — это требование потолка сессии
   * (ADR-106 §«Многопользовательская сессия»).
   */
  private _computeDecisionParts(
    input: PermissionCheckInput,
  ): { decision: PermissionDecision; hard: boolean } {
    const { toolName, params, workingDir } = input;
    const paths = extractPaths(toolName, params, workingDir);
    const isFile = paths.length > 0;

    // Командный контекст execute_shell: сама команда и каталог выполнения.
    const shellCommand = toolName === 'execute_shell' && typeof params.command === 'string'
      ? params.command
      : undefined;
    const shellCwd = toolName === 'execute_shell'
      ? (typeof params.cwd === 'string' && params.cwd.trim() !== '' ? resolvePath(params.cwd, workingDir) : workingDir)
      : workingDir;

    const hard = this._checkHardLayers(input, { paths, isFile, shellCommand, shellCwd });
    if (hard) return { decision: hard, hard: true };
    return { decision: this._checkRuleLayers(input, { paths, isFile, shellCommand }), hard: false };
  }

  /**
   * Жёсткие слои **над** правилами сессии (ADR-025/028/029/071/075/078/098):
   * роль агента, режим (plan), зависимости окружения, рабочий каталог,
   * shell-policy, защищённые пути, режим MCP.
   *
   * Эти слои — часть **потолка сессии**: `yolo` в enforced-режиме
   * Authority-слоя (Ф2) не снимает их `ask`.
   */
  private _checkHardLayers(
    input: PermissionCheckInput,
    ctx: { paths: string[]; isFile: boolean; shellCommand?: string; shellCwd: string },
  ): PermissionDecision | undefined {
    const { toolName, params, workingDir, capabilities, sessionMode, planMode, planApproved, mcpToolSettings, shellPolicy, protectedPaths, protectedPathsEnabled, runtimeDeps, workspaceReady } = input;
    const { shellCommand, shellCwd } = ctx;

    // ADR-070 §2.9.1: ролевая недоступность — приоритетнее прочих правил. Тул
    // виден модели (список тулов постоянен), но недоступен текущему агенту;
    // отказ несёт подсказку делегировать задачу другому агенту через `@`.
    if (input.agentCapabilities) {
      const availability = computeToolAvailability(input.toolName, input.capabilities, {
        agentCapabilities: input.agentCapabilities,
      });
      if (!availability.available && availability.reason === 'role') {
        return {
          action: 'deny',
          reason: 'tool unavailable for agent role',
          matchedRule: 'role.unavailable',
          unavailable: { reason: 'role' },
          messageId: 'tool-unavailable-role',
        };
      }
    }

    // ADR-098 (W5): деградированное хранилище — строгий read-only. Доступны
    // только безопасные тулы (скиллы/веб) — паритет с осью доступности
    // (`computeToolAvailability` → `unavailable(storage)`); прочие жёстко `deny`
    // (доменные мутации в файловом фоллбеке → split-brain).
    if (isStorageDegraded() && !isToolAvailableInDegradedMode(toolName)) {
      return {
        action: 'deny',
        reason: sm('permission.storage_unavailable'),
        matchedRule: 'storage.unavailable',
        unavailable: { reason: 'storage' },
        messageId: 'tool-unavailable-storage',
      };
    }

    // ADR-025: plan-рестрикция применяется поверх конфига. В режиме plan (или
    // strict без утверждённого плана) все write/edit/delete тулы и git-запись → deny.
    if (isPlanRestricted(sessionMode, planMode, planApproved) && isPlanBlockedTool(toolName, capabilities)) {
      const restrictionSource = sessionMode === 'plan' ? sm('permission.plan_source_mode') : sm('permission.plan_source_strict');
      return {
        action: 'deny',
        reason: sm('permission.plan_write_blocked', { source: restrictionSource }),
        matchedRule: 'plan.deny',
        unavailable: { reason: 'mode' },
        messageId: 'tool-unavailable-mode',
      };
    }

    // ADR-025: в plan-режиме мутирующие shell-команды запрещены, read-only разрешены.
    if (shellCommand !== undefined && isPlanRestricted(sessionMode, planMode, planApproved)
      && isMutatingCommand(tokenizeCommand(shellCommand), shellCommand)) {
      return {
        action: 'deny',
        reason: sm('permission.plan_shell_denied'),
        matchedRule: 'plan.shell-deny',
      };
    }

    // Зависимость окружения: нет внешней программы тула (git/rg/sh). Порядок
    // role → mode → dependency: сюда доходим, только если роль и режим не
    // заблокировали. Тул виден модели (набор дефинишенов постоянен), но `deny`
    // с подсказкой — установить программу (или сообщить администратору).
    const runtimeDep = TOOL_RUNTIME_DEP[toolName];
    if (runtimeDep && !isRuntimeDepAvailable(runtimeDeps, runtimeDep)) {
      const binary = RUNTIME_DEP_BINARY[runtimeDep];
      // ADR-077: деталь недоступности (в remote-режиме — «в пуле: N из M
      // адресов») — технический текст рядом с локализованной причиной.
      const detail = runtimeDepUnavailableDetail(runtimeDeps, runtimeDep);
      return {
        action: 'deny',
        reason: detail
          ? `${sm('permission.dep_unavailable', { binary })} (${detail})`
          : sm('permission.dep_unavailable', { binary }),
        matchedRule: 'dependency.unavailable',
        unavailable: { reason: 'dependency' },
        messageId: 'tool-unavailable-dependency',
        params: { binary, ...(detail ? { detail } : {}) },
      };
    }

    // 4. Рабочий каталог проекта (ADR-075): без `project.workspace` file/shell/git-
    // тулы недоступны — deny с подсказкой создать/привязать проект и задать
    // рабочий каталог. Тул виден модели (набор дефинишенов постоянен).
    if (workspaceReady === false && isWorkspaceDependentTool(capabilities, toolName)) {
      return {
        action: 'deny',
        reason: sm('permission.workspace_unavailable'),
        matchedRule: 'workspace.unavailable',
        unavailable: { reason: 'workspace' },
        messageId: 'tool-unavailable-workspace',
      };
    }

    // Денлист shell-политики: критичный deny/ask поверх конфига (как
    // plan-рестрикция). ApprovalPaths → ask, всё остальное из политики → deny.
    if (shellCommand !== undefined && shellPolicy) {
      const roots = perimeterRoots(workingDir, input.allowedRoots);
      const sc = checkShellCommand(shellCommand, shellCwd, shellPolicy, {
        allowedRoots: roots,
      });
      if (sc.action !== 'allow') {
        if (sc.action === 'ask' && sc.askKind === 'external') {
          // Реальный доступ вне периметра (`external_directory`-семантика):
          // правило `deny` запрещает, `allow` для ВСЕХ внешних путей снимает
          // вопрос; иначе дефолт — вопрос, в plan/strict — запрет. Внутри
          // периметра и исключения (`/dev/null`, `/dev/fd/<n>`) не спрашиваются.
          const externalPaths = (sc.askPaths && sc.askPaths.length > 0
            ? sc.askPaths
            : (sc.params?.path ? [sc.params.path] : []))
            .map((p) => normalize(p))
            .filter((p) => !isInsideAnyRoot(p, roots) && !isPerimeterExempt(p));
          const extRuleForAsk = this._rules['external_directory'];
          const pendingPaths: string[] = [];
          for (const p of externalPaths) {
            const byPath = extRuleForAsk !== undefined
              ? this._resolveRule('external_directory', extRuleForAsk, [p], workingDir)
              : undefined;
            if (byPath) {
              if (byPath.action === 'allow') continue;
              if (byPath.action === 'deny') {
                return {
                  action: 'deny',
                  reason: byPath.reason,
                  matchedRule: byPath.matchedRule,
                  messageId: byPath.messageId,
                  params: byPath.params ?? { path: p },
                };
              }
              // `ask` в правиле — тот же внешний вопрос, виновник конкретный.
              return {
                action: 'ask',
                reason: byPath.reason,
                matchedRule: byPath.matchedRule,
                messageId: byPath.messageId ?? 'ask-external-directory',
                params: byPath.params ?? { path: p },
                askKind: 'external',
                askPaths: [p],
              };
            }
            pendingPaths.push(p);
          }
          if (pendingPaths.length > 0) {
            const restricted = isPlanRestricted(sessionMode, planMode, planApproved);
            const action: PermissionAction = restricted ? 'deny' : 'ask';
            warning(
              'PERMISSION',
              `external path=${pendingPaths[0]} action=${action} workingDir=${workingDir} ` +
              `roots=[${roots.join(',')}] sessionMode=${String(sessionMode)} planMode=${String(planMode)} approved=${String(planApproved)}`,
            );
            const decision: PermissionDecision = {
              action,
              reason: sm('permission.external_directory_default', { path: pendingPaths[0]!, action }),
              matchedRule: 'external_directory.default',
              params: { path: pendingPaths[0]! },
            };
            if (action === 'ask') {
              decision.messageId = 'ask-external-directory';
              decision.askKind = 'external';
              decision.askPaths = pendingPaths;
            }
            return decision;
          }
          // Все внешние пути покрыты явным `allow` — вопрос снят, проверяем
          // правила дальше (как при снятии dynamic-ask).
        } else {
          // Сессионный shell-грант (набор паттернов команд) снимает только
          // динамический `ask` (непроверяемая динамика); `protected`/`mutation`/
          // `cwd` и `deny` не снимаются никогда.
          const liftedByCommandGrant = sc.action === 'ask' && sc.askKind === 'dynamic'
            && isShellCommandGranted(shellCommand, this._rules);
          // Грант **каталогом** (ADR-029, как `cd`-цели в opencode): явное
          // правило `external_directory` с `allow` на каталог снимает
          // dynamic-ask. Дефолт `external_directory` (`ask`) снятием не
          // считается — только явный `allow`. `protected`/`mutation`/`cwd` эта
          // ветка не расширяет.
          //
          // Условие зависит от того, известны ли фактические совпадения:
          // - `askPaths` есть (совпадения glob'а известны) — каждый путь должен
          //   быть внутри периметра или под явным `allow` правила;
          // - `askPaths` нет (`dynamic`: каталог не раскрылся — нет прав чтения
          //   или совпадений больше лимита) — сверяемся с **планом гранта**
          //   (`shellGrantPlan` — тот же, что показывает карточка «Разрешить в
          //   сессии»): явный `allow` должен покрывать каталог виновника целиком.
          //   Совпадения glob'а всегда лежат в его литеральном каталоге, поэтому
          //   грант каталогом — покрывающий; без этой сверки карточка предлагала
          //   правило, которое вопрос не снимало (цикл одобрений).
          const extRule = this._rules['external_directory'];
          const lift = sc.action === 'ask' && sc.askKind === 'dynamic' && extRule !== undefined;
          const liftedByDirectoryGrant = lift && ((sc.askPaths?.length ?? 0) > 0
            ? sc.askPaths!.every((p) => isInsideAnyRoot(p, roots)
              || this._resolveRule('external_directory', extRule, [p], workingDir)?.action === 'allow')
            : this._dynamicAskCoveredByDirectoryGrant(
              shellCommand,
              sc.params,
              shellCwd,
              extRule,
            ));
          if (!liftedByCommandGrant && !liftedByDirectoryGrant) {
            return {
              action: sc.action,
              reason: sc.reason,
              matchedRule: sc.matchedRule,
              messageId: sc.messageId,
              params: sc.params,
              // Вид ask'а (dynamic/protected/mutation/cwd) — UI различает
              // причину вопроса без разбора текста.
              askKind: sc.askKind,
            };
          }
        }
      }
    }

    // Защищённые пути (ProtectedPaths): единый слой для ВСЕХ файловых тулов.
    // Жёсткий deny/ask ПОВЕРХ permission.rules (не переопределяется правилами).
    // Тумблер protectedPathsEnabled === false — проверка пропускается полностью.
    // Проверяем СЫРЫЕ параметры-пути (до resolvePath), чтобы checkPath мог раскрыть
    // `~`, `$HOME`, `$PWD` и относительные пути (extractPaths резолвит без `~`).
    if (protectedPaths && protectedPathsEnabled !== false) {
      // Сырые пути (включая вложенные `edits[].file_path` у `patch`) — до resolvePath.
      const rawPaths: string[] = extractPathParams(toolName, params);
      for (const p of rawPaths) {
        const cp = checkPath(p, workingDir, protectedPaths);
        if (cp.action === 'deny') {
          return {
            action: 'deny',
            reason: cp.reason ?? '',
            matchedRule: cp.matchedRule,
            messageId: cp.messageId,
            params: cp.params,
          };
        }
        if (cp.action === 'ask') {
          return {
            action: 'ask',
            reason: cp.reason ?? '',
            matchedRule: cp.matchedRule,
            messageId: cp.messageId,
            params: cp.params,
            // Защищённый путь — тот же вид ask'а, что и у shell-guard.
            askKind: 'protected',
          };
        }
      }
    }

    // MCP-доступность по режимам (настройки сессии): в plan-режиме инструмент
    // доступен только если plan=true, в act — act=true. Применяется поверх конфига.
    if (capabilities?.includes(ToolCapability.MCP) && mcpToolSettings) {
      const availability = getMcpToolAvailability(mcpToolSettings, toolName);
      if (availability) {
        const modeKey: keyof McpToolAvailability = sessionMode === 'plan' ? 'plan' : 'act';
        if (!availability[modeKey]) {
          return {
            action: 'deny',
            reason: sm('permission.mcp_unavailable', { mode: modeKey }),
            matchedRule: 'mcp.mode',
            unavailable: { reason: 'mode' },
            messageId: 'tool-unavailable-mode',
          };
        }
      }
    }

    return undefined;
  }

  /**
   * Правила сессии (ADR-029): per-skill, правило по имени тула,
   * `external_directory`, групповые правила, `'*'` и дефолт `allow`.
   *
   * `ask` отсюда снимается режимом `yolo` (ADR-025) — если только этого не
   * требует потолок сессии (Authority-слой, Ф2).
   */
  private _checkRuleLayers(
    input: PermissionCheckInput,
    ctx: { paths: string[]; isFile: boolean; shellCommand?: string },
  ): PermissionDecision {
    const { toolName, params, workingDir, capabilities, toolSource, sessionMode, planMode, planApproved } = input;
    const { paths, isFile, shellCommand } = ctx;
    // Perimeter сессии: рабочий каталог + дополнительные корни (`allowedRoots`).
    // Путь внутри любого из них внешним не считается (сессия в worktree, ADR-114).
    const roots: readonly string[] = perimeterRoots(workingDir, input.allowedRoots);

    // ADR-126 §10: per-skill permissions — правило `skill` (строка или glob по
    // имени скилла). `deny` скрывает скилл из каталога; `ask` спрашивает.
    if (toolName === 'skill' && typeof params.name === 'string' && params.name.trim() !== '') {
      const skillDecision = resolveSkillRule(this._config, params.name);
      if (skillDecision) return skillDecision;
    }

    // ADR-126 §5: per-script permissions — правило `script` (строка или glob по
    // имени скрипта). `deny` скрывает скрипт из реестра и блокирует запуск.
    if (toolName === 'script_run' && typeof params.name === 'string' && params.name.trim() !== '') {
      const scriptDecision = resolveScriptRule(this._config, params.name);
      if (scriptDecision) return scriptDecision;
    }

    // 1. Правило по конкретному имени тула
    const toolRule = this._rules[toolName];
    if (toolRule !== undefined) {
      const d = this._resolveToolRule(toolName, toolRule, paths, workingDir, shellCommand, isFile, roots);
      if (d) return d;
    }
    // 2. external_directory — только пути вне workingDir.
    //
    // ADR-075/ADR-029 (fail-closed): путь вне рабочего каталога проекта БЕЗ явного
    // правила `permission.rules.external_directory` не разрешается молча.
    // Абсолютные пути и разворачивание `~`/`$HOME`/`$PWD` (`resolvePath`) больше
    // не обходят workspace-гейт: по умолчанию `ask` (нужно явное подтверждение),
    // а в plan / strict-без-утверждённого-плана — `deny`. Явное правило внешнего
    // каталога (в т.ч. `allow`/`deny`) сохраняет приоритет и переопределяет дефолт.
    // Пути внутри workingDir не затрагиваются.
    if (isFile) {
      const extRule = this._rules['external_directory'];
      for (const p of paths) {
        if (isInsideAnyRoot(p, roots)) continue;
        const d = extRule !== undefined
          ? this._resolveRule('external_directory', extRule, [p], workingDir)
          : undefined;
        if (d) return d;
        const restricted = isPlanRestricted(sessionMode, planMode, planApproved);
        const action: PermissionAction = restricted ? 'deny' : 'ask';
        warning(
          'PERMISSION',
          `external path=${p} action=${action} workingDir=${workingDir} ` +
          `roots=[${roots.join(',')}] sessionMode=${String(sessionMode)} planMode=${String(planMode)} approved=${String(planApproved)}`,
        );
        return {
          action,
          reason: sm('permission.external_directory_default', { path: p, action }),
          matchedRule: 'external_directory.default',
          // Структурный «виновник» — путь, ради которого спросили (UI может
          // подсветить его в аргументах вызова).
          params: { path: p },
        };
      }
    }

    // 3. Групповые правила
    for (const group of getToolGroups(toolName, capabilities, toolSource)) {
      const groupRule = this._rules[group];
      if (groupRule === undefined) continue;
      // Для execute_shell правила группы shell матчатся по КОМАНДЕ (префиксы
      // токенов), а не по cwd-пути: "npm install *" → ask, "*" → любая команда.
      if (shellCommand !== undefined && group === 'shell') {
        const d = this._resolveShellRule(group, groupRule, shellCommand, workingDir);
        if (d) return d;
      } else {
        const d = this._resolveRule(group, groupRule, isFile ? paths : [], workingDir);
        if (d) return d;
      }
    }

    // 4. Глобальный '*'
    const starRule = this._rules['*'];
    if (starRule !== undefined) {
      const d = this._resolveRule('*', starRule, isFile ? paths : [], workingDir);
      if (d) return d;
    }

    // 5. Дефолт: allow
    return {
      action: 'allow',
      reason: sm('permission.no_rules', { tool: toolName }),
    };
  }

  /**
   * Покрыт ли `dynamic`-ask грантом каталогом.
   *
   * Каталог берётся из **того же** плана, что предлагается человеку
   * (`shellGrantPlan`: каталог-часть токена-виновника, `cd` внутри команды
   * учитывается), поэтому «Разрешить в сессии» снимает ровно тот ask, для
   * которого оно показано. Грант считается покрывающим, если правило
   * `external_directory` разрешает содержимое каталога (`<dir>/*` — форма
   * гранта, см `_applyDirectoryAllow`).
   */
  private _dynamicAskCoveredByDirectoryGrant(
    shellCommand: string | undefined,
    params: Record<string, string> | undefined,
    shellCwd: string,
    rule: PermissionRule,
  ): boolean {
    if (shellCommand === undefined || rule === 'deny') return false;
    if (rule === 'allow') return true;
    if (typeof rule !== 'object' || rule === null) return false;
    const { directories } = shellGrantPlan(shellCommand, { params, askKind: 'dynamic' }, { cwd: shellCwd });
    if (directories.length === 0) return false;
    return directories.every((dir) => {
      // Проба «каталог и его содержимое»: паттерн `<dir>/*` (или шире) — форма
      // гранта каталогом; частичный паттерн (`<dir>/*.txt`) покрытием не считается.
      const probe = dir.endsWith('/') ? `${dir}*` : `${dir}/*`;
      return Object.entries(rule).some(([pattern, action]) => action === 'allow'
        && globMatch(pattern, probe));
    });
  }

  /**
   * Правило по имени тула (слой 1).
   *
   * Для `execute_shell` **объектное** правило — набор паттернов КОМАНД
   * (сессионный shell-грант `execute_shell: { "ls *": "allow" }`), а не путей:
   * у execute_shell единственный path-параметр — `cwd`, и по нему грант не
   * матчился никогда (правило лежало мёртвым, одобрение спрашивалось снова).
   * Правило по путям (`{ "/каталог": "allow" }`) резолвится как раньше.
   *
   * **`isFile` для `execute_shell` — это «задан `cwd`»** (`TOOL_PATH_PARAMS`:
   * единственный path-параметр — `cwd`). Значит гейт внешнего каталога ниже
   * срабатывает ровно там, где он возможен: без `cwd` каталог выполнения —
   * рабочий каталог сессии, внешнего доступа нет. Строковое
   * `execute_shell: 'allow'` (админ-настройка/legacy) в этот гейт не заходит —
   * это «инструмент разрешён целиком», а не набор разрешённых команд.
   */
  private _resolveToolRule(
    toolName: string,
    rule: PermissionRule,
    paths: string[],
    workingDir: string,
    shellCommand: string | undefined,
    isFile: boolean,
    roots: readonly string[],
  ): PermissionDecision | undefined {
    const isObjectRule = typeof rule === 'object' && rule !== null;
    if (toolName !== 'execute_shell' || shellCommand === undefined || !isObjectRule) {
      return this._resolveRule(toolName, rule, paths, workingDir);
    }
    const byCommand = this._resolveShellRule(toolName, rule, shellCommand, workingDir);
    if (!byCommand) {
      // Паттерн команды не совпал — резолвим правило по путям (как раньше).
      return this._resolveRule(toolName, rule, paths, workingDir);
    }
    // `allow` по команде не снимает гейт внешнего каталога: грант покрывает
    // команду, а не рабочий каталог (cwd вне периметра → ask, как и для
    // группового правила `shell`, которое проверяется после этого гейта).
    // Сессионный грант по команде оркестратор больше не выдаёт (ADR-029,
    // `patterns: []`), но правило `execute_shell: { "<cmd> *": "allow" }` из
    // конфига остаётся рабочим — и внешний `cwd` оно по-прежнему не покрывает.
    if (byCommand.action === 'allow' && isFile && paths.some((p) => !isInsideAnyRoot(p, roots))) {
      return undefined;
    }
    return byCommand;
  }

  private _resolveRule(
    key: string,
    rule: PermissionRule,
    paths: string[],
    workingDir: string,
  ): PermissionDecision | undefined {
    if (typeof rule === 'string') {
      return { action: rule, reason: sm('permission.rule_matched', { key, action: rule }), matchedRule: key };
    }

    // Объект — файловые паттерны. Для тулов без путей учитываем только '*'.
    if (paths.length === 0) {
      const star = rule['*'];
      if (star) {
        return { action: star, reason: sm('permission.rule_prefix_matched', { key, action: star }), matchedRule: `${key}.*` };
      }
      return undefined;
    }

    let starAction: PermissionAction | undefined;
    for (const [pattern, action] of Object.entries(rule)) {
      if (pattern === '*') {
        starAction = action;
        continue;
      }
      for (const p of paths) {
        if (matchPathPattern(pattern, p, workingDir)) {
          return {
            action,
            reason: sm('permission.rule_pattern_matched', { key, pattern, action, path: p }),
            matchedRule: `${key}.${pattern}`,
            // Структурный «виновник» — путь, который попал под правило.
            params: { path: p },
          };
        }
      }
    }
    if (starAction) {
      return {
        action: starAction,
        reason: sm('permission.rule_prefix_matched', { key, action: starAction }),
        matchedRule: `${key}.*`,
      };
    }
    return undefined;
  }

  /**
   * Разрешение правил группы shell для execute_shell: паттерны матчатся по
   * команде (а не по пути). Поддержан префиксный синтаксис "git commit *".
   */
  private _resolveShellRule(
    key: string,
    rule: PermissionRule,
    command: string,
    _workingDir: string,
  ): PermissionDecision | undefined {
    if (typeof rule === 'string') {
      return { action: rule, reason: sm('permission.rule_matched', { key, action: rule }), matchedRule: key };
    }

    let starAction: PermissionAction | undefined;
    for (const [pattern, action] of Object.entries(rule)) {
      if (pattern === '*') {
        starAction = action;
        continue;
      }
      if (matchShellCommandPattern(pattern, command)) {
        return {
          action,
          reason: sm('permission.rule_command_matched', { key, pattern, action, command }),
          matchedRule: `${key}.${pattern}`,
          // Структурный «виновник» — команда, которая попала под правило.
          params: { command },
        };
      }
    }
    if (starAction) {
      return {
        action: starAction,
        reason: sm('permission.rule_prefix_matched', { key, action: starAction }),
        matchedRule: `${key}.*`,
      };
    }
    return undefined;
  }
}

/**
 * Ключ i18n для причины отказа Authority-слоя (ADR-041).
 *
 * Причины резолвера (`unknown`/`explicit`/`no_grant`) — машинные коды;
 * пользователю показывается локализованный текст (ADR-041).
 */
function authorityDenyMessageKey(
  reason: AuthorityGateResult['reason'],
): 'permission.authority_denied_unknown' | 'permission.authority_denied_explicit' | 'permission.authority_denied_no_grant' {
  switch (reason) {
    case 'explicit':
      return 'permission.authority_denied_explicit';
    case 'no_grant':
      return 'permission.authority_denied_no_grant';
    default:
      return 'permission.authority_denied_unknown';
  }
}

/** Резолвит все файловые параметры тула в абсолютные пути. */
export function extractPaths(
  toolName: string,
  params: Record<string, unknown>,
  workingDir: string,
): string[] {
  return extractPathParams(toolName, params).map((value) => resolvePath(value, workingDir));
}

/**
 * Совпадает ли путь с паттерном.
 *
 * Паттерн проверяется по абсолютному пути, затем — по относительному от
 * `workingDir` и от дополнительных корней периметра (`allowedRoots`, ADR-114:
 * сессия в worktree — корень проекта тоже часть периметра). Так правило
 * `read: { 'src/*': 'allow' }` покрывает файл в корне проекта, даже если
 * рабочий каталог сессии — каталог worktree.
 */
export function matchPathPattern(
  pattern: string,
  absolutePath: string,
  workingDir: string,
  allowedRoots?: readonly string[],
): boolean {
  if (globMatch(pattern, absolutePath)) return true;
  const dirs = [workingDir, ...(allowedRoots ?? [])];
  for (const dir of dirs) {
    if (!isInsideWorkingDir(absolutePath, dir)) continue;
    const rel = relative(dir, absolutePath).split('\\').join('/');
    if (globMatch(pattern, rel)) return true;
  }
  return false;
}

/**
 * ADR-126 §10: именованные правила `permission.rules.<key>` — строка (действие
 * для всех) либо объект glob-паттернов по имени. Общий резолвер для скиллов
 * (`skill`) и команд (`command`).
 */
function resolveNamedRule(
  config: PermissionConfig | undefined,
  key: string,
  name: string,
): PermissionDecision | undefined {
  const rule = config?.rules?.[key];
  if (rule === undefined) return undefined;

  if (typeof rule === 'string') {
    return {
      action: rule,
      reason: sm('permission.rule_matched', { key, action: rule }),
      matchedRule: key,
    };
  }

  let starAction: PermissionAction | undefined;
  for (const [pattern, action] of Object.entries(rule)) {
    if (pattern === '*') {
      starAction = action;
      continue;
    }
    if (globMatch(pattern, name)) {
      return {
        action,
        reason: sm('permission.rule_pattern_matched', { key, pattern, action, path: name }),
        matchedRule: `${key}.${pattern}`,
      };
    }
  }
  if (starAction) {
    return {
      action: starAction,
      reason: sm('permission.rule_prefix_matched', { key, action: starAction }),
      matchedRule: `${key}.*`,
    };
  }
  return undefined;
}

/**
 * ADR-126 §10: per-skill permissions. Правило — `permission.rules.skill`:
 * строка (действие для всех скиллов) либо объект glob-паттернов по имени
 * скилла. `deny` скрывает скилл из каталога (в отличие от capability-unavailable,
 * где скилл виден); наследуется саб-агентами (derive.ts).
 */
export function resolveSkillRule(
  config: PermissionConfig | undefined,
  skillName: string,
): PermissionDecision | undefined {
  return resolveNamedRule(config, 'skill', skillName);
}

/**
 * ADR-126 §10: per-command permissions. Правило — `permission.rules.command`:
 * строка либо объект glob-паттернов по имени команды. `deny` скрывает команду
 * из `/commands` и блокирует резолвинг; наследуется саб-агентами (derive.ts).
 */
export function resolveCommandRule(
  config: PermissionConfig | undefined,
  commandName: string,
): PermissionDecision | undefined {
  return resolveNamedRule(config, 'command', commandName);
}

/**
 * ADR-126 §5: per-script permissions. Правило — `permission.rules.script`:
 * строка (действие для всех скриптов) либо объект glob-паттернов по имени
 * скрипта. `deny` скрывает скрипт из реестра и блокирует запуск; наследуется
 * саб-агентами (derive.ts — правила копируются как есть).
 */
export function resolveScriptRule(
  config: PermissionConfig | undefined,
  scriptName: string,
): PermissionDecision | undefined {
  return resolveNamedRule(config, 'script', scriptName);
}

/**
 * Путь внутри рабочего каталога — с учётом симлинков.
 *
 * Сначала лексическая проверка (как раньше), затем разыменование: путь,
 * лексически лежащий внутри workspace, но ведущий через симлинк наружу,
 * НЕ считается внутренним — он уходит в ветку `external_directory` (ask/deny по
 * правилам). Не удалось разыменовать (битый симлинк/цикл) — fail-closed
 * (`false`, т.е. трактуется как внешний относительный путь).
 */
export function isInsideWorkingDir(p: string, workingDir: string): boolean {
  if (!isLexicallyInside(workingDir, p)) return false;
  return isInsideReal(workingDir, p);
}
