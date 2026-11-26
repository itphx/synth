// PROP-145 (фаза 5e): загрузка данных блока «Инвентарь» — только чтение,
// только метаданные.
//
// Источники (все — существующие эндпоинты, новых не заводим):
// | Источник | Что берём | Кому доступно |
// |----------|-----------|---------------|
// | `GET /secrets?scope=project&project_id=…` | метаданные проектных записей | участник проекта |
// | `GET /ssh-keys` | имена/способы использования ключей (без материала) | чтение — все |
// | `GET /providers` | имена провайдеров (ключ — в vault по конвенции) | чтение — все |
// | `GET /mcp/registry` | ссылки `auth`/`envSecrets` (не значения) | чтение — все |
// | `GET /webhooks` | метки подписок (без signing-секрета) | чтение — все |
// | `GET /settings/metrics` | источник токена `/metrics` (`env`/`file`/`none`) | ADMIN |
// | `GET /maintenance/doctor` | проверка `secrets-inventory` (`warn` → перечень) | ADMIN |
//
// Каждый источник читается **независимо**: отказ (роль, сеть, отсутствующий
// маршрут) не роняет блок — он деградирует (показывает то, что доступно), а UI
// отмечает недоступные группы. Значения секретов не запрашиваются ни одним
// вызовом: ответы `/secrets` — метаданные, `/providers` — маска ключа.
import type { VaultSecretMeta } from '@itphx/synth-shared/types'
import { synthApi } from '@/lib/api/synthApi'
import type {
  InventoryConsumerSources,
  InventoryMcpServer,
  InventoryProvider,
  InventorySshKey,
  InventoryTokenSource,
  InventoryWebhook,
} from './inventory'

/**
 * Сколько проектов опрашивается по одному на инвентарь.
 *
 * `GET /secrets` адресуется скоупом (проект — обязательная часть адреса),
 * поэтому «все проектные записи» — это N запросов по числу проектов. Предел
 * держит блок дешёвым на больших инстансах; когда проектов больше, UI честно
 * сообщает, сколько просканировано. Ошибки отдельных проектов (нет доступа)
 * просто не попадают в выборку.
 */
export const INVENTORY_PROJECT_LIMIT = 50

/** Проверка doctor, которую блок показывает предупреждением (PROP-145 фаза 5c). */
export const SECRETS_INVENTORY_CHECK_ID = 'secrets-inventory'

/** Предупреждение doctor `secrets-inventory`: перечень «должны переехать» + подсказка. */
export interface SecretsInventoryDoctorWarning {
  /** Факты проверки (`detail` ядра): имена файлов/записей, без содержимого. */
  detail: string
  /** Подсказка ядра (что сделать); `null` — подсказки нет. */
  hint: string | null
}

/** Данные блока «Инвентарь» (только метаданные). */
export interface SecretsInventoryData {
  /** Метаданные проектных записей (по доступным проектам). */
  projectItems: VaultSecretMeta[]
  /** Имена проектов по id — подпись скоупа в строке инвентаря. */
  projectNames: Record<string, string>
  /** Сколько проектов видно пользователю. */
  projectsTotal: number
  /** Сколько проектов опрошено (≤ `INVENTORY_PROJECT_LIMIT`). */
  projectsScanned: number
  /** Потребители секретов; `undefined` — источник недоступен (роль/ошибка). */
  sources: Pick<
    InventoryConsumerSources,
    'sshKeys' | 'providers' | 'mcp' | 'webhooks' | 'metricsToken'
  >
  /** Предупреждение doctor `secrets-inventory` (`warn`); иначе `null`. */
  doctorWarn: SecretsInventoryDoctorWarning | null
}

/** Пустой снимок: используется, пока ничего не прочитано (и при полном отказе). */
export const EMPTY_INVENTORY_DATA: SecretsInventoryData = {
  projectItems: [],
  projectNames: {},
  projectsTotal: 0,
  projectsScanned: 0,
  sources: {},
  doctorWarn: null,
}

/** Результат одного источника: значение либо `undefined` (недоступно). */
async function settle<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call()
  } catch {
    // Отказ источника — деградация, а не падение блока: текст ошибки не нужен
    // (он не про секреты, а роль/сеть), поэтому и не сохраняем.
    return undefined
  }
}

/** Предупреждение `secrets-inventory` из результата doctor (только `warn`). */
function doctorWarningOf(result: unknown): SecretsInventoryDoctorWarning | null {
  const checks = (result as { checks?: unknown } | null | undefined)?.checks
  if (!Array.isArray(checks)) return null
  const check = checks.find(
    (item): item is { id: string; status: string; detail?: string; hint?: string } =>
      typeof (item as { id?: unknown } | null)?.id === 'string' &&
      (item as { id: string }).id === SECRETS_INVENTORY_CHECK_ID,
  )
  if (!check || check.status !== 'warn') return null
  return {
    detail: check.detail ?? '',
    hint: check.hint ?? null,
  }
}

/** Ответ `/ssh-keys` → строки инвентаря (без материала: API его не отдаёт). */
function toSshKeys(value: unknown): InventorySshKey[] {
  if (!Array.isArray(value)) return []
  const keys: InventorySshKey[] = []
  for (const item of value) {
    const entry = item as { id?: unknown; name?: unknown; usages?: unknown } | null
    if (typeof entry?.id !== 'string' || typeof entry.name !== 'string') continue
    const usages = Array.isArray(entry.usages)
      ? entry.usages.filter((usage): usage is string => typeof usage === 'string')
      : undefined
    keys.push({ id: entry.id, name: entry.name, ...(usages ? { usages } : {}) })
  }
  return keys
}

/** Ответ `/providers` → имена провайдеров (ключ и его маска инвентарю не нужны). */
function toProviders(value: unknown): InventoryProvider[] {
  const providers = (value as { providers?: unknown } | null | undefined)?.providers
  if (!Array.isArray(providers)) return []
  const names: InventoryProvider[] = []
  for (const item of providers) {
    const name = (item as { name?: unknown } | null)?.name
    if (typeof name === 'string' && name !== '') names.push({ name })
  }
  return names
}

/** Ответ `/mcp/registry` → записи в объёме ссылок на секреты. */
function toMcpServers(value: unknown): InventoryMcpServer[] {
  const entries = (value as { entries?: unknown } | null | undefined)?.entries
  if (!Array.isArray(entries)) return []
  const servers: InventoryMcpServer[] = []
  for (const item of entries) {
    const entry = item as
      | {
          name?: unknown
          config?: {
            auth?: { kind?: string; secretId?: string } | null
            envSecrets?: Record<string, { secretId?: string } | null> | null
          } | null
        }
      | null
    if (typeof entry?.name !== 'string' || entry.name === '') continue
    servers.push({ name: entry.name, config: entry.config ?? null })
  }
  return servers
}

/** Ответ `/webhooks` → подписки (метка + id; signing-секрет API не отдаёт). */
function toWebhooks(value: unknown): InventoryWebhook[] {
  const subscriptions = (value as { subscriptions?: unknown } | null | undefined)?.subscriptions
  if (!Array.isArray(subscriptions)) return []
  const hooks: InventoryWebhook[] = []
  for (const item of subscriptions) {
    const entry = item as { id?: unknown; label?: unknown } | null
    if (typeof entry?.id !== 'string') continue
    hooks.push({ id: entry.id, label: typeof entry.label === 'string' ? entry.label : entry.id })
  }
  return hooks
}

/** Источник bearer-токена `/metrics` из `GET /settings/metrics` (значения нет). */
function toMetricsToken(value: unknown): InventoryTokenSource | undefined {
  const token = (value as { token?: { source?: unknown } } | null | undefined)?.token
  const source = token?.source
  return source === 'env' || source === 'file' || source === 'none' ? source : undefined
}

/**
 * Читает данные инвентаря одним проходом (все источники — параллельно).
 *
 * `canReadDoctor` — признак роли `ADMIN`: `/maintenance/doctor` отвечает только
 * ей, поэтому остальным роль не дёргаем лишний запрос (блок просто не покажет
 * предупреждение). Даже при `true` отказ источника не ломает блок.
 *
 * Функция **никогда не бросает**: полный отказ даёт пустой снимок.
 */
export async function loadSecretsInventory(opts: {
  canReadDoctor: boolean
}): Promise<SecretsInventoryData> {
  const [projectsValue, sshValue, providersValue, mcpValue, webhooksValue, metricsValue, doctorValue] =
    await Promise.all([
      settle(async () => await synthApi.getProjects()),
      settle(async () => await synthApi.listSshKeys()),
      settle(async () => await synthApi.getProviders()),
      settle(async () => await synthApi.getMcpRegistry()),
      settle(async () => await synthApi.getWebhookSubscriptions()),
      // `synthApi.get` — runtime-настройки наблюдаемости (`GET /settings/metrics`).
      settle(async () => await synthApi.get()),
      opts.canReadDoctor ? settle(async () => await synthApi.getDoctor()) : Promise.resolve(undefined),
    ])

  const projects = Array.isArray(projectsValue) ? projectsValue : []
  const scanned = projects.slice(0, INVENTORY_PROJECT_LIMIT)
  const projectNames: Record<string, string> = {}
  for (const project of scanned) {
    if (typeof project.id !== 'string') continue
    projectNames[project.id] = typeof project.name === 'string' ? project.name : project.id
  }

  // Проектные записи: по запросу на проект, ошибки проектов проглатываются
  // (`settle`): нет доступа к проекту — его записей в инвентаре и не будет.
  const projectPages = await Promise.all(
    Object.keys(projectNames).map((projectId) =>
      settle(
        async () =>
          await synthApi.listSecrets({ scope: 'project', projectId }),
      ),
    ),
  )
  const projectItems: VaultSecretMeta[] = []
  for (const page of projectPages) {
    if (page && Array.isArray(page.secrets)) projectItems.push(...page.secrets)
  }

  const sshKeys = sshValue === undefined ? undefined : toSshKeys(sshValue)
  const providers = providersValue === undefined ? undefined : toProviders(providersValue)
  const mcp = mcpValue === undefined ? undefined : toMcpServers(mcpValue)
  const webhooks = webhooksValue === undefined ? undefined : toWebhooks(webhooksValue)
  const metricsToken = metricsValue === undefined ? undefined : toMetricsToken(metricsValue)

  return {
    projectItems,
    projectNames,
    projectsTotal: projects.length,
    projectsScanned: Object.keys(projectNames).length,
    sources: {
      ...(sshKeys !== undefined ? { sshKeys } : {}),
      ...(providers !== undefined ? { providers } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
      ...(webhooks !== undefined ? { webhooks } : {}),
      ...(metricsToken !== undefined ? { metricsToken } : {}),
    },
    doctorWarn: doctorWarningOf(doctorValue),
  }
}
