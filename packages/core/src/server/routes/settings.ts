import { Hono } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { AuthKit } from '../../auth/local.js';
import type { LlmGatewayRuntimeSettings, SecurityRuntimeSettings, EventsRuntimeSettings, DecisionRuntimeSettings, DefaultModelPair } from '../../storage/runtime-settings.js';
import type { SettingsRepository } from '../../storage/ports/settings-repository.js';
import type { ProtectedPathsRepository } from '../../storage/ports/protected-paths-repository.js';
import type { ProtectedPathsPolicy, ProtectedPathsOverride } from '../../engine/security/protected-paths.js';
import type { McpServerToolSettings, McpToolAvailability, ToolsPolicy, ToolsMode, McpNetworkPolicy, ToolsDisabledConfig, WorkspaceOutsideRootPolicy, DecisionConfig, EgressPolicy, EgressPolicyScope, WebhooksEgressPolicy, EgressProxyStatus, ProxyCheckResult, ProxyConfig, ProxyPasswordStatus, ProxyStatusProfile, ResolvedProxyConfig, ResolvedProxyProfile, ResolvedProxyRoute, SecurityTlsConfig, ExecutionRuntimeSettings, ResolvedExecutionConfig } from '@itphx/synth-shared';
import { TOOLS_POLICIES, TOOLS_MODES, DEFAULT_MCP_NETWORK_POLICY, DEFAULT_EGRESS_TOOLS_POLICY, DEFAULT_EGRESS_WEBHOOKS_POLICY, DEFAULT_LLM_GATEWAY_RATE_LIMIT, toolsDisabledSchema, workspacePolicySchema, ToolCapability, defaultConfig, generateId, nowISO, PROXY_PASSWORD_ENV, PROXY_PROFILE_NAME_RE, ProxyConfigError, mergeProxyConfig, proxyProfilePasswordEnv, proxyStatus, readTlsRuntimeSettings, redactProxyUrl, resolveProxyConfig, resolveProxyRoute, validateCaPem, validateClientPem, validateProxyConfig, executionRuntimeSettingsSchema } from '@itphx/synth-shared';
import { applyExecutionRuntimeSettings, effectiveExecutionCatalog, effectiveProfileClass, executionRuntimeFingerprint, executionRuntimeSettingsFromResolved, parseExecutionRuntimeSettings, resolvePromptInjection, PROMPT_INJECTION_MODES, PROMPT_INJECTION_FIELDS } from '@itphx/synth-shared/config';
import type { PromptInjectionConfig, PromptInjectionField, PromptInjectionRuntimePatch, PromptInjectionSource } from '@itphx/synth-shared/config';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { validateEgressPolicy } from '../../engine/net/egress-policy.js';
import { checkEgressUrl } from '../../engine/net/egress-guard.js';
import { evaluateWebhookTarget } from '../../engine/webhooks/network.js';
import { evaluateMcpNetworkAccess } from '../../engine/mcp/network-policy.js';
import type { HostResolver } from '../../engine/mcp/network-policy.js';
import { DEFAULT_ASK_TIMEOUT_MS } from '../../engine/permission/derive.js';
import { DEFAULT_AGENT_ID } from '../../engine/agents/index.js';
import { decisionMetrics } from '../../engine/router/decision-metrics.js';
import { getEgressProxyConfig, proxyConfigFingerprint, shouldProxyUrl } from '../../security/proxy-state.js';
import { checkProxyConnectivity, checkProxyTarget, type ProxyTargetRouteInfo } from '../../security/proxy-check.js';
import { buildTlsTrustProfiles } from '../../security/tls.js';
import {
  getProxyPasswordStatus,
  getProxyProfilePasswordStatus,
  removeProxyPasswordFile,
  removeProxyProfilePasswordFile,
  writeProxyPasswordFile,
  writeProxyProfilePasswordFile,
} from '../../security/proxy-password.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import {
  proxyProfileTlsFilePath,
  removeProxyProfileTlsFile,
  writeProxyProfileTlsFile,
} from '../../security/proxy-tls-secrets.js';
import { createTlsSettingsRoutes } from './settings-tls.js';
import type { ExecutionChangedHook } from '../../events/execution-events.js';
// Политика MCP (`tools-policy`/`mcp-policy`/`mcp-network-policy`/`tools-disabled`)
// — тот же шов, что у реестра MCP: `mcp.updated` с `action: 'policy'`.
import type { McpChangedHook } from '../../events/mcp-events.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** ADR-072 Ф2: эффективные дефолты LLM Gateway (config.yaml без runtime). */
const DEFAULT_LLM_GATEWAY: LlmGatewayRuntimeSettings = {
  // ADR-147: совпадает с config-дефолтом (единый для всех профилей).
  enabled: true,
  inputMode: 'obfuscate',
  logPayloads: false,
  rateLimit: { ...DEFAULT_LLM_GATEWAY_RATE_LIMIT },
};

/** ADR-072 Ф2: дефолты секции «Безопасность» (config.yaml без runtime). */
function resolveSecurityDefaults(
  fallback?: Partial<SecurityRuntimeSettings>,
  promptInjectionBase?: Partial<PromptInjectionConfig>,
): {
  protectedPaths: { enabled: boolean };
  askTimeoutMs: number;
  promptInjection: PromptInjectionConfig;
} {
  return {
    protectedPaths: { enabled: fallback?.protectedPaths?.enabled ?? true },
    askTimeoutMs: fallback?.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS,
    // База без runtime и env — к чему вернёт сброс prompt injection.
    promptInjection: resolvePromptInjection(promptInjectionBase, undefined, {}).defaults,
  };
}

/**
 * Тело `PUT /api/v2/settings/security` — **частичный** патч секции.
 *
 * `askTimeoutMs: null` — явный сброс runtime-значения к глобальному дефолту
 * (отсутствие поля означает «не менять»). `promptInjection` мёржится по полям.
 */
interface SecuritySettingsPatch {
  protectedPaths?: { enabled?: boolean };
  askTimeoutMs?: number | null;
  promptInjection?: PromptInjectionRuntimePatch;
}

/** Ответ GET/PUT/DELETE `/settings/security` — контракт с UI. */
interface SecuritySettingsView {
  security: {
    protectedPaths: { enabled: boolean };
    askTimeoutMs: number;
    promptInjection: PromptInjectionConfig;
  };
  isOverridden: boolean;
  defaults: {
    protectedPaths: { enabled: boolean };
    askTimeoutMs: number;
    promptInjection: PromptInjectionConfig;
  };
  /** Источник эффективных `enabled`/`mode` (env > runtime > config > default). */
  source: PromptInjectionSource;
  /** Env зафиксировал хотя бы одно поле защиты (runtime его не перекрывает). */
  envLocked: boolean;
  /** Поля, зафиксированные env: из UI они `disabled` и не уходят в `PUT`. */
  envLockedFields: PromptInjectionField[];
  /** Применяется сразу — рестарт не требуется. */
  restartRequired: false;
}

/** ADR-072 Ф2: дефолты LLM Gateway (config.yaml без runtime), вложенный rateLimit мёржится по полям. */
function resolveLlmGatewayDefaults(fallback?: Partial<LlmGatewayRuntimeSettings>): LlmGatewayRuntimeSettings {
  return {
    enabled: fallback?.enabled ?? DEFAULT_LLM_GATEWAY.enabled,
    inputMode: fallback?.inputMode ?? DEFAULT_LLM_GATEWAY.inputMode,
    logPayloads: fallback?.logPayloads ?? DEFAULT_LLM_GATEWAY.logPayloads,
    rateLimit: {
      userPerMinute: fallback?.rateLimit?.userPerMinute ?? DEFAULT_LLM_GATEWAY.rateLimit.userPerMinute,
      providerPerMinute: fallback?.rateLimit?.providerPerMinute ?? DEFAULT_LLM_GATEWAY.rateLimit.providerPerMinute,
    },
  };
}

/** ADR-072 Ф2: runtime-поле присутствует в settings.json (объект с хотя бы одним ключом / скаляр). */
function hasOverride(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

/** ADR-089: эффективные дефолты раздела «События» (config без runtime). */
function resolveEventsDefaults(fallback?: Partial<EventsRuntimeSettings>): EventsRuntimeSettings {
  const base = defaultConfig.events;
  return {
    enabled: fallback?.enabled ?? base.enabled,
    defaultMode: fallback?.defaultMode ?? base.defaultMode,
    ephemeralTtl: fallback?.ephemeralTtl ?? base.ephemeralTtl,
    journalRetentionDays: fallback?.journalRetentionDays ?? base.journalRetentionDays,
    allowedSources: fallback?.allowedSources ?? base.allowedSources,
    unknownAgentTemplate: fallback?.unknownAgentTemplate ?? base.unknownAgentTemplate,
    keyRateLimitPerMinute: fallback?.keyRateLimitPerMinute ?? base.keyRateLimitPerMinute,
    decisionRouting: fallback?.decisionRouting ?? base.decisionRouting,
    autoBind: fallback?.autoBind ?? base.autoBind,
    autoBindAgentTemplate: fallback?.autoBindAgentTemplate ?? base.autoBindAgentTemplate,
    identityMap: fallback?.identityMap ?? base.identityMap,
  };
}

/** ADR-089: валидация runtime-настроек раздела «События» (частичный патч). */
function validateEventsSettings(
  value: unknown,
): { ok: true; value: Partial<EventsRuntimeSettings> } | { ok: false; message: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'events: ожидается объект runtime-настроек раздела «События»' };
  }
  const s = value as Record<string, unknown>;
  const result: Partial<EventsRuntimeSettings> = {};

  if (s.enabled !== undefined) {
    if (typeof s.enabled !== 'boolean') return { ok: false, message: 'events.enabled: ожидается boolean' };
    result.enabled = s.enabled;
  }
  if (s.defaultMode !== undefined) {
    if (s.defaultMode !== 'bound' && s.defaultMode !== 'ephemeral') {
      return { ok: false, message: 'events.defaultMode: ожидается "bound" | "ephemeral"' };
    }
    result.defaultMode = s.defaultMode;
  }
  if (s.ephemeralTtl !== undefined) {
    if (typeof s.ephemeralTtl !== 'string' || s.ephemeralTtl.trim().length === 0) {
      return { ok: false, message: 'events.ephemeralTtl: ожидается непустая строка' };
    }
    result.ephemeralTtl = s.ephemeralTtl;
  }
  if (s.journalRetentionDays !== undefined) {
    if (!Number.isInteger(s.journalRetentionDays) || (s.journalRetentionDays as number) < 0) {
      return { ok: false, message: 'events.journalRetentionDays: ожидается целое >= 0' };
    }
    result.journalRetentionDays = s.journalRetentionDays as number;
  }
  if (s.allowedSources !== undefined) {
    if (!Array.isArray(s.allowedSources) || !s.allowedSources.every((x) => typeof x === 'string')) {
      return { ok: false, message: 'events.allowedSources: ожидается string[]' };
    }
    result.allowedSources = s.allowedSources as string[];
  }
  if (s.unknownAgentTemplate !== undefined) {
    if (s.unknownAgentTemplate !== 'drop' && s.unknownAgentTemplate !== 'default-agent') {
      return { ok: false, message: 'events.unknownAgentTemplate: ожидается "drop" | "default-agent"' };
    }
    result.unknownAgentTemplate = s.unknownAgentTemplate;
  }
  if (s.keyRateLimitPerMinute !== undefined) {
    if (!Number.isInteger(s.keyRateLimitPerMinute) || (s.keyRateLimitPerMinute as number) < 0) {
      return { ok: false, message: 'events.keyRateLimitPerMinute: ожидается целое >= 0' };
    }
    result.keyRateLimitPerMinute = s.keyRateLimitPerMinute as number;
  }
  if (s.decisionRouting !== undefined) {
    if (typeof s.decisionRouting !== 'boolean') {
      return { ok: false, message: 'events.decisionRouting: ожидается boolean' };
    }
    result.decisionRouting = s.decisionRouting;
  }
  if (s.autoBind !== undefined) {
    if (typeof s.autoBind !== 'boolean') {
      return { ok: false, message: 'events.autoBind: ожидается boolean' };
    }
    result.autoBind = s.autoBind;
  }
  if (s.autoBindAgentTemplate !== undefined) {
    if (typeof s.autoBindAgentTemplate !== 'string') {
      return { ok: false, message: 'events.autoBindAgentTemplate: ожидается строка' };
    }
    result.autoBindAgentTemplate = s.autoBindAgentTemplate;
  }
  if (s.identityMap !== undefined) {
    if (
      !s.identityMap
      || typeof s.identityMap !== 'object'
      || Array.isArray(s.identityMap)
      || !Object.values(s.identityMap as Record<string, unknown>).every((v) => typeof v === 'string')
      || !Object.keys(s.identityMap as Record<string, unknown>).every((k) => k.length > 0)
    ) {
      return { ok: false, message: 'events.identityMap: ожидается объект { string: string }' };
    }
    result.identityMap = s.identityMap as Record<string, string>;
  }
  return { ok: true, value: result };
}

/** ADR-089: эффективные события = дефолты (config) поверх runtime-патча. */
function effectiveEvents(
  defaults: EventsRuntimeSettings,
  runtime: Partial<EventsRuntimeSettings>,
): EventsRuntimeSettings {
  return {
    enabled: runtime.enabled ?? defaults.enabled,
    defaultMode: runtime.defaultMode ?? defaults.defaultMode,
    ephemeralTtl: runtime.ephemeralTtl ?? defaults.ephemeralTtl,
    journalRetentionDays: runtime.journalRetentionDays ?? defaults.journalRetentionDays,
    allowedSources: runtime.allowedSources ?? defaults.allowedSources,
    unknownAgentTemplate: runtime.unknownAgentTemplate ?? defaults.unknownAgentTemplate,
    keyRateLimitPerMinute: runtime.keyRateLimitPerMinute ?? defaults.keyRateLimitPerMinute,
    decisionRouting: runtime.decisionRouting ?? defaults.decisionRouting,
    autoBind: runtime.autoBind ?? defaults.autoBind,
    autoBindAgentTemplate: runtime.autoBindAgentTemplate ?? defaults.autoBindAgentTemplate,
    identityMap: runtime.identityMap ?? defaults.identityMap,
  };
}

/** ADR-084: эффективные дефолты decision-слоя (config без runtime). */
function resolveDecisionDefaults(fallback?: Partial<DecisionRuntimeSettings>): DecisionConfig {
  const base = defaultConfig.decision;
  return {
    enabled: fallback?.enabled ?? base.enabled,
    provider: fallback?.provider ?? base.provider,
    model: fallback?.model ?? base.model,
    confidenceThreshold: fallback?.confidenceThreshold ?? base.confidenceThreshold,
    escalationProvider: fallback?.escalationProvider ?? base.escalationProvider,
    escalationModel: fallback?.escalationModel ?? base.escalationModel,
  };
}

/** ADR-084: валидация runtime-настроек decision-слоя (частичный патч). */
function validateDecisionSettings(
  value: unknown,
): { ok: true; value: Partial<DecisionRuntimeSettings> } | { ok: false; message: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'decision: ожидается объект runtime-настроек decision-слоя' };
  }
  const s = value as Record<string, unknown>;
  const result: Partial<DecisionRuntimeSettings> = {};

  if (s.enabled !== undefined) {
    if (typeof s.enabled !== 'boolean') return { ok: false, message: 'decision.enabled: ожидается boolean' };
    result.enabled = s.enabled;
  }
  if (s.provider !== undefined) {
    if (typeof s.provider !== 'string') return { ok: false, message: 'decision.provider: ожидается строка' };
    result.provider = s.provider;
  }
  if (s.model !== undefined) {
    if (typeof s.model !== 'string') return { ok: false, message: 'decision.model: ожидается строка' };
    result.model = s.model;
  }
  if (s.confidenceThreshold !== undefined) {
    const threshold = s.confidenceThreshold;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      return { ok: false, message: 'decision.confidenceThreshold: ожидается число 0..1' };
    }
    result.confidenceThreshold = threshold;
  }
  if (s.escalationProvider !== undefined) {
    if (typeof s.escalationProvider !== 'string') {
      return { ok: false, message: 'decision.escalationProvider: ожидается строка' };
    }
    result.escalationProvider = s.escalationProvider;
  }
  if (s.escalationModel !== undefined) {
    if (typeof s.escalationModel !== 'string') {
      return { ok: false, message: 'decision.escalationModel: ожидается строка' };
    }
    result.escalationModel = s.escalationModel;
  }
  return { ok: true, value: result };
}

/** ADR-084: эффективный decision-конфиг = дефолты (config) поверх runtime-патча. */
function effectiveDecision(
  defaults: DecisionConfig,
  runtime: Partial<DecisionRuntimeSettings>,
): DecisionConfig {
  return {
    enabled: runtime.enabled ?? defaults.enabled,
    provider: runtime.provider ?? defaults.provider,
    model: runtime.model ?? defaults.model,
    confidenceThreshold: runtime.confidenceThreshold ?? defaults.confidenceThreshold,
    escalationProvider: runtime.escalationProvider ?? defaults.escalationProvider,
    escalationModel: runtime.escalationModel ?? defaults.escalationModel,
  };
}

export interface SettingsRoutesDeps {
  /** Store runtime-настроек ({dataDir}/settings.json). */
  settingsStore: SettingsRepository;
  /** Значение по умолчанию (env > config > {dataDir}/workspaces/default), если runtime-настройка не задана. */
  fallbackWorkspace: string;
  /** ADR-072 Ф2: дефолт LLM Gateway из config.yaml (без runtime) для GET/DELETE /llm-gateway. */
  fallbackLlmGateway?: Partial<LlmGatewayRuntimeSettings>;
  /** ADR-072 Ф2: дефолт секции «Безопасность» из config.yaml для GET/DELETE /security. */
  fallbackSecurity?: Partial<SecurityRuntimeSettings>;
  /**
   * ADR-023: база `security.promptInjection` из config.yaml (без runtime) — для
   * GET/DELETE /security и резолвера env > runtime > config > default.
   * `wrapContent` приходит только отсюда (runtime его не управляет).
   */
  fallbackPromptInjection?: Partial<PromptInjectionConfig>;
  /** Вызывается после успешного PUT /llm-gateway (live-применение runtime-настройки). */
  onLlmGatewayChange?: (runtime: Partial<LlmGatewayRuntimeSettings>) => void | Promise<void>;
  /** Вызывается после успешного PUT /security (live-применение тумблера защищённых путей). */
  onSecurityChange?: (runtime: Partial<SecurityRuntimeSettings>) => void | Promise<void>;
  /** ADR-071 §2.3: значение tools.policy из config.yaml (если runtime не задан). */
  fallbackToolsPolicy?: ToolsPolicy;
  /** Вызывается после успешного PUT /tools-policy (live-применение политики встроенных инструментов). */
  onToolsPolicyChange?: (policy: ToolsPolicy) => void | Promise<void>;
  /** Режим предъявления инструментов из config.yaml (`tools.mode`), если runtime не задан. */
  fallbackToolsMode?: ToolsMode;
  /** Порог `auto` из config.yaml (`tools.modeThreshold`), если runtime не задан. */
  fallbackToolsModeThreshold?: number;
  /** Потолок загруженных через `tool_search` тулов из config.yaml (`tools.maxLoaded`), если runtime не задан. */
  fallbackToolsMaxLoaded?: number;
  /** Вызывается после успешного PUT/DELETE /tools-mode (live-применение в оркестраторе). */
  onToolsModeChange?: (settings: ToolsModeSettings) => void | Promise<void>;
  /** ADR-071 §2.3: значение mcp.policy из config.yaml (если runtime не задан). */
  fallbackMcpPolicy?: ToolsPolicy;
  /** Вызывается после успешного PUT /mcp-policy (live-применение политики MCP-инструментов). */
  onMcpPolicyChange?: (policy: ToolsPolicy) => void | Promise<void>;
  /** ADR-071 §2.3.1: значение mcp.networkPolicy из config.yaml (если runtime не задан). */
  fallbackMcpNetworkPolicy?: McpNetworkPolicy;
  /** Вызывается после успешного PUT /mcp-network-policy (live-применение). */
  onMcpNetworkPolicyChange?: (policy: McpNetworkPolicy) => void | Promise<void>;
  /** ADR-071 §2.6: значение tools.disabled из config.yaml (если runtime не задан). */
  fallbackToolsDisabled?: ToolsDisabledConfig;
  /** Вызывается после успешного PUT /tools-disabled (live-применение). */
  onToolsDisabledChange?: (config: ToolsDisabledConfig) => void | Promise<void>;
  /**
   * Политика MCP изменилась (`PUT`/`DELETE` `tools-policy`, `mcp-policy`,
   * `mcp-network-policy`, `tools-disabled`) — `mcp.updated` с `action: 'policy'`
   * в инстансный канал шины (инвариант 27 `AGENTS.md`).
   *
   * Политика меняет **эффективный MCP-скоуп**: что именно уходит модели и куда
   * разрешён сетевой доступ. Без события второй клиент видит прежние значения
   * до перезагрузки страницы (панели MCP и «Отключённые инструменты» грузят их
   * сами, а не из реестра). Состав реестра при этом не меняется — поэтому вид
   * мутации `policy`, без имён серверов. Хук необязателен (без шины — no-op).
   */
  onMcpPolicyChanged?: McpChangedHook;
  /**
   * ADR-071 §2.6: известные инструменты (имя → capabilities) для защиты
   * `runtime`-тулов от отключения. Не задан — проверка по имени пропускается
   * (capability `runtime` всё равно отклоняется).
   */
  knownTools?: () => Array<{ name: string; capabilities: string[] }>;
  /** Store override политики защищённых путей ({dataDir}/security/protected-paths.json). */
  protectedPathsStore?: ProtectedPathsRepository;
  /** Агент по умолчанию из config.yaml (если runtime не задан); иначе — `DEFAULT_AGENT_ID`. */
  fallbackDefaultAgent?: string;
  /** Вызывается после успешного PUT /default-agent (live-применение). */
  onDefaultAgentChange?: (id: string) => void | Promise<void>;
  /**
   * Модель по умолчанию из config.yaml (`llm.defaultProvider` + `llm.defaultModel`)
   * — только если заданы оба поля; иначе `null`. Fallback для GET/DELETE /default-model.
   */
  fallbackDefaultModel?: DefaultModelPair | null;
  /**
   * Проверка фактического существования пары (провайдер в каталоге + модель
   * `provider/model`). Строка — причина отказа (400 с её текстом),
   * `false` — общий отказ, `true` — пара валидна.
   */
  validateDefaultModel?: (pair: DefaultModelPair) => Promise<boolean | string>;
  /** Вызывается после успешного PUT/DELETE /default-model (live-применение). */
  onDefaultModelChange?: (pair: DefaultModelPair | null) => void | Promise<void>;
  /**
   * ADR-135: вызывается **после успешной записи** каталога профилей исполнения
   * (`PUT /settings/execution` → `profile.save`, `DELETE /settings/execution` →
   * `profile.reset`). Точка сборки ставит сюда `executionChangedPublisher(eventBus)`:
   * без события селекторы профиля (агент/проект/сессия) и раздел «Исполнение»
   * держат устаревший каталог до перезагрузки страницы.
   */
  onExecutionChanged?: ExecutionChangedHook;
  /**
   * ADR-075: дефолт политики для абсолютного workspace вне `workspacesRoot`
   * (config.yaml/env), если runtime-настройка не задана. По умолчанию — `confirm`.
   */
  fallbackWorkspaceOutsideRootPolicy?: WorkspaceOutsideRootPolicy;
  /** Вызывается после успешного PUT /workspace-policy (live-применение в роутах проектов). */
  onWorkspacePolicyChange?: (policy: WorkspaceOutsideRootPolicy) => void | Promise<void>;
  /**
   * ADR-075: managed-развёртывание — политика вне `workspacesRoot` задаётся
   * развёртыванием (`fallbackWorkspaceOutsideRootPolicy: 'deny'`). При `true`
   * GET отдаёт fallback без override + `readOnly: true`, а PUT/DELETE → 403
   * `WORKSPACE_POLICY_READ_ONLY`. Standalone (по умолчанию `false`) не меняется.
   */
  workspacePolicyReadOnly?: boolean;
  /** ADR-089: дефолт раздела «События» из config.yaml для GET/DELETE-сброса. */
  fallbackEvents?: Partial<EventsRuntimeSettings>;
  /** ADR-089: вызывается после успешного PUT/DELETE /events — live-применение. */
  onEventsChange?: (effective: EventsRuntimeSettings) => void | Promise<void>;
  /** ADR-084: дефолт decision-слоя из config.yaml для GET/DELETE-сброса. */
  fallbackDecision?: Partial<DecisionRuntimeSettings>;
  /** ADR-084: вызывается после успешного PUT/DELETE /decision — live-применение. */
  onDecisionChange?: (effective: DecisionConfig) => void | Promise<void>;
  /** Egress: дефолт `egress.tools` из config.yaml (без runtime) для GET/DELETE. */
  fallbackEgressTools?: EgressPolicy;
  /** Egress: дефолт `egress.webhooks` из config.yaml (без runtime) для GET/DELETE. */
  fallbackEgressWebhooks?: WebhooksEgressPolicy;
  /** Аудит изменений egress/security-политик (best-effort). */
  securityAudit?: SecurityAuditRepository;
  /** Актор (id пользователя) для записей аудита. */
  resolveActor?: (c: { get(key: 'user'): unknown }) => string;
  /** Live-применение egress-политики (опционально; резолвер читает стор сам). */
  onEgressChange?: (scope: EgressPolicyScope, policy: EgressPolicy | WebhooksEgressPolicy) => void | Promise<void>;
  /** ADR-099 (D1): read-only статус прокси (по умолчанию — активная конфигурация). */
  getProxyStatus?: () => EgressProxyStatus;
  /** ADR-099: текущая (running) конфигурация прокси — для `restartRequired` (по умолчанию — модуль). */
  getProxyConfig?: () => ResolvedProxyConfig | null;
  /** ADR-099: `config.yaml proxy` (уровень defaults, без runtime-override). */
  fallbackProxy?: Partial<ProxyConfig>;
  /** ADR-099: `config.yaml security.tls` (read-only слой для UI; env приоритетнее). */
  fallbackTls?: SecurityTlsConfig;
  /** ADR-099: каталог данных — vault-запись и файл `{dataDir}/secrets/proxy-password`. */
  dataDir?: string;
  /**
   * PROP-145 (фаза 5c): порт секретов (vault) — источник истины паролей прокси
   * (env > vault > файл-материализация). Не задан — прежняя раскладка (env > файл).
   */
  secrets?: VaultSecretRepository;
  /** ADR-099: env (тесты); по умолчанию `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** ADR-099 (D1): проверка коннекта к прокси (по умолчанию — TCP/HTTP-проба). */
  checkProxy?: (request: { url?: string; config?: ResolvedProxyConfig | null }) => Promise<ProxyCheckResult>;
  /** Инъекция DNS-резолвера для `/egress/check` (тесты; по умолчанию — системный). */
  resolveHost?: HostResolver;
  /**
   * ADR-135: эффективная секция `execution` **config-уровня** (config.yaml +
   * env, без runtime) — база для runtime-каталога профилей и «дефолты» в
   * ответе `/settings/execution`.
   */
  fallbackExecution?: ResolvedExecutionConfig;
  /**
   * ADR-135: секция `execution`, с которой **работает процесс** (config +
   * runtime, применённые на старте). Не задана — раздел «Исполнение» не
   * сконфигурирован (`inline` без секции).
   */
  getRunningExecution?: () => ResolvedExecutionConfig | undefined;
}

/** Опции фабрики настроек (guard'ы). */
export interface SettingsRoutesOptions {
  /**
   * Guard на мутации **instance-wide** настроек (все PUT/DELETE под
   * `/api/v2/settings/*`: workspace, mcp, llm-gateway, security, tools-policy,
   * mcp-policy, mcp-network-policy, default-agent, workspace-policy,
   * tools-disabled, protected-paths, events, decision); по умолчанию —
   * `auth.requireAuth`. Standalone (один ключ → ADMIN) оставляет дефолт;
   * managed backend передаёт `requirePermission('ADMIN')`.
   */
  settingsWriteGuard?: Middleware;
  /**
   * Guard на мутации раздела «События» (PUT/DELETE /events); по умолчанию —
   * `settingsWriteGuard` (ранее `auth.requireAuth`). Backend передаёт
   * `requirePermission('ADMIN')` (в т.ч. через `settingsWriteGuard`).
   */
  eventsWriteGuard?: Middleware;
  /**
   * Guard на мутации decision-слоя (PUT/DELETE /decision); по умолчанию —
   * `settingsWriteGuard` (ранее `auth.requireAuth`). Backend передаёт
   * `requirePermission('ADMIN')` (в т.ч. через `settingsWriteGuard`).
   */
  decisionWriteGuard?: Middleware;
}

/**
 * ADR-135: валидация runtime-секции исполнения (ссылочная целостность).
 *
 * Проверяется против **эффективного каталога** (config-каталог + runtime-merge
 * − отключённые профили; ADR-135, аддендум §11):
 *
 * - каждый **runtime-override** (`value.profiles`) задаёт `image` или `url`
 *   (иначе профилю нечего запускать); config-профили не проверяются — ими
 *   управляет `config.yaml`;
 * - `disabledProfiles` — только имена из **config-базы** (профиль, созданный в
 *   runtime, удаляется удалением из `profiles`);
 * - `defaultProfile`/`browserProfile` — в эффективном каталоге, а
 *   `browserProfile` — ещё и с классом `browser|both`;
 * - отключить нельзя профиль по умолчанию и браузерный профиль (сначала
 *   назначьте другой).
 */
function validateExecutionRuntimeSettings(
  value: ExecutionRuntimeSettings,
  base: ResolvedExecutionConfig | undefined,
  env: NodeJS.ProcessEnv,
): { ok: true } | { ok: false; message: string } {
  // Runtime-override: у каждой записи должен быть image или url.
  for (const [name, profile] of Object.entries(value.profiles ?? {})) {
    const hasImage = typeof profile.image === 'string' && profile.image.trim() !== '';
    const hasUrl = Array.isArray(profile.url) && profile.url.some((u) => u.trim() !== '');
    if (!hasImage && !hasUrl) {
      return {
        ok: false,
        message: `execution.profiles.${name}: у профиля должен быть задан image или url`,
      };
    }
  }

  const catalog = base ? effectiveExecutionCatalog(base, value, env) : undefined;
  const configNames = new Set(Object.keys(base?.remote.profiles ?? {}));
  const effectiveDefault = catalog?.defaultProfile ?? base?.remote.defaultProfile ?? '';
  const effectiveBrowser = catalog?.browserProfile ?? base?.remote.browserProfile ?? '';

  for (const raw of value.disabledProfiles ?? []) {
    const name = raw.trim();
    if (name === '') continue;
    if (!configNames.has(name)) {
      const runtimeOnly = Object.prototype.hasOwnProperty.call(value.profiles ?? {}, name);
      return {
        ok: false,
        message: runtimeOnly
          ? `execution.disabledProfiles: профиль "${name}" создан в runtime-каталоге — ` +
            'удалите его из execution.profiles'
          : `execution.disabledProfiles: профиль "${name}" отсутствует в каталоге config`,
      };
    }
    if (name === effectiveDefault) {
      return {
        ok: false,
        message:
          `execution.disabledProfiles: нельзя отключить профиль по умолчанию "${name}" — ` +
          'сначала назначьте другой',
      };
    }
    if (name === effectiveBrowser) {
      return {
        ok: false,
        message:
          `execution.disabledProfiles: нельзя отключить браузерный профиль "${name}" — ` +
          'сначала назначьте другой',
      };
    }
  }

  const names = new Set(Object.keys(catalog?.profiles ?? {}));
  if (value.defaultProfile !== undefined && !names.has(value.defaultProfile)) {
    return {
      ok: false,
      message: `execution.defaultProfile: профиль "${value.defaultProfile}" отсутствует в каталоге профилей`,
    };
  }
  if (value.browserProfile !== undefined) {
    if (!names.has(value.browserProfile)) {
      return {
        ok: false,
        message: `execution.browserProfile: профиль "${value.browserProfile}" отсутствует в каталоге профилей`,
      };
    }
    const profileClass = effectiveProfileClass(
      catalog?.profiles?.[value.browserProfile],
      value.browserProfile,
      catalog?.browserProfiles ?? base?.remote.browserProfiles,
      effectiveBrowser,
    );
    if (profileClass !== 'browser' && profileClass !== 'both') {
      return {
        ok: false,
        message:
          `execution.browserProfile: профиль "${value.browserProfile}" должен иметь класс ` +
          'browser или both',
      };
    }
  }
  return { ok: true };
}

/** ADR-071 §2.3: валидна ли политика включения инструментов. */
function isValidToolsPolicy(value: unknown): value is ToolsPolicy {
  return typeof value === 'string' && (TOOLS_POLICIES as readonly string[]).includes(value);
}

/** Режим предъявления инструментов: `direct` | `search` | `auto`. */
function isValidToolsMode(value: unknown): value is ToolsMode {
  return typeof value === 'string' && (TOOLS_MODES as readonly string[]).includes(value);
}

/** Целое положительное число (порог `auto` / потолок загруженных тулов). */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** Эффективные значения режима предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`). */
export interface ToolsModeSettings {
  toolsMode: ToolsMode;
  modeThreshold: number;
  maxLoaded: number;
}

/** Формат id агента (совпадает с валидацией в роутах /agents). */
const AGENT_ID_REGEX = /^[a-z0-9_-]+$/;

/** Валиден ли id агента: непустая строка латиницы/цифр/дефиса/подчёркивания. */
function isValidAgentId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && AGENT_ID_REGEX.test(value.trim());
}

/**
 * ADR-071 §2.3.1: валидация политики сетевого доступа MCP
 * ({ mode: allow|deny, list, exceptions }). Формат/валидатор общий с `egress.*`
 * (`off` для MCP недопустим). Возвращает **точное** сообщение об ошибке —
 * как `egress.tools`/`egress.webhooks` (не общий текст про формат).
 */
function validateMcpNetworkPolicy(
  value: unknown,
): { ok: true; policy: McpNetworkPolicy } | { ok: false; message: string } {
  const checked = validateEgressPolicy(value);
  if (!checked.ok) return { ok: false, message: checked.message };
  // `validateEgressPolicy` без `allowOff` допускает только deny|allow.
  const policy = checked.policy as EgressPolicy;
  return {
    ok: true,
    policy: {
      mode: policy.mode,
      list: [...policy.list],
      exceptions: [...policy.exceptions],
    },
  };
}

/**
 * ADR-071 §2.6: валидация `tools.disabled`. Структура — Zod-схемой
 * (`toolsDisabledSchema`), поэтому неизвестная capability отклоняется (закрытый
 * набор: опечатка молча ничего бы не отключила). Имена инструментов — свободные
 * строки (реестр динамический: MCP-тулы регистрируются лениво), но инструмент
 * с capability `runtime` (ядро сессии) отключать нельзя — 400.
 */
function validateToolsDisabled(
  value: unknown,
  knownTools?: () => Array<{ name: string; capabilities: string[] }>,
): { ok: true; config: ToolsDisabledConfig } | { ok: false; message: string } {
  const parsed = toolsDisabledSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: `toolsDisabled: ожидается { capabilities: ToolCapability[], tools: string[] } (${issue?.message ?? 'невалидная структура'})`,
    };
  }
  const config: ToolsDisabledConfig = {
    capabilities: parsed.data.capabilities,
    tools: parsed.data.tools,
  };
  if (config.capabilities.includes(ToolCapability.RUNTIME)) {
    return {
      ok: false,
      message: `capability "${ToolCapability.RUNTIME}" неотключаема — это ядро сессии (plan/todo/project/reference/classify)`,
    };
  }
  if (knownTools) {
    const known = new Map(knownTools().map((tool) => [tool.name, tool.capabilities]));
    for (const name of config.tools) {
      if (known.get(name)?.includes(ToolCapability.RUNTIME)) {
        return {
          ok: false,
          message: `инструмент "${name}" неотключаем — capability "${ToolCapability.RUNTIME}" (ядро сессии)`,
        };
      }
    }
  }
  return { ok: true, config };
}

function isValidAvailability(value: unknown): value is McpToolAvailability {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).plan === 'boolean'
    && typeof (value as Record<string, unknown>).act === 'boolean';
}

function isValidMcpServers(servers: unknown): servers is Record<string, McpServerToolSettings> {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false;
  for (const [serverName, server] of Object.entries(servers as Record<string, unknown>)) {
    if (typeof serverName !== 'string' || !serverName.trim()) return false;
    if (!server || typeof server !== 'object' || Array.isArray(server)) return false;
    const s = server as Record<string, unknown>;
    if (s.default !== undefined && !isValidAvailability(s.default)) return false;
    if (s.tools !== undefined) {
      if (!s.tools || typeof s.tools !== 'object' || Array.isArray(s.tools)) return false;
      for (const [toolName, avail] of Object.entries(s.tools as Record<string, unknown>)) {
        if (typeof toolName !== 'string' || !toolName.trim()) return false;
        if (!isValidAvailability(avail)) return false;
      }
    }
  }
  return true;
}

/** Валидация runtime-настроек LLM Gateway: допустимы только известные поля. */
function isValidLlmGatewaySettings(value: unknown): value is Partial<LlmGatewayRuntimeSettings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (s.enabled !== undefined && typeof s.enabled !== 'boolean') return false;
  if (s.inputMode !== undefined && s.inputMode !== 'obfuscate' && s.inputMode !== 'block') return false;
  if (s.logPayloads !== undefined && typeof s.logPayloads !== 'boolean') return false;
  if (s.rateLimit !== undefined) {
    const rl = s.rateLimit as Record<string, unknown>;
    if (!rl || typeof rl !== 'object' || Array.isArray(rl)) return false;
    if (rl.userPerMinute !== undefined && (!Number.isInteger(rl.userPerMinute) || (rl.userPerMinute as number) < 1)) return false;
    if (rl.providerPerMinute !== undefined && (!Number.isInteger(rl.providerPerMinute) || (rl.providerPerMinute as number) < 1)) return false;
  }
  return true;
}

/** Валидация runtime-настроек секции «Безопасность»: protectedPaths.enabled + askTimeoutMs. */
function isValidSecuritySettings(value: unknown): value is SecuritySettingsPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  // Строго: неизвестный ключ — опечатка (`askTimeutMs`), её нельзя молча
  // проглатывать (ответ выглядел бы успешным, а настройка не применилась).
  for (const key of Object.keys(s)) {
    if (key !== 'protectedPaths' && key !== 'askTimeoutMs' && key !== 'promptInjection') return false;
  }
  if (s.protectedPaths !== undefined) {
    const pp = s.protectedPaths as Record<string, unknown>;
    if (!pp || typeof pp !== 'object' || Array.isArray(pp)) return false;
    for (const key of Object.keys(pp)) {
      if (key !== 'enabled') return false;
    }
    if (pp.enabled !== undefined && typeof pp.enabled !== 'boolean') return false;
  }
  if (s.askTimeoutMs !== undefined && s.askTimeoutMs !== null) {
    if (!Number.isInteger(s.askTimeoutMs) || (s.askTimeoutMs as number) < 0) return false;
  }
  if (s.promptInjection !== undefined) {
    const pi = s.promptInjection as Record<string, unknown>;
    if (!pi || typeof pi !== 'object' || Array.isArray(pi)) return false;
    for (const key of Object.keys(pi)) {
      if (key !== 'enabled' && key !== 'mode') return false;
    }
    if (pi.enabled !== undefined && typeof pi.enabled !== 'boolean') return false;
    if (pi.mode !== undefined && !(PROMPT_INJECTION_MODES as readonly string[]).includes(pi.mode as string)) {
      return false;
    }
  }
  return true;
}

/** Валидация эффективной политики защищённых путей: четырёх списков строк. */
function isValidProtectedPathsPolicy(value: unknown): value is ProtectedPathsPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const isStringArray = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');
  return isStringArray(p.deniedPaths) && isStringArray(p.deniedPrefixes)
    && isStringArray(p.approvalPaths) && isStringArray(p.deniedCommandPrefixes);
}

/** Валидация сырого override (add/remove): add/remove — объекты с массивами строк, version — число. */
function isValidProtectedPathsOverride(value: unknown): value is { version?: number; add: Record<string, unknown>; remove: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  if (o.version !== undefined && typeof o.version !== 'number') return false;
  const isStringArray = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
  for (const section of ['add', 'remove'] as const) {
    const s = o[section];
    if (s === undefined) continue;
    if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
    const sp = s as Record<string, unknown>;
    if (!isStringArray(sp.deniedPaths) || !isStringArray(sp.deniedPrefixes)
      || !isStringArray(sp.approvalPaths) || !isStringArray(sp.deniedCommandPrefixes)) return false;
  }
  return true;
}

/**
 * Настройки приложения для UI (раздел «Проекты»).
 *
 * GET/PUT /api/v2/settings/workspace — рабочий каталог по умолчанию.
 * Значение сохраняется в {dataDir}/settings.json (ADR-005, атомарно) и
 * переживает рестарт: при старте createStandaloneApp читает его и применяет
 * в приоритете над config.yaml.
 */
/**
 * ADR-099: снимок секции `proxy` для аудита — без секретов. URL редактируются
 * до origin (без userinfo), пароли и PEM (`caPem`) не пишутся. `mode`/
 * `defaultProfile`/`profiles`/`rules` сохраняются: аудит показывает, какой
 * профиль/правило добавлены или удалены.
 */
function sanitizeProxyForAudit(config: Partial<ProxyConfig> | undefined): Record<string, unknown> | null {
  if (!config) return null;
  const copy = structuredClone(config) as Record<string, unknown>;
  const redactUrls = (obj: Record<string, unknown>): void => {
    for (const field of ['url', 'httpProxy', 'httpsProxy', 'allProxy'] as const) {
      const raw = obj[field];
      if (typeof raw !== 'string' || raw === '') continue;
      obj[field] = redactProxyUrl(raw) || undefined;
    }
  };
  const stripSecrets = (obj: Record<string, unknown>): void => {
    // PEM CA не пишем в аудит (содержимое сертификата; пути — можно).
    if (obj.tls && typeof obj.tls === 'object' && !Array.isArray(obj.tls)) {
      const tls = { ...(obj.tls as Record<string, unknown>) };
      delete tls.caPem;
      if (Object.keys(tls).length > 0) obj.tls = tls;
      else delete obj.tls;
    }
    // `auth` в конфиге — только username; пароль/креды не хранятся by design.
    if (obj.auth && typeof obj.auth === 'object' && !Array.isArray(obj.auth)) {
      const auth = { ...(obj.auth as Record<string, unknown>) };
      delete auth.password;
      obj.auth = auth;
    }
  };
  redactUrls(copy);
  stripSecrets(copy);
  if (copy.profiles && typeof copy.profiles === 'object' && !Array.isArray(copy.profiles)) {
    for (const profile of Object.values(copy.profiles as Record<string, unknown>)) {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) continue;
      const entry = profile as Record<string, unknown>;
      redactUrls(entry);
      stripSecrets(entry);
    }
  }
  return copy;
}

/** Статус профиля с источником пароля (без значения; `default` — legacy-файл/env). */
type ProxyProfileStatusWithPassword = ProxyStatusProfile & { password: ProxyPasswordStatus };

/** Read-only статус прокси с паролями профилей (без значений). */
type EgressProxyStatusWithPasswords = Omit<EgressProxyStatus, 'profiles'> & {
  profiles: Record<string, ProxyProfileStatusWithPassword>;
};

/** Добавляет `password: {source,set,removable}` к каждому профилю статуса. */
async function withProfilePasswords(
  status: EgressProxyStatus,
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
  secrets?: VaultSecretRepository,
): Promise<EgressProxyStatusWithPasswords> {
  const profiles: Record<string, ProxyProfileStatusWithPassword> = {};
  for (const [name, profile] of Object.entries(status.profiles ?? {})) {
    profiles[name] = {
      ...profile,
      password: await getProxyProfilePasswordStatus(env, dataDir, name, secrets),
    };
  }
  return { ...status, profiles };
}

/** redacted-описание маршрута target-URL (без userinfo/паролей). */
function describeProxyRoute(
  config: ResolvedProxyConfig | null | undefined,
  route: ResolvedProxyRoute,
): ProxyTargetRouteInfo {
  const info: ProxyTargetRouteInfo = {
    action: route.action,
    via: route.action,
    reason: route.reason,
  };
  if (route.rule !== undefined) {
    info.ruleId = route.rule.id;
    if (route.rule.label !== undefined) info.ruleLabel = route.rule.label;
  }
  if (route.profile !== undefined) {
    info.profile = route.profile;
    const label = config?.profiles?.[route.profile]?.label;
    if (label !== undefined && label !== '') info.profileLabel = label;
  }
  if (route.proxyUrl !== undefined) {
    const proxyUrl = redactProxyUrl(route.proxyUrl);
    if (proxyUrl) info.proxyUrl = proxyUrl;
  }
  return info;
}

/**
 * Точечно правит `tls` профиля в сохраняемом runtime-объекте: legacy-default —
 * top-level `proxy.tls`, именованный профиль — `proxy.profiles.<name>.tls`.
 * Base должен быть клоном (merge runtime ⊕ config), чтобы не потерять
 * profiles/rules/noProxy.
 */
function mutateProfileTls(
  base: Partial<ProxyConfig>,
  profile: Pick<ResolvedProxyProfile, 'name' | 'legacy'>,
  mutate: (tls: Record<string, unknown>) => void,
): void {
  if (profile.legacy) {
    const tls = { ...((base.tls ?? {}) as Record<string, unknown>) };
    mutate(tls);
    if (Object.keys(tls).length > 0) base.tls = tls as ProxyConfig['tls'];
    else delete base.tls;
    return;
  }
  const profiles = { ...(base.profiles ?? {}) };
  const current = { ...(profiles[profile.name] ?? {}) };
  const tls = { ...((current.tls ?? {}) as Record<string, unknown>) };
  mutate(tls);
  if (Object.keys(tls).length > 0) current.tls = tls as NonNullable<typeof current.tls>;
  else delete current.tls;
  profiles[profile.name] = current;
  base.profiles = profiles;
}

/** `true` — runtime-override секции `proxy` задан (объект с ключами). */
function hasProxyOverride(runtime: Partial<ProxyConfig> | undefined): boolean {
  return runtime !== undefined && Object.keys(runtime).length > 0;
}

/** Резолв эффективной секции прокси для API (runtime → config → env). */
function resolveApiProxy(
  fallback: Partial<ProxyConfig> | undefined,
  runtime: Partial<ProxyConfig> | undefined,
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
): ResolvedProxyConfig {
  return resolveProxyConfig({ proxy: fallback }, env, { dataDir, runtime });
}

/**
 * Ошибка валидации `proxy` в ответ 400 (текст `ProxyConfigError` уже без секретов).
 */
function proxyValidationError(err: unknown): { code: 'VALIDATION_ERROR'; message: string } {
  if (err instanceof ProxyConfigError) return { code: 'VALIDATION_ERROR', message: err.message };
  return { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) };
}

/**
 * ADR-135: тело запроса — секция `execution`.
 *
 * Принимается и обёртка `{execution: {…}}` (как у соседних разделов), и сама
 * секция. Неизвестные поля секции → 400 (валидация Zod, `:strict()`).
 *
 * `profileOrigins` — аддитивное поле ответа (происхождение профилей); в
 * сохраняемую схему оно **не** входит, поэтому на PUT оно **игнорируется**
 * (а не отвергается как неизвестное поле).
 */
function executionSectionFromBody(body: unknown): unknown {
  const section = unwrapExecutionSection(body);
  if (!section || typeof section !== 'object' || Array.isArray(section)) return section;
  const record = { ...(section as Record<string, unknown>) };
  delete record.profileOrigins;
  return record;
}

/** Секция `execution` из тела: обёртка `{execution: {…}}` или сама секция. */
function unwrapExecutionSection(body: unknown): unknown {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    if (Object.keys(record).length === 1 && record.execution !== undefined) {
      return record.execution;
    }
  }
  return body;
}

/**
 * ADR-135: эффективная секция исполнения (config-уровень + runtime) в
 * runtime-форме — то, что заработает после рестарта.
 */
function effectiveExecutionSettings(
  base: ResolvedExecutionConfig | undefined,
  runtime: ExecutionRuntimeSettings | null,
  env: NodeJS.ProcessEnv,
): ExecutionRuntimeSettings | null {
  if (!base) return runtime;
  return executionRuntimeSettingsFromResolved(
    applyExecutionRuntimeSettings(base, runtime ?? undefined, env),
  );
}

/**
 * ADR-135: происхождение профилей эффективного каталога
 * (`config` — из `config.yaml`, `runtime` — создан в UI).
 */
function effectiveExecutionProfileOrigins(
  base: ResolvedExecutionConfig | undefined,
  runtime: ExecutionRuntimeSettings | null,
  env: NodeJS.ProcessEnv,
): Record<string, 'config' | 'runtime'> {
  if (!base) return {};
  return effectiveExecutionCatalog(base, runtime ?? undefined, env).origins;
}

export function createSettingsRoutes(
  auth: AuthKit,
  deps: SettingsRoutesDeps,
  opts: SettingsRoutesOptions = {},
): Hono {
  const app = new Hono();
  const settingsWriteGuard: Middleware = opts.settingsWriteGuard ?? auth.requireAuth;
  const eventsWriteGuard: Middleware = opts.eventsWriteGuard ?? settingsWriteGuard;
  const decisionWriteGuard: Middleware = opts.decisionWriteGuard ?? settingsWriteGuard;
  const proxyEnv = deps.env ?? process.env;
  // ADR-135: env-слой резолверов исполнения (env выше runtime, ADR-023).
  const executionEnv = proxyEnv;

  /** Running-конфигурация прокси (модульное состояние dispatcher'а). */
  const runningProxyConfig = (): ResolvedProxyConfig | null =>
    deps.getProxyConfig ? deps.getProxyConfig() : getEgressProxyConfig();

  /** Saved-конфигурация: config.yaml ← runtime (UI) ← явные `SYNTH_PROXY_*`. */
  const savedProxyConfig = async (): Promise<ResolvedProxyConfig> =>
    resolveApiProxy(
      deps.fallbackProxy,
      await deps.settingsStore.getProxySettings(),
      proxyEnv,
      deps.dataDir,
    );

  /**
   * База для точечной правки runtime-override: merged config.yaml ⊕ runtime
   * (без env — env остаётся приоритетнее и в стор не переносится). Клон, чтобы
   * не мутировать состояние стора/fallback.
   */
  const rawProxyBase = async (): Promise<Partial<ProxyConfig>> =>
    structuredClone(mergeProxyConfig(
      deps.fallbackProxy,
      await deps.settingsStore.getProxySettings(),
    ));

  /** Проверка конфигурации после правки (как будет резолвиться сохранённая). */
  const validateProxyNext = async (next: Partial<ProxyConfig>): Promise<string | undefined> => {
    try {
      resolveApiProxy(deps.fallbackProxy, next, proxyEnv, deps.dataDir);
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };

  /**
   * Профиль в **saved**-конфигурации (что реально сохранится/сохранено), без
   * требования успешного полного резолва: пароль профиля/TLS можно задать до
   * того, как конфигурация станет полностью валидной (иначе bootstrap
   * невозможен: auth.username без пароля ломал бы резолв). Иначе 404.
   */
  const savedProfileOf = async (
    name: string,
  ): Promise<
    | { base: Partial<ProxyConfig>; profile: { name: string; legacy: boolean; tls?: ProxyConfig['tls'] } }
    | { error: { status: 400 | 404; code: string; message: string } }
  > => {
    if (!PROXY_PROFILE_NAME_RE.test(name)) {
      return {
        error: { status: 404, code: 'NOT_FOUND', message: `профиль прокси "${name}" не найден` },
      };
    }
    const base = await rawProxyBase();
    const rawProfiles = base.profiles;
    if (rawProfiles !== undefined && Object.keys(rawProfiles).length > 0) {
      const profile = rawProfiles[name];
      if (profile === undefined) {
        return {
          error: { status: 404, code: 'NOT_FOUND', message: `профиль прокси "${name}" не найден` },
        };
      }
      return { base, profile: { name, legacy: false, ...(profile.tls ? { tls: profile.tls } : {}) } };
    }
    if (name !== 'default') {
      return {
        error: { status: 404, code: 'NOT_FOUND', message: `профиль прокси "${name}" не найден` },
      };
    }
    const hasLegacyUrl = (['url', 'httpProxy', 'httpsProxy', 'allProxy'] as const).some(
      (field) => typeof base[field] === 'string' && base[field] !== '',
    );
    if (!hasLegacyUrl) {
      // URL мог прийти из env (legacy-default) — проверяем saved-резолв.
      let saved: ResolvedProxyConfig | undefined;
      try {
        saved = await savedProxyConfig();
      } catch {
        saved = undefined;
      }
      if (saved?.profiles.default === undefined) {
        return {
          error: { status: 404, code: 'NOT_FOUND', message: `профиль прокси "${name}" не найден` },
        };
      }
    }
    return {
      base,
      profile: { name: 'default', legacy: true, ...(base.tls ? { tls: base.tls } : {}) },
    };
  };

  /** Актор изменения политики (id пользователя; core без RBAC — `local`). */
  const actorOf = (c: { get(key: 'user'): unknown }): string => {
    if (deps.resolveActor) return deps.resolveActor(c);
    const user = c.get('user') as { id?: unknown } | undefined;
    return typeof user?.id === 'string' && user.id ? user.id : 'local';
  };

  /** Best-effort аудит изменения политики: ошибка записи не ломает операцию. */
  const auditPolicy = async (
    c: { get(key: 'user'): unknown },
    scope: 'tools' | 'webhooks' | 'mcp' | 'proxy',
    action: 'update' | 'reset',
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    if (!deps.securityAudit) return;
    try {
      await deps.securityAudit.append({
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor: actorOf(c),
        scope,
        action,
        source: 'runtime',
        before,
        after,
        version: 1,
      });
    } catch (err) {
      console.warn(`[settings] аудит политики ${scope} не записан: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const egressDefaults = (scope: EgressPolicyScope): EgressPolicy | WebhooksEgressPolicy =>
    scope === 'tools'
      ? (deps.fallbackEgressTools ?? DEFAULT_EGRESS_TOOLS_POLICY)
      : (deps.fallbackEgressWebhooks ?? DEFAULT_EGRESS_WEBHOOKS_POLICY);

  app.get('/workspace', auth.requireAuth, async (c) => {
    const runtimeWorkspace = await deps.settingsStore.getWorkspace();
    return c.json({
      workspace: runtimeWorkspace ?? deps.fallbackWorkspace,
      isOverridden: runtimeWorkspace !== undefined,
      defaults: deps.fallbackWorkspace,
    });
  });

  app.put('/workspace', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const workspace = typeof body.workspace === 'string' ? body.workspace.trim() : '';

    if (!workspace) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'Поле workspace обязательно и не может быть пустым' },
      }, 400);
    }

    await deps.settingsStore.setWorkspace(workspace);
    return c.json({ workspace });
  });

  app.delete('/workspace', settingsWriteGuard, async (c) => {
    await deps.settingsStore.clearWorkspace();
    return c.json({
      status: 'restored',
      workspace: deps.fallbackWorkspace,
      isOverridden: false,
      defaults: deps.fallbackWorkspace,
    });
  });

  app.get('/mcp', auth.requireAuth, async (c) => {
    const servers = await deps.settingsStore.getMcpSettings();
    return c.json({ servers, isOverridden: hasOverride(servers), defaults: {} });
  });

  app.put('/mcp', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const servers = (body as { servers?: unknown }).servers;

    if (!isValidMcpServers(servers)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'servers: ожидается структура { "<serverName>": { default: { plan, act }, tools: { "<toolName>": { plan, act } } } }',
        },
      }, 400);
    }

    await deps.settingsStore.setMcpSettings(servers);
    return c.json({ servers });
  });

  app.delete('/mcp', settingsWriteGuard, async (c) => {
    await deps.settingsStore.clearMcpSettings();
    return c.json({ status: 'restored', servers: {}, isOverridden: false, defaults: {} });
  });

  /**
   * GET/PUT /api/v2/settings/llm-gateway — глобальные настройки LLM Gateway (ADR-036).
   * Тумблер включается/выключается через UI (раздел «Шлюз безопасности», только ADMIN).
   * Значение сохраняется в {dataDir}/settings.json (ADR-005) и переживает рестарт.
   */
  app.get('/llm-gateway', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getLlmGatewaySettings();
    const defaults = resolveLlmGatewayDefaults(deps.fallbackLlmGateway);
    const llmGateway = {
      enabled: runtime.enabled ?? defaults.enabled,
      inputMode: runtime.inputMode ?? defaults.inputMode,
      logPayloads: runtime.logPayloads ?? defaults.logPayloads,
      rateLimit: {
        userPerMinute: runtime.rateLimit?.userPerMinute ?? defaults.rateLimit.userPerMinute,
        providerPerMinute: runtime.rateLimit?.providerPerMinute ?? defaults.rateLimit.providerPerMinute,
      },
    };
    return c.json({ llmGateway, isOverridden: hasOverride(runtime), defaults });
  });

  app.put('/llm-gateway', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const llmGateway = (body as { llmGateway?: unknown }).llmGateway;

    if (!isValidLlmGatewaySettings(llmGateway)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'llmGateway: ожидается { enabled?: boolean, inputMode?: "obfuscate"|"block", logPayloads?: boolean, rateLimit?: { userPerMinute, providerPerMinute } }',
        },
      }, 400);
    }

    await deps.settingsStore.setLlmGatewaySettings(llmGateway);
    // ADR-036: live-применение runtime-настройки — оркестратор переконфигурируется без рестарта.
    await deps.onLlmGatewayChange?.(llmGateway);
    return c.json({ llmGateway });
  });

  app.delete('/llm-gateway', settingsWriteGuard, async (c) => {
    await deps.settingsStore.clearLlmGatewaySettings();
    // Пустой runtime → mergeLlmGatewayConfig вернёт config.yaml (или undefined — шлюз выключен).
    await deps.onLlmGatewayChange?.({});
    const defaults = resolveLlmGatewayDefaults(deps.fallbackLlmGateway);
    return c.json({ status: 'restored', llmGateway: defaults, isOverridden: false, defaults });
  });

  /**
   * GET/PUT/DELETE /api/v2/settings/security — глобальные настройки секции
   * «Безопасность»: тумблер защищённых путей, таймаут подтверждения и защита
   * от prompt injection (`security.promptInjection`).
   *
   * Контракт (ADR-023): приоритет эффективных значений —
   * env `SYNTH_SECURITY_PROMPT_INJECTION_*` > runtime (`{dataDir}/settings.json`)
   * > config.yaml > дефолты. Env-фиксация проверяется **по полю**: `PUT` с
   * зафиксированным полем → `409 ENV_LOCKED` (`fields`), ничего не применяется.
   * Изменения применяются сразу (`onSecurityChange`, `restartRequired: false`).
   */
  const securityEnv = (): NodeJS.ProcessEnv => deps.env ?? process.env;

  /** Снимок секции: эффективные значения, база без runtime, источник и env-фиксация. */
  const buildSecurityView = (runtime: Partial<SecurityRuntimeSettings>): SecuritySettingsView => {
    const defaults = resolveSecurityDefaults(deps.fallbackSecurity, deps.fallbackPromptInjection);
    const resolved = resolvePromptInjection(
      deps.fallbackPromptInjection,
      runtime.promptInjection,
      securityEnv(),
    );
    return {
      security: {
        protectedPaths: {
          enabled: runtime.protectedPaths?.enabled ?? defaults.protectedPaths.enabled,
        },
        askTimeoutMs: runtime.askTimeoutMs ?? defaults.askTimeoutMs,
        promptInjection: resolved.config,
      },
      isOverridden: hasOverride(runtime),
      defaults,
      source: resolved.source,
      envLocked: resolved.envLocked,
      envLockedFields: resolved.envLockedFields,
      restartRequired: false,
    };
  };

  app.get('/security', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getSecuritySettings();
    return c.json(buildSecurityView(runtime));
  });

  app.put('/security', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const security = (body as { security?: unknown }).security;

    if (!isValidSecuritySettings(security)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message:
            'security: ожидается { protectedPaths?: { enabled?: boolean }, askTimeoutMs?: number | null, promptInjection?: { enabled?: boolean, mode?: "flag" | "sanitize" | "block" } }',
        },
      }, 400);
    }

    const runtime = await deps.settingsStore.getSecuritySettings();
    const before = resolvePromptInjection(
      deps.fallbackPromptInjection,
      runtime.promptInjection,
      securityEnv(),
    );

    // Env-фиксация — **по полю**: отказ перечисляет все зафиксированные поля
    // запроса, и ничего не применяется (частичный отказ оставил бы UI с
    // «половиной» патча).
    const requested = PROMPT_INJECTION_FIELDS.filter(
      (field) => security.promptInjection?.[field] !== undefined,
    );
    const locked = requested.filter((field) => before.envLockedFields.includes(field));
    if (locked.length > 0) {
      return c.json(
        {
          error: {
            code: 'ENV_LOCKED',
            message: 'Задано через переменную окружения — изменение из UI недоступно',
            fields: locked,
          },
        },
        409,
      );
    }

    // Патч — частичный: незаданные поля секции сохраняются, `askTimeoutMs: null`
    // явно сбрасывает runtime-значение к глобальному дефолту.
    const next: Partial<SecurityRuntimeSettings> = { ...runtime };
    if (security.protectedPaths !== undefined) {
      next.protectedPaths = {
        enabled: security.protectedPaths.enabled ?? runtime.protectedPaths?.enabled ?? true,
      };
    }
    if (security.askTimeoutMs !== undefined) {
      if (security.askTimeoutMs === null) delete next.askTimeoutMs;
      else next.askTimeoutMs = security.askTimeoutMs;
    }
    if (security.promptInjection !== undefined) {
      next.promptInjection = { ...(runtime.promptInjection ?? {}), ...security.promptInjection };
    }

    await deps.settingsStore.setSecuritySettings(next);
    // Live-применение (тумблер защищённых путей, таймаут подтверждения и защита
    // от prompt injection) — оркестратор переконфигурируется без рестарта.
    await deps.onSecurityChange?.(next);

    // Аудит изменения защиты: подходящего scope в `SECURITY_AUDIT_SCOPES` нет
    // (расширять перечень ради одной настройки нельзя) — фиксируем в лог.
    if (security.promptInjection !== undefined) {
      console.warn(
        '[settings] изменение защиты от prompt injection не записано в аудит: подходящего scope нет',
      );
    }

    return c.json(buildSecurityView(next));
  });

  app.delete('/security', settingsWriteGuard, async (c) => {
    const runtime = await deps.settingsStore.getSecuritySettings();
    const before = resolvePromptInjection(
      deps.fallbackPromptInjection,
      runtime.promptInjection,
      securityEnv(),
    );
    // Сброс невозможен, если защита зафиксирована env: сброс не дал бы эффекта.
    if (before.envLocked) {
      return c.json(
        {
          error: {
            code: 'ENV_LOCKED',
            message: 'Задано через переменную окружения — изменение из UI недоступно',
            fields: before.envLockedFields,
          },
        },
        409,
      );
    }

    // Сбрасывается только runtime-патч `promptInjection` (оба поля): остальные
    // ключи секции (`protectedPaths`, `askTimeoutMs`) не трогаются — у них свой
    // путь правки через `PUT` / `/settings/protected-paths`.
    const next: Partial<SecurityRuntimeSettings> = { ...runtime };
    delete next.promptInjection;
    if (Object.keys(next).length === 0) await deps.settingsStore.clearSecuritySettings();
    else await deps.settingsStore.setSecuritySettings(next);

    await deps.onSecurityChange?.(next);
    return c.json({ status: 'restored', ...buildSecurityView(next) });
  });

  /**
   * Политика MCP записана — публикуем `mcp.updated` с `action: 'policy'`.
   *
   * Политика (`tools.policy`/`mcp.policy`/`mcp.networkPolicy`/`tools.disabled`)
   * меняет **эффективный** MCP-скоуп, а не состав реестра: поэтому вид мутации
   * `policy` и никаких имён серверов в payload'е. Хук необязателен (без шины
   * — no-op), вызов — только после успешной записи.
   */
  const notifyMcpPolicyChanged = (): void => {
    deps.onMcpPolicyChanged?.({ action: 'policy' });
  };

  /**
   * GET/PUT /api/v2/settings/tools-policy — ADR-071 §2.3: глобальная админская
   * политика включения инструментов (`consistency` | `available` | `auto`).
   * Runtime-значение ({dataDir}/settings.json) приоритетнее config.yaml;
   * per-session override — `session.settings.toolsPolicy`.
   */
  app.get('/tools-policy', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getToolsPolicy();
    const defaults = deps.fallbackToolsPolicy ?? 'auto';
    return c.json({ toolsPolicy: runtime ?? defaults, isOverridden: runtime !== undefined, defaults });
  });

  app.put('/tools-policy', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const toolsPolicy = (body as { toolsPolicy?: unknown }).toolsPolicy;

    if (!isValidToolsPolicy(toolsPolicy)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'toolsPolicy: ожидается "consistency" | "available" | "auto"',
        },
      }, 400);
    }

    await deps.settingsStore.setToolsPolicy(toolsPolicy);
    // Live-применение политики встроенных инструментов — оркестратор
    // переконфигурируется без рестарта сервера.
    await deps.onToolsPolicyChange?.(toolsPolicy);
    notifyMcpPolicyChanged();
    return c.json({ toolsPolicy });
  });

  app.delete('/tools-policy', settingsWriteGuard, async (c) => {
    const defaults = deps.fallbackToolsPolicy ?? 'auto';
    await deps.settingsStore.clearToolsPolicy();
    // Live-применение дефолта из config.yaml.
    await deps.onToolsPolicyChange?.(defaults);
    notifyMcpPolicyChanged();
    return c.json({ status: 'restored', toolsPolicy: defaults, isOverridden: false, defaults });
  });

  /** Дефолты режима предъявления инструментов из config.yaml (без runtime). */
  const resolveToolsModeDefaults = (): ToolsModeSettings => ({
    toolsMode: deps.fallbackToolsMode ?? 'auto',
    modeThreshold: deps.fallbackToolsModeThreshold ?? 50_000,
    maxLoaded: deps.fallbackToolsMaxLoaded ?? 30,
  });

  /**
   * GET/PUT/DELETE /api/v2/settings/tools-mode — runtime-настройка режима
   * предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`).
   * Runtime-значение ({dataDir}/settings.json) приоритетнее config.yaml;
   * per-session override — `session.settings.toolsMode`.
   */
  app.get('/tools-mode', auth.requireAuth, async (c) => {
    const runtime = {
      toolsMode: await deps.settingsStore.getToolsMode(),
      modeThreshold: await deps.settingsStore.getToolsModeThreshold(),
      maxLoaded: await deps.settingsStore.getToolsMaxLoaded(),
    };
    const defaults = resolveToolsModeDefaults();
    const isOverridden = runtime.toolsMode !== undefined
      || runtime.modeThreshold !== undefined
      || runtime.maxLoaded !== undefined;
    return c.json({
      toolsMode: runtime.toolsMode ?? defaults.toolsMode,
      modeThreshold: runtime.modeThreshold ?? defaults.modeThreshold,
      maxLoaded: runtime.maxLoaded ?? defaults.maxLoaded,
      isOverridden,
      defaults,
    });
  });

  app.put('/tools-mode', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as {
      toolsMode?: unknown;
      modeThreshold?: unknown;
      maxLoaded?: unknown;
    };

    let toolsMode: ToolsMode | undefined;
    if (raw.toolsMode !== undefined) {
      if (!isValidToolsMode(raw.toolsMode)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'toolsMode: ожидается "direct" | "search" | "auto"',
          },
        }, 400);
      }
      toolsMode = raw.toolsMode;
    }

    let modeThreshold: number | undefined;
    if (raw.modeThreshold !== undefined) {
      if (!isPositiveInteger(raw.modeThreshold)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'modeThreshold: ожидается целое >= 1',
          },
        }, 400);
      }
      modeThreshold = raw.modeThreshold;
    }

    let maxLoaded: number | undefined;
    if (raw.maxLoaded !== undefined) {
      if (!isPositiveInteger(raw.maxLoaded)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'maxLoaded: ожидается целое >= 1',
          },
        }, 400);
      }
      maxLoaded = raw.maxLoaded;
    }

    if (toolsMode !== undefined) await deps.settingsStore.setToolsMode(toolsMode);
    if (modeThreshold !== undefined) await deps.settingsStore.setToolsModeThreshold(modeThreshold);
    if (maxLoaded !== undefined) await deps.settingsStore.setToolsMaxLoaded(maxLoaded);

    const defaults = resolveToolsModeDefaults();
    const effective: ToolsModeSettings = {
      toolsMode: toolsMode ?? (await deps.settingsStore.getToolsMode()) ?? defaults.toolsMode,
      modeThreshold: modeThreshold ?? (await deps.settingsStore.getToolsModeThreshold()) ?? defaults.modeThreshold,
      maxLoaded: maxLoaded ?? (await deps.settingsStore.getToolsMaxLoaded()) ?? defaults.maxLoaded,
    };
    // Live-применение режима предъявления инструментов — оркестратор
    // переконфигурируется без рестарта сервера.
    await deps.onToolsModeChange?.(effective);
    notifyMcpPolicyChanged();
    return c.json(effective);
  });

  app.delete('/tools-mode', settingsWriteGuard, async (c) => {
    const defaults = resolveToolsModeDefaults();
    await deps.settingsStore.clearToolsMode();
    await deps.settingsStore.clearToolsModeThreshold();
    await deps.settingsStore.clearToolsMaxLoaded();
    // Live-применение дефолта из config.yaml.
    await deps.onToolsModeChange?.(defaults);
    notifyMcpPolicyChanged();
    return c.json({ status: 'restored', ...defaults, isOverridden: false, defaults });
  });

  /**
   * GET/PUT /api/v2/settings/mcp-policy — ADR-071 §2.3: глобальная админская
   * политика включения **MCP**-инструментов (`consistency` | `available` |
   * `auto`). Независима от `tools.policy` (встроенные). Runtime-значение
   * ({dataDir}/settings.json) приоритетнее config.yaml `mcp.policy`;
   * per-session override — `session.settings.mcpPolicy`.
   */
  app.get('/mcp-policy', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getMcpPolicy();
    const defaults = deps.fallbackMcpPolicy ?? 'auto';
    return c.json({ mcpPolicy: runtime ?? defaults, isOverridden: runtime !== undefined, defaults });
  });

  app.put('/mcp-policy', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const mcpPolicy = (body as { mcpPolicy?: unknown }).mcpPolicy;

    if (!isValidToolsPolicy(mcpPolicy)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'mcpPolicy: ожидается "consistency" | "available" | "auto"',
        },
      }, 400);
    }

    await deps.settingsStore.setMcpPolicy(mcpPolicy);
    // Live-применение политики MCP-инструментов — оркестратор
    // переконфигурируется без рестарта сервера.
    await deps.onMcpPolicyChange?.(mcpPolicy);
    notifyMcpPolicyChanged();
    return c.json({ mcpPolicy });
  });

  app.delete('/mcp-policy', settingsWriteGuard, async (c) => {
    const defaults = deps.fallbackMcpPolicy ?? 'auto';
    await deps.settingsStore.clearMcpPolicy();
    await deps.onMcpPolicyChange?.(defaults);
    notifyMcpPolicyChanged();
    return c.json({ status: 'restored', mcpPolicy: defaults, isOverridden: false, defaults });
  });

  /**
   * GET/PUT /api/v2/settings/mcp-network-policy — ADR-071 §2.3.1: политика
   * сетевого доступа пользовательских HTTP MCP-серверов (`allow`/`deny` +
   * список host/CIDR). Runtime-значение ({dataDir}/settings.json) приоритетнее
   * config.yaml `mcp.networkPolicy`; дефолт — deny приватных диапазонов.
   */
  app.get('/mcp-network-policy', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getMcpNetworkPolicy();
    const defaults = deps.fallbackMcpNetworkPolicy ?? DEFAULT_MCP_NETWORK_POLICY;
    return c.json({ policy: runtime ?? defaults, isOverridden: runtime !== undefined, defaults });
  });

  app.put('/mcp-network-policy', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = (body as { policy?: unknown }).policy;

    const checked = validateMcpNetworkPolicy(raw);
    if (!checked.ok) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: checked.message,
        },
      }, 400);
    }
    const policy = checked.policy;

    const previous = await deps.settingsStore.getMcpNetworkPolicy()
      ?? deps.fallbackMcpNetworkPolicy
      ?? DEFAULT_MCP_NETWORK_POLICY;
    await deps.settingsStore.setMcpNetworkPolicy(policy);
    // Live-применение политики сетевого доступа — McpManager переконфигурируется
    // без рестарта сервера.
    await deps.onMcpNetworkPolicyChange?.(policy);
    await auditPolicy(c, 'mcp', 'update', previous, policy);
    notifyMcpPolicyChanged();
    return c.json({ policy });
  });

  app.delete('/mcp-network-policy', settingsWriteGuard, async (c) => {
    const defaults = deps.fallbackMcpNetworkPolicy ?? DEFAULT_MCP_NETWORK_POLICY;
    const previous = await deps.settingsStore.getMcpNetworkPolicy() ?? defaults;
    await deps.settingsStore.clearMcpNetworkPolicy();
    await deps.onMcpNetworkPolicyChange?.(defaults);
    await auditPolicy(c, 'mcp', 'reset', previous, null);
    notifyMcpPolicyChanged();
    return c.json({ status: 'restored', policy: defaults, isOverridden: false, defaults });
  });

  /**
   * Egress-политика встроенных инструментов (`egress.tools`) и webhooks
   * (`egress.webhooks`). Runtime-значение (`settings.json`) приоритетнее
   * config.yaml; `webhooks` поддерживает `mode: 'off'` (dev), `tools` — нет.
   */
  for (const scope of ['tools', 'webhooks'] as const) {
    app.get(`/egress/${scope}`, auth.requireAuth, async (c) => {
      const runtime = await deps.settingsStore.getEgressPolicy(scope);
      const defaults = egressDefaults(scope);
      return c.json({ policy: runtime ?? defaults, isOverridden: runtime !== undefined, defaults });
    });

    app.put(`/egress/${scope}`, settingsWriteGuard, async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const raw = (body as { policy?: unknown }).policy;
      const checked = validateEgressPolicy(raw, { allowOff: scope === 'webhooks' });
      if (!checked.ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: checked.message } }, 400);
      }
      const policy = checked.policy as EgressPolicy | WebhooksEgressPolicy;
      const previous = await deps.settingsStore.getEgressPolicy(scope) ?? egressDefaults(scope);
      await deps.settingsStore.setEgressPolicy(scope, policy);
      await deps.onEgressChange?.(scope, policy);
      await auditPolicy(c, scope, 'update', previous, policy);
      return c.json({ policy });
    });

    app.delete(`/egress/${scope}`, settingsWriteGuard, async (c) => {
      const defaults = egressDefaults(scope);
      const previous = await deps.settingsStore.getEgressPolicy(scope) ?? defaults;
      await deps.settingsStore.clearEgressPolicy(scope);
      await deps.onEgressChange?.(scope, defaults);
      await auditPolicy(c, scope, 'reset', previous, null);
      return c.json({ status: 'restored', policy: defaults, isOverridden: false, defaults });
    });
  }

  /**
   * `POST /egress/check` — offline-проверка URL по политике: разбор URL + DNS +
   * сверка. **Никакого HTTP-запроса** (защита самого эндпоинта от SSRF-зонда).
   */
  app.post('/egress/check', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const scope = (body as { scope?: unknown }).scope;
    const url = (body as { url?: unknown }).url;
    if (scope !== 'tools' && scope !== 'webhooks' && scope !== 'mcp') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'scope: ожидается "tools" | "webhooks" | "mcp"' } }, 400);
    }
    if (typeof url !== 'string' || !url.trim()) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'url: ожидается непустая строка' } }, 400);
    }

    // ADR-099 (D1): при прокси адресная проверка (DNS/CIDR) не выполняется —
    // админ должен видеть это в ответе (`addressChecksActive: false`).
    const proxied = shouldProxyUrl(url);
    if (scope === 'mcp') {
      const policy = await deps.settingsStore.getMcpNetworkPolicy()
        ?? deps.fallbackMcpNetworkPolicy
        ?? DEFAULT_MCP_NETWORK_POLICY;
      // ADR-099 п.15: при прокси — только hostname-правила/исключения,
      // без DNS/CIDR (формат MCP-политики совместим с egress).
      if (proxied) {
        const result = await checkEgressUrl(url, policy as EgressPolicy, { proxied: true });
        return c.json({
          allowed: result.allowed,
          ...(!result.allowed ? { reason: result.reason } : {}),
          ...(result.matchedRule ? { matchedRule: result.matchedRule } : {}),
          ...(result.addresses ? { addresses: result.addresses } : {}),
          proxied: true,
          addressChecksActive: false,
          policy,
        });
      }
      const result = await evaluateMcpNetworkAccess(url, policy, {
        resolveHost: deps.resolveHost,
      });
      return c.json({
        allowed: result.allowed,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.matchedRule ? { matchedRule: result.matchedRule } : {}),
        ...(result.addresses ? { addresses: result.addresses } : {}),
        proxied: false,
        addressChecksActive: true,
        policy,
      });
    }

    const policy = await deps.settingsStore.getEgressPolicy(scope) ?? egressDefaults(scope);
    if (scope === 'webhooks') {
      const result = await evaluateWebhookTarget(url, {
        policy: policy as WebhooksEgressPolicy,
        proxied,
        resolveHost: deps.resolveHost,
      });
      return c.json({
        allowed: result.allowed,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.matchedRule ? { matchedRule: result.matchedRule } : {}),
        ...(result.addresses ? { addresses: result.addresses } : {}),
        proxied,
        addressChecksActive: !proxied,
        policy,
      });
    }
    const result = await checkEgressUrl(url, policy as EgressPolicy, {
      proxied,
      resolveHost: deps.resolveHost,
    });
    return c.json({
      allowed: result.allowed,
      ...(!result.allowed ? { reason: result.reason } : {}),
      ...(result.matchedRule ? { matchedRule: result.matchedRule } : {}),
      ...(result.addresses ? { addresses: result.addresses } : {}),
      proxied,
      addressChecksActive: !proxied,
      policy,
    });
  });

  /**
   * ADR-099: настройки egress-прокси (runtime-override, применяется при старте).
   *
   * GET отдаёт `saved` (config ← runtime ← env), `running` (текущий dispatcher),
   * `restartRequired` (нормализованное сравнение), `password` (без значения) и
   * `defaults` (config-уровень без runtime). Секреты/userinfo не отдаются.
   */
  app.get('/proxy', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getProxySettings();
    let saved: ResolvedProxyConfig;
    let defaults: ResolvedProxyConfig;
    try {
      saved = resolveApiProxy(deps.fallbackProxy, runtime, proxyEnv, deps.dataDir);
      defaults = resolveApiProxy(deps.fallbackProxy, undefined, proxyEnv, deps.dataDir);
    } catch (err) {
      return c.json({ error: proxyValidationError(err) }, 400);
    }
    const runningConfig = runningProxyConfig();
    const running = deps.getProxyStatus ? deps.getProxyStatus() : proxyStatus(runningConfig);
    const password = await getProxyPasswordStatus(proxyEnv, deps.dataDir, deps.secrets);
    const savedStatus = await withProfilePasswords(proxyStatus(saved), proxyEnv, deps.dataDir, deps.secrets);
    const restartRequired = proxyConfigFingerprint(saved) !== proxyConfigFingerprint(runningConfig);
    return c.json({
      // Обратная совместимость: плоские поля = saved (эффективная конфигурация).
      ...savedStatus,
      saved: savedStatus,
      running,
      isOverridden: hasProxyOverride(runtime),
      defaults: proxyStatus(defaults),
      password,
      restartRequired,
    });
  });

  /**
   * ADR-099: сохранить runtime-override (без live-применения — только при старте).
   * Валидация — как у резолвера; пароль в URL запрещён (инвариант 13), при
   * `auth.username` пароль должен уже быть задан (env/файл), иначе 400.
   */
  app.put('/proxy', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = (body as { proxy?: unknown }).proxy;
    let proxy: ProxyConfig;
    try {
      proxy = validateProxyConfig(raw, proxyEnv, { dataDir: deps.dataDir });
    } catch (err) {
      return c.json({ error: proxyValidationError(err) }, 400);
    }
    const previous = await deps.settingsStore.getProxySettings();
    await deps.settingsStore.setProxySettings(proxy);
    await auditPolicy(
      c,
      'proxy',
      'update',
      sanitizeProxyForAudit(previous ?? deps.fallbackProxy),
      sanitizeProxyForAudit(proxy),
    );
    const saved = resolveApiProxy(deps.fallbackProxy, proxy, proxyEnv, deps.dataDir);
    const running = deps.getProxyStatus ? deps.getProxyStatus() : proxyStatus(runningProxyConfig());
    return c.json({ saved: proxyStatus(saved), running, restartRequired: true });
  });

  /** ADR-099: сбросить runtime-override (вернуться к config.yaml/env). */
  app.delete('/proxy', settingsWriteGuard, async (c) => {
    const previous = await deps.settingsStore.getProxySettings();
    await deps.settingsStore.clearProxySettings();
    await auditPolicy(c, 'proxy', 'reset', sanitizeProxyForAudit(previous), null);
    const defaults = resolveApiProxy(deps.fallbackProxy, undefined, proxyEnv, deps.dataDir);
    const saved = resolveApiProxy(deps.fallbackProxy, undefined, proxyEnv, deps.dataDir);
    const running = deps.getProxyStatus ? deps.getProxyStatus() : proxyStatus(runningProxyConfig());
    return c.json({
      status: 'restored',
      saved: proxyStatus(saved),
      defaults: proxyStatus(defaults),
      running,
      restartRequired: proxyConfigFingerprint(saved) !== proxyConfigFingerprint(runningProxyConfig()),
    });
  });

  /**
   * ADR-099: пароль Basic-аутентификации прокси — только файл
   * `{dataDir}/secrets/proxy-password` (0600/0700, атомарно). Значение никогда
   * не возвращается, не логируется и не пишется в аудит.
   */
  app.put('/proxy/password', settingsWriteGuard, async (c) => {
    if (proxyEnv[PROXY_PASSWORD_ENV] !== undefined && proxyEnv[PROXY_PASSWORD_ENV] !== '') {
      return c.json({
        error: {
          code: 'CONFLICT',
          message: `${PROXY_PASSWORD_ENV} задан в окружении — пароль прокси управляется деплоем (UI не может его изменить)`,
        },
      }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    const password = (body as { password?: unknown }).password;
    if (typeof password !== 'string' || password.trim() === '') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'password: ожидается непустая строка' } }, 400);
    }
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — файл пароля недоступен' } }, 500);
    }
    const before = await getProxyPasswordStatus(proxyEnv, deps.dataDir, deps.secrets);
    // PROP-145 (фаза 5c): vault — источник истины, файл — материализация.
    await writeProxyPasswordFile(deps.dataDir, password, deps.secrets);
    const after = await getProxyPasswordStatus(proxyEnv, deps.dataDir, deps.secrets);
    await auditPolicy(c, 'proxy', 'update', { password: before }, { password: after });
    return c.json({ password: after });
  });

  app.delete('/proxy/password', settingsWriteGuard, async (c) => {
    if (proxyEnv[PROXY_PASSWORD_ENV] !== undefined && proxyEnv[PROXY_PASSWORD_ENV] !== '') {
      return c.json({
        error: {
          code: 'CONFLICT',
          message: `${PROXY_PASSWORD_ENV} задан в окружении — пароль прокси управляется деплоем (UI не может его удалить)`,
        },
      }, 409);
    }
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — файл пароля недоступен' } }, 500);
    }
    const before = await getProxyPasswordStatus(proxyEnv, deps.dataDir, deps.secrets);
    await removeProxyPasswordFile(deps.dataDir, deps.secrets);
    const after = await getProxyPasswordStatus(proxyEnv, deps.dataDir, deps.secrets);
    await auditPolicy(c, 'proxy', 'reset', { password: before }, { password: after });
    return c.json({ password: after });
  });

  /**
   * ADR-099: пароль профиля прокси. Профиль должен существовать в **saved**
   * конфигурации; env-пароль профиля (`SYNTH_PROXY_PASSWORD` для `default`,
   * `SYNTH_PROXY_<NAME>_PASSWORD` для остальных) приоритетнее файла и даёт 409.
   * Значение никогда не возвращается/не логируется; аудит — только статус.
   */
  app.put('/proxy/profiles/:name/password', settingsWriteGuard, async (c) => {
    const name = c.req.param('name');
    const found = await savedProfileOf(name);
    if ('error' in found) return c.json({ error: found.error }, found.error.status);
    const envKey = proxyProfilePasswordEnv(name);
    if (proxyEnv[envKey] !== undefined && proxyEnv[envKey] !== '') {
      return c.json({
        error: {
          code: 'CONFLICT',
          message: `${envKey} задан в окружении — пароль профиля "${name}" управляется деплоем (UI не может его изменить)`,
        },
      }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    const password = (body as { password?: unknown }).password;
    if (typeof password !== 'string' || password.trim() === '') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'password: ожидается непустая строка' } }, 400);
    }
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — файл пароля недоступен' } }, 500);
    }
    const before = await getProxyProfilePasswordStatus(proxyEnv, deps.dataDir, name, deps.secrets);
    await writeProxyProfilePasswordFile(deps.dataDir, name, password, deps.secrets);
    const after = await getProxyProfilePasswordStatus(proxyEnv, deps.dataDir, name, deps.secrets);
    await auditPolicy(c, 'proxy', 'update', { profile: name, password: before }, { profile: name, password: after });
    return c.json({ password: after });
  });

  app.delete('/proxy/profiles/:name/password', settingsWriteGuard, async (c) => {
    const name = c.req.param('name');
    const found = await savedProfileOf(name);
    if ('error' in found) return c.json({ error: found.error }, found.error.status);
    const envKey = proxyProfilePasswordEnv(name);
    if (proxyEnv[envKey] !== undefined && proxyEnv[envKey] !== '') {
      return c.json({
        error: {
          code: 'CONFLICT',
          message: `${envKey} задан в окружении — пароль профиля "${name}" управляется деплоем (UI не может его удалить)`,
        },
      }, 409);
    }
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — файл пароля недоступен' } }, 500);
    }
    const before = await getProxyProfilePasswordStatus(proxyEnv, deps.dataDir, name, deps.secrets);
    await removeProxyProfilePasswordFile(deps.dataDir, name, deps.secrets);
    const after = await getProxyProfilePasswordStatus(proxyEnv, deps.dataDir, name, deps.secrets);
    await auditPolicy(c, 'proxy', 'reset', { profile: name, password: before }, { profile: name, password: after });
    return c.json({ password: after });
  });

  /** Ответ TLS-мутаций: сохранённый статус (без PEM/ключей) + рестарт. */
  const proxyTlsResponse = async (): Promise<{ status: EgressProxyStatusWithPasswords; restartRequired: true }> => {
    const saved = await savedProxyConfig();
    return {
      status: await withProfilePasswords(proxyStatus(saved), proxyEnv, deps.dataDir, deps.secrets),
      restartRequired: true,
    };
  };

  /**
   * ADR-099: CA-бандл TLS/mTLS **к прокси** для профиля.
   * `PUT` — валидировать (`validateCaPem`) и записать `{dataDir}/secrets/proxy/<name>/ca.pem`
   * (0600/0700, атомарно), обновить только `tls.caFile` в saved runtime-конфиге.
   * Для synthetic legacy-default (`profiles` отсутствуют) — top-level `proxy.tls`.
   */
  app.put('/proxy/profiles/:name/tls/ca', settingsWriteGuard, async (c) => {
    const name = c.req.param('name');
    const found = await savedProfileOf(name);
    if ('error' in found) return c.json({ error: found.error }, found.error.status);
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — TLS-материалы недоступны' } }, 500);
    }
    const body = await c.req.json().catch(() => ({}));
    const pem = (body as { pem?: unknown }).pem;
    if (typeof pem !== 'string' || pem.trim() === '') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'pem: ожидается непустой PEM-бандл (1+ сертификатов)' } }, 400);
    }
    try {
      validateCaPem(pem);
    } catch (err) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) } }, 400);
    }
    const before = await rawProxyBase();
    const next = structuredClone(before);
    const caFile = proxyProfileTlsFilePath(deps.dataDir, name, 'ca');
    mutateProfileTls(next, found.profile, (tls) => {
      tls.caFile = caFile;
      delete tls.caPem;
    });
    await writeProxyProfileTlsFile(deps.dataDir, name, 'ca', pem);
    const invalid = await validateProxyNext(next);
    if (invalid) return c.json({ error: { code: 'VALIDATION_ERROR', message: invalid } }, 400);
    await deps.settingsStore.setProxySettings(next);
    await auditPolicy(c, 'proxy', 'update', sanitizeProxyForAudit(before), sanitizeProxyForAudit(next));
    return c.json(await proxyTlsResponse());
  });

  app.delete('/proxy/profiles/:name/tls/ca', settingsWriteGuard, async (c) => {
    const name = c.req.param('name');
    const found = await savedProfileOf(name);
    if ('error' in found) return c.json({ error: found.error }, found.error.status);
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — TLS-материалы недоступны' } }, 500);
    }
    const before = await rawProxyBase();
    const next = structuredClone(before);
    const managedPath = proxyProfileTlsFilePath(deps.dataDir, name, 'ca');
    const previousTls = found.profile.tls;
    mutateProfileTls(next, found.profile, (tls) => {
      delete tls.caFile;
      delete tls.caPem;
    });
    const invalid = await validateProxyNext(next);
    if (invalid) return c.json({ error: { code: 'VALIDATION_ERROR', message: invalid } }, 400);
    await removeProxyProfileTlsFile(deps.dataDir, name, 'ca', previousTls?.caFile ?? managedPath);
    await deps.settingsStore.setProxySettings(next);
    await auditPolicy(c, 'proxy', 'reset', sanitizeProxyForAudit(before), sanitizeProxyForAudit(next));
    return c.json(await proxyTlsResponse());
  });

  /** `PUT/DELETE .../tls/client` — mTLS-клиент к прокси (write-only, cert↔key). */
  app.put('/proxy/profiles/:name/tls/client', settingsWriteGuard, async (c) => {
    const name = c.req.param('name');
    const found = await savedProfileOf(name);
    if ('error' in found) return c.json({ error: found.error }, found.error.status);
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — TLS-материалы недоступны' } }, 500);
    }
    const body = await c.req.json().catch(() => ({}));
    const certPem = (body as { certPem?: unknown }).certPem;
    const keyPem = (body as { keyPem?: unknown }).keyPem;
    if (typeof certPem !== 'string' || typeof keyPem !== 'string') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'certPem и keyPem: ожидаются PEM-строки' } }, 400);
    }
    try {
      validateClientPem(certPem, keyPem);
    } catch (err) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) } }, 400);
    }
    const before = await rawProxyBase();
    const next = structuredClone(before);
    const certFile = proxyProfileTlsFilePath(deps.dataDir, name, 'clientCert');
    const keyFile = proxyProfileTlsFilePath(deps.dataDir, name, 'clientKey');
    mutateProfileTls(next, found.profile, (tls) => {
      tls.certFile = certFile;
      tls.keyFile = keyFile;
    });
    await writeProxyProfileTlsFile(deps.dataDir, name, 'clientCert', certPem);
    await writeProxyProfileTlsFile(deps.dataDir, name, 'clientKey', keyPem);
    const invalid = await validateProxyNext(next);
    if (invalid) return c.json({ error: { code: 'VALIDATION_ERROR', message: invalid } }, 400);
    await deps.settingsStore.setProxySettings(next);
    await auditPolicy(c, 'proxy', 'update', sanitizeProxyForAudit(before), sanitizeProxyForAudit(next));
    return c.json(await proxyTlsResponse());
  });

  app.delete('/proxy/profiles/:name/tls/client', settingsWriteGuard, async (c) => {
    const name = c.req.param('name');
    const found = await savedProfileOf(name);
    if ('error' in found) return c.json({ error: found.error }, found.error.status);
    if (!deps.dataDir) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'dataDir не задан — TLS-материалы недоступны' } }, 500);
    }
    const before = await rawProxyBase();
    const next = structuredClone(before);
    const previousTls = found.profile.tls;
    mutateProfileTls(next, found.profile, (tls) => {
      delete tls.certFile;
      delete tls.keyFile;
    });
    const invalid = await validateProxyNext(next);
    if (invalid) return c.json({ error: { code: 'VALIDATION_ERROR', message: invalid } }, 400);
    const certPath = proxyProfileTlsFilePath(deps.dataDir, name, 'clientCert');
    const keyPath = proxyProfileTlsFilePath(deps.dataDir, name, 'clientKey');
    await removeProxyProfileTlsFile(deps.dataDir, name, 'clientCert', previousTls?.certFile ?? certPath);
    await removeProxyProfileTlsFile(deps.dataDir, name, 'clientKey', previousTls?.keyFile ?? keyPath);
    await deps.settingsStore.setProxySettings(next);
    await auditPolicy(c, 'proxy', 'reset', sanitizeProxyForAudit(before), sanitizeProxyForAudit(next));
    return c.json(await proxyTlsResponse());
  });

  /**
   * ADR-099: проверка **только коннекта к прокси** (не к цели).
   * Без явного `url` проверяется **saved**-конфигурация (эффективная с runtime/env),
   * а не running — UI видит будущую конфигурацию после рестарта (`usingSaved:true`).
   */
  app.post('/proxy/check', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const rawUrl = (body as { url?: unknown }).url;
    if (rawUrl !== undefined && typeof rawUrl !== 'string') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'url: ожидается строка' } }, 400);
    }
    const explicitUrl = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : undefined;
    let config: ResolvedProxyConfig | undefined;
    if (!explicitUrl) {
      try {
        config = await savedProxyConfig();
      } catch (err) {
        return c.json({ error: proxyValidationError(err) }, 400);
      }
    }
    const result = deps.checkProxy
      ? await deps.checkProxy({ ...(explicitUrl ? { url: explicitUrl } : { config }) })
      : await checkProxyConnectivity({
          ...(explicitUrl ? { url: explicitUrl } : { config }),
        });
    return c.json({ ...result, usingSaved: explicitUrl === undefined });
  });

  /**
   * ADR-099: проверка **target URL** по saved-конфигурации (`POST /proxy/test`).
   * Не путать с `/proxy/check` (коннект к самому прокси).
   *
   * - URL — `http(s)` без userinfo (иначе 400);
   * - маршрут — `resolveProxyRoute` по saved (runtime/env), не running;
   * - egress-политика `egress.tools` проверяется **до** запроса; при отказе
   *   возвращается `ok:false` + `route` (запрос не выполняется);
   * - TLS к цели — bootstrap `security.tls` (CA/mTLS-профили, ADR-099);
   * - проверка — `HEAD` без редиректов и без тела; ответ redacted.
   */
  app.post('/proxy/test', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const rawUrl = (body as { url?: unknown }).url;
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'url: ожидается непустая строка' } }, 400);
    }
    let target: URL;
    try {
      target = new URL(rawUrl.trim());
    } catch {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'url: некорректный URL' } }, 400);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'url: поддерживаются только http/https' } }, 400);
    }
    if (target.username !== '' || target.password !== '') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'url: userinfo (логин/пароль) не допускается' } }, 400);
    }

    let saved: ResolvedProxyConfig;
    try {
      saved = await savedProxyConfig();
    } catch (err) {
      return c.json({ error: proxyValidationError(err) }, 400);
    }
    const restartRequired = proxyConfigFingerprint(saved) !== proxyConfigFingerprint(runningProxyConfig());
    const route = resolveProxyRoute(saved, target);
    const routeInfo = describeProxyRoute(saved, route);

    const policy = (await deps.settingsStore.getEgressPolicy('tools'))
      ?? egressDefaults('tools');
    const egress = await checkEgressUrl(target.href, policy as EgressPolicy, {
      proxied: route.action === 'proxy',
      resolveHost: deps.resolveHost,
    });
    if (!egress.allowed) {
      return c.json({
        url: target.href,
        route: routeInfo,
        ok: false,
        latencyMs: 0,
        authChallenge: 'none',
        error: egress.reason ? `egress: ${egress.reason}` : 'egress: запрос запрещён политикой',
        usingSaved: true,
        restartRequired,
      });
    }

    let tls: ReturnType<typeof buildTlsTrustProfiles>;
    try {
      const runtime = deps.dataDir ? readTlsRuntimeSettings(deps.dataDir) : undefined;
      tls = buildTlsTrustProfiles(
        { security: { tls: deps.fallbackTls } },
        proxyEnv,
        runtime,
      );
    } catch (err) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) } }, 400);
    }

    const result = await checkProxyTarget({
      url: target.href,
      config: saved,
      tls,
      timeoutMs: saved.connectTimeoutMs,
    });
    return c.json({ ...result, usingSaved: true, restartRequired });
  });

  /**
   * GET/PUT/DELETE /api/v2/settings/default-agent — агент по умолчанию
   * (админка «Агенты»): используется при создании сессии без `settings.agentRole`
   * и как `default_agent` в ответах `/api/v2/agents`. Runtime-значение
   * ({dataDir}/settings.json) приоритетнее `fallbackDefaultAgent`
   * (config.yaml), иначе — `DEFAULT_AGENT_ID` ('assistant' при первом развёртывании).
   */
  app.get('/default-agent', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getDefaultAgent();
    const fallback = deps.fallbackDefaultAgent ?? DEFAULT_AGENT_ID;
    return c.json({
      defaultAgent: runtime ?? fallback,
      isOverridden: runtime !== undefined,
      defaults: fallback,
    });
  });

  app.put('/default-agent', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = (body as { defaultAgent?: unknown }).defaultAgent;
    const defaultAgent = typeof raw === 'string' ? raw.trim() : raw;

    if (!isValidAgentId(defaultAgent)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'defaultAgent: ожидается непустой id агента (латиница, цифры, дефис, подчёркивание)',
        },
      }, 400);
    }

    await deps.settingsStore.setDefaultAgent(defaultAgent);
    await deps.onDefaultAgentChange?.(defaultAgent);
    return c.json({ defaultAgent });
  });

  app.delete('/default-agent', settingsWriteGuard, async (c) => {
    const fallback = deps.fallbackDefaultAgent ?? DEFAULT_AGENT_ID;
    await deps.settingsStore.clearDefaultAgent();
    await deps.onDefaultAgentChange?.(fallback);
    return c.json({ status: 'restored', defaultAgent: fallback, isOverridden: false, defaults: fallback });
  });

  /**
   * GET/PUT/DELETE /api/v2/settings/default-model — модель по умолчанию
   * инстанса: **явная пара** provider+model (админка «Модели»), а не «первый
   * провайдер в каталоге». Runtime-значение (`{dataDir}/settings.json`) приоритетнее
   * fallback из config.yaml (`llm.defaultProvider`/`llm.defaultModel`, только если
   * заданы оба). Используется для новых сессий (в т.ч. из внешних событий) и как
   * `isDefault`/`default_provider` в ответах `/api/v2/models`/`/api/v2/providers`.
   */
  const fallbackDefaultModel = (): DefaultModelPair | null => {
    const fallback = deps.fallbackDefaultModel;
    if (!fallback?.provider || !fallback?.model) return null;
    return { provider: fallback.provider, model: fallback.model };
  };

  app.get('/default-model', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getDefaultModel();
    return c.json({
      defaultModel: runtime ?? null,
      isOverridden: runtime !== undefined,
      defaults: fallbackDefaultModel(),
    });
  });

  app.put('/default-model', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const rawProvider = (body as { provider?: unknown }).provider;
    const rawModel = (body as { model?: unknown }).model;
    const provider = typeof rawProvider === 'string' ? rawProvider.trim() : '';
    const model = typeof rawModel === 'string' ? rawModel.trim() : '';

    if (!provider || !model) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'provider и model обязательны (непустые строки)',
        },
      }, 400);
    }

    const pair: DefaultModelPair = { provider, model };
    if (deps.validateDefaultModel) {
      const verdict = await deps.validateDefaultModel(pair);
      if (verdict !== true) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: typeof verdict === 'string'
              ? verdict
              : `провайдер "${provider}" или модель "${provider}/${model}" не найдены`,
          },
        }, 400);
      }
    }

    await deps.settingsStore.setDefaultModel(pair);
    await deps.onDefaultModelChange?.(pair);
    return c.json({ defaultModel: pair });
  });

  app.delete('/default-model', settingsWriteGuard, async (c) => {
    const fallback = fallbackDefaultModel();
    await deps.settingsStore.clearDefaultModel();
    await deps.onDefaultModelChange?.(fallback);
    return c.json({
      status: 'restored',
      defaultModel: fallback,
      isOverridden: false,
      defaults: fallback,
    });
  });

  /**
   * ADR-075: GET/PUT/DELETE /api/v2/settings/workspace-policy — политика для
   * абсолютного `project.workspace` вне `workspacesRoot` (`confirm` | `deny`).
   * Runtime-значение ({dataDir}/settings.json) приоритетнее config.yaml/env;
   * на managed-развёртывании (`workspacePolicyReadOnly: true`) — строго
   * read-only: эффективно всегда `deny` (enforcement — backend).
   */
  app.get('/workspace-policy', auth.requireAuth, async (c) => {
    const defaults = deps.fallbackWorkspaceOutsideRootPolicy ?? 'confirm';
    if (deps.workspacePolicyReadOnly) {
      // Managed: эффективная политика всегда fallback (enforcement — развёртывание).
      return c.json({ outsideRoot: defaults, isOverridden: false, defaults, readOnly: true });
    }
    const runtime = await deps.settingsStore.getWorkspacePolicy();
    return c.json({ outsideRoot: runtime ?? defaults, isOverridden: runtime !== undefined, defaults });
  });

  app.put('/workspace-policy', settingsWriteGuard, async (c) => {
    if (deps.workspacePolicyReadOnly) {
      return c.json({
        error: {
          code: 'WORKSPACE_POLICY_READ_ONLY',
          message: 'Политика путей вне корня workspace задаётся развёртыванием (managed) и не может быть изменена',
        },
      }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = workspacePolicySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'outsideRoot: ожидается "confirm" | "deny"' },
      }, 400);
    }

    await deps.settingsStore.setWorkspacePolicy(parsed.data.outsideRoot);
    // Live-применение — роуты проектов читают политику без рестарта.
    await deps.onWorkspacePolicyChange?.(parsed.data.outsideRoot);
    return c.json({ outsideRoot: parsed.data.outsideRoot });
  });

  app.delete('/workspace-policy', settingsWriteGuard, async (c) => {
    if (deps.workspacePolicyReadOnly) {
      return c.json({
        error: {
          code: 'WORKSPACE_POLICY_READ_ONLY',
          message: 'Политика путей вне корня workspace задаётся развёртыванием (managed) и не может быть изменена',
        },
      }, 403);
    }
    const defaults = deps.fallbackWorkspaceOutsideRootPolicy ?? 'confirm';
    await deps.settingsStore.clearWorkspacePolicy();
    await deps.onWorkspacePolicyChange?.(defaults);
    return c.json({ status: 'restored', outsideRoot: defaults, isOverridden: false, defaults });
  });

  /**
   * GET/PUT /api/v2/settings/tools-disabled — ADR-071 §2.6: instance-wide
   * жёсткое отключение инструментов администратором (`capabilities` + `tools`).
   * Отключённые тулы не попадают в запрос независимо от `tools.policy`;
   * `runtime`-capability (ядро сессии) неотключаема. Runtime-значение
   * ({dataDir}/settings.json) приоритетнее config.yaml `tools.disabled`.
   */
  app.get('/tools-disabled', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getToolsDisabled();
    const defaults = deps.fallbackToolsDisabled ?? { capabilities: [], tools: [] };
    return c.json({ toolsDisabled: runtime ?? defaults, isOverridden: runtime !== undefined, defaults });
  });

  app.put('/tools-disabled', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = validateToolsDisabled(
      (body as { toolsDisabled?: unknown }).toolsDisabled,
      deps.knownTools,
    );
    if (!result.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: result.message } }, 400);
    }

    await deps.settingsStore.setToolsDisabled(result.config);
    // Live-применение — оркестратор переконфигурируется без рестарта.
    await deps.onToolsDisabledChange?.(result.config);
    notifyMcpPolicyChanged();
    return c.json({ toolsDisabled: result.config });
  });

  app.delete('/tools-disabled', settingsWriteGuard, async (c) => {
    const defaults = deps.fallbackToolsDisabled ?? { capabilities: [], tools: [] };
    await deps.settingsStore.clearToolsDisabled();
    await deps.onToolsDisabledChange?.(defaults);
    notifyMcpPolicyChanged();
    return c.json({ status: 'restored', toolsDisabled: defaults, isOverridden: false, defaults });
  });

  /**
   * GET/PUT/DELETE /api/v2/settings/protected-paths — override политики защищённых
   * путей ({dataDir}/security/protected-paths.json, формат add/remove, version: 1).
   * GET — эффективная политика + системный base + признак override;
   * PUT — сохранить эффективную политику (каскад вычисляется относительно base);
   * DELETE — сбросить к системной политике.
   */
  app.get('/protected-paths', auth.requireAuth, async (c) => {
    if (!deps.protectedPathsStore) {
      return c.json({ error: { code: 'NOT_AVAILABLE', message: 'protectedPathsStore не доступен в standalone-режиме' } }, 404);
    }
    const raw = deps.protectedPathsStore.getRaw();
    return c.json({
      policy: raw.policy,
      base: raw.base,
      is_overridden: raw.isOverridden,
    });
  });

  app.put('/protected-paths', settingsWriteGuard, async (c) => {
    if (!deps.protectedPathsStore) {
      return c.json({ error: { code: 'NOT_AVAILABLE', message: 'protectedPathsStore не доступен в standalone-режиме' } }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const policy = (body as { policy?: unknown }).policy;

    // Поддерживаем два формата: эффективная политика (policy) ИЛИ сырой override (add/remove).
    if (isValidProtectedPathsPolicy(policy)) {
      const ok = await deps.protectedPathsStore.savePolicy(policy);
      if (!ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Не удалось сохранить политику защищённых путей' } }, 400);
      }
    } else if (isValidProtectedPathsOverride(body)) {
      const ok = await deps.protectedPathsStore.saveRawOverride(body as Partial<ProtectedPathsOverride>);
      if (!ok) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Не удалось сохранить override защищённых путей' } }, 400);
      }
    } else {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'ожидается { policy: { deniedPaths, deniedPrefixes, approvalPaths, deniedCommandPrefixes } } или { version, add, remove }',
        },
      }, 400);
    }

    const raw = deps.protectedPathsStore.getRaw();
    return c.json({ policy: raw.policy, base: raw.base, is_overridden: raw.isOverridden, saved: true });
  });

  app.delete('/protected-paths', settingsWriteGuard, async (c) => {
    if (!deps.protectedPathsStore) {
      return c.json({ error: { code: 'NOT_AVAILABLE', message: 'protectedPathsStore не доступен в standalone-режиме' } }, 404);
    }
    await deps.protectedPathsStore.reset();
    return c.json({ status: 'restored' });
  });

  /**
   * ADR-089: GET/PUT/DELETE /api/v2/settings/events — runtime-настройки раздела
   * «События» (мастер-выключатель, режим маршрутизации, TTL ephemeral, retention
   * журнала, белый список источников, политика неизвестного агента, per-key
   * rate limit). Runtime-значение ({dataDir}/settings.json) приоритетнее
   * config.yaml `events`; live-применение — через `onEventsChange`.
   */
  app.get('/events', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getEvents();
    const defaults = resolveEventsDefaults(deps.fallbackEvents);
    return c.json({
      events: effectiveEvents(defaults, runtime),
      defaults,
      isOverridden: hasOverride(runtime),
    });
  });

  app.put('/events', eventsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = validateEventsSettings((body as { events?: unknown }).events);
    if (!result.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: result.message } }, 400);
    }

    await deps.settingsStore.setEvents(result.value);
    const defaults = resolveEventsDefaults(deps.fallbackEvents);
    const effective = effectiveEvents(defaults, result.value);
    // Live-применение — Router/funnel/pruner переконфигурируются без рестарта.
    await deps.onEventsChange?.(effective);
    return c.json({ events: effective });
  });

  app.delete('/events', eventsWriteGuard, async (c) => {
    await deps.settingsStore.clearEvents();
    const defaults = resolveEventsDefaults(deps.fallbackEvents);
    // Пустой runtime → эффективные значения = config.yaml/defaults.
    await deps.onEventsChange?.(defaults);
    return c.json({ status: 'restored', events: defaults, isOverridden: false, defaults });
  });

  /**
   * ADR-084: GET/PUT/DELETE /api/v2/settings/decision — runtime-настройки
   * decision-слоя (мастер-выключатель, провайдер/модель, порог уверенности).
   * Runtime-значение ({dataDir}/settings.json) приоритетнее config.yaml
   * `decision`; live-применение — через `onDecisionChange` (микро-каскад,
   * роутер, события ADR-089). Транспорт задаётся типом провайдера.
   */
  app.get('/decision', auth.requireAuth, async (c) => {
    const runtime = await deps.settingsStore.getDecision();
    const defaults = resolveDecisionDefaults(deps.fallbackDecision);
    return c.json({
      decision: effectiveDecision(defaults, runtime),
      defaults,
      isOverridden: hasOverride(runtime),
    });
  });

  app.put('/decision', decisionWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = validateDecisionSettings((body as { decision?: unknown }).decision);
    if (!result.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: result.message } }, 400);
    }

    await deps.settingsStore.setDecision(result.value);
    const defaults = resolveDecisionDefaults(deps.fallbackDecision);
    const effective = effectiveDecision(defaults, result.value);
    // Live-применение — микро-каскад/роутер/события переконфигурируются без рестарта.
    await deps.onDecisionChange?.(effective);
    return c.json({ decision: effective });
  });

  app.delete('/decision', decisionWriteGuard, async (c) => {
    await deps.settingsStore.clearDecision();
    const defaults = resolveDecisionDefaults(deps.fallbackDecision);
    // Пустой runtime → эффективные значения = config.yaml/defaults.
    await deps.onDecisionChange?.(defaults);
    return c.json({ status: 'restored', decision: defaults, isOverridden: false, defaults });
  });

  /**
   * ADR-084: агрегатные метрики decision-слоя (in-memory).
   * GET — чтение снимка; DELETE — сброс накопителей (под `decisionWriteGuard`).
   * Пути не конфликтуют с `/decision` (разные полные маршруты).
   */
  app.get('/decision/metrics', auth.requireAuth, (c) => {
    return c.json({ metrics: decisionMetrics.snapshot(), ts: new Date().toISOString() });
  });

  app.delete('/decision/metrics', decisionWriteGuard, (c) => {
    decisionMetrics.reset();
    return c.json({ metrics: decisionMetrics.snapshot() });
  });

  /**
   * ADR-135: GET/PUT/DELETE /api/v2/settings/execution — runtime-каталог
   * профилей исполнения и дефолты (admin-owned).
   *
   * Секция — **параметр запуска** (инвариант 24): порты пулов и роутер
   * создаются на старте процесса, поэтому изменение каталога требует
   * рестарта — API честно отдаёт `restartRequired` (сравнение отпечатков
   * «сохранено» vs «работает»).
   *
   * Приоритет эффективного значения — **env/CLI > runtime > config.yaml**
   * (ADR-023); runtime-каталог профилей **заменяет** каталог config.yaml
   * целиком (так администратор может удалить профиль из конфига).
   *
   * Guard — `settingsWriteGuard` (managed — ADMIN, standalone — `requireAuth`).
   */
  app.get('/execution', settingsWriteGuard, async (c) => {
    const base = deps.fallbackExecution;
    const running = deps.getRunningExecution?.();
    const defaults = executionRuntimeSettingsFromResolved(base);
    const runningSnapshot = executionRuntimeSettingsFromResolved(running);
    const saved = parseExecutionRuntimeSettings(await deps.settingsStore.getExecution()) ?? null;
    const effective = effectiveExecutionSettings(base, saved, executionEnv);
    return c.json({
      saved,
      running: runningSnapshot,
      restartRequired: executionRuntimeFingerprint(effective)
        !== executionRuntimeFingerprint(runningSnapshot),
      // Аддитивно: эффективная секция «после сохранения» и config-уровень.
      effective,
      defaults,
      // Аддитивно: происхождение профилей (`config` — из config.yaml,
      // `runtime` — создан в UI). В сохраняемую схему не входит.
      profileOrigins: effectiveExecutionProfileOrigins(base, saved, executionEnv),
      isOverridden: saved !== null,
    });
  });

  app.put('/execution', settingsWriteGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const raw = executionSectionFromBody(body);
    const parsed = executionRuntimeSettingsSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `execution: невалидная секция настроек (${parsed.error.issues[0]?.message ?? 'неизвестная ошибка'})`,
        },
      }, 400);
    }
    const next = parsed.data;
    const base = deps.fallbackExecution;
    const defaults = executionRuntimeSettingsFromResolved(base);
    const validation = validateExecutionRuntimeSettings(next, base, executionEnv);
    if (!validation.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: validation.message } }, 400);
    }

    await deps.settingsStore.setExecution(next);
    // Каталог профилей изменился → `execution.updated` (инстансный канал шины).
    // Публикуем **после** записи: точка сборки ставит сюда
    // `executionChangedPublisher(eventBus)`. Меняется каталог целиком (PUT
    // присылает его полностью), поэтому `profileId` не передаём: клиент всё
    // равно перечитывает `GET /execution/profiles`.
    deps.onExecutionChanged?.({ action: 'profile.save' });
    const running = deps.getRunningExecution?.();
    const runningSnapshot = executionRuntimeSettingsFromResolved(running);
    const effective = effectiveExecutionSettings(base, next, executionEnv);
    return c.json({
      saved: next,
      running: runningSnapshot,
      restartRequired: executionRuntimeFingerprint(effective)
        !== executionRuntimeFingerprint(runningSnapshot),
      effective,
      defaults,
      profileOrigins: effectiveExecutionProfileOrigins(base, next, executionEnv),
      isOverridden: true,
    });
  });

  app.delete('/execution', settingsWriteGuard, async (c) => {
    await deps.settingsStore.clearExecution();
    // Сброс runtime-каталога → `execution.updated` с `action: 'profile.reset'`:
    // профили возвращаются к config-уровню, селекторы должны это увидеть.
    deps.onExecutionChanged?.({ action: 'profile.reset' });
    const base = deps.fallbackExecution;
    const running = deps.getRunningExecution?.();
    const runningSnapshot = executionRuntimeSettingsFromResolved(running);
    const effective = effectiveExecutionSettings(base, null, executionEnv);
    return c.json({
      saved: null,
      running: runningSnapshot,
      restartRequired: executionRuntimeFingerprint(effective)
        !== executionRuntimeFingerprint(runningSnapshot),
      effective,
      defaults: executionRuntimeSettingsFromResolved(base),
      profileOrigins: effectiveExecutionProfileOrigins(base, null, executionEnv),
      isOverridden: false,
    });
  });

  // ADR-099: настройки доверия TLS/CA (bootstrap, применяются при старте).
  // GET — `requireAuth`, мутации — общий `settingsWriteGuard` (managed — ADMIN).
  app.route('/tls', createTlsSettingsRoutes(
    auth,
    {
      dataDir: deps.dataDir,
      env: proxyEnv,
      fallbackTls: deps.fallbackTls,
      securityAudit: deps.securityAudit,
      resolveActor: deps.resolveActor,
    },
    { writeGuard: settingsWriteGuard },
  ));

  return app;
}
