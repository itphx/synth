import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { JsonStoreLike } from '../../storage/json-store.js';
import type {
  EgressPolicy,
  LLMGatewayConfig,
  ModelConfig,
  ProviderApiKeyRef,
  ProviderConfig,
  SecurityAuditAction,
  SecurityAuditEntry,
  SecurityAuditScope,
} from '@itphx/synth-shared';
import type { DefaultModelPair } from '../../storage/runtime-settings.js';
import type { DocumentRepository } from '../../storage/ports/document-repository.js';
import { removedModelRecord, type RemovedModelRecord } from '../../storage/model-removals.js';
import {
  PROVIDER_CONCURRENCY_MAX,
  PROVIDER_CONCURRENCY_MIN,
  PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS,
  PROVIDER_EXTRA_BODY_MAX_BYTES,
  PROVIDER_EXTRA_BODY_MAX_DEPTH,
  PROVIDER_KEEP_ALIVE_MAX_LENGTH,
  PROVIDER_KEEP_ALIVE_MAX_SECONDS,
  PROVIDER_KEEP_ALIVE_MIN_SECONDS,
  generateId,
  nowISO,
  parseCurrencyInput,
  parseModelCompatibilityInput,
  providerApiKeyRefSchema,
  renderIcon,
} from '@itphx/synth-shared';
import {
  PRIVATE_EGRESS_POLICY,
  checkEgressUrl,
  fetchWithEgressGuard,
  sanitizeEgressTarget,
  type EgressLogSink,
} from '../../engine/net/egress-guard.js';
import { ProviderFactory } from '../../index.js';
import type { ModelsChangedHook } from '../../events/models-events.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
// Инвариант 3: пробный чат проверки провайдера идёт через LLM Gateway (guard,
// обфускация, rate limit, аудит), а не прямым `provider.chat`.
import { DISABLED_GATEWAY_CONFIG, GatewayProvider } from '../../engine/gateway/gateway-provider.js';
import type { AuditLogger } from '../../engine/gateway/audit-logger.js';
import { RateLimiter } from '../../engine/gateway/rate-limiter.js';
import type { SecretPattern } from '../../engine/gateway/secret-pattern-store.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import { createOllamaLoadedModelsRecorder } from '../../metrics/collectors/ollama.js';
import {
  classifyCatalogError,
  classifyCatalogStatus,
  isTimeoutError,
  type BaseProvider,
  type ModelCatalogError,
  type ModelCatalogResult,
} from '../../providers/base.js';
import { RateLimitError } from '../../providers/exceptions.js';
import {
  ollamaRunningModelsDto,
  type OllamaRunningModel,
} from '../../providers/ollama.js';
// PROP-145 (шаг 3b): ключ провайдера — ссылка на vault, а не plaintext в файле.
import {
  ProviderApiKeyError,
  linkProviderApiKey,
  maskProviderApiKey,
  providerApiKeyErrorCode,
  providerApiKeySecretDescription,
  providerApiKeySecretName,
  removeProviderApiKey,
  resolveProviderApiKey,
  type ProviderApiKeyRefLike,
  type ProviderApiKeySource,
} from '../../security/provider-api-key.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно, как в dictionaries.ts). */
export interface ProviderRoutesAuth {
  requireAuth: Middleware;
}

/** Локализуемые сообщения: backend передаёт t(), core — русские литералы по умолчанию. */
export interface ProviderRouteMessages {
  nameRequired: (c: Context) => string;
  providerNotFound: (c: Context) => string;
  providerDisabled: (c: Context) => string;
  urlRequired: (c: Context) => string;
  /** URL задан, но не является абсолютным http(s). */
  urlInvalid: (c: Context) => string;
  connectionError: (c: Context) => string;
  /** `num_ctx`/`numCtx` задан, но не целое > 0. */
  numCtxInvalid: (c: Context) => string;
  /** `timeout` задан, но не целое 1..3600 (сек). */
  timeoutInvalid: (c: Context) => string;
  /**
   * `retry` задан, но не объект с ключами только `maxAttempts` (int 0..10) /
   * `delaysMs` (массив int 0..120000) — неизвестный ключ или неверный тип.
   */
  retryInvalid: (c: Context) => string;
  /** `keepAlive` задан, но не строка ≤ 32 символов и не целое -1..86400. */
  keepAliveInvalid: (c: Context) => string;
  /** `concurrency` задан, но не целое 1..64 (0 — «без лимита»). */
  concurrencyInvalid: (c: Context) => string;
  /** `extraBody` задан, но не объект допустимой формы / с зарезервированным ключом. */
  extraBodyInvalid: (c: Context) => string;
  /** Фавикон домена не найден (в т.ч. адрес заблокирован egress-политикой). */
  faviconNotFound: (c: Context) => string;
  /** Ошибка загрузки фавикона. */
  faviconFetchError: (c: Context) => string;
}

/**
 * Опции `POST /api/v2/providers/fetch-icon` (ADR-099/PROP-100).
 *
 * Маршрут включается явно (`enabled: true`): в managed — всегда, в core —
 * по решению сборки. Guard и rate-limit — на стороне вызывающего (managed:
 * ADMIN + лимит 10/60 с; core: локальный пользователь всегда ADMIN).
 */
export interface ProviderFetchIconOptions {
  /** Включить маршрут. По умолчанию — выключен. */
  enabled?: boolean;
  /** Guard на маршрут (managed — requireAdmin; core — requireAuth). */
  guard?: Middleware;
  /** Доп. middleware (rate limiter) — применяются после guard'а. */
  middleware?: Middleware[];
  /** Живой резолвер egress-политики `egress.tools` (per-request). */
  resolvePolicy?: () => Promise<EgressPolicy>;
  /** Приёмник журнала внешних запросов (scope `providers`). */
  log?: EgressLogSink;
}

/** Первое заданное (не `undefined`) значение — для алиасов входных полей. */
function firstDefined(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined);
}

/**
 * Разбор `num_ctx`/`numCtx` (размер контекста Ollama): `undefined` — не задано
 * (сохранить existing); `null`/`''` — явно очистить; целое > 0 — принять;
 * иное — ошибка (`ok: false`).
 */
function parseNumCtx(raw: unknown): { ok: true; defined: boolean; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true, defined: false };
  if (raw === null || raw === '') return { ok: true, defined: true, value: undefined };
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num <= 0) return { ok: false };
  return { ok: true, defined: true, value: num };
}

/**
 * Разбор `timeout` (таймаут LLM-запроса, сек): `undefined` — не задано
 * (сохранить existing); `null`/`''` — явно не менять (PATCH) / дефолт 120
 * (POST); целое 1..3600 — принять; иное — ошибка (`ok: false`). Границы —
 * тот же диапазон, что у схемы `llm.timeout` (1..3600), чтобы UI и запись
 * каталога не расходились с конфигом инстанса.
 */
function parseTimeout(raw: unknown): { ok: true; defined: boolean; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true, defined: false };
  if (raw === null || raw === '') return { ok: true, defined: false };
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 3600) return { ok: false };
  return { ok: true, defined: true, value: num };
}

/**
 * Разбор `retry` (индивидуальная политика ретраев провайдера, пакет
 * «индивидуальные параметры провайдера»):
 *
 * - `undefined` — поле не передано (сохранить existing);
 * - `null` — явно не менять (PATCH) / не пишется (POST);
 * - объект — **замена** значения целиком; ключи ТОЛЬКО `maxAttempts` (целое
 *   0..10; 0 — без ретраев) и `delaysMs` (массив целых 0..120000, пустой
 *   массив — «дефолтная лестница»); неизвестный ключ/неверный тип → 400,
 *   чтобы опечатка (`maxAttempt`) не терялась молча (как строгий режим
 *   `compatibility`);
 * - иное — ошибка.
 */
function parseRetryInput(
  raw: unknown,
): { ok: true; defined: boolean; value?: { maxAttempts?: number; delaysMs?: number[] } } | { ok: false } {
  if (raw === undefined) return { ok: true, defined: false };
  if (raw === null) return { ok: true, defined: false };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const input = raw as Record<string, unknown>;
  const allowed = ['maxAttempts', 'delaysMs'] as const;
  for (const key of Object.keys(input)) {
    if (!(allowed as readonly string[]).includes(key)) return { ok: false };
  }
  let maxAttempts: number | undefined;
  if ('maxAttempts' in input) {
    const value = input.maxAttempts;
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(num) || num < 0 || num > 10) return { ok: false };
    maxAttempts = num;
  }
  let delaysMs: number[] | undefined;
  if ('delaysMs' in input) {
    const value = input.delaysMs;
    if (!Array.isArray(value)) return { ok: false };
    const parsed: number[] = [];
    for (const item of value) {
      const num = typeof item === 'number' ? item : Number(item);
      if (!Number.isInteger(num) || num < 0 || num > 120_000) return { ok: false };
      parsed.push(num);
    }
    // Пустой массив — «дефолтная лестница»: поле не пишется (как отсутствие).
    delaysMs = parsed.length > 0 ? parsed : undefined;
  }
  const value: { maxAttempts?: number; delaysMs?: number[] } = {};
  if (maxAttempts !== undefined) value.maxAttempts = maxAttempts;
  if (delaysMs !== undefined) value.delaysMs = delaysMs;
  return { ok: true, defined: true, value: Object.keys(value).length > 0 ? value : undefined };
}

/**
 * Разбор `keepAlive`/`keep_alive` (Ollama `keep_alive`) — расширенные
 * параметры провайдера:
 *
 * - `undefined` — поле не передано (сохранить existing);
 * - `null`/`''` — явно не задано (поле снимается — действует дефолт раннера);
 * - строка — длительность (`'30m'`, `'1h'`, `'0'`), не длиннее
 *   `PROVIDER_KEEP_ALIVE_MAX_LENGTH` символов;
 * - целое в `PROVIDER_KEEP_ALIVE_MIN_SECONDS..MAX_SECONDS` — секунды
 *   (`-1` — держать бесконечно);
 * - иное — ошибка (`400 VALIDATION_ERROR`): значение уходит в тело запроса
 *   раннера, и «примерно число» здесь недопустимо.
 */
function parseKeepAlive(
  raw: unknown,
): { ok: true; defined: boolean; value?: string | number } | { ok: false } {
  if (raw === undefined) return { ok: true, defined: false };
  if (raw === null) return { ok: true, defined: true, value: undefined };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, defined: true, value: undefined };
    if (trimmed.length > PROVIDER_KEEP_ALIVE_MAX_LENGTH) return { ok: false };
    return { ok: true, defined: true, value: trimmed };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return { ok: false };
    if (raw < PROVIDER_KEEP_ALIVE_MIN_SECONDS || raw > PROVIDER_KEEP_ALIVE_MAX_SECONDS) {
      return { ok: false };
    }
    return { ok: true, defined: true, value: raw };
  }
  return { ok: false };
}

/**
 * Разбор `concurrency` — максимум одновременных LLM-запросов к провайдеру.
 *
 * `undefined`/`null`/`''`/`0` — «без лимита» (поле снимается), целое
 * `PROVIDER_CONCURRENCY_MIN..PROVIDER_CONCURRENCY_MAX` — значение, иное —
 * ошибка. Само ограничение пока не применяется (планировщик — отдельная
 * задача): поле читается, валидируется и попадает в конфиг.
 */
function parseConcurrency(
  raw: unknown,
): { ok: true; defined: boolean; value?: number } | { ok: false } {
  if (raw === undefined) return { ok: true, defined: false };
  if (raw === null || raw === '') return { ok: true, defined: true, value: undefined };
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num)) return { ok: false };
  if (num === 0) return { ok: true, defined: true, value: undefined };
  if (num < PROVIDER_CONCURRENCY_MIN || num > PROVIDER_CONCURRENCY_MAX) return { ok: false };
  return { ok: true, defined: true, value: num };
}

/** Примитив, допустимый как значение `extraBody` (включая `null`). */
function isExtraBodyPrimitive(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Значение `extraBody` допустимой формы: примитив, массив примитивов или
 * вложенный объект (глубина ≤ `PROVIDER_EXTRA_BODY_MAX_DEPTH`), внутри
 * которого — только примитивы и их массивы.
 */
function isExtraBodyValue(value: unknown, depth: number): boolean {
  if (isExtraBodyPrimitive(value)) return true;
  if (Array.isArray(value)) return value.every((item) => isExtraBodyPrimitive(item));
  if (typeof value !== 'object' || value === null) return false;
  if (depth + 1 > PROVIDER_EXTRA_BODY_MAX_DEPTH) return false;
  return Object.values(value as Record<string, unknown>).every((item) => isExtraBodyValue(item, depth + 1));
}

/**
 * Разбор `extraBody`/`extra_body` — дополнительные (провайдерские) поля тела
 * запроса (`top_k`, `min_p`, `repeat_penalty`, `seed`, …):
 *
 * - `undefined` — поле не передано (сохранить existing);
 * - `null` — снять значение; объект — **замена** целиком (как `retry`);
 * - зарезервированные ключи (`PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS`:
 *   `messages`/`model`/`stream`/`tools`/`tool_choice`/`options`) — `400`:
 *   их собирает код, `options` несёт `num_ctx`;
 * - значения — примитивы/массивы примитивов/вложенный объект глубиной ≤
 *   `PROVIDER_EXTRA_BODY_MAX_DEPTH`; сериализованный размер ≤
 *   `PROVIDER_EXTRA_BODY_MAX_BYTES`;
 * - иное — `400 VALIDATION_ERROR`.
 */
function parseExtraBody(
  raw: unknown,
): { ok: true; defined: boolean; value?: Record<string, unknown> } | { ok: false } {
  if (raw === undefined) return { ok: true, defined: false };
  if (raw === null) return { ok: true, defined: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const input = raw as Record<string, unknown>;
  const entries = Object.entries(input);
  if (entries.length === 0) return { ok: true, defined: true, value: undefined };

  for (const [key, value] of entries) {
    if ((PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS as readonly string[]).includes(key)) return { ok: false };
    if (key.trim() === '') return { ok: false };
    if (!isExtraBodyValue(value, 1)) return { ok: false };
  }

  // Размер — по сериализованному виду (то, что реально уйдёт на провод).
  let serialized: string;
  try {
    serialized = JSON.stringify(input);
  } catch {
    return { ok: false };
  }
  if (Buffer.byteLength(serialized, 'utf8') > PROVIDER_EXTRA_BODY_MAX_BYTES) return { ok: false };

  return { ok: true, defined: true, value: input };
}

/** Абсолютный http(s)-URL (обязательное требование к baseUrl провайдера). */
function isAbsoluteHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Конфиг LLM Gateway для пробы: значение или геттер (живой тумблер из UI),
 * `null`/не задан — шлюз выключен (безопасный прозрачный дефолт).
 */
async function resolveGatewayConfig(
  source: ProviderProbeGatewayOptions['config'],
): Promise<LLMGatewayConfig | null> {
  if (typeof source === 'function') return (await source()) ?? null;
  return source ?? null;
}

/**
 * Исход проверки провайдера.
 *
 * `ok` — каталог получен (или провайдер его не отдаёт) и пробный чат прошёл;
 * `degraded` — каталог получен, но пробный чат не прошёл (провайдер жив, а
 * вызов модели — нет); остальные — причина отказа чтения каталога
 * (`ModelCatalogErrorKind`).
 */
export type ProviderProbeReason = 'ok' | 'degraded' | ModelCatalogError['kind'];

/** Границы таймаута проверки (сек): из `ProviderConfig.timeout`, но не меньше 5 и не больше 60. */
const PROBE_TIMEOUT_MIN_SECONDS = 5;
const PROBE_TIMEOUT_MAX_SECONDS = 60;
/** Таймаут проверки по умолчанию (сек), если у провайдера он не задан. */
const PROBE_TIMEOUT_DEFAULT_SECONDS = 30;

/** TTL кеша статуса локального раннера по умолчанию, мс (2–5 с — контракт роута). */
const DEFAULT_STATUS_CACHE_TTL_MS = 3000;

/** Таймаут проверки (сек и мс) из конфига провайдера с клампом 5..60. */
function probeTimeout(provider: Pick<ProviderConfig, 'timeout'>): { seconds: number; ms: number } {
  const raw = provider.timeout ?? PROBE_TIMEOUT_DEFAULT_SECONDS;
  const seconds = Math.min(PROBE_TIMEOUT_MAX_SECONDS, Math.max(PROBE_TIMEOUT_MIN_SECONDS, raw));
  return { seconds, ms: seconds * 1000 };
}

/**
 * Классифицировать ошибку **пробного чата** в те же машинные коды, что у каталога.
 *
 * Провайдеры бросают либо `RateLimitError` (429), либо `Error` с текстом
 * `...API error <status>: <тело>`, либо сетевую ошибку/`AbortError`. Статус
 * берём из текста (провайдеры едины в формате `error <status>`), остальное —
 * по имени ошибки и коду причины; тело уже очищено провайдером
 * (`sanitizeProviderErrorBody`).
 */
export function classifyProbeChatError(err: unknown): ModelCatalogError {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const message = raw.trim() !== '' ? raw : 'Пробный вызов модели не удался';
  if (err instanceof RateLimitError) {
    return { kind: 'provider_error', status: 429, message };
  }
  if (isTimeoutError(err) || /abort|timeout|timed out/i.test(raw)) {
    return { kind: 'timeout', message };
  }
  const statusMatch = /(?:API\s+error|error)\s+(\d{3})\b/i.exec(raw);
  if (statusMatch) {
    // Статус известен — код причины берём по статусу, а пояснение оставляем
    // исходное (в нём уже очищенное тело ответа провайдера).
    const classified = classifyCatalogStatus(Number.parseInt(statusMatch[1]!, 10));
    return { ...classified, message };
  }
  const classified = classifyCatalogError(err);
  // Каталоговая классификация без статуса и без сети — это уже не «сеть»:
  // провайдер ответил, но ответ не тот, что ждём (или он сам сломался).
  if (classified.kind === 'provider_error' && /ECONN|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(raw)) {
    return { kind: 'unreachable', message };
  }
  return { ...classified, message };
}

/**
 * PROP-145 (шаг 3b): контур хранения API-ключа провайдера.
 *
 * Ключ живёт в vault (порт `VaultSecretRepository`), в `providers/<name>.json`
 * остаётся только ссылка `apiKeyRef`. Значение не возвращается ни одним
 * ответом фабрики (наружу — маска + `apiKeySource`).
 */
export interface ProviderApiKeyVaultOptions {
  /** Порт секретов (`StorageContext.secrets`). Не задан — запись ключа через API отказывает `VAULT_UNAVAILABLE`. */
  secrets?: VaultSecretRepository | null;
  /** Окружение для резолвера (`SYNTH_<NAME>_API_KEY`, приоритетнее vault). */
  env?: NodeJS.ProcessEnv;
  /** Журнал безопасности: `scope:'vault'` (создание/правка секрета) и `scope:'models'` (смена ссылки). */
  securityAudit?: SecurityAuditRepository;
  /** Актор запроса для `createdBy` записи vault (по умолчанию — id пользователя либо `local`). */
  resolveActor?: (c: Context) => string;
  /**
   * Ключи провайдеров изменились (создание/правка/удаление/миграция) — точка
   * сборки пересобирает кэш движка (`ProviderApiKeyCache.refresh`), иначе ход
   * продолжил бы работать старым ключом до перезапуска.
   */
  onApiKeysChanged?: (names: string[]) => void | Promise<void>;
}

/**
 * Обвязка LLM Gateway для **пробного чата** проверки провайдера
 * (`POST /providers/:name/test`, инвариант 3).
 *
 * Не задана — пробный чат не выполняется, и проверка остаётся честной
 * ровно настолько, насколько позволяет каталог моделей (`401/403` →
 * `auth_failed`, сеть/таймаут, 5xx). Точка сборки (core standalone и managed
 * backend) передаёт сюда те же экземпляры, что у движка, — журнал и лимитер
 * провайдеров общие, поэтому проба видна в аудите LLM Gateway.
 */
export interface ProviderProbeGatewayOptions {
  /**
   * Live-конфиг LLM Gateway (runtime-тумблер приоритетнее config.yaml).
   * Допускается геттер — тумблер шлюза в UI меняет поведение без перезапуска:
   * значение читается в момент пробы, а не в момент сборки роута.
   */
  config?:
    | LLMGatewayConfig
    | null
    | (() => LLMGatewayConfig | null | Promise<LLMGatewayConfig | null>);
  /**
   * Журнал LLM Gateway — тот же экземпляр, что у движка. Обязан быть задан,
   * если шлюз включён: без журнала GatewayProvider не может записать вызов, а
   * молча обходить аудит нельзя.
   */
  audit?: AuditLogger | null;
  /** Rate limiter шлюза; не задан — безлимитный (как у decision-обвязки движка). */
  rateLimiter?: RateLimiter | null;
  /** Паттерны детекции секретов (live-набор из стора). */
  getPatterns?: () => SecretPattern[];
  /** Путь полного лога запросов/ответов LLM (ADR-036); не задан — лог не пишется. */
  payloadLogPath?: string;
  /** Реестр метрик (ADR-094); не задан — вызов не учитывается. */
  metrics?: MetricsRegistry | null;
}

/**
 * Каскад удаления провайдера (`DELETE /providers/:name`) по моделям.
 *
 * Без каскада модели провайдера остаются в каталоге «сиротами» и оживать в
 * списке до следующей синхронизации; повторный `POST /models/fetch` создавал бы
 * их заново с тем же провайдером, которого уже нет. Поэтому модели провайдера
 * помечаются удалёнными (tombstone) и убираются из каталога, а ссылки на них в
 * дефолтах очищаются.
 */
export interface ProviderModelsCascadeOptions {
  /** Документы моделей — удаляются вместе с провайдером. */
  modelStore: JsonStoreLike<ModelConfig>;
  /** In-memory кеш моделей (селект модели в чате) — чистится там же. */
  modelCache?: Map<string, ModelConfig>;
  /** Tombstone удалённых моделей (порт `StorageContext.modelRemovals`). */
  removals: DocumentRepository<RemovedModelRecord>;
  /** Runtime-модель по умолчанию инстанса (читается для проверки ссылки). */
  getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>;
  /** Очистить runtime-модель по умолчанию (ссылка на провайдера). */
  clearDefaultModel?: () => void | Promise<void>;
}

export interface ProviderRoutesOptions {
  /** Guard для POST / и DELETE /:name (backend — requireAdmin, core — requireAuth). */
  writeGuard?: Middleware;
  /** Guard для GET /:name (backend — requireAdmin, core — requireAuth). */
  detailGuard?: Middleware;
  /**
   * Guard для **списка** `GET /` (security-аудит ADR-151, F-2).
   *
   * До этого список читался любым аутентифицированным пользователем: это
   * расходилось с `GET /:name` (`detailGuard` = `requireAdmin` в managed) и
   * отдавало каталог провайдеров (адреса эндпоинтов, модели, валюту, признак
   * `is_default`) любому, кому достаточно прочитать любую сессию.
   *
   * Не задан — `auth.requireAuth`: в standalone пользователь один (инвариант 19)
   * и локальный ключ выдаёт `ADMIN`, поэтому поведение не меняется; managed
   * передаёт свой ролевой guard — те же роли, что читают детали.
   */
  readGuard?: Middleware;
  /** Регистрировать POST /:name/test (проверка подключения). */
  testEnabled?: boolean;
  /** Guard для POST /:name/test (по умолчанию auth.requireAuth). */
  testGuard?: Middleware;
  /** Доп. middleware для POST /:name/test (например, rate limiter), в порядке применения. */
  testMiddleware?: Middleware[];
  /**
   * `POST /fetch-icon` — получить фавикон домена провайдера.
   * Не задано — маршрут не регистрируется (core по умолчанию выключает).
   */
  fetchIcon?: ProviderFetchIconOptions;
  /**
   * Модель по умолчанию инстанса (явная пара provider+model) — из неё берутся
   * `is_default`/`default_provider` в GET `/`. Не задан/`null` — дефолтного
   * провайдера нет (никаких «первый по порядку»).
   */
  getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>;
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<ProviderRouteMessages>;
  /**
   * Каталог провайдеров/моделей изменился — вызывается **после** успешной
   * записи (`POST /`, `PATCH /:name`, `DELETE /:name`). Точка сборки
   * прокидывает сюда `modelsChangedPublisher(eventBus)` (`models.updated` в
   * инстансный канал шины): селект модели в чате и админ-панели перечитывают
   * каталог без перезагрузки страницы. Не задано — событий нет (тесты,
   * сторонние потребители).
   */
  onModelsChanged?: ModelsChangedHook;
  /** PROP-145 (шаг 3b): контур ключа провайдера — vault, не plaintext-файл. */
  apiKeyVault?: ProviderApiKeyVaultOptions;
  /**
   * Пробный чат проверки доступности (`POST /:name/test`). Задана — проверка
   * делает один короткий LLM-вызов (`maxTokens: 1`, промпт «ping») через
   * `GatewayProvider`; не задана — только чтение каталога моделей.
   */
  probeGateway?: ProviderProbeGatewayOptions;
  /**
   * Каскад удаления провайдера по моделям (tombstone + чистка дефолтов).
   * Не задан — удаляется только документ провайдера (прежнее поведение).
   */
  modelsCascade?: ProviderModelsCascadeOptions;
  /**
   * TTL кеша статуса локального раннера (`GET /:name/status`), мс.
   *
   * По умолчанию 3000 (2–5 с): статус — служебное чтение, и UI может
   * поллинговать его чаще, чем Ollama способен отвечать на `/api/ps`.
   * `0` — без кеша (тесты/диагностика).
   */
  statusCacheTtlMs?: number;
  /**
   * Реестр метрик (ADR-094) для `synth_ollama_loaded_models`. Не задан —
   * берётся из `probeGateway.metrics` (в точке сборки это один и тот же
   * реестр движка и пробы); нет обоих — метрика не пишется.
   */
  metrics?: MetricsRegistry | null;
}

const DEFAULT_MESSAGES: ProviderRouteMessages = {
  nameRequired: () => 'Имя обязательно',
  providerNotFound: () => 'Провайдер не найден',
  providerDisabled: () => 'Провайдер отключён',
  urlRequired: () => 'URL обязателен',
  urlInvalid: () => 'URL обязателен и должен быть абсолютным http(s)',
  connectionError: () => 'Ошибка подключения',
  numCtxInvalid: () => 'num_ctx должен быть целым числом > 0',
  timeoutInvalid: () => 'timeout должен быть целым числом 1..3600 (сек)',
  retryInvalid: () => 'retry должен быть объектом с ключами maxAttempts (целое 0..10) и delaysMs (массив целых 0..120000)',
  keepAliveInvalid: () => `keep_alive должен быть строкой до ${PROVIDER_KEEP_ALIVE_MAX_LENGTH} символов или целым ${PROVIDER_KEEP_ALIVE_MIN_SECONDS}..${PROVIDER_KEEP_ALIVE_MAX_SECONDS} (секунды; -1 — бесконечно)`,
  concurrencyInvalid: () => `concurrency должен быть целым ${PROVIDER_CONCURRENCY_MIN}..${PROVIDER_CONCURRENCY_MAX}`,
  extraBodyInvalid: () => `extra_body должен быть объектом: ключи не из зарезервированных (${PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS.join(', ')}), значения — примитивы/массивы примитивов/вложенный объект глубиной ≤ ${PROVIDER_EXTRA_BODY_MAX_DEPTH}, сериализованный размер ≤ ${PROVIDER_EXTRA_BODY_MAX_BYTES} байт`,
  faviconNotFound: () => 'Favicon не найден',
  faviconFetchError: () => 'Ошибка получения favicon',
};

/**
 * API провайдеров (ADR-005/ADR-017). Общая реализация для core (standalone) и
 * backend (managed): отличается только guard'ами (core — requireAuth, backend —
 * requireAdmin) и текстами (core — литералы, backend — t()).
 */
export function createProviderRoutes(
  auth: ProviderRoutesAuth,
  store: JsonStoreLike<ProviderConfig>,
  providerCache: Map<string, ProviderConfig>,
  opts: ProviderRoutesOptions = {},
): Hono {
  const app = new Hono();
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
  const detailGuard = opts.detailGuard ?? auth.requireAuth;
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const testGuard = opts.testGuard ?? auth.requireAuth;
  const testMiddleware = opts.testMiddleware ?? [];
  const messages: ProviderRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  const onModelsChanged = opts.onModelsChanged;

  // ADR-094: `synth_ollama_loaded_models` — реестр движка/пробы, если он
  // передан точке сборки; без реестра метрика просто не пишется.
  const metricsRegistry = opts.metrics ?? opts.probeGateway?.metrics ?? null;
  const recordLoadedModels = metricsRegistry
    ? createOllamaLoadedModelsRecorder(metricsRegistry)
    : null;

  /** Провайдер, который умеет сообщать загруженные модели (нативный Ollama). */
  type RunningModelsProvider = {
    listRunningModels?: (timeoutMs?: number) => Promise<OllamaRunningModel[] | null>;
  };

  /** Поддерживает ли инстанс чтение состава памяти раннера (`/api/ps`). */
  const supportsRunningModels = (instance: BaseProvider): boolean =>
    typeof (instance as RunningModelsProvider).listRunningModels === 'function';

  /**
   * Загруженные модели раннера: `null` — «неизвестно» (эндпоинта нет, он
   * ответил ошибкой/не по формату) либо провайдер такого не умеет.
   */
  const readRunningModels = async (
    instance: BaseProvider,
    timeoutMs?: number,
  ): Promise<OllamaRunningModel[] | null> => {
    const fn = (instance as RunningModelsProvider).listRunningModels;
    if (typeof fn !== 'function') return null;
    try {
      return await fn.call(instance, timeoutMs);
    } catch {
      return null;
    }
  };

  /**
   * Инстанс провайдера для служебных запросов статуса: ключ и модель не нужны
   * (запрос идёт в служебный эндпоинт раннера), конфиг — тот же, что у движка.
   */
  const createStatusInstance = (provider: ProviderConfig): BaseProvider => ProviderFactory.create(
    provider.name,
    {
      type: provider.type,
      name: provider.name,
      url: provider.baseUrl || '',
      apiKey: '',
      model: provider.defaultModel || '',
      numCtx: provider.numCtx,
      keepAlive: provider.keepAlive,
      extraBody: provider.extraBody,
      compatibility: provider.compatibility,
    },
  );

  // -------------------------------------------------------------------------
  // PROP-145 (шаг 3b): ключ провайдера — vault, а не plaintext в файле.
  //
  // Всё, что связано со значением ключа, собрано здесь: разбор входа
  // (`parseApiKeyInput`), сохранение в vault (`linkProviderApiKey`), сериализация
  // ответа (только маска + `apiKeySource`) и журнал (`scope:'vault'`/`'models'`).
  // Значение ключа не попадает ни в ответ, ни в лог — по конструкции.
  // -------------------------------------------------------------------------
  const vaultOpts = opts.apiKeyVault ?? {};
  const secrets = vaultOpts.secrets ?? null;
  const apiKeyEnv = vaultOpts.env ?? process.env;
  const resolveActor = (c: Context): string => {
    if (vaultOpts.resolveActor) return vaultOpts.resolveActor(c);
    const user = c.get('user' as never) as { id?: string } | undefined;
    return user?.id ?? 'local';
  };

  /** Запись в журнал безопасности (значений ключа в снимках нет). */
  const recordAudit = async (
    c: Context,
    scope: SecurityAuditScope,
    action: SecurityAuditAction,
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    const sink = vaultOpts.securityAudit;
    if (!sink) return;
    const entry: SecurityAuditEntry = {
      id: `sa_${generateId()}`,
      ts: nowISO(),
      actor: resolveActor(c),
      scope,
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
        `[providers] аудит не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /**
   * Снимок для журнала: только адрес ключа (значение не попадает даже сюда).
   */
  const auditKeySnapshot = (
    provider: Pick<ProviderConfig, 'name' | 'apiKey' | 'apiKeyRef'>,
    source: ProviderApiKeySource,
  ): unknown => ({
    name: provider.name,
    apiKeySource: source,
    ...(provider.apiKeyRef ? { apiKeyRef: { secretId: provider.apiKeyRef.secretId, scope: 'instance' as const } } : {}),
    // Факт plaintext-ключа фиксируем без значения.
    ...(provider.apiKey ? { plaintextApiKey: true } : {}),
  });

  /** Ответ фабрики: значение ключа не возвращается ни при каких условиях. */
  const serializeProvider = async (
    provider: ProviderConfig,
  ): Promise<Record<string, unknown>> => {
    let value = '';
    let source: ProviderApiKeySource = 'none';
    let mask = '';
    let error: string | undefined;
    try {
      const resolved = await resolveProviderApiKey(provider, { secrets, env: apiKeyEnv });
      value = resolved.value;
      source = resolved.source;
      // Маска шифротекста из метаданных vault (F-6): не зависит от значения.
      mask = resolved.mask ?? '';
    } catch (err) {
      // Значения нет и при ошибке: только машинный код причины.
      error = providerApiKeyErrorCode(err);
      source = provider.apiKeyRef ? 'vault' : provider.apiKey ? 'legacy' : 'none';
    }
    const body: Record<string, unknown> = { ...provider };
    delete body.apiKey;
    // F-6 (security-аудит): наружу — только необратимая сводка (форма ответа
    // прежняя: `apiKey` — маска, `apiKeySource` — источник).
    body.apiKey = mask !== '' ? mask : maskProviderApiKey(value);
    body.apiKeySource = source;
    if (error !== undefined) body.apiKeyError = error;
    return body;
  };

  /** Ошибка vault/резолвера — машинный код без значений. */
  const apiKeyError = (c: Context, err: unknown): Response => {
    if (err instanceof ProviderApiKeyError) {
      const code = err.code === 'secrets_unavailable' ? 'VAULT_UNAVAILABLE' : err.code.toUpperCase();
      return c.json({ error: { code, message: err.message } }, err.code === 'secrets_unavailable' ? 409 : 500);
    }
    const code = providerApiKeyErrorCode(err);
    return c.json({
      error: { code: code.toUpperCase(), message: 'Секрет с ключом провайдера недоступен (значение не возвращается)' },
    }, 500);
  };

  /** Другие провайдеры ссылаются на тот же секрет (тогда удалять его нельзя). */
  const referencedByOthers = async (secretId: string, selfName: string): Promise<boolean> => {
    const all = await store.list();
    return all.some((p) => p.name !== selfName && p.apiKeyRef?.secretId === secretId);
  };

  /** Итог разбора ключа из тела запроса (PROP-145 шаг 3b). */
  type ApiKeyInputResult =
    | { ok: true; apiKeyRef: ProviderApiKeyRef | undefined; legacyApiKey: string | undefined }
    | { ok: false; response: Response };

  /**
   * Разбор ключа в теле `POST`/`PATCH`:
   *
   * - `api_key`/`apiKey` непустой — создаём/обновляем vault-секрет
   *   `<provider>-api-key` и пишем в файл **только** `apiKeyRef`;
   * - пустая строка — ссылка снимается (секрет удаляется, если на него больше
   *   никто не ссылается), legacy-значение из файла убирается;
   * - `apiKeyRef` объектом — готовая ссылка (валидация zod-схемой), `null` — снять
   *   ссылку (сам секрет остаётся — его могли создать вручную);
   * - поля нет — ссылка и legacy-значение не меняются (частичное обновление:
   *   UI присылает снимок формы без ключа).
   */
  const parseApiKeyInput = async (
    c: Context,
    name: string,
    body: Record<string, unknown>,
    existing: ProviderConfig | null,
  ): Promise<ApiKeyInputResult> => {
    const rawValue = firstDefined(body.api_key, body.apiKey);
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (trimmed === '') {
        // Очистка: снять ссылку (и секрет, если им больше никто не пользуется).
        if (existing?.apiKeyRef && secrets) {
          try {
            await removeProviderApiKey(secrets, existing.apiKeyRef, {
              stillReferenced: (secretId) => referencedByOthers(secretId, name),
            });
          } catch (err) {
            return { ok: false, response: apiKeyError(c, err) };
          }
        }
        return { ok: true, apiKeyRef: undefined, legacyApiKey: undefined };
      }
      if (!secrets) {
        // Запись — только в vault (PROP-145): без порта не пишем plaintext в файл.
        return {
          ok: false,
          response: c.json({
            error: {
              code: 'VAULT_UNAVAILABLE',
              message: 'Слой секретов не подключён: API-ключ провайдера хранится только в vault (PROP-145)',
            },
          }, 409),
        };
      }
      try {
        const linked = await linkProviderApiKey(secrets, {
          providerName: name,
          value: trimmed,
          actor: resolveActor(c),
          existingRef: existing?.apiKeyRef,
        });
        await recordAudit(
          c,
          'vault',
          linked.action,
          null,
          {
            id: linked.secretId,
            name: providerApiKeySecretName(name),
            kind: 'token',
            scope: 'instance',
            description: providerApiKeySecretDescription(name),
          },
        );
        return {
          ok: true,
          apiKeyRef: { secretId: linked.secretId, scope: 'instance' },
          legacyApiKey: undefined,
        };
      } catch (err) {
        return { ok: false, response: apiKeyError(c, err) };
      }
    }

    // Готовая ссылка от клиента (например, после выбора секрета в разделе «Секреты»).
    if ('apiKeyRef' in body) {
      const rawRef = body.apiKeyRef;
      if (rawRef === null) {
        return { ok: true, apiKeyRef: undefined, legacyApiKey: existing?.apiKey };
      }
      const parsedRef = providerApiKeyRefSchema.safeParse(rawRef);
      if (!parsedRef.success) {
        return {
          ok: false,
          response: c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'apiKeyRef: ожидается { secretId, scope: "instance" }',
            },
          }, 400),
        };
      }
      return {
        ok: true,
        apiKeyRef: { secretId: parsedRef.data.secretId, scope: 'instance' },
        legacyApiKey: undefined,
      };
    }

    // Поля нет — прежние значения остаются как есть (legacy читается, не пишется).
    return { ok: true, apiKeyRef: existing?.apiKeyRef, legacyApiKey: existing?.apiKey };
  };

  /**
   * PROP-145 (шаг 3b): снимок ссылки для журнала (без значения).
   */
  const refSnapshot = (ref: ProviderApiKeyRefLike | undefined): unknown =>
    ref ? { secretId: ref.secretId, scope: 'instance' } : null;

  // POST /api/v2/providers/fetch-icon — получить favicon с домена.
  // Статический сегмент регистрируем ДО параметрических (`/:name`).
  const fetchIcon = opts.fetchIcon;
  if (fetchIcon?.enabled) {
    const iconGuard = fetchIcon.guard ?? auth.requireAuth;
    app.post('/fetch-icon', iconGuard, ...(fetchIcon.middleware ?? []), async (c) => {
      const body = await c.req.json().catch(() => ({}));
      const url = body.url?.trim();
      if (!url) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: messages.urlRequired(c) },
        }, 400);
      }

      let origin: string;
      try {
        origin = new URL(url).origin;
      } catch {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: messages.urlInvalid(c) },
        }, 400);
      }

      // SSRF-защита: resolved egress-политика (включая exceptions и DNS-резолв).
      const policy = fetchIcon.resolvePolicy ? await fetchIcon.resolvePolicy() : PRIVATE_EGRESS_POLICY;
      const networkCheck = await checkEgressUrl(origin, policy);
      if (!networkCheck.allowed) {
        // Отказ до HTTP-запроса — фиксируем в журнале egress (ответ остаётся 400).
        if (fetchIcon.log) {
          const target = sanitizeEgressTarget(origin);
          try {
            await fetchIcon.log({
              scope: 'providers',
              host: target.host,
              url: target.url,
              method: 'GET',
              status: 'blocked',
              reason: networkCheck.reason,
              ...(networkCheck.matchedRule ? { matchedRule: networkCheck.matchedRule } : {}),
            });
          } catch (err) {
            console.warn(`[providers] egress log: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: messages.urlInvalid(c) },
        }, 400);
      }

      try {
        const iconUrl = `${origin}/favicon.ico`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);

        const resp = await fetchWithEgressGuard(iconUrl, {
          signal: controller.signal,
          headers: { Accept: 'image/*' },
        }, { policy, scope: 'providers', log: fetchIcon.log });
        clearTimeout(timer);

        if (resp.ok && resp.headers.get('content-type')?.includes('image')) {
          const buffer = await resp.arrayBuffer();
          const ct = resp.headers.get('content-type') || 'image/x-icon';
          const b64 = Buffer.from(buffer).toString('base64');
          return c.json({ icon: `data:${ct};base64,${b64}`, source: iconUrl });
        }

        // Попробовать найти <link rel="icon"> в HTML
        const htmlController = new AbortController();
        const htmlTimer = setTimeout(() => htmlController.abort(), 5000);

        const htmlResp = await fetchWithEgressGuard(origin, {
          signal: htmlController.signal,
          headers: { Accept: 'text/html' },
        }, { policy, scope: 'providers', log: fetchIcon.log });
        clearTimeout(htmlTimer);

        if (htmlResp.ok) {
          const html = await htmlResp.text();
          const match = html.match(/<link[^>]*rel=["'](?:shortcut\s+)?icon["'][^>]*href=["']([^"']+)["']/i)
            || html.match(/<link[^>]*href=["']([^"']+)["'][^>]*rel=["'](?:shortcut\s+)?icon["']/i);

          if (match) {
            const href = match[1];
            if (href) {
              let resolved = href;
              if (resolved.startsWith('/')) resolved = `${origin}${resolved}`;
              else if (!resolved.startsWith('http')) resolved = `${origin}/${resolved}`;

              const iconResp = await fetchWithEgressGuard(resolved, {
                signal: AbortSignal.timeout(5000),
                headers: { Accept: 'image/*' },
              }, { policy, scope: 'providers', log: fetchIcon.log });
              if (iconResp.ok) {
                const buffer = await iconResp.arrayBuffer();
                const ct = iconResp.headers.get('content-type') || 'image/x-icon';
                const b64 = Buffer.from(buffer).toString('base64');
                return c.json({ icon: `data:${ct};base64,${b64}`, source: resolved });
              }
            }
          }
        }

        return c.json({ icon: null, error: messages.faviconNotFound(c) });
      } catch (err) {
        return c.json({
          icon: null,
          error: err instanceof Error ? err.message : messages.faviconFetchError(c),
        });
      }
    });
  }

  // Список — та же граница чтения, что у деталей (`readGuard`, F-2): состав
  // каталога и его настройки не должны быть видны читателю, которому закрыт
  // `GET /:name`.
  app.get('/', readGuard, async (c) => {
    const providers = await store.list();
    // Модель по умолчанию — явная пара provider+model (runtime-настройка или
    // config-fallback), а не «первый провайдер в каталоге».
    const pair = opts.getDefaultModel ? await opts.getDefaultModel() : null;
    const defaultProviderName = pair?.provider ?? '';
    return c.json({
      providers: providers.map((p) => ({
        name: p.name,
        type: p.type,
        url: p.baseUrl || '',
        model: p.defaultModel || '',
        enabled: p.enabled !== false,
        is_default: pair?.provider === p.name,
        currency: p.currency,
        num_ctx: p.numCtx,
        // Пакет «индивидуальные параметры провайдера»: наружу — фактические
        // значения (форма инициализируется из них; пусто — дефолт UI).
        timeout: p.timeout,
        retry: p.retry,
        // Расширенные параметры провайдера (snake_case, как `num_ctx`):
        // значения отдаются как есть, отсутствие — `undefined` (дефолт UI).
        keep_alive: p.keepAlive,
        concurrency: p.concurrency,
        extra_body: p.extraBody,
        ...(p.compatibility ? { compatibility: p.compatibility } : {}),
        // Выключенному провайдеру favicon не предлагаем: адрес может быть
        // заглушкой (порт 9, мёртвый хост) — браузерный запрос даст ошибку в
        // консоли без пользы (симметрично UI-фоллбеку в `ProviderIcon`).
        ...renderIcon(p.icon, p.baseUrl, { enabled: p.enabled !== false }),
      })),
      default_provider: defaultProviderName,
    });
  });

  app.post('/', writeGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const name = body.name?.trim();
    if (!name) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.nameRequired(c) } }, 400);
    }

    const existing = await store.load(name);
    const resolvedCurrency = parseCurrencyInput(body.currency, existing?.currency);
    if (!resolvedCurrency.ok) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'currency должен быть одним из: RUB, USD, CNY' },
      }, 400);
    }
    // Поля принимаются в обоих наборах имён: snake_case (`base_url`/`default_model`/
    // `api_key` — то, что шлёт UI) и короткие/camelCase (`url`/`model`/`apiKey` —
    // то, что отдаёт GET). Иначе «создание по образцу GET» молча писало пустой URL.
    const baseUrl = firstDefined(body.base_url, body.baseUrl, body.url, existing?.baseUrl);
    if (!isAbsoluteHttpUrl(baseUrl)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.urlInvalid(c) } }, 400);
    }
    // PROP-145 (шаг 3b): ключ — только в vault. Значение из тела не попадает в
    // файл (там остаётся ссылка `apiKeyRef`); при ошибке vault — машинный код.
    const apiKeyInput = await parseApiKeyInput(c, name, body, existing);
    if (!apiKeyInput.ok) return apiKeyInput.response;
    const defaultModel = firstDefined(
      body.default_model, body.defaultModel, body.model, existing?.defaultModel,
    );
    const parsedNumCtx = parseNumCtx(firstDefined(body.num_ctx, body.numCtx));
    if (!parsedNumCtx.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.numCtxInvalid(c) } }, 400);
    }
    const parsedTimeout = parseTimeout(body.timeout);
    if (!parsedTimeout.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.timeoutInvalid(c) } }, 400);
    }
    const parsedRetry = parseRetryInput(body.retry);
    if (!parsedRetry.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.retryInvalid(c) } }, 400);
    }
    // Расширенные параметры провайдера: `keep_alive` (Ollama), `concurrency`
    // (предел одновременных запросов) и `extra_body` (провайдерские поля тела).
    const parsedKeepAlive = parseKeepAlive(firstDefined(body.keep_alive, body.keepAlive));
    if (!parsedKeepAlive.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.keepAliveInvalid(c) } }, 400);
    }
    const parsedConcurrency = parseConcurrency(firstDefined(body.concurrency, body.concurrentRequests));
    if (!parsedConcurrency.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.concurrencyInvalid(c) } }, 400);
    }
    const parsedExtraBody = parseExtraBody(firstDefined(body.extra_body, body.extraBody));
    if (!parsedExtraBody.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.extraBodyInvalid(c) } }, 400);
    }
    // Совместимость протокола: объект — **замена** целиком (UI присылает полный
    // объект из черновика), `null`/пустой объект — сброс, поле отсутствует —
    // без изменений (при upsert сохраняется прежнее значение); неизвестные
    // поля/неверные типы → 400, чтобы опечатка не терялась молча.
    const parsedCompatibility = parseModelCompatibilityInput(body.compatibility, existing?.compatibility);
    if (!parsedCompatibility.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedCompatibility.reason } }, 400);
    }
    const provider: ProviderConfig = {
      name,
      type: body.type || existing?.type || 'openai',
      baseUrl,
      // legacy-поле: только если оно уже было (обратная совместимость) — через
      // API plaintext больше не пишется (`apiKey` остаётся undefined и в файл
      // не попадает — JSON.stringify опускает undefined).
      ...(apiKeyInput.legacyApiKey !== undefined ? { apiKey: apiKeyInput.legacyApiKey } : {}),
      ...(apiKeyInput.apiKeyRef ? { apiKeyRef: apiKeyInput.apiKeyRef } : {}),
      defaultModel: typeof defaultModel === 'string' ? defaultModel : undefined,
      // Пакет «индивидуальные параметры провайдера»: `timeout` — целое 1..3600
      // (сек); не задано — сохраняется прежнее (upsert) / дефолт 120 (POST).
      timeout: parsedTimeout.defined ? parsedTimeout.value : existing?.timeout,
      enabled: body.enabled ?? existing?.enabled ?? true,
      icon: body.icon !== undefined ? body.icon : (existing?.icon ?? ''),
      currency: resolvedCurrency.currency,
      numCtx: parsedNumCtx.defined ? parsedNumCtx.value : existing?.numCtx,
      // `retry` — замена целиком (как `compatibility`): `null`/отсутствие —
      // без изменений; пустой объект — сброс в «дефолт» (поле не пишется).
      ...(parsedRetry.defined
        ? { retry: parsedRetry.value }
        : existing?.retry
          ? { retry: existing.retry }
          : {}),
      // Расширенные параметры: явное значение заменяет, `null`/отсутствие —
      // без изменений (при upsert переносится прежнее значение).
      keepAlive: parsedKeepAlive.defined ? parsedKeepAlive.value : existing?.keepAlive,
      concurrency: parsedConcurrency.defined ? parsedConcurrency.value : existing?.concurrency,
      ...(parsedExtraBody.defined
        ? { extraBody: parsedExtraBody.value }
        : existing?.extraBody
          ? { extraBody: existing.extraBody }
          : {}),
      ...(parsedCompatibility.value ? { compatibility: parsedCompatibility.value } : {}),
    };
    // POST без явного timeout — дефолт 120 (прежнее поведение формы).
    if (provider.timeout === undefined) provider.timeout = 120;
    await store.save(name, provider);
    providerCache.set(name, provider);
    // Кэш ключей движка: новый секрет/ссылка должны начать действовать без
    // перезапуска (PROP-145 шаг 3b).
    await vaultOpts.onApiKeysChanged?.([name]);
    await recordAudit(
      c,
      'models',
      'update',
      refSnapshot(existing?.apiKeyRef),
      auditKeySnapshot(
        provider,
        apiKeyInput.apiKeyRef ? 'vault' : (apiKeyInput.legacyApiKey ? 'legacy' : 'none'),
      ),
    );
    // Каталог изменился — в payload только имя и вид мутации (конфиг
    // провайдера содержит api_key/baseUrl, в событие он не попадает).
    onModelsChanged?.({ provider: name, action: 'provider' });
    return c.json(await serializeProvider(provider), existing ? 200 : 201);
  });

  // PATCH /:name — частичное обновление (те же алиасы полей и валидация URL).
  // PATCH и PUT — один обработчик: «сохранить запись провайдера» (форма присылает
  // полный объект; отсутствующее поле = «не менять» — семантика PATCH; PUT
  // зарегистрирован как алиас для полноты: UI-клиент `updateProvider` исторически
  // шлёт PUT, и правка провайдера через UI не должна падать «Маршрут не найден»).
  const saveProvider = async (c: Context) => {
    // Маршрут `/:name` всегда даёт имя (runtime); тип `param()` — `string | undefined`.
    const name = c.req.param('name') ?? '';
    const existing = await store.load(name);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.providerNotFound(c) } }, 404);
    }
    const body = await c.req.json().catch(() => ({}));
    const resolvedCurrency = parseCurrencyInput(body.currency, existing.currency);
    if (!resolvedCurrency.ok) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'currency должен быть одним из: RUB, USD, CNY' },
      }, 400);
    }
    const baseUrl = firstDefined(body.base_url, body.baseUrl, body.url, existing.baseUrl);
    if (!isAbsoluteHttpUrl(baseUrl)) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.urlInvalid(c) } }, 400);
    }
    // PROP-145 (шаг 3b): та же логика, что у POST (значение → vault, в файл — ссылка).
    const apiKeyInput = await parseApiKeyInput(c, name, body, existing);
    if (!apiKeyInput.ok) return apiKeyInput.response;
    const defaultModel = firstDefined(
      body.default_model, body.defaultModel, body.model, existing.defaultModel,
    );
    const parsedNumCtx = parseNumCtx(firstDefined(body.num_ctx, body.numCtx));
    if (!parsedNumCtx.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.numCtxInvalid(c) } }, 400);
    }
    const parsedTimeout = parseTimeout(body.timeout);
    if (!parsedTimeout.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.timeoutInvalid(c) } }, 400);
    }
    const parsedRetry = parseRetryInput(body.retry);
    if (!parsedRetry.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.retryInvalid(c) } }, 400);
    }
    // Расширенные параметры — как у POST: та же валидация и те же границы.
    const parsedKeepAlive = parseKeepAlive(firstDefined(body.keep_alive, body.keepAlive));
    if (!parsedKeepAlive.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.keepAliveInvalid(c) } }, 400);
    }
    const parsedConcurrency = parseConcurrency(firstDefined(body.concurrency, body.concurrentRequests));
    if (!parsedConcurrency.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.concurrencyInvalid(c) } }, 400);
    }
    const parsedExtraBody = parseExtraBody(firstDefined(body.extra_body, body.extraBody));
    if (!parsedExtraBody.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.extraBodyInvalid(c) } }, 400);
    }
    // Совместимость: объект — замена целиком, `null`/пустой объект — сброс,
    // поле не передано — без изменений.
    const parsedCompatibility = parseModelCompatibilityInput(body.compatibility, existing.compatibility);
    if (!parsedCompatibility.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsedCompatibility.reason } }, 400);
    }
    const provider: ProviderConfig = {
      ...existing,
      type: body.type || existing.type,
      baseUrl,
      ...(apiKeyInput.legacyApiKey !== undefined ? { apiKey: apiKeyInput.legacyApiKey } : { apiKey: undefined }),
      ...(apiKeyInput.apiKeyRef ? { apiKeyRef: apiKeyInput.apiKeyRef } : { apiKeyRef: undefined }),
      defaultModel: typeof defaultModel === 'string' ? defaultModel : undefined,
      // Пакет «индивидуальные параметры провайдера»: `timeout` — целое 1..3600
      // (сек); не задано — сохраняется прежнее (PATCH не трогает поле).
      timeout: parsedTimeout.defined ? parsedTimeout.value : existing.timeout,
      enabled: body.enabled ?? existing.enabled,
      icon: body.icon !== undefined ? body.icon : existing.icon,
      currency: resolvedCurrency.currency,
      numCtx: parsedNumCtx.defined ? parsedNumCtx.value : existing.numCtx,
      // `retry` — замена целиком: `null`/отсутствие — без изменений; пустой
      // объект — сброс в «дефолт» (поле не пишется).
      ...(parsedRetry.defined
        ? { retry: parsedRetry.value }
        : existing.retry
          ? { retry: existing.retry }
          : {}),
      // Расширенные параметры: явное значение заменяет, `null`/отсутствие —
      // без изменений (PATCH не трогает поле).
      keepAlive: parsedKeepAlive.defined ? parsedKeepAlive.value : existing.keepAlive,
      concurrency: parsedConcurrency.defined ? parsedConcurrency.value : existing.concurrency,
      ...(parsedExtraBody.defined
        ? { extraBody: parsedExtraBody.value }
        : existing.extraBody
          ? { extraBody: existing.extraBody }
          : {}),
      ...(parsedCompatibility.value ? { compatibility: parsedCompatibility.value } : { compatibility: undefined }),
    };
    await store.save(name, provider);
    providerCache.set(name, provider);
    await vaultOpts.onApiKeysChanged?.([name]);
    await recordAudit(
      c,
      'models',
      'update',
      refSnapshot(existing.apiKeyRef),
      auditKeySnapshot(
        provider,
        apiKeyInput.apiKeyRef ? 'vault' : (apiKeyInput.legacyApiKey ? 'legacy' : 'none'),
      ),
    );
    onModelsChanged?.({ provider: name, action: 'provider' });
    return c.json(await serializeProvider(provider), 200);
  };

  app.patch('/:name', writeGuard, saveProvider);
  app.put('/:name', writeGuard, saveProvider);

  app.delete('/:name', writeGuard, async (c) => {
    const name = c.req.param('name');
    const existing = await store.load(name);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.providerNotFound(c) } }, 404);
    }

    // Каскад: модели провайдера убираются из каталога и получают надгробие
    // (иначе `POST /models/fetch` воссоздал бы их у несуществующего провайдера),
    // ссылки на них в дефолтах очищаются.
    const cascade = opts.modelsCascade;
    let removedModels = 0;
    const clearedDefaults: Array<'provider-default' | 'instance-default'> = [];
    if (cascade) {
      const models = await cascade.modelStore.list();
      for (const model of models) {
        if (model.provider !== name) continue;
        await cascade.removals.save(model.id, removedModelRecord(model, nowISO()));
        await cascade.modelStore.delete(model.id);
        cascade.modelCache?.delete(model.id);
        removedModels++;
      }
      // `defaultModel` самого провайдера уходит вместе с документом — фиксируем
      // факт в сводке, чтобы UI мог показать «дефолт сброшен».
      if (existing.defaultModel) clearedDefaults.push('provider-default');
      const defaultPair = cascade.getDefaultModel ? await cascade.getDefaultModel() : null;
      if (defaultPair && defaultPair.provider === name) {
        await cascade.clearDefaultModel?.();
        clearedDefaults.push('instance-default');
      }
      if (removedModels > 0) providerCache.delete(name);
    }

    await store.delete(name);
    providerCache.delete(name);
    onModelsChanged?.({ provider: name, action: 'provider' });
    // Сводка каскада: сколько моделей удалено и какие дефолты очищены (без
    // секретов и конфигов — только имена ролей).
    return c.json({ removed_models: removedModels, cleared_defaults: clearedDefaults }, 200);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/providers/migrate-keys — поместить legacy plaintext-ключи в vault.
  // PROP-145 (шаг 3b): идемпотентная миграция; статический сегмент — ДО `/:name`.
  // Значения ключей не логируются и не возвращаются — только имена.
  // ---------------------------------------------------------------------------
  app.post('/migrate-keys', writeGuard, async (c) => {
    if (!secrets) {
      return c.json({
        error: {
          code: 'VAULT_UNAVAILABLE',
          message: 'Слой секретов не подключён: перенос ключей в vault невозможен (PROP-145)',
        },
      }, 409);
    }

    const migrated: Array<{ name: string }> = [];
    const skipped: Array<{ name: string; reason: string }> = [];

    for (const provider of await store.list()) {
      // Уже со ссылкой — переносить нечего (идемпотентность).
      if (provider.apiKeyRef?.secretId) {
        skipped.push({ name: provider.name, reason: 'already_linked' });
        continue;
      }
      const plaintext = (provider.apiKey ?? '').trim();
      if (plaintext === '') {
        skipped.push({ name: provider.name, reason: 'no_plaintext_key' });
        continue;
      }
      try {
        const linked = await linkProviderApiKey(secrets, {
          providerName: provider.name,
          value: plaintext,
          actor: resolveActor(c),
        });
        // В файле остаётся **только** ссылка: значение убираем из документа.
        const next: ProviderConfig = { ...provider, apiKeyRef: { secretId: linked.secretId, scope: 'instance' } };
        delete next.apiKey;
        await store.save(provider.name, next);
        providerCache.set(provider.name, next);
        await recordAudit(c, 'vault', linked.action, null, {
          id: linked.secretId,
          name: providerApiKeySecretName(provider.name),
          kind: 'token',
          scope: 'instance',
          description: providerApiKeySecretDescription(provider.name),
        });
        await recordAudit(c, 'models', 'update', auditKeySnapshot(provider, 'legacy'), {
          ...(auditKeySnapshot(next, 'vault') as Record<string, unknown>),
          migrated: true,
        });
        migrated.push({ name: provider.name });
      } catch (err) {
        // Один непереносимый провайдер не рвёт всю миграцию — код причины в списке.
        skipped.push({ name: provider.name, reason: providerApiKeyErrorCode(err) });
      }
    }

    if (migrated.length > 0) {
      await vaultOpts.onApiKeysChanged?.(migrated.map((item) => item.name));
      // Каталог изменился (у провайдеров появилась ссылка) — одно событие.
      onModelsChanged?.({ provider: 'providers', action: 'provider' });
    }
    return c.json({ migrated, skipped });
  });

  app.get('/:name', detailGuard, async (c) => {
    const provider = await store.load(c.req.param('name'));
    if (!provider) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.providerNotFound(c) } }, 404);
    }
    // PROP-145 (шаг 3b): наружу — маска (`apiKey`), ссылка (`apiKeyRef`) и
    // источник (`apiKeySource`). Значение не возвращается ни при каких условиях.
    return c.json(await serializeProvider(provider));
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/providers/:name/status — статус локального раннера (п.7).
  //
  // Для `ollama` — что сейчас загружено в память (`GET /api/ps`): `loaded[]`,
  // `running`; эндпоинт недоступен (старый Ollama/404/таймаут) — `unknown:true`
  // («неизвестно», не ошибка). Прочие типы провайдеров — `unsupported:true`
  // (не 404: маршрут существует для всех, статус просто не применим).
  //
  // Кеш — в памяти процесса (2–5 с, `statusCacheTtlMs`, дефолт 3 с): статус
  // читается UI регулярно, и каждый чих не должен превращаться в запрос к
  // раннеру. Ответ клиенту/прокси кешировать нельзя — `Cache-Control: no-store`.
  // ---------------------------------------------------------------------------
  const statusCacheTtlMs = opts.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;
  const statusCache = new Map<string, { at: number; body: Record<string, unknown> }>();

  app.get('/:name/status', detailGuard, async (c) => {
    const name = c.req.param('name') ?? '';
    const provider = await store.load(name);
    if (!provider) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.providerNotFound(c) } }, 404);
    }
    c.header('Cache-Control', 'no-store');

    // Ключ включает адрес/тип: правка провайдера меняет ключ, старый ответ не
    // «прилипает» к новому конфигу.
    const cacheKey = `${name}\u0000${provider.type}\u0000${provider.baseUrl ?? ''}`;
    const cached = statusCacheTtlMs > 0 ? statusCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.at < statusCacheTtlMs) {
      return c.json(cached.body, 200);
    }

    let body: Record<string, unknown>;
    let models: OllamaRunningModel[] | null = null;
    let supported = false;
    try {
      const instance = createStatusInstance(provider);
      supported = supportsRunningModels(instance);
      models = supported ? await readRunningModels(instance) : null;
    } catch {
      // Неизвестный тип провайдера/битый URL — статус не применим.
      supported = false;
      models = null;
    }

    if (models === null) {
      body = supported
        ? { loaded: [], running: 0, unknown: true }
        : { loaded: [], running: 0, unsupported: true };
    } else {
      // Метрика — по факту известного состояния (неизвестное не равно нулю).
      recordLoadedModels?.(provider.name, models.length);
      body = { loaded: ollamaRunningModelsDto(models), running: models.length };
    }

    if (statusCacheTtlMs > 0) statusCache.set(cacheKey, { at: Date.now(), body });
    return c.json(body, 200);
  });

  if (opts.testEnabled) {
    // Guard и middleware применяются по порядку. app.post принимает только
    // фиксированные наборы хендлеров, поэтому middleware вешаем через app.use
    // (use(path, mw) матчит ровно этот путь, без затекания на /:name).
    app.use('/:name/test', testGuard);
    for (const mw of testMiddleware) {
      app.use('/:name/test', mw);
    }

    // Обвязка пробного чата (инвариант 3). Три условия: точка сборки передала
    // контур шлюза, шлюз не выключен либо есть журнал (без журнала включённый
    // шлюз не может записать вызов — обходить аудит нельзя), и у провайдера
    // есть модель для пробы. Конфиг читается **на каждый запрос** (тумблер из UI).
    const probeGateway = opts.probeGateway;
    const unlimitedRateLimiter = new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

    /** Провайдер в обвязке LLM Gateway (при выключенном шлюзе — прозрачная). */
    const wrapForProbe = (inner: BaseProvider, config: LLMGatewayConfig | null): BaseProvider => new GatewayProvider(
      inner,
      config ?? DISABLED_GATEWAY_CONFIG,
      {
        // Обфускационная карта у проверки не персистится: проба не является
        // частью истории сессии (как у decision-обвязки движка).
        getMap: async () => ({}),
        saveMap: async () => {},
        getAudit: () => {
          const audit = probeGateway?.audit;
          if (!audit) throw new Error('LLM Gateway: журнал аудита не подключён');
          return audit;
        },
        getRateLimiter: () => probeGateway?.rateLimiter ?? unlimitedRateLimiter,
        ...(probeGateway?.getPatterns ? { getPatterns: probeGateway.getPatterns } : {}),
        ...(probeGateway?.payloadLogPath ? { payloadLogPath: probeGateway.payloadLogPath } : {}),
        ...(probeGateway?.metrics ? { metrics: probeGateway.metrics } : {}),
        sessionId: '',
        userId: '',
      },
    );

    app.post('/:name/test', async (c) => {
      const provider = await store.load(c.req.param('name'));
      if (!provider) {
        return c.json({ error: { code: 'NOT_FOUND', message: messages.providerNotFound(c) } }, 404);
      }
      if (provider.enabled === false) {
        return c.json({ status: 'disabled', message: messages.providerDisabled(c) });
      }
      if (!provider.baseUrl) {
        return c.json({ status: 'error', error: messages.urlRequired(c) }, 400);
      }

      // Тело опционально: `{chat: false}` отключает пробный чат (по умолчанию он
      // включён — иначе проверка снова говорит «жив» при мёртвом вызове модели).
      const body = await c.req.json().catch(() => ({})) as { chat?: unknown };
      const chatRequested = body.chat !== false;

      try {
        // PROP-145 (шаг 3b): ключ проверки — из того же резолвера, что у движка
        // (env > vault > legacy); при неразрешимой ссылке — машинный код, а не
        // «пустой ключ».
        let apiKey = '';
        try {
          apiKey = (await resolveProviderApiKey(provider, { secrets, env: apiKeyEnv })).value;
        } catch (err) {
          return c.json({
            status: 'error',
            code: providerApiKeyErrorCode(err),
            error: err instanceof Error ? err.message : messages.connectionError(c),
          }, 500);
        }

        // Таймаут проверки — из конфига провайдера (кламп 5..60 с), а не
        // жёсткие 30: провайдер с `timeout: 120` не должен считаться мёртвым на
        // 30-й секунде, а с `timeout: 10` — висеть минуту.
        const { seconds, ms } = probeTimeout(provider);
        const baseConfig = {
          type: provider.type,
          name: provider.name,
          url: provider.baseUrl,
          apiKey,
          numCtx: provider.numCtx,
          compatibility: provider.compatibility,
        };
        const instance = ProviderFactory.create(provider.name, {
          ...baseConfig,
          model: provider.defaultModel || '',
          timeout: seconds,
        });

        // 1. Каталог моделей — с причиной неудачи (401/403, сеть, таймаут, 5xx).
        const catalog: ModelCatalogResult = await instance.listModelsChecked({ timeoutMs: ms });

        // 1a. Локальный раннер (Ollama): что уже загружено в память. Проверка
        // сразу показывает «модель поднята / будет загружаться». Неизвестность
        // (`null`) поля не даёт: обещать пустой список нельзя.
        const runningModels = await readRunningModels(instance, ms);
        if (runningModels !== null) recordLoadedModels?.(provider.name, runningModels.length);

        // 2. Пробный чат: один короткий вызов (maxTokens: 1, промпт «ping»).
        const gatewayConfig = await resolveGatewayConfig(probeGateway?.config);
        const chatProbeAvailable = probeGateway !== undefined
          && (probeGateway.audit != null || gatewayConfig?.enabled !== true);
        const probeModel = provider.defaultModel || catalog.models[0]?.id || '';
        const chatAttempted = chatRequested && chatProbeAvailable && probeModel !== '';
        let chatError: ModelCatalogError | undefined;
        if (chatAttempted) {
          const chatProvider = ProviderFactory.create(provider.name, {
            ...baseConfig,
            model: probeModel,
            timeout: seconds,
            // Проба — «жив ли вызов»: одного токена ответа достаточно, и это
            // дешёво (не тянет полный ответ модели).
            maxTokens: 1,
          });
          try {
            await wrapForProbe(chatProvider, gatewayConfig).chat(
              [{
                id: 'provider-probe',
                role: 'user',
                content: 'ping',
                usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                disabled: false,
                pinned: false,
                branchId: 'provider-probe',
              }],
              undefined,
              undefined,
              false,
            );
          } catch (err) {
            chatError = classifyProbeChatError(err);
          }
        }

        // 3. Итог: `ok` — каталог и вызов модели живы; `degraded` — каталог
        // получен, а пробный чат нет; иначе — причина отказа каталога.
        let reason: ProviderProbeReason;
        let message: string | undefined;
        if (catalog.error) {
          // Провайдер может не отдавать каталог (404) и при этом работать —
          // тогда решает пробный чат.
          if (catalog.error.kind === 'not_supported' && (chatError === undefined && chatAttempted)) {
            reason = 'ok';
          } else {
            reason = catalog.error.kind;
            message = catalog.error.message;
          }
        } else if (chatAttempted && chatError) {
          reason = 'degraded';
          message = chatError.message;
        } else {
          reason = 'ok';
        }

        const httpStatus = reason === 'ok' ? 200 : 502;
        return c.json({
          // `status` — поле обратной совместимости для UI (`ok`|`error`).
          status: reason === 'ok' ? 'ok' : 'error',
          // Машинная причина: `ok`|`degraded`|`auth_failed`|`unreachable`|
          // `timeout`|`bad_response`|`provider_error`|`not_supported`.
          reason,
          http_status: httpStatus,
          provider: provider.name,
          type: instance.type,
          url: instance.url,
          model: instance.model,
          models_count: catalog.models.length,
          models: catalog.models.map((m) => m.id),
          chat: chatAttempted ? (chatError ? 'failed' : 'ok') : 'skipped',
          // Загруженные модели раннера — только если провайдер их сообщает
          // (Ollama с живым `/api/ps`): иначе поля нет вообще.
          ...(runningModels !== null ? { running_models: ollamaRunningModelsDto(runningModels) } : {}),
          ...(message ? { message, error: message } : {}),
          ...(catalog.error ? { catalog_error: catalog.error } : {}),
          ...(chatError ? { chat_error: chatError } : {}),
        }, httpStatus);
      } catch (err) {
        // Ошибка вне каталога/чата (например, неизвестный тип провайдера):
        // это тоже не 200 — проверка не прошла.
        return c.json({
          status: 'error',
          reason: 'provider_error' satisfies ProviderProbeReason,
          http_status: 502,
          error: err instanceof Error ? err.message : messages.connectionError(c),
        }, 502);
      }
    });
  }

  return app;
}
