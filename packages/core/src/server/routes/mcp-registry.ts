import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import type { McpServerConfig, McpNetworkPolicy, McpRegistryEntry, McpRegistryOrigin, McpVaultSecretRef, User } from '@itphx/synth-shared';
import {
  generateId,
  nowISO,
  sessionMcpScopeSchema,
  hasServiceScope,
  findForbiddenMcpSecretHeaders,
  mcpSecretHeaderErrorMessage,
  mcpSecretKindUnsupportedMessage,
  mcpSecretNotFoundMessage,
  mcpSecretForbiddenMessage,
  mcpSecretScopeMismatchMessage,
  findRedactedMcpEnvKeys,
  redactMcpServerConfigSecrets,
  resolveMcpServerConfigEnvMasks,
  MCP_ENV_SECRET_DUPLICATE,
  MCP_ENV_SECRET_EMPTY,
  MCP_ENV_SECRET_NOT_ALLOWED,
  MCP_REMOTE_MODES,
  MCP_REGISTRY_ORIGINS,
  MCP_PROJECT_STDIO_FORBIDDEN,
  MCP_SECRET_HEADER_ERROR_CODE,
  MCP_SECRET_NOT_FOUND,
  MCP_SECRET_SCOPE_REQUIRED,
} from '@itphx/synth-shared';
import { mcpServerConfigSchema } from '@itphx/synth-shared/config';
import type { McpManager } from '../../engine/mcp/index.js';
import type { ToolRegistry } from '../../engine/tools/index.js';
import { evaluateMcpNetworkAccess } from '../../engine/mcp/network-policy.js';
import { syncMcpManagerFromRegistry } from '../../engine/mcp/manager-sync.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { ExternalCredentialRepository } from '../../storage/ports/external-credential-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { McpRegistryValidationError } from '../../storage/mcp-registry-store.js';
import { createCredentialBindGuard } from '../credential-bind-guard.js';
import { createMcpSecretGuard, type McpSecretViolation } from '../mcp-secret-guard.js';
// PROP-145 (фаза 5d): сужающий слой Authority-слоя для решений `canUseSecret`.
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
// PROP-145 (шаг 3a): ссылки, уже лежащие в записи (`auth`/`envSecrets`) —
// повторная проверка права того же секрета не требуется (общий шов с тулами).
import { collectStoredSecretRefs } from '../../engine/mcp/secret-auth.js';
import { getServiceCredential, requireScope, requireScopeOrAdminRole } from '../service-scope.js';
import { checkServiceProjectProjection } from '../service-scope.js';
import type { McpChangedHook, SessionEventPublisherLike } from '../../events/mcp-events.js';
import { findPlaintextMcpEnvKeys } from '../../maintenance/mcp-plaintext-env.js';
// PROP-154: единый шов проверки архива (409 `SESSION_ARCHIVED`/`PROJECT_ARCHIVED`).
import {
  archivedJson,
  projectArchivedErrorOf,
  sessionArchivedError,
  type ArchivedProjectSource,
} from '../archive-guard.js';

/**
 * ADR-071 §2.5: единый реестр MCP-серверов — HTTP-контур (core + managed).
 *
 * Фабрика общая для standalone (core) и managed (backend): backend передаёт
 * свои guard'ы (RBAC/service-scope) и i18n-сообщения через `opts`, core —
 * core-дефолты и русские литералы. Логика здесь одна — расхождение правил
 * между режимами невозможно (инвариант «общая логика — в core»).
 *
 * В standalone реестр — **источник истины** для конфигурации серверов
 * (паритет с managed): `config.mcp.servers` сидируются в реестр при старте
 * (`seedFromConfig`), менеджер заполняется картами реестра, а любая мутация
 * реестра перечитывает их (`syncMcpManagerFromRegistry`).
 */

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface McpRegistryRoutesAuth {
  requireAuth: Middleware;
  /**
   * Роль `ADMIN` у пользователя запроса. Не задана — определяется по
   * `user.roles` (локальный пользователь standalone — `ADMIN`).
   */
  isAdmin?: (c: Context) => boolean;
}

/** Локализуемые сообщения: backend передаёт `t()`, core — русские литералы. */
export interface McpRegistryRouteMessages {
  serverExists: (c: Context, name: string) => string;
  serverExistsInRegistry: (c: Context, name: string) => string;
  serverNotFound: (c: Context, name: string) => string;
  serverNotConfigured: (c: Context, name: string) => string;
  entryNotFound: (c: Context, id: string) => string;
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  credentialNotFound: (c: Context) => string;
  stdioAdminOnlyAdd: (c: Context) => string;
  stdioAdminOnlyUpdate: (c: Context) => string;
  updateForbidden: (c: Context) => string;
  deleteForbidden: (c: Context) => string;
  /** PROP-146: не-админу нужен проектный контекст (`projectId`). */
  projectScopeRequired: (c: Context) => string;
  /** PROP-146: `stdio`-сервер в проекте запрещён (запуск процесса). */
  projectStdioForbidden: (c: Context) => string;
  /** PROP-146: instance-запись создаёт только ADMIN (или installer-ключ). */
  instanceAdminOnly: (c: Context) => string;
  networkPolicyViolation: (c: Context, reason?: string) => string;
  managerNotConfigured: (c: Context) => string;
  /** Секрет `config.env` в выдаче — маска; создать запись с маской нельзя. */
  maskedEnvOnCreate: (c: Context, keys: string[]) => string;
  /** Маска в `config.env` для ключа, которого нет в сохранённом конфиге. */
  maskedEnvUnknownKey: (c: Context, keys: string[]) => string;
  /** PROP-145: секрет vault, на который ссылается запись, не найден. */
  secretNotFound: (c: Context, secretId: string) => string;
  /** PROP-145: права использовать секрет нет (нет гранта, истёк, отозван). */
  secretForbidden: (c: Context, reason: string) => string;
  /** PROP-145: скоуп секрета не совпадает со скоупом записи. */
  secretScopeMismatch: (c: Context) => string;
  /** PROP-145: вид секрета не подставляется в транспорт (`hash`/`oauth2`/`dsn`). */
  secretKindUnsupported: (c: Context, kind: string) => string;
  /** PROP-145 (шаг 3a): миграция `env` → vault без порта секретов невозможна. */
  vaultUnavailable: (c: Context) => string;
}

const DEFAULT_MESSAGES: McpRegistryRouteMessages = {
  serverExists: (_c, name) => `Сервер "${name}" уже существует`,
  serverExistsInRegistry: (_c, name) => `Сервер "${name}" уже существует в реестре`,
  serverNotFound: (_c, name) => `Сервер "${name}" не найден`,
  serverNotConfigured: (_c, name) => `Сервер "${name}" не настроен`,
  entryNotFound: (_c, id) => `Запись "${id}" не найдена`,
  sessionNotFound: () => 'Сессия не найдена',
  forbidden: () => 'Недостаточно прав',
  credentialNotFound: () => 'Внешний доступ не найден',
  stdioAdminOnlyAdd: () => 'stdio-серверы может добавлять только ADMIN',
  stdioAdminOnlyUpdate: () => 'stdio-серверы может изменять только ADMIN',
  updateForbidden: () =>
    'Обновлять instance-запись может только ADMIN, проектную — участник с правом редактирования проекта (PROP-146)',
  deleteForbidden: () =>
    'Удалять instance-запись может только ADMIN, проектную — участник с правом редактирования проекта (PROP-146)',
  projectScopeRequired: () =>
    'Для MCP-сервера в проекте нужен projectId (PROP-146): укажите проект или обратитесь к ADMIN',
  projectStdioForbidden: () =>
    'stdio-сервер в проекте запрещён: запуск процесса — произвольный код на инстансе (PROP-146)',
  instanceAdminOnly: () => 'Общую (instance) запись реестра MCP создаёт только ADMIN (PROP-146)',
  networkPolicyViolation: (_c, reason) => reason ?? 'Адрес запрещён сетевой политикой',
  managerNotConfigured: () => 'McpManager не настроен',
  maskedEnvOnCreate: (_c, keys) =>
    `Значения env (${keys.join(', ')}) — маска выдачи, а не секрет: при создании записи укажите реальное значение`,
  maskedEnvUnknownKey: (_c, keys) =>
    `Значения env (${keys.join(', ')}) — маска выдачи: в сохранённом конфиге таких ключей нет, укажите реальное значение`,
  secretNotFound: (_c, secretId) => mcpSecretNotFoundMessage(secretId),
  secretForbidden: (_c, reason) => mcpSecretForbiddenMessage(reason),
  secretScopeMismatch: () => mcpSecretScopeMismatchMessage(),
  secretKindUnsupported: (_c, kind) => mcpSecretKindUnsupportedMessage(kind),
  vaultUnavailable: () =>
    'Слой секретов (vault) недоступен: перенести env в vault нельзя (PROP-145)',
};

export interface McpRegistryRoutesOptions {
  /** ADR-071 §2.5: единый реестр MCP-серверов (источник истины). */
  registry: McpRegistryRepository;
  /** ADR-071 §2.3.1: политика сетевого доступа HTTP-серверов. */
  networkPolicy?: McpNetworkPolicy;
  /**
   * ADR-071 §2.3.1: динамический источник политики (runtime-настройка из админки).
   * Приоритетнее статической `networkPolicy`; читается на каждый запрос.
   */
  getNetworkPolicy?: () => Promise<McpNetworkPolicy | undefined>;
  /**
   * ADR-105 (Ф3): порт слоя внешних доступов — право привязать доступ
   * к коннектору проверяется на границе (инвариант 16). Не задан — привязка
   * запрещена (fail-closed).
   */
  credentials?: ExternalCredentialRepository;
  /**
   * PROP-145 (шаг 2a): порт секретов (vault) — право использовать секрет, на
   * который ссылается запись (`auth.kind: 'secret'`), проверяется на границе
   * швом `canUseSecret`. Не задан — запись со ссылкой на секрет не создаётся
   * (fail-closed).
   */
  secrets?: VaultSecretRepository;
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority-слоя (ADR-106) для решений
   * `canUseSecret` по цели `secret`. Не задан/слой выключен — решение остаётся
   * базовым.
   */
  authority?: SecretUseAuthorityGate;
  /**
   * PROP-145 (шаг 3a): журнал security-аудита для миграции plaintext
   * `config.env` в vault (`scope:'vault'` — созданный секрет, `scope:'mcp'` —
   * правка записи). Не задан — миграция идёт без записей в журнал (best-effort,
   * как и аудит секретов).
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * ADR-105 (Ф3): право участника проекта **изменять содержимое** проекта
   * (`OWNER`/`EDITOR`, а также `LEAD`/`ADMIN`) — для доступа уровня проекта
   * и для **проектных записей реестра** (PROP-146).
   *
   * Не задан — право не сужается (standalone: единственный пользователь
   * инстанса, ADR-079); managed всегда передаёт RBAC-проверку. Для слоя
   * привязки внешних доступов (ADR-105) fail-closed сохраняется отдельно —
   * там опция передаётся явно.
   */
  canEditProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /**
   * PROP-154: порт проектов (только `archivedAt`) — проверка архива для
   * session/project-скоупов. Фабрика не работает с проектами напрямую, поэтому
   * загрузчик передаёт точка сборки (core/backend). Не задан — проектной
   * проверки нет (тесты/сторонние потребители).
   */
  projectStore?: ArchivedProjectSource;
  /**
   * PROP-146: право **чтения** проекта — видимость проектных записей реестра
   * (`GET /registry`, `/servers*`). Не задан — не сужается (standalone, как у
   * `canEditProject`); managed передаёт проверку из `createProjectAccess`.
   *
   * Право чтения **не** даёт права менять запись (инвариант 21).
   */
  canReadProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /** Guard «только ADMIN» (`POST /servers`). Core-дефолт — проверка роли. */
  requireAdmin?: Middleware;
  /**
   * Guard «ADMIN или scope `addons:install`» (`PUT/DELETE /servers/:name`,
   * `POST /servers/:name/test`). Core-дефолт — `requireScopeOrAdminRole`.
   */
  requireAdminOrScope?: Middleware;
  /**
   * Guard «service-key → scope `addons:install`» (`POST /registry`);
   * интерактивные креды — без изменений. Core-дефолт — `requireScope`.
   */
  requireScopeForServiceKey?: Middleware;
  /** Сообщения об отказах (backend — i18n, core — русские литералы). */
  messages?: Partial<McpRegistryRouteMessages>;
  /**
   * Реестр инструментов (для `POST /servers/:name/reconnect`): с ним
   * переподключение идёт через `McpManager.refreshServer` (снять/перерегистрировать
   * MCP-тулы), без него — `disconnectServer` + `connectServer`.
   */
  toolRegistry?: ToolRegistry;
  /**
   * Реестр MCP изменился: запись добавлена (`add`), обновлена (`update`),
   * удалена (`remove`), переключён MCP-скоуп сессии (`update` со `scope:
   * 'session'`).
   *
   * Вызывается **только после успешной записи**: ответы 400/403/404/409
   * событие не порождают.
   *
   * Точка сборки прокидывает сюда `mcpChangedPublisher(eventBus)`
   * (`events/mcp-events.ts`). Не задан — фабрика работает как раньше (тесты,
   * сторонние потребители).
   */
  onMcpChanged?: McpChangedHook;
  /**
   * Шина событий для публикации в **канал сессии** (`EventBus.publish`):
   * `PUT /session/:sessionId` меняет MCP-скоуп сессии и публикует
   * `session.updated` — тот же путь, что у тула `synth_mcp_enable`
   * (`level: 'session'`), иначе открытая вкладка показывала бы старый скоуп.
   *
   * Не задана — публикации нет (тесты, сторонние потребители).
   */
  eventBus?: SessionEventPublisherLike;
}

const addServerSchema = z.object({
  name: z.string().min(1),
  config: mcpServerConfigSchema,
});

const updateServerSchema = mcpServerConfigSchema;

// ADR-071 §2.5: единый реестр MCP-серверов.
const registryAddSchema = z.object({
  name: z.string().min(1).max(200),
  config: mcpServerConfigSchema,
  /** Системный мастер-флаг (дефолт `true`). */
  enabled: z.boolean().optional(),
  enabledByDefault: z.boolean().optional(),
  /** PROP-125: режим доставки сервера в локальные сессии гибрида (дефолт `auto`). */
  remoteMode: z.enum(MCP_REMOTE_MODES).optional(),
  /**
   * PROP-146: скоуп записи. Личного `user`-скоупа больше нет: `instance` — общая
   * запись инстанса (только ADMIN/installer), `project` — запись проекта
   * (нужен `projectId` и право редактирования проекта). Не указан —
   * ADMIN/installer получают instance-запись, остальные обязаны передать проект.
   */
  origin: z.enum(MCP_REGISTRY_ORIGINS).optional(),
  /** PROP-146: проект проектной записи (для `origin:'project'` обязателен). */
  projectId: z.string().min(1).optional(),
});

const registryUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  config: mcpServerConfigSchema.optional(),
  /** Системный мастер-флаг. */
  enabled: z.boolean().optional(),
  enabledByDefault: z.boolean().optional(),
  /** PROP-125: режим доставки сервера в локальные сессии гибрида. */
  remoteMode: z.enum(MCP_REMOTE_MODES).optional(),
});

/** Роль `ADMIN` у пользователя запроса (core-дефолт проверки `isAdmin`). */
function userHasAdminRole(c: Context): boolean {
  const user = c.get('user') as { roles?: string[] } | undefined;
  return !!user && Array.isArray(user.roles) && user.roles.includes('ADMIN');
}

/**
 * Core-дефолт guard'а «только ADMIN»: нет аутентификации → 401, нет роли →
 * 403 (семантика HTTP, как у backend `requireAdmin`).
 */
const requireAdminRole: Middleware = createMiddleware(async (c, next) => {
  // `c.get` в middleware-контексте — с узким набором ключей (как в
  // `server/service-scope.ts`).
  const user = c.get('user' as never) as { roles?: string[] } | undefined;
  if (!user) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Требуется аутентификация' } }, 401);
  }
  if (!Array.isArray(user.roles) || !user.roles.includes('ADMIN')) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Недостаточно прав' } }, 403);
  }
  await next();
});

/**
 * ADR-105 (Ф3): plaintext-секрет в заголовках коннектора запрещён —
 * авторизация только через слой внешних доступов (`auth.kind='credential'`).
 *
 * Значений заголовков в тексте ошибки нет — только их имена.
 */
function secretHeaderError(
  config: McpServerConfig | undefined | null,
): { code: string; message: string } | null {
  const forbidden = findForbiddenMcpSecretHeaders(config?.headers);
  if (forbidden.length === 0) return null;
  return { code: MCP_SECRET_HEADER_ERROR_CODE, message: mcpSecretHeaderErrorMessage(forbidden) };
}

/**
 * ADR-105 (Ф3): хранилище реестра — последний ругеж запрета plaintext-секрета.
 * Ошибка валидации → 400 с тем же кодом (иначе роут отдал бы 500).
 */
function secretHeaderStoreError(err: unknown): { code: string; message: string } | null {
  if (err instanceof McpRegistryValidationError && err.code === MCP_SECRET_HEADER_ERROR_CODE) {
    return { code: err.code, message: err.message };
  }
  return null;
}

/**
 * ADR-105: конфиг MCP для выдачи наружу — значения `config.env` заменены маской.
 *
 * Хранилище и менеджер MCP внутри процесса держат **реальные** значения
 * (подключение, сид из config); маска ставится только на границе API.
 */
function redactConfig(config: McpServerConfig): McpServerConfig {
  return redactMcpServerConfigSecrets(config);
}

/**
 * PROP-145: ссылка на секрет со `scope:'project'` без `projectId` — ошибка схемы
 * (`MCP_SECRET_SCOPE_REQUIRED`). Схема несёт код в тексте issue, роут достаёт его
 * и отдаёт машинный `error.code` (а не общий `VALIDATION_ERROR`).
 *
 * PROP-145 (шаг 3a): тем же путём идут коды `envSecrets`
 * (`MCP_ENV_SECRET_DUPLICATE`/`MCP_ENV_SECRET_NOT_ALLOWED`/`MCP_ENV_SECRET_EMPTY`):
 * для оператора это разные починки, и общий `VALIDATION_ERROR` их не различает.
 */
const CONFIG_ISSUE_CODES = [
  MCP_SECRET_SCOPE_REQUIRED,
  MCP_ENV_SECRET_DUPLICATE,
  MCP_ENV_SECRET_NOT_ALLOWED,
  MCP_ENV_SECRET_EMPTY,
] as const;

function configIssueValidationError(issues: readonly { message: string }[]):
  { code: string; message: string } | null {
  for (const code of CONFIG_ISSUE_CODES) {
    const issue = issues.find((item) => item.message.includes(code));
    if (issue) return { code, message: issue.message };
  }
  return null;
}

/**
 * PROP-145: код ответа на нарушение права использования секрета.
 *
 * Не найден — 404 (существование чужого секрета не раскрываем); остальные
 * отказы — 403 с машинным кодом `MCP_SECRET_*` и причиной в `reason`.
 */
function secretViolationResponse(violation: McpSecretViolation): { status: 404 | 403; body: unknown } {
  const status: 404 | 403 = violation.code === MCP_SECRET_NOT_FOUND ? 404 : 403;
  return {
    status,
    body: {
      error: {
        code: violation.code,
        message: violation.message,
        ...(violation.reason ? { reason: violation.reason } : {}),
      },
    },
  };
}

export function createMcpRegistryRoutes(
  auth: McpRegistryRoutesAuth,
  mcpManager: McpManager | null,
  sessionManager: SessionManager | null,
  options: McpRegistryRoutesOptions,
): Hono {
  const app = new Hono();
  const registry = options.registry;
  const messages: McpRegistryRouteMessages = { ...DEFAULT_MESSAGES, ...options.messages };
  const isAdmin = auth.isAdmin ?? userHasAdminRole;
  const adminGuard = options.requireAdmin ?? requireAdminRole;
  const adminOrScopeGuard = options.requireAdminOrScope ?? requireScopeOrAdminRole('addons:install');
  const scopeForServiceKeyGuard = options.requireScopeForServiceKey ?? requireScope('addons:install');


  /**
   * `undefined` — адрес записи входит в проекцию ключа (или это не service-key);
   * без `projectId` — fail-closed для ключа с непустым `allowedProjects`.
   */
  const projectionDenied = (c: Context, projectId?: string | null): Response | undefined =>
    checkServiceProjectProjection(c, projectId ?? undefined);

  /** Адрес записи реестра: проект проектной записи либо `undefined` (инстанс). */
  const entryProjectId = (
    entryLike: Pick<McpRegistryEntry, 'origin' | 'scopeId'>,
  ): string | undefined =>
    (entryLike.origin === 'project' && entryLike.scopeId ? entryLike.scopeId : undefined);

  const resolveNetworkPolicy = async (): Promise<McpNetworkPolicy | undefined> =>
    (options.getNetworkPolicy ? await options.getNetworkPolicy() : undefined) ?? options.networkPolicy;

  /** Синхронизировать конфиг менеджера из реестра — одно чтение на все карты. */
  const syncManagerConfig = async (): Promise<void> => {
    if (!mcpManager) return;
    await syncMcpManagerFromRegistry(mcpManager, registry);
  };

  const isConnected = (name: string): boolean =>
    mcpManager?.getConfiguredServers().find((s) => s.name === name)?.connected ?? false;

  const currentUser = (c: { get(key: 'user'): unknown }): User | null =>
    (c.get('user') as User | undefined) ?? null;

  /**
   * ADR-105 (Ф3): граница проверки права привязки внешнего доступа к коннектору
   * (инвариант 16 — проверка не в обработчике, правило — в core).
   *
   * Актор — пользователь запроса (для service-key — синтетический
   * `service:<keyId>` с ролями ключа, ADR-052).
   */
  const checkCredentialBinding = createCredentialBindGuard({
    ...(options.credentials ? { credentials: options.credentials } : {}),
    resolveActor: (c) => {
      const user = currentUser(c);
      return { userId: user?.id ?? '', roles: user?.roles ?? [] };
    },
    ...(options.canEditProject ? { canEditProject: options.canEditProject } : {}),
    messages: {
      notFound: (c) => messages.credentialNotFound(c),
      forbidden: (c) => messages.forbidden(c),
    },
  });

  /**
   * PROP-145: граница проверки права использовать секрет vault, на который
   * ссылается запись (`auth.kind: 'secret'`). Правило решения — шов
   * `canUseSecret`, RBAC-резолвер проекта — тот же, что у проектных записей.
   */
  const checkSecretAccess = createMcpSecretGuard({
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.authority ? { authority: options.authority } : {}),
    registry,
    resolvePrincipal: (c) => {
      const user = currentUser(c);
      return { userId: user?.id ?? '', roles: user?.roles ?? [] };
    },
    ...(options.canEditProject ? { canEditProject: options.canEditProject } : {}),
    messages: {
      forbidden: (c, reason) => messages.secretForbidden(c, reason),
      notFound: (c, secretId) => messages.secretNotFound(c, secretId),
      scopeMismatch: (c) => messages.secretScopeMismatch(c),
      unsupported: (c, kind) => messages.secretKindUnsupported(c, kind),
    },
  });

  /**
   * ADR-052/O1: запрос от installer-service-key (scope `addons:install`).
   * Даёт scoped-ключу без роли ADMIN создавать **instance**-записи реестра
   * (общие для инстанса, а не персональные) и обновлять созданные им записи.
   */
  const isInstallerKey = (c: Context): boolean => {
    const cred = getServiceCredential(c);
    return !!cred && hasServiceScope(cred.scopes, 'addons:install');
  };

  /**
   * PROP-146: право **редактирования проекта** для проектных записей реестра.
   *
   * Не задано — не сужается (standalone: единственный пользователь инстанса,
   * ADR-079); managed передаёт `canEditProjectContent` (OWNER/EDITOR/LEAD/ADMIN).
   */
  const projectEditAllowed = async (c: Context, projectId: string): Promise<boolean> =>
    options.canEditProject ? !!(await options.canEditProject(c, projectId)) : true;

  /** PROP-146: право чтения проекта (видимость проектных записей реестра). */
  const projectReadAllowed = async (c: Context, projectId: string): Promise<boolean> =>
    options.canReadProject ? !!(await options.canReadProject(c, projectId)) : true;

  /**
   * PROP-146: видна ли запись пользователю запроса.
   *
   * `instance` — всем аутентифицированным (значения `config.env` маскируются);
   * проектная — только тем, у кого есть право чтения её проекта. Битая
   * проектная запись без `scopeId` не принадлежит ни одному проекту — её
   * видит только административный сквозной доступ.
   */
  const canSeeEntry = async (c: Context, entry: McpRegistryEntry): Promise<boolean> => {
    // ADR-052: проекция — адрес записи (её проект; у instance-записи — fail-closed).
    if (projectionDenied(c, entryProjectId(entry))) return false;
    if (entry.origin !== 'project') return true;
    if (!entry.scopeId) return isAdmin(c);
    return projectReadAllowed(c, entry.scopeId);
  };

  /** Записи реестра, видимые пользователю запроса (PROP-146). */
  const visibleEntries = async (c: Context): Promise<McpRegistryEntry[]> => {
    const visible: McpRegistryEntry[] = [];
    for (const entry of await registry.list()) {
      if (await canSeeEntry(c, entry)) visible.push(entry);
    }
    return visible;
  };

  /**
   * PROP-146: право менять/удалять запись реестра.
   *
   * - **instance**-запись — только `ADMIN` (или installer-ключ со scope
   *   `addons:install`). Автор записи права больше **не** даёт: после миграции
   *   `user` → `instance` (PROP-146) авторство legacy-записи не должно
   *   превращаться в управление общей записью инстанса — это изменение
   *   поведения относительно прежнего «автор или ADMIN»;
   * - **проектная** запись — право редактирования проекта (+ ADMIN/installer).
   */
  const canManageEntry = async (c: Context, entry: McpRegistryEntry): Promise<boolean> => {
    if (isAdmin(c) || isInstallerKey(c)) return true;
    if (entry.origin !== 'project') return false;
    if (!entry.scopeId) return false;
    return projectEditAllowed(c, entry.scopeId);
  };

  const checkNetwork = async (
    c: Context,
    config: McpServerConfig,
    origin: McpRegistryOrigin,
  ): Promise<{ code: string; message: string } | null> => {
    // ADR-071 §2.3.1: политика — для HTTP(S)/SSE-серверов, заведённых
    // пользователем (с PROP-146 — проектные записи; `checkNetwork` проектные
    // записи **не** пропускает); instance (в т.ч. приватные сети инстанса)
    // доверенные.
    if (origin === 'instance' || config.type === 'stdio' || !config.url) return null;
    const policy = await resolveNetworkPolicy();
    if (!policy) return null;
    const result = await evaluateMcpNetworkAccess(config.url, policy);
    if (result.allowed) return null;
    return {
      code: 'NETWORK_POLICY_VIOLATION',
      message: messages.networkPolicyViolation(c, result.reason),
    };
  };

  // ---------------------------------------------------------------------------
  // Legacy `/servers*` — тонкие адаптеры над единым реестром (ADR-071 §2.5).
  // Второго хранилища (config.yaml) больше нет: источник истины — реестр.
  // ---------------------------------------------------------------------------

  // --- Список настроенных серверов ---
  app.get('/servers', auth.requireAuth, async (c) => {
    // PROP-146: проектные записи — только тем, у кого есть право чтения проекта.
    const entries = await visibleEntries(c);
    const result: Record<string, { name: string; config: McpServerConfig; connected: boolean }> = {};
    for (const entry of entries) {
      result[entry.name] = {
        name: entry.name,
        config: redactConfig(entry.config),
        connected: isConnected(entry.name),
      };
    }
    return c.json(result);
  });

  // --- Добавить сервер (instance-запись; ADMIN) ---
  app.post('/servers', adminGuard, async (c) => {
    // ADR-052: instance-запись (проекта у адреса нет) — fail-closed для
    // ограниченного ключа (инвариант 21).
    const deniedProject = projectionDenied(c);
    if (deniedProject) return deniedProject;
    const body = await c.req.json();
    const parsed = addServerSchema.safeParse(body);
    if (!parsed.success) {
      // PROP-145: проектная ссылка на секрет без `projectId` — свой машинный код.
      const configError = configIssueValidationError(parsed.error.issues);
      if (configError) return c.json({ error: configError }, 400);
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }

    const { name, config } = parsed.data;
    if (await registry.getByName(name)) {
      return c.json({ error: { code: 'CONFLICT', message: messages.serverExists(c, name) } }, 409);
    }

    // ADR-105: маска в `env` — не секрет; создать запись с ней нельзя.
    const maskedEnvKeys = findRedactedMcpEnvKeys(config);
    if (maskedEnvKeys.length > 0) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: messages.maskedEnvOnCreate(c, maskedEnvKeys) },
      }, 400);
    }

    // ADR-105 (Ф3): plaintext-секрет в заголовках → 400 (не 500).
    const secretError = secretHeaderError(config);
    if (secretError) {
      return c.json({ error: secretError }, 400);
    }

    // ADR-105 (Ф3): право привязать внешний доступ к коннектору (граница).
    const bindError = await checkCredentialBinding(c, config);
    if (bindError) {
      return c.json({ error: bindError }, bindError.code === 'NOT_FOUND' ? 404 : 403);
    }

    // PROP-145: право использовать секрет vault, на который ссылается коннектор
    // (потребитель — instance-запись: она проектный секрет не получает).
    const secretAccessError = await checkSecretAccess.checkConfig(c, config, { scope: 'instance', projectId: null });
    if (secretAccessError) {
      const response = secretViolationResponse(secretAccessError);
      return c.json(response.body as Record<string, unknown>, response.status);
    }

    const networkError = await checkNetwork(c, config, 'instance');
    if (networkError) {
      return c.json({ error: networkError }, 400);
    }

    // ADMIN-роут: сервер трактуется как instance/builtin (как config.mcp.servers).
    await registry.add({ name, config, origin: 'instance', trust: 'builtin' });
    await syncManagerConfig();
    // Реестр изменился → инстансное событие `mcp.updated` (панели MCP и
    // селекторы серверов перечитывают состав без перезагрузки страницы).
    // Конфиг в событие не идёт — в нём бывают секреты (инвариант 13).
    // PROP-146: legacy-контур создаёт instance-запись — `scopeId:null`.
    options.onMcpChanged?.({ name, action: 'add', scopeId: null });

    return c.json({ name, config: redactConfig(config), connected: isConnected(name) }, 201);
  });

  // --- Получить сервер ---
  app.get('/servers/:name', auth.requireAuth, async (c) => {
    const name = c.req.param('name');
    const entry = await registry.getByName(name);
    // PROP-146: невидимая проектная запись чужого проекта — 404, а не 403:
    // существование чужого ресурса не раскрываем.
    if (!entry || !(await canSeeEntry(c, entry))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.serverNotFound(c, name) } }, 404);
    }
    return c.json({
      name: entry.name,
      config: redactConfig(entry.config),
      connected: isConnected(entry.name),
    });
  });

  // --- Обновить сервер (ADMIN или scope `addons:install`) ---
  app.put('/servers/:name', adminOrScopeGuard, async (c) => {
    const name = c.req.param('name');
    const entry = await registry.getByName(name);
    if (!entry) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.serverNotFound(c, name) } }, 404);
    }
    // ADR-052: проекция — адрес записи до её правки (instance — fail-closed для
    // ограниченного ключа).
    const deniedProject = projectionDenied(c, entryProjectId(entry));
    if (deniedProject) return deniedProject;

    const body = await c.req.json();
    const parsed = updateServerSchema.safeParse(body);
    if (!parsed.success) {
      const configError = configIssueValidationError(parsed.error.issues);
      if (configError) return c.json({ error: configError }, 400);
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }

    // ADR-105: маска в `config.env` = «оставить как было» (round-trip из UI: форма
    // шлёт конфиг, прочитанный из API, с маской вместо токена). Ключ с маской,
    // которого нет в сохранённом конфиге, — 400 (реального значения нет).
    const resolved = resolveMcpServerConfigEnvMasks(parsed.data, entry.config);
    if (resolved.unknownKeys.length > 0) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: messages.maskedEnvUnknownKey(c, resolved.unknownKeys),
        },
      }, 400);
    }
    const nextConfig = resolved.config;

    // ADR-105 (Ф3): plaintext-секрет в заголовках → 400 (не 500).
    const secretError = secretHeaderError(nextConfig);
    if (secretError) {
      return c.json({ error: secretError }, 400);
    }

    // ADR-105 (Ф3): право привязать внешний доступ к коннектору (граница).
    const bindError = await checkCredentialBinding(
      c,
      nextConfig,
      entry.config.auth?.kind === 'credential' ? entry.config.auth.credentialId : undefined,
    );
    if (bindError) {
      return c.json({ error: bindError }, bindError.code === 'NOT_FOUND' ? 404 : 403);
    }

    // PROP-145: право использовать секрет vault — потребитель — скоуп самой
    // записи (instance-запись не может сослаться на проектный секрет).
    // Ссылки, уже сохранённые в записи (`auth`/`envSecrets`), проверку не требуют:
    // право по ним проверено при первой записи (PROP-145 шаг 3a).
    const secretAccessError = await checkSecretAccess.checkConfig(
      c,
      nextConfig,
      entry.origin === 'project' && entry.scopeId
        ? { scope: 'project', projectId: entry.scopeId }
        : { scope: 'instance', projectId: null },
      collectStoredSecretRefs(entry.config),
    );
    if (secretAccessError) {
      const response = secretViolationResponse(secretAccessError);
      return c.json(response.body as Record<string, unknown>, response.status);
    }

    const networkError = await checkNetwork(c, nextConfig, entry.origin);
    if (networkError) {
      return c.json({ error: networkError }, 400);
    }

    await registry.update(entry.id, { config: nextConfig });
    await syncManagerConfig();
    // PROP-146: `scopeId` записи — клиент отличает проектную запись от
    // instance-записи того же имени (у instance-записи — `null`).
    options.onMcpChanged?.({ name: entry.name, action: 'update', scopeId: entry.scopeId });

    return c.json({ name, config: redactConfig(nextConfig), connected: isConnected(name) });
  });

  // --- Удалить сервер (ADMIN или scope `addons:install`) ---
  app.delete('/servers/:name', adminOrScopeGuard, async (c) => {
    const name = c.req.param('name');
    const entry = await registry.getByName(name);
    if (!entry) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.serverNotFound(c, name) } }, 404);
    }

    // ADR-052: проекция — адрес записи (instance — fail-closed).
    const deniedProject = projectionDenied(c, entryProjectId(entry));
    if (deniedProject) return deniedProject;

    if (mcpManager) {
      await mcpManager.disconnectServer(name);
    }
    await registry.remove(entry.id);
    await syncManagerConfig();
    // PROP-146: `scopeId` удалённой записи — `null` у instance, проект у проектной.
    options.onMcpChanged?.({ name: entry.name, action: 'remove', scopeId: entry.scopeId });

    return c.json({ success: true });
  });

  // --- Переподключить сервер без рестарта инстанса (ADMIN или scope `addons:install`) ---
  app.post('/servers/:name/reconnect', adminOrScopeGuard, async (c) => {
    const name = c.req.param('name');
    const entry = await registry.getByName(name);
    if (!entry) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.serverNotFound(c, name) } }, 404);
    }

    // ADR-052: переподключение меняет состояние MCP проекта записи — проекция.
    const deniedProject = projectionDenied(c, entryProjectId(entry));
    if (deniedProject) return deniedProject;

    if (!mcpManager) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: messages.managerNotConfigured(c) } }, 500);
    }

    try {
      if (options.toolRegistry) {
        await mcpManager.refreshServer(name, options.toolRegistry);
      } else {
        await mcpManager.disconnectServer(name);
        await mcpManager.connectServer(name);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ success: false, error: message });
    }

    const status = mcpManager.getServerStatus(name);
    const connected = status === 'connected';
    const toolCount = (mcpManager.getServerTools(name) ?? []).length;
    return c.json({ success: true, name, status, connected, toolCount });
  });

  // --- Проверить подключение (ADMIN или scope `addons:install`) ---
  app.post('/servers/:name/test', adminOrScopeGuard, async (c) => {
    const name = c.req.param('name');

    // ADR-052: проба берёт конфиг записи (в т.ч. секреты коннектора) — проекция
    // по адресу записи до подстановки конфига.
    const storedEntry = await registry.getByName(name);
    const deniedProject = projectionDenied(c, storedEntry ? entryProjectId(storedEntry) : undefined);
    if (deniedProject) return deniedProject;

    // Принимаем опциональный конфиг в теле — для теста до сохранения.
    let config: McpServerConfig | undefined;
    try {
      const body = await c.req.json();
      const bodyConfig = body?.config as McpServerConfig | undefined;
      if (bodyConfig) config = bodyConfig;
    } catch {
      // тело не JSON — используем конфиг из реестра
    }
    config ??= storedEntry?.config;

    if (!config) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.serverNotFound(c, name) } }, 404);
    }

    // ADR-105 (Ф3): probe/тест не подключается к коннектору с plaintext-секретом.
    const secretError = secretHeaderError(config);
    if (secretError) {
      return c.json({ error: secretError }, 400);
    }

    if (!mcpManager) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: messages.managerNotConfigured(c) } }, 500);
    }

    try {
      mcpManager.setConfig({ ...mcpManager.getConfig(), [name]: config });
      const tools = await mcpManager.probeServer(name);
      return c.json({ success: true, toolCount: tools.length, tools: tools.map((t) => ({ name: t.name, description: t.description })) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ success: false, error: message });
    }
  });

  // --- Список инструментов сервера ---
  app.get('/servers/:name/tools', auth.requireAuth, async (c) => {
    const name = c.req.param('name');
    const entry = await registry.getByName(name);
    // PROP-146: невидимая проектная запись чужого проекта → 404.
    if (!entry || !(await canSeeEntry(c, entry))) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.serverNotFound(c, name) } }, 404);
    }

    if (!mcpManager) {
      return c.json({ tools: [] });
    }

    const configured = mcpManager.getConfiguredServers().find((s) => s.name === name);
    if (!configured?.connected) {
      try {
        const tools = await mcpManager.probeServer(name);
        return c.json({ server: name, tools, connected: false, probed: true });
      } catch (err) {
        return c.json({ server: name, tools: [], connected: false, probed: true, error: err instanceof Error ? err.message : String(err) });
      }
    }

    const tools = mcpManager.getServerTools(name) ?? [];

    return c.json({
      server: name,
      tools,
      connected: true,
    });
  });

  // --- MCP-серверы сессии (legacy; канонический эндпоинт — /api/v2/sessions/:id/mcp) ---
  if (sessionManager) {
    /**
     * ADR-071 §2.4 / инвариант 16: доступ к MCP-скоупу сессии — **владелец
     * сессии или ADMIN** (та же политика, что у `GET/PUT /api/v2/sessions/:id/mcp`
     * в core-фабрике; LEAD и участник проекта сюда не допускаются).
     *
     * Проверка — на границе роута, до обработчика: нет сессии → 404, чужой →
     * 403. Без неё legacy-путь `/api/v2/mcp/session/:sessionId` был IDOR:
     * любой аутентифицированный читал и менял MCP-скоуп **чужой** сессии по id
     * (обнаружено переписью маршрутов `route-access-census.test.ts`).
     */
    const sessionOwnerGuard = async (c: Context, next: Next): Promise<Response | void> => {
      // ADR-148: guard'у нужны только атрибуты доступа (`ownerId`/`userId`) —
      // метаданные без истории (`getSessionMeta`).
      const session = await sessionManager.getSessionMeta(c.req.param('sessionId') ?? '');
      if (!session) {
        return c.json(
          { error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } },
          404,
        );
      }
      const user = currentUser(c);
      const ownerId = session.ownerId ?? session.userId;
      if (!user?.id || (ownerId !== user.id && !isAdmin(c))) {
        return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
      }
      await next();
    };

    /**
     * PROP-146: серверы, доступные сессии — instance-записи плюс проектные записи
     * **проекта сессии**. Записи чужого проекта не видны и не включаются
     * (раньше проверялось по всему реестру — сессия могла включить чужой сервер).
     * Сессия без проекта — только instance-записи (ADR-040).
     */
    const sessionServers = async (
      session: { projectId?: string },
    ): Promise<McpRegistryEntry[]> => {
      const projectId = session.projectId ?? null;
      return (await registry.list()).filter(
        (entry) => entry.origin !== 'project' || (projectId !== null && entry.scopeId === projectId),
      );
    };

    /** Известные серверы сессии — имена для валидации `PUT /session/:sessionId`. */
    const knownServerNames = async (
      session: { projectId?: string },
    ): Promise<Set<string>> => new Set((await sessionServers(session)).map((e) => e.name));

    app.get('/session/:sessionId', auth.requireAuth, sessionOwnerGuard, async (c) => {
      const sessionId = c.req.param('sessionId');
      // ADR-148: выдаче нужен только MCP-скоуп из `settings` — метаданные.
      const session = await sessionManager.getSessionMeta(sessionId);
      if (!session) {
        return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
      }

      const entries = await sessionServers(session);
      const allServers = entries.map((entry) => ({
        name: entry.name,
        active: (session.settings.mcpServers || []).includes(entry.name),
      }));

      return c.json({
        mcpServers: session.settings.mcpServers || [],
        mcpDisabledServers: session.settings.mcpDisabledServers || [],
        allServers,
      });
    });

    app.put('/session/:sessionId', auth.requireAuth, sessionOwnerGuard, async (c) => {
      const sessionId = c.req.param('sessionId');
      // ADR-148: смене скоупа нужны только `settings` (правка — `mutateMeta`) —
      // метаданные без истории.
      const session = await sessionManager.getSessionMeta(sessionId);
      if (!session) {
        return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
      }
      // PROP-154: архивная сессия — read-only (legacy-роут вне prefix-guard'а
      // сессий — архивная проверка на границе здесь, до `mutateMeta`).
      const archivedSession = sessionArchivedError(session);
      if (archivedSession) return archivedJson(c, archivedSession);

      const body = await c.req.json().catch(() => ({}));
      const parsed = sessionMcpScopeSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
      }

      const { mcpServers, mcpDisabledServers } = parsed.data;
      const known = await knownServerNames(session);

      for (const name of [...(mcpServers ?? []), ...(mcpDisabledServers ?? [])]) {
        if (!known.has(name)) {
          return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.serverNotConfigured(c, name) } }, 400);
        }
      }

      // Legacy-совместимость: `mcpServers` — явно включённые; `mcpDisabledServers`
      // — явные opt-out. Оба поля независимы (новый opt-out доступен и здесь).
      // Скоуп — метаданные сессии: точечная правка под локом порта; `updatedAt`
      // не двигаем — паритет с прежним `saveSession`.
      const scoped = await sessionManager.mutateMeta(sessionId, (meta) => {
        if (mcpServers !== undefined) meta.settings.mcpServers = mcpServers;
        if (mcpDisabledServers !== undefined) meta.settings.mcpDisabledServers = mcpDisabledServers;
        return meta.settings;
      }, { touchUpdatedAt: false });
      const settings = scoped.found ? scoped.value : session.settings;

      // Сессионный MCP-скоуп изменился → `session.updated` в канал **этой**
      // сессии: тот же путь публикации, что у тула `synth_mcp_enable`
      // (`level: 'session'`, `engine/tools/instance-mcp.ts`) — иначе открытая
      // вкладка MCP показывала бы старый скоуп до перезагрузки страницы.
      // `updatedAt` берём из точечной правки: `touchUpdatedAt: false` его не
      // двигает, событие несёт фактическое значение.
      if (scoped.found) {
        options.eventBus?.publish(sessionId, 'session.updated', {
          session_id: sessionId,
          settings,
          updated_at: scoped.session.updatedAt,
        });
        // Плюс инстансное `mcp.updated` со `scope: 'session'`: панели MCP
        // перечитывают состав и видят, что смена пришла из уровневой операции.
        // Имя сервера не передаём — роут меняет набор целиком.
        options.onMcpChanged?.({ action: 'update', scope: 'session', sessionId });
      }

      const entries = await sessionServers(session);
      return c.json({
        mcpServers: settings.mcpServers || [],
        mcpDisabledServers: settings.mcpDisabledServers || [],
        allServers: entries.map((entry) => ({
          name: entry.name,
          active: (settings.mcpServers || []).includes(entry.name),
        })),
      });
    });
  }
  // --- Единый реестр MCP-серверов (ADR-071 §2.5) ---

  // Список записей реестра (auth).
  app.get('/registry', auth.requireAuth, async (c) => {
    // PROP-146: проектные записи — только участникам проекта (чтение).
    const entries = await visibleEntries(c);
    // ADR-105: значения `config.env` наружу не отдаются — в stdio-серверах там
    // лежат токены.
    return c.json({
      entries: entries.map((entry) => ({ ...entry, config: redactConfig(entry.config) })),
    });
  });

  // Добавить запись (auth). PROP-146: скоуп записи — либо `project` (право
  // редактирования проекта, нужен `projectId`), либо `instance` (только ADMIN или
  // installer-ключ со scope `addons:install`, ADR-052/O1). Обычный пользователь
  // больше **не** заводит общую запись инстанса — это и был дефект доступа.
  app.post('/registry', auth.requireAuth, scopeForServiceKeyGuard, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = registryAddSchema.safeParse(body);
    if (!parsed.success) {
      // PROP-145: проектная ссылка на секрет без `projectId` — свой машинный код.
      const configError = configIssueValidationError(parsed.error.issues);
      if (configError) return c.json({ error: configError }, 400);
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }

    const { name, config, enabled, enabledByDefault, origin, projectId, remoteMode } = parsed.data;
    const admin = isAdmin(c);

    // ADR-105: маска в `env` — не секрет; создать запись с ней нельзя.
    const maskedEnvKeys = findRedactedMcpEnvKeys(config);
    if (maskedEnvKeys.length > 0) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: messages.maskedEnvOnCreate(c, maskedEnvKeys) },
      }, 400);
    }

    // ADR-105 (Ф3): plaintext-секрет в заголовках → 400 (не 500).
    const secretError = secretHeaderError(config);
    if (secretError) {
      return c.json({ error: secretError }, 400);
    }

    // ADR-105 (Ф3): право привязать внешний доступ к коннектору (граница).
    const bindError = await checkCredentialBinding(c, config);
    if (bindError) {
      return c.json({ error: bindError }, bindError.code === 'NOT_FOUND' ? 404 : 403);
    }

    // ADR-052/O1: installer-ключ (scope `addons:install`) создаёт instance-записи
    // даже без роли ADMIN — это общие записи инстанса (а не персональные).
    const isInstaller = isInstallerKey(c);
    const canCreateInstance = admin || isInstaller;

    // PROP-146: `stdio` — запуск процесса (произвольный код на инстансе), поэтому
    // stdio живёт только в instance-скоупе и только у ADMIN (installer-ключ его не
    // добавляет: доверие пакету не равно доверию команде).
    if (config.type === 'stdio' && !admin) {
      if (origin === 'project') {
        return c.json({
          error: { code: MCP_PROJECT_STDIO_FORBIDDEN, message: messages.projectStdioForbidden(c) },
        }, 403);
      }
      return c.json({
        error: { code: 'FORBIDDEN', message: messages.stdioAdminOnlyAdd(c) },
      }, 403);
    }

    // PROP-146: скоуп записи. Проектный путь — явный `origin:'project'` либо
    // отсутствие instance-прав (у реестра нет проектного контекста: угадывать
    // проект нельзя, поэтому без `projectId` — 400).
    const projectRequested = origin === 'project'
      || (origin === undefined && config.type !== 'stdio' && !canCreateInstance);
    if (projectRequested) {
      if (!projectId) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: messages.projectScopeRequired(c) },
        }, 400);
      }
      // PROP-146: `stdio` в проекте запрещён и ADMIN'у — запись принадлежит
      // проекту, а не инстансу.
      if (config.type === 'stdio') {
        return c.json({
          error: { code: MCP_PROJECT_STDIO_FORBIDDEN, message: messages.projectStdioForbidden(c) },
        }, 403);
      }
      // ADR-052: проекция — до RBAC (`projectEditAllowed`) и до записи в реестр
      // (адрес — `projectId` из тела).
      const deniedProject = projectionDenied(c, projectId);
      if (deniedProject) return deniedProject;
      // Инвариант 16: право на проект проверяется на границе записи.
      if (!(await projectEditAllowed(c, projectId))) {
        return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
      }
      // PROP-154: архив проекта — read-only (проектная запись реестра —
      // изменение содержимого проекта).
      const archivedProject = await projectArchivedErrorOf(options.projectStore, projectId);
      if (archivedProject) return archivedJson(c, archivedProject);
    } else if (!canCreateInstance) {
      // `origin:'instance'` без прав: обычный пользователь не заводит общую запись.
      return c.json({
        error: { code: 'FORBIDDEN', message: messages.instanceAdminOnly(c) },
      }, 403);
    }
    if (!projectRequested) {
      // ADR-052: instance-запись действует на весь инстанс — fail-closed для
      // ограниченного ключа (как у instance-операций vault, инвариант 21).
      const deniedProject = projectionDenied(c);
      if (deniedProject) return deniedProject;
    }
    const entryOrigin: McpRegistryOrigin = projectRequested ? 'project' : 'instance';
    const entryScopeId = projectRequested ? projectId! : null;
    const trust: 'builtin' | 'community' = entryOrigin === 'instance' ? 'builtin' : 'community';

    // PROP-145: право использовать секрет vault, на который ссылается запись.
    // Потребитель — её скоуп: instance-запись проектный секрет не получает,
    // проектная — секрет своего проекта либо instance-секрет.
    const secretUseError = await checkSecretAccess.checkConfig(
      c,
      config,
      entryOrigin === 'project'
        ? { scope: 'project', projectId: entryScopeId }
        : { scope: 'instance', projectId: null },
    );
    if (secretUseError) {
      const response = secretViolationResponse(secretUseError);
      return c.json(response.body as Record<string, unknown>, response.status);
    }

    // ADR-071 §2.3.1: сетевая политика применяется к проектным (пользовательским)
    // HTTP/SSE-записям — `checkNetwork` их не пропускает.
    const networkError = await checkNetwork(c, config, entryOrigin);
    if (networkError) {
      return c.json({ error: networkError }, 400);
    }

    if (await registry.getByName(name)) {
      return c.json({ error: { code: 'CONFLICT', message: messages.serverExistsInRegistry(c, name) } }, 409);
    }

    const user = currentUser(c);
    const author = user ? { userId: user.id, username: user.username } : null;

    let entry: McpRegistryEntry;
    try {
      entry = await registry.add({
        name,
        config,
        origin: entryOrigin,
        // PROP-146: `scopeId` — проект проектной записи (`null` у instance).
        scopeId: entryScopeId,
        trust,
        author,
        enabled,
        enabledByDefault,
        remoteMode,
      });
    } catch (err) {
      // ADR-105 (Ф3): запрет plaintext-секрета → 400, а не 500.
      const storeError = secretHeaderStoreError(err);
      if (storeError) return c.json({ error: storeError }, 400);
      throw err;
    }
    await syncManagerConfig();
    // PROP-146: в payload — скоуп созданной записи (`null` — instance,
    // `projectId` — проектная), конфига там нет (секреты, инвариант 13).
    options.onMcpChanged?.({ name: entry.name, action: 'add', scopeId: entry.scopeId });
    return c.json({ ...entry, config: redactConfig(entry.config) }, 201);
  });

  // Обновить запись (PROP-146: instance — ADMIN/installer, проектная — право
  // редактирования проекта).
  app.put('/registry/:id', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const existing = await registry.get(id);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.entryNotFound(c, id) } }, 404);
    }

    // ADR-052: проекция — адрес записи (instance — fail-closed).
    const deniedProject = projectionDenied(c, entryProjectId(existing));
    if (deniedProject) return deniedProject;

    const admin = isAdmin(c);
    // PROP-146: автор записи права больше **не** даёт — instance-запись меняет
    // только ADMIN/installer-ключ, проектную — участник с правом редактирования
    // проекта (см. `canManageEntry`). Иначе после миграции `user` → `instance`
    // автор legacy-записи управлял бы общей записью инстанса.
    if (!(await canManageEntry(c, existing))) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.updateForbidden(c) } }, 403);
    }
    // PROP-154: проектная запись архивного проекта не правится.
    const archivedProject = await projectArchivedErrorOf(options.projectStore, entryProjectId(existing));
    if (archivedProject) return archivedJson(c, archivedProject);

    const body = await c.req.json().catch(() => null);
    const parsed = registryUpdateSchema.safeParse(body);
    if (!parsed.success) {
      // PROP-145: проектная ссылка на секрет без `projectId` — свой машинный код.
      const configError = configIssueValidationError(parsed.error.issues);
      if (configError) return c.json({ error: configError }, 400);
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }

    // ADR-105: маска в `config.env` = «оставить как было» (round-trip из UI).
    // Ключ с маской, которого нет в сохранённом конфиге, — 400.
    let patch: z.infer<typeof registryUpdateSchema> = parsed.data;
    if (parsed.data.config) {
      const masked = resolveMcpServerConfigEnvMasks(parsed.data.config, existing.config);
      if (masked.unknownKeys.length > 0) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.maskedEnvUnknownKey(c, masked.unknownKeys),
          },
        }, 400);
      }
      patch = { ...parsed.data, config: masked.config };
    }

    const nextConfig = patch.config ?? existing.config;
    // PROP-146: смена транспорта на `stdio` — запуск процесса. Проектной записи
    // это запрещено всегда (машинный код), instance-записи — только ADMIN.
    if (nextConfig.type === 'stdio' && existing.origin === 'project') {
      return c.json({
        error: { code: MCP_PROJECT_STDIO_FORBIDDEN, message: messages.projectStdioForbidden(c) },
      }, 403);
    }
    if (nextConfig.type === 'stdio' && !admin) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.stdioAdminOnlyUpdate(c) } }, 403);
    }

    // ADR-105 (Ф3): plaintext-секрет в заголовках → 400 (не 500).
    const secretError = secretHeaderError(nextConfig);
    if (secretError) {
      return c.json({ error: secretError }, 400);
    }

    // ADR-105 (Ф3): право привязать внешний доступ к коннектору (граница).
    const bindError = await checkCredentialBinding(
      c,
      nextConfig,
      existing.config.auth?.kind === 'credential' ? existing.config.auth.credentialId : undefined,
    );
    if (bindError) {
      return c.json({ error: bindError }, bindError.code === 'NOT_FOUND' ? 404 : 403);
    }

    // PROP-145: право использовать секрет vault, на который ссылается запись
    // (потребитель — её скоуп; правка ссылки на другой секрет проверяется заново).
    // Уже сохранённые ссылки (`auth`/`envSecrets`) повторно не проверяются.
    const secretUseError = await checkSecretAccess.checkConfig(
      c,
      nextConfig,
      existing.origin === 'project' && existing.scopeId
        ? { scope: 'project', projectId: existing.scopeId }
        : { scope: 'instance', projectId: null },
      collectStoredSecretRefs(existing.config),
    );
    if (secretUseError) {
      const response = secretViolationResponse(secretUseError);
      return c.json(response.body as Record<string, unknown>, response.status);
    }

    const networkError = await checkNetwork(c, nextConfig, existing.origin);
    if (networkError) {
      return c.json({ error: networkError }, 400);
    }

    if (
      parsed.data.name
      && parsed.data.name !== existing.name
      && await registry.getByName(parsed.data.name)
    ) {
      return c.json({
        error: { code: 'CONFLICT', message: messages.serverExistsInRegistry(c, parsed.data.name) },
      }, 409);
    }

    let updated: McpRegistryEntry | null;
    try {
      updated = await registry.update(id, patch);
    } catch (err) {
      // ADR-105 (Ф3): запрет plaintext-секрета → 400, а не 500.
      const storeError = secretHeaderStoreError(err);
      if (storeError) return c.json({ error: storeError }, 400);
      throw err;
    }
    await syncManagerConfig();
    // `update` мог не найти запись (null) — тогда записи не было, события тоже.
    if (updated) {
      options.onMcpChanged?.({ name: updated.name, action: 'update', scopeId: updated.scopeId });
    }
    return c.json(updated ? { ...updated, config: redactConfig(updated.config) } : updated);
  });

  // Удалить запись (PROP-146: instance — ADMIN/installer, проектная — право
  // редактирования проекта; авторство прав не даёт).
  app.delete('/registry/:id', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const existing = await registry.get(id);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.entryNotFound(c, id) } }, 404);
    }

    // ADR-052: проекция — адрес записи (instance — fail-closed).
    const deniedProject = projectionDenied(c, entryProjectId(existing));
    if (deniedProject) return deniedProject;

    if (!(await canManageEntry(c, existing))) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.deleteForbidden(c) } }, 403);
    }
    // PROP-154: проектная запись архивного проекта не удаляется.
    const archivedProjectDelete = await projectArchivedErrorOf(
      options.projectStore,
      entryProjectId(existing),
    );
    if (archivedProjectDelete) return archivedJson(c, archivedProjectDelete);

    if (mcpManager) await mcpManager.disconnectServer(existing.name);
    await registry.remove(id);
    await syncManagerConfig();
    // PROP-146: `scopeId` удалённой записи (её уже нет в реестре — берём из снимка).
    options.onMcpChanged?.({ name: existing.name, action: 'remove', scopeId: existing.scopeId });
    return c.json({ success: true });
  });

  /**
   * PROP-145 (шаг 3a): **идемпотентная** серверная миграция plaintext `config.env`
   * stdio-записей в vault (ADMIN).
   *
   * Для каждого «подозрительного» ключа (`maintenance/mcp-plaintext-env.ts` — тот
   * же шов, что у проверки `synth doctor`) в **скоупе записи** создаётся секрет
   * `kind:'token'` с именем `<server>-<ключ>` в нижнем регистре (дедуп по
   * имени+скоупу: уже существующее имя — `skipped`, значение не перезаписываем),
   * значение переносится в `envSecrets`, а ключ удаляется из `env`. Запись
   * обновляется точечно (`registry.update`), менеджер перечитывается
   * (`syncManagerConfig`), изменение публикуется как `mcp.updated` (инвариант 27).
   *
   * Ответ — **без значений**: `{ migrated: [{ name, keys }], skipped: [{ name, key?, reason }] }`.
   * Идемпотентность: после переноса подозрительных ключей в `env` не остаётся,
   * поэтому повторный вызов возвращает `migrated: []`.
   *
   * Аудит: `scope:'vault'` — на каждый созданный секрет (имя/скоуп/вид, без
   * значения), `scope:'mcp'` — на правку записи реестра.
   */
  app.post('/registry/migrate-env', adminGuard, async (c) => {
    // ADR-052: миграция идёт по всему реестру (все проекты и инстанс) — адреса
    // одного проекта нет, поэтому fail-closed для ограниченного ключа.
    const deniedProject = projectionDenied(c);
    if (deniedProject) return deniedProject;
    const secrets = options.secrets;
    if (!secrets) {
      return c.json(
        { error: { code: 'VAULT_UNAVAILABLE', message: messages.vaultUnavailable(c) } },
        503,
      );
    }

    /** Запись в журнал безопасности; значений секретов в записях нет. */
    const audit = async (
      scope: 'vault' | 'mcp',
      action: 'create' | 'update',
      after: unknown,
    ): Promise<void> => {
      const sink = options.securityAudit;
      if (!sink) return;
      try {
        await sink.append({
          id: `sa_${generateId()}`,
          ts: nowISO(),
          // Миграция — системная операция ADMIN-эндпоинта: актор — запросивший.
          actor: currentUser(c)?.id ?? 'system:migration',
          scope,
          action,
          source: 'runtime',
          before: null,
          after,
          version: 1,
        });
      } catch {
        // Аудит — best-effort: запись в реестр уже произошла.
      }
    };

    const migrated: Array<{ name: string; keys: string[] }> = [];
    const skipped: Array<{ name: string; key?: string; reason: string }> = [];

    for (const entry of await registry.list()) {
      const suspicious = findPlaintextMcpEnvKeys(entry.config);
      if (suspicious.length === 0) continue;

      // `envSecrets`/`env` — атрибуты stdio: у http/sse переносить некуда.
      if (entry.config.type !== 'stdio') {
        skipped.push({ name: entry.name, reason: 'env_secrets_not_allowed' });
        continue;
      }

      const projectScoped = entry.origin === 'project' && !!entry.scopeId;
      const scopeRef = projectScoped
        ? { scope: 'project' as const, projectId: entry.scopeId! }
        : { scope: 'instance' as const, projectId: null };
      const env: Record<string, string> = { ...(entry.config.env ?? {}) };
      const envSecrets: Record<string, McpVaultSecretRef> = { ...(entry.config.envSecrets ?? {}) };
      const movedKeys: string[] = [];

      for (const key of suspicious) {
        const value = env[key];
        if (typeof value !== 'string') continue;
        // Имя секрета — `<server>-<ключ>` в нижнем регистре (PROP-145 шаг 3a).
        const secretName = `${entry.name}-${key}`.toLowerCase();
        const existing = await secrets.findByName(scopeRef, secretName);
        if (existing) {
          // Дедуп по имени+скоупу: чужое значение не перезаписываем, ключ
          // остаётся в `env` (оператор разберётся вручную).
          skipped.push({ name: entry.name, key, reason: 'name_exists' });
          continue;
        }

        try {
          const created = await secrets.create({
            name: secretName,
            description: `MCP «${entry.name}»: env ${key} (перенос PROP-145)`,
            scope: scopeRef.scope,
            ...(projectScoped ? { projectId: scopeRef.projectId } : {}),
            kind: 'token',
            value,
            createdBy: 'system:migration',
          });
          envSecrets[key] = projectScoped
            ? { secretId: created.id, scope: 'project', projectId: entry.scopeId! }
            : { secretId: created.id };
          delete env[key];
          movedKeys.push(key);
          await audit('vault', 'create', {
            op: 'create',
            name: created.name,
            kind: created.kind,
            scope: created.scope,
            projectId: created.projectId,
            createdBy: 'system:migration',
          });
        } catch (err) {
          // Дубль/невалидное значение — ключ остаётся в `env` (данные не теряем).
          const code = (err as { code?: string }).code;
          skipped.push({ name: entry.name, key, reason: code ?? 'vault_error' });
        }
      }

      if (movedKeys.length === 0) continue;

      const nextConfig: McpServerConfig = { ...entry.config, envSecrets };
      // Пустой `env` в записи не оставляем: ключей, которые были секретами,
      // там больше нет.
      if (Object.keys(env).length > 0) nextConfig.env = env;
      else delete nextConfig.env;

      await registry.update(entry.id, { config: nextConfig });
      await audit('mcp', 'update', {
        op: 'migrate-env',
        name: entry.name,
        scopeId: entry.scopeId,
        keys: movedKeys,
      });
      // Инвариант 27: правка реестра видна другим клиентам сразу.
      options.onMcpChanged?.({ name: entry.name, action: 'update', scopeId: entry.scopeId });
      migrated.push({ name: entry.name, keys: movedKeys });
    }

    if (migrated.length > 0) await syncManagerConfig();

    return c.json({ migrated, skipped });
  });

  return app;
}
