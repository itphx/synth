/**
 * ADR-151: агентские тулы работы с секретами vault — `synth_secret_*`.
 *
 * ## Зачем
 *
 * Единый слой секретов (ADR-151) настраивался только через HTTP
 * (`createSecretsRoutes`), admin-UI и CLI. Агент-хранитель инстанса (`keeper`) не
 * мог ни посмотреть состав, ни создать запись, ни ротировать значение, ни
 * узнать, кто на запись ссылается, — и объяснял человеку, куда идти и что
 * нажимать.
 *
 * ## Модель (главное)
 *
 * - **значение никогда не отдаётся тулом**: чтение — только метаданные
 *   (`VaultSecretMeta`: маска, вид, срок, автор), ссылки и счётчики. Раскрытия
 *   (`reveal`) в тулах нет по конструкции — его нет и в HTTP-контракте
 *   (`PROP-145`: «метаданные наружу — никогда значение»);
 * - создание и ротация принимают значение **на вход** (write-only): оно ухо-
 *   дит в порт `VaultSecretRepository` и шифруется слоем хранения. В ответе —
 *   метаданные, значения нет;
 * - **создание без значения** (ADR-151): `value` необязателен — запись создаётся в
 *   состоянии `pending`, а значение вписывает человек через UI или
 *   `synth_secret_rotate`. Отзыв и возврат в строй — `synth_secret_revoke`/
 *   `synth_secret_restore` (значение при этом не перевыпускается);
 * - мутации идут **через существующие порты** (`VaultSecretRepository`),
 *   логика HTTP-роутов не дублируется: сбор ссылок — общий шов
 *   `security/vault-refs-collect.ts`, снимок для журнала — `security/vault-audit.ts`;
 * - **аудит** каждой мутации — журнал безопасности со `scope:'vault'` и
 *   action `create|update|rotate|remove`/`revoke`; в `before`/`after` нет ни
 *   значения, ни материала (только адрес записи и описательные поля);
 * - ошибки — машинные коды (`FORBIDDEN`, `NOT_FOUND`, `SECRET_IN_USE`,
 *   `VAULT_UNAVAILABLE`, …) в `metadata.code`; в тексте — адрес записи, но не
 *   значение (тексты порта устроены так же).
 *
 * ## Права (паритет с HTTP-контуром `createSecretsRoutes`)
 *
 * | Скоуп    | чтение                                   | запись                         |
 * |----------|------------------------------------------|--------------------------------|
 * | instance | `ADMIN`/`LEAD`/`AUDITOR`                 | `ADMIN` (вкл. владельца standalone) |
 * | project  | право чтения проекта (+ сквозной доступ) | право редактирования проекта   |
 *
 * `ADMIN` инстанса считается общим хелпером `isInstanceAdmin` (роль `ADMIN`
 * **или** локальный владелец standalone — паритет с локальным API-ключом).
 * Инвариант 21 соблюдается: read-уровень доступа не даёт права на изменение
 * (`VIEWER` читает и не пишет).
 *
 * ## Plan-режим
 *
 * Write-имена блокирует permission-слой (`SECRETS_WRITE_TOOLS` →
 * `isPlanBlockedTool`), а не проверка внутри `execute` (ADR-025/ADR-029).
 * Чтения в плане разрешены: планирование часто требует знать, какие записи есть
 * и кто на них ссылается.
 */
import { z } from 'zod';
import {
  GlobalRole,
  ToolCapability,
  VAULT_SECRET_KINDS,
  VAULT_SECRET_SCOPES,
  VAULT_SECRET_VALUE_MAX,
  VAULT_KV_KEY_PATTERN,
  VAULT_KV_MAX_KEYS,
  canWriteWithProjectRole,
  resolveProjectAccess,
} from '@itphx/synth-shared';
import type {
  ObfuscationSecretRef,
  Project,
  ToolContext,
  ToolDefinition,
  ToolResult,
  VaultSecretMeta,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import type { ProjectStoreContract } from '../../storage/project-store.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  VaultSecretStoreError,
  type VaultSecretRepository,
} from '../../storage/ports/vault-secret-repository.js';
// ADR-151: `kindSpec.keys` для `kv` выводится из значения — тот же шов, что у HTTP-роутов.
import { withVaultKvKeys } from '../../storage/vault-secret-store.js';
import type { SessionSecretRefSource } from '../../security/vault-refs.js';
import {
  collectVaultSecretRefs,
  describeVaultSecretRef,
  type VaultSecretRefInfo,
  type VaultSecretRefSources,
} from '../../security/vault-refs-collect.js';
import { recordVaultAudit, vaultAuditSnapshot } from '../../security/vault-audit.js';
// ADR-153 §5/§7: переименование распространяется на историю сессий, а готовый
// плейсхолдер регистрирует ссылку — общий шов HTTP-границы и тулов.
import {
  SECRET_RENAME_TOO_LARGE,
  SecretRenameError,
  SecretRenameService,
} from '../../security/secret-rename.js';
import type {
  SecretRenameEventSink,
  SecretRenameResult,
} from '../../security/secret-rename.js';
import { formatVaultSecretToken } from '@itphx/synth-shared';
import type { SecretsChangeAction } from '@itphx/synth-shared';
import { paginate } from '../../server/pagination.js';
import { isAborted, abortedResult } from './abort.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
import { isInstanceAdmin, principalOf, type InstanceAuthExtra } from './instance-auth.js';
// Событие `secrets.updated` (инстансный канал) — тот же шов, что у HTTP-контура
// `createSecretsRoutes`: панель «Секреты» перечитывает списки без перезагрузки.
import { publishSecretsUpdated } from '../../events/secrets-events.js';
import type { InstanceEventPublisherLike } from '../../events/agents-events.js';
import { LOCAL_USER_ID } from '../../server/local-owner.js';
import type { PrincipalExtra } from './project-resolve.js';
import { resolveViewer } from './project-resolve.js';

/**
 * Поля `extra`, которые читают тулы секретов (упаковка — оркестратор).
 *
 * `vaultSecrets` — тот же ключ, что у write-тулов MCP (одна прокладка на
 * инстанс). Источники обратного индекса собраны одним объектом `secretRefs`:
 * это ровно те порты, что получает HTTP-фабрика `createSecretsRoutes`, поэтому
 * расхождение «тул видит не те ссылки» невозможно по конструкции.
 */
export interface InstanceSecretsExtra extends PrincipalExtra, InstanceAuthExtra {
  /** Порт слоя секретов (ADR-096/ADR-151). Не задан — тулы отвечают `deps_unavailable`. */
  vaultSecrets?: VaultSecretRepository;
  /** Источники обратного индекса ссылок (`mcp`/`provider`/`sshKey`/`webhook`/`session`). */
  secretRefs?: Omit<VaultSecretRefSources, 'sessions'> & {
    sessions?: SessionSecretRefSource;
  };
  /** Журнал безопасности — пары к каждой мутации (`scope:'vault'`). */
  securityAudit?: SecurityAuditRepository;
  /** Проектный порт — права проектного скоупа. */
  projectStore?: ProjectStoreContract;
  /**
   * Менеджер сессий (инвариант 2: только точечные мутации) — ADR-153 §5/§7:
   * регистрация ссылки в `obfuscationRefs` текущей сессии и распространение
   * переименования на её историю. Не задан — тулы работают как прежде (ссылки
   * не регистрируются, переименование не распространяется).
   */
  sessionManager?: SessionManager;
  /** Шина событий — `message.updated` при распространении переименования. */
  eventBus?: SecretRenameEventSink & InstanceEventPublisherLike;
}

/** Роли сквозного чтения vault (`ADMIN`/`LEAD`/`AUDITOR`) — как у HTTP-фабрики. */
const VAULT_READER_ROLES: readonly string[] = [
  GlobalRole.ADMIN,
  GlobalRole.LEAD,
  GlobalRole.AUDITOR,
];

/** Дефолт и потолок выдачи `synth_secret_list`. */
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

/** Сколько ссылок перечислять в тексте отказа `SECRET_IN_USE` (краткость). */
const MAX_REFS_IN_TEXT = 10;

function getExtra(ctx: ToolContext): InstanceSecretsExtra {
  return (ctx.extra ?? {}) as InstanceSecretsExtra;
}

/**
 * Опубликовать `secrets.updated` (инстансный канал) после успешной мутации vault.
 * В payload события — только вид мутации (`{ action }`): ни адресации
 * записи/проекта, ни значения, ни маски, ни имени секрета (инвариант 13).
 */
function notifySecretsChanged(
  extra: InstanceSecretsExtra,
  action: SecretsChangeAction,
  meta: VaultSecretMeta,
): void {
  publishSecretsUpdated(extra.eventBus, {
    action,
    scope: meta.scope,
    projectId: meta.projectId,
    secretId: meta.id,
  });
}

/** Отказ тула с машинным кодом в `metadata.code` (текст — тоже с кодом). */
function fail(
  key: Parameters<typeof sm>[0],
  code: string,
  params?: Record<string, string>,
): ToolResult {
  return {
    content: sm(key, params),
    isError: true,
    // Параметры сообщения идут первыми: машинный код не должен быть перетёрт
    // одноимённым плейсхолдером (`{code}` в тексте ошибки порта).
    metadata: { ...(params ?? {}), code, i18n: i18nMeta(key, params) },
  };
}

function depsError(toolName: string): ToolResult {
  return fail('secrets.tool.deps_unavailable', 'VAULT_UNAVAILABLE', { tool: toolName });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isResult(value: unknown): value is ToolResult {
  return typeof value === 'object' && value !== null && (value as { isError?: unknown }).isError === true;
}

/** Актор операции для журнала (`local` в standalone — инвариант 19). */
function actorOf(ctx: ToolContext): string {
  return principalOf(ctx)?.userId || LOCAL_USER_ID;
}

/** Роли принципала (в верхнем регистре) — источник сквозного доступа vault. */
function principalRoles(ctx: ToolContext, extra: InstanceSecretsExtra): string[] {
  const roles = [...(extra.principal?.roles ?? [])].map((role) => role.toUpperCase());
  // Standalone: локальный владелец инстанса = ADMIN (инвариант 19, паритет с
  // `isInstanceAdmin` и с локальным API-ключом).
  if (isInstanceAdmin(ctx) && !roles.includes(GlobalRole.ADMIN)) roles.push(GlobalRole.ADMIN);
  return roles;
}

/** Сквозное чтение vault (`ADMIN`/`LEAD`/`AUDITOR`) — как у HTTP-фабрики. */
function isVaultReader(ctx: ToolContext, extra: InstanceSecretsExtra): boolean {
  const roles = principalRoles(ctx, extra);
  return VAULT_READER_ROLES.some((role) => roles.includes(role));
}

/** Право **менять** записи инстансного скоупа: только ADMIN инстанса. */
function canWriteInstance(ctx: ToolContext): boolean {
  return isInstanceAdmin(ctx);
}

type ScopeParse = { ok: true; ref: VaultSecretScopeRef } | { ok: false; result: ToolResult };

/**
 * Адрес скоупа из параметров тула (паритет с `parseScope` HTTP-фабрики):
 * `project` без `projectId` → `PROJECT_REQUIRED`, `instance` с `projectId` →
 * `SCOPE_MISMATCH`. Скоуп — часть адреса записи, поэтому правило одно на все
 * тулы.
 */
function parseScope(params: { scope?: string; projectId?: string }): ScopeParse {
  const scope = params.scope ?? 'instance';
  const projectId = params.projectId?.trim() ?? '';
  if (!(VAULT_SECRET_SCOPES as readonly string[]).includes(scope)) {
    return {
      ok: false,
      result: fail('secrets.invalid', 'INVALID', {
        error: `scope: ожидается один из ${VAULT_SECRET_SCOPES.join(' | ')}`,
      }),
    };
  }
  if (scope === 'project' && projectId === '') {
    return { ok: false, result: fail('secrets.project_required', 'PROJECT_REQUIRED') };
  }
  if (scope === 'instance' && projectId !== '') {
    return { ok: false, result: fail('secrets.scope_mismatch', 'SCOPE_MISMATCH') };
  }
  return {
    ok: true,
    ref: {
      scope: scope as VaultSecretScopeRef['scope'],
      projectId: scope === 'project' ? projectId : null,
    },
  };
}

/** Роль вызывающего в проекте: `read`/`write` — по единому резолверу доступа. */
interface ProjectGrant {
  read: boolean;
  write: boolean;
}

/**
 * Права в проекте (PROP-133 §1, единый резолвер — своей копии правила нет).
 *
 * Проект не загрузился — прав нет (fail-closed): существование чужого ресурса
 * тул не раскрывает.
 */
async function projectGrant(
  extra: InstanceSecretsExtra,
  viewer: { userId: string; groups?: readonly string[] },
  projectId: string,
): Promise<ProjectGrant | null> {
  if (!extra.projectStore) return null;
  let project: Project | null = null;
  try {
    project = await extra.projectStore.load(projectId);
  } catch {
    project = null;
  }
  if (!project) return null;
  const access = resolveProjectAccess(project, {
    userId: viewer.userId,
    ...(viewer.groups && viewer.groups.length > 0 ? { groups: viewer.groups } : {}),
  });
  return { read: access.read, write: canWriteWithProjectRole(access.role) };
}

/**
 * Авторизация операции над записью скоупа.
 *
 * - instance: чтение — сквозной доступ (`ADMIN`/`LEAD`/`AUDITOR`), запись —
 *   только `ADMIN` инстанса;
 * - project: чтение — право чтения проекта (или сквозной доступ), запись —
 *   право редактирования проекта (или `ADMIN` инстанса).
 */
async function authorize(
  ctx: ToolContext,
  extra: InstanceSecretsExtra,
  ref: VaultSecretScopeRef,
  mode: 'read' | 'write',
): Promise<ToolResult | null> {
  if (ref.scope === 'instance') {
    if (mode === 'read' ? isVaultReader(ctx, extra) : canWriteInstance(ctx)) return null;
    return fail('secrets.forbidden', 'FORBIDDEN', { scope: ref.scope });
  }
  // Сквозной доступ (как `isVaultReader`/`isAdmin` у HTTP-роутов): чтение —
  // `ADMIN`/`LEAD`/`AUDITOR`, запись — `ADMIN`. Проект тогда не читается вовсе.
  if (mode === 'read' && isVaultReader(ctx, extra)) return null;
  if (mode === 'write' && canWriteInstance(ctx)) return null;
  const viewer = await resolveViewer(ctx, extra);
  const grant = ref.projectId ? await projectGrant(extra, viewer, ref.projectId) : null;
  const allowed = grant ? (mode === 'read' ? grant.read : grant.write) : false;
  return allowed ? null : fail('secrets.forbidden', 'FORBIDDEN', { scope: ref.scope });
}

/** Метаданные записи (значения в них нет по контракту порта). */
function metaPayload(meta: VaultSecretMeta) {
  // ADR-153 §7: готовый плейсхолдер в ответе — модели не нужно собирать адрес
  // руками (опечатка в юникод-скобках давала бы "нераскрытый токен"). Значение
  // при этом не читается: адрес — это имя + (для `kv`) ключ.
  const placeholder = placeholderOf(meta);
  return { ...meta, ...(placeholder ? { placeholder } : {}) };
}

/**
 * Плейсхолдер записи (ADR-153 §1): адрес самодостаточен — инстансный секрет
 * пишется как `instance/<имя>`, проектный — `<projectId>/<имя>`.
 *
 * `null` — имя/скоуп невалидны для адреса (импорт, ручная правка хранилища):
 * ломать ответ тула из-за этого незачем, поле просто не отдаётся.
 */
function placeholderOf(meta: VaultSecretMeta): string | null {
  try {
    return formatVaultSecretToken({
      projectId: meta.scope === 'project' ? (meta.projectId ?? null) : null,
      name: meta.name,
    });
  } catch {
    return null;
  }
}

/**
 * Best-effort регистрация ссылки в `obfuscationRefs` **текущей** сессии
 * (ADR-153 §5/§7): индекс — единственный источник «кто чем пользуется», по нему
 * работают переименование и GC (`security/vault-gc.ts`).
 *
 * Свойства:
 * - значение **не читается** (`reveal` не вызывается) — в ссылке только адрес;
 * - идемпотентно: уже зарегистрированная ссылка запись не двигает
 *   (`shouldWrite`), поэтому повторный `synth_secret_list` ничего не пишет;
 * - best-effort: нет сессии/менеджера/ошибка хранилища — ссылка не
 *   зарегистрирована, ответ тула не меняется.
 */
async function registerSessionSecretRefs(
  ctx: ToolContext,
  metas: readonly VaultSecretMeta[],
): Promise<void> {
  const extra = getExtra(ctx);
  const manager = extra.sessionManager;
  const sessionId = (ctx.sessionId ?? '').trim();
  if (!manager || sessionId === '') return;

  const entries: Record<string, ObfuscationSecretRef> = {};
  for (const meta of metas) {
    const token = placeholderOf(meta);
    if (!token) continue;
    entries[token] = {
      scope: meta.scope,
      projectId: meta.scope === 'project' ? (meta.projectId ?? null) : null,
      secretId: meta.id,
    };
  }
  if (Object.keys(entries).length === 0) return;

  try {
    await manager.mutateMeta(sessionId, (meta) => {
      const current = meta.obfuscationRefs ?? {};
      const next: Record<string, ObfuscationSecretRef> = { ...current };
      let changed = 0;
      for (const [token, ref] of Object.entries(entries)) {
        const existing = next[token];
        if (existing && existing.scope === ref.scope && existing.secretId === ref.secretId) continue;
        next[token] = ref;
        changed += 1;
      }
      if (changed > 0) meta.obfuscationRefs = next;
      return { changed };
    }, { touchUpdatedAt: false, shouldWrite: (value) => value.changed > 0 });
  } catch {
    // Best-effort: ссылка не зарегистрирована — не повод ронять чтение тула.
  }
}

/**
 * Сервис распространения переименования для тула (ADR-153 §5).
 * Нет менеджера сессий — нет распространения (тул работает как прежде).
 */
function renameServiceOf(extra: InstanceSecretsExtra): SecretRenameService | null {
  if (!extra.sessionManager) return null;
  return new SecretRenameService({
    sessions: extra.sessionManager,
    ...(extra.eventBus ? { eventBus: extra.eventBus } : {}),
    ...(extra.securityAudit ? { audit: extra.securityAudit } : {}),
  });
}

/** Текст отказа `SECRET_RENAME_TOO_LARGE` — только числа и код, значений нет. */
function renameTooLargeText(volume: { sessions: number; messages: number; limit: number }): string {
  return `${SECRET_RENAME_TOO_LARGE}: ${volume.sessions} sessions reference the secret `
    + `(limit ${volume.limit}, messages: ${volume.messages}); repeat with force: true`;
}

/**
 * Ошибка порта → результат тула с машинным кодом (тексты порта значения не
 * содержат — контракт `VaultSecretStoreError`).
 */
function storeError(
  err: unknown,
  address: { id?: string; scope?: VaultSecretScopeRef['scope']; name?: string } = {},
): ToolResult {
  if (!(err instanceof VaultSecretStoreError)) {
    return fail('secrets.vault_unavailable', 'VAULT_UNAVAILABLE', {
      code: 'unexpected',
      error: errorText(err),
    });
  }
  const scope = address.scope ?? 'instance';
  switch (err.code) {
    case 'not_found':
      return fail('secrets.not_found', 'NOT_FOUND', { id: address.id ?? '', scope });
    case 'duplicate_name':
      return fail('secrets.duplicate_name', 'CONFLICT', { name: address.name ?? '' });
    case 'scope_mismatch':
      return fail('secrets.scope_mismatch', 'SCOPE_MISMATCH');
    case 'project_required':
      return fail('secrets.project_required', 'PROJECT_REQUIRED');
    case 'invalid':
    case 'hash_not_revealable':
      return fail('secrets.invalid', 'INVALID', { error: err.message });
    case 'not_initialized':
      // ADR-151: запись создана без значения — читать и использовать нечего.
      return fail('secrets.not_initialized', 'SECRET_NOT_INITIALIZED', {
        id: address.id ?? '',
        scope,
      });
    case 'revoked':
      // ADR-151: использование остановлено до `synth_secret_restore`.
      return fail('secrets.revoked', 'SECRET_REVOKED', { id: address.id ?? '', scope });
    default:
      // `decrypt_failed`/`encryption_unavailable`: материал не читается ключом
      // инстанса. Текст без значений; лечение — `synth secrets rotate`.
      return fail('secrets.vault_unavailable', 'VAULT_UNAVAILABLE', {
        code: err.code,
        error: err.message,
      });
  }
}

/** Общая часть схем параметров: адрес скоупа. */
const scopeShape = {
  scope: z
    .enum(VAULT_SECRET_SCOPES)
    .optional()
    .describe('Scope of the record (default: instance)'),
  projectId: z
    .string()
    .min(1)
    .optional()
    .describe('Project of a project-scoped secret (required when scope is project)'),
};

/** Идентификация записи: `id` + адрес скоупа. */
const recordShape = {
  id: z.string().min(1).describe('Secret id (sec_…) from synth_secret_list'),
  ...scopeShape,
};

const listSchema = z.object({
  ...scopeShape,
  kind: z.enum(VAULT_SECRET_KINDS).optional().describe('Filter by secret kind'),
  name: z.string().min(1).optional().describe('Filter by exact name (unique inside a scope)'),
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional()
    .describe(`Page size (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT})`),
  offset: z.number().int().min(0).optional().describe('Offset from the start (default 0)'),
});

export const synthSecretListTool: ToolDefinition = {
  name: 'synth_secret_list',
  description:
    'List vault secret metadata (read-only): id, name, scope, projectId, kind, mask, description, '
    + 'expiresAt, rotatedAt, lastUsedAt, createdBy, createdAt, placeholder — plus total/offset/limit/'
    + 'next_offset. `placeholder` is the ready-to-use reference (⟦SYNTH_SECRET:…⟧) for prompts and tool '
    + 'arguments; it is registered in the session secret refs. The secret value is never returned. '
    + 'Access: instance scope — ADMIN/LEAD/AUDITOR; project scope — project read access. '
    + 'Use synth_secret_refs to see who consumes a record.',
  parameters: listSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'replay',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
      kind?: VaultSecretMeta['kind'];
      name?: string;
      limit?: number;
      offset?: number;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'read');
    if (denied) return denied;

    let items: VaultSecretMeta[];
    try {
      items = await secrets.list(scope.ref, {
        ...(params.kind !== undefined ? { kind: params.kind } : {}),
        ...(params.name !== undefined ? { name: params.name } : {}),
      });
    } catch (err) {
      return storeError(err, { scope: scope.ref.scope });
    }

    const offset = params.offset ?? 0;
    const limit = Math.min(params.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const page = paginate(items, offset, limit);
    // ADR-153 §5/§7: выданные плейсхолдеры регистрируются ссылками в сессии —
    // иначе переименование и GC не увидят потребителя (значение не читается).
    await registerSessionSecretRefs(ctx, page.page);
    const payload = {
      secrets: page.page.map(metaPayload),
      total: page.total,
      offset,
      limit,
      next_offset: page.next_offset,
    };
    const json = JSON.stringify(payload.secrets);
    if (page.page.length === 0) {
      return {
        content: sm('secrets.list_empty'),
        metadata: { ...payload, i18n: i18nMeta('secrets.list_empty') },
      };
    }
    const textParams = { count: String(page.page.length), total: String(page.total), json };
    return {
      content: sm('secrets.list', textParams),
      metadata: { ...payload, i18n: i18nMeta('secrets.list', textParams) },
    };
  },
};

const getSchema = z.object({ ...recordShape });

export const synthSecretGetTool: ToolDefinition = {
  name: 'synth_secret_get',
  description:
    'Get vault secret metadata for one record (read-only) — the same DTO as the list (mask, kind, '
    + 'kindSpec, expiresAt, rotatedAt, lastUsedAt, createdBy, timestamps, placeholder). The value is '
    + 'never returned and there is no reveal: use synth_secret_refs to see the consumers of the record.',
  parameters: getSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'replay',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { id: string; scope?: VaultSecretScopeRef['scope']; projectId?: string };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'read');
    if (denied) return denied;

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    // ADR-153 §5/§7: ссылка на просмотренную запись — в `obfuscationRefs` сессии.
    await registerSessionSecretRefs(ctx, [meta]);
    const payload = metaPayload(meta);
    const json = JSON.stringify(payload);
    const textParams = { id: meta.id, json };
    return {
      content: sm('secrets.get', textParams),
      metadata: { ...payload, i18n: i18nMeta('secrets.get', textParams) },
    };
  },
};

const refsSchema = z.object({ ...recordShape });

export const synthSecretRefsTool: ToolDefinition = {
  name: 'synth_secret_refs',
  description:
    'List every consumer of a vault secret (read-only): mcp (registry config auth/envSecrets), provider '
    + '(apiKeyRef), sshKey (key record), webhook (subscription signing secret), metrics/plugin/proxy '
    + '(instance records known by name convention) and session (obfuscationRefs). Returns {refs, total}; '
    + 'only metadata is read — values are never returned. Source errors fail the call (a wrong "no refs" '
    + 'would allow deleting a live secret).',
  parameters: refsSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'replay',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as { id: string; scope?: VaultSecretScopeRef['scope']; projectId?: string };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'read');
    if (denied) return denied;

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    const refs = await collectRefs(meta, extra);
    if (isResult(refs)) return refs;
    const payload = { refs: refs.refs, total: refs.refs.length };
    if (payload.total === 0) {
      return {
        content: sm('secrets.refs_empty', { id: meta.id }),
        metadata: { ...payload, i18n: i18nMeta('secrets.refs_empty', { id: meta.id }) },
      };
    }
    const json = JSON.stringify(payload.refs);
    const textParams = { id: meta.id, count: String(payload.total), json };
    return {
      content: sm('secrets.refs', textParams),
      metadata: { ...payload, i18n: i18nMeta('secrets.refs', textParams) },
    };
  },
};

/**
 * Ссылки на запись через общий шов (`security/vault-refs-collect.ts`).
 *
 * Ошибка источника — отказ тула (`VAULT_UNAVAILABLE`), а не «ссылок нет»:
 * иначе `synth_secret_delete` удалил бы используемый секрет (fail-closed, как у
 * роута `DELETE /api/v2/secrets/:id`).
 */
async function collectRefs(
  meta: VaultSecretMeta,
  extra: InstanceSecretsExtra,
): Promise<{ refs: VaultSecretRefInfo[] } | ToolResult> {
  try {
    const refs = await collectVaultSecretRefs(meta, extra.secretRefs ?? {});
    return { refs };
  } catch (err) {
    return fail('secrets.vault_unavailable', 'VAULT_UNAVAILABLE', {
      code: 'refs_unavailable',
      error: errorText(err),
    });
  }
}

const createSchema = z.object({
  name: z.string().min(1).max(200).describe('Unique name inside the scope (e.g. ci-deploy-token)'),
  ...scopeShape,
  kind: z.enum(VAULT_SECRET_KINDS).describe(
    'Secret kind (token, oauth2, basic, keypair, pem, dsn, hash, text, kv). '
    + 'text — arbitrary multi-line document; kv — JSON object with string values',
  ),
  value: z.string().min(1).max(VAULT_SECRET_VALUE_MAX).optional()
    .describe(
      'Secret value (write-only: it is encrypted and never returned by any tool). '
      + 'Omit it to create a pending record and ask the user to fill the value in later '
      + '(synth_secret_rotate or the UI). For kind=kv pass a JSON object, e.g. {"API_URL": "https://…"}.',
    ),
  description: z.string().max(500).optional().describe('What the secret is for'),
  kindSpec: z
    .object({
      header: z.string().max(200).optional(),
      prefix: z.string().max(200).optional(),
      provider: z.string().max(200).optional(),
      scopes: z.array(z.string().max(200)).max(50).optional(),
      username: z.string().max(200).optional(),
      publicKey: z.string().max(16_384).optional(),
      // ADR-151: имена ключей `kv` — производные метаданные (сервер выводит их из
      // значения); принимаются для снимка спека, но не являются источником истины.
      keys: z.array(z.string().regex(new RegExp(VAULT_KV_KEY_PATTERN))).max(VAULT_KV_MAX_KEYS).optional(),
    })
    .strict()
    .optional()
    .describe('Usage parameters (token: header/prefix; oauth2: provider/scopes; basic: username; keypair: publicKey; kv: keys)'),
  expiresAt: z.string().min(1).max(100).optional().describe('ISO-8601 expiry of the material'),
});

export const synthSecretCreateTool: ToolDefinition = {
  name: 'synth_secret_create',
  description:
    'Create a vault secret (write, ADMIN for instance scope / project edit rights for project scope). '
    + 'The value is passed IN (write-only): it is encrypted by the storage layer and is never returned — '
    + 'the answer carries metadata only. Omit value to create a PENDING record (state "pending") and ask '
    + 'the user to fill the value in; a duplicate name inside the scope is reported as CONFLICT; '
    + 'every mutation is journaled in the security audit (scope "vault") without the value.',
  parameters: createSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      name: string;
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
      kind: VaultSecretMeta['kind'];
      value?: string;
      description?: string;
      kindSpec?: VaultSecretMeta['kindSpec'];
      expiresAt?: string;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'write');
    if (denied) return denied;

    // ADR-151: `kindSpec.keys` для `kv` выводится из значения (сервер — источник истины).
    const kindSpec = withVaultKvKeys(params.kind, params.kindSpec, params.value);

    let meta: VaultSecretMeta;
    try {
      meta = await secrets.create({
        name: params.name,
        scope: scope.ref.scope,
        projectId: scope.ref.projectId,
        kind: params.kind,
        // ADR-151: без значения запись создаётся `pending` (значение впишет человек).
        ...(params.value !== undefined ? { value: params.value } : {}),
        ...(params.description !== undefined ? { description: params.description } : {}),
        ...(kindSpec !== undefined ? { kindSpec } : {}),
        ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
        createdBy: actorOf(ctx),
      });
    } catch (err) {
      return storeError(err, { name: params.name, scope: scope.ref.scope });
    }

    await recordVaultAudit(extra.securityAudit, {
      actor: actorOf(ctx),
      action: 'create',
      before: null,
      after: vaultAuditSnapshot(meta),
    });
    notifySecretsChanged(extra, 'create', meta);

    const textParams = { name: meta.name, id: meta.id, scope: meta.scope, state: meta.state };
    const key = meta.state === 'pending' ? 'secrets.create.pending' : 'secrets.create.created';
    return {
      content: sm(key, textParams),
      metadata: { ...metaPayload(meta), i18n: i18nMeta(key, textParams) },
    };
  },
};

const updateSchema = z.object({
  ...recordShape,
  name: z.string().min(1).max(200).optional().describe('New name (unique inside the scope)'),
  description: z.string().max(500).optional()
    .describe('New description; an empty string removes it'),
  kindSpec: z
    .object({
      header: z.string().max(200).optional(),
      prefix: z.string().max(200).optional(),
      provider: z.string().max(200).optional(),
      scopes: z.array(z.string().max(200)).max(50).optional(),
      username: z.string().max(200).optional(),
      publicKey: z.string().max(16_384).optional(),
      keys: z.array(z.string().regex(new RegExp(VAULT_KV_KEY_PATTERN))).max(VAULT_KV_MAX_KEYS).optional(),
    })
    .strict()
    .optional()
    .describe('New usage parameters'),
  expiresAt: z.string().min(1).max(100).optional().describe('New ISO-8601 expiry'),
  force: z
    .boolean()
    .optional()
    .describe(
      'Rename only: ignore the session limit (ADR-153 §5 — token rewriting across session history)',
    ),
});

export const synthSecretUpdateTool: ToolDefinition = {
  name: 'synth_secret_update',
  description:
    'Update vault secret metadata (write) — name, description, kindSpec, expiresAt. The kind, the scope '
    + 'and the value cannot be changed here: a new value goes through synth_secret_rotate. A rename is '
    + 'propagated to the session history: placeholders in affected messages are rewritten (metadata '
    + 'reports affected.sessions/messages and failed sessions); above the session limit (ADR-153 §5) '
    + 'the call is refused with SECRET_RENAME_TOO_LARGE unless force: true. The answer carries metadata '
    + 'only; the mutation is journaled (scope "vault") without the value.',
  parameters: updateSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      id: string;
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
      name?: string;
      description?: string;
      kindSpec?: VaultSecretMeta['kindSpec'];
      expiresAt?: string;
      force?: boolean;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'write');
    if (denied) return denied;

    let before: VaultSecretMeta | null;
    try {
      before = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!before) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    // ADR-153 §5: объём распространения переименования считается **до** записи —
    // отказ по лимиту не должен оставлять запись с новым именем и старой историей.
    const renaming = params.name !== undefined && params.name !== before.name;
    const renameService = renaming ? renameServiceOf(extra) : null;
    if (renameService) {
      const preview = await renameService.preview({
        scope: scope.ref.scope,
        projectId: scope.ref.projectId,
        secretId: before.id,
        fromName: before.name,
        toName: params.name as string,
        ...(params.force === true ? { force: true } : {}),
      });
      if (preview.tooLarge && params.force !== true) {
        return fail('secrets.invalid', SECRET_RENAME_TOO_LARGE, {
          error: renameTooLargeText(preview),
        });
      }
    }

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.update(scope.ref, params.id, {
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.description !== undefined ? { description: params.description } : {}),
        ...(params.kindSpec !== undefined ? { kindSpec: params.kindSpec } : {}),
        ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
      });
    } catch (err) {
      return storeError(err, {
        id: params.id,
        scope: scope.ref.scope,
        name: params.name ?? before.name,
      });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    await recordVaultAudit(extra.securityAudit, {
      actor: actorOf(ctx),
      action: 'update',
      before: vaultAuditSnapshot(before),
      after: vaultAuditSnapshot(meta),
    });
    notifySecretsChanged(extra, 'update', meta);

    // ADR-153 §5: имя изменилось — токены в истории затронутых сессий
    // переписываются точечными мутациями, ссылки re-key, журнал с числами.
    // Объём уже проверен до записи, поэтому лимит здесь не повторяем.
    let rename: SecretRenameResult | undefined;
    if (renameService) {
      try {
        rename = await renameService.propagate({
          scope: scope.ref.scope,
          projectId: scope.ref.projectId,
          secretId: meta.id,
          fromName: before.name,
          toName: meta.name,
          skipLimitCheck: true,
          ...(params.force === true ? { force: true } : {}),
          actor: actorOf(ctx),
        });
      } catch (err) {
        if (err instanceof SecretRenameError) {
          return fail('secrets.invalid', err.code, { error: err.message });
        }
        throw err;
      }
    }

    const textParams = { name: meta.name, id: meta.id };
    return {
      content: sm('secrets.update.updated', textParams),
      metadata: {
        ...metaPayload(meta),
        ...(rename ? { rename } : {}),
        i18n: i18nMeta('secrets.update.updated', textParams),
      },
    };
  },
};

const rotateSchema = z.object({
  ...recordShape,
  value: z.string().min(1).max(VAULT_SECRET_VALUE_MAX)
    .describe(
      'New secret value (write-only: it is encrypted and never returned). '
      + 'For kind=kv pass a JSON object with string values.',
    ),
});

export const synthSecretRotateTool: ToolDefinition = {
  name: 'synth_secret_rotate',
  description:
    'Rotate the value of a vault secret (write). The new value is passed IN (write-only): the storage '
    + 'layer re-encrypts the material and the answer carries metadata only (a refreshed rotatedAt). '
    + 'Consumers pick the new value up on their next use; the mutation is journaled (scope "vault") '
    + 'without the value.',
  parameters: rotateSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      id: string;
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
      value: string;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'write');
    if (denied) return denied;

    let before: VaultSecretMeta | null;
    try {
      before = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!before) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    let meta: VaultSecretMeta | null;
    try {
      // ADR-151: у `kv` имена ключей пересчитываются из нового значения.
      const rotatedKindSpec = withVaultKvKeys(before.kind, before.kindSpec, params.value);
      meta = await secrets.update(scope.ref, params.id, {
        value: params.value,
        ...(before.kind === 'kv' && rotatedKindSpec !== undefined
          ? { kindSpec: rotatedKindSpec }
          : {}),
      });
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope, name: before.name });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    // `rotate` — замена материала: в журнале только адрес записи (значения нет).
    await recordVaultAudit(extra.securityAudit, {
      actor: actorOf(ctx),
      action: 'rotate',
      before: vaultAuditSnapshot(before),
      after: vaultAuditSnapshot(meta),
    });
    notifySecretsChanged(extra, 'rotate', meta);

    const textParams = { name: meta.name, id: meta.id, rotatedAt: meta.rotatedAt ?? '—' };
    return {
      content: sm('secrets.rotate.rotated', textParams),
      metadata: { ...metaPayload(meta), i18n: i18nMeta('secrets.rotate.rotated', textParams) },
    };
  },
};

const revokeSchema = z.object({ ...recordShape });

export const synthSecretRevokeTool: ToolDefinition = {
  name: 'synth_secret_revoke',
  description:
    'Revoke a vault secret (write). The material is kept, but the record cannot be used until it is '
    + 'restored: consumers get SECRET_REVOKED / MCP_SECRET_REVOKED and obfuscation skips it. The value '
    + 'is never returned or rotated here; the answer carries metadata (state "revoked"). The mutation '
    + 'is journaled (scope "vault", action revoke) without the value.',
  parameters: revokeSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      id: string;
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'write');
    if (denied) return denied;

    let before: VaultSecretMeta | null;
    try {
      before = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!before) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.revoke(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    await recordVaultAudit(extra.securityAudit, {
      actor: actorOf(ctx),
      action: 'revoke',
      before: vaultAuditSnapshot(before),
      after: vaultAuditSnapshot(meta),
    });
    notifySecretsChanged(extra, 'revoke', meta);

    const textParams = { name: meta.name, id: meta.id, state: meta.state };
    return {
      content: sm('secrets.revoke.revoked', textParams),
      metadata: { ...metaPayload(meta), i18n: i18nMeta('secrets.revoke.revoked', textParams) },
    };
  },
};

const restoreSchema = z.object({ ...recordShape });

export const synthSecretRestoreTool: ToolDefinition = {
  name: 'synth_secret_restore',
  description:
    'Restore a revoked vault secret (write): clears the revocation and the state is recomputed '
    + '("active", "expired" or "pending" depending on the record). The value is not reissued — a '
    + 'revoked record keeps its material, use synth_secret_rotate to replace it. The answer carries '
    + 'metadata only; the mutation is journaled (scope "vault", action update, reason restore).',
  parameters: restoreSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      id: string;
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'write');
    if (denied) return denied;

    let before: VaultSecretMeta | null;
    try {
      before = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!before) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.restore(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    await recordVaultAudit(extra.securityAudit, {
      actor: actorOf(ctx),
      action: 'update',
      before: vaultAuditSnapshot(before),
      after: { ...(vaultAuditSnapshot(meta) as Record<string, unknown>), reason: 'restore' },
    });
    notifySecretsChanged(extra, 'restore', meta);

    const textParams = { name: meta.name, id: meta.id, state: meta.state };
    return {
      content: sm('secrets.restore.restored', textParams),
      metadata: { ...metaPayload(meta), i18n: i18nMeta('secrets.restore.restored', textParams) },
    };
  },
};

const deleteSchema = z.object({
  ...recordShape,
  force: z.boolean().optional()
    .describe('Delete even when consumers still reference the record (default false — SECRET_IN_USE)'),
});

export const synthSecretDeleteTool: ToolDefinition = {
  name: 'synth_secret_delete',
  description:
    'Delete a vault secret (write). References are checked first: with consumers still pointing at the '
    + 'record the call fails with SECRET_IN_USE and the refs list (see synth_secret_refs) — remove the '
    + 'references first, or pass force: true to delete anyway. Source errors also fail the call (a wrong '
    + '"no refs" would delete a live secret). The mutation is journaled (scope "vault") without the value.',
  parameters: deleteSchema,
  capabilities: [ToolCapability.SECRETS],
  recovery: 'tombstone',
  async execute(args, ctx) {
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) return argErrorResult(this.name, parsed.error.issues);
    const params = parsed.data as {
      id: string;
      scope?: VaultSecretScopeRef['scope'];
      projectId?: string;
      force?: boolean;
    };

    const extra = getExtra(ctx);
    const secrets = extra.vaultSecrets;
    if (!secrets) return depsError(this.name);

    const scope = parseScope(params);
    if (!scope.ok) return scope.result;
    const denied = await authorize(ctx, extra, scope.ref, 'write');
    if (denied) return denied;

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.get(scope.ref, params.id);
    } catch (err) {
      return storeError(err, { id: params.id, scope: scope.ref.scope });
    }
    if (!meta) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    const collected = await collectRefs(meta, extra);
    if (isResult(collected)) return collected;
    const refs = collected.refs;
    if (refs.length > 0 && params.force !== true) {
      const summary = refs.slice(0, MAX_REFS_IN_TEXT).map(describeVaultSecretRef).join(', ');
      return fail('secrets.in_use', 'SECRET_IN_USE', {
        name: meta.name,
        refs: refs.length > MAX_REFS_IN_TEXT ? `${summary}, …` : summary,
      });
    }

    let removed: boolean;
    try {
      removed = await secrets.remove(scope.ref, meta.id);
    } catch (err) {
      return storeError(err, { id: meta.id, scope: meta.scope, name: meta.name });
    }
    if (!removed) {
      return fail('secrets.not_found', 'NOT_FOUND', { id: params.id, scope: scope.ref.scope });
    }

    await recordVaultAudit(extra.securityAudit, {
      actor: actorOf(ctx),
      action: 'remove',
      before: vaultAuditSnapshot(meta),
      after: null,
    });
    notifySecretsChanged(extra, 'delete', meta);

    const textParams = { name: meta.name, id: meta.id };
    return {
      content: sm('secrets.delete.removed', textParams),
      metadata: {
        removed: true,
        forced: refs.length > 0,
        refs,
        ...(meta.scope === 'project' ? { projectId: meta.projectId } : {}),
        i18n: i18nMeta('secrets.delete.removed', textParams),
      },
    };
  },
};

/** Все тулы секретов (регистрация — `engine/tools/index.ts`). */
export const secretTools: ToolDefinition[] = [
  synthSecretListTool,
  synthSecretGetTool,
  synthSecretRefsTool,
  synthSecretCreateTool,
  synthSecretUpdateTool,
  synthSecretRotateTool,
  synthSecretRevokeTool,
  synthSecretRestoreTool,
  synthSecretDeleteTool,
];
