/**
 * Серверные счётчики сессий проекта (`main_session_count`/`archived_session_count`)
 * не должны теряться при перечитывании **детали** проекта.
 *
 * Дефект (живой инстанс): счётчики приклеиваются сервером только в листинге
 * `GET /projects`; на каждое событие `project.updated` UI перечитывает деталь
 * (`getProject`) и раньше **заменяла** запись целиком, поэтому бейдж группы в
 * дереве «схлопывался» с 84 (реальное число) до 10 (загруженные строки), а
 * кнопки «все 84» не было вовсе.
 *
 * Правило слияния — как у `archived_at`: `undefined` в пришедшем DTO — «сервер
 * не знает» (старый сервер/частичный ответ), значение — авторитетно.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ProjectData } from '@/lib/api/synthApi'

vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  updateProject: vi.fn(),
  archiveProject: vi.fn(),
  unarchiveProject: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: vi.fn(async () => true) }))

import { useProjectsStore } from './projectsStore'

function project(id: string, extra: Partial<ProjectData> = {}): ProjectData {
  return {
    id,
    name: id,
    owner_id: 'u1',
    members: {},
    description: '',
    current_task: '',
    invariants: '',
    icon: null,
    color: null,
    workspace: null,
    repos: null,
    status_messages: [],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectsStore.setState({
    projects: [],
    loading: false,
    error: null,
    total: 0,
    nextOffset: null,
    loadingMore: false,
  })
})

describe('projectsStore — серверные счётчики сессий проекта', () => {
  it('getProject: деталь БЕЗ счётчиков не обнуляет серверный счёт из списка', async () => {
    // В сторе — запись из листинга со счётчиками (бейдж группы = 84).
    useProjectsStore.setState({
      projects: [project('p1', { main_session_count: 84, archived_session_count: 3, plan: null })],
    } as never)
    // Деталь пришла без счётчиков (старый сервер / частичный ответ).
    mocks.getProject.mockResolvedValue(project('p1', { name: 'Переименован' }))

    await useProjectsStore.getState().getProject('p1')

    const stored = useProjectsStore.getState().projects[0]
    // Обычные поля детали авторитетны…
    expect(stored.name).toBe('Переименован')
    // …а счётчики сохраняются прежними: иначе бейдж «схлопывается» до числа
    // загруженных строк (10) и «все 84» не рисуется.
    expect(stored.main_session_count).toBe(84)
    expect(stored.archived_session_count).toBe(3)
  })

  it('getProject: деталь СО счётчиками обновляет их (не залипает старое)', async () => {
    useProjectsStore.setState({
      projects: [project('p1', { main_session_count: 84, archived_session_count: 3, plan: null })],
    } as never)
    mocks.getProject.mockResolvedValue(
      project('p1', { main_session_count: 90, archived_session_count: 5 }),
    )

    await useProjectsStore.getState().getProject('p1')

    const stored = useProjectsStore.getState().projects[0]
    expect(stored.main_session_count).toBe(90)
    expect(stored.archived_session_count).toBe(5)
  })

  it('updateProject: ответ без счётчиков не затирает серверный счёт', async () => {
    useProjectsStore.setState({
      projects: [project('p1', { main_session_count: 84, archived_session_count: 0, plan: null })],
    } as never)
    mocks.updateProject.mockResolvedValue(project('p1', { name: 'Новое имя' }))

    await useProjectsStore.getState().updateProject('p1', { name: 'Новое имя' })

    const stored = useProjectsStore.getState().projects[0]
    expect(stored.name).toBe('Новое имя')
    expect(stored.main_session_count).toBe(84)
    expect(stored.archived_session_count).toBe(0)
  })

  it('updateProject: счётчики в ответе авторитетны (каскад архивации меняет числа)', async () => {
    useProjectsStore.setState({
      projects: [project('p1', { main_session_count: 84, archived_session_count: 0, plan: null })],
    } as never)
    mocks.updateProject.mockResolvedValue(
      project('p1', { main_session_count: 0, archived_session_count: 84 }),
    )

    await useProjectsStore.getState().updateProject('p1', { name: 'x' })

    const stored = useProjectsStore.getState().projects[0]
    expect(stored.main_session_count).toBe(0)
    expect(stored.archived_session_count).toBe(84)
  })

  it('getProject: `null` в счётчике — тоже «сервер не знает» (не обнуляет счёт)', async () => {
    // Живой инстанс отдавал в детали `main_session_count: null` — `null` не
    // число, поэтому значение не авторитетно и счёт сохраняется.
    useProjectsStore.setState({
      projects: [project('p1', { main_session_count: 84, archived_session_count: 0, plan: null })],
    } as never)
    mocks.getProject.mockResolvedValue(
      project('p1', {
        main_session_count: null as unknown as number,
        archived_session_count: null as unknown as number,
      }),
    )

    await useProjectsStore.getState().getProject('p1')

    const stored = useProjectsStore.getState().projects[0]
    expect(stored.main_session_count).toBe(84)
    expect(stored.archived_session_count).toBe(0)
  })
})
