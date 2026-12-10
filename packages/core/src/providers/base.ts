import type {
  AttachmentModality,
  TokenUsage,
  LLMChunk,
  LLMReasoningBlock,
  LLMResponse,
  ReasoningLevel,
  Currency,
  DecisionQuestion,
  DecisionResponse,
  ModelCompatibility,
  ResolvedModelCompatibility,
  EffortLevel,
} from '@itphx/synth-shared';
import {
  PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS,
  detectCompatibilityHeuristics,
  resolveModelCompatibility,
} from '@itphx/synth-shared';
import type { DebugCollector } from '../debug.js';
import { warning } from '../logger.js';
import { ProviderError } from './exceptions.js';
import { sanitizeProviderErrorBody } from './error-body.js';
// ADR-099: запросы провайдеров — через единый транспорт доверия TLS/CA.
import { egressFetch } from '../security/tls.js';

/** Таймаут best-effort загрузки каталога моделей, мс. */
const MODELS_CATALOG_TIMEOUT_MS = 10_000;

/**
 * ADR-115: модальности каталога моделей → наши (`AttachmentModality`).
 * `file` у OpenAI-совместимых каталогов — документы, поэтому маппится в `pdf`;
 * неизвестные значения игнорируются.
 */
export const CATALOG_MODALITY_MAP: Record<string, AttachmentModality> = {
  text: 'text',
  image: 'image',
  audio: 'audio',
  video: 'video',
  file: 'pdf',
  pdf: 'pdf',
};

/**
 * ADR-115: модальности входа из `architecture` каталога `/models`.
 *
 * RouterAI/OpenRouter отдают `architecture: {modality: 'text+image->text',
 * input_modalities: ['text', 'image']}` — одинаково для OpenAI- и
 * Anthropic-совместимых эндпоинтов, поэтому парсер общий для провайдеров
 * (`providers/base.ts`). Неизвестные значения игнорируются; ничего не
 * распознано — `undefined` (поле не задаётся, действует справочник).
 */
export function parseArchitectureModalities(
  architecture: Record<string, unknown> | undefined,
): AttachmentModality[] | undefined {
  if (!architecture || typeof architecture !== 'object') return undefined;

  const collected = new Set<AttachmentModality>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const mapped = CATALOG_MODALITY_MAP[value.trim().toLowerCase()];
    if (mapped) collected.add(mapped);
  };

  const input = architecture.input_modalities;
  if (Array.isArray(input)) {
    for (const item of input) add(item);
  }

  // `modality` описывает пару «вход → выход»: берём только входную часть.
  const modality = architecture.modality;
  if (typeof modality === 'string') {
    const [inputs] = modality.split('->');
    for (const part of (inputs ?? '').split('+')) add(part);
  }

  return collected.size > 0 ? [...collected] : undefined;
}

/**
 * Модель с расширенными метаданными, которые отдают каталоги провайдеров
 * (контекст, лимиты, цены, размер и т.п.). Используется синхронизацией
 * `POST /models/fetch`, чтобы записать цены/лимиты в конфиг модели.
 */
export interface DetailedModelInfo {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Цены за 1M токенов; заполняются только для тарифов priceUnit==='token'. */
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  priceUnit?: 'token' | 'request' | 'second' | 'image' | 'search_unit' | 'unknown';
  /** Валюта цен, если провайдер её явно отдаёт (иначе определяет backend по конфигу провайдера). */
  currency?: Currency;
  /** Метаданные Ollama (необязательно). */
  sizeBytes?: number;
  parameterSize?: string;
  quantization?: string;
  capabilities?: string[];
  /**
   * ADR-115: модальности входа, сообщённые каталогом провайдера
   * (`architecture` у OpenAI-совместимых RouterAI/OpenRouter). Не задано —
   * провайдер их не сообщает, действует справочник.
   */
  modalities?: AttachmentModality[];
}

/**
 * Безопасное число: конечное и >= 0. Пустые/невалидные значения → undefined.
 * Строки приводятся через Number(...) (каталоги отдают цены строками).
 */
export function toNonNegativeNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/**
 * Ключ считается токенным, если `units` не задан, для ключа нет явной
 * единицы, либо единица равна `token`. Явные non-token единицы
 * (`request`, `second`, `image`, ...) исключаются.
 */
function _isTokenUnit(
  units: Record<string, unknown> | undefined,
  key: string,
): boolean {
  if (!units) return true;
  const unit = units[key];
  if (unit === undefined || unit === null) return true;
  return unit === 'token';
}

/** Первое непустое токенное значение из списка альтернативных ключей. */
function _findTokenPrice(
  pricing: Record<string, unknown>,
  units: Record<string, unknown> | undefined,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    if (!(key in pricing)) continue;
    if (!_isTokenUnit(units, key)) continue;
    const value = toNonNegativeNumber(pricing[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Разбор OpenRouter/RouterAI-прайсинга. Цены отдаются за 1 токен —
 * нормируем к 1M токенов (×1_000_000). Учитываются только токенные тарифы;
 * `request`/`second`/`image`/`search_unit` игнорируются. Если токенных цен
 * нет — возвращает `undefined`.
 */
export function parseTokenPricing(
  pricing: Record<string, unknown> | undefined,
  units: Record<string, unknown> | undefined,
): {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  priceUnit?: DetailedModelInfo['priceUnit'];
} | undefined {
  if (!pricing || typeof pricing !== 'object') return undefined;

  const perMillion = (value: number): number => value * 1_000_000;

  const input = _findTokenPrice(pricing, units, ['prompt', 'input']);
  const output = _findTokenPrice(pricing, units, ['completion', 'output']);
  const cacheRead = _findTokenPrice(pricing, units, ['input_cache_read', 'cache_read', 'cached_input']);
  const cacheWrite = _findTokenPrice(pricing, units, ['input_cache_write', 'cache_write']);

  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }

  const result: {
    inputPrice?: number;
    outputPrice?: number;
    cacheReadPrice?: number;
    cacheWritePrice?: number;
    priceUnit?: DetailedModelInfo['priceUnit'];
  } = { priceUnit: 'token' };

  if (input !== undefined) result.inputPrice = perMillion(input);
  if (output !== undefined) result.outputPrice = perMillion(output);
  if (cacheRead !== undefined) result.cacheReadPrice = perMillion(cacheRead);
  if (cacheWrite !== undefined) result.cacheWritePrice = perMillion(cacheWrite);

  return result;
}

/**
 * Причина неудачи при чтении каталога моделей у провайдера.
 *
 * Зачем отдельный вид ошибки: `POST /providers/:name/test` должен честно
 * сказать, **чем** провайдер плох (неверный ключ ≠ недоступный хост ≠ таймаут),
 * а `POST /models/fetch` — положить причину в `errors[]`, а не отчитаться
 * «`fetched: 0`» (это выглядело как «у провайдера нет моделей»).
 */
export type ModelCatalogErrorKind =
  /** 401/403 — ключ не принят. */
  | 'auth_failed'
  /** Сеть недоступна: ECONNREFUSED/ENOTFOUND/EAI_AGAIN/DNS/обрыв. */
  | 'unreachable'
  /** Провайдер не ответил за отведённое время. */
  | 'timeout'
  /** Ответ получен, но это не каталог: невалидный JSON/неожиданная форма. */
  | 'bad_response'
  /** Провайдер ответил ошибкой (5xx/429/прочий не-OK статус). */
  | 'provider_error'
  /** Эндпоинта каталога нет (404/405/501) — провайдер моделей не перечисляет. */
  | 'not_supported';

/** Причина неудачи чтения каталога (машинный код + необязательный статус). */
export interface ModelCatalogError {
  kind: ModelCatalogErrorKind;
  /** HTTP-статус, если ответ всё-таки был. */
  status?: number;
  /** Короткое безопасное пояснение (тело ошибки — через `sanitizeProviderErrorBody`). */
  message: string;
}

/**
 * Результат чтения каталога: модели **и** причина неудачи (если была).
 *
 * Модели могут быть непустыми при ошибке (частичный каталог) — вызывающий
 * решает сам; в типовом случае ошибка ⇒ `models: []`.
 */
export interface ModelCatalogResult {
  models: DetailedModelInfo[];
  error?: ModelCatalogError;
}

/** Опции чтения каталога (таймаут проверки — из конфига провайдера). */
export interface ModelCatalogOptions {
  /** Таймаут запроса, мс (по умолчанию — `MODELS_CATALOG_TIMEOUT_MS`). */
  timeoutMs?: number;
}

/** Сетевые коды «хост недоступен» (undici/Node прокидывают их в `cause`). */
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Сетевые коды «истекло время» (в т.ч. таймауты undici). */
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ESOCKETTIMEDOUT',
]);

/** Код ошибки из `cause` (undici кладёт сетевую причину туда, а не в саму ошибку). */
function errorCode(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') return code.toUpperCase();
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Ошибка — прерывание по таймауту (`AbortError`/`TimeoutError`/сетевой код). */
export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const code = errorCode(err);
  return code !== undefined && TIMEOUT_CODES.has(code);
}

/**
 * Классифицировать ошибку загрузки каталога в машинный код причины.
 *
 * Таймаут проверяется первым: `AbortController` даёт `AbortError` без кода, а
 * undici — `cause` с сетевым кодом, и порядок разбора влияет на то, увидит
 * пользователь «таймаут» или «хост недоступен».
 */
export function classifyCatalogError(err: unknown): ModelCatalogError {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const message = sanitizeProviderErrorBody(raw) || 'Ошибка запроса каталога моделей';
  if (isTimeoutError(err)) {
    return { kind: 'timeout', message };
  }
  const code = errorCode(err);
  if (code !== undefined && UNREACHABLE_CODES.has(code)) {
    return { kind: 'unreachable', message };
  }
  // undici: `TypeError: fetch failed` без кода в cause (DNS/сокет) — сеть.
  if (code === undefined && /fetch failed|network|socket|getaddrinfo/i.test(raw)) {
    return { kind: 'unreachable', message };
  }
  return { kind: 'provider_error', message };
}

/**
 * Классифицировать не-OK HTTP-статус каталога.
 *
 * `401/403` — ключ/доступ; `404/405/501` — каталога нет вовсе (провайдер его не
 * реализует — это не поломка, а отсутствие возможности); остальное — ошибка
 * провайдера (5xx, 429 и прочее).
 */
export function classifyCatalogStatus(status: number, detail?: string): ModelCatalogError {
  const message = (detail && sanitizeProviderErrorBody(detail)) || `HTTP ${status}`;
  if (status === 401 || status === 403) return { kind: 'auth_failed', status, message };
  if (status === 404 || status === 405 || status === 501) {
    return { kind: 'not_supported', status, message };
  }
  return { kind: 'provider_error', status, message };
}

/**
 * Загрузка каталога с **причиной неудачи** (в отличие от best-effort
 * `fetchModelsCatalog`).
 *
 * Возвращает «сырые» записи каталога и `error`, если запрос не удался: сеть,
 * таймаут, не-OK статус, невалидный JSON или неожиданная форма ответа. Тело
 * ошибки провайдера отдаётся наружу только после `sanitizeProviderErrorBody`
 * (HTML-страница шлюза не должна попадать ни в ответ, ни в историю).
 * Таймер abort'а всегда очищается (try/finally).
 */
export async function fetchModelsCatalogChecked(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number = MODELS_CATALOG_TIMEOUT_MS,
): Promise<{ records: Array<Record<string, unknown>>; error?: ModelCatalogError }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await egressFetch(url, { headers, signal: controller.signal });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      return { records: [], error: classifyCatalogStatus(resp.status, detail) };
    }
    // Разбор тела — отдельно от транспорта: 200 с не-JSON'ом (HTML-заглушка
    // шлюза/прокси) — это **не** `provider_error` (провайдер не отвечал ошибкой),
    // а `bad_response` — иначе причина врёт клиенту.
    let data: unknown;
    try {
      data = await resp.json();
    } catch {
      return {
        records: [],
        error: { kind: 'bad_response', status: resp.status, message: 'Ответ провайдера — не JSON' },
      };
    }
    const envelope = data as { data?: unknown } | null;
    if (!envelope || !Array.isArray(envelope.data)) {
      return {
        records: [],
        error: { kind: 'bad_response', status: resp.status, message: 'Ответ провайдера без массива data' },
      };
    }
    return { records: envelope.data as Array<Record<string, unknown>> };
  } catch (err) {
    return { records: [], error: classifyCatalogError(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Загружает каталог моделей с таймаутом и разбирает общий конверт
 * `{ data: [...] }`, который отдают OpenAI- и Anthropic-совместимые
 * эндпоинты `/models`.
 *
 * Возвращает «сырые» записи каталога — маппинг полей остаётся за провайдером
 * (форматы ответов и заголовки у провайдеров различаются). Загрузка
 * best-effort: сеть/таймаут/не-OK статус/невалидный JSON → пустой массив,
 * каталог не должен ронять синхронизацию. Таймер abort'а всегда очищается
 * (try/finally), в том числе при исключении fetch/`resp.json()`.
 *
 * Причину неудачи отдаёт `fetchModelsCatalogChecked` — им пользуются
 * `POST /providers/:name/test` и `POST /models/fetch` (в `errors[]`).
 */
export async function fetchModelsCatalog(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number = MODELS_CATALOG_TIMEOUT_MS,
): Promise<Array<Record<string, unknown>>> {
  const { records } = await fetchModelsCatalogChecked(url, headers, timeoutMs);
  return records;
}

/**
 * ADR-115 §3: вложение в LLM-вызове (типовая часть контракта).
 *
 * Байты лежат в blob-хранилище, а провайдеру уходит **уже прочитанное**
 * содержимое в base64. На этом шаге контракт только объявлен: чтение из
 * `BlobStore` и маппинг в форматы провайдеров — следующий шаг (ADR-115
 * §«Провайдеры и gateway»).
 */
export interface LLMAttachment {
  /** MIME-тип вложения (`image/png`, `application/pdf`, …). */
  mime: string;
  /** Имя файла (необязательно — для подписи у провайдера). */
  name?: string;
  /** Содержимое вложения в base64 (без data-URL-префикса). */
  base64: string;
}

/**
 * ADR-115: **ссылка** на вложение сообщения (без байтов).
 *
 * Маппинг истории (`sessionMessagesToLlm`, `messageToLLMMessage`) кладёт сюда
 * адреса blob-объектов: байты в контексте запроса не нужны вплоть до вызова
 * провайдера, а сам маппинг — не место чтения хранилища. Байты появляются
 * ровно на единственном шве подготовки запроса
 * (`attachments/prepare.ts#prepareRequestMessages`), который заполняет
 * `LLMMessage.attachments` и снимает `mediaRefs`.
 *
 * Правила — как у ссылок в частях сообщения (`part.data.blobPath`): только
 * `blobPath`+`mime`, имя необязательно; часть без валидного пути/типа
 * пропускается. Заполняется **только** для реплик пользователя: медиа в
 * assistant — исходящее (ADR-115), провайдеру оно не идёт.
 */
export interface LlmMediaRef {
  /** Путь объекта в blob-хранилище (`attachments/…`). */
  blobPath: string;
  /** MIME-тип вложения. */
  mime: string;
  /** Имя файла (необязательно — для подписи у провайдера). */
  name?: string;
}

export interface LLMMessage {
  id: string;
  role: string;
  content: string;
  /**
   * ADR-115: вложения сообщения (рядом с текстовым `content` — порядок:
   * сначала текст, затем вложения). Поле необязательное: текстовые сообщения
   * ведут себя как раньше.
   */
  attachments?: LLMAttachment[];
  /**
   * ADR-115: ссылки на вложения сообщения на этапе маппинга (до подготовки
   * запроса). Непустое поле — сообщение ждёт доставки медиа: шов
   * `prepareRequestMessages` заполнит `attachments` и очистит `mediaRefs`.
   * Заполняется только у реплик пользователя (правила — `LlmMediaRef`).
   */
  mediaRefs?: LlmMediaRef[];
  usage: TokenUsage;
  debug?: Record<string, unknown>;
  model?: string;
  summaryOf?: number[];
  disabled: boolean;
  pinned: boolean;
  branchId: string;
  source?: string;
  status?: Record<string, unknown>;
  toolCallId?: string;
  toolUse?: Record<string, unknown>[];
  reasoning?: string;
  /**
   * Anthropic-протокол: блоки reasoning ответа (каждый thinking-блок со своей
   * подписью, `redacted_thinking` — отдельными элементами). Заполнено —
   * провайдер реплеит блоки отсюда; иначе используется прежний путь
   * `reasoning` + `reasoningSignature`/`reasoningRedacted`.
   */
  reasoningBlocks?: LLMReasoningBlock[];
  /**
   * Anthropic-протокол: подпись thinking-блока и opaque-данные
   * `redacted_thinking` (см. `LLMChunk.reasoningSignature`). Незаполненные —
   * провайдер реплеит thinking с пустой подписью (валидно для RouterAI) либо
   * не реплеит вовсе (thinking выключен).
   */
  reasoningSignature?: string;
  reasoningRedacted?: string[];
  groupId?: string;
  agentRole?: string;
}

/**
 * ADR-115 §4: модальность вложения по MIME-типу.
 *
 * `text/*` — текстовая модальность (байтами не отправляется: содержимое уже
 * в `content`), `application/pdf` — `pdf`, остальные `file`-типы — `null`
 * (провайдеру не отправляются).
 */
export function attachmentModalityOf(mime: string): AttachmentModality | null {
  const normalized = (mime ?? '').toLowerCase().trim();
  if (!normalized) return null;
  if (normalized.startsWith('image/')) return 'image';
  if (normalized === 'application/pdf') return 'pdf';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  if (normalized.startsWith('text/')) return 'text';
  return null;
}

/** Признак объекта-контейнера base64-данных вложения (для отладки). */
function isAttachmentDataHolder(value: Record<string, unknown>): boolean {
  return (
    value.type === 'input_audio'
    || value.type === 'image'
    || value.type === 'document'
    || typeof value.media_type === 'string'
    || (typeof value.format === 'string' && typeof value.data === 'string')
  );
}

function redactValue(value: unknown, dataField: boolean): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    if (value.startsWith('data:') && value.includes(';base64,')) {
      const mime = value.slice(5, value.indexOf(';base64,'));
      return { value: `data:${mime};base64,<redacted>`, changed: true };
    }
    if (dataField) {
      return { value: `<redacted ${value.length}b>`, changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = redactValue(item, dataField);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const holder = isAttachmentDataHolder(record);
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      // `data` внутри блока вложения — всегда base64: вырезаем независимо от
      // длины (у мелких файлов она может быть небольшой).
      const result = redactValue(item, holder && key === 'data');
      if (result.changed) changed = true;
      next[key] = result.value;
    }
    return { value: changed ? next : value, changed };
  }
  return { value, changed: false };
}

/**
 * ADR-115 §«Gateway»: убрать base64 вложений из отладочного снимка запроса.
 *
 * `DebugCollector.captureApiRequest` сохраняет тело запроса как есть; после
 * маппинга вложений в форматы провайдеров там оказались бы data-URL и
 * base64-данные. В отладочный снимок они не попадают: data-URL заменяется на
 * `data:<mime>;base64,<redacted>`, поля `data` внутри блоков вложения — на
 * пометку с длиной. Объект без вложений возвращается тем же (без копий).
 */
export function redactAttachmentPayloadForDebug<T>(body: T): T {
  return redactValue(body, false).value as T;
}


export interface CancellationToken {
  cancelled: boolean;
  cancel: () => void;
  /**
   * ADR-104 (этап 2): прерывание текущей генерации БЕЗ отмены хода.
   *
   * `interrupted` — флаг прерывания (его снимает оркестратор на границе
   * шага, где прерырование применяется); `interrupt()` — запрос прерывания:
   * провайдер закрывает сетевой стрим, но `cancelled` не выставляется — ход
   * продолжается (в отличие от «Стоп», который завершает ход целиком).
   */
  interrupted?: boolean;
  interrupt?: () => void;
}

export interface ProviderConfig {
  type?: string;
  name?: string;
  url: string;
  apiKey: string;
  model: string;
  timeout?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  reasoningLevel?: ReasoningLevel;
  /**
   * Индивидуальная политика ретраев провайдера (пакет «индивидуальные
   * параметры провайдера»): `maxAttempts` (0..10) перекрывает глобальный
   * `llm.maxRetries` количеством попыток; `delaysMs` — лестницу пауз (пусто —
   * единая политика `LLM_RETRY_DELAYS_MS`). `undefined` — дефолт.
   */
  retry?: { maxAttempts?: number; delaysMs?: number[] };
  /**
   * Особенности протокола провайдера/модели (общий контракт с UI —
   * `ModelCompatibility`): поле reasoning, лимит вывода, `stream_options`,
   * `tool_choice`. Сюда приходит уже слитый provider.compatibility +
   * model.compatibility (модель победила); недостающее добирает эвристика.
   */
  compatibility?: ModelCompatibility;
  /**
   * Shorthand для `compatibility.requireReasoning` (thinking-модели DeepSeek).
   * @deprecated Используйте `compatibility.requireReasoning`; поле сохранено
   * для обратной совместимости прямого конструирования провайдера.
   */
  requiresReasoning?: boolean;
  /** Лимит выходных токенов (max_tokens у OpenAI/Anthropic). */
  maxTokens?: number;
  /** Размер контекста модели (num_ctx у Ollama). */
  numCtx?: number;
  /**
   * Ollama `keep_alive` (только нативный путь `/api/chat`): строка-длительность
   * (`'30m'`) или секунды (`-1` — держать бесконечно). `undefined` — поле не
   * отправляется (действует дефолт раннера).
   */
  keepAlive?: string | number;
  /**
   * Максимум одновременных LLM-запросов к провайдеру. Пока только проброшен в
   * инстанс провайдера (планировщик — отдельная задача): `undefined`/`0` — без
   * лимита.
   */
  concurrency?: number;
  /**
   * Дополнительные (провайдерские) поля тела запроса, которых нет в нашем
   * контракте (`top_k`, `min_p`, `repeat_penalty`, `seed`, …).
   *
   * Мержатся **после** базовых полей через `applyExtraBody`: зарезервированные
   * ключи (`messages`/`model`/`stream`/`tools`/`tool_choice`/`options`) не
   * перекрываются — они собираются кодом.
   */
  extraBody?: Record<string, unknown>;
}

/**
 * Проверка «ключ зарезервирован для кода» (`extraBody` не может его перекрыть).
 *
 * Единый список — в `shared` (`PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS`), чтобы
 * валидация API и страховка на отправке не расходились.
 */
export function isForbiddenExtraBodyKey(key: string): boolean {
  return (PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS as readonly string[]).includes(key);
}

/**
 * Мерж `extraBody` в тело запроса провайдера.
 *
 * Зарезервированные ключи (`extraBody.model`, `extraBody.options`, …) не
 * перекрывают собранное кодом тело — иначе сохранённая ранее запись ломала бы
 * протокол (`model`/`messages`) или `num_ctx` (у Ollama он живёт в `options`).
 * Такие ключи отбрасываются с `warn`: API их уже не пропускает, а страховка
 * нужна для записей, созданных до появления валидации (или правкой файла руками).
 */
export function applyExtraBody(
  body: Record<string, unknown>,
  extraBody: Record<string, unknown> | undefined,
  providerName?: string,
): void {
  if (!extraBody) return;
  for (const [key, value] of Object.entries(extraBody)) {
    if (isForbiddenExtraBodyKey(key)) {
      warning(
        'PROVIDER',
        `${providerName ?? 'unknown'}: extraBody.${key} — зарезервированный ключ, пропущен`,
      );
      continue;
    }
    body[key] = value;
  }
}

/**
 * Автоопределение «провайдер требует `reasoning_content`» — поведение
 * opencode (`packages/ai/src/protocols/openai-chat.ts:581-586`):
 * `compatibility.reasoningField != null || provider === 'deepseek' ||
 * baseURL ~ 'deepseek.com' || modelID.includes('deepseek')`.
 *
 * @deprecated Эвристика сохранена как fallback и используется через
 * `resolveProviderCompatibility`; прямой вызов оставлен для совместимости.
 */
export function detectRequiresReasoning(input: {
  type?: string;
  name?: string;
  url?: string;
  model?: string;
}): boolean {
  return detectCompatibilityHeuristics({
    providerType: input.type,
    providerName: input.name,
    baseUrl: input.url,
    modelId: input.model,
  }).requireReasoning ?? false;
}

/**
 * Единая точка разрешения совместимости на стороне провайдера.
 *
 * Сливает явный `compatibility` (уже provider+model с уровня резолвера),
 * shorthand `requiresReasoning` и эвристики opencode (deepseek, mistral,
 * Ollama `tool_choice`). Порядок: явное значение → shorthand → эвристика.
 */
export function resolveProviderCompatibility(input: {
  type?: string;
  name?: string;
  url?: string;
  model?: string;
  compatibility?: ModelCompatibility;
  requiresReasoning?: boolean;
}): ResolvedModelCompatibility {
  const heuristics = detectCompatibilityHeuristics({
    providerType: input.type,
    providerName: input.name,
    baseUrl: input.url,
    modelId: input.model,
  });
  const explicit: ModelCompatibility = { ...(input.compatibility ?? {}) };
  if (explicit.requireReasoning === undefined && input.requiresReasoning !== undefined) {
    explicit.requireReasoning = input.requiresReasoning;
  }
  return resolveModelCompatibility(undefined, explicit, heuristics);
}

/**
 * ADR-070 §2.2: политика prompt-cache. `auto` — ставить маркеры кэша,
 * `none` — полностью отключить (для отладки/сравнений).
 */
export type CachePolicy = 'auto' | 'none';

/**
 * ADR-070 §2.2: system prompt как payload для управления prompt-cache.
 * Провайдеры принимают как строку (обратная совместимость, в т.ч. саб-агенты),
 * так и этот объект.
 */
export interface SystemPromptPayload {
  /** Полный текст системного промпта. */
  text: string;
  /** Кэшируемый префикс (если задан — граница stable-префикса). */
  stablePrefix?: string;
  /** Ключ кэша (OpenAI prompt_cache_key) — стабильный id сессии. */
  cacheKey?: string;
  /** Политика кэша: auto (по умолчанию) | none. */
  cachePolicy?: CachePolicy;
  /**
   * ADR-071 §2.1: число встроенных инструментов в начале `tools`-массива
   * (граница stable-слоя). Кэш-брейкпоинт ставится на последний встроенный
   * инструмент; MCP-инструменты после границы не кэшируются. Если не задан —
   * провайдер сохраняет прежнее поведение (брейкпоинт на последний инструмент).
   */
  stableToolCount?: number;
}

export type SystemPromptInput = string | SystemPromptPayload;

/**
 * Опции одного chat-вызова (не часть конфига провайдера).
 *
 * `toolChoice` управляет вызовом инструментов на шаге: `auto` — решает модель,
 * `required` — инструмент обязателен, `none` — инструменты не вызывать.
 *
 * Зачем это нужно: на финальном шаге по лимиту шагов инструменты **не
 * убираются** из запроса (иначе у провайдера слетает кэшированный префикс и
 * модель начинает печатать разметку вызова текстом), а вызов запрещается через
 * `tool_choice: 'none'`.
 *
 * Поле передаётся в тело запроса только когда `tools` непустой: часть API
 * отвечает ошибкой на `tool_choice` без инструментов.
 */
export interface ChatOptions {
  /** Управление вызовом инструментов на шаге. */
  toolChoice?: 'auto' | 'none' | 'required';
  /**
   * ADR-117: явный тир усилия модели (Anthropic `output_config.effort`).
   * Приоритетнее значения, выведенного из `reasoningLevel`; применяется
   * **на запрос** (каждый LLM-вызов цикла), поэтому смена настройки между
   * шагами/ходами подхватывается. Провайдер отправляет поле только при
   * `compatibility.supportsEffortUpdates: true` — иначе параметр игнорируется.
   */
  effort?: EffortLevel;
}

/**
 * ADR-117: собрать опции вызова, не создавая пустой объект.
 *
 * Форма `undefined` сохраняется для прогонов без effort и без ограничения
 * вызова — наблюдаемый контракт `chatAsync` не меняется (тесты и внешние
 * реализации ожидают `undefined`, а не `{}`).
 */
export function buildChatOptions(
  effort: EffortLevel | undefined,
  toolChoice?: ChatOptions['toolChoice'],
): ChatOptions | undefined {
  if (!effort && !toolChoice) return undefined;
  return {
    ...(effort ? { effort } : {}),
    ...(toolChoice ? { toolChoice } : {}),
  };
}

/**
 * Возвращает текст системного промпта из строки или payload'а.
 * `undefined`, если input не задан или текст пуст.
 */
export function resolveSystemPromptText(input: SystemPromptInput | undefined): string | undefined {
  if (input === undefined) return undefined;
  const text = typeof input === 'string' ? input : input.text;
  return text || undefined;
}

/**
 * ADR-115 × ADR-117: «умеет ли транспорт принимать видео/аудио нативно» —
 * **данные** слоя совместимости (`ModelCompatibility.supportsNativeVideo` /
 * `nativeAudioFormats`), а не host-проверка. Единственная точка слияния —
 * `resolveProviderCompatibility` (явное → эвристика по типу/хосту).
 *
 * Старые хост-предикаты (`isRouterAiUrl`/`supportsNativeAudio`/
 * `supportsNativeVideo`) удалены: источник истины — `shared`
 * (`detectCompatibilityHeuristics`), второй реализации не заводим.
 */

export abstract class BaseProvider {
  url: string;
  apiKey: string;
  model: string;
  timeout: number;
  /** `undefined` — дефолт модели: поле `temperature` не отправляется. */
  temperature?: number;
  topP?: number;
  topK?: number;
  name: string;
  type: string;
  reasoningLevel: ReasoningLevel;
  /**
   * Особенности протокола (слитые provider+model); `undefined` — только
   * эвристики.
   */
  compatibility?: ModelCompatibility;
  /**
   * Shorthand `compatibility.requireReasoning`; `undefined` —
   * автоопределение (`resolveProviderCompatibility`).
   */
  requiresReasoning?: boolean;
  maxTokens?: number;
  numCtx?: number;
  /**
   * Ollama `keep_alive`: сколько держать модель загруженной после запроса.
   * Отправляется только нативным путём (`OllamaProvider.chat*`), у
   * OpenAI-совместимых путей игнорируется.
   */
  keepAlive?: string | number;
  /**
   * Максимум одновременных LLM-запросов к провайдеру (валидируется в API).
   * Проброшено в инстанс; сам планировщик — отдельная задача.
   */
  concurrency?: number;
  /** Доп. поля тела запроса (`applyExtraBody`), см. `ProviderConfig`. */
  extraBody?: Record<string, unknown>;
  /**
   * Индивидуальная политика ретраев провайдера (запись каталога; пусто —
   * глобальный `llm.maxRetries`). Клампится 0..10 в рантайме
   * (`clampMaxAttempts`); 0 — без ретраев (терминальный отказ с первого сбоя).
   */
  retry?: { maxAttempts?: number; delaysMs?: number[] };

  constructor(params: {
    url: string;
    apiKey: string;
    model: string;
    timeout?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    name?: string;
    type?: string;
    reasoningLevel?: ReasoningLevel;
    compatibility?: ModelCompatibility;
    requiresReasoning?: boolean;
    maxTokens?: number;
    numCtx?: number;
    keepAlive?: string | number;
    concurrency?: number;
    extraBody?: Record<string, unknown>;
    retry?: { maxAttempts?: number; delaysMs?: number[] };
  }) {
    this.url = params.url;
    this.apiKey = params.apiKey;
    this.model = params.model;
    this.timeout = params.timeout ?? 120;
    this.temperature = params.temperature;
    this.topP = params.topP;
    this.topK = params.topK;
    this.name = params.name ?? 'unknown';
    this.type = params.type ?? 'generic';
    this.reasoningLevel = params.reasoningLevel ?? 'default';
    this.compatibility = params.compatibility;
    this.requiresReasoning = params.requiresReasoning;
    this.maxTokens = params.maxTokens;
    this.numCtx = params.numCtx;
    this.keepAlive = params.keepAlive;
    this.concurrency = params.concurrency;
    this.extraBody = params.extraBody;
    this.retry = params.retry;
  }

  /**
   * Temperature в тело запроса — только если она задана явно.
   *
   * `undefined` означает «дефолт модели»: провайдеру поле не отправляется,
   * иначе 0.7 из ядра перекрывал бы собственный дефолт модели
   * (`agent.temperature` → `session.settings.temperature` → модель).
   */
  protected _applyTemperature(body: Record<string, unknown>): void {
    if (this.temperature !== undefined) {
      body.temperature = this.temperature;
    }
  }

  /**
   * Клон провайдера с другой температурой.
   *
   * Экземпляры провайдеров кэшируются (`ProviderPool`) и разделяются между
   * прогонами, поэтому менять `temperature` «на месте» нельзя — иначе
   * температура агента протекла бы в чужой вызов. Копируются прототип и все
   * собственные поля, так что подкласс остаётся тем же классом.
   *
   * `undefined` — «дефолт модели» (поле не отправляется).
   *
   * `GatewayProvider` переопределяет метод: его запрос уходит во **внутренний**
   * провайдер, поэтому клонировать нужно и его.
   */
  withTemperature(temperature: number | undefined): this {
    const clone = Object.create(Object.getPrototypeOf(this)) as this;
    Object.assign(clone, this);
    clone.temperature = temperature;
    return clone;
  }

  /**
   * Клон провайдера с другим sampling (`topP`/`topK`).
   *
   * Та же причина, что у `withTemperature`: экземпляры кэшируются и
   * разделяются между прогонами, поэтому поля нельзя менять «на месте».
   * `undefined` — «не задано» (поле в запрос не отправляется, действует
   * дефолт провайдера/модели).
   *
   * `GatewayProvider` переопределяет метод: его запрос уходит во **внутренний**
   * провайдер, поэтому клонировать нужно и его.
   */
  withSampling(topP: number | undefined, topK: number | undefined): this {
    const clone = Object.create(Object.getPrototypeOf(this)) as this;
    Object.assign(clone, this);
    clone.topP = topP;
    clone.topK = topK;
    return clone;
  }

  abstract chat(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    stream?: boolean,
    debugCollector?: DebugCollector,
    options?: ChatOptions,
  ): Promise<LLMResponse>;

  abstract chatAsync(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    debugCollector?: DebugCollector,
    cancellationToken?: CancellationToken,
    options?: ChatOptions,
  ): AsyncGenerator<LLMChunk>;

  abstract getProviderName(): string;

  async embed(_text: string): Promise<number[]> {
    throw new Error('Not implemented');
  }

  async listModels(): Promise<string[]> {
    return [];
  }

  /**
   * Список моделей с расширенными метаданными (если провайдер их отдаёт).
   * Базовая реализация не знает окон/цен — возвращает только идентификаторы.
   */
  async listModelsDetailed(): Promise<DetailedModelInfo[]> {
    const ids = await this.listModels();
    return ids.map((id) => ({ id }));
  }

  /**
   * Каталог моделей **вместе с причиной неудачи** (честная проверка
   * доступности провайдера: `POST /providers/:name/test`, `POST /models/fetch`).
   *
   * Базовая реализация ничего не знает про HTTP-статусы и отдаёт модели из
   * `listModelsDetailed()` без причины: провайдеры, у которых есть свой
   * эндпоинт каталога (`openai`/`anthropic`/`ollama`), переопределяют метод и
   * различают `auth_failed`/`unreachable`/`timeout`/`bad_response`/
   * `provider_error`/`not_supported`.
   *
   * `listModels()`/`listModelsDetailed()` остаются прежними (обратная
   * совместимость для синхронизации каталога, пула провайдеров и тулов).
   */
  async listModelsChecked(_opts?: ModelCatalogOptions): Promise<ModelCatalogResult> {
    return { models: await this.listModelsDetailed() };
  }

  /**
   * ADR-084: decision-запрос (`state + questions → answers`). Реализуют только
   * провайдеры типа `decision`; прочие типы бросают `ProviderError` (единый
   * fail-safe контракт для `GatewayProvider.decide`).
   */
  async decide(
    _state: unknown,
    _questions: Record<string, DecisionQuestion>,
    _opts?: { model?: string },
  ): Promise<DecisionResponse> {
    throw new ProviderError('Провайдер не поддерживает decision-запросы', this.name);
  }
}

export class ProviderFactory {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private static _providers = new Map<string, new (params: any) => BaseProvider>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static register(name: string, providerClass: new (params: any) => BaseProvider): void {
    this._providers.set(name.toLowerCase(), providerClass);
  }

  static create(
    name: string,
    config: ProviderConfig,
    temperature?: number,
    topP?: number,
    topK?: number,
  ): BaseProvider {
    let providerType = (config.type || name).toLowerCase();
    const url = config.url || '';
    const apiKey = config.apiKey || '';
    const model = config.model || '';
    const timeout = config.timeout ?? 120;

    if (!this._providers.has(providerType)) {
      providerType = this._detectProviderType(url, providerType);
    }

    if (!this._providers.has(providerType)) {
      throw new Error(`Неизвестный тип провайдера: ${providerType}`);
    }

    const ProviderClass = this._providers.get(providerType)!;
    const normalizedUrl = this._normalizeUrl(url, providerType);

    return new ProviderClass({
      url: normalizedUrl,
      apiKey,
      model,
      timeout,
      temperature,
      topP,
      topK,
      name: config.name || name,
      type: providerType,
      reasoningLevel: config.reasoningLevel,
      compatibility: config.compatibility,
      requiresReasoning: config.requiresReasoning,
      maxTokens: config.maxTokens,
      numCtx: config.numCtx,
      keepAlive: config.keepAlive,
      concurrency: config.concurrency,
      extraBody: config.extraBody,
      retry: config.retry,
    });
  }

  static getRegistered(): string[] {
    return [...this._providers.keys()];
  }

  static _detectProviderType(url: string, providerType: string): string {
    const lower = url.toLowerCase();

    if (!providerType || providerType === 'generic') {
      if (lower.includes('anthropic.com') || lower.includes('minimaxi.com')) return 'anthropic';
      if (lower.includes('ollama.com') || lower.includes(':11434')) return 'ollama';
      if (lower.includes('openai.com') || lower.includes('azure.com')) return 'openai';
      return 'generic';
    }

    return providerType;
  }

  static _normalizeUrl(url: string, providerType: string): string {
    const trimmed = url.replace(/\/+$/, '');

    // ADR-084: decision-провайдеры (`decision` → /decisions, `systemone` →
    // /v1/systemone) строят endpoint сами — url остаётся базовым.
    if (providerType === 'decision' || providerType === 'systemone') {
      return trimmed;
    }
    // Ollama: класс провайдера нативный — тело запроса несёт `options`
    // (`num_ctx`), `think` и нативный формат `tools`, а сервер понимает их
    // только на `/api/chat`. Поэтому URL всегда приводится к нативному
    // `/api/chat`; OpenAI-совместимый суффикс `/v1` (в т.ч. полный
    // `/v1/chat/completions`) снимается — иначе OpenAI-слой Ollama молча
    // проигнорировал бы `options`/`think`/`tools`. Для OpenAI-совместимого
    // пути используйте `type: openai`/`generic`.
    if (providerType === 'ollama') {
      if (trimmed.endsWith('/api/chat')) return trimmed;
      if (trimmed.endsWith('/v1/chat/completions')) {
        const base = trimmed.slice(0, -'/v1/chat/completions'.length);
        warning(
          'OLLAMA',
          `type: ollama ожидает нативный базовый URL без /v1 — «${trimmed}» нормализован в «${base}/api/chat» (для OpenAI-совместимого пути используйте type: openai/generic)`,
        );
        return `${base}/api/chat`;
      }
      if (trimmed.endsWith('/v1')) {
        const base = trimmed.slice(0, -'/v1'.length);
        warning(
          'OLLAMA',
          `type: ollama ожидает нативный базовый URL без суффикса /v1 — «${trimmed}» нормализован в «${base}/api/chat» (для OpenAI-совместимого пути используйте type: openai/generic)`,
        );
        return `${base}/api/chat`;
      }
      return `${trimmed}/api/chat`;
    }
    if (providerType === 'anthropic' && !trimmed.endsWith('/v1/messages')) {
      return `${trimmed}/v1/messages`;
    }
    if ((providerType === 'openai' || providerType === 'generic') && !trimmed.includes('/chat/completions')) {
      if (trimmed.includes('/v1')) return `${trimmed}/chat/completions`;
      return `${trimmed}/v1/chat/completions`;
    }

    return trimmed;
  }
}
