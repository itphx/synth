// PROP-145 (фаза 5e): загрузка данных блока «Инвентарь» — только чтение,
// только метаданные.
//
// Источники (все — существующие эндпоинты, новых не заводим):
// | Источник | Что берём | Кому доступно |
// |----------|-----------|---------------|
// | `GET /projects` | метки проектов для скоупа записи | чтение — все |
// | `GET /secrets?scope=project&project_id=…` | метаданные проектных записей | участник проекта |
// | `GET /maintenance/doctor` | проверка `secrets-inventory` (`warn` → перечень) | ADMIN |
//
// Ссылки потребителей («где используется») блок не собирает: их показывает
// карточка конкретного секрета (`SecretCard`, `GET /secrets/:id/refs`) — там
// ссылка стоит рядом с записью, к которой относится.
//
// Каждый источник читается **независимо**: отказ (роль, сеть, отсутствующий
// маршрут) не роняет блок — он деградирует (показывает то, что доступно).
// Значения секретов не запрашиваются ни одним вызовом: ответ `/secrets` —
// метаданные.
import type { VaultSecretMeta } from '@itphx/synth-shared/types'
import { synthApi } from '@/lib/api/synthApi'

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
  /** Предупреждение doctor `secrets-inventory` (`warn`); иначе `null`. */
  doctorWarn: SecretsInventoryDoctorWarning | null
}

/** Пустой снимок: используется, пока ничего не прочитано (и при полном отказе). */
export const EMPTY_INVENTORY_DATA: SecretsInventoryData = {
  projectItems: [],
  projectNames: {},
  projectsTotal: 0,
  projectsScanned: 0,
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
  const [projectsValue, doctorValue] = await Promise.all([
    settle(async () => await synthApi.getProjects()),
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

  return {
    projectItems,
    projectNames,
    projectsTotal: projects.length,
    projectsScanned: Object.keys(projectNames).length,
    doctorWarn: doctorWarningOf(doctorValue),
  }
}
