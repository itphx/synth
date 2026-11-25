/**
 * PROP-145: поля значения секрета **по видам** — валидация и сборка полезной
 * нагрузки (значение, `kindSpec`, refresh-токен).
 *
 * Модуль чистый (без React и без сети), поэтому правила проверки живут в одном
 * месте и одинаково применяются формой создания (`SecretForm`) и формой
 * ротации (`SecretCard`): расхождение правил между ними невозможно.
 *
 * Инварианты PROP-145, которые здесь обеспечены:
 * - значение секрета **никогда** не попадает в текст ошибки — ошибка это
 *   машинный код, i18n-ключ подбирается по нему (`SECRET_VALIDATION_MESSAGE_KEYS`);
 * - `kindSpec` не содержит значения: только параметры использования
 *   (`header`/`prefix`, `provider`/`scopes`, `username`, `publicKey`);
 * - `basic` склеивается в `login:password` (формат `kind: 'basic'`), логин
 *   дополнительно уходит в `kindSpec.username`;
 * - refresh-токен OAuth — **отдельное поле** тела запроса (`refresh_value`), а
 *   не часть `value`.
 */

import {
  DEFAULT_TOKEN_HEADER,
  DEFAULT_TOKEN_PREFIX,
  VAULT_SECRET_DESCRIPTION_MAX,
} from '@itphx/synth-shared/types'
import type {
  VaultSecretKind,
  VaultSecretKindSpec,
  VaultSecretMeta,
  VaultSecretScope,
} from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/secrets'

/**
 * Машинные коды ошибок валидации. Ключ подписи — `secrets.form.error.<code>`
 * (общие случаи `nameRequired`/`valueRequired` переиспользуют прежние ключи,
 * см. `SECRET_VALIDATION_MESSAGE_KEYS`).
 */
export type SecretValidationCode =
  | 'nameRequired'
  | 'valueRequired'
  | 'valueEdgeSpaces'
  | 'headerInvalid'
  | 'loginRequired'
  | 'loginColon'
  | 'passwordRequired'
  | 'pemEmpty'
  | 'pemSingleLine'
  | 'pemNoBegin'
  | 'pemNoEnd'
  | 'pemUnbalanced'
  | 'pemLabelMismatch'
  | 'pemPublicFormat'
  | 'keypairSame'
  | 'dsnInvalid'
  | 'dsnNoHost'
  | 'providerRequired'
  | 'scopesInvalid'
  | 'descriptionTooLong'

/** Поля формы, у которых может быть инлайн-ошибка (подпись — под полем). */
export type SecretFieldKey =
  | 'name'
  | 'value'
  | 'login'
  | 'password'
  | 'header'
  | 'publicKey'
  | 'provider'
  | 'scopes'
  | 'description'

/** Ошибки по полям: пусто — форма валидна (кнопка «Создать» активна). */
export type SecretValidationErrors = Partial<Record<SecretFieldKey, SecretValidationCode>>

/** Код ошибки → ключ подписи в UI-словаре. */
export const SECRET_VALIDATION_MESSAGE_KEYS: Record<SecretValidationCode, string> = {
  nameRequired: 'secrets.form.nameRequired',
  valueRequired: 'secrets.form.valueRequired',
  valueEdgeSpaces: 'secrets.form.error.valueEdgeSpaces',
  headerInvalid: 'secrets.form.error.headerInvalid',
  loginRequired: 'secrets.form.error.loginRequired',
  loginColon: 'secrets.form.error.loginColon',
  passwordRequired: 'secrets.form.error.passwordRequired',
  pemEmpty: 'secrets.form.error.pemEmpty',
  pemSingleLine: 'secrets.form.error.pemSingleLine',
  pemNoBegin: 'secrets.form.error.pemNoBegin',
  pemNoEnd: 'secrets.form.error.pemNoEnd',
  pemUnbalanced: 'secrets.form.error.pemUnbalanced',
  pemLabelMismatch: 'secrets.form.error.pemLabelMismatch',
  pemPublicFormat: 'secrets.form.error.pemPublicFormat',
  keypairSame: 'secrets.form.error.keypairSame',
  dsnInvalid: 'secrets.form.error.dsnInvalid',
  dsnNoHost: 'secrets.form.error.dsnNoHost',
  providerRequired: 'secrets.form.error.providerRequired',
  scopesInvalid: 'secrets.form.error.scopesInvalid',
  descriptionTooLong: 'secrets.form.error.descriptionTooLong',
}

/**
 * Состояние формы секрета (PROP-145). Поля значения показаны по виду
 * (`kind`), поля метаданных (`name`, `header`/`prefix`, `provider`/`scopes`,
 * `publicKey`, `expiresAt`) доступны и при правке записи.
 */
export interface SecretFormValues {
  name: string
  /**
   * Необязательное описание записи (PROP-145, шаг 2c): для чего секрет; лимит —
   * `VAULT_SECRET_DESCRIPTION_MAX`. Живёт в метаданных, не в материале.
   */
  description: string
  kind: VaultSecretKind
  /** Основное значение вида: токен, PEM, DSN, хешируемое значение, access token, приватный ключ. */
  value: string
  /** Логин (`basic`); пароль — отдельным полем и в `value` не выводится. */
  login: string
  /** Пароль (`basic`). */
  password: string
  /** Заголовок передачи токена (`token`). */
  header: string
  /** Префикс значения заголовка (`token`); пустой допустим. */
  prefix: string
  /** Публичный ключ пары (`keypair`, опционально) — уходит в `kindSpec`. */
  publicKey: string
  /** OAuth-провайдер (`oauth2`). */
  provider: string
  /** Строка scope'ов через пробел/запятую (`oauth2`) — нормализуется к массиву. */
  scopes: string
  /** Refresh-токен (`oauth2`, опционально) — отдельное поле тела запроса. */
  refreshToken: string
  /** Срок действия (ISO-8601; пусто — бессрочно). */
  expiresAt: string
}

/** Пустые значения формы (вид по умолчанию — `token`, как и в UI). */
export function emptySecretFormValues(kind: VaultSecretKind = 'token'): SecretFormValues {
  return {
    name: '',
    description: '',
    kind,
    value: '',
    login: '',
    password: '',
    header: DEFAULT_TOKEN_HEADER,
    prefix: DEFAULT_TOKEN_PREFIX,
    publicKey: '',
    provider: '',
    scopes: '',
    refreshToken: '',
    expiresAt: '',
  }
}

/**
 * Значения формы из записи: вид и `kindSpec` дают заголовок/префикс токена,
 * логин, провайдера со scope'ами и публичный ключ. **Значения в форме правки
 * нет** — оно write-only и меняется только ротацией (PROP-145).
 */
export function secretFormValues(secret?: VaultSecretMeta | null): SecretFormValues {
  const base = emptySecretFormValues(secret?.kind ?? 'token')
  if (!secret) return base
  const spec = secret.kindSpec
  return {
    ...base,
    name: secret.name,
    description: secret.description ?? '',
    header: spec?.header ?? DEFAULT_TOKEN_HEADER,
    prefix: spec?.prefix ?? DEFAULT_TOKEN_PREFIX,
    login: spec?.username ?? '',
    publicKey: spec?.publicKey ?? '',
    provider: spec?.provider ?? '',
    scopes: (spec?.scopes ?? []).join(' '),
    expiresAt: secret.expiresAt ?? '',
  }
}

/** HTTP-имя токена (RFC 7230 §3.2.6): `Authorization`, `X-Api-Key`, `x-*`. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u

/** Слово scope (`openid`, `repo:read`, `read:user`). */
const SCOPE_PATTERN = /^[A-Za-z0-9._:/-]+$/u

/** Строки PEM-маркеров: `BEGIN`/`END` с меткой (`RSA PRIVATE KEY`, `PUBLIC KEY`). */
const PEM_BEGIN_PATTERN = /-----BEGIN ([A-Z0-9 ]{1,64})-----/gu
const PEM_END_PATTERN = /-----END ([A-Z0-9 ]{1,64})-----/gu

/** Метки, допустимые для публичного ключа пары (`keypair`). */
export const PUBLIC_KEY_LABELS: readonly string[] = ['PUBLIC KEY', 'RSA PUBLIC KEY']

/** Схемы DSN, у которых хоста может не быть (`file:///path`). */
const HOSTLESS_DSN_SCHEMES = new Set(['file'])

/** `scheme://…` — тело DSN без пробелов внутри. */
const DSN_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(\S*)$/u

/**
 * Разбор строки scope'ов: через пробел и/или запятую, без дублей, порядок
 * сохраняется (`openid, repo read` → `['openid', 'repo', 'read']`).
 */
export function parseScopes(raw: string): string[] {
  const result: string[] = []
  for (const part of raw.split(/[\s,]+/u)) {
    const scope = part.trim()
    if (scope === '' || result.includes(scope)) continue
    result.push(scope)
  }
  return result
}

/** Все ли scope'ы — валидные слова (пустая строка допустима). */
export function areScopesValid(raw: string): boolean {
  const scopes = parseScopes(raw)
  return scopes.every((scope) => SCOPE_PATTERN.test(scope))
}

/**
 * Проверка PEM-материала (PROP-145): несколько строк, начинается с
 * `-----BEGIN `, парные `-----END `, баланс BEGIN/END и совпадение метк.
 *
 * `allowedLabels` ограничивает метки (для публичного ключа — `PUBLIC KEY`/
 * `RSA PUBLIC KEY`). Возвращает код проблемы либо `null`.
 */
export function pemProblem(
  raw: string,
  options: { allowedLabels?: readonly string[] } = {},
): SecretValidationCode | null {
  const text = raw.trim()
  if (text === '') return 'pemEmpty'
  // «Несколько строк»: однострочная запись — почти всегда вставка без переводов.
  if (!text.includes('\n')) return 'pemSingleLine'
  if (!text.startsWith('-----BEGIN ')) return 'pemNoBegin'

  const begins = [...text.matchAll(PEM_BEGIN_PATTERN)].map((match) => match[1]!.trim())
  const ends = [...text.matchAll(PEM_END_PATTERN)].map((match) => match[1]!.trim())
  if (begins.length === 0) return 'pemNoBegin'
  if (ends.length === 0) return 'pemNoEnd'
  if (begins.length !== ends.length) return 'pemUnbalanced'
  const sortedBegins = [...begins].sort()
  const sortedEnds = [...ends].sort()
  if (sortedBegins.some((label, index) => label !== sortedEnds[index])) return 'pemLabelMismatch'

  if (options.allowedLabels) {
    const allowed = options.allowedLabels
    if (sortedBegins.some((label) => !allowed.includes(label))) return 'pemPublicFormat'
  }
  return null
}

/**
 * Проверка DSN (PROP-145): валидный URI `scheme://…`; для схем с хостом
 * (`http(s)`, `postgres`, `mysql`, `redis` и подобные) хост обязателен.
 *
 * Пароль из строки подключения **никуда не выводится**: код ошибки не содержит
 * значения (в UI значение живёт в поле `type="password"`).
 */
export function dsnProblem(raw: string): SecretValidationCode | null {
  const text = raw.trim()
  if (text === '') return 'valueRequired'
  const match = DSN_PATTERN.exec(text)
  if (!match) return 'dsnInvalid'
  const scheme = match[1]!.toLowerCase()
  if (HOSTLESS_DSN_SCHEMES.has(scheme)) return null
  const rest = match[2] ?? ''
  // Authority — до первого `/`, `?` или `#`; userinfo (`user:pass@`) отбрасываем.
  const authority = rest.split(/[/?#]/u, 1)[0] ?? ''
  const host = authority.slice(authority.lastIndexOf('@') + 1)
  // Порт (`:5432`) и IPv6-обвязка (`[::1]:6379`) хостом не являются.
  const hostname = host.replace(/:\d+$/u, '').replace(/^\[|\]$/gu, '')
  if (hostname === '') return 'dsnNoHost'
  return null
}

/** Проверка значения `token`: непустое и без пробелов по краям. */
function tokenValueProblem(raw: string): SecretValidationCode | null {
  if (raw === '') return 'valueRequired'
  if (raw !== raw.trim()) return 'valueEdgeSpaces'
  return null
}

/** Проверка полей значения по виду (без метаданных). */
function validateValueFields(values: SecretFormValues): SecretValidationErrors {
  switch (values.kind) {
    case 'token': {
      const problem = tokenValueProblem(values.value)
      return problem ? { value: problem } : {}
    }
    case 'basic': {
      const errors: SecretValidationErrors = {}
      if (values.login.trim() === '') errors.login = 'loginRequired'
      else if (values.login.includes(':')) errors.login = 'loginColon'
      if (values.password === '') errors.password = 'passwordRequired'
      return errors
    }
    case 'pem': {
      const problem = pemProblem(values.value)
      return problem ? { value: problem } : {}
    }
    case 'keypair': {
      const problem = pemProblem(values.value)
      return problem ? { value: problem } : {}
    }
    case 'dsn': {
      const problem = dsnProblem(values.value)
      return problem ? { value: problem } : {}
    }
    case 'oauth2':
      return values.value === '' ? { value: 'valueRequired' } : {}
    case 'hash':
      return values.value === '' ? { value: 'valueRequired' } : {}
    default:
      return {}
  }
}

/** Проверка полей метаданных по виду (`kindSpec`): они видны и при правке. */
function validateKindMetadata(values: SecretFormValues): SecretValidationErrors {
  switch (values.kind) {
    case 'token': {
      const header = values.header.trim()
      // Заголовок обязателен, префикс может быть пустым (значение = сам токен).
      return HEADER_NAME_PATTERN.test(header) ? {} : { header: 'headerInvalid' }
    }
    case 'oauth2': {
      const errors: SecretValidationErrors = {}
      if (values.provider.trim() === '') errors.provider = 'providerRequired'
      if (!areScopesValid(values.scopes)) errors.scopes = 'scopesInvalid'
      return errors
    }
    case 'keypair': {
      const publicKey = values.publicKey.trim()
      if (publicKey === '') return {}
      const problem = pemProblem(publicKey, { allowedLabels: PUBLIC_KEY_LABELS })
      if (problem) return { publicKey: problem }
      // Одна и та же строка в приватном и публичном поле — почти наверняка вставка не туда.
      if (values.value.trim() !== '' && values.value.trim() === publicKey) {
        return { publicKey: 'keypairSame' }
      }
      return {}
    }
    default:
      return {}
  }
}

/**
 * Валидация формы: создание проверяет значения и метаданные, правка — только
 * метаданные (значение меняется ротацией, PROP-145).
 */
export function validateSecretForm(
  values: SecretFormValues,
  mode: 'create' | 'edit',
): SecretValidationErrors {
  const errors: SecretValidationErrors = {
    ...(values.name.trim() === '' ? { name: 'nameRequired' as const } : {}),
    // Описание — метаданные: лимит проверяется и при создании, и при правке.
    ...(values.description.trim().length > VAULT_SECRET_DESCRIPTION_MAX
      ? { description: 'descriptionTooLong' as const }
      : {}),
    ...validateKindMetadata(values),
  }
  if (mode === 'create') Object.assign(errors, validateValueFields(values))
  return errors
}

/** Валидация только полей значения (форма ротации: метаданные не меняются). */
export function validateSecretValue(values: SecretFormValues): SecretValidationErrors {
  return validateValueFields(values)
}

/** Есть ли ошибки в наборе (кнопка сохранения блокируется). */
export function hasSecretErrors(errors: SecretValidationErrors): boolean {
  return Object.values(errors).some((code) => code !== undefined)
}

/**
 * `kindSpec` из формы — **параметры использования без значения** (PROP-145).
 *
 * `basic` и `keypair` дают `username`/`publicKey`; для видов без параметров
 * (`pem`/`dsn`/`hash`) возвращается `undefined` — тогда поле в теле запроса не
 * отправляется, и правка метаданных не затирает уже сохранённые параметры.
 */
export function buildKindSpec(values: SecretFormValues): VaultSecretKindSpec | undefined {
  switch (values.kind) {
    case 'token':
      return { header: values.header.trim(), prefix: values.prefix }
    case 'basic': {
      const username = values.login.trim()
      return username === '' ? undefined : { username }
    }
    case 'keypair': {
      const publicKey = values.publicKey.trim()
      return publicKey === '' ? undefined : { publicKey }
    }
    case 'oauth2': {
      const scopes = parseScopes(values.scopes)
      return scopes.length === 0
        ? { provider: values.provider.trim() }
        : { provider: values.provider.trim(), scopes }
    }
    default:
      return undefined
  }
}

/** Полезная нагрузка значения: только она уходит на сервер (create/rotate). */
export interface SecretValuePayload {
  /** Основное значение материала. */
  value: string
  /** Параметры использования (без значения). */
  kindSpec?: VaultSecretKindSpec
  /** Refresh-токен OAuth — отдельное поле тела (`refresh_value`). */
  refreshValue?: string
}

/**
 * Собирает значение записи по виду:
 * - `basic` → `login:password`;
 * - `oauth2` → access token в `value`, refresh — отдельным `refreshValue`;
 * - `keypair` → приватный ключ в `value`, публичный — в `kindSpec`;
 * - `token`/`pem`/`dsn`/`hash` → значение как есть.
 */
export function buildSecretValue(values: SecretFormValues): SecretValuePayload {
  const kindSpec = buildKindSpec(values)
  const spec = kindSpec !== undefined ? { kindSpec } : {}
  switch (values.kind) {
    case 'basic':
      return { value: `${values.login.trim()}:${values.password}`, ...spec }
    case 'oauth2':
      return {
        value: values.value,
        ...spec,
        ...(values.refreshToken !== '' ? { refreshValue: values.refreshToken } : {}),
      }
    default:
      return { value: values.value, ...spec }
  }
}

/**
 * PROP-145: тело `POST /secrets` из значений формы — одна сборка на все точки
 * создания (список секретов панели/настроек и инлайн-создание в форме
 * MCP-коннектора).
 *
 * Скоуп — часть адреса записи: `instance` **не** несёт `project_id` (сервер
 * ответил бы `SCOPE_MISMATCH`), у `project` он обязателен (`PROJECT_REQUIRED`).
 * Значение уходит только здесь — в ответ и в состояние UI попадает маска.
 */
export function buildSecretCreateInput(
  scope: VaultSecretScope,
  projectId: string | null,
  values: SecretFormValues,
): SecretCreateInput {
  const payload = buildSecretValue(values)
  return {
    name: values.name.trim(),
    // Описание — необязательные метаданные (PROP-145, шаг 2c).
    ...(values.description.trim() !== '' ? { description: values.description.trim() } : {}),
    scope,
    ...(scope === 'project' ? { project_id: projectId ?? '' } : {}),
    kind: values.kind,
    value: payload.value,
    ...(payload.kindSpec !== undefined ? { kind_spec: payload.kindSpec } : {}),
    ...(payload.refreshValue !== undefined ? { refresh_value: payload.refreshValue } : {}),
    ...(values.expiresAt.trim() ? { expires_at: values.expiresAt.trim() } : {}),
  }
}

/** `ISO-8601` → значение `datetime-local` (локальное время, минуты). */
export function toDateTimeLocalValue(iso: string): string {
  if (iso.trim() === '') return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Значение `datetime-local` → `ISO-8601` (UTC); невалидное — пустая строка. */
export function fromDateTimeLocalValue(local: string): string {
  if (local.trim() === '') return ''
  const date = new Date(local)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}
