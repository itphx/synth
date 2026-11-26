/**
 * PROP-145 (шаг 2b): HTTP-контур единого слоя секретов (vault) — раздел API
 * «Секреты».
 *
 * Единая фабрика для standalone-core и managed-backend (как
 * `createMcpRegistryRoutes`/`createOAuthRoutes`): правила доступа задаются
 * опциями (`canReadProject`/`canEditProject`, `auth.isAdmin`), реализация —
 * одна, расхождение правил между режимами невозможно.
 *
 * **Значение секрета не отдаётся ни одним ответом** (PROP-145 «Метаданные
 * наружу — никогда значение»): наружу идёт `VaultSecretMeta` — необратимая
 * маска (`mask`), признаки `hasRefresh`/`revealable`, срок и вид. Значение
 * приходит только на входе (`POST /secrets`, `POST /secrets/:id/rotate`) и
 * живёт внутри слоя хранения. По той же причине в журнал безопасности
 * (`scope:'vault'`) пишутся только имя/вид/скоуп/срок и счётчики ротации.
 *
 * Роуты (все под `/api/v2/secrets`):
 *
 * | Метод  | Путь                    | Смысл                                     | Право                    |
 * |--------|-------------------------|-------------------------------------------|--------------------------|
 * | GET    | `/`                     | список метаданных (`scope`, фильтры, стр.) | instance: ADMIN/LEAD/AUDITOR; project: чтение проекта |
 * | GET    | `/status`               | счётчики, источник мастер-ключа, doctor   | ADMIN/LEAD/AUDITOR       |
 * | GET    | `/:id`                  | метаданные одной записи                   | как у списка             |
 * | GET    | `/:id/refs`             | все потребители записи (MCP, провайдеры, ключи, вебхуки, сист. токены, сессии) | как у списка |
 * | POST   | `/`                     | создание (значение на входе) → 201        | instance: ADMIN; project: право редактирования |
 * | PATCH  | `/:id`                  | метаданные (имя/описание/срок; значение — только `rotate`) | как у создания |
 * | POST   | `/:id/rotate`           | замена значения → метаданные + `rotatedAt` | как у создания           |
 * | DELETE | `/:id`                  | удаление (204); со ссылками → 409         | как у создания           |
 * | POST   | `/rotate-master-key`    | ротация мастер-ключа (`{confirm:true}`)   | только ADMIN             |
 *
 * Право проверяется **на границе** (инвариант 16, ADR-105): до чтения/записи
 * слоя хранения и до любого ответа с данными. Скоуп — часть адреса
 * (`VaultSecretScopeRef`): `project` без `project_id` → 400 `PROJECT_REQUIRED`,
 * `instance` с `project_id` → 400 `SCOPE_MISMATCH`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import {
  GlobalRole,
  VAULT_SECRET_KINDS,
  VAULT_SECRET_SCOPES,
  generateId,
  nowISO,
  resolveMcpEnvSecretRefs,
  resolveMcpSecretAuthRef,
  vaultSecretCreateSchema,
  vaultSecretRotateSchema,
  vaultSecretUpdateSchema,
} from '@itphx/synth-shared';
import type {
  SecurityAuditAction,
  SecurityAuditEntry,
  VaultSecretKind,
  VaultSecretMeta,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import { inspectVaultSecrets } from '../../maintenance/doctor.js';
import { readMasterKeyFile } from '../../security/crypto.js';
import {
  MasterKeyRotationError,
  rotateSecretsMasterKey,
  rotateStorageMasterKey,
} from '../../security/rotate.js';
import type { RotateStorageMasterKeyResult } from '../../security/rotate.js';
import type { StorageContext } from '../../storage/storage-context.js';
import {
  VaultSecretStoreError,
  type RotateVaultSecretsKeyResult,
  type VaultSecretRepository,
} from '../../storage/ports/vault-secret-repository.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type {
  WebhookRepository,
  WebhookSecretRefWriter,
} from '../../storage/ports/webhook-repository.js';
import type { JsonStoreLike } from '../../storage/json-store.js';
import type { ProviderConfig } from '@itphx/synth-shared';
// PROP-145 «Ссылки из потребителей»: обратный индекс по метаданным сессий и
// конвенция имён паролей прокси живут в своих модулях — роут только собирает.
import {
  findSessionsReferencingSecret,
  type SessionSecretRefSource,
} from '../../security/vault-refs.js';
import { proxyProfileNameFromSecretName } from '../../security/proxy-password.js';
import { paginate, parseBoundedInt } from '../pagination.js';

/** Имя инстансной записи vault с токеном `/metrics` (конвенция `metrics/token.ts`). */
const METRICS_TOKEN_SECRET_NAME = 'metrics-token';

/** Имя записи vault с токеном удалённых плагинов (`PLUGIN_TOKEN_FILE` в `engine/plugins/remote/process.ts`). */
const PLUGIN_TOKEN_SECRET_NAME = 'plugin-token';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Ссылка на секрет из потребителя (PROP-145 «Ссылки из потребителей»). */
export interface VaultSecretRefInfo {
  /**
   * Вид потребителя записи vault: `mcp` (реестр MCP), `provider` (конфиг
   * провайдера), `sshKey` (запись SSH-ключа), `webhook` (подписка вебхука),
   * `metrics`/`plugin`/`proxy` (системные токены/пароли — по конвенции имени) и
   * `session` (ссылки `obfuscationRefs`).
   */
  kind: VaultSecretRefKind;
  /**
   * Имя ресурса-потребителя: имя MCP-сервера, имя провайдера, имя SSH-ключа,
   * имя записи для `metrics`/`plugin`.
   */
  name?: string;
  /** Метка подписки webhooks (`kind: 'webhook'`). */
  label?: string;
  /** Имя профиля прокси (`kind: 'proxy'`). */
  profile?: string;
  /** Заголовок сессии (`kind: 'session'`; в UI сессии не перечисляются). */
  title?: string;
  /** Скоуп потребителя: `null` — instance-запись, иначе `projectId` (PROP-146). */
  scopeId?: string | null;
  /** Источник записи (`instance`/`project`). */
  origin?: string;
  /** id ресурса-потребителя (SSH-ключ, подписка webhook, сессия) — адрес, не секрет. */
  id?: string;
}

/** Вид потребителя записи vault в обратном индексе ссылок. */
export type VaultSecretRefKind =
  | 'mcp'
  | 'provider'
  | 'sshKey'
  | 'webhook'
  | 'metrics'
  | 'plugin'
  | 'proxy'
  | 'session';

/** Итог ротации мастер-ключа в ответе роута (счётчики vault + точки хранения). */
export interface RotateMasterKeyResponse extends RotateVaultSecretsKeyResult {
  /**
   * PROP-145: счётчики всех точек хранения (vault/SSH-ключи/внешние доступы/
   * подписки webhooks). Значений секретов нет — только числа и `supported`.
   * Задано, когда ротация шла storage-aware путём.
   */
  points?: RotateStorageMasterKeyResult['points'];
}

/** Итог проверки `GET /secrets/status` (вкладка «Управление» UI). */
export interface VaultSecretsStatus {
  /** Число записей по скоупам: instance-шард и все проектные. */
  counts: { instance: number; projects: number };
  /** Источник действующего мастер-ключа: `env` | `config` | `file` | `none`. */
  masterKeySource: string;
  /** Проверка `vault-secrets` из `maintenance/doctor` (та же, что у `synth doctor`). */
  doctor: { status: string; detail: string | null };
  /** Адреса записей с незашифрованным материалом (пусто — дефектов нет). */
  plaintextFindings: string[];
}

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface SecretsRoutesAuth {
  requireAuth: Middleware;
  /**
   * Роль `ADMIN` у пользователя запроса. Не задана — определяется по
   * `user.roles` (standalone: локальный пользователь — `ADMIN`, инвариант 19).
   */
  isAdmin?: (c: Context) => boolean;
}

/** Локализуемые сообщения (backend — `t()`, core — русские литералы). */
export interface SecretsRouteMessages {
  forbidden: (c: Context) => string;
  notFound: (c: Context, id: string) => string;
  invalidRequest: (c: Context) => string;
  /** `scope: 'project'` без `project_id`. */
  projectRequired: (c: Context) => string;
  /** `scope: 'instance'` с `project_id` (и наоборот — чужой скоуп). */
  scopeMismatch: (c: Context) => string;
  /** Имя уже занято в скоупе. */
  duplicateName: (c: Context, name: string) => string;
  /** Секрет используется потребителем — удалять нельзя. */
  inUse: (c: Context, name: string) => string;
  /** Необратимая операция без `confirm: true`. */
  confirmRequired: (c: Context) => string;
  /** Ошибка ротации мастер-ключа (значений в тексте нет). */
  rotationFailed: (c: Context, code: string) => string;
}

const DEFAULT_MESSAGES: SecretsRouteMessages = {
  forbidden: () => 'Недостаточно прав для операции с секретом',
  notFound: (_c, id) => `Секрет «${id}» не найден`,
  invalidRequest: () => 'Некорректное тело запроса',
  projectRequired: () => 'PROJECT_REQUIRED: для проектного секрета нужен project_id',
  scopeMismatch: () =>
    'SCOPE_MISMATCH: instance-секрет не привязан к проекту, проектный — требует project_id',
  duplicateName: (_c, name) => `Секрет с именем «${name}» уже есть в этом скоупе`,
  inUse: (_c, name) =>
    `Секрет «${name}» используется: сначала уберите ссылки (список — GET /api/v2/secrets/:id/refs)`,
  confirmRequired: () => 'Требуется подтверждение (confirm: true)',
  rotationFailed: (_c, code) =>
    `Ротация мастер-ключа не выполнена (${code}); значения секретов не изменены`,
};

export interface SecretsRoutesOptions {
  /**
   * PROP-145: реестр MCP — источник ссылок на секреты (`config.auth.kind:
   * 'secret'` и `config.envSecrets`). Не задан — ссылок из MCP нет.
   */
  mcpRegistry?: McpRegistryRepository;
  /**
   * PROP-145: порт SSH-ключей. Ссылка — `SSHKey.secretRef.secretId` (поле
   * видно только сырым записям: `listRaw()`, без материала в ответе).
   */
  sshKeys?: Pick<SSHKeyRepository, 'listRaw'>;
  /**
   * PROP-145: порт подписок webhooks. Ссылка — `secretRef.secretId`; читается
   * из внутренней раскладки (`listSecretPlacements`, только метаданные).
   */
  webhooks?: WebhookRepository & Partial<WebhookSecretRefWriter>;
  /**
   * Конфиг провайдеров (`providers/*.json`) — ссылка `apiKeyRef.secretId`.
   * Не задан — ссылок из провайдеров нет.
   */
  providers?: Pick<JsonStoreLike<ProviderConfig>, 'list'>;
  /**
   * Источник метаданных сессий (ссылки `obfuscationRefs`). Достаточно любого из
   * `listSessions`/`listLight` (`SessionManager` — предпочтительно).
   */
  sessions?: SessionSecretRefSource;
  /**
   * Журнал безопасности (`scope:'vault'`): каждая мутация и ротация
   * мастер-ключа. Значений секретов в записях нет. Не задан — не журналируется.
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * Право **чтения** проекта (участник/грант/`LEAD`/`ADMIN`). Не задано —
   * проектные секреты читаются только сквозным доступом (`ADMIN`/`LEAD`/`AUDITOR`).
   */
  canReadProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /**
   * Право **изменять содержимое** проекта (`OWNER`/`EDITOR`, а также
   * `LEAD`/`ADMIN`). Не задано — проектные секреты правит только `ADMIN`
   * (инвариант 21: чтение права на изменение не даёт).
   */
  canEditProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /** Каталог данных — для ротации мастер-ключа и источника ключа в `status`. */
  dataDir?: string;
  /** `security.secretKey` из config (приоритетнее файла `master.key`). */
  secretKey?: string;
  /** Окружение процесса (источник `SYNTH_SECRET_KEY` для отчёта/ротации). */
  env?: NodeJS.ProcessEnv;
  /**
   * PROP-145: собранный слой хранения — источник портов для **storage-aware**
   * ротации мастер-ключа (`rotateStorageMasterKey`): vault, SSH-ключи, внешние
   * доступы, подписки webhooks. Задан — ротация идёт через порты и работает в
   * любом backend'е (`file`/`memory`/`postgres`). Не задан — файловый путь
   * (`rotateSecretsMasterKey`) либо явный колбэк `rotateMasterKey`.
   */
  storage?: Pick<StorageContext, 'secrets' | 'sshKeys' | 'externalCredentials' | 'webhooks'>;
  /**
   * Реализация ротации мастер-ключа. По умолчанию: `storage` задан →
   * `rotateStorageMasterKey` (storage-aware), иначе `rotateSecretsMasterKey`
   * (как CLI `synth secrets rotate` в файловом контуре).
   */
  rotateMasterKey?: () => Promise<RotateMasterKeyResponse>;
  /** Актор для журнала (по умолчанию — id пользователя запроса либо `local`). */
  resolveActor?: (c: Context) => string;
  /** Сообщения об отказах (backend — i18n, core — русские литералы). */
  messages?: Partial<SecretsRouteMessages>;
  /** Размер страницы по умолчанию и потолок для `GET /secrets`. */
  defaultLimit?: number;
  maxLimit?: number;
}

/** Роли сквозного чтения vault: `ADMIN`/`LEAD`/`AUDITOR`. */
const VAULT_READER_ROLES: readonly string[] = [
  GlobalRole.ADMIN,
  GlobalRole.LEAD,
  GlobalRole.AUDITOR,
];

/** Разбор адреса скоупа из query (`scope` + `project_id`). */
type ScopeParse =
  | { ok: true; ref: VaultSecretScopeRef }
  | { ok: false; status: 400; code: string; message: string };

/**
 * Снимок метаданных для журнала (`before`/`after`): **без значения** и без
 * материала — только то, что видно в списке.
 */
function auditSnapshot(meta: VaultSecretMeta | null | undefined): unknown {
  if (!meta) return null;
  return {
    id: meta.id,
    name: meta.name,
    scope: meta.scope,
    projectId: meta.projectId,
    kind: meta.kind,
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
  };
}

/**
 * PROP-145 (шаг 2b): HTTP-контур секретов vault.
 *
 * `secrets` — порт слоя хранения (ADR-096); роутер не обращается к файлам/БД
 * напрямую (`master.key` читается только для отчёта об источнике ключа).
 */
export function createSecretsRoutes(
  auth: SecretsRoutesAuth,
  secrets: VaultSecretRepository,
  options: SecretsRoutesOptions = {},
): Hono {
  const app = new Hono();
  const messages: SecretsRouteMessages = { ...DEFAULT_MESSAGES, ...options.messages };
  const defaultLimit = options.defaultLimit ?? 100;
  const maxLimit = options.maxLimit ?? 500;

  const userRoles = (c: Context): string[] => {
    const user = c.get('user' as never) as { roles?: string[] } | undefined;
    return Array.isArray(user?.roles) ? user.roles : [];
  };
  /** `ADMIN` запроса: опция фабрики (managed RBAC) либо роль из контекста (core). */
  const isAdmin = (c: Context): boolean =>
    auth.isAdmin ? auth.isAdmin(c) : userRoles(c).includes(GlobalRole.ADMIN);
  /** Сквозное чтение vault (instance-скоуп и обзор проектных записей). */
  const isVaultReader = (c: Context): boolean =>
    isAdmin(c) || userRoles(c).some((role) => VAULT_READER_ROLES.includes(role));

  const resolveActor = (c: Context): string => {
    if (options.resolveActor) return options.resolveActor(c);
    const user = c.get('user' as never) as { id?: string } | undefined;
    return user?.id ?? 'local';
  };

  const forbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  const notFound = (c: Context, id: string) =>
    c.json({ error: { code: 'NOT_FOUND', message: messages.notFound(c, id) } }, 404);
  const invalid = (c: Context, message?: string) =>
    c.json({ error: { code: 'VALIDATION_ERROR', message: message ?? messages.invalidRequest(c) } }, 400);

  /** Разбор `scope`/`project_id`: адрес скоупа — часть границы (инвариант 16). */
  const parseScope = (c: Context): ScopeParse => {
    const rawScope = (c.req.query('scope') ?? '').trim();
    const projectId = (c.req.query('project_id') ?? '').trim();
    const scope = rawScope === '' ? 'instance' : rawScope;
    if (!(VAULT_SECRET_SCOPES as readonly string[]).includes(scope)) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: `scope: ожидается один из ${VAULT_SECRET_SCOPES.join(' | ')}`,
      };
    }
    if (scope === 'project' && projectId === '') {
      return { ok: false, status: 400, code: 'PROJECT_REQUIRED', message: messages.projectRequired(c) };
    }
    if (scope === 'instance' && projectId !== '') {
      return { ok: false, status: 400, code: 'SCOPE_MISMATCH', message: messages.scopeMismatch(c) };
    }
    return {
      ok: true,
      ref: { scope: scope as VaultSecretScopeRef['scope'], projectId: scope === 'project' ? projectId : null },
    };
  };

  const scopeError = (c: Context, parsed: Extract<ScopeParse, { ok: false }>) =>
    c.json({ error: { code: parsed.code, message: parsed.message } }, parsed.status as 400);

  /**
   * Право **читать** метаданные в скоупе: instance — только сквозное чтение
   * (`ADMIN`/`LEAD`/`AUDITOR`); project — ещё и право чтения проекта.
   */
  const canRead = async (c: Context, ref: VaultSecretScopeRef): Promise<boolean> => {
    if (isVaultReader(c)) return true;
    if (ref.scope === 'project' && ref.projectId && options.canReadProject) {
      return !!(await options.canReadProject(c, ref.projectId));
    }
    return false;
  };

  /** Право **менять** записи скоупа: instance — ADMIN; project — право редактирования. */
  const canWrite = async (c: Context, ref: VaultSecretScopeRef): Promise<boolean> => {
    if (isAdmin(c)) return true;
    if (ref.scope === 'project' && ref.projectId && options.canEditProject) {
      return !!(await options.canEditProject(c, ref.projectId));
    }
    return false;
  };

  /** Ошибка порта → HTTP-ответ (тексты порта не содержат значения секрета). */
  const storeError = (c: Context, err: unknown, fallback?: { id?: string; name?: string }): Response => {
    if (!(err instanceof VaultSecretStoreError)) throw err;
    switch (err.code) {
      case 'not_found':
        return notFound(c, fallback?.id ?? '');
      case 'duplicate_name': {
        const name = fallback?.name || extractName(err.message);
        return c.json({ error: { code: 'CONFLICT', message: messages.duplicateName(c, name) } }, 409);
      }
      case 'scope_mismatch':
        return c.json({ error: { code: 'SCOPE_MISMATCH', message: messages.scopeMismatch(c) } }, 400);
      case 'project_required':
        return c.json({ error: { code: 'PROJECT_REQUIRED', message: messages.projectRequired(c) } }, 400);
      case 'invalid':
        return invalid(c, err.message);
      case 'hash_not_revealable':
        // Значение `kind:'hash'` необратимо — раскрытия нет по конструкции.
        return invalid(c, err.message);
      default:
        // `decrypt_failed`/`encryption_unavailable`: секреты не читаются ключом
        // инстанса. Текст без значений; лечение — `synth secrets rotate`.
        return c.json({ error: { code: err.code, message: err.message } }, 500);
    }
  };

  /** Запись в журнал безопасности (`scope:'vault'`), значений нет. */
  const recordAudit = async (
    c: Context,
    action: SecurityAuditAction,
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    const sink = options.securityAudit;
    if (!sink) return;
    const entry: SecurityAuditEntry = {
      id: `sa_${generateId()}`,
      ts: nowISO(),
      actor: resolveActor(c),
      scope: 'vault',
      action,
      source: 'runtime',
      before,
      after,
      version: 1,
    };
    try {
      await sink.append(entry);
    } catch (err) {
      // Аудит — best-effort: ошибка журнала не отменяет уже выполненную мутацию.
      console.warn(
        `[secrets] аудит не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /**
   * Ссылки на секрет (PROP-145 «Ссылки из потребителей») — **все** потребители.
   *
   * Источники (каждый — только метаданные, значения не читаются):
   * - `mcp` — реестр MCP (`config.auth.kind:'secret'` и `config.envSecrets`);
   * - `provider` — конфиг провайдера (`ProviderConfig.apiKeyRef.secretId`);
   * - `sshKey` — сырые записи ключей (`SSHKey.secretRef.secretId`);
   * - `webhook` — раскладка секретов подписок (`secretRef.secretId`);
   * - `metrics`/`plugin`/`proxy` — по конвенции имени инстансной записи
   *   (`metrics-token`, `plugin-token`, `proxy-password`/`proxy-<name>-password`);
   * - `session` — ссылки `obfuscationRefs` из лёгких метаданных сессий.
   *
   * Ошибки источника **не глотаются**: «ссылок нет» разрешило бы удалить
   * используемый секрет (fail-closed — как у MCP раньше).
   */
  const collectRefs = async (meta: VaultSecretMeta): Promise<VaultSecretRefInfo[]> => {
    const refs: VaultSecretRefInfo[] = [
      ...(await collectMcpRefs(meta)),
      ...(await collectProviderRefs(meta)),
      ...(await collectSshKeyRefs(meta)),
      ...(await collectWebhookRefs(meta)),
      ...collectInstanceNameRefs(meta),
      ...(await collectSessionRefs(meta)),
    ];
    return refs;
  };

  /**
   * Ссылки из реестра MCP: `config.auth.kind === 'secret'` (секрет подставляется
   * в заголовки) либо `config.envSecrets` (переменная окружения stdio-сервера).
   * Скоуп потребителя и записи должны совпасть (PROP-145, решение 3).
   */
  const collectMcpRefs = async (meta: VaultSecretMeta): Promise<VaultSecretRefInfo[]> => {
    if (!options.mcpRegistry) return [];
    const entries = await options.mcpRegistry.list();
    const refs: VaultSecretRefInfo[] = [];
    for (const entry of entries) {
      const authRef = entry.config.auth?.kind === 'secret'
        ? resolveMcpSecretAuthRef(entry.config.auth)
        : null;
      const envRefs = resolveMcpEnvSecretRefs(entry.config.envSecrets).map((item) => item.ref);
      const matched = [authRef, ...envRefs].some((ref) => {
        if (!ref || ref.secretId !== meta.id) return false;
        if (ref.scope !== meta.scope) return false;
        if (meta.scope === 'project' && (ref.projectId ?? null) !== (meta.projectId ?? null)) return false;
        return true;
      });
      if (!matched) continue;
      refs.push({
        kind: 'mcp',
        name: entry.name,
        scopeId: entry.scopeId ?? null,
        origin: entry.origin,
      });
    }
    return refs;
  };

  /**
   * Ссылки из конфигов провайдеров: `ApiKeyRef.secretId` (ключ в vault, не в
   * файле). Провайдер — сущность инстанса, поэтому скоуп записи только `instance`.
   */
  const collectProviderRefs = async (meta: VaultSecretMeta): Promise<VaultSecretRefInfo[]> => {
    if (!options.providers || meta.scope !== 'instance') return [];
    const providers = await options.providers.list();
    const refs: VaultSecretRefInfo[] = [];
    for (const provider of providers) {
      const ref = provider.apiKeyRef;
      if (!ref || ref.scope !== 'instance' || ref.secretId !== meta.id) continue;
      refs.push({ kind: 'provider', name: provider.name, scopeId: null, origin: 'instance' });
    }
    return refs;
  };

  /**
   * Ссылки из записей SSH-ключей: `SSHKey.secretRef.secretId` (материал ключа
   * живёт в vault). Сырые записи (`listRaw`) нужны только чтобы увидеть ссылку —
   * наружу идут id/имя ключа, материал не читается.
   */
  const collectSshKeyRefs = async (meta: VaultSecretMeta): Promise<VaultSecretRefInfo[]> => {
    if (!options.sshKeys || meta.scope !== 'instance') return [];
    const keys = await options.sshKeys.listRaw();
    const refs: VaultSecretRefInfo[] = [];
    for (const key of keys) {
      const ref = key.secretRef;
      if (!ref || ref.scope !== 'instance' || ref.secretId !== meta.id) continue;
      refs.push({
        kind: 'sshKey',
        name: key.name,
        id: key.id,
        scopeId: null,
        origin: 'instance',
      });
    }
    return refs;
  };

  /**
   * Ссылки из подписок webhooks: `secretRef.secretId` (signing-секрет в vault).
   * Раскладка читается внутренней операцией хранилища (`listSecretPlacements`) —
   * публичный DTO подписки ссылку не отдаёт.
   */
  const collectWebhookRefs = async (meta: VaultSecretMeta): Promise<VaultSecretRefInfo[]> => {
    const port = options.webhooks;
    if (!port || meta.scope !== 'instance') return [];
    if (typeof port.listSecretPlacements !== 'function') return [];
    const placements = await port.listSecretPlacements();
    const refs: VaultSecretRefInfo[] = [];
    for (const placement of placements) {
      if (placement.secretId !== meta.id) continue;
      refs.push({
        kind: 'webhook',
        label: placement.label,
        id: placement.id,
        scopeId: null,
        origin: 'instance',
      });
    }
    return refs;
  };

  /**
   * Системные записи, потребитель которых известен по **конвенции имени**:
   * токен `/metrics`, токен удалённых плагинов, пароль профиля прокси
   * (у прокси в ответе — имя профиля, а не имя записи). Скоуп у всех — `instance`.
   */
  const collectInstanceNameRefs = (meta: VaultSecretMeta): VaultSecretRefInfo[] => {
    if (meta.scope !== 'instance') return [];
    const refs: VaultSecretRefInfo[] = [];
    if (meta.name === METRICS_TOKEN_SECRET_NAME) {
      refs.push({ kind: 'metrics', name: meta.name, scopeId: null, origin: 'instance' });
    }
    if (meta.name === PLUGIN_TOKEN_SECRET_NAME) {
      refs.push({ kind: 'plugin', name: meta.name, scopeId: null, origin: 'instance' });
    }
    const profile = proxyProfileNameFromSecretName(meta.name);
    if (profile !== null) {
      refs.push({ kind: 'proxy', profile, scopeId: null, origin: 'instance' });
    }
    return refs;
  };

  /**
   * Ссылки из сессий (`Session.obfuscationRefs`): по одной на сессию — с id и
   * заголовком, без значений. Архивные сессии учитываются: архив — «сессия
   * закрыта», а плейсхолдер всё ещё должен разворачиваться.
   */
  const collectSessionRefs = async (meta: VaultSecretMeta): Promise<VaultSecretRefInfo[]> => {
    if (!options.sessions) return [];
    const matches = await findSessionsReferencingSecret(options.sessions, meta.id);
    return matches.map((session) => ({
      kind: 'session' as const,
      ...(session.title !== '' ? { title: session.title, name: session.title } : {}),
      ...(session.id !== '' ? { id: session.id } : {}),
    }));
  };

  /**
   * Источник действующего мастер-ключа (как у doctor `master-key`, но без
   * значения). Приоритет: env `SYNTH_SECRET_KEY` > config `security.secretKey` >
   * файл `{dataDir}/secrets/master.key`.
   */
  const masterKeySource = async (): Promise<string> => {
    if (options.env?.SYNTH_SECRET_KEY?.trim()) return 'env';
    if (options.secretKey?.trim()) return 'config';
    if (!options.dataDir) return 'none';
    const fromFile = await readMasterKeyFile(options.dataDir).catch(() => null);
    return fromFile ? 'file' : 'none';
  };

  /**
   * Ротация всех точек мастер-ключом: storage-aware через порты (если передан
   * слой хранения) либо файловый путь CLI.
   */
  const rotateAll = async (): Promise<RotateMasterKeyResponse> => {
    if (options.rotateMasterKey) return options.rotateMasterKey();
    if (!options.dataDir) {
      throw new VaultSecretStoreError(
        'encryption_unavailable',
        'Ротация мастер-ключа недоступна: каталог данных не передан в конфигурацию роутов',
      );
    }
    if (options.storage) {
      // PROP-145: storage-aware — перешифровка через порты, поэтому backend
      // хранения не важен (раньше в БД-контуре роут отказывал 409).
      const result = await rotateStorageMasterKey({
        storage: options.storage,
        dataDir: options.dataDir,
        ...(options.secretKey !== undefined ? { secretKey: options.secretKey } : {}),
        env: options.env ?? process.env,
      });
      return { rotated: result.points.vault.rotated, skipped: result.points.vault.skipped, points: result.points };
    }
    const result = await rotateSecretsMasterKey({
      dataDir: options.dataDir,
      ...(options.secretKey !== undefined ? { secretKey: options.secretKey } : {}),
      env: options.env ?? process.env,
    });
    // `{rotated, skipped}` — сводка именно по vault (PROP-145: hash пропускается).
    return { rotated: result.vault.rotated, skipped: result.vault.skipped };
  };

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets/status — сводка для вкладки «Управление».
  // Объявлен ДО `/:id`: иначе литерал «status» перехватился бы как id записи.
  // ---------------------------------------------------------------------------
  app.get('/status', auth.requireAuth, async (c) => {
    if (!isVaultReader(c)) return forbidden(c);
    // Проверка `vault-secrets` — та же, что у `synth doctor` (doctor.ts):
    // правило «материал не зашифрован/не расшифровывается» живёт в одном месте.
    const inspection = await inspectVaultSecrets(secrets);
    const body: VaultSecretsStatus = {
      counts: inspection.counts,
      masterKeySource: await masterKeySource(),
      doctor: {
        status: inspection.check.status,
        detail: inspection.check.detail ?? null,
      },
      plaintextFindings: inspection.plaintextFindings,
    };
    return c.json(body);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets/rotate-master-key — перешифровка всех записей vault.
  // Необратимая операция: без `{confirm:true}` — 400. Только ADMIN.
  // ---------------------------------------------------------------------------
  app.post('/rotate-master-key', auth.requireAuth, async (c) => {
    if (!isAdmin(c)) return forbidden(c);
    const body = await c.req.json().catch(() => ({}));
    if ((body as { confirm?: unknown }).confirm !== true) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.confirmRequired(c) } },
        400,
      );
    }

    let summary: RotateMasterKeyResponse;
    try {
      summary = await rotateAll();
    } catch (err) {
      // Машинный код без значений материала: оператор по нему выбирает лечение.
      const code =
        err instanceof MasterKeyRotationError || err instanceof VaultSecretStoreError
          ? err.code
          : 'rotation_failed';
      return c.json(
        { error: { code, message: messages.rotationFailed(c, code) } },
        500,
      );
    }

    await recordAudit(c, 'rotate', { operation: 'master-key' }, {
      operation: 'master-key',
      rotated: summary.rotated,
      skipped: summary.skipped,
      // Точки хранения — счётчики без значений (storage-aware ротация).
      ...(summary.points ? { points: summary.points } : {}),
    });
    return c.json(summary);
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets — список метаданных (значений нет).
  // ---------------------------------------------------------------------------
  app.get('/', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    const ref = parsed.ref;
    if (!(await canRead(c, ref))) return forbidden(c);

    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    const limit = parseBoundedInt(c.req.query('limit'), defaultLimit, maxLimit);
    if (offset === null) {
      return invalid(c, 'offset: ожидается целое неотрицательное число');
    }
    if (limit === null) {
      return invalid(c, 'limit: ожидается целое неотрицательное число');
    }

    const kindRaw = (c.req.query('kind') ?? '').trim();
    if (kindRaw !== '' && !(VAULT_SECRET_KINDS as readonly string[]).includes(kindRaw)) {
      return invalid(c, `kind: ожидается один из ${VAULT_SECRET_KINDS.join(' | ')}`);
    }
    const nameRaw = (c.req.query('name') ?? '').trim();

    const items = await secrets.list(ref, {
      ...(kindRaw !== '' ? { kind: kindRaw as VaultSecretKind } : {}),
      ...(nameRaw !== '' ? { name: nameRaw } : {}),
    });
    const page = paginate(items, offset, limit);
    return c.json({
      secrets: page.page,
      total: page.total,
      offset,
      limit,
      next_offset: page.next_offset,
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets — создание (значение на входе, наружу — метаданные).
  // ---------------------------------------------------------------------------
  app.post('/', auth.requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsedBody = vaultSecretCreateSchema.safeParse(body);
    if (!parsedBody.success) return invalid(c);
    const input = parsedBody.data;

    const projectId = input.project_id?.trim() ?? '';
    if (input.scope === 'project' && projectId === '') {
      return c.json(
        { error: { code: 'PROJECT_REQUIRED', message: messages.projectRequired(c) } },
        400,
      );
    }
    if (input.scope === 'instance' && projectId !== '') {
      return c.json(
        { error: { code: 'SCOPE_MISMATCH', message: messages.scopeMismatch(c) } },
        400,
      );
    }

    const ref: VaultSecretScopeRef = {
      scope: input.scope,
      projectId: input.scope === 'project' ? projectId : null,
    };
    if (!(await canWrite(c, ref))) return forbidden(c);

    let meta: VaultSecretMeta;
    try {
      meta = await secrets.create({
        name: input.name,
        // PROP-145 (шаг 2c): описание — необязательные метаданные записи.
        ...(input.description !== undefined ? { description: input.description } : {}),
        scope: ref.scope,
        projectId: ref.projectId,
        kind: input.kind,
        value: input.value,
        // PROP-145: refresh-токен OAuth — отдельное поле тела (не склейка в `value`).
        ...(input.refresh_value !== undefined ? { refreshValue: input.refresh_value } : {}),
        ...(input.kind_spec !== undefined ? { kindSpec: input.kind_spec } : {}),
        ...(input.expires_at !== undefined ? { expiresAt: input.expires_at } : {}),
        createdBy: resolveActor(c),
      });
    } catch (err) {
      return storeError(c, err, { name: input.name });
    }

    await recordAudit(c, 'create', null, auditSnapshot(meta));
    return c.json(meta, 201);
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets/:id — метаданные одной записи.
  // ---------------------------------------------------------------------------
  app.get('/:id', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    if (!(await canRead(c, parsed.ref))) return forbidden(c);

    const id = c.req.param('id');
    const meta = await secrets.get(parsed.ref, id);
    if (!meta) return notFound(c, id);
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets/:id/refs — все потребители записи (обратный индекс).
  // ---------------------------------------------------------------------------
  app.get('/:id/refs', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    if (!(await canRead(c, parsed.ref))) return forbidden(c);

    const id = c.req.param('id');
    const meta = await secrets.get(parsed.ref, id);
    if (!meta) return notFound(c, id);
    const refs = await collectRefs(meta);
    // `total` — аддитивное поле: старый клиент читает только `refs`.
    return c.json({ refs, total: refs.length });
  });

  // ---------------------------------------------------------------------------
  // PATCH /api/v2/secrets/:id — метаданные (значение меняется только `rotate`).
  // ---------------------------------------------------------------------------
  app.patch('/:id', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);

    const body = await c.req.json().catch(() => null);
    const parsedBody = vaultSecretUpdateSchema.safeParse(body);
    if (!parsedBody.success) return invalid(c);
    const patch = parsedBody.data;

    const id = c.req.param('id');
    const before = await secrets.get(parsed.ref, id);
    if (!before) return notFound(c, id);

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.update(parsed.ref, id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        // `''` — удалить описание (как `expires_at` для срока).
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.kind_spec !== undefined ? { kindSpec: patch.kind_spec } : {}),
        ...(patch.expires_at !== undefined ? { expiresAt: patch.expires_at } : {}),
      });
    } catch (err) {
      return storeError(c, err, { id, ...(patch.name !== undefined ? { name: patch.name } : {}) });
    }
    if (!meta) return notFound(c, id);

    await recordAudit(c, 'update', auditSnapshot(before), auditSnapshot(meta));
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets/:id/rotate — замена значения (материал перешифрован).
  // ---------------------------------------------------------------------------
  app.post('/:id/rotate', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);

    const body = await c.req.json().catch(() => null);
    const parsedBody = vaultSecretRotateSchema.safeParse(body);
    if (!parsedBody.success) return invalid(c);

    const id = c.req.param('id');
    const before = await secrets.get(parsed.ref, id);
    if (!before) return notFound(c, id);

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.update(parsed.ref, id, {
        value: parsedBody.data.value,
        // PROP-145: refresh-токен меняется тем же вызовом (не задан — не трогаем).
        ...(parsedBody.data.refresh_value !== undefined
          ? { refreshValue: parsedBody.data.refresh_value }
          : {}),
      });
    } catch (err) {
      return storeError(c, err, { id });
    }
    if (!meta) return notFound(c, id);

    // `rotate` — замена материала: в журнале только адрес записи (значения нет).
    await recordAudit(c, 'rotate', auditSnapshot(before), auditSnapshot(meta));
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // DELETE /api/v2/secrets/:id — удаление; со ссылками → 409 SECRET_IN_USE.
  // ---------------------------------------------------------------------------
  app.delete('/:id', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);

    const id = c.req.param('id');
    const meta = await secrets.get(parsed.ref, id);
    if (!meta) return notFound(c, id);

    // Ссылки проверяются на границе: удалять используемый секрет нельзя —
    // иначе потребитель (MCP-коннектор, провайдер, SSH-ключ, подписка
    // вебхука, сессия с плейсхолдером) молча останется без материала.
    const refs = await collectRefs(meta);
    if (refs.length > 0) {
      return c.json(
        {
          error: {
            code: 'SECRET_IN_USE',
            message: messages.inUse(c, meta.name),
            details: { refs, total: refs.length },
          },
        },
        409,
      );
    }

    const removed = await secrets.remove(parsed.ref, id);
    if (!removed) return notFound(c, id);

    await recordAudit(c, 'remove', auditSnapshot(meta), null);
    return c.body(null, 204);
  });

  return app;
}

/**
 * Имя записи из текста ошибки порта (`duplicate_name`): порт сообщает
 * `Секрет с именем <имя> уже есть в этом скоупе`. Значения секрета в тексте
 * ошибки нет по контракту порта, поэтому имя можно показать в ответе.
 */
function extractName(message: string): string {
  const match = /именем\s+(.+?)\s+уже есть/u.exec(message);
  return match?.[1]?.trim() ?? '';
}
