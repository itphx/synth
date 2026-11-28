/**
 * PROP-154 (Ф2/Ф1): контракт per-user настроек на проводе.
 *
 * Все три мутации идут **своими** рутами с wire-формой (snake_case):
 * - `POST /sessions/:id/pin` `{pinned}` → `{settings}`;
 * - `POST /projects/:id/favorite` `{favorite}` → `{settings}`;
 * - `PUT /user-settings` (замена списков) → `{settings}`.
 *
 * Плюс `GET /projects?include_archived=true`: сервер по умолчанию архивные
 * **скрывает**, дерево просит их явно (иначе секция «Архив» пуста).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { userSettingsApi } from './user-settings'
import { sessionsApi } from './sessions'
import { projectsApi } from './projects'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

const SETTINGS = {
  pinned_sessions: ['s1'],
  favorite_projects: ['p1'],
  tree_sort_mode: 'alpha' as const,
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const urlOf = (call: number): string => String(fetchMock.mock.calls[call]?.[0])
const methodOf = (call: number): string => (fetchMock.mock.calls[call]?.[1]?.method ?? 'GET')
const bodyOf = (call: number): unknown => {
  const raw = fetchMock.mock.calls[call]?.[1]?.body
  return typeof raw === 'string' ? JSON.parse(raw) : raw
}

describe('userSettingsApi — GET/PUT /user-settings', () => {
  it('GET отдаёт документ в snake_case', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ settings: SETTINGS }))

    await expect(userSettingsApi.getUserSettings()).resolves.toEqual({ settings: SETTINGS })

    expect(urlOf(0)).toBe('/api/v2/user-settings')
    expect(methodOf(0)).toBe('GET')
  })

  it('PUT шлёт те же snake_case поля', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ settings: SETTINGS }))

    await userSettingsApi.putUserSettings(SETTINGS)

    expect(urlOf(0)).toBe('/api/v2/user-settings')
    expect(methodOf(0)).toBe('PUT')
    expect(bodyOf(0)).toEqual(SETTINGS)
  })
})

describe('sessionsApi.pinSession — POST /sessions/:id/pin', () => {
  it('шлёт {pinned} и возвращает документ настроек', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ settings: SETTINGS }))

    await expect(sessionsApi.pinSession('s 1', true)).resolves.toEqual({ settings: SETTINGS })

    expect(urlOf(0)).toBe('/api/v2/sessions/s%201/pin')
    expect(methodOf(0)).toBe('POST')
    expect(bodyOf(0)).toEqual({ pinned: true })
  })

  it('снятие закрепа — {pinned: false}', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ settings: { ...SETTINGS, pinned_sessions: [] } }))

    await sessionsApi.pinSession('s1', false)

    expect(bodyOf(0)).toEqual({ pinned: false })
  })
})

describe('projectsApi.favoriteProject — POST /projects/:id/favorite', () => {
  it('шлёт {favorite} и возвращает документ настроек', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ settings: SETTINGS }))

    await expect(projectsApi.favoriteProject('p1', true)).resolves.toEqual({ settings: SETTINGS })

    expect(urlOf(0)).toBe('/api/v2/projects/p1/favorite')
    expect(methodOf(0)).toBe('POST')
    expect(bodyOf(0)).toEqual({ favorite: true })
  })
})

describe('projectsApi — include_archived', () => {
  it('getProjectsPage пробрасывает include_archived=true в query', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ projects: [], total: 0, offset: 0, limit: 100, next_offset: null }),
    )

    await projectsApi.getProjectsPage({ limit: 100, include_archived: true })

    expect(urlOf(0)).toBe('/api/v2/projects?limit=100&include_archived=true')
  })

  it('без флага query архива не просит (сервер скрывает архивные)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ projects: [], total: 0, offset: 0, limit: 100, next_offset: null }),
    )

    await projectsApi.getProjectsPage({ limit: 100 })

    expect(urlOf(0)).toBe('/api/v2/projects?limit=100')
  })

  it('getProjects передаёт флаг в каждую страницу обхода', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ projects: [], total: 2, offset: 0, limit: 500, next_offset: 1 }),
    )
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ projects: [], total: 2, offset: 1, limit: 500, next_offset: null }),
    )

    await projectsApi.getProjects({ include_archived: true })

    expect(urlOf(0)).toContain('include_archived=true')
    expect(urlOf(1)).toContain('include_archived=true')
    expect(urlOf(1)).toContain('offset=1')
  })
})
