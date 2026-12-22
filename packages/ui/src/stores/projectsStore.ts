import { create } from 'zustand'
import type { ProjectData, GitRepoConfigData, EntityOrigin, PublishProjectResult, ProjectAccessRole } from '@/lib/api/synthApi'
import { synthApi } from '@/lib/api/synthApi'
import { useSessionsStore } from './sessionsStore'
import { useUserSettingsStore } from './userSettingsStore'
import { useHybridStore } from './hybridStore'
import { runSingleFlight } from './single-flight'
import type { SingleFlightSlot } from './single-flight'
import { i18nText } from '@/lib/i18n/text'
import { confirm } from '@/lib/confirm'

interface ProjectsStore {
  projects: ProjectData[]
  loading: boolean
  error: string | null
  /**
   * Всего проектов (из `total` страницы) — больше, чем в загруженной странице.
   */
  total: number
  /**
   * Курсор следующей страницы списка (`offset`); `null` — страница последняя.
   *
   * Список проектов **всегда пагинирован** (`GET /projects` → страница), в дереве
   * показывается первая страница и кнопка «Показать ещё».
   */
  nextOffset: number | null
  /** Идёт ли догрузка следующей страницы (`loadMoreProjects`). */
  loadingMore: boolean
  /**
   * Список показан по данным до потери связи (offline-деградация гибрида):
   * сервер ответил локальным миром (`remote_offline`), ранее загруженные
   * удалённые проекты сохранены.
   */
  stale: boolean

  loadProjects: () => Promise<void>
  /** Догрузить следующую страницу списка проектов (кнопка «Показать ещё»). */
  loadMoreProjects: () => Promise<void>
  /**
   * PROP-154 (Ф2): догрузить **избранные** проекты пользователя
   * (`GET /projects?favorite=true`) в порядке списка «Избранного».
   *
   * Нужно дереву: избранный проект мог не попасть в первую страницу списка
   * (`limit=100`) — тогда «Избранное» его не показывало. Мёрж по `id` в
   * `projects`, `total`/`nextOffset` не трогаем.
   */
  loadFavoriteProjects: () => Promise<void>
  getProject: (id: string) => Promise<ProjectData | null>
  createProject: (data: {
    name: string
    description?: string
    icon?: string | null
    color?: string | null
    workspace?: string | null
    repos?: GitRepoConfigData[]
    origin?: EntityOrigin
    /** ADR-075: согласие на workspace вне `workspacesRoot` (повтор после 409). */
    confirmOutsideRoot?: boolean
    /** PROP-133 §3.1: состояние доступа при создании (полная замена `members`). */
    members?: Record<string, ProjectAccessRole>
    /** PROP-133 §3.1: гранты группам (Ф2 — источника групп нет). */
    group_members?: Record<string, ProjectAccessRole>
    /** PROP-133 §3.1: роль для всех пользователей (`null` — не опубликован). */
    everyone_role?: 'viewer' | 'editor' | null
  }) => Promise<ProjectData>
  updateProject: (id: string, data: {
    name?: string
    description?: string
    icon?: string | null
    color?: string | null
    workspace?: string | null
    repos?: GitRepoConfigData[]
    /** PROP-133 §3.1: список участников — **полная замена**. */
    members?: Record<string, ProjectAccessRole>
    /** PROP-133 §3.1: гранты группам — **полная замена**. */
    group_members?: Record<string, ProjectAccessRole>
    /** PROP-133 §3.1: роль для всех пользователей (`null` — снять публикацию). */
    everyone_role?: 'viewer' | 'editor' | null
  }) => Promise<ProjectData | null>
  deleteProject: (id: string) => Promise<boolean>
  /** Заменяет проект в списке сохранённым объектом (после PATCH /projects/:id). */
  updateProjectInList: (project: ProjectData) => void
  /** PROP-154 (Ф1): архив проекта (read-only). `force` — ADMIN/LEAD, пропускает preflight. */
  archiveProject: (id: string, force?: boolean) => Promise<ProjectData | null>
  /** PROP-154 (Ф1): выход проекта из архива (без preflight). */
  unarchiveProject: (id: string) => Promise<ProjectData | null>
  /**
   * ADR-140 Ф3: передача владения проектом другому пользователю.
   *
   * Ошибки **пробрасываются** (как `publishProject`): вызывающий различает
   * `403` (нет права) и `400` (недопустимый получатель) и показывает текст.
   */
  transferProject: (id: string, userId: string) => Promise<ProjectData | null>
  // Перенос проектов между мирами (гибрид, UI publish/fork). Бросают ошибку при
  // неудаче — вызывающий код решает, что показать (паттерн setSessionMode).
  publishProject: (id: string, opts?: { remote_project_id?: string }) => Promise<PublishProjectResult>
  forkRemoteProject: (id: string, opts?: { local_name?: string }) => Promise<ProjectData>
}

/**
 * Размер страницы списка проектов.
 *
 * Совпадает с серверным дефолтом (`DEFAULT_PROJECTS_LIMIT` в core), но задаётся
 * явно: клиент не должен зависеть от серверного дефолта при смене версии.
 */
export const PROJECTS_PAGE_LIMIT = 100

/**
 * Слияние сводки списка с уже загруженной записью (PROP-054).
 *
 * Список проектов — **сводки** (ADR-118 §4): тяжёлых полей `plan` в них нет
 * (журнал `log` вынесен из детали совсем). Если запись уже есть в сторе с
 * загруженным планом, сводка его не затирает — иначе `loadProjects()` стирал
 * бы план открытого проекта (панель «Проект» показывала бы пустой план).
 *
 * Если сводка пришла **с** планом (деталь) — она авторитетна.
 *
 * PROP-133: состояние доступа (`group_members`/`everyone_role`/`visibility`)
 * — **производное от списка доступа**, и сводка списка его несёт наравне с
 * деталью. Старый сервер (поля нет) не должен затирать уже загруженное
 * состояние — иначе бейдж режима в дереве «мигал» бы. Поэтому каждое поле
 * переносится по отдельности: `undefined` в сводке — «сервер не знает»,
 * значение (включая `null`) — авторитетно.
 *
 * ADR-154: серверные счётчики сессий (`main_session_count`/
 * `archived_session_count`) переносятся тем же правилом, но признак «знаю» —
 * **число** (`typeof === 'number'`): отсутствие поля в пришедшем DTO (старый
 * сервер/частичный payload), `undefined` и `null` — «сервер не знает»,
 * известное значение сохраняется. Потеря этих чисел ломала не косметику: бейдж
 * группы в дереве считается именно по счётчику, и после перечитывания детали
 * он «схлопывался» до числа загруженных строк (84 → 10), а итог «все 84» не
 * рисовался вовсе.
 */
function mergeProjectSummary(existing: ProjectData | undefined, incoming: ProjectData): ProjectData {
  if (!existing) return incoming
  if (incoming.plan !== undefined && incoming.plan !== null) return incoming
  return {
    ...existing,
    ...incoming,
    plan: existing.plan ?? null,
    group_members: incoming.group_members !== undefined ? incoming.group_members : existing.group_members ?? null,
    everyone_role: incoming.everyone_role !== undefined ? incoming.everyone_role : existing.everyone_role ?? null,
    visibility: incoming.visibility !== undefined ? incoming.visibility : existing.visibility,
    // PROP-154 (Ф1): `archived_at` — серверная метка архива. Частичный payload
    // без поля (старое событие/точечный ответ) НЕ затирает метку: отсутствие
    // поля — «сервер не знает», значение (включая `null`) — авторитетно.
    archived_at: incoming.archived_at !== undefined ? incoming.archived_at : existing.archived_at,
    // ADR-154: серверные счётчики сессий — авторитетно только **число**
    // (`undefined`/`null` — «сервер не знает»): сохраняем уже известное.
    main_session_count:
      typeof incoming.main_session_count === 'number'
        ? incoming.main_session_count
        : existing.main_session_count,
    archived_session_count:
      typeof incoming.archived_session_count === 'number'
        ? incoming.archived_session_count
        : existing.archived_session_count,
  }
}

/** Слот single-flight загрузки детали проекта (ADR-162). */
const projectFetches = new Map<string, SingleFlightSlot<ProjectData | null>>()

export const useProjectsStore = create<ProjectsStore>((set, get) => ({
  projects: [],
  loading: false,
  error: null,
  total: 0,
  nextOffset: null,
  loadingMore: false,
  stale: false,

  loadProjects: async () => {
    set({ loading: true, error: null })
    try {
      // Список проектов пагинирован: грузим **первую** страницу.
      // `include_archived: true` — сервер по умолчанию архивные **скрывает**
      // (PROP-154 Ф1), а дерево само раскладывает их по секциям («активные» /
      // «Архив»); без флага архивный проект пропадал бы из секции «Архив».
      const page = await synthApi.getProjectsPage({
        limit: PROJECTS_PAGE_LIMIT,
        include_archived: true,
      })
      const remoteOffline = page.remote_offline === true
      useHybridStore.getState().markRemoteDegraded(remoteOffline)
      const incoming = page.projects ?? []
      set((s) => {
        if (!remoteOffline) {
          return {
            // Сводка не затирает уже загруженную деталь (план) — см. `mergeProjectSummary`.
            projects: incoming.map((item) => {
              const existing = s.projects.find((p) => p.id === item.id)
              return mergeProjectSummary(existing, item)
            }),
            total: typeof page.total === 'number' ? page.total : incoming.length,
            nextOffset: typeof page.next_offset === 'number' ? page.next_offset : null,
            loading: false,
            stale: false,
          }
        }
        // Offline-деградация: сервер отдал только локальный мир. Ранее
        // загруженные удалённые проекты не затираем.
        const hadRemote = s.projects.some((p) => p.origin === 'remote')
        const hasRemote = incoming.some((p) => p.origin === 'remote')
        if (hadRemote && !hasRemote) {
          return { loading: false, stale: true }
        }
        return {
          projects: incoming.map((item) => {
            const existing = s.projects.find((p) => p.id === item.id)
            return mergeProjectSummary(existing, item)
          }),
          total: typeof page.total === 'number' ? page.total : incoming.length,
          nextOffset: typeof page.next_offset === 'number' ? page.next_offset : null,
          loading: false,
          stale: true,
        }
      })
      // PROP-154 (Ф2): избранные проекты вне первой страницы — одним запросом.
      if (useUserSettingsStore.getState().favoriteProjects.length > 0) {
        await get().loadFavoriteProjects()
      }
    } catch (e) {
      set({ error: (e as Error).message, loading: false })
    }
  },

  /**
   * PROP-154 (Ф2): догрузка избранных проектов (`GET /projects?favorite=true`).
   *
   * Записи **смешиваются** по `id` с уже загруженными (новые — в конец; слияние
   * `mergeProjectSummary`, чтобы сводка не затёрла загруженную деталь/план).
   * `total` и `nextOffset` не меняются: это дополнение к списку, а не страница.
   * Ошибки — тихие.
   */
  loadFavoriteProjects: async () => {
    try {
      const page = await synthApi.getProjectsPage({ favorite: true, include_archived: true })
      const incoming = page.projects ?? []
      if (incoming.length === 0) return
      set((s) => {
        const byId = new Map(s.projects.map((p) => [p.id, p] as const))
        for (const item of incoming) byId.set(item.id, mergeProjectSummary(byId.get(item.id), item))
        return { projects: [...byId.values()] }
      })
    } catch {
      // Тихо: избранные проекты — дополнение к списку.
    }
  },

  /**
   * Догрузка следующей страницы списка проектов (кнопка «Показать ещё»).
   *
   * Страница **дописывается** к уже загруженной: раскрытые проекты и выбранная
   * сессия не сбрасываются (список в сторе — единственный источник для дерева).
   */
  loadMoreProjects: async () => {
    const { nextOffset, loadingMore } = get()
    if (loadingMore || nextOffset === null) return
    set({ loadingMore: true })
    try {
      const page = await synthApi.getProjectsPage({
        limit: PROJECTS_PAGE_LIMIT,
        offset: nextOffset,
        // Тот же набор, что у первой страницы (курсоры считаются по набору):
        // иначе догрузка «съезжала» бы на число архивных проектов.
        include_archived: true,
      })
      set((s) => {
        const seen = new Set(s.projects.map((p) => p.id))
        const incoming = (page.projects ?? []).filter((p) => !seen.has(p.id))
        return {
          projects: [...s.projects, ...incoming],
          total: typeof page.total === 'number' ? page.total : s.total,
          nextOffset: typeof page.next_offset === 'number' ? page.next_offset : null,
        }
      })
    } catch (e) {
      set({ error: (e as Error).message })
    } finally {
      set({ loadingMore: false })
    }
  },

  // Загружает проект по id и кладёт его в стор (upsert). Возвращает null при ошибке.
  //
  // Слияние (`mergeProjectSummary`), а не замена записи целиком: деталь может
  // прийти без серверных счётчиков сессий (старый сервер/частичный ответ), а
  // UI считает бейдж группы именно по ним — без слияния счёт терялся.
  //
  // Single-flight (ADR-162): параллельные вызовы дают один запрос, все
  // получают его результат; вызов во время запроса помечает `dirty` — после
  // завершения выполняется один повторный (latest-wins). Ошибка не залипает в
  // карте in-flight: слот снимается в `finally`.
  getProject: async (id) => {
    return runSingleFlight(projectFetches, id, async () => {
      try {
        const project = await synthApi.getProject(id)
        set((s) => {
          const existing = s.projects.find((p) => p.id === project.id)
          if (existing) {
            return {
              projects: s.projects.map((p) => (p.id === project.id ? mergeProjectSummary(existing, project) : p)),
            }
          }
          return { projects: [project, ...s.projects] }
        })
        return project as ProjectData | null
      } catch (e) {
        set({ error: (e as Error).message })
        return null
      }
    })
  },

  // ADR-075: ошибки пробрасываются (как в publishProject/forkRemoteProject) —
  // вызывающий различает 409 `WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED` и повторяет
  // запрос с `confirmOutsideRoot: true`.
  createProject: async (data) => {
    try {
      const project = await synthApi.createProject(data)
      set((s) => ({
        projects: [project, ...s.projects],
        // Курсор страниц считается по позициям на сервере: новый проект сдвигает
        // их на единицу, поэтому курсор уменьшается (иначе один проект выпадет
        // из выборки при догрузке).
        nextOffset: s.nextOffset === null ? null : Math.max(0, s.nextOffset - 1),
      }))
      return project
    } catch (e) {
      set({ error: (e as Error).message })
      throw e
    }
  },

  updateProject: async (id, data) => {
    try {
      const updated = await synthApi.updateProject(id, data)
      // Слияние, а не замена: ответ мутации — DTO проекта, но частичный
      // (счётчики могут отсутствовать) — серверный счёт основных сессий и
      // загруженный план должны сохраниться (см. `mergeProjectSummary`).
      set((s) => ({
        projects: s.projects.map((p) => (p.id === id ? mergeProjectSummary(p, updated) : p)),
      }))
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  deleteProject: async (id) => {
    // Гибрид: удаление удалённого проекта выполняется на сервере — подтверждение.
    const project = get().projects.find((p) => p.id === id)
    if (project?.origin === 'remote') {
      const ok = await confirm({ title: i18nText('hybrid.confirmDeleteRemoteProject'), variant: 'danger' })
      if (!ok) return false
    }
    try {
      await synthApi.deleteProject(id)
      set((s) => ({
        projects: s.projects.filter((p) => p.id !== id),
        // Список на сервере тоже сократился — курсор страниц сдвигается на
        // единицу (см. `createProject`).
        nextOffset: s.nextOffset === null ? null : Math.max(0, s.nextOffset - 1),
      }))
      return true
    } catch (e) {
      set({ error: (e as Error).message })
      return false
    }
  },

  updateProjectInList: (project) => {
    set((s) => ({ projects: s.projects.map((p) => (p.id === project.id ? project : p)) }))
  },

  /** PROP-154 (Ф1): архив проекта (read-only). `force` — ADMIN/LEAD, пропускает preflight. */
  archiveProject: async (id, force?) => {
    try {
      const updated = await synthApi.archiveProject(id, { force })
      set((s) => ({
        projects: s.projects.map((p) => (p.id === id ? mergeProjectSummary(p, updated) : p)),
      }))
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  /** PROP-154 (Ф1): выход проекта из архива (без preflight). */
  unarchiveProject: async (id) => {
    try {
      const updated = await synthApi.unarchiveProject(id)
      set((s) => ({
        projects: s.projects.map((p) => (p.id === id ? mergeProjectSummary(p, updated) : p)),
      }))
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  /**
   * ADR-140 Ф3: передача владения (`POST /projects/:id/transfer`).
   *
   * Ответ — деталь проекта с новым владельцем; запись в списке обновляется
   * слиянием (`mergeProjectSummary`), чтобы уже загруженный план не затирался
   * сводкой. Ошибка — пробрасывается вызывающему (он показывает текст).
   */
  transferProject: async (id, userId) => {
    try {
      const updated = await synthApi.transferProject(id, userId)
      set((s) => ({
        projects: s.projects.map((p) => (p.id === id ? mergeProjectSummary(p, updated) : p)),
      }))
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      throw e
    }
  },

  // Гибрид: локальный проект → сервер (проект + сессии + файлы). После успеха
  // перечитываем списки — удалённая копия появляется в дереве проектов.
  publishProject: async (id, opts) => {
    try {
      const result = await synthApi.publishProject(id, opts)
      await get().loadProjects()
      await useSessionsStore.getState().loadSessions()
      return result
    } catch (e) {
      set({ error: (e as Error).message })
      throw e
    }
  },

  // Гибрид: удалённый проект → локальная копия (проект + сессии + файлы).
  forkRemoteProject: async (id, opts) => {
    try {
      const project = await synthApi.forkRemoteProject(id, opts)
      await get().loadProjects()
      await useSessionsStore.getState().loadSessions()
      return project
    } catch (e) {
      set({ error: (e as Error).message })
      throw e
    }
  },
}))
