/**
 * Кодек протокола провайдера пулов исполнения (PROP-135, Ф4b-1).
 *
 * Вынесено из `pool-provider.ts` по бюджету размера файлов (ADR-095): здесь
 * чистые функции без состояния — ключ пула (`poolKeyString`/`parsePoolKey`),
 * разбор лимитов provisioner'а и безопасное чтение тела ошибки
 * `{error:{reason,message}}`. Публичная поверхность остаётся на
 * `pool-provider.ts` (реэкспорт).
 */

/** Область пула: общий пул инстанса, проектный или сессионный. */
export type ExecutionPoolScope = 'instance' | 'project' | 'session';

/**
 * Класс пула: обычные команды, браузерная сессия либо разовый песочный запуск.
 *
 * `sandbox` (PROP-135 слайс 5a) — отдельный профиль исполнения для
 * `sandbox_exec`: другой образ/набор программ, отдельный пул и собственная
 * политика провижининга. Ключ пула поэтому различает классы — иначе
 * песочный запуск занял бы порт обычного пула.
 */
export type ExecutionPoolClass = 'exec' | 'browser' | 'sandbox';

/**
 * Ключ пула исполнения.
 *
 * `id` обязателен для `project`/`session` (иначе ключи разных проектов
 * совпали бы — это ломало бы изоляцию пулов).
 */
export interface ExecutionPoolKey {
  /** Область пула. */
  scope: ExecutionPoolScope;
  /** Идентификатор области (id проекта/сессии); у `instance` — нет. */
  id?: string;
  /** Класс пула. */
  class: ExecutionPoolClass;
  /** Имя профиля исполнения. */
  profile: string;
  /**
   * Относительный путь внутри PVC workspace (`proj-slug`,
   * `proj-slug/.worktrees/feature`) — что монтировать в пул как рабочее
   * дерево (PROP-135 Ф4b-2b-2a).
   *
   * В ключ пула (`poolKeyString`) **не** входит: пул остаётся один на
   * область (проект/сессию), а subPath — свойство монтирования тома, которое
   * provisioner получает из тела `POST /v1/pools`. Не задан — монтируется
   * корень тома (поведение для standalone-проектов вне `workspacesRoot`).
   */
  workspaceSubPath?: string;
}

/**
 * Каноническая строка ключа пула: `project:<id>:exec:<profile>`,
 * `session:<id>:browser:<profile>`, `session:<id>:sandbox:<profile>`,
 * `instance:exec:<profile>`.
 *
 * Единое представление нужно в двух местах: провод к provisioner'у (путь
 * `POST /v1/pools/{key}`) и кэш портов роутера (один порт на ключ).
 *
 * @throws Error — у `project`/`session` без `id` (fail-closed: ключ без
 *   идентификатора совпал бы с ключом чужого пула).
 */
export function poolKeyString(key: ExecutionPoolKey): string {
  const profile = (key.profile ?? '').trim() || 'default';
  const cls = key.class;
  if (key.scope === 'instance') {
    return `instance:${cls}:${profile}`;
  }
  const id = (key.id ?? '').trim();
  if (id === '') {
    throw new Error(
      `execution pool key for scope "${key.scope}" requires an id (project/session pool isolation)`,
    );
  }
  return `${key.scope}:${id}:${cls}:${profile}`;
}

/**
 * Публичное описание пула исполнения (PROP-135 Ф6b-1) — диагностика для
 * admin-API/UI.
 *
 * **Без адреса и токена**: `url` пула и его токен — секреты доступа к
 * исполнителю (инвариант 13), наружу они не отдаются. Ключ пула — только если
 * его знает провайдер (у `static` пулы адресуются профилем — ключа нет).
 */
export interface PoolInfo {
  /** Канонический ключ пула (`poolKeyString`); у `static` — отсутствует. */
  key?: string;
  /** Имя профиля исполнения пула. */
  profile: string;
  /** Состояние: задан профилем (`configured`), готов (`ready`), снимается (`draining`). */
  state: 'configured' | 'ready' | 'draining';
  /** Когда пул выдан (ISO-8601). */
  createdAt?: string;
  /** Когда пул последний раз использовался (ISO-8601). */
  lastUsedAt?: string;
}

/**
 * Разбор канонического ключа пула (`poolKeyString`) обратно в ключ.
 *
 * Нужен admin-API (`POST /pools/:key/drain`, `DELETE /pools/:key`): клиент
 * присылает **строку** ключа (как в протоколе provisioner'а), а методы
 * провайдера принимают объект. Формат: `instance:<class>:<profile>` либо
 * `<scope>:<id>:<class>:<profile>`; профиль — остаток после класса (имя может
 * содержать `:`).
 *
 * @throws Error — пустая строка, неизвестная область/класс, пустой id или профиль.
 */
export function parsePoolKey(key: string): ExecutionPoolKey {
  const raw = (key ?? '').trim();
  const parts = raw.split(':');
  const scope = parts[0];
  let parsed: ExecutionPoolKey | null = null;
  if (scope === 'instance' && parts.length >= 3) {
    parsed = {
      scope: 'instance',
      class: toPoolClass(parts[1]),
      profile: parts.slice(2).join(':'),
    };
  } else if ((scope === 'project' || scope === 'session') && parts.length >= 4) {
    const id = parts[1] ?? '';
    if (id.trim() === '') throw new Error(`execution pool key "${raw}" has no scope id`);
    parsed = {
      scope,
      id,
      class: toPoolClass(parts[2]),
      profile: parts.slice(3).join(':'),
    };
  }
  if (!parsed) throw new Error(`invalid execution pool key "${raw}"`);
  if (parsed.profile.trim() === '') {
    throw new Error(`execution pool key "${raw}" has no profile`);
  }
  return parsed;
}

/** Класс пула из сегмента ключа; неизвестный — ошибка (fail-closed). */
function toPoolClass(value: string | undefined): ExecutionPoolClass {
  if (value === 'exec' || value === 'browser' || value === 'sandbox') return value;
  throw new Error(`invalid execution pool class "${value ?? ''}"`);
}

/**
 * Лимиты provisioner'а, нужные control plane (idle-таймауты пулов).
 *
 * Берутся из ответа `GET /v1/capabilities` (`limits`): по ним считается
 * интервал heartbeat пула (`ExecutionPort.touchIntervalMs` = 1/3 idle).
 */
export interface ExecutionPoolProviderLimits {
  /** Idle-таймаут проектного/инстансного пула, мс. */
  readonly idleTimeoutMs?: number;
  /** Idle-таймаут сессионного пула, мс. */
  readonly sessionIdleTimeoutMs?: number;
}

/** Положительное конечное число из неизвестного значения либо `undefined`. */
function toPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Разбор `limits` ответа `GET /v1/capabilities` (битые поля отбрасываются). */
export function parseProviderLimits(raw: unknown): ExecutionPoolProviderLimits | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as { idleTimeoutMs?: unknown; sessionIdleTimeoutMs?: unknown };
  const idleTimeoutMs = toPositiveNumber(record.idleTimeoutMs);
  const sessionIdleTimeoutMs = toPositiveNumber(record.sessionIdleTimeoutMs);
  if (idleTimeoutMs === undefined && sessionIdleTimeoutMs === undefined) return undefined;
  return {
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(sessionIdleTimeoutMs !== undefined ? { sessionIdleTimeoutMs } : {}),
  };
}

/** Пустые лимиты (`{}` — ответ без `limits`) наружу — `undefined`. */
export function toDefinedLimits(
  limits: ExecutionPoolProviderLimits,
): ExecutionPoolProviderLimits | undefined {
  return limits.idleTimeoutMs !== undefined || limits.sessionIdleTimeoutMs !== undefined
    ? limits
    : undefined;
}

/** Предел длины текста ошибки из тела ответа provisioner'а. */
const POOL_PROVIDER_ERROR_DETAIL_MAX = 300;

/** Защитный предел тела ошибки, которое пытаемся разобрать как JSON. */
const POOL_PROVIDER_ERROR_BODY_MAX = 16_384;

/** Убрать из текста ошибки секреты (значение токена, `Bearer …`) и обрезать. */
function sanitizePoolProviderErrorDetail(text: string, token: string): string {
  let out = text;
  if (token !== '') out = out.split(token).join('***');
  out = out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer ***');
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > POOL_PROVIDER_ERROR_DETAIL_MAX) {
    out = `${out.slice(0, POOL_PROVIDER_ERROR_DETAIL_MAX - 1)}…`;
  }
  return out;
}

/**
 * Безопасно разобрать JSON-тело ошибки provisioner'а `{error:{reason,message}}`.
 *
 * Тело разбирается только при небольшом размере, поля приводятся к строкам,
 * из текста вырезается значение токена, длина ограничена. Невалидное/пустое
 * тело → пустая деталь (прежний текст ошибки).
 */
export async function readProvisionerErrorDetail(
  response: Response,
  token: string,
): Promise<{ detail: string; reason?: string }> {
  let raw = '';
  try {
    raw = await response.text();
  } catch {
    return { detail: '' };
  }
  if (raw.trim() === '' || raw.length > POOL_PROVIDER_ERROR_BODY_MAX) return { detail: '' };
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { detail: '' };
  }
  if (!payload || typeof payload !== 'object') return { detail: '' };
  const error = (payload as { error?: unknown }).error;
  if (!error || typeof error !== 'object') return { detail: '' };
  const record = error as { reason?: unknown; message?: unknown };
  const reasonRaw = typeof record.reason === 'string' ? record.reason.trim() : '';
  const messageRaw = typeof record.message === 'string' ? record.message.trim() : '';
  if (reasonRaw === '' && messageRaw === '') return { detail: '' };
  const reason = sanitizePoolProviderErrorDetail(reasonRaw, token).slice(0, 100);
  const detail = sanitizePoolProviderErrorDetail(
    [reasonRaw, messageRaw].filter((part) => part !== '').join(': '),
    token,
  );
  return { detail, ...(reason !== '' ? { reason } : {}) };
}

