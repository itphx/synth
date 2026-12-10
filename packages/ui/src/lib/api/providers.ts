// providers: домен API v2 (ADR-095) — объект `providersApi` и его DTO.

import { BASE_URL, fetchJSON, fetchJSONAnyStatus } from './base'
import type { ModelCompatibility } from './compatibility'

export interface ProviderInfo {
  name: string
  type: string
  icon: string
  url: string
  model: string
  enabled: boolean
  is_default?: boolean
  /** Валюта по умолчанию для моделей провайдера. */
  currency?: string
  /**
   * Слой совместимости (переопределения эвристик провайдера). `undefined`/`null`
   * — все поля «авто». Тип — `lib/api/compatibility` (общий с моделями).
   */
  compatibility?: ModelCompatibility | null
  /** Пакет «индивидуальные параметры провайдера»: таймаут LLM-запроса, сек (1..3600). */
  timeout?: number
  /** Размер контекстного окна провайдера (`num_ctx` Ollama). Не задан — «не задано». */
  num_ctx?: number
  /**
   * Индивидуальная политика ретраев провайдера: `maxAttempts` (0..10) —
   * всего попыток LLM-вызова (0 — без ретраев), перекрывает глобальный
   * `llm.maxRetries`; `delaysMs` — лестница пауз (пусто — единая политика).
   * `undefined` — дефолт (глобальный `llm.maxRetries` → 3).
   */
  retry?: { maxAttempts?: number }
}

/** Результат `POST /providers/fetch-icon` (admin). */
export interface ProviderFetchIconResult {
  icon?: string | null
  error?: string
  source?: string
}

export interface ProviderGroupInfo {
  name: string
  type: string
  icon: string
  defaultModel: string
  currency?: string
  /**
   * Провайдер включён (`GET /providers` → `enabled`). `undefined` — «неизвестно»
   * (legacy/синтетическая группа): фильтры выбора такие группы **не** отбрасывают.
   */
  enabled?: boolean
}

/**
 * Машинная причина результата проверки провайдера (`POST /providers/:name/test`).
 *
 * `ok` — каталог и пробный вызов модели живы; `degraded` — каталог есть, а
 * вызов модели нет; остальные — причина отказа каталога (`auth_failed` — ключ,
 * `unreachable` — хост/сеть, `timeout`, `bad_response` — не разобрали ответ,
 * `not_supported` — провайдер не отдаёт каталог, `provider_error` — прочее).
 */
export type ProviderProbeReason =
  | 'ok'
  | 'degraded'
  | 'auth_failed'
  | 'unreachable'
  | 'timeout'
  | 'bad_response'
  | 'not_supported'
  | 'provider_error'

/** Разбор неудачи (`catalog_error`/`chat_error`): код, HTTP-статус, текст. */
export interface ProviderProbeError {
  kind?: string
  status?: number
  message?: string
}

/**
 * Результат проверки провайдера. Форма одна для `200` (успех) и `502` (отказ):
 * разбор ошибки приходит телом, а не только текстом статуса.
 *
 * `message`/`catalog_error.message`/`chat_error.message` очищены бэкендом от
 * секретов — досочинять их нельзя, можно только показать.
 */
export interface ProviderTestResult {
  status: 'ok' | 'error' | 'disabled'
  reason?: ProviderProbeReason | string
  /** HTTP-статус, который вернул сам провайдер (или `502` от инстанса). */
  http_status?: number
  provider?: string
  type?: string
  url?: string
  model?: string
  models_count?: number
  models?: string[]
  /** Пробный вызов модели: выполнен успешно / с ошибкой / не выполнялся. */
  chat?: 'ok' | 'failed' | 'skipped'
  message?: string
  /** Легаси-синоним `message` (старое ядро). */
  error?: string
  /** Код причины отказа (например неразрешимый ключ из vault). */
  code?: string
  catalog_error?: ProviderProbeError
  chat_error?: ProviderProbeError
}

/** Сводка каскада удаления провайдера (`DELETE /providers/:name`, `200`). */
export interface ProviderDeleteResult {
  /** Сколько моделей провайдера удалено вместе с ним. */
  removed_models: number
  /** Какие дефолты очищены (указывали на модели провайдера). */
  cleared_defaults: Array<'provider-default' | 'instance-default'>
}

export const providersApi = {
  // Провайдеры и модели
  async getProviders(): Promise<{ providers: ProviderInfo[]; default_provider: string }> {
    const data = await fetchJSON<{ providers: ProviderInfo[]; default_provider: string }>(`${BASE_URL}/providers`)
    return { providers: data.providers || [], default_provider: data.default_provider }
  },

  // Провайдеры (admin)
  async createProvider(data: Record<string, unknown>): Promise<ProviderInfo> {
    return fetchJSON<ProviderInfo>(`${BASE_URL}/providers`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },

  async updateProvider(name: string, data: Record<string, unknown>): Promise<ProviderInfo> {
    return fetchJSON<ProviderInfo>(`${BASE_URL}/providers/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  },

  /**
   * Удалить провайдера — **каскадом**: его модели удаляются из каталога (с
   * надгробием, чтобы `POST /models/fetch` их не воссоздал), ссылки на них в
   * дефолтах очищаются. Ответ — сводка сделанного (было `204` без тела).
   */
  async deleteProvider(name: string): Promise<ProviderDeleteResult> {
    const data = await fetchJSON<Partial<ProviderDeleteResult>>(
      `${BASE_URL}/providers/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    )
    return {
      removed_models: data?.removed_models ?? 0,
      cleared_defaults: Array.isArray(data?.cleared_defaults) ? data.cleared_defaults : [],
    }
  },

  /**
   * Проверить провайдера: каталог моделей + (опционально) один короткий вызов
   * модели.
   *
   * Ответ приходит и на `502` — именно в нём причина отказа (`reason`) и
   * очищенный бэкендом от секретов `message`; терять его нельзя, иначе все
   * отказы выглядят одинаково («HTTP 502»). `chat: false` отключает пробный
   * вызов модели (проверяется только каталог).
   */
  async testProvider(name: string, opts?: { chat?: boolean }): Promise<ProviderTestResult> {
    const body = opts?.chat === undefined ? undefined : JSON.stringify({ chat: opts.chat })
    const res = await fetchJSONAnyStatus<ProviderTestResult>(
      `${BASE_URL}/providers/${encodeURIComponent(name)}/test`,
      { method: 'POST', ...(body !== undefined ? { body } : {}) },
    )
    const data = res.data
    if (!data || typeof data.status !== 'string') {
      // Тело не разобралось (прокси/шлюз вернул HTML) — остаётся HTTP-статус.
      return {
        status: 'error',
        reason: 'provider_error',
        http_status: res.status,
        message: `HTTP ${res.status}`,
      }
    }
    return { ...data, http_status: data.http_status ?? res.status }
  },

  async fetchProviderIcon(url: string): Promise<ProviderFetchIconResult> {
    return fetchJSON<ProviderFetchIconResult>(`${BASE_URL}/providers/fetch-icon`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    })
  },
}
