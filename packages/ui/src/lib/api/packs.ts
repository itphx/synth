// packs: домен API v2 (ADR-095) — реестр установок пакетов расширений (ADR-086 §5).
//
// Типы объявлены локально (как в соседних доменах): тянуть core в браузерный
// бандл нельзя (см. `packages/ui/AGENTS.md`).
//
// Правда чтения: в core — `requireAuth`, в managed (backend) — **ADMIN**
// (реестр инстанса, как service-keys/webhooks). Одобрение и снятие установки —
// только ADMIN (guard сервера); UI лишь прячет недоступное.

import { BASE_URL, fetchJSON } from './base'

/** Статус установки пакета в инстансе. */
export type PackInstallationStatus = 'active' | 'pending_approval' | 'disabled'

/**
 * Что именно пакет поставил в инстанс (id'ы установленных сущностей) —
 * нужно для снятия установки.
 */
export interface PackProvides {
  /** id установленных агентов. */
  agents: string[]
  /** id установленных скиллов. */
  skills: string[]
  /** id зарегистрированных MCP-серверов. */
  mcp: string[]
  /** id установленных пайплайнов. */
  pipelines: string[]
}

/**
 * ADR-106 Ф5: сводка контента полномочий пакета (`provides.authority`) —
 * роли/действия/цели/агенты, которые пакет приносит инстанцу.
 */
export interface PackAuthoritySummaryRole {
  /** id роли (уникален в пределах пакета). */
  id: string
  /** Отображаемое имя роли (если объявлено). */
  displayName?: string
  /** Домен роли. */
  domain: string
  /** Число грантов роли. */
  grants: number
  /** Число мутирующих грантов роли. */
  mutatingGrants: number
}

/** Доменное действие, объявленное пакетом. */
export interface PackAuthoritySummaryAction {
  /** id доменного действия. */
  id: string
  /** Признак мутирующего действия (информационный). */
  mutating: boolean
}

/** Вид цели, объявленный пакетом. */
export interface PackAuthoritySummaryTarget {
  /** Вид цели (`kind`). */
  kind: string
  /** Имя резолвера цели (если объявлен). */
  resolver?: string
}

/** Агент пакета с ролями и потолком. */
export interface PackAuthoritySummaryAgent {
  /** id агента. */
  id: string
  /** Роли агента (id из `provides.authority.roles[]`). */
  roles: string[]
  /** Потолок агента (id действий). */
  ceiling: string[]
}

/** Сводка контента полномочий пакета. */
export interface PackAuthoritySummary {
  roles: PackAuthoritySummaryRole[]
  actions: PackAuthoritySummaryAction[]
  targets: PackAuthoritySummaryTarget[]
  agents: PackAuthoritySummaryAgent[]
  totals: {
    roles: number
    actions: number
    targets: number
    agents: number
    grants: number
    mutatingGrants: number
  }
}

/**
 * ADR-164: секрет пакета, который ещё нужно привязать к MCP-записи.
 *
 * `reason`: `secret_not_found` — записи vault с таким именем нет (нужно
 * завести секрет и привязать), `binding_not_allowed` — секрет есть, но у
 * установщика не было права его привязать (нужен ADMIN).
 */
export interface PackSecretPending {
  /** Имя MCP-записи, которая ждёт привязки. */
  mcp: string
  /** Логическое имя секрета из манифеста (`provides.mcp[].auth.secretName`). */
  secretName: string
  reason: 'secret_not_found' | 'binding_not_allowed'
}

/**
 * ADR-164: привязанный секрет пакета (ссылка; значения здесь нет — оно в vault).
 */
export interface PackSecretBinding {
  mcp: string
  secretName: string
  /** id записи vault. */
  secretId: string
  /** Имя записи vault. */
  vaultName: string
  /** `true` — запись vault заведена установкой пакета (снимается вместе с ним). */
  ownedByPack: boolean
}

//
// PROP-165 §3: UI-панели аддона (`provides.ui` манифеста) — вкладки
// `addon-panel` в рабочей области. UI аддона раздаётся через прокси Synth
// `/api/v2/addons/:name/ui/*`, адрес стенда — поле записи пака `uiBaseUrl`.

/** Скоуп панели: какие параметры контекста передавать (PROP-165 §3). */
export type PackUiPanelScope = 'global' | 'project' | 'session'

/** Панель UI аддона (элемент `provides.ui.panels[]` манифеста). */
export interface PackUiPanel {
  /** id панели: kebab-case, уникален в паке. */
  id: string
  /** Подпись вкладки. */
  title: string
  /** Имя иконки из реестра Synth либо SVG-путь внутри пака. */
  icon?: string
  /** Путь внутри UI аддона (по умолчанию `/`). */
  path?: string
  /** Какие параметры контекста передавать панели (по умолчанию `global`). */
  scope?: PackUiPanelScope
}

/** `provides.ui` пакета: базовый путь UI аддона и его панели. */
export interface PackUiProvides {
  /** Путь монтирования UI аддона на его хосте (по умолчанию `/`). */
  basePath?: string
  /** Одна кнопка на рейке и одна вкладка `addon-<pack>` (решение владельца 2026-12-29). */
  singleTab?: boolean
  /** Панели аддона. */
  panels: PackUiPanel[]
}

/** Запись реестра установок пакетов расширений (ADR-086 §5). */
export interface PackInstallation {
  /** Имя пакета — уникально в инстансе, ключ записи. */
  name: string
  /** Версия пакета (semver). */
  version: string
  /** Класс расширения: `plugin`/`gateway`/`addon`/`pack`/`storage`. */
  kind: string
  /** Тип контент-пака (только для `kind: 'pack'`). */
  packType?: string
  /** Краткое описание. */
  description?: string
  /** Статус установки. */
  status: PackInstallationStatus
  /** Требуется ли подтверждение администратора. */
  requiresApproval: boolean
  /** Что пакет поставил в инстанс. */
  provides: PackProvides
  /**
   * ADR-106 Ф5: сводка контента полномочий пакета — есть у пакетов, которые
   * приносят `provides.authority`. Поля нет, если пакет полномочий не приносит.
   */
  authority?: PackAuthoritySummary
  /**
   * Сырой манифест пакета (есть в ответе `GET /packs/:name`) — источник
   * подробного состава ролей и грантов (`provides.authority.roles[].grants`).
   */
  manifest?: unknown
  /** ADR-164: привязанные секреты пакета (ссылки, без значений). */
  secretBindings?: PackSecretBinding[]
  /** ADR-164: секреты пакета, ожидающие привязки (MCP-записи выключены). */
  pendingSecretBindings?: PackSecretPending[]
  /**
   * PROP-165: UI-панели аддона (`provides.ui` манифеста). Поля нет, если
   * панели не объявлены.
   */
  ui?: PackUiProvides
  /** PROP-165: адрес стенда UI аддона (проксируется Synth). */
  uiBaseUrl?: string
  /** ISO-время установки. */
  installedAt: string
  /** ISO-время последней записи. */
  updatedAt: string
  /** Кто установил (userId/keyId установщика). */
  installedBy?: string
}

/** Ответ `GET /api/v2/packs` — реестр установок. */
export interface PacksListResponse {
  packs: PackInstallation[]
}

/**
 * ADR-166 §5: запись узкого read-роута `GET /api/v2/addons/ui-catalog` —
 * активный пак с непустыми UI-панелями. Значения `uiBaseUrl` здесь нет
 * (только признак `configured` — задан ли адрес UI), служебных полей записи
 * пака — тоже; роут доступен любому аутентифицированному.
 */
export interface AddonUiCatalogEntry {
  /** Имя пака. */
  name: string
  /** Версия пака (semver). */
  version: string
  /** Задан ли адрес UI аддона (`uiBaseUrl`). */
  configured: boolean
  /** `provides.ui.singleTab`: одна кнопка на рейке и одна вкладка `addon-<pack>`. */
  singleTab: boolean
  /** Панели `provides.ui.panels[]`. */
  panels: PackUiPanel[]
}

/** Ответ `GET /api/v2/addons/ui-catalog`. */
export interface AddonUiCatalogResponse {
  packs: AddonUiCatalogEntry[]
}

/**
 * Ответ `POST /api/v2/addons/:name/ui-session` — панельный токен для iframe
 * панели аддона.
 *
 * iframe панели живёт в `sandbox` **без** `allow-same-origin` (opaque origin
 * `'null'`): cookie сессии он не отправляет, поэтому запросы к прокси
 * `/api/v2/addons/:name/ui/*` идут с `Authorization: Bearer <token>` и
 * `credentials: 'omit'` (CORS прокси: `Access-Control-Allow-Origin: null`).
 * Значение токена в UI никуда, кроме моста, не попадает (в DOM/логах — нет).
 */
export interface AddonUiSession {
  /** Панельный токен (`synth_uipt_…`), действует до `expiresAt`. */
  token: string
  /** ISO-время истечения токена. */
  expiresAt: string
}

/** Ответ `POST /api/v2/packs/:name/approve` — результат фактической установки. */
export interface PackApprovalResult {
  installed: boolean
  requiresApproval: boolean
  name: string
  version: string
  provides: PackProvides
  /** Проблемы установки (не блокирующие), если сервер их вернул. */
  problems?: string[]
}

export const packsApi = {
  /**
   * ADR-166 §5: `GET /api/v2/addons/ui-catalog` — UI-панели активных паков
   * (любой аутентифицированный; для реек и вкладки `addon-panel`).
   */
  async getAddonUiCatalog(): Promise<AddonUiCatalogEntry[]> {
    const response = await fetchJSON<AddonUiCatalogResponse>(`${BASE_URL}/addons/ui-catalog`)
    return response.packs ?? []
  },

  /**
   * `POST /api/v2/addons/:name/ui-session` — панельный токен для iframe
   * панели (cookie-auth). Ошибки — как у прокси UI аддона: 404
   * `ADDON_UI_NOT_FOUND` (адрес UI не задан), 403 (service-key с
   * `allowedProjects`). Токен запрашивается перед показом iframe и продлевается
   * до истечения (`AddonPanelTab`).
   */
  async createAddonUiSession(packName: string): Promise<AddonUiSession> {
    return fetchJSON<AddonUiSession>(
      `${BASE_URL}/addons/${encodeURIComponent(packName)}/ui-session`,
      { method: 'POST' },
    )
  },

  // --- ADR-086 §5: реестр установок пакетов расширений ---
  /** GET /packs — реестр установок пакета. */
  async getPacks(): Promise<PackInstallation[]> {
    const response = await fetchJSON<PacksListResponse>(`${BASE_URL}/packs`)
    return response.packs ?? []
  },

  /** GET /packs/:name — одна установка. */
  async getPack(name: string): Promise<PackInstallation> {
    return fetchJSON<PackInstallation>(`${BASE_URL}/packs/${encodeURIComponent(name)}`)
  },

  /** POST /packs/:name/approve — одобрение пакета, ждущего подтверждения (ADMIN). */
  async approvePack(name: string): Promise<PackApprovalResult> {
    return fetchJSON<PackApprovalResult>(
      `${BASE_URL}/packs/${encodeURIComponent(name)}/approve`,
      { method: 'POST' },
    )
  },

  /** DELETE /packs/:name — снятие установки вместе с поставленными артефактами (ADMIN). */
  async uninstallPack(name: string): Promise<void> {
    await fetchJSON<void>(`${BASE_URL}/packs/${encodeURIComponent(name)}`, { method: 'DELETE' })
  },

  /**
   * PUT /packs/:name/ui-base-url — адрес стенда UI аддона (`uiBaseUrl`, только
   * ADMIN). `null` снимает адрес; прокси `/api/v2/addons/:name/ui/*` без
   * адреса отвечает 404.
   */
  async setPackUiBaseUrl(name: string, uiBaseUrl: string | null): Promise<PackInstallation> {
    return fetchJSON<PackInstallation>(
      `${BASE_URL}/packs/${encodeURIComponent(name)}/ui-base-url`,
      { method: 'PUT', body: JSON.stringify({ uiBaseUrl }) },
    )
  },

  /**
   * POST /packs/:name/bind-secret — привязка секрета vault к MCP-записи пакета
   * (ADR-164, только ADMIN). Секрет задаётся `secretId` или `secretName`
   * (instance-скоуп); значение секрета в теле не передаётся никогда.
   */
  async bindPackSecret(
    name: string,
    body: { mcp: string; secretId?: string; secretName?: string },
  ): Promise<{ bound: boolean; name: string; mcp: string; secretId: string; secretName: string }> {
    return fetchJSON<{ bound: boolean; name: string; mcp: string; secretId: string; secretName: string }>(
      `${BASE_URL}/packs/${encodeURIComponent(name)}/bind-secret`,
      { method: 'POST', body: JSON.stringify(body) },
    )
  },
}
