/**
 * ADR-095 (шаг O9e/O9f): остаток приватных доменов оркестратора — предикаты
 * доступности инструментов, MCP-скоуп, сессионные хелперы (расписание,
 * интервью, авто-имя, обфускация), резолверы проекта/каталога/прав и
 * gateway-обвязка.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичные члены фасада (`obfuscateUserMessageForHistory`) остались тонкими
 * делегатами с теми же сигнатурами — публичная поверхность класса не меняется.
 *
 * Инварианты: ADR-071 (политики и MCP-скоуп), ADR-051 (расписание в промпте),
 * ADR-069 (проектные инструкции), ADR-029 (эффективные права по цепочке
 * `parentId`), ADR-036 (обфускация секретов в истории), ADR-144 (точечные
 * мутации метаданных).
 */
import type {
  AgentDefinition,
  PlanMode,
  Project,
  Session,
  SessionMode,
} from '@itphx/synth-shared';
import type { UnavailableTool } from '../context/state-messages.js';
import { computeToolAvailability } from '../permission/availability.js';
import { resolveMcpScope, type McpScopeDecision } from '../mcp/scope.js';
import { RUNTIME_DEP_BINARY, TOOL_RUNTIME_DEP } from '../tools/runtime-deps.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';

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
 * `disabled`; иначе — состояние менеджера (`circuit-open`/`connected`/`error`).
 */
export function resolveMcpServerStatus(
  source: OrchestratorDepsSource,
  name: string,
  enabled: boolean,
): 'disabled' | 'circuit-open' | 'connected' | 'error' {
  if (!enabled) return 'disabled';
  const raw = source.mcpManager?.getServerStatus(name);
  return raw === 'circuit-open' ? 'circuit-open' : raw === 'connected' ? 'connected' : 'error';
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
