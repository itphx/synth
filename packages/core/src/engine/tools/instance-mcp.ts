/**
 * Workstream A2: write-инструменты MCP для агента.
 *
 * Агент (ADMIN или автор user-записи) может добавить/обновить/удалить
 * MCP-сервер, включить его на уровне сессии/проекта/инстанса и переподключить
 * после рестарта MCP-сервера — без curl/UI и без рестарта Synth.
 *
 * Правила:
 * - мутации идут **через существующие порты** (`McpRegistryRepository`) и
 *   сервис синхронизации (`syncMcpManagerFromRegistry`) — логика HTTP-роутов
 *   не дублируется;
 * - видимость/права — как у read-тулов: author user-записи или elevated
 *   (ADMIN/LEAD); `origin:'instance'`/`stdio` и instance master flag — только ADMIN;
 * - секреты не возвращаются: URL в ошибках редактируется (`redactUrl`),
 *   `headers`/`env` не попадают в ответ; маска `env` в `synth_mcp_update` —
 *   «оставить как было» (`resolveMcpServerConfigEnvMasks`), в `synth_mcp_add` —
 *   ошибка (за маской нет значения);
 * - мутация реестра видна другим клиентам без перезагрузки страницы: после
 *   успешной записи тул публикует `mcp.updated` в инстансный канал шины
 *   (`events/mcp-events.ts`, ADR-118) — тот же шов, что у HTTP-роутов;
 *   в payload нет конфига (`env`/`headers`/`auth`: там бывают секреты);
 * - `auth.kind:'credential'` пока запрещён (нужна проводка слоя доступов).
 */
import { z } from 'zod';
import {
  nowISO, ToolCapability, projectEventChannel,
  findRedactedMcpEnvKeys,
  mcpSecretAuthorityApprovalRequiredMessage,
  mcpSecretAuthorityDeniedMessage,
  mcpSecretForbiddenMessage,
  mcpSecretNotFoundMessage,
  resolveMcpSecretAuthRef,
  resolveMcpServerConfigEnvMasks,
  canWriteWithProjectRole,
  resolveProjectAccess,
  resolveMcpEnvSecretRefs,
} from '@itphx/synth-shared';
import type {
  McpServerConfig,
  McpServerEffective,
  McpRegistryEntry,
  McpRegistryOrigin,
  Project,
  Session,
  SessionMeta,
  ToolContext,
  ToolDefinition,
} from '@itphx/synth-shared';
import { mcpServerConfigSchema } from '@itphx/synth-shared/config';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { McpManager } from '../mcp/manager.js';
import { syncMcpManagerFromRegistry } from '../mcp/manager-sync.js';
import { McpRegistryValidationError, assertNoMcpSecretHeaders } from '../../storage/mcp-registry-store.js';
import { canUseSecret } from '../../security/can-use-secret.js';
import type { SecretConsumer } from '../../security/can-use-secret.js';
import { collectStoredSecretRefs } from '../mcp/secret-auth.js';
import { evaluateMcpNetworkAccess } from '../mcp/network-policy.js';
import { canEditProject } from './project-access.js';
import { publishMcpUpdated } from '../../events/mcp-events.js';
// ADMIN-гейт инстанс-операций — общий хелпер (роль ADMIN **или** локальный
// владелец standalone: паритет с локальным API-ключом).
import { isInstanceAdmin } from './instance-auth.js';
import { isAborted, abortedResult } from './abort.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import { parentSessionIdOf } from './session-scope.js';
import { resolveViewer } from './project-resolve.js';
import {
  type InstanceToolsExtra,
  accessibleProjectIds,
  effectiveServerNames,
  isMcpEntryVisible,
  redactUrl,
  visibleServerNames,
} from './instance.js';

/** `extra` write-тулов MCP: read-зависимости + события/реестр тулов. */
export type InstanceMcpExtra = InstanceToolsExtra;

const MAX_TOOL_NAMES = 50;

const mcpConfigSchema = mcpServerConfigSchema;

function getExtra(ctx: ToolContext): InstanceMcpExtra {
  return (ctx.extra ?? {}) as InstanceMcpExtra;
}

function fail(key: Parameters<typeof sm>[0], params?: Record<string, string>) {
  return {
    content: sm(key, params),
    isError: true as const,
    metadata: { i18n: i18nMeta(key, params) },
  };
}

function depsError(toolName: string) {
  return fail('instance.deps_unavailable', { tool: toolName });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface MutationDeps {
  manager: McpManager;
  registry: McpRegistryRepository;
}

function mutationDeps(extra: InstanceMcpExtra, toolName: string): MutationDeps | ReturnType<typeof depsError> {
  if (!extra.mcpManager || !extra.mcpRegistry) return depsError(toolName);
  return { manager: extra.mcpManager, registry: extra.mcpRegistry };
}

function isDepsError(value: unknown): value is ReturnType<typeof depsError> {
  return typeof value === 'object' && value !== null && (value as { isError?: boolean }).isError === true;
}

/** Проверка config: credential-auth и plaintext-секретные заголовки. */
function validateConfig(config: McpServerConfig): ReturnType<typeof fail> | null {
  if (config.auth?.kind === 'credential') {
    return fail('instance.mcp.credential_unsupported');
  }
  try {
    assertNoMcpSecretHeaders(config);
  } catch (err) {
    if (err instanceof McpRegistryValidationError) {
      return fail('instance.mcp.secret_header', { error: err.message });
    }
    return fail('instance.mcp.invalid_config', { error: errorText(err) });
  }
  return null;
}

/**
 * PROP-145 (шаг 2a): право вызывающего использовать секрет vault, на который
 * ссылается конфиг записи. Правило — тот же шов `canUseSecret`, что у
 * HTTP-границы (`server/mcp-secret-guard.ts`): своя копия правила здесь
 * разошлась бы с роутом. Возвращает текст причины отказа либо `null`.
 *
 * Секрет проверяется по метаданным — значение не читается (в тексте только
 * id записи и причина).
 */
async function checkSecretAccess(
  ctx: ToolContext,
  extra: InstanceMcpExtra,
  viewer: { userId: string; groups?: readonly string[] },
  config: McpServerConfig,
  consumer: SecretConsumer,
  previous?: { authSecretId?: string; envSecretIds?: readonly string[] },
): Promise<string | null> {
  // 1. `auth.kind='secret'` — коннектор авторизуется секретом.
  if (config.auth?.kind === 'secret') {
    const ref = resolveMcpSecretAuthRef(config.auth);
    if (ref && ref.secretId !== previous?.authSecretId) {
      const denial = await checkRefAccess(ctx, extra, viewer, ref, consumer);
      if (denial) return denial;
    }
  }

  // 2. `config.envSecrets` (шаг 3a): переменные окружения stdio-сервера из vault —
  // у каждой ссылки то же право, потребитель — скоуп записи.
  const previousEnv = new Set(previous?.envSecretIds ?? []);
  for (const { ref } of resolveMcpEnvSecretRefs(config.envSecrets)) {
    if (previousEnv.has(ref.secretId)) continue;
    const denial = await checkRefAccess(ctx, extra, viewer, ref, consumer);
    if (denial) return denial;
  }
  return null;
}

/**
 * Право на **одну** ссылку (общая для `auth` и `envSecrets`): решение принимает
 * шов `canUseSecret`, здесь — только чтение метаданных и текст причины.
 */
async function checkRefAccess(
  ctx: ToolContext,
  extra: InstanceMcpExtra,
  viewer: { userId: string; groups?: readonly string[] },
  ref: { secretId: string; scope: 'instance' | 'project'; projectId: string | null },
  consumer: SecretConsumer,
): Promise<string | null> {
  const secrets = extra.vaultSecrets;
  // Порт не подключён — право проверить нечем (fail-closed).
  if (!secrets) return mcpSecretForbiddenMessage('no_grant');
  const meta = await secrets.get({ scope: ref.scope, projectId: ref.projectId ?? '' }, ref.secretId);
  if (!meta) return mcpSecretNotFoundMessage(ref.secretId);

  // Роли принципала; в standalone владелец инстанса — ADMIN (инвариант 19,
  // паритет с `isInstanceAdmin`).
  const principalRoles = [...(extra.principal?.roles ?? [])];
  if (canManageMcpAsAdmin(ctx) && !principalRoles.some((r) => r.toUpperCase() === 'ADMIN')) {
    principalRoles.push('ADMIN');
  }
  const decision = await canUseSecret(
    {
      principal: { userId: viewer.userId, roles: principalRoles },
      consumer,
      secret: meta,
      purpose: 'mcp',
    },
    {
      canEditProject: async (projectId: string) =>
        canEditEntryProject(extra, viewer, projectId),
      // PROP-145 (фаза 5d): сужающий слой Authority (если включён).
      ...(extra.secretAuthority ? { authority: extra.secretAuthority } : {}),
    },
  );
  if (decision.allowed) return null;
  // PROP-145 (фаза 5d): решения Authority-слоя несут свои коды и тексты
  // (база разрешила, сужение — нет).
  if (decision.code === 'authority_denied') return mcpSecretAuthorityDeniedMessage();
  if (decision.code === 'authority_approval_required') {
    return mcpSecretAuthorityApprovalRequiredMessage();
  }
  return mcpSecretForbiddenMessage(decision.code ?? 'no_grant');
}

/**
 * Сетевая политика — только для пользовательских HTTP/SSE серверов (как у
 * HTTP-роута). Ошибка проверки — fail-closed.
 */
async function validateNetwork(
  extra: InstanceMcpExtra,
  config: McpServerConfig,
  origin: McpRegistryOrigin | 'user',
): Promise<ReturnType<typeof fail> | null> {
  // PROP-146: проверяются записи, заведённые пользователем (legacy `user`,
  // дальше — проектные); instance-записи доверенные.
  if (origin === 'instance') return null;
  if (config.type !== 'http' && config.type !== 'sse') return null;
  if (!config.url) return fail('instance.mcp.invalid_config', { error: 'url is required for http/sse' });
  const rawUrl = config.url;
  const safeUrl = redactUrl(rawUrl);
  const mask = (text: string): string => text.split(rawUrl).join(safeUrl);
  try {
    const policy = await extra.getMcpNetworkPolicy?.();
    const result = await evaluateMcpNetworkAccess(rawUrl, policy);
    if (result.allowed) return null;
    const reason = [result.reason, result.matchedRule ? `(${result.matchedRule})` : '']
      .filter(Boolean)
      .join(' ');
    return fail('instance.mcp.network_denied', {
      url: safeUrl,
      reason: mask(reason || 'denied'),
    });
  } catch (err) {
    return fail('instance.mcp.network_denied', {
      url: safeUrl,
      reason: mask(errorText(err)),
    });
  }
}

async function loadEntry(
  registry: McpRegistryRepository,
  name: string,
): Promise<McpRegistryEntry | null> {
  try {
    return await registry.getByName(name);
  } catch {
    return null;
  }
}

async function notFound(
  ctx: ToolContext,
  extra: InstanceMcpExtra,
  name: string,
  viewer?: { userId: string; elevated: boolean },
) {
  let available = '';
  if (extra.mcpRegistry) {
    try {
      const entries = await extra.mcpRegistry.list();
      const { names } = await effectiveServerNames(extra);
      const principle = viewer ?? { userId: 'local', elevated: false };
      available = visibleServerNames(
        entries,
        principle,
        names,
        await accessibleProjectIds(ctx, extra, principle),
      );
    } catch {
      available = '';
    }
  }
  return fail('instance.mcp_not_found', { name, available: available || '—' });
}

/**
 * Проект сессии разговора (у саб-агента — родительской) или `null`.
 *
 * PROP-146: проектного контекста у реестра нет, но у хода он есть — это
 * дефолт для `synth_mcp_add` (без `projectId` запись уходит в проект сессии).
 */
async function sessionProjectId(ctx: ToolContext, extra: InstanceMcpExtra): Promise<string | null> {
  const sessionId = parentSessionIdOf(ctx);
  const sessionManager = extra.sessionManager;
  if (!sessionId || !sessionManager) return null;
  try {
    // ADR-148: нужны только `projectId` — метаданные без истории.
    const session = await sessionManager.getSessionMeta(sessionId);
    return session?.projectId ?? null;
  } catch {
    return null;
  }
}

/**
 * Право вызывающего менять проект (PROP-146): прямой резолвер доступа —
 * владелец/участник с ролью `owner`/`editor`, грант по группе, «всем
 * пользователям» с `editor`.
 */
async function canEditEntryProject(
  extra: InstanceMcpExtra,
  viewer: { userId: string; groups?: readonly string[] },
  projectId: string,
): Promise<boolean> {
  if (!extra.projectStore) return false;
  let project: Project | null = null;
  try {
    project = await extra.projectStore.load(projectId);
  } catch {
    project = null;
  }
  if (!project) return false;
  const role = resolveProjectAccess(project, {
    userId: viewer.userId,
    ...(viewer.groups && viewer.groups.length > 0 ? { groups: viewer.groups } : {}),
  }).role;
  return canWriteWithProjectRole(role);
}

/**
 * Причина отказа в праве менять/удалять запись (PROP-146) либо `null`.
 *
 * - `instance_forbidden` — instance-запись без ADMIN (включая installer-ключ — он
 *   проходит по scope и сюда не попадает); авторство прав **не** даёт;
 * - `forbidden` — проектная запись без права редактирования проекта.
 */
async function manageDenial(
  ctx: ToolContext,
  extra: InstanceMcpExtra,
  entry: McpRegistryEntry,
  viewer: { userId: string; elevated: boolean; groups?: readonly string[] },
): Promise<'instance_forbidden' | 'forbidden' | null> {
  if (entry.origin !== 'project') return canManageMcpAsAdmin(ctx) ? null : 'instance_forbidden';
  if (viewer.elevated) return null;
  if (!entry.scopeId) return 'forbidden';
  return (await canEditEntryProject(extra, viewer, entry.scopeId)) ? null : 'forbidden';
}

/** Ответ тула на запрет прав (ключи i18n сохраняют прежние коды). */
function denied(denial: 'instance_forbidden' | 'forbidden') {
  return denial === 'instance_forbidden'
    ? fail('instance.mcp.instance_forbidden')
    : fail('instance.mcp.forbidden');
}

/**
 * ADR-071: полномочия **ADMIN** (не LEAD) нужны для instance-записей, stdio и
 * instance master flag. `LEAD` остаётся elevated для видимости/проектов, но не
 * получает ADMIN-права над MCP. Нет принципала — fail-closed.
 *
 * Проверка — общий хелпер `isInstanceAdmin` (`instance-auth.ts`): роль `ADMIN`
 * **или** локальный владелец standalone-инстанса (паритет с локальным
 * API-ключом, который в standalone даёт ADMIN). Без этого единственный админ
 * standalone не мог добавить доверенный локальный сервер из чата.
 */
function canManageMcpAsAdmin(ctx: ToolContext): boolean {
  return isInstanceAdmin(ctx);
}

/**
 * Снимок метаданных (`mutateMeta`) → объект `Session` для резолверов, которым
 * нужны только атрибуты сессии (`settings`/`projectId`/…): child-наборы пусты,
 * история не читается (точечная запись её не трогала).
 */
function sessionFromMeta(meta: SessionMeta): Session {
  return {
    ...meta,
    messages: [],
    pendingMessages: [],
    checkpoints: [],
    references: [],
    stickyNotes: [],
  };
}

async function effectiveFor(
  extra: InstanceMcpExtra,
  session?: Session,
): Promise<McpServerEffective[]> {
  try {
    if (session && extra.resolveMcpServersFor) return await extra.resolveMcpServersFor(session);
    if (extra.resolveMcpServers) return await extra.resolveMcpServers();
  } catch {
    return [];
  }
  return [];
}

function effectivePayload(effective: McpServerEffective | undefined) {
  if (!effective) return null;
  return {
    enabled: effective.enabled,
    level: effective.level,
    ...(effective.reason ? { reason: effective.reason } : {}),
  };
}

const addSchema = z.object({
  name: z.string().min(1).describe('Unique MCP server name'),
  config: mcpConfigSchema.describe('MCP server config (stdio/http/sse; no plaintext secret headers)'),
  origin: z
    .enum(['instance', 'project'])
    .optional()
    .describe('Registry scope (default: project of the current session; instance requires ADMIN)'),
  projectId: z
    .string()
    .min(1)
    .optional()
    .describe('Project of a project-scoped server (default: project of the current session)'),
  enabled: z.boolean().optional().describe('Instance master flag (default true)'),
  enabledByDefault: z.boolean().optional().describe('Enable by default for new projects'),
});

export const synthMcpAddTool: ToolDefinition = {
  name: 'synth_mcp_add',
  description:
    'Add an MCP server to the registry (write). A server created by a user belongs to a project '
    + '(project edit rights required; pass projectId or rely on the project of the current session): '
    + 'stdio is always forbidden in a project. Instance records and stdio servers require ADMIN '
    + '(LEAD is not enough). Project HTTP/SSE servers are checked against the MCP network policy; '
    + 'plaintext secret headers and credential-backed auth are rejected. The server is added '
    + 'disabled for the session — call synth_mcp_enable (level session/project/instance) to use it. '
    + 'Secrets in config (env/headers) are never returned.',
  parameters: addSchema,
  capabilities: [ToolCapability.INSTANCE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      name: string;
      config: McpServerConfig;
      origin?: 'instance' | 'project';
      projectId?: string;
      enabled?: boolean;
      enabledByDefault?: boolean;
    };

    const extra = getExtra(ctx);
    const deps = mutationDeps(extra, this.name);
    if (isDepsError(deps)) return deps;

    const viewer = await resolveViewer(ctx, extra);
    const admin = canManageMcpAsAdmin(ctx);

    // PROP-146: `stdio` — запуск процесса (произвольный код на инстансе):
    // только instance-запись и только ADMIN.
    if (params.config.type === 'stdio' && !admin) return fail('instance.mcp.instance_forbidden');
    if (params.origin === 'instance' && !admin) return fail('instance.mcp.instance_forbidden');

    // PROP-146: проектный контекст — явный `projectId` или проект сессии разговора.
    const requestedProjectId = params.projectId ?? (await sessionProjectId(ctx, extra));
    let entryOrigin: McpRegistryOrigin;
    let scopeId: string | null = null;
    if (params.origin === 'instance' || params.config.type === 'stdio') {
      entryOrigin = 'instance';
    } else if (requestedProjectId) {
      scopeId = requestedProjectId;
      if (!(await canEditEntryProject(extra, viewer, scopeId))) {
        return fail('instance.mcp.project_forbidden');
      }
      entryOrigin = 'project';
    } else if (admin) {
      // Проектного контекста нет — ADMIN получает instance-запись (угадывать
      // проект нельзя, паритет с HTTP-роутом реестра).
      entryOrigin = 'instance';
    } else {
      // Не-админу без проектного контекста создавать нечего (PROP-146).
      return fail('instance.mcp_enable.no_project');
    }

    const invalid = validateConfig(params.config) ?? await validateNetwork(extra, params.config, entryOrigin);
    if (invalid) return invalid;

    // PROP-145: право использовать секрет vault, на который ссылается запись
    // (потребитель — её скоуп: instance-запись проектный секрет не получает).
    const secretDenial = await checkSecretAccess(ctx, extra, viewer, params.config, {
      scope: entryOrigin,
      projectId: scopeId,
    });
    if (secretDenial) return fail('instance.mcp.secret_denied', { reason: secretDenial });

    // Маска в `config.env` — не секрет (значение вернулось из выдачи API):
    // создать сервер с маской нельзя — реального значения за ней нет.
    const maskedEnvKeys = findRedactedMcpEnvKeys(params.config);
    if (maskedEnvKeys.length > 0) {
      return fail('instance.mcp.invalid_config', {
        error: `env: маска выдачи для ключей ${maskedEnvKeys.join(', ')} — укажите реальное значение`,
      });
    }

    const existing = await loadEntry(deps.registry, params.name);
    if (existing) return fail('instance.mcp.exists', { name: params.name });

    let entry: McpRegistryEntry;
    try {
      entry = await deps.registry.add({
        name: params.name,
        config: params.config,
        origin: entryOrigin,
        // PROP-146: скоуп записи — проект проектной записи, `null` у instance.
        scopeId,
        author: { userId: viewer.userId, username: viewer.userId },
        trust: entryOrigin === 'instance' ? 'builtin' : 'community',
        enabled: params.enabled ?? true,
        enabledByDefault: params.enabledByDefault ?? false,
      });
    } catch (err) {
      if (err instanceof McpRegistryValidationError) {
        return fail('instance.mcp.secret_header', { error: err.message });
      }
      return fail('instance.mcp.invalid_config', { error: errorText(err) });
    }

    await syncMcpManagerFromRegistry(deps.manager, deps.registry);
    // Реестр изменился — событие для UI (`mcp.updated`, инстансный канал).
    // Конфиг в payload не идёт: в `env`/`headers` бывают секреты.
    // PROP-146: `scopeId` — скоуп созданной записи (`null` — instance, проект — проектная).
    publishMcpUpdated(extra.eventBus, { name: entry.name, action: 'add', scopeId: entry.scopeId });

    const payload = {
      name: entry.name,
      origin: entry.origin,
      enabled: entry.enabled,
      enabled_by_default: entry.enabledByDefault,
      enabled_for_session: false,
    };
    return {
      content: sm('instance.mcp_add.added', { name: entry.name, origin: entry.origin }),
      metadata: {
        ...payload,
        i18n: i18nMeta('instance.mcp_add.added', { name: entry.name, origin: entry.origin }),
      },
    };
  },
};

const updateSchema = z.object({
  name: z.string().min(1).describe('MCP server name'),
  config: mcpConfigSchema.optional().describe('New config (validated like synth_mcp_add)'),
  enabled: z.boolean().optional().describe('Instance master flag'),
  enabledByDefault: z.boolean().optional().describe('Enable by default for new projects'),
});

export const synthMcpUpdateTool: ToolDefinition = {
  name: 'synth_mcp_update',
  description:
    'Update an MCP server in the registry (write). Allowed for the record author; instance records require ADMIN. '
    + 'The name cannot be changed. Config changes are validated like synth_mcp_add (secret headers, '
    + 'credential auth, network policy for user HTTP/SSE). Secrets are never returned.',
  parameters: updateSchema,
  capabilities: [ToolCapability.INSTANCE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      name: string;
      config?: McpServerConfig;
      enabled?: boolean;
      enabledByDefault?: boolean;
    };

    const extra = getExtra(ctx);
    const deps = mutationDeps(extra, this.name);
    if (isDepsError(deps)) return deps;

    const viewer = await resolveViewer(ctx, extra);
    const entry = await loadEntry(deps.registry, params.name);
    if (!entry) return notFound(ctx, extra, params.name, viewer);
    const denial = await manageDenial(ctx, extra, entry, viewer);
    if (denial) return denied(denial);

    // Non-elevated не может создать/обновить stdio-конфиг (RCE): смена
    // `config.type` на stdio — тот же риск, что и add. stdio/instance — только ADMIN
    // (ADR-071), LEAD недостаточно; PROP-146: у проектной записи stdio запрещён
    // всегда — машинный код `MCP_PROJECT_STDIO_FORBIDDEN`.
    if (params.config?.type === 'stdio' && (entry.origin === 'project' || !canManageMcpAsAdmin(ctx))) {
      return fail('instance.mcp.instance_forbidden');
    }

    // Маска в `config.env` = «оставить как было» (значения из выдачи API):
    // ключ, которого нет в записи, — ошибка (реального значения нет).
    let nextConfig = params.config;
    if (nextConfig) {
      const masked = resolveMcpServerConfigEnvMasks(nextConfig, entry.config);
      if (masked.unknownKeys.length > 0) {
        return fail('instance.mcp.invalid_config', {
          error: `env: маска выдачи для отсутствующих ключей ${masked.unknownKeys.join(', ')}`,
        });
      }
      nextConfig = masked.config;
    }

    if (nextConfig) {
      const invalid = validateConfig(nextConfig)
        ?? await validateNetwork(extra, nextConfig, entry.origin);
      if (invalid) return invalid;

      // PROP-145: право использовать секрет vault — потребитель — скоуп самой
      // записи (instance-запись не может сослаться на проектный секрет).
      // Ссылки, уже лежащие в записи, повторно не проверяются (PROP-145 шаг 3a).
      const secretDenial = await checkSecretAccess(ctx, extra, viewer, nextConfig, {
        scope: entry.origin === 'project' ? 'project' : 'instance',
        projectId: entry.origin === 'project' ? entry.scopeId : null,
      }, collectStoredSecretRefs(entry.config));
      if (secretDenial) return fail('instance.mcp.secret_denied', { reason: secretDenial });
    }

    let updated: McpRegistryEntry | null;
    try {
      updated = await deps.registry.update(entry.id, {
        ...(nextConfig ? { config: nextConfig } : {}),
        ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
        ...(params.enabledByDefault !== undefined ? { enabledByDefault: params.enabledByDefault } : {}),
      });
    } catch (err) {
      if (err instanceof McpRegistryValidationError) {
        return fail('instance.mcp.secret_header', { error: err.message });
      }
      return fail('instance.mcp.invalid_config', { error: errorText(err) });
    }
    if (!updated) return notFound(ctx, extra, params.name);

    await syncMcpManagerFromRegistry(deps.manager, deps.registry);
    // PROP-146: `scopeId` записи — клиент отличает проектную от instance.
    publishMcpUpdated(extra.eventBus, { name: updated.name, action: 'update', scopeId: updated.scopeId });

    return {
      content: sm('instance.mcp_update.updated', { name: updated.name }),
      metadata: {
        name: updated.name,
        origin: updated.origin,
        enabled: updated.enabled,
        enabled_by_default: updated.enabledByDefault,
        i18n: i18nMeta('instance.mcp_update.updated', { name: updated.name }),
      },
    };
  },
};

const removeSchema = z.object({
  name: z.string().min(1).describe('MCP server name'),
});

export const synthMcpRemoveTool: ToolDefinition = {
  name: 'synth_mcp_remove',
  description:
    'Remove an MCP server from the registry (write). Allowed for the record author; instance records require ADMIN. '
    + 'Disconnects the server first, then removes the registry record and syncs the manager.',
  parameters: removeSchema,
  capabilities: [ToolCapability.INSTANCE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { name: string };

    const extra = getExtra(ctx);
    const deps = mutationDeps(extra, this.name);
    if (isDepsError(deps)) return deps;

    const viewer = await resolveViewer(ctx, extra);
    const entry = await loadEntry(deps.registry, params.name);
    if (!entry) return notFound(ctx, extra, params.name, viewer);
    const denial = await manageDenial(ctx, extra, entry, viewer);
    if (denial) return denied(denial);

    try {
      await deps.manager.disconnectServer(entry.name);
    } catch {
      // Отключение — best-effort: запись всё равно должна быть удалена.
    }
    const removed = await deps.registry.remove(entry.id);
    if (!removed) return notFound(ctx, extra, params.name);
    await syncMcpManagerFromRegistry(deps.manager, deps.registry);
    // PROP-146: `scopeId` удалённой записи (снимок до удаления).
    publishMcpUpdated(extra.eventBus, { name: entry.name, action: 'remove', scopeId: entry.scopeId });

    return {
      content: sm('instance.mcp_remove.removed', { name: entry.name }),
      metadata: {
        removed: true,
        name: entry.name,
        i18n: i18nMeta('instance.mcp_remove.removed', { name: entry.name }),
      },
    };
  },
};

const enableSchema = z.object({
  name: z.string().min(1).describe('MCP server name'),
  enabled: z.boolean().describe('Enable or disable'),
  level: z.enum(['session', 'project', 'instance']).describe('Scope to change'),
});

export const synthMcpEnableTool: ToolDefinition = {
  name: 'synth_mcp_enable',
  description:
    'Enable/disable an MCP server at session, project or instance level (write). Session level '
    + 'updates the current session settings and publishes session.updated; project level requires '
    + 'project edit rights and publishes project.updated; instance level requires ADMIN. '
    + 'Returns the effective scope for this session.',
  parameters: enableSchema,
  capabilities: [ToolCapability.INSTANCE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { name: string; enabled: boolean; level: 'session' | 'project' | 'instance' };

    const extra = getExtra(ctx);
    if (!extra.mcpRegistry) return depsError(this.name);
    if (params.level === 'instance' && !extra.mcpManager) return depsError(this.name);

    const viewer = await resolveViewer(ctx, extra);
    const entry = await extra.mcpRegistry.getByName(params.name);
    const { names: effectiveNames } = await effectiveServerNames(extra);
    // PROP-146: видимость проектных записей — по доступным проектам (чужой
    // проектный сервер не раскрывается и не включается).
    const accessible = await accessibleProjectIds(ctx, extra, viewer);
    if (!entry || !isMcpEntryVisible(entry, viewer, effectiveNames, accessible)) {
      return notFound(ctx, extra, params.name, viewer);
    }

    if (params.level === 'session') {
      const sessionManager = extra.sessionManager;
      // Уровень `session` — сессия разговора (у саб-агента родительская):
      // включать MCP внутренней дочерней сессии смысла нет.
      const sessionId = parentSessionIdOf(ctx);
      if (!sessionManager || !sessionId) return fail('instance.mcp_enable.no_session');

      let updatedSession: SessionMeta | null = null;
      let forbidden = false;
      try {
        // Точечная правка `settings` — полная запись снимка затирала
        // параллельные точечные записи истории. Права и новое содержимое
        // решаются **внутри** мутатора по свежему документу (мутатор
        // синхронный, валидация реестра выполнена выше). `updatedAt`
        // двигается — паритет с прежним кодом (явный `nowISO()` перед
        // `saveSession`).
        const switched = await sessionManager.mutateMeta(sessionId, (meta) => {
          // Уровень сессии меняет только владелец сессии (паритет с HTTP
          // `sessionOwnerGuard`: owner/ADMIN) — иначе участник проекта мог бы
          // переключать MCP у чужой сессии.
          if (
            !viewer.elevated
            && meta.ownerId !== viewer.userId
            && meta.userId !== viewer.userId
          ) {
            return false;
          }
          const servers = new Set(meta.settings.mcpServers ?? []);
          const disabled = new Set(meta.settings.mcpDisabledServers ?? []);
          if (params.enabled) {
            servers.add(entry.name);
            disabled.delete(entry.name);
          } else {
            servers.delete(entry.name);
            disabled.add(entry.name);
          }
          meta.settings = {
            ...meta.settings,
            mcpServers: [...servers],
            mcpDisabledServers: [...disabled],
          };
          return true;
        }, { shouldWrite: (changed) => changed });
        if (!switched.found) return fail('instance.mcp_enable.no_session');
        if (!switched.value) forbidden = true;
        else updatedSession = switched.session;
      } catch {
        return fail('instance.mcp_enable.no_session');
      }
      if (forbidden) return fail('instance.mcp_enable.session_forbidden');
      const session = updatedSession;
      if (session) {
        extra.eventBus?.publish(session.id, 'session.updated', {
          session_id: session.id,
          settings: session.settings,
          updated_at: session.updatedAt,
        });
      }
      const effective = (await effectiveFor(extra, session ? sessionFromMeta(session) : undefined))
        .find((item) => item.name === entry.name);
      return {
        content: sm('instance.mcp_enable.session_ok', {
          name: entry.name,
          enabled: String(params.enabled),
        }),
        metadata: {
          name: entry.name,
          level: params.level,
          enabled: params.enabled,
          effective: effectivePayload(effective),
          i18n: i18nMeta('instance.mcp_enable.session_ok', {
            name: entry.name,
            enabled: String(params.enabled),
          }),
        },
      };
    }

    if (params.level === 'project') {
      const sessionManager = extra.sessionManager;
      const projectStore = extra.projectStore;
      // Проект — проекта сессии разговора (у саб-агента родительской).
      const sessionId = parentSessionIdOf(ctx);
      if (!sessionManager || !projectStore || !sessionId) return fail('instance.mcp_enable.no_project');

      let session: Session | null;
      try {
        // ADR-148: нужны только `projectId`/`id`/`ownerId` — метаданные без истории.
        session = await sessionManager.getSessionMeta(sessionId);
      } catch {
        session = null;
      }
      if (!session?.projectId) return fail('instance.mcp_enable.no_project');
      let project: Project | null = null;
      try {
        project = await projectStore.load(session.projectId);
      } catch {
        project = null;
      }
      if (!project) return fail('instance.mcp_enable.no_project');
      if (!canEditProject(session, project, extra.principal?.groups)) return fail('instance.mcp.project_forbidden');

      await projectStore.mutate(project.id, (target) => {
        const current = target.mcp ?? { enabled: [], defaultOn: [] };
        const enabled = new Set(current.enabled ?? []);
        const defaultOn = new Set(current.defaultOn ?? []);
        if (params.enabled) {
          enabled.add(entry.name);
          defaultOn.add(entry.name);
        } else {
          enabled.delete(entry.name);
          defaultOn.delete(entry.name);
        }
        target.mcp = { ...current, enabled: [...enabled], defaultOn: [...defaultOn] };
        target.updatedAt = nowISO();
      });

      extra.eventBus?.publish(projectEventChannel(project.id), 'project.updated', { project_id: project.id });
      const effective = (await effectiveFor(extra)).find((item) => item.name === entry.name);
      return {
        content: sm('instance.mcp_enable.project_ok', {
          name: entry.name,
          enabled: String(params.enabled),
        }),
        metadata: {
          name: entry.name,
          level: params.level,
          enabled: params.enabled,
          effective: effectivePayload(effective),
          i18n: i18nMeta('instance.mcp_enable.project_ok', {
            name: entry.name,
            enabled: String(params.enabled),
          }),
        },
      };
    }

    // instance
    const manager = extra.mcpManager;
    const registry = extra.mcpRegistry;
    if (!manager || !registry) return depsError(this.name);
    if (!canManageMcpAsAdmin(ctx)) return fail('instance.mcp.instance_forbidden');

    await registry.update(entry.id, { enabled: params.enabled });
    await syncMcpManagerFromRegistry(manager, registry);
    // Уровень инстанса — мутация реестра: событие для UI (инстансный канал).
    // Уровни session/project выше публикуют `session.updated`/`project.updated`.
    publishMcpUpdated(extra.eventBus, { name: entry.name, action: 'enable', scope: 'instance' });
    const effective = (await effectiveFor(extra)).find((item) => item.name === entry.name);
    return {
      content: sm('instance.mcp_enable.instance_ok', {
        name: entry.name,
        enabled: String(params.enabled),
      }),
      metadata: {
        name: entry.name,
        level: params.level,
        enabled: params.enabled,
        effective: effectivePayload(effective),
        i18n: i18nMeta('instance.mcp_enable.instance_ok', {
          name: entry.name,
          enabled: String(params.enabled),
        }),
      },
    };
  },
};

const reconnectSchema = z.object({
  name: z.string().min(1).describe('MCP server name'),
});

export const synthMcpReconnectTool: ToolDefinition = {
  name: 'synth_mcp_reconnect',
  description:
    'Reconnect an MCP server (deregister tools → disconnect → connect → register) without restarting '
    + 'Synth. Use it when the MCP server was restarted and tool calls fail (e.g. "Session not found"). '
    + 'Returns status and tool names; on failure the reason is returned as text.',
  parameters: reconnectSchema,
  capabilities: [ToolCapability.INSTANCE],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { name: string };

    const extra = getExtra(ctx);
    const manager = extra.mcpManager;
    if (!manager) return depsError(this.name);

    const viewer = await resolveViewer(ctx, extra);
    const { names: effectiveNames } = await effectiveServerNames(extra);
    const accessible = await accessibleProjectIds(ctx, extra, viewer);

    // Если запись есть в реестре, она должна быть видима; невидимая чужая
    // проектная запись выглядит как отсутствующая (не подключаем и не раскрываем).
    let registryAvailable = '';
    if (extra.mcpRegistry) {
      try {
        const entries = await extra.mcpRegistry.list();
        const entry = entries.find((item) => item.name === params.name);
        registryAvailable = visibleServerNames(entries, viewer, effectiveNames, accessible);
        if (entry && !isMcpEntryVisible(entry, viewer, effectiveNames, accessible)) {
          return notFound(ctx, extra, params.name, viewer);
        }
      } catch {
        // Реестр недоступен — прежний путь менеджера.
      }
    }

    if (!manager.getServerConfig(params.name)) {
      return fail('instance.mcp_not_found', {
        name: params.name,
        available: registryAvailable || '—',
      });
    }

    try {
      if (extra.toolRegistry) {
        await manager.refreshServer(params.name, extra.toolRegistry);
      } else {
        await manager.disconnectServer(params.name);
        await manager.connectServer(params.name);
      }
    } catch (err) {
      return fail('instance.mcp_reconnect.failed', { name: params.name, error: errorText(err) });
    }

    const status = manager.getServerStatus(params.name);
    const connected = status === 'connected';
    const rawTools = manager.getServerTools(params.name) ?? [];
    const names = rawTools.slice(0, MAX_TOOL_NAMES).map((tool) => tool.name);
    const tools = {
      count: rawTools.length,
      ...(names.length > 0 ? { names } : {}),
    };
    const payload = { name: params.name, status, connected, tools };

    if (!connected) {
      const error = manager.getServerError(params.name) ?? status;
      return {
        content: sm('instance.mcp_reconnect.failed', { name: params.name, error }),
        isError: true,
        metadata: {
          ...payload,
          error,
          i18n: i18nMeta('instance.mcp_reconnect.failed', { name: params.name, error }),
        },
      };
    }

    return {
      content: sm('instance.mcp_reconnect.ok', { name: params.name, count: String(tools.count) }),
      metadata: {
        ...payload,
        i18n: i18nMeta('instance.mcp_reconnect.ok', { name: params.name, count: String(tools.count) }),
      },
    };
  },
};
