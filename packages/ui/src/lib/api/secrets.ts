// secrets: домен API v2 (ADR-095) — PROP-145: единый слой секретов (vault).
//
// Контракт — `POST/GET/PATCH/DELETE /api/v2/secrets*` (`core/src/server/routes/secrets.ts`,
// docs/API_V2.md §5.46). **Значение секрета не приходит ни одним ответом**:
// наружу идёт `VaultSecretMeta` — необратимая маска (`mask`), вид, срок и
// счётчики. Значение уходит только на входе (`createSecret`/`rotateSecret`).
//
// Скоуп — часть адреса: `scope: 'instance'` не имеет `project_id`,
// `scope: 'project'` требует его (иначе сервер отвечает 400
// `PROJECT_REQUIRED`/`SCOPE_MISMATCH`, PROP-145).
//
// Жизненный цикл записи (ADR-151): `POST /secrets` без `value` даёт `pending`
// (значение вписывают `rotateSecret`), `revokeSecret`/`restoreSecret` —
// обратимый отзыв и возврат в строй, `patchSecret` с `expires_at` — продление
// срока. Состояние в ответах приходит готовым (`VaultSecretMeta.state`).

import type {
  VaultSecretKind,
  VaultSecretKindSpec,
  VaultSecretMeta,
  VaultSecretScope,
  VaultSecretScopeRef,
  VaultSecretState,
} from '@itphx/synth-shared'
import { BASE_URL, fetchJSON } from './base'

/**
 * Состояние записи vault (`pending`/`active`/`expired`/`revoked`, ADR-151).
 *
 * Приходит **готовым** в метаданных (`VaultSecretMeta.state`): сервер считает
 * его из данных записи, поэтому клиент не складывает `expiresAt`/`revokedAt` и
 * «материал есть» сам — расхождение правил исключено. Псевдоним нужен, чтобы
 * UI-код не тянул полный тип модели ради одного union'а.
 */
export type SecretState = VaultSecretState

/** Страница-сводка списка секретов (ADR-118 §4). */
export interface SecretsPage {
  secrets: VaultSecretMeta[]
  total: number
  offset: number
  limit: number
  next_offset: number | null
}

/** Вид потребителя, ссылающегося на секрет (`GET /secrets/:id/refs`). */
export type VaultSecretRefKind =
  | 'mcp'
  | 'provider'
  | 'sshKey'
  | 'webhook'
  | 'metrics'
  | 'plugin'
  | 'proxy'
  | 'session'

/**
 * Ссылка потребителя на секрет (PROP-145 «Ссылки из потребителей»).
 *
 * Сервер перечисляет **все** группы потребителей (`kind`), каждая — своими
 * полями подписи: MCP-сервер/провайдер/SSH-ключ/метрики/плагин — `name`,
 * вебхук — `label`, профиль прокси — `profile`, сессия — `id` и `title`
 * (в UI сессии не перечисляются: показывается только их количество).
 *
 * Форма **расширяемая и необязательная по подписи**: старый сервер отдаёт только
 * `mcp`, новый добавляет группы. Поэтому поля подписи опциональны, а разбор
 * (`lib/vault/secretRefs.ts`) читает первое непустое из алиасов и не падает на
 * неизвестном виде. Значений секретов в ссылках нет и быть не может.
 */
export interface VaultSecretRef {
  kind: VaultSecretRefKind
  /** Имя ресурса-потребителя (MCP-сервер, провайдер, SSH-ключ, метрики, плагин). */
  name?: string
  /** Метка подписки webhooks (`kind: 'webhook'`). */
  label?: string
  /** Имя профиля прокси (`kind: 'proxy'`). */
  profile?: string
  /** Заголовок сессии (`kind: 'session'`; в UI сессии не перечисляются). */
  title?: string
  /** Адрес ресурса-потребителя (SSH-ключ, подписка webhook, сессия) — не секрет. */
  id?: string
  /** Скоуп потребителя: `null` — instance-запись, иначе `projectId` (PROP-146). */
  scopeId?: string | null
  /** Источник записи (`instance`/`project`). */
  origin?: string
}

/** Сводка для вкладки «Управление» (`GET /secrets/status`). */
export interface VaultSecretsStatus {
  counts: { instance: number; projects: number }
  /** `env` | `config` | `file` | `none` — значения ключа в ответе нет. */
  masterKeySource: string
  doctor: { status: string; detail: string | null }
  plaintextFindings: string[]
}

/** Результат ротации мастер-ключа (`POST /secrets/rotate-master-key`). */
export interface RotateMasterKeyResult {
  rotated: number
  skipped: number
}

/** Адрес скоупа для query: `instance` — без `project_id`, `project` — с ним. */
export function secretsScopeQuery(ref: VaultSecretScopeRef): string {
  const params = new URLSearchParams()
  params.set('scope', ref.scope)
  // `instance` с `project_id` сервер отвергает (`SCOPE_MISMATCH`) — не отправляем.
  if (ref.scope === 'project') params.set('project_id', ref.projectId ?? '')
  return params.toString()
}

/** Фильтры списка (сервер: `kind` — точный вид, `name` — точное имя). */
export interface SecretsListParams {
  kind?: VaultSecretKind
  name?: string
  offset?: number
  limit?: number
}

/** Тело создания (`POST /secrets`): значение на входе, наружу — метаданные. */
export interface SecretCreateInput {
  name: string
  /** Необязательное описание записи (PROP-145, шаг 2c, до 500 символов). */
  description?: string
  scope: VaultSecretScope
  /** Обязателен для `scope: 'project'` (иначе 400 `PROJECT_REQUIRED`). */
  project_id?: string
  kind: VaultSecretKind
  /** Значение секрета — write-only, в ответ не попадает. */
  value: string
  /**
   * Refresh-токен OAuth (`kind: 'oauth2'`) — **отдельное** поле тела
   * (PROP-145): сервер шифрует его в том же материале (`refreshEnc`), наружу
   * приходит только признак `hasRefresh`.
   */
  refresh_value?: string
  /** Параметры использования (для `token` — `header`/`prefix`); значения нет. */
  kind_spec?: VaultSecretKindSpec
  expires_at?: string
}

/**
 * Тело PATCH (`/secrets/:id`): **только метаданные**.
 *
 * Значение меняет отдельный маршрут `rotateSecret`; вид и скоуп неизменяемы
 * (сервер отвечает 400) — поэтому их в теле нет. `expires_at` — путь «продлить
 * срок» у истёкшей записи (состояние пересчитывает сервер).
 */
export interface SecretPatchInput {
  name?: string
  /** Описание записи; `''` — удалить описание (PROP-145, шаг 2c). */
  description?: string
  kind_spec?: VaultSecretKindSpec
  expires_at?: string
}

export const secretsApi = {
  /** `GET /secrets` — список метаданных скоупа (значений нет). */
  async listSecrets(ref: VaultSecretScopeRef, params: SecretsListParams = {}): Promise<SecretsPage> {
    const query = new URLSearchParams(secretsScopeQuery(ref))
    if (params.kind) query.set('kind', params.kind)
    if (params.name) query.set('name', params.name)
    if (params.offset !== undefined) query.set('offset', String(params.offset))
    if (params.limit !== undefined) query.set('limit', String(params.limit))
    return fetchJSON<SecretsPage>(`${BASE_URL}/secrets?${query.toString()}`)
  },

  /** `GET /secrets/:id` — метаданные одной записи (значения нет). */
  async getSecret(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta> {
    return fetchJSON<VaultSecretMeta>(
      `${BASE_URL}/secrets/${encodeURIComponent(id)}?${secretsScopeQuery(ref)}`,
    )
  },

  /** `POST /secrets` — создание (значение на входе) → метаданные. */
  async createSecret(input: SecretCreateInput): Promise<VaultSecretMeta> {
    return fetchJSON<VaultSecretMeta>(`${BASE_URL}/secrets`, {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  /** `PATCH /secrets/:id` — имя, описание, параметры использования и срок (без значения). */
  async patchSecret(
    ref: VaultSecretScopeRef,
    id: string,
    patch: SecretPatchInput,
  ): Promise<VaultSecretMeta> {
    return fetchJSON<VaultSecretMeta>(
      `${BASE_URL}/secrets/${encodeURIComponent(id)}?${secretsScopeQuery(ref)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    )
  },

  /**
   * `POST /secrets/:id/rotate` — замена значения (материал перешифрован).
   *
   * `refreshValue` — новый refresh-токен OAuth (PROP-145): уходит отдельным
   * полем `refresh_value`, не задан — refresh-токен записи не меняется.
   */
  async rotateSecret(
    ref: VaultSecretScopeRef,
    id: string,
    value: string,
    refreshValue?: string,
  ): Promise<VaultSecretMeta> {
    return fetchJSON<VaultSecretMeta>(
      `${BASE_URL}/secrets/${encodeURIComponent(id)}/rotate?${secretsScopeQuery(ref)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          value,
          ...(refreshValue !== undefined && refreshValue !== ''
            ? { refresh_value: refreshValue }
            : {}),
        }),
      },
    )
  },

  /**
   * `POST /secrets/:id/revoke` — отзыв записи (ADR-151) → метаданные `revoked`.
   *
   * Материал сохраняется: `restoreSecret` вернёт запись в строй без перевыпуска
   * значения, поэтому отзыв — обратимая операция (в отличие от удаления).
   */
  async revokeSecret(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta> {
    return fetchJSON<VaultSecretMeta>(
      `${BASE_URL}/secrets/${encodeURIComponent(id)}/revoke?${secretsScopeQuery(ref)}`,
      { method: 'POST', body: JSON.stringify({}) },
    )
  },

  /**
   * `POST /secrets/:id/restore` — возврат отозванной записи в строй (ADR-151).
   *
   * Состояние пересчитывается сервером по данным записи (`active`/`expired`/
   * `pending`): «восстановили» не значит «активен» — срок мог истечь.
   */
  async restoreSecret(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta> {
    return fetchJSON<VaultSecretMeta>(
      `${BASE_URL}/secrets/${encodeURIComponent(id)}/restore?${secretsScopeQuery(ref)}`,
      { method: 'POST', body: JSON.stringify({}) },
    )
  },

  /** `DELETE /secrets/:id` — удаление; со ссылками потребителей → 409 `SECRET_IN_USE`. */
  async deleteSecret(ref: VaultSecretScopeRef, id: string): Promise<void> {
    await fetchJSON<void>(`${BASE_URL}/secrets/${encodeURIComponent(id)}?${secretsScopeQuery(ref)}`, {
      method: 'DELETE',
    })
  },

  /** `GET /secrets/:id/refs` — кто ссылается (MCP, провайдеры, ключи, вебхуки, …). */
  async getSecretRefs(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretRef[]> {
    const response = await fetchJSON<{ refs?: VaultSecretRef[] }>(
      `${BASE_URL}/secrets/${encodeURIComponent(id)}/refs?${secretsScopeQuery(ref)}`,
    )
    // Ответ без `refs` (старый/урезанный сервер) — пустой список, а не падение.
    return Array.isArray(response.refs) ? response.refs : []
  },

  /** `GET /secrets/status` — счётчики, источник мастер-ключа и проверка doctor. */
  async getSecretsStatus(): Promise<VaultSecretsStatus> {
    return fetchJSON<VaultSecretsStatus>(`${BASE_URL}/secrets/status`)
  },

  /**
   * `POST /secrets/rotate-master-key` — перешифровка всех записей vault.
   *
   * Необратимая операция: сервер требует явный `{confirm: true}`. В
   * БД-контуре отвечает `409 ROTATION_UNSUPPORTED` (лечение — CLI).
   */
  async rotateMasterKey(): Promise<RotateMasterKeyResult> {
    return fetchJSON<RotateMasterKeyResult>(`${BASE_URL}/secrets/rotate-master-key`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    })
  },
}

/**
 * Машинные коды отказа контура секретов (PROP-145, docs/API_V2.md §5.46).
 *
 * Тексты сервера локализованы, но UI показывает **свою** формулировку по коду:
 * код стабилен, текст может меняться. `CONFLICT` — занятое имя
 * (`duplicate_name` порта).
 */
export const SECRET_ERROR_CODES = [
  'PROJECT_REQUIRED',
  'SCOPE_MISMATCH',
  'SECRET_IN_USE',
  // ADR-151: запись создана без значения (`pending`) — использовать нечего.
  'SECRET_NOT_INITIALIZED',
  // ADR-151: запись отозвана (`revoked`) — использование запрещено до `restore`.
  'SECRET_REVOKED',
  'ROTATION_UNSUPPORTED',
  'CONFLICT',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'encryption_unavailable',
  'decrypt_failed',
  'hash_not_revealable',
] as const

export type SecretErrorCode = (typeof SECRET_ERROR_CODES)[number]

/** Машинный код отказа из ошибки `fetchJSON` (`code` кладётся в Error). */
export function secretErrorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** Ошибка контура секретов с конкретным машинным кодом. */
export function isSecretError(err: unknown, code: SecretErrorCode): boolean {
  return secretErrorCode(err) === code
}
