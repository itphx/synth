import { create } from 'zustand'
import type { SessionData, EntityOrigin } from '@/lib/api/synthApi'
import type { SessionMode } from '@itphx/synth-shared'
import { synthApi } from '@/lib/api/synthApi'
import { loadRoutingDefaults, routingDefaultsToSettings } from '@/lib/routingDefaults'
import { useUIStore } from './useUIStore'
import { useChatStore } from './chatStore'
import { isTransportConnected } from './transportStore'
import { notifyPendingActionSessions } from '@/hooks/useNotification'
import { useHybridStore } from './hybridStore'
import { useUserSettingsStore } from './userSettingsStore'
import { i18nText } from '@/lib/i18n/text'
import { confirm } from '@/lib/confirm'

interface SessionsStore {
  sessions: SessionData[]
  loading: boolean
  error: string | null
  /**
   * Всего видимых сессий (после фильтра видимости и `project_id`) — из
   * `GET /sessions` (`total`). Больше, чем в загруженной странице.
   */
  total: number
  /**
   * Постраничная догрузка **по группам дерева** (ключ — `projectId` или
   * `'__none__'` для сессий без проекта).
   *
   * Глобальной пагинации дерева больше нет: `GET /sessions?offset=…` без
   * `project_id` приносил строки **всех** проектов — росла каждая группа, а
   * текущая получала только попавшее в страницу (у старых проектов сессии
   * лежат на дальних страницах, и добавить было нечего). Теперь страница
   * адресная: `GET /sessions?project_id=<id>&limit=…&offset=…`.
   */
  scopes: Record<string, SessionScopePage>
  /** Фильтр проекта, под которым загружен список (`null` — без проекта). */
  listProjectId: string | null
  /**
   * Список показан по данным до потери связи (offline-деградация гибрида):
   * сервер ответил локальным миром (`remote_offline`), удалённая часть
   * недоступна — ранее загруженные удалённые сессии сохранены.
   */
  stale: boolean

  loadSessions: (projectId?: string | null) => Promise<void>
  /**
   * Догрузить **следующую страницу своей группы** (проекта или «без проекта»).
   * `key` — `projectId` либо `'__none__'`.
   */
  loadSessionScope: (key: string) => Promise<void>
  /**
   * PROP-154 (Ф2): догрузить **закреплённые** сессии пользователя
   * (`GET /sessions?pinned=true`) в порядке списка закрепа.
   *
   * Нужно дереву: закреплённая сессия могла не попасть в глобальную первую
   * страницу (`limit=100`) — тогда её не было среди первых строк группы. Мёрж
   * по `id` в `sessions`, курсоры групп/`total`/`listProjectId` не трогаем.
   */
  loadPinnedSessions: () => Promise<void>
  /** PROP-154 (Ф1): архив сессии (read-only). `force` — ADMIN/LEAD, пропускает preflight. */
  archiveSession: (sessionId: string, force?: boolean) => Promise<SessionData | null>
  /** PROP-154 (Ф1): выход сессии из архива (без preflight). */
  unarchiveSession: (sessionId: string) => Promise<SessionData | null>
  /**
   * PROP-154 (Ф3): отметка «сессия завершена» (зелёная галочка в дереве у всех).
   *
   * Возвращает исход, а не запись: на неполный ToDo-список сервер отвечает
   * `409 SESSION_NOT_COMPLETABLE`, и вызывающий (дерево) показывает разный
   * текст тоста для «нельзя завершить» и прочих ошибок.
   */
  completeSession: (sessionId: string, completed: boolean) => Promise<CompleteSessionResult>
  createSession: (data: {
    name?: string
    project_id?: string | null
    settings?: Record<string, unknown>
    origin?: EntityOrigin
  }) => Promise<SessionData | null>
  forkSession: (sessionId: string, options?: { message_id?: string; message_index?: number; title?: string }) => Promise<SessionData | null>
  moveSession: (sessionId: string, projectId: string | null, moveConsent?: { stop_running: boolean; cancel_automations: boolean }) => Promise<SessionData | null>
  renameSession: (sessionId: string, newName: string) => Promise<SessionData | null>
  /**
   * Перегенерировать авто-название сессии: PATCH /sessions/:id { title: '' } —
   * сервер синхронно генерирует новый заголовок по диалогу и возвращает DTO
   * сессии. Обновляет запись сессии в сторе и заголовок открытого таба.
   */
  regenerateSessionTitle: (sessionId: string) => Promise<SessionData | null>
  /** Обновить иконку/цвет сессии (PATCH /sessions/:id); `null` — сброс. */
  updateSessionMeta: (
    sessionId: string,
    meta: { icon?: string | null; color?: string | null },
  ) => Promise<SessionData | null>
  deleteSession: (sessionId: string) => Promise<boolean>
  setSessionMode: (sessionId: string, mode: SessionMode) => Promise<SessionData>
  upsertSession: (session: SessionData) => void
  getSessionsByProject: (projectId: string | null) => SessionData[]
}

/** Исход отметки «сессия завершена»: код ошибки — для выбора текста тоста. */
export interface CompleteSessionResult {
  ok: boolean
  /** Машинный код отказа сервера (например, `SESSION_NOT_COMPLETABLE`). */
  code?: string
  error?: string
}

/**
 * Состояние постраничной догрузки одной группы дерева (проекта/«без проекта»).
 *
 * - `nextOffset` — курсор следующей страницы группы (`null` — страниц больше нет);
 * - `total` — видимых сессий группы по серверу;
 * - `mainTotal` — **основных** (не саб-агентских) сессий группы (`main_total` из
 *   страницы): бейдж группы и итог порционной догрузки не зависят от пагинации;
 * - `loading` — идёт запрос (повторный вход — no-op).
 */
export interface SessionScopePage {
  nextOffset: number | null
  total: number
  mainTotal: number | null
  loading: boolean
}

/**
 * Ключ scope для группы «Без проекта».
 *
 * На сервер уходит как `project_id=none` — отдельный маркер «сессии без
 * проекта» (пустой параметр означает «фильтра нет»).
 */
export const NO_PROJECT_SCOPE_KEY = '__none__'

/** Тело PATCH /sessions/:id, которое использует этот стор. */
type SessionPatch = { name?: string; title?: string }

/**
 * Размер страницы списка сессий.
 *
 * Совпадает с серверным дефолтом (`DEFAULT_SESSIONS_LIMIT` в core), но задаётся
 * явно: клиент не должен зависеть от серверного дефолта при смене версии.
 */
export const SESSIONS_PAGE_LIMIT = 100

/**
 * PATCH сессии + единая обработка ошибки (общая часть для renameSession и
 * regenerateSessionTitle): при ошибке — `error` в сторе и `null`.
 */
async function patchSession(sessionId: string, patch: SessionPatch): Promise<SessionData | null> {
  try {
    return await synthApi.updateSession(sessionId, patch)
  } catch (e) {
    useSessionsStore.setState({ error: (e as Error).message })
    return null
  }
}

/**
 * Слияние частичного DTO сессии с уже загруженной записью (PROP-154).
 *
 * Три серверные метки живут отдельно от тела сводки и приходят не в каждом
 * ответе (точечный `PATCH`, событие `session.updated`, ответ `GET /sessions` со
 * старого сервера): **отсутствие поля в DTO ≠ «метки нет»** — прежнее значение
 * сохраняется, иначе любое точечное обновление стирает результат:
 *
 * - `pending_approvals` — счётчик висящих подтверждений (метка «ждёт
 *   подтверждения прав»): поле есть — доверяем (даже `0`);
 * - `status.viewed_turn_key` — серверная метка «исход последнего хода
 *   просмотрен» (`null` — значимое значение: сервер явно сказал «не просмотрено»);
 * - `status.dismissed_error_turn_key` — серверная метка «плашка ошибки этого
 *   исхода снята человеком» (та же семантика `undefined`/`null`);
 * - `archived_at`/`completed_at`/`completed_by` — архив (read-only) и отметка
 *   «сессия завершена».
 *
 * Один шов на все места применения DTO (стор сессий + транспорт): раньше это
 * была композиция трёх функций `withStableMeta(withViewedTurnKey(withPendingApprovals(…)))`,
 * скопированная в четырёх местах — любая правка правил забывалась в одном из них.
 */
export function mergeSession(prev: SessionData | undefined, next: SessionData): SessionData {
  if (!prev) return next
  const merged: SessionData = { ...next }

  // Счётчик ожиданий подтверждений.
  if (merged.pending_approvals === undefined && prev.pending_approvals !== undefined) {
    merged.pending_approvals = prev.pending_approvals
  }

  // Серверная метка «просмотрено» (`null` — значимое значение, поэтому проверка
  // именно на `undefined`).
  const prevViewedKey = prev.status?.viewed_turn_key
  if (prevViewedKey !== undefined && next.status?.viewed_turn_key === undefined) {
    merged.status = { ...(next.status ?? {}), viewed_turn_key: prevViewedKey }
  }

  // Серверная метка «плашка ошибки снята» — та же семантика: без сохранения
  // частичный payload (`session.updated` от старого ядра, `PATCH`-эхо) вернул бы
  // плашку финальной ошибки, хотя человек её уже снял.
  const prevDismissedKey = prev.status?.dismissed_error_turn_key
  if (prevDismissedKey !== undefined && next.status?.dismissed_error_turn_key === undefined) {
    merged.status = { ...(merged.status ?? next.status ?? {}), dismissed_error_turn_key: prevDismissedKey }
  }

  // Серверные метки архива и отметки «завершена».
  if (merged.archived_at === undefined) merged.archived_at = prev.archived_at
  if (merged.completed_at === undefined) merged.completed_at = prev.completed_at
  if (merged.completed_by === undefined) merged.completed_by = prev.completed_by

  return merged
}

/** Обновить запись сессии в сторе по ответу сервера. */
function applySession(sessionId: string, updated: SessionData): void {
  useSessionsStore.setState((s) => ({
    sessions: s.sessions.map((sess) =>
      sess.id === sessionId ? mergeSession(sess, updated) : sess,
    ),
  }))
}

export const useSessionsStore = create<SessionsStore>((set, get) => ({
  sessions: [],
  loading: false,
  error: null,
  total: 0,
  scopes: {},
  listProjectId: null,
  stale: false,

  loadSessions: async (projectId?) => {
    set({ loading: true, error: null })
    try {
      // Список сессий пагинирован (ADR-089): грузим **первую** страницу.
      // `include_archived`: архивные сессии живут в группах своих проектов (с
      // бейджем «архив»), а не отдельным списком — второго запроса и второго
      // источника правды больше нет (PROP-154, ревизия секций «Избранное»/«Архив»).
      const page = await synthApi.getSessionsPage({
        project_id: projectId ?? undefined,
        include_archived: true,
        limit: SESSIONS_PAGE_LIMIT,
      })
      const remoteOffline = page.remote_offline === true
      useHybridStore.getState().markRemoteDegraded(remoteOffline)
      // Заменился ли список целиком (ветка offline, где список сохранён, — нет).
      let replaced = !remoteOffline
      set((s) => {
        // Список DTO без `pending_approvals` (старый сервер) — прежние
        // счётчики ожиданий сохраняем: отсутствие поля не значит «ожиданий нет».
        const prevById = new Map(s.sessions.map((sess) => [sess.id, sess]))
        const incoming = (page.sessions ?? []).map((sess) => mergeSession(prevById.get(sess.id), sess))
        if (!remoteOffline) {
          return {
            sessions: incoming,
            total: typeof page.total === 'number' ? page.total : incoming.length,
            listProjectId: projectId ?? null,
            // Список заменён — курсоры групп (собранные по прежнему составу) инвалидируются:
            // иначе группа с `nextOffset: null` считала себя исчерпанной и не показывала
            // ни строк, ни кнопок. Группы заново догрузят свои страницы.
            scopes: {},
            loading: false,
            stale: false,
          }
        }
        // Offline-деградация: сервер отдал только локальный мир. Ранее
        // загруженный удалённый список не затираем — иначе «все сессии пропали».
        const hadRemote = s.sessions.some((sess) => sess.origin === 'remote')
        const hasRemote = incoming.some((sess) => sess.origin === 'remote')
        if (hadRemote && !hasRemote) {
          replaced = false
          return { listProjectId: projectId ?? null, loading: false, stale: true }
        }
        return {
          sessions: incoming,
          total: typeof page.total === 'number' ? page.total : incoming.length,
          listProjectId: projectId ?? null,
          scopes: {},
          loading: false,
          stale: true,
        }
      })
      // PROP-154 (Ф2): закреплённые сессии вне первой страницы — одним запросом,
      // чтобы закреплённая сессия стала первой строкой своей группы.
      if (replaced && useUserSettingsStore.getState().pinnedSessions.length > 0) {
        await get().loadPinnedSessions()
      }
      // Второй путь доставки «требуется действие»: страница была закрыта, и
      // ожидание (`pending_approvals`/`queue_stopped`) уже висело — событие
      // `permission.asked` клиент не увидит вовсе. Один сводный тост на сессию;
      // повторная загрузка списка его не дублирует (метка в `notificationStore`
      // снимается, когда ожидание исчезло).
      notifyPendingActionSessions(get().sessions)
    } catch (e) {
      set({ error: (e as Error).message, loading: false })
    }
  },

  /**
   * Догрузка **следующей страницы своей группы** дерева (проекта или «без проекта»).
   *
   * Страница адресная (`project_id=<id>` либо `none`): в стор попадают только
   * строки этой группы, поэтому соседние группы не меняются. Строки
   * **дописываются** к уже загруженным (без дублей по `id`): дерево, раскрытые
   * группы и выбранная сессия не сбрасываются. Если страница группы ещё ни разу
   * не грузилась — начинаем с нуля: уже известные строки придут повторно и
   * смёржаются по `id`, зато сразу известны `total`/`main_total`/`next_offset`.
   *
   * `include_archived` — тот же параметр, что у первой страницы: серверный
   * `main_total` группы считается по тому же набору, что и бейдж проекта
   * (активные + архивные основные), иначе обещание «Показать ещё N» разошлось бы
   * с числом добавляемых строк.
   *
   * Повторный вход во время загрузки — no-op (`loading`).
   */
  loadSessionScope: async (key: string) => {
    if (get().scopes[key]?.loading === true) return
    const offset = get().scopes[key]?.nextOffset ?? 0
    set((s) => ({
      scopes: {
        ...s.scopes,
        [key]: {
          nextOffset: s.scopes[key]?.nextOffset ?? null,
          total: s.scopes[key]?.total ?? 0,
          mainTotal: s.scopes[key]?.mainTotal ?? null,
          loading: true,
        },
      },
    }))
    try {
      const page = await synthApi.getSessionsPage({
        project_id: key === NO_PROJECT_SCOPE_KEY ? 'none' : key,
        include_archived: true,
        limit: SESSIONS_PAGE_LIMIT,
        offset,
      })
      const incoming = page.sessions ?? []
      set((s) => {
        // Мёрж по id: серверные метки прежней записи сохраняет `mergeSession`,
        // а сам объект приоритетнее — если запись пришла, верим ей.
        const byId = new Map(s.sessions.map((sess) => [sess.id, sess] as const))
        for (const sess of incoming) byId.set(sess.id, mergeSession(byId.get(sess.id), sess))
        return {
          sessions: incoming.length > 0 ? [...byId.values()] : s.sessions,
          total: typeof page.total === 'number' ? page.total : s.total,
          scopes: {
            ...s.scopes,
            [key]: {
              nextOffset: typeof page.next_offset === 'number' ? page.next_offset : null,
              total: typeof page.total === 'number' ? page.total : 0,
              mainTotal: typeof page.main_total === 'number' ? page.main_total : null,
              loading: false,
            },
          },
        }
      })
    } catch (e) {
      set((s) => ({
        error: (e as Error).message,
        scopes: {
          ...s.scopes,
          [key]: {
            nextOffset: s.scopes[key]?.nextOffset ?? null,
            total: s.scopes[key]?.total ?? 0,
            mainTotal: s.scopes[key]?.mainTotal ?? null,
            loading: false,
          },
        },
      }))
    }
  },

  /**
   * PROP-154 (Ф2): догрузка закреплённых сессий (`GET /sessions?pinned=true`).
   *
   * Один запрос вместо чтения страниц: сервер отдаёт только закреплённые и в
   * порядке списка закрепа. Записи **смешиваются** по `id` с уже загруженными
   * (приоритет — пришедшая запись); курсоры групп, `total` и `listProjectId` не
   * меняются — это дополнение к списку, а не новая страница. Ошибки — тихие:
   * без закреплённых сессий дерево остаётся рабочим.
   */
  loadPinnedSessions: async () => {
    try {
      const page = await synthApi.getSessionsPage({ pinned: true, include_archived: true })
      const incoming = page.sessions ?? []
      if (incoming.length === 0) return
      set((s) => {
        const byId = new Map(s.sessions.map((sess) => [sess.id, sess] as const))
        for (const sess of incoming) byId.set(sess.id, mergeSession(byId.get(sess.id), sess))
        return { sessions: [...byId.values()] }
      })
    } catch {
      // Тихо: закреплённые сессии — дополнение к списку, его ошибка не должна
      // выглядеть как «дерево не загрузилось».
    }
  },

  createSession: async (data) => {
    try {
      // Переносим глобальные дефолты маршрутизации (ADR-034) в новую сессию,
      // если вызывающий код явно не передал settings.
      const session = await synthApi.createSession({
        ...data,
        settings: data.settings ?? routingDefaultsToSettings(loadRoutingDefaults()),
      })
      // Гибрид: не теряем origin свежесозданной сессии (бейдж/фильтры в дереве).
      // Ответ API почти всегда несёт origin, но страхуемся на случай отсутствия.
      const normalized = { ...session, origin: session.origin ?? data.origin ?? ('local' as const) }
      if (!isTransportConnected()) {
        // Новая сессия — **в начало** списка; страницы не сбрасываем
        // (догруженные страницы остаются в сторе).
        set((s) => ({ sessions: [normalized, ...s.sessions], total: s.total + 1 }))
      }
      return normalized
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  forkSession: async (sessionId, options) => {
    try {
      const fork = await synthApi.forkSession(sessionId, options)
      if (!isTransportConnected()) {
        set((s) => {
          if (s.sessions.some((ses) => ses.id === fork.id)) return s
          return { sessions: [fork, ...s.sessions] }
        })
      }
      return fork
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  moveSession: async (sessionId, projectId, moveConsent) => {
    // Оптимистичный перенос: дерево обновляется сразу (DnD/контекстное меню),
    // не дожидаясь события `session.moved` — если событие потерялось или
    // транспорт подключён (прежний путь обновлял стор только при отключённом
    // транспорте, и «ничего не происходило»). Откат при ошибке — ниже.
    const prevProjectId = get().sessions.find((s) => s.id === sessionId)?.project_id ?? null
    set((s) => ({
      sessions: s.sessions.map((sess) =>
        sess.id === sessionId ? { ...sess, project_id: projectId } : sess,
      ),
    }))
    try {
      const updated = await synthApi.updateSession(sessionId, {
        project_id: projectId,
        ...(moveConsent ? { move_consent: moveConsent } : {}),
      })
      if (updated) {
        set((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId ? mergeSession(sess, updated) : sess,
          ),
        }))
      }
      return updated
    } catch (e) {
      // Откат: сессия остаётся в прежнем проекте, а вызывающий показывает
      // причину (409 с блокерами, 403, …) — молча «ничего не происходит» нет.
      set((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === sessionId ? { ...sess, project_id: prevProjectId } : sess,
        ),
        error: (e as Error).message,
      }))
      throw e
    }
  },

  renameSession: async (sessionId, newName) => {
    const updated = await patchSession(sessionId, { name: newName })
    if (!updated) return null
    if (!isTransportConnected()) {
      applySession(sessionId, updated)
    }
    return updated
  },

  // Перегенерация авто-названия: PATCH { title: '' } — сервер сам генерирует
  // заголовок по диалогу. Ответ — источник истины: обновляем запись сессии в
  // сторе и заголовок открытого таба (событие session.updated придёт позже).
  regenerateSessionTitle: async (sessionId) => {
    const updated = await patchSession(sessionId, { title: '' })
    if (!updated) return null
    applySession(sessionId, updated)
    const newTitle = updated.name
    if (newTitle) {
      useUIStore.getState().updateTabTitle(`chat-${sessionId}`, newTitle)
    }
    return updated
  },

  // Иконка/цвет сессии (PATCH): локально применяем сразу — дерево/табы
  // обновляются мгновенно, не дожидаясь события session.updated.
  updateSessionMeta: async (sessionId, meta) => {
    try {
      const updated = await synthApi.updateSession(sessionId, meta)
      set((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === sessionId ? mergeSession(sess, { ...sess, ...updated }) : sess,
        ),
      }))
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  /** PROP-154 (Ф1): архив сессии (read-only). `force` — ADMIN/LEAD, пропускает preflight. */
  archiveSession: async (sessionId, force?) => {
    try {
      const updated = await synthApi.archiveSession(sessionId, { force })
      applySession(sessionId, updated)
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  /** PROP-154 (Ф1): выход сессии из архива (без preflight). */
  unarchiveSession: async (sessionId) => {
    try {
      const updated = await synthApi.unarchiveSession(sessionId)
      applySession(sessionId, updated)
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      return null
    }
  },

  /**
   * PROP-154 (Ф3): отметка «сессия завершена» (зелёная галочка в дереве у всех).
   *
   * Код/сообщение отказа отдаются вызывающему: `409 SESSION_NOT_COMPLETABLE`
   * (незакрытые пункты ToDo) — это не «ошибка сети», а объяснимое правило,
   * и дерево показывает для него отдельный текст.
   */
  completeSession: async (sessionId, completed) => {
    try {
      const updated = await synthApi.completeSession(sessionId, completed)
      applySession(sessionId, updated)
      return { ok: true }
    } catch (e) {
      const error = (e as Error).message
      set({ error })
      return { ok: false, code: (e as { code?: string }).code, error }
    }
  },

  async deleteSession(sessionId: string) {
    // Гибрид: удаление удалённой сессии выполняется на сервере — подтверждение.
    const session = get().sessions.find((s) => s.id === sessionId)
    if (session?.origin === 'remote') {
      const ok = await confirm({ title: i18nText('hybrid.confirmDeleteRemoteSession'), variant: 'danger' })
      if (!ok) return false
    }
    try {
      await synthApi.deleteSession(sessionId)
      if (!isTransportConnected()) {
        set((s) => ({
          sessions: s.sessions.filter((sess) => sess.id !== sessionId),
          total: Math.max(0, s.total - 1),
        }))
      }

      const tabId = `chat-${sessionId}`
      const uiState = useUIStore.getState()
      const tab = uiState.centerTabs.find((t) => t.id === tabId)
      if (tab) {
        uiState.closeTab(tabId)
      }

      useChatStore.getState().clearSession(sessionId)

      return true
    } catch (e) {
      set({ error: (e as Error).message })
      return false
    }
  },

  // Plan/Act режим сессии (ADR-025): PATCH /sessions/:id { mode }
  // Бросает ошибку при неудаче — вызывающий код решает, что показать.
  setSessionMode: async (sessionId, mode) => {
    try {
      const updated = await synthApi.patchSessionMode(sessionId, mode)
      set((s) => ({
        sessions: s.sessions.map((sess) =>
          sess.id === sessionId ? mergeSession(sess, updated) : sess,
        ),
      }))
      return updated
    } catch (e) {
      set({ error: (e as Error).message })
      throw e
    }
  },

  // Кладёт актуальные данные сессии в стор (например, после GET /sessions/:id).
  // Повторяет паттерн setSessionMode (map), но добавляет сессию, если её ещё нет
  // в сторе (например, до loadSessions или для сессии из другого проекта).
  //
  // DTO без серверных меток (старый сервер, событие без полей) — их сохраняет
  // `mergeSession`: отсутствие поля не значит «метки нет».
  upsertSession: (session) =>
    set((s) => {
      const exists = s.sessions.some((ses) => ses.id === session.id)
      if (!exists) return { sessions: [session, ...s.sessions] }
      return {
        sessions: s.sessions.map((ses) =>
          ses.id === session.id ? mergeSession(ses, session) : ses,
        ),
      }
    }),

  getSessionsByProject: (projectId) => {
    return get().sessions.filter((s) => s.project_id === projectId)
  },
}))
