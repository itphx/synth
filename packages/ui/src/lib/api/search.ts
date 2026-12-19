// search: домен API v2 — серверный полнотекстовый поиск по сессии и глобальный.
//
// Два контура:
// - `GET /sessions/:id/messages/search` — поиск по истории одной сессии;
// - `GET /search` — глобальный поиск по проектам, сессиям и сообщениям.
//
// Термины нормализует сервер (≥3 символов, AND, без регистра); клиент лишь
// передаёт запрос как есть и отменяет устаревшие запросы через `AbortSignal`.

import { BASE_URL, fetchJSON } from './base'

/** Хит поиска по истории сессии (`GET /sessions/:id/messages/search`). */
export interface SessionSearchHit {
  message_id: string
  seq: number
  role: string
  author?: string
  created_at: string
  snippet: string
  match_count: number
}

/** Ответ поиска по истории сессии. */
export interface SessionSearchResponse {
  hits: SessionSearchHit[]
  has_more: boolean
  next_before: number | null
}

/** Хит глобального поиска: проект. */
export interface GlobalSearchProjectHit {
  id: string
  name: string
  description?: string
  match_count: number
}

/** Хит глобального поиска: сессия. */
export interface GlobalSearchSessionHit {
  id: string
  title: string
  project_id?: string
  updated_at: string
  match_count: number
}

/** Хит глобального поиска: сообщение. */
export interface GlobalSearchMessageHit {
  session_id: string
  session_title?: string
  project_id?: string
  message_id: string
  seq: number
  role: string
  author?: string
  created_at: string
  snippet: string
  match_count: number
}

/** Ответ глобального поиска (`GET /search`). */
export interface GlobalSearchResponse {
  projects: GlobalSearchProjectHit[]
  sessions: GlobalSearchSessionHit[]
  messages: GlobalSearchMessageHit[]
  has_more: boolean
}

/** Область глобального поиска: проект или весь инстанс. */
export type GlobalSearchScope = 'project' | 'all'

export interface SessionSearchParams {
  q: string
  limit?: number
  before?: number
  /** Отмена устаревшего запроса (debounce/смена запроса). */
  signal?: AbortSignal
}

export interface GlobalSearchParams {
  q: string
  scope: GlobalSearchScope
  projectId?: string
  limit?: number
  /** Отмена устаревшего запроса (debounce/смена запроса). */
  signal?: AbortSignal
}

export const searchApi = {
  /** Поиск по истории сессии (`GET /sessions/:id/messages/search`). */
  async searchSessionMessages(
    sessionId: string,
    params: SessionSearchParams,
  ): Promise<SessionSearchResponse> {
    const query = new URLSearchParams()
    query.set('q', params.q)
    if (params.limit !== undefined) query.set('limit', String(params.limit))
    if (params.before !== undefined) query.set('before', String(params.before))
    return fetchJSON<SessionSearchResponse>(
      `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/messages/search?${query.toString()}`,
      params.signal ? { signal: params.signal } : undefined,
    )
  },

  /** Глобальный поиск по проектам, сессиям и сообщениям (`GET /search`). */
  async searchGlobal(params: GlobalSearchParams): Promise<GlobalSearchResponse> {
    const query = new URLSearchParams()
    query.set('q', params.q)
    query.set('scope', params.scope)
    if (params.projectId) query.set('project_id', params.projectId)
    if (params.limit !== undefined) query.set('limit', String(params.limit))
    return fetchJSON<GlobalSearchResponse>(
      `${BASE_URL}/search?${query.toString()}`,
      params.signal ? { signal: params.signal } : undefined,
    )
  },
}
