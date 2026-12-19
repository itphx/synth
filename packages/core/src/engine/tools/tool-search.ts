/**
 * Режим предъявления тулов `search`: тул `tool_search`.
 *
 * Ищет deferred-тулы (все тулы реестра, кроме always-on) по имени и описанию,
 * возвращает совпадения с кратким описанием и доступностью (capability-aware:
 * недоступные тоже показываются — с причиной и подсказкой «доступно агентам»
 * для `role`), а найденные имена добавляет в `session.settings.deferredToolsLoaded`
 * (точечная мутация метаданных, потолок `tools.maxLoaded` — вытесняются самые
 * старые).
 *
 * Capability `runtime` — always-on, в plan-режиме разрешён.
 */
import { z } from 'zod';
import { ToolCapability } from '@itphx/synth-shared';
import type {
  PlanMode,
  Session,
  SessionMode,
  SshMode,
  ToolDefinition,
  ToolsDisabledConfig,
  ToolsPolicy,
} from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { ToolRegistry } from './registry.js';
import type { RuntimeDeps } from './runtime-deps.js';
import { computeToolAvailability } from '../permission/availability.js';
import { isAlwaysOnTool } from '../permission/groups.js';
import { isAborted, abortedResult } from './abort.js';
import { argErrorResult } from './arg-error.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';

/** Зависимости тула из `ToolContext.extra` (упаковка — оркестратор). */
export interface ToolSearchExtra {
  toolRegistry?: ToolRegistry;
  sessionManager?: SessionManager;
  agentRegistry?: AgentRegistry | null;
  sessionId?: string;
  /** Активные MCP-серверы сессии (если заданы — MCP-тулы фильтруются по ним). */
  mcpServers?: string[];
  runtimeDeps?: RuntimeDeps;
  workspaceReady?: boolean;
  sessionMode?: SessionMode;
  planMode?: PlanMode;
  planApproved?: boolean;
  toolsDisabled?: ToolsDisabledConfig;
  /** Потолок загруженных тулов (`tools.maxLoaded`, дефолт 30). */
  toolsMaxLoaded?: number;
  /**
   * ADR-071 §2.3: эффективная политика **встроенных/плагинных** тулов хода
   * (`auto` уже разрешён). `available` — поиск только по доступным
   * (недоступные не возвращаются и не загружаются); `consistency` — по всем,
   * недоступные с пометкой.
   */
  toolsPolicy?: Exclude<ToolsPolicy, 'auto'>;
  /** ADR-071 §2.3: эффективная политика **MCP**-тулов хода (`auto` уже разрешён). */
  mcpPolicy?: Exclude<ToolsPolicy, 'auto'>;
  getSshMode?: () => SshMode;
  terminalService?: { isEnabled?: () => boolean };
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 50;
const DEFAULT_MAX_LOADED = 30;
const MAX_DESCRIPTION_CHARS = 160;

const toolSearchSchema = z.object({
  query: z
    .string()
    .min(1)
    .describe('Keywords to search tools by name and description'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe('Maximum number of matches (default 8)'),
});

/** Первое предложение описания (однострочно, с капом длины). */
export function firstSentence(text: string | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const match = flat.match(/^.*?[.!?](?=\s|$)/);
  const sentence = match ? match[0] : flat;
  return sentence.length > MAX_DESCRIPTION_CHARS
    ? `${sentence.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`
    : sentence;
}

/** Admin-отключение тула (`tools.disabled`); `runtime` неотключаем. */
function isAdminDisabledByConfig(
  tool: { name: string; capabilities: readonly string[] },
  disabled: ToolsDisabledConfig | undefined,
): boolean {
  if (!disabled) return false;
  if (disabled.capabilities.length === 0 && disabled.tools.length === 0) return false;
  if (tool.capabilities.includes(ToolCapability.RUNTIME)) return false;
  if (disabled.tools.includes(tool.name)) return true;
  return tool.capabilities.some((capability) => disabled.capabilities.includes(capability));
}

/** Оценка совпадения запроса с именем/описанием (0 — не совпало). */
function matchScore(tool: ToolDefinition, tokens: readonly string[]): number {
  const name = tool.name.toLowerCase();
  const description = (tool.description ?? '').toLowerCase();
  const haystack = `${name} ${description}`;
  for (const token of tokens) {
    if (!haystack.includes(token)) return 0;
  }
  const query = tokens.join(' ');
  let score = 1;
  if (name === query) score += 100;
  else if (name.startsWith(query)) score += 50;
  else if (name.includes(query)) score += 30;
  if (tokens.every((token) => name.includes(token))) score += 10;
  return score;
}

/** Включённые агенты, у которых есть capability тула (для подсказки `role`). */
function agentsWithCapability(
  agentRegistry: AgentRegistry | null | undefined,
  tool: ToolDefinition,
): string[] {
  if (!agentRegistry) return [];
  return agentRegistry
    .list()
    .filter((agent) => tool.capabilities.some((capability) => agent.capabilities.includes(capability)))
    .map((agent) => agent.id)
    .sort();
}

export const toolSearchTool: ToolDefinition = {
  name: 'tool_search',
  description:
    'Search for tools by name or description and load them into the request. '
    + 'Returns matching tools with a short description and availability; unavailable tools are '
    + 'shown with the reason (mode/role/policy/dependency/workspace/storage/admin_disabled) and, '
    + 'for role restrictions, which agents can use them. Loaded tools become available on the next step.',
  parameters: toolSearchSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as z.infer<typeof toolSearchSchema>;
    const extra = (ctx.extra ?? {}) as ToolSearchExtra;
    const registry = extra.toolRegistry;
    const sessionManager = extra.sessionManager;
    const sessionId = extra.sessionId ?? ctx.sessionId;
    if (!registry || !sessionManager || !sessionId) {
      return {
        content: sm('tool_search.deps_unavailable', { tool: this.name }),
        isError: true,
        metadata: { i18n: i18nMeta('tool_search.deps_unavailable', { tool: this.name }) },
      };
    }

    let session: Session | null;
    try {
      session = await sessionManager.getSessionMeta(sessionId);
    } catch {
      session = null;
    }
    if (!session) {
      return {
        content: sm('tool_search.session_read_error'),
        isError: true,
        metadata: { i18n: i18nMeta('tool_search.session_read_error') },
      };
    }

    const tokens = params.query.toLowerCase().split(/\s+/).filter(Boolean);
    const activeMcp = Array.isArray(extra.mcpServers) ? new Set(extra.mcpServers) : null;
    const agentDef = ctx.agentRole ? extra.agentRegistry?.get(ctx.agentRole) : undefined;
    const availabilityOf = (tool: ToolDefinition) => {
      const adminDisabled = isAdminDisabledByConfig(tool, extra.toolsDisabled);
      return adminDisabled
        ? { available: false, reason: 'admin_disabled' as const }
        : computeToolAvailability(tool.name, tool.capabilities, {
          sessionMode: extra.sessionMode ?? 'act',
          planMode: extra.planMode ?? 'auto',
          planApproved: extra.planApproved ?? false,
          mcpToolSettings: session.settings.mcpToolSettings,
          agentCapabilities: agentDef?.capabilities,
          runtimeDeps: extra.runtimeDeps,
          workspaceReady: extra.workspaceReady,
          getSshMode: extra.getSshMode,
          getTerminalEnabled: () => extra.terminalService?.isEnabled?.() ?? true,
        });
    };
    const candidates = registry.list().filter((tool) => {
      if (isAlwaysOnTool(tool)) return false;
      const layer = tool.source ?? 'builtin';
      if (layer === 'mcp') {
        if (activeMcp && (tool.mcpServer == null || !activeMcp.has(tool.mcpServer))) return false;
      }
      // ADR-071 §2.3: политика слоя `available` — поиск только по доступным
      // (недоступные не возвращаются и не попадают в `deferredToolsLoaded`).
      const policy = layer === 'mcp' ? extra.mcpPolicy : extra.toolsPolicy;
      if (policy === 'available' && !availabilityOf(tool).available) return false;
      return true;
    });

    const scored = candidates
      .map((tool) => ({ tool, score: matchScore(tool, tokens) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
    const limit = Math.min(MAX_LIMIT, Math.max(1, params.limit ?? DEFAULT_LIMIT));
    const matches = scored.slice(0, limit);

    if (matches.length === 0) {
      return {
        content: sm('tool_search.no_matches', { query: params.query }),
        metadata: { i18n: i18nMeta('tool_search.no_matches', { query: params.query }) },
      };
    }

    const lines: string[] = [];
    for (const { tool } of matches) {
      const availability = availabilityOf(tool);
      const status = availability.available
        ? sm('tool_search.available')
        : sm('tool_search.unavailable', { reason: availability.reason ?? 'unknown' });
      let line = sm('tool_search.line', {
        name: tool.name,
        description: firstSentence(tool.description) || '—',
        status,
      });
      if (!availability.available && availability.reason === 'role') {
        const agents = agentsWithCapability(extra.agentRegistry, tool);
        if (agents.length > 0) {
          line += ` (${sm('tool_search.agents_hint', { agents: agents.join(', ') })})`;
        }
      }
      lines.push(line);
    }

    // Побочный эффект: найденные имена — в `deferredToolsLoaded` (новые в конец,
    // потолок `maxLoaded` вытесняет самые старые).
    const matchedNames = matches.map((entry) => entry.tool.name);
    const maxLoaded = Math.max(1, extra.toolsMaxLoaded ?? DEFAULT_MAX_LOADED);
    try {
      await sessionManager.mutateMeta(sessionId, (meta) => {
        const existing = meta.settings.deferredToolsLoaded ?? [];
        const next = [
          ...existing.filter((name) => !matchedNames.includes(name)),
          ...matchedNames,
        ];
        meta.settings.deferredToolsLoaded = next.slice(-maxLoaded);
      }, { touchUpdatedAt: false });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        content: sm('tool_search.save_error', { error }),
        isError: true,
        metadata: { i18n: i18nMeta('tool_search.save_error', { error }) },
      };
    }

    const items = lines.join('\n');
    return {
      content: sm('tool_search.results', {
        count: String(matches.length),
        query: params.query,
        items,
      }),
      metadata: {
        matches: matchedNames,
        i18n: i18nMeta('tool_search.results', {
          count: String(matches.length),
          query: params.query,
          items,
        }),
      },
    };
  },
};
