/**
 * ADR-151 / PROP-145 «Ссылки из потребителей»: обратный индекс ссылок на запись
 * vault — **все** потребители, а не только MCP.
 *
 * Модуль вынесен из HTTP-фабрики `createSecretsRoutes` (где правило родилось)
 * по той же причине, по которой однажды был вынесен `canUseSecret`: сбор ссылок
 * нужен и HTTP-границе (`GET /api/v2/secrets/:id/refs`, `DELETE /:id` → 409), и
 * агентским тулам (`synth_secret_refs`, `synth_secret_delete`). Своя копия в
 * тулах разошлась бы с роутом — и «удалить используемый секрет» стало бы
 * возможно из чата при запрете по HTTP (или наоборот).
 *
 * Инварианты сбора:
 * - читаются **только метаданные** потребителей: конфиг MCP-записи, ссылка
 *   провайдера/ключа/подписки, `obfuscationRefs` сессий. Значение секрета не
 *   запрашивается ни у одного источника;
 * - ошибка источника **не глотается**: «ссылок нет» разрешило бы удалить
 *   используемый секрет (fail-closed — решение принимает вызывающий);
 * - скоуп потребителя и записи должен совпасть (instance-запись не
 *   «используется» проектной ссылкой и наоборот).
 */
import { resolveMcpEnvSecretRefs, resolveMcpSecretAuthRef } from '@itphx/synth-shared';
import type { ProviderConfig, VaultSecretMeta } from '@itphx/synth-shared';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';
import type { SSHKeyRepository } from '../storage/ports/ssh-key-repository.js';
import type {
  WebhookRepository,
  WebhookSecretRefWriter,
} from '../storage/ports/webhook-repository.js';
import type { JsonStoreLike } from '../storage/json-store.js';
import { findSessionsReferencingSecret } from './vault-refs.js';
import type { SessionSecretRefSource } from './vault-refs.js';
import { proxyProfileNameFromSecretName } from './proxy-password.js';

/** Имя инстансной записи vault с токеном `/metrics` (конвенция `metrics/token.ts`). */
export const METRICS_TOKEN_SECRET_NAME = 'metrics-token';

/** Имя записи vault с токеном удалённых плагинов (`PLUGIN_TOKEN_FILE` в `engine/plugins/remote/process.ts`). */
export const PLUGIN_TOKEN_SECRET_NAME = 'plugin-token';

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

/**
 * Источники обратного индекса. Любой может отсутствовать — соответствующих
 * ссылок тогда нет (как и у HTTP-фабрики, где опции `mcpRegistry`/`sshKeys`/…
 * объявлены необязательными).
 */
export interface VaultSecretRefSources {
  /** Реестр MCP (`config.auth.kind:'secret'` и `config.envSecrets`). */
  mcpRegistry?: McpRegistryRepository;
  /** Порт SSH-ключей: ссылка видна только сырым записям (`listRaw`). */
  sshKeys?: Pick<SSHKeyRepository, 'listRaw'>;
  /** Подписки webhooks: раскладка секретов (`listSecretPlacements`). */
  webhooks?: WebhookRepository & Partial<WebhookSecretRefWriter>;
  /** Конфиг провайдеров (`providers/*.json`) — ссылка `apiKeyRef.secretId`. */
  providers?: Pick<JsonStoreLike<ProviderConfig>, 'list'>;
  /** Метаданные сессий (`obfuscationRefs`). */
  sessions?: SessionSecretRefSource;
}

/**
 * Все потребители записи vault (порядок — `mcp`, `provider`, `sshKey`,
 * `webhook`, системные записи по имени, `session`).
 *
 * Ошибки источников пробрасываются: вызывающий (роут/тул) обязан отказать в
 * удалении, а не решить «ссылок нет».
 */
export async function collectVaultSecretRefs(
  meta: VaultSecretMeta,
  sources: VaultSecretRefSources,
): Promise<VaultSecretRefInfo[]> {
  return [
    ...(await collectMcpRefs(meta, sources)),
    ...(await collectProviderRefs(meta, sources)),
    ...(await collectSshKeyRefs(meta, sources)),
    ...(await collectWebhookRefs(meta, sources)),
    ...collectInstanceNameRefs(meta),
    ...(await collectSessionRefs(meta, sources)),
  ];
}

/**
 * Ссылки из реестра MCP: `config.auth.kind === 'secret'` (секрет подставляется
 * в заголовки) либо `config.envSecrets` (переменная окружения stdio-сервера).
 * Скоуп потребителя и записи должны совпасть (PROP-145, решение 3).
 */
async function collectMcpRefs(
  meta: VaultSecretMeta,
  sources: VaultSecretRefSources,
): Promise<VaultSecretRefInfo[]> {
  if (!sources.mcpRegistry) return [];
  const entries = await sources.mcpRegistry.list();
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
}

/**
 * Ссылки из конфигов провайдеров: `ApiKeyRef.secretId` (ключ в vault, не в
 * файле). Провайдер — сущность инстанса, поэтому скоуп записи только `instance`.
 */
async function collectProviderRefs(
  meta: VaultSecretMeta,
  sources: VaultSecretRefSources,
): Promise<VaultSecretRefInfo[]> {
  if (!sources.providers || meta.scope !== 'instance') return [];
  const providers = await sources.providers.list();
  const refs: VaultSecretRefInfo[] = [];
  for (const provider of providers) {
    const ref = provider.apiKeyRef;
    if (!ref || ref.scope !== 'instance' || ref.secretId !== meta.id) continue;
    refs.push({ kind: 'provider', name: provider.name, scopeId: null, origin: 'instance' });
  }
  return refs;
}

/**
 * Ссылки из записей SSH-ключей: `SSHKey.secretRef.secretId` (материал ключа
 * живёт в vault). Сырые записи (`listRaw`) нужны только чтобы увидеть ссылку —
 * наружу идут id/имя ключа, материал не читается.
 */
async function collectSshKeyRefs(
  meta: VaultSecretMeta,
  sources: VaultSecretRefSources,
): Promise<VaultSecretRefInfo[]> {
  if (!sources.sshKeys || meta.scope !== 'instance') return [];
  const keys = await sources.sshKeys.listRaw();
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
}

/**
 * Ссылки из подписок webhooks: `secretRef.secretId` (signing-секрет в vault).
 * Раскладка читается внутренней операцией хранилища (`listSecretPlacements`) —
 * публичный DTO подписки ссылку не отдаёт.
 */
async function collectWebhookRefs(
  meta: VaultSecretMeta,
  sources: VaultSecretRefSources,
): Promise<VaultSecretRefInfo[]> {
  const port = sources.webhooks;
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
}

/**
 * Системные записи, потребитель которых известен по **конвенции имени**:
 * токен `/metrics`, токен удалённых плагинов, пароль профиля прокси
 * (у прокси в ответе — имя профиля, а не имя записи). Скоуп у всех — `instance`.
 */
function collectInstanceNameRefs(meta: VaultSecretMeta): VaultSecretRefInfo[] {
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
}

/**
 * Ссылки из сессий (`Session.obfuscationRefs`): по одной на сессию — с id и
 * заголовком, без значений. Архивные сессии учитываются: архив — «сессия
 * закрыта», а плейсхолдер всё ещё должен разворачиваться.
 */
async function collectSessionRefs(
  meta: VaultSecretMeta,
  sources: VaultSecretRefSources,
): Promise<VaultSecretRefInfo[]> {
  if (!sources.sessions) return [];
  const matches = await findSessionsReferencingSecret(sources.sessions, meta.id);
  return matches.map((session) => ({
    kind: 'session' as const,
    ...(session.title !== '' ? { title: session.title, name: session.title } : {}),
    ...(session.id !== '' ? { id: session.id } : {}),
  }));
}

/** Краткая подпись ссылки для текста ответа тула (значений не содержит). */
export function describeVaultSecretRef(ref: VaultSecretRefInfo): string {
  const target = ref.label ?? ref.profile ?? ref.name ?? ref.id ?? '?';
  return `${ref.kind}:${target}`;
}
