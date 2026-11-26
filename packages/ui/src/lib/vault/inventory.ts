// PROP-145 (фаза 5e): инвентарь секретов — **чистые** правила блока «Инвентарь».
//
// Блок показывает не только то, что заведено вручную: он собирает метаданные
// обоих скоупов (инстанс + проекты) и отвечает на вопрос «где используется» —
// без значений. Поэтому здесь нет ни сети, ни React: только фильтры (вид/скоуп/
// авто), сводка и сборка строк потребителей. Данные приносит
// `lib/vault/inventoryData.ts`, рисует `components/vault/SecretsInventory.tsx`.
//
// **Значений секретов здесь нет и быть не может**: на вход идут только
// `VaultSecretMeta` (метаданные), имена записей и ссылки потребителей.
//
// Имена записей у потребителей — те же конвенции, что у ядра
// (`packages/core/src/security/secrets-inventory.ts`, `ssh-key-vault.ts`,
// `webhook-vault.ts`, `provider-api-key.ts`): по ним UI отвечает «материал уже в
// vault / ещё нет», не читая ни одного значения. Дублированием логики это не
// является: правило — часть модели (имя записи стабильно и документировано), а
// не реализация классификации файлов.
import {
  VAULT_AUTO_CAPTURE_CREATED_BY,
  VAULT_SECRET_KINDS,
  type VaultSecretKind,
  type VaultSecretMeta,
  type VaultSecretScope,
} from '@itphx/synth-shared/types'

/** Фильтр по виду записи: `all` — без отсева. */
export type InventoryKindFilter = VaultSecretKind | 'all'

/** Фильтр по скоупу записи: `all` — инстанс и проекты вместе. */
export type InventoryScopeFilter = VaultSecretScope | 'all'

/** Клиентские фильтры блока «Инвентарь» (серверная фильтрация не дублируется). */
export interface InventoryFilters {
  kind: InventoryKindFilter
  scope: InventoryScopeFilter
  /** Только авто-записи обфускации (`createdBy: 'system:obfuscation'`). */
  autoOnly: boolean
}

/** Начальное состояние фильтров: показываем всё. */
export const EMPTY_INVENTORY_FILTERS: InventoryFilters = {
  kind: 'all',
  scope: 'all',
  autoOnly: false,
}

/**
 * Запись создана **авто-захватом** обфускации, а не человеком (PROP-145 фаза 4b).
 * Признак один на весь UI: `createdBy` служебного автора.
 */
export function isAutoCapturedSecret(meta: Pick<VaultSecretMeta, 'createdBy'>): boolean {
  return meta.createdBy === VAULT_AUTO_CAPTURE_CREATED_BY
}

/** Проходит ли запись через клиентские фильтры (значения не участвуют). */
export function matchesInventoryFilters(
  meta: VaultSecretMeta,
  filters: InventoryFilters,
): boolean {
  if (filters.kind !== 'all' && meta.kind !== filters.kind) return false
  if (filters.scope !== 'all' && meta.scope !== filters.scope) return false
  if (filters.autoOnly && !isAutoCapturedSecret(meta)) return false
  return true
}

/** Количество записей одного вида. */
export interface InventoryKindCount {
  kind: VaultSecretKind
  count: number
}

/** Сводка инвентаря: всего, по скоупам, авто-записи и разбивка по видам. */
export interface InventorySummary {
  total: number
  instance: number
  project: number
  /** Сколько записей создано авто-захватом обфускации. */
  auto: number
  /** Виды с ненулевым количеством — в каноническом порядке `VAULT_SECRET_KINDS`. */
  byKind: InventoryKindCount[]
}

/**
 * Сводка по уже загруженным метаданным.
 *
 * Виды с нулём не показываются: строка «hash 0» ничего не сообщает, а список
 * видов остаётся полным в фильтре (там нули осмысленны — фильтр по виду).
 */
export function summarizeInventory(items: readonly VaultSecretMeta[]): InventorySummary {
  const counts = new Map<VaultSecretKind, number>()
  let instance = 0
  let project = 0
  let auto = 0

  for (const item of items) {
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1)
    if (item.scope === 'instance') instance += 1
    else project += 1
    if (isAutoCapturedSecret(item)) auto += 1
  }

  const byKind: InventoryKindCount[] = []
  for (const kind of VAULT_SECRET_KINDS) {
    const count = counts.get(kind) ?? 0
    if (count > 0) byKind.push({ kind, count })
  }

  return { total: items.length, instance, project, auto, byKind }
}

// --- Имена записей vault у потребителей (конвенции ядра) ---

/** Запись bearer-токена `/metrics` (`{dataDir}/secrets/metrics-token`). */
export const METRICS_TOKEN_SECRET_NAME = 'metrics-token'

/** Запись токена удалённого плагина (`{dataDir}/secrets/plugin-token`). */
export const PLUGIN_TOKEN_SECRET_NAME = 'plugin-token'

/** Ключ провайдера в vault: `<provider>-api-key` (PROP-145 шаг 3b). */
export function providerApiKeySecretName(providerName: string): string {
  return `${providerName}-api-key`
}

/** Материал SSH-ключа в vault: `ssh-<id ключа>` (PROP-145 фаза 5a). */
export function sshKeySecretName(keyId: string): string {
  return `ssh-${keyId}`
}

/** Signing-секрет подписки webhooks: `webhook-<id подписки>` (PROP-145 фаза 5b). */
export function webhookSecretName(subscriptionId: string): string {
  return `webhook-${subscriptionId}`
}

// --- Строки «где используется» (потребители секретов) ---

/** Группа потребителей: вид ресурса, который ссылается на секреты. */
export type SecretConsumerKind = 'mcp' | 'sshKey' | 'provider' | 'webhook' | 'metrics' | 'plugin'

/** Порядок групп в блоке: сначала коннекторы, затем инфраструктура инстанса. */
export const SECRET_CONSUMER_KINDS: readonly SecretConsumerKind[] = [
  'mcp',
  'sshKey',
  'provider',
  'webhook',
  'metrics',
  'plugin',
]

/** Источник bearer-токена `/metrics` (`env` | `file` | `none`) — значения нет. */
export type InventoryTokenSource = 'env' | 'file' | 'none'

/**
 * Строка потребителя: **только имена, метки и признак покрытия**.
 * Ни значения секрета, ни его маски здесь нет — блок инвентаря их не показывает.
 */
export interface SecretConsumerRow {
  /** Стабильный ключ строки (`<группа>:<id>`). */
  id: string
  /** Имя ресурса-потребителя (ключ, провайдер, MCP-сервер, метка подписки). */
  name: string
  /** Машинные метки ресурса (например способы использования SSH-ключа). */
  tags?: string[]
  /** Сколько переменных окружения stdio-сервера берут значение из vault. */
  envRefs?: number
  /** Источник токена `/metrics` (только для группы `metrics`). */
  tokenSource?: InventoryTokenSource
  /** Материал ресурса уже в vault (ссылка/запись найдена по метаданным). */
  inVault: boolean
}

/** Группа строк одного вида потребителя. */
export interface SecretConsumerGroup {
  kind: SecretConsumerKind
  rows: SecretConsumerRow[]
}

/** SSH-ключ (публичные метаданные — без материала, ADR-076). */
export interface InventorySshKey {
  id: string
  name: string
  usages?: readonly string[]
}

/** Провайдер: из списка видно только имя, ключ живёт в vault по конвенции. */
export interface InventoryProvider {
  name: string
}

/** Подписка webhooks: публичные метаданные (без signing-секрета). */
export interface InventoryWebhook {
  id: string
  label: string
}

/**
 * Запись реестра MCP в объёме, нужном инвентарю: ссылки на секреты
 * (`auth.kind: 'secret'`) и `config.envSecrets` — это **ссылки**, не значения.
 */
export interface InventoryMcpServer {
  name: string
  config?: {
    auth?: { kind?: string; secretId?: string } | null
    envSecrets?: Record<string, { secretId?: string } | null> | null
  } | null
}

/** Вход сборки строк потребителей (что удалось прочитать — остальное `undefined`). */
export interface InventoryConsumerSources {
  /** Имена записей vault инстанс-скоупа (для `ssh-`/`webhook-`/`*-api-key`/токенов). */
  vaultNames: ReadonlySet<string>
  /** id записей vault обоих скоупов (MCP ссылается по id). */
  vaultSecretIds: ReadonlySet<string>
  sshKeys?: readonly InventorySshKey[]
  providers?: readonly InventoryProvider[]
  mcp?: readonly InventoryMcpServer[]
  webhooks?: readonly InventoryWebhook[]
  /** Источник токена `/metrics`; `undefined` — статус не читали (роль/ошибка). */
  metricsToken?: InventoryTokenSource
}

/** Ссылки MCP-сервера на записи vault: id авторизации и id переменных окружения. */
function mcpSecretRefs(server: InventoryMcpServer): { auth: string | null; env: string[] } {
  const auth = server.config?.auth
  const authId =
    auth?.kind === 'secret' && typeof auth.secretId === 'string' && auth.secretId !== ''
      ? auth.secretId
      : null
  const envSecrets = server.config?.envSecrets ?? {}
  const env: string[] = []
  for (const ref of Object.values(envSecrets)) {
    const id = ref?.secretId
    if (typeof id === 'string' && id !== '') env.push(id)
  }
  return { auth: authId, env }
}

/**
 * Строки «где используется» по метаданным потребителей.
 *
 * Правила (значения не читаются ни на одном шаге):
 * - **MCP** — только серверы со ссылкой на vault (`auth.kind: 'secret'` либо
 *   `envSecrets`); покрытие проверяется по id записей обоих скоупов;
 * - **SSH-ключи** — все ключи: покрытие по имени записи `ssh-<id>`;
 * - **Провайдеры** — только те, у кого в vault есть запись `<provider>-api-key`
 *   (список `/providers` не отдаёт `apiKeySource` без детального запроса —
 *   ADMIN-only, поэтому признак выводится из конвенции имени);
 * - **Webhooks** — все подписки: покрытие по имени записи `webhook-<id>`
 *   (публичный DTO подписки `secretRef` не содержит);
 * - **Метрики/плагин** — известные записи инстанс-скоупа (`metrics-token`,
 *   `plugin-token`); у метрик ещё и источник токена из `/settings/metrics`.
 *
 * Группы без строк не попадают в результат: пустая секция «где используется»
 * только шумит.
 */
export function buildConsumerGroups(
  sources: InventoryConsumerSources,
): SecretConsumerGroup[] {
  const groups: SecretConsumerGroup[] = []

  const mcpRows: SecretConsumerRow[] = []
  for (const server of sources.mcp ?? []) {
    const { auth, env } = mcpSecretRefs(server)
    if (auth === null && env.length === 0) continue
    const ids = auth === null ? env : [auth, ...env]
    mcpRows.push({
      id: `mcp:${server.name}`,
      name: server.name,
      ...(auth !== null ? { tags: ['auth'] } : {}),
      ...(env.length > 0 ? { envRefs: env.length } : {}),
      inVault: ids.every((id) => sources.vaultSecretIds.has(id)),
    })
  }
  if (mcpRows.length > 0) groups.push({ kind: 'mcp', rows: mcpRows })

  const sshRows: SecretConsumerRow[] = (sources.sshKeys ?? []).map((key) => ({
    id: `sshKey:${key.id}`,
    name: key.name,
    ...(key.usages && key.usages.length > 0 ? { tags: [...key.usages] } : {}),
    inVault: sources.vaultNames.has(sshKeySecretName(key.id)),
  }))
  if (sshRows.length > 0) groups.push({ kind: 'sshKey', rows: sshRows })

  const providerRows: SecretConsumerRow[] = (sources.providers ?? [])
    .map((provider) => ({
      id: `provider:${provider.name}`,
      name: provider.name,
      inVault: sources.vaultNames.has(providerApiKeySecretName(provider.name)),
    }))
    .filter((row) => row.inVault)
  if (providerRows.length > 0) groups.push({ kind: 'provider', rows: providerRows })

  const webhookRows: SecretConsumerRow[] = (sources.webhooks ?? []).map((subscription) => ({
    id: `webhook:${subscription.id}`,
    name: subscription.label,
    inVault: sources.vaultNames.has(webhookSecretName(subscription.id)),
  }))
  if (webhookRows.length > 0) groups.push({ kind: 'webhook', rows: webhookRows })

  // Метрики: строка есть, когда известен статус токена либо запись в vault.
  const metricsInVault = sources.vaultNames.has(METRICS_TOKEN_SECRET_NAME)
  if (sources.metricsToken !== undefined || metricsInVault) {
    groups.push({
      kind: 'metrics',
      rows: [
        {
          id: 'metrics',
          name: METRICS_TOKEN_SECRET_NAME,
          ...(sources.metricsToken !== undefined ? { tokenSource: sources.metricsToken } : {}),
          inVault: metricsInVault,
        },
      ],
    })
  }

  // Плагин: отдельного статуса у API нет — показываем только существующую запись.
  if (sources.vaultNames.has(PLUGIN_TOKEN_SECRET_NAME)) {
    groups.push({
      kind: 'plugin',
      rows: [{ id: 'plugin', name: PLUGIN_TOKEN_SECRET_NAME, inVault: true }],
    })
  }

  return groups
}
