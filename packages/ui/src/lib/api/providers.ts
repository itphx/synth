// providers: домен API v2 (ADR-095) — объект `providersApi` и его DTO.

import { BASE_URL, fetchJSON } from './base'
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

  async deleteProvider(name: string): Promise<void> {
    return fetchJSON<void>(`${BASE_URL}/providers/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    })
  },

  async testProvider(name: string): Promise<{
    status: string
    error?: string
    models?: string[]
    message?: string
  }> {
    return fetchJSON(`${BASE_URL}/providers/${encodeURIComponent(name)}/test`, {
      method: 'POST',
    })
  },

  async fetchProviderIcon(url: string): Promise<ProviderFetchIconResult> {
    return fetchJSON<ProviderFetchIconResult>(`${BASE_URL}/providers/fetch-icon`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    })
  },
}
