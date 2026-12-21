/**
 * ADR-095 (шаг O9e/O9f): остаток приватных доменов оркестратора — предикаты
 * доступности инструментов, MCP-скоуп, сессионные хелперы (расписание,
 * интервью, «разговорные» сообщения), роль агента, защищённые пути,
 * chars-per-token, каталог скиллов, права по цепочке `parentId` и
 * терминальный исход хода.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичный член фасада (`resolveMcpServers`) остался тонким делегатом с той же
 * сигнатурой — публичная поверхность класса не меняется.
 *
 * Здесь:
 *  - предикаты доступности и MCP-скоуп (ADR-071 §2.2/§2.3/§2.4/§2.6);
 *  - роль агента и её алиасы (`resolveEffectiveAgentRole`,
 *    `resolveAgentDefinition` — фоллбек на `assistant` с предупреждением);
 *  - защищённые пути и текст сообщения безопасности (ADR-036);
 *  - chars-per-token модели: чтение, дефолт и калибровка EWMA (ADR-071 §2.6);
 *  - сессионные хелперы: активность расписания (ADR-051), уместность интервью
 *    (PROP-083), «разговорные» сообщения и реплики человека;
 *  - каталог скиллов и scope-гейты (ADR-126 §5/§11);
 *  - загрузка проекта сессии и эффективный список MCP-серверов (ADR-071 §2.4);
 *  - aux-расход (`recordAuxUsageForSession`, ADR-102), ACL модели
 *    (`findForbiddenModelAccess`), эффективные права по цепочке `parentId`
 *    (`effectivePermission`, ADR-029 chain-no-copy) и терминальный исход хода
 *    (`handleSessionLlmFailure`, ADR-150).
 *
 * Инварианты: ADR-071 (политики и MCP-скоуп), ADR-051 (расписание в промпте),
 * ADR-069 (проектные инструкции), ADR-029 (эффективные права по цепочке
 * `parentId`), ADR-036 (обфускация секретов в истории), ADR-144 (точечные
 * мутации метаданных).
 */
import type {
  AgentDefinition,
  McpServerEffective,
  McpToolDetail,
  Message,
  PermissionConfig,
  PermissionDecision,
  PlanMode,
  Project,
  Session,
  SessionMode,
  TokenUsage,
} from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
import { join } from 'node:path';
import { warning } from '../../logger.js';
import { findForbiddenModelPair, type ModelPairRef } from '../../models/model-access.js';
import { isServiceUserMessage } from '../../sessions/user-messages.js';
import { DEFAULT_AGENT_ID, resolveAgentRoleAlias } from '../agents/index.js';
import { DEFAULT_CHARS_PER_TOKEN, calibrateCharsPerToken, estimateTokens } from '../context/token-ratio.js';
import type { UnavailableTool } from '../context/state-messages.js';
import { resolveMcpScope, type McpScopeDecision } from '../mcp/scope.js';
import { computeToolAvailability } from '../permission/availability.js';
import { resolveEffectivePermission } from '../permission/effective.js';
import { loadProtectedPaths } from '../security/protected-paths.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import type { ComposerSkillsCatalog } from '../skills/catalog.js';
import type { SkillScopeOptions } from '../skills/types.js';
import { RUNTIME_DEP_BINARY, TOOL_RUNTIME_DEP } from '../tools/runtime-deps.js';
import { recordAuxUsage } from '../usage-accounting.js';
import type { AuxUsageInput } from '../usage-accounting.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
// ADR-095 (шаг O9f): терминальный исход хода — тот же обработчик, что у
// вынесенного шва ошибок (`orchestrator/errors.ts`).
import { handleLlmFailure, type LlmFailureContext } from './errors.js';
// ADR-095 (шаг O9f): предикат доступности — тот же шов, что у сборки промпта.
import { availabilityPredicate } from './prompt.js';
// ADR-095 (шаг O9f): обфускация записи об остановке — `orchestrator/security.ts`.
import { obfuscateUserMessageForHistory } from './security.js';
import type { ProcessMessageResult } from './types.js';

/**
 * ADR-071 §2.6: тул жёстко отключён администратором (`tools.disabled`) — по
 * capability или по имени. `runtime` неотключаем (защита на API + здесь).
 */
export function isAdminDisabled(
  source: OrchestratorDepsSource,
  tool: { name: string; capabilities: readonly string[] },
): boolean {
  const disabled = source.toolsDisabled;
  if (disabled.capabilities.length === 0 && disabled.tools.length === 0) return false;
  // Ядро сессии (plan/todo/project/reference/classify) неотключаемо.
  if (tool.capabilities.includes('runtime')) return false;
  if (disabled.tools.includes(tool.name)) return true;
  return tool.capabilities.some((cap) => disabled.capabilities.includes(cap));
}

/**
 * ADR-071 §2.3/§2.6: единый предикат тулов для `selectForSession`.
 * Всегда исключает admin-disabled; в режиме `available` дополнительно
 * фильтрует по доступности (mode/role/mcpToolSettings).
 */
export function toolPredicate(
  source: OrchestratorDepsSource,
  availability?: (tool: { name: string; capabilities: readonly string[] }) => boolean,
): (tool: { name: string; capabilities: readonly string[] }) => boolean {
  return (tool) => {
    if (isAdminDisabled(source, tool)) return false;
    if (availability && !availability(tool)) return false;
    return true;
  };
}

/**
 * ADR-071 §2.2: статус MCP-сервера для API/промпта. Отключённый сервер —
 * `disabled`; иначе — состояние менеджера (`circuit-open`/`connected`/`error`/
 * `disconnected`). `disconnected` (сервер ещё ни разу не подключался — после
 * рестарта инстанса это норма) — отдельный статус, а не `error`: иначе UI
 * рисует «ошибка» у здорового сервера до первого хода.
 */
export function resolveMcpServerStatus(
  source: OrchestratorDepsSource,
  name: string,
  enabled: boolean,
): 'disabled' | 'circuit-open' | 'connected' | 'error' | 'disconnected' {
  if (!enabled) return 'disabled';
  const raw = source.mcpManager?.getServerStatus(name);
  if (raw === 'circuit-open' || raw === 'connected' || raw === 'disconnected') return raw;
  return 'error';
}

/**
 * ADR-071 §2.4 + PROP-146: решения по эффективному набору MCP. Модель per-item:
 * системный мастер (`systemEnabled`) → проектный hard-gate (`project.enabled`)
 * → сессионный opt-out → снапшот/явное включение. Проектные записи реестра
 * (`scopeId` = id проекта сессии) видны только в своём проекте и не проходят
 * проектный allow-list. Системный мастер — только реестровое `enabled`
 * (`config.enabled` — сид, не гейт). Уровень по приоритету
 * `system > project`. Чистый резолвинг — I/O только загрузка проекта
 * (передаётся снаружи, чтобы не читать дважды).
 */
export function resolveMcpDecisions(
  source: OrchestratorDepsSource,
  session: Session,
  project: Project | null,
): McpScopeDecision[] {
  const manager = source.mcpManager;
  if (!manager) return [];
  const config = manager.getConfig();
  const servers = Object.keys(config).map((name) => ({
    name,
    origin: manager.getServerOrigin(name),
    // PROP-146: скоуп записи реестра — им резолв отсекает проектные записи
    // чужих проектов (у runtime-серверов исполнителя/гибрида его нет).
    scopeId: manager.getServerScopeId(name),
    systemEnabled: manager.isServerSystemEnabled(name),
    // ADR-077 (шаг B2): серверы пула исполнителей — system-level runtime-записи.
    ...(manager.isExecutorServer?.(name) === true ? { executor: true } : {}),
  }));
  // ADR-077 (шаг B2): серверы исполнителя включены по умолчанию (их состав
  // задаёт оператор топологии в конфигурации исполнителя); сессионный
  // opt-out (`mcpDisabledServers`) по-прежнему работает.
  const executorNames = manager.getExecutorServerNames?.() ?? [];
  return resolveMcpScope(servers, project, {
    enabled: [...(session.settings.mcpServers ?? []), ...executorNames],
    disabled: session.settings.mcpDisabledServers,
    defaultOn: session.settings.mcpDefaultOn,
  });
}

/**
 * ADR-071 §2.1: имена активных MCP-серверов сессии (эффективный скоуп).
 * Используется для наследования MCP-скоупа resumed-саб-агентом от родителя.
 */
export async function resolveActiveMcpServers(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<string[]> {
  if (!source.mcpManager) return [];
  const project = await source.loadProject(session);
  return resolveMcpDecisions(source, session, project).filter((d) => d.enabled).map((d) => d.name);
}

/**
 * ADR-071 §2.1: подсказки модели о недоступных инструментах
 * (`mode`/`role`) для chronological-сообщений `mode_change`/`agent_switch`.
 * Список tool-дефинишенов постоянен — фильтрация по режиму/роли здесь только
 * для информирования модели, а не для скрытия тулов.
 */
export function collectUnavailableTools(
  source: OrchestratorDepsSource,
  session: Session,
  sessionMode: SessionMode,
  planMode: PlanMode,
  planApproved: boolean,
  agentDef: AgentDefinition | undefined,
  mcpServers: Iterable<string> = [],
  /**
   * ADR-071 §2.3: какие слои включать в подсказки. Слой с политикой
   * `available` в запросе уже сужен до доступных — подсказки о его
   * недоступных тулах не нужны.
   */
  include: { builtin: boolean; mcp: boolean } = { builtin: true, mcp: true },
  /**
   * ADR-075: задан ли рабочий каталог проекта. `false` — file/shell/git-тулы
   * помечаются причиной `workspace` в подсказках модели.
   */
  workspaceReady = true,
): UnavailableTool[] {
  if (!source.toolRegistry) return [];
  const unavailable: UnavailableTool[] = [];
  // ADR-071 §2.1: MCP-тулы вне активных серверов сессии не подсказываем —
  // глобальный реестр держит их постоянно, но скоуп сессии фильтруется.
  const activeMcp = new Set(mcpServers);
  for (const tool of source.toolRegistry.list()) {
    const toolSource = tool.source ?? 'builtin';
    if (toolSource === 'mcp') {
      if (!include.mcp) continue;
      if (tool.mcpServer == null || !activeMcp.has(tool.mcpServer)) continue;
    } else if (!include.builtin) {
      continue;
    }
    // ADR-071 §2.6: admin-disabled — не подсказываем (ограничение администратора,
    // а не режим/роль).
    if (isAdminDisabled(source, tool)) continue;
    const availability = computeToolAvailability(tool.name, tool.capabilities, {
      sessionMode,
      planMode,
      planApproved,
      mcpToolSettings: session.settings.mcpToolSettings,
      agentCapabilities: agentDef?.capabilities,
      runtimeDeps: source.runtimeDeps,
      workspaceReady,
      // PROP-124 §0: режим инстанса для SSH-ключей (`ssh.mode`).
      getSshMode: () => source.getSshMode?.() ?? 'tools',
      // PROP-132 (Ф5): мастер-выключатель терминалов (`terminal.enabled`).
      getTerminalEnabled: () => source.terminalService?.isEnabled() ?? true,
    });
    if (!availability.available && availability.reason) {
      const dep = availability.reason === 'dependency' ? TOOL_RUNTIME_DEP[tool.name] : undefined;
      unavailable.push({
        name: tool.name,
        reason: availability.reason,
        ...(dep ? { binary: RUNTIME_DEP_BINARY[dep] } : {}),
        // ADR-077: деталь недоступности (состав пула исполнителей).
        ...(availability.detail ? { detail: availability.detail } : {}),
      });
    }
  }
  return unavailable;
}

/**
 * Эффективная роль агента с учётом алиасов прежнего набора ролей.
 *
 * У старых сессий `settings.agentRole` может хранить id роли, которой в
 * текущем наборе нет (`pm`, `developer`, `qa`, `analyst`, `auditor`): набор
 * заменён на `leader`/`fixer`/`tester`/`researcher`/`security-auditor`, но
 * метка в сессии историческая и не переписывается. Правило:
 *  - роль не задана — как есть;
 *  - реестр знает роль — как есть;
 *  - иначе алиас (`pm` → `leader`) существует и целевой агент есть в
 *    реестре — возвращается алиас (промпт, capabilities, лимиты — целевого
 *    агента);
 *  - иначе исходная роль: дальше сработает прежний фоллбек `assistant`
 *    (`resolveAgentDefinition` с предупреждением).
 */
export function resolveEffectiveAgentRole(
  source: OrchestratorDepsSource,
  agentRole: string | undefined,
): string | undefined {
  if (!agentRole || !source.agentRegistry) return agentRole;
  if (source.agentRegistry.get(agentRole)) return agentRole;
  const alias = resolveAgentRoleAlias(agentRole);
  if (alias && source.agentRegistry.get(alias)) return alias;
  return agentRole;
}

/**
 * Определение агента по роли с фоллбеком на агента по умолчанию.
 *
 * В инстансах с историей `settings.agentRole` может ссылаться на роль,
 * которой больше нет в наборе (например, удалённая роль из прежнего набора
 * `pm`/`developer`/`qa`/…). Сначала пробуется алиас прежней роли
 * (`resolveAgentRoleAlias`: `pm` → `leader`), и только если его нет в
 * реестре — **определение агента по умолчанию** (`DEFAULT_AGENT_ID` —
 * `assistant`) с предупреждением в лог. Ход не должен ни падать, ни
 * оставаться без ограничений роли (иначе неизвестная роль = «агент без
 * ограничений», fail-open). Строка `effectiveAgentRole` при фоллбеке остаётся
 * прежней (attribution, аналитика, `promptStates` — историческая метка).
 *
 * Предупреждение печатается один раз на роль за жизнь процесса (см.
 * `_warnedUnknownAgentRoles`), иначе старые сессии писали бы его на каждом ходе.
 * Без реестра агентов фоллбека нет — поведение прежнее (`undefined`).
 */
export function resolveAgentDefinition(
  source: OrchestratorDepsSource,
  agentRole: string | undefined,
): AgentDefinition | undefined {
  if (!agentRole || !source.agentRegistry) return undefined;
  const found = source.agentRegistry.get(agentRole);
  if (found) return found;
  // Алиас прежней роли: не ошибка и не повод для предупреждения.
  const alias = resolveAgentRoleAlias(agentRole);
  if (alias) {
    const aliased = source.agentRegistry.get(alias);
    if (aliased) return aliased;
  }
  if (!source.warnedUnknownAgentRoles.has(agentRole)) {
    source.warnedUnknownAgentRoles.add(agentRole);
    warning(
      'AGENTS',
      `Неизвестная роль агента «${agentRole}» — используется роль по умолчанию «${DEFAULT_AGENT_ID}»`,
    );
  }
  return source.agentRegistry.get(DEFAULT_AGENT_ID);
}

/**
 * Политика защищённых путей: системный дефолт definitions/protected-paths.json
 * + override {dataDir}/security/protected-paths.json (каскад add/remove)
 * + динамические префиксы инстанса `{dataDir}/secrets` и `{dataDir}/security`.
 * Ленивая загрузка с кэшем; при недоступности dataDir/файлов — системный дефолт.
 */
export function getProtectedPaths(
  source: OrchestratorDepsSource,
): ProtectedPathsPolicy | null {
  // Кэш живёт на фасаде (`protectedPathsCache`): снимок полей создаётся на
  // каждый вызов, поэтому мутация в снимке не пережила бы и одного обращения
  // (тот же приём, что у `AttachmentCaches`, ADR-095 шаг O9b).
  const cache = source.protectedPathsCache;
  if (cache.loaded) return cache.policy;
  cache.loaded = true;
  try {
    cache.policy = loadProtectedPaths({
      overridePath: join(source.dataDir, 'security', 'protected-paths.json'),
      dataDir: source.dataDir,
    });
  } catch {
    cache.policy = null;
  }
  return cache.policy;
}

/** Включена ли защита защищённых путей (тумблер полного отключения). */
export function getProtectedPathsEnabled(
  source: OrchestratorDepsSource,
): boolean {
  return source.securityConfig.protectedPaths?.enabled ?? true;
}

/**
 * Локализованный текст сообщения безопасности для model/UI. Для решений с
 * messageId (защищённые пути, запрещённые команды) берётся из промпт-файла;
 * иначе — обычный reason. Текст включает префикс "Permission denied/required".
 */
export function securityMessage(
  source: OrchestratorDepsSource,
  decision: PermissionDecision, lang: string,
): string | undefined {
  if (!decision.messageId) return undefined;
  return source.contextConfig?.getSecurityMessage(decision.messageId, lang, decision.params) ?? undefined;
}

/**
 * ADR-071 §2.6: сохранённый chars-per-token модели (без дефолта).
 * `undefined` — калибровки нет (первый семпл EWMA берётся как есть).
 */
export async function loadTokenRatio(
  source: OrchestratorDepsSource,
  model: string | undefined,
): Promise<number | undefined> {
  if (!model || !source.tokenRatioLoader) return undefined;
  try {
    const ratio = await source.tokenRatioLoader(model);
    if (typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0) return ratio;
  } catch {
    // ошибка чтения runtime-настроек не должна ломать сборку промпта
  }
  return undefined;
}

/**
 * ADR-071 §2.6: chars-per-token модели. Нет калибровки — дефолт 4.
 */
export async function resolveTokenRatio(
  source: OrchestratorDepsSource,
  model: string | undefined,
): Promise<number> {
  return (await loadTokenRatio(source, model)) ?? DEFAULT_CHARS_PER_TOKEN;
}

/**
 * ADR-071 §2.6: калибровка chars-per-token после успешного ответа
 * (`promptChars / usage.inputTokens`). EWMA + границы/порог — в
 * `calibrateCharsPerToken`. Ошибка сохранения не влияет на ход.
 *
 * `currentRatio` — уже загруженное в этом ходе значение (без дефолта):
 * повторно `_tokenRatioLoader` не читаем, а пустое значение корректно даёт
 * первый семпл EWMA «как есть».
 */
export async function calibrateTokenRatio(
  source: OrchestratorDepsSource,

  model: string | undefined,
  promptChars: number,
  usage: TokenUsage | undefined,
  currentRatio: number | undefined,
): Promise<void> {
  if (!model || !usage || !source.onTokenRatioCalibrated) return;
  const next = calibrateCharsPerToken(promptChars, usage.inputTokens, currentRatio);
  if (next == null) return;
  try {
    await source.onTokenRatioCalibrated(model, next);
  } catch (e) {
    warning('ORCHESTRATOR', `Не удалось сохранить калибровку chars-per-token: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * ADR-051: текущий ход инициирован планировщиком. При явном `message` — по его
 * метаданным (`metadata.scheduler === true`); без него (диагностика
 * `getPromptInfo`) — по последнему «разговорному» сообщению (user|assistant).
 */
export function schedulerCurrentTurn(
  source: OrchestratorDepsSource,
  session: Session, message?: Message,
): boolean {
  if (message) return message.metadata?.scheduler === true;
  const last = lastConversationalMessage(source, session);
  return last?.metadata?.scheduler === true;
}

/**
 * PROP-083: доступность онбординг-тула `profile_update` текущему агенту — гейт
 * инжекта блока `[INTERVIEW]`. Источник доступности единый: реестр (`get`) +
 * admin-отключение (`_isAdminDisabled`) + `_availabilityPredicate`
 * (`computeToolAvailability`: роль/mode/dependency/workspace), без дублирования
 * логики. Нет реестра/тула — fail-closed (интервью не инжектим).
 */
export function profileUpdateAvailable(
  source: OrchestratorDepsSource,

  session: Session,
  agentDef: AgentDefinition | undefined,
  sessionMode: SessionMode,
  planMode: PlanMode,
  planApproved: boolean,
  workspaceReady: boolean,
): boolean {
  const tool = source.toolRegistry?.get('profile_update');
  if (!tool) return false;
  if (isAdminDisabled(source, tool)) return false;
  return availabilityPredicate(
    source,
    session, sessionMode, planMode, planApproved, agentDef, workspaceReady,
  )(tool);
}

/**
 * Интервью уместно, только если это первое сообщение сессии И от пользователя
 * (не Scheduler и не системное) И текущий агент реально может сохранить ответы
 * (`profile_update` доступен — capability `user`, тул не admin-disabled).
 * При явном `message` (реальный ход) — оно само и есть проверяемое: среди
 * «разговорных» (user|assistant) не должно быть других, кроме него. Без
 * `message` (диагностика `getPromptInfo`) — «разговорных» ровно одно и это
 * user-сообщение от пользователя.
 *
 * Служебные user-сообщения (контекст терминала PROP-132, уведомление фонового
 * прогона, steer-инъекция, сообщение шедулера, вложение тула) репликами
 * человека не являются (`sessions/user-messages.ts`) и разговорными не
 * считаются: иначе служебный контекст, доставленный **перед** вопросом,
 * «съедал» бы право на интервью у первого настоящего вопроса сессии.
 */
export function interviewEligible(
  source: OrchestratorDepsSource,

  session: Session,
  message: Message | undefined,
  toolAccess: {
    agentDef: AgentDefinition | undefined;
    sessionMode: SessionMode;
    planMode: PlanMode;
    planApproved: boolean;
    workspaceReady: boolean;
  },
): boolean {
  if (
    !profileUpdateAvailable(source,
      session,
      toolAccess.agentDef,
      toolAccess.sessionMode,
      toolAccess.planMode,
      toolAccess.planApproved,
      toolAccess.workspaceReady,
    )
  ) {
    return false;
  }
  const conversational = session.messages.filter((m) => isDialogueMessage(source, m));
  if (message) {
    if (!isUserMessage(source, message)) return false;
    return conversational.every((m) => m.id === message.id);
  }
  return conversational.length === 1 && isUserMessage(source, conversational[0]!);
}

/**
 * «Разговорное» сообщение: ответ агента или реплика человека.
 *
 * Служебные user-сообщения (фон, steer, шедулер, контекст терминала,
 * вложение тула) репликами человека не являются — см.
 * `sessions/user-messages.ts` (`isServiceUserMessage`).
 */
export function isDialogueMessage(
  source: OrchestratorDepsSource,
  message: Message,
): boolean {
  if (message.role === MessageRole.ASSISTANT) return true;
  if (message.role !== MessageRole.USER) return false;
  return !isServiceUserMessage(message);
}

/** Сообщение «от пользователя»: role user, не Scheduler и без метки планировщика. */
export function isUserMessage(
  source: OrchestratorDepsSource,
  message: Message,
): boolean {
  return message.role === MessageRole.USER
    && message.metadata?.scheduler !== true
    && message.author !== 'Scheduler';
}

/**
 * Последнее «разговорное» сообщение (user|assistant) в истории сессии.
 *
 * Служебные user-сообщения (контекст терминала, фон, steer, вложение тула)
 * разговорными не считаются и не маскируют последнее разговорное сообщение.
 * Сообщение планировщика — исключение: оно служебное, но именно его маркер
 * `metadata.scheduler` проверяет `schedulerCurrentTurn` (ADR-051).
 */
export function lastConversationalMessage(
  source: OrchestratorDepsSource,
  session: Session,
): Message | undefined {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const msg = session.messages[i]!;
    if (msg.role === MessageRole.ASSISTANT) return msg;
    if (msg.role !== MessageRole.USER) continue;
    if (msg.metadata?.scheduler === true) return msg;
    if (!isServiceUserMessage(msg)) return msg;
  }
  return undefined;
}

/**
 * ADR-051: активность расписания в сессии — есть ли в истории сообщение
 * планировщика (`metadata.scheduler === true`) или (если задан резолвер)
 * включённое расписание с целью-сессией. Первое — дешёвая проверка по уже
 * загруженной истории; второе — late-bound `ScheduleStore.hasEnabledTargetFor`.
 * Ошибка резолвера не роняет ход — трактуется как «неактивно».
 */
export async function resolveSchedulerActive(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<boolean> {
  if (session.messages.some((message) => message.metadata?.scheduler === true)) {
    return true;
  }
  if (source.isSchedulerActive) {
    try {
      return await source.isSchedulerActive(session.id);
    } catch {
      return false;
    }
  }
  return false;
}

/** Единая запись aux-расхода (счётчики сессии + роллап `usage`). */
export function recordAuxUsageForSession(
  source: OrchestratorDepsSource,
  input: AuxUsageInput,
): Promise<void> {
  return recordAuxUsage(
    {
      sessionManager: source.sessionManager,
      analytics: source.analytics,
      modelPriceLoader: source.modelPriceLoader,
    },
    input,
  );
}

/**
 * Первая **запрещённая** пара по ACL модели для владельца сессии
 * (`undefined` — доступ есть). Один шов на все точки принуждения внутри движка:
 * подготовка хода и тул `task` спрашивают его, а не каждый своё правило.
 */
export async function findForbiddenModelAccess(
  source: OrchestratorDepsSource,

  session: Session,
  message: Message | undefined,
  pairs: readonly ModelPairRef[],
): Promise<ModelPairRef | undefined> {
  if (!source.resolveModelAccess) return undefined;
  const principal = source.resolveModelAccessPrincipal
    ? await source.resolveModelAccessPrincipal(session, message)
    : null;
  return findForbiddenModelPair(pairs, source.resolveModelAccess, principal);
}

/**
 * ADR-126 §5: каталог скиллов для промпта (аналог `_collectComposerMcpServers`).
 * Учитывает project-trust, binding агента, capability-aware и permission-deny
 * (`deny` скрывает). Ошибка discovery не должна ломать ход — возвращаем
 * `undefined` (блоки не добавляются).
 */
export async function collectSkillsCatalog(
  source: OrchestratorDepsSource,
  args: {
  session: Session;
  agentDef: AgentDefinition | undefined;
  effectiveAgentRole: string | undefined;
  workingDir: string;
  permissionConfig: PermissionConfig;
  project?: Project | null;
}): Promise<ComposerSkillsCatalog | undefined> {
  if (!source.skillRuntime) return undefined;
  const { session, agentDef, effectiveAgentRole, workingDir, permissionConfig, project } = args;
  try {
    return await source.skillRuntime.buildCatalog({
      projectWorkspace: workingDir,
      agent: { id: effectiveAgentRole, groups: agentDef?.groups },
      capabilities: agentDef?.capabilities,
      permissionConfig,
      ...skillScopeFor(source, session, project ?? null),
    });
  } catch {
    return undefined;
  }
}

/**
 * ADR-126 §11: scope-гейты скиллов сессии (система/проект/сессия) — единый
 * объект для каталога промпта и тула `skill` (в т.ч. у саб-агентов).
 */
export function skillScopeFor(
  source: OrchestratorDepsSource,
  session: Session, project: Project | null,
): SkillScopeOptions {
  return {
    // Проект без `skills` — гейт не задан (legacy, доступно всё).
    projectEnabled: project?.skills ? project.skills.enabled : undefined,
    defaultOn: session.settings.skillsDefaultOn,
    systemDisabled: source.skillsDisabled,
    sessionEnabled: session.settings.skills,
    sessionDisabled: session.settings.skillsDisabled,
  };
}

/** ADR-071 §2.4: загрузка проекта сессии (для проектного MCP-скоупа). */
export async function loadProject(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<Project | null> {
  if (!session.projectId || !source.projectStore) return null;
  try {
    return await source.projectStore.load(session.projectId);
  } catch {
    return null;
  }
}

/**
 * ADR-071 §2.4: эффективный список MCP-серверов сессии (включая отключённые с
 * причиной) — единый источник для API `GET /sessions/:id/mcp` и промпта.
 */
export async function resolveMcpServers(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<McpServerEffective[]> {
  const manager = source.mcpManager;
  if (!manager) return [];
  const project = await loadProject(source, session);
  const decisions = resolveMcpDecisions(source, session, project);
  // ADR-071 §2.6: единый ratio для оценок токенов (калибровка модели сессии).
  const tokenRatio = await resolveTokenRatio(source, session.settings.model);
  return decisions.map((d) => {
    const status = resolveMcpServerStatus(source, d.name, d.enabled);
    const rawTools = manager.getServerTools(d.name) ?? [];
    // ADR-071 §2.6: пер-тульные chars/estTokens — по тому же JSON-определению,
    // что уходит в слой `mcp.tools` (имя с префиксом сервера + [MCP:...]).
    const toolDetails: McpToolDetail[] = rawTools.map((tool) => {
      const fullName = `${d.name}_${tool.name}`;
      const chars = JSON.stringify({
        type: 'function',
        function: {
          name: fullName,
          description: `[MCP:${d.name}] ${tool.description}`,
          parameters: tool.inputSchema,
        },
      }).length;
      const adminDisabled = isAdminDisabled(source, { name: fullName, capabilities: ['mcp'] });
      return {
        name: tool.name,
        chars,
        estTokens: estimateTokens(chars, tokenRatio),
        ratio: tokenRatio,
        ...(adminDisabled ? { adminDisabled: true } : {}),
      };
    });
    const chars = toolDetails.reduce((sum, t) => sum + t.chars, 0);
    // PROP-125: причина недоступности/деградации сервера (без секретов) —
    // чтобы `GET /sessions/:id/mcp` и промпт показывали не «просто error».
    const error = manager.getServerError?.(d.name);
    // Описание сервера (из конфига/менеджера) — UI показывает его в «Подробностях»
    // карточки MCP-сервера; пустое описание не отдаётся.
    const description = manager.getServerDescription?.(d.name);
    // Авторство/время: запись в реестре (`createdAt`) и текущее соединение
    // (`connectedAt`, только для реально подключённого сервера).
    const createdAt = manager.getServerCreatedAt?.(d.name);
    const connectedAt = manager.getServerConnectedAt?.(d.name);
    return {
      name: d.name,
      level: d.level,
      enabled: d.enabled,
      ...(d.reason ? { reason: d.reason } : {}),
      connected: status === 'connected',
      status,
      origin: d.origin,
      trust: manager.getServerTrust(d.name),
      author: manager.getServerAuthor(d.name),
      // PROP-125: источник сервера — локальный инстанс или сервер гибрида.
      source: manager.isRemoteServer?.(d.name) === true ? 'server' : 'local',
      ...(createdAt ? { createdAt } : {}),
      ...(connectedAt ? { connectedAt } : {}),
      ...(error ? { error } : {}),
      ...(description ? { description } : {}),
      tools: rawTools.map((tool) => tool.name),
      chars,
      estTokens: estimateTokens(chars, tokenRatio),
      ratio: tokenRatio,
      toolDetails,
    };
  });
}

/**
 * ADR-029 (chain-no-copy): эффективные правила прав сессии.
 *
 * Живой резолв по цепочке `parentId` (`resolveEffectivePermission`):
 * собственные правила сессии (гранты, `deny`-дополнения роли) поверх
 * унаследованных от родителей, `fallback` — конфиг инстанса. Копии правил
 * родителя в сессии нет, поэтому грант, выданный или отозванный у родителя,
 * виден ребёнку со следующей проверки.
 *
 * Для корневой сессии (`parentId` нет) резолв не делает ни одного чтения
 * хранилища — это обычный merge с `_permissionConfig`.
 */
export async function effectivePermission(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<PermissionConfig> {
  return resolveEffectivePermission({
    session,
    getSession: (id) => source.sessionManager.getSession(id),
    fallback: source.permissionConfig,
  });
}

/**
 * Единая обработка ошибки LLM-стрима основной сессии: пишет last_error в
 * user-сообщение (по stream_id), учитывает расход неудавшегося вызова как
 * aux `llm-error` (когда повтор невозможен/исчерпан) и возвращает
 * ProcessMessageResult. Assistant-сообщение об ошибке **не создаётся**
 * (решение владельца 2026-11-06): в ленте её показывает временная плашка
 * `stream.error`, после reload в истории ничего не остаётся. Публикация
 * финального исхода (stream.retry для recoverable / stream.error для
 * non-recoverable) — зона ответственности QueueProcessor, чтобы не было
 * двойной публикации stream.error. Если ошибка recoverable — session
 * разблокируется на уровне QueueProcessor после исчерпания попыток; сессия
 * не остаётся заблокированной навсегда.
 *
 * ADR-150: при терминальном исходе пишется durable-запись причины
 * остановки (`engine/stop-record.ts`) — служебное сообщение
 * `execution_stopped` в истории. `opts.stopRecord === false` отключает её
 * для вспомогательных LLM-вызовов (сжатие контекста, debug-эхо): они ход
 * пользователя **не** останавливают, и запись для них была бы ложной.
 */
export async function handleSessionLlmFailure(
  source: OrchestratorDepsSource,

  sessionId: string,
  streamId: string,
  error: unknown,
  attempt?: number,
  ctx?: LlmFailureContext,
  opts?: { stopRecord?: boolean },
): Promise<ProcessMessageResult> {
  const withStopRecord = opts?.stopRecord !== false;
  return handleLlmFailure(sessionId, streamId, error, attempt, ctx, {
    sessionManager: source.sessionManager,
    recordUsage: (input) => recordAuxUsageForSession(source, input),
    ...(withStopRecord
      ? {
        eventBus: source.eventBus,
        obfuscate: (sid: string, message: Message) => obfuscateUserMessageForHistory(source, sid, message),
      }
      : {}),
    ...(source.llmMaxRetries !== undefined ? { globalMaxRetries: source.llmMaxRetries } : {}),
  });
}
