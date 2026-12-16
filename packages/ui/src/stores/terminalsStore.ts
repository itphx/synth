/**
 * Стор терминалов (PROP-132, Ф3б).
 *
 * Реестр живых терминалов + точечные операции. **Потока вывода в сторе нет**:
 * вывод — волатильный класс, он приходит отдельным HTTP-потоком NDJSON
 * (`GET /api/v2/terminals/:id/stream`, `lib/api/terminals.ts`), а по шине
 * приходят только метаданные терминала
 * (`terminal.created|updated|exited|deleted`).
 *
 * Источник истины — сервер: `GET /api/v2/terminals` (страница) + live-события.
 */

import { create } from 'zustand'
import {
  terminalsApi,
  toTerminalDto,
  toTerminalPatch,
  type CreateTerminalInput,
  type TerminalDto,
  type TerminalListOptions,
  type TerminalPatch,
} from '@/lib/api/terminals'

/**
 * Размер страницы списка терминалов по умолчанию (`DEFAULT_LIST_LIMIT` сервера).
 *
 * Им же меряется «развёрнутое окно» панели: пока пользователь не догрузил
 * страницы, поллинг просит ровно одну страницу (см. `load`).
 */
const LIST_PAGE_DEFAULT = 50
/** Потолок страницы списка терминалов (`MAX_LIST_LIMIT` сервера). */
const LIST_PAGE_MAX = 200

/** Страничные метаданные выборки терминалов (по ключу выборки). */
export interface TerminalsPageMeta {
  /** Всего терминалов в выборке (серверный `total`). */
  total: number
  /** Смещение следующей страницы (`null` — страниц больше нет). */
  nextOffset: number | null
  /** Идёт ли догрузка следующей страницы. */
  loadingMore: boolean
}

export interface TerminalsState {
  /** Терминалы по id. */
  terminalsById: Record<string, TerminalDto>
  /** Порядок отображения (свежие сверху). */
  order: string[]
  /**
   * id терминалов по ключу выборки (`project:<id>`/`session:<id>`/`all`).
   *
   * Реестр общий для всех потребителей (панель «Процессы», плавающая кнопка,
   * шапка сессии), поэтому выборка **сливается** с реестром, а не заменяет его:
   * чужой срез (терминалы другого проекта/сессии) терять нельзя. По этому же
   * ключу вычищаются только те записи, которые пришли из **этой** выборки и
   * больше сервер не отдаёт.
   */
  queryIds: Record<string, string[]>
  /**
   * Страничные метаданные по ключу выборки: `total`, `nextOffset` и признак
   * идущей догрузки. Нужны панели, чтобы перевести список на кит пагинации
   * (`usePanelPagination`/`PanelListFooter`), а не показывать первую страницу.
   */
  pageMeta: Record<string, TerminalsPageMeta>
  /** Идёт ли загрузка реестра. */
  loading: boolean
  /** Последняя ошибка чтения/мутации. */
  error: string | null

  /**
   * Перечитать реестр терминалов.
   *
   * `options.includeExited` — вместе с завершёнными (восстановленными после
   * рестарта ядра): без него сервер отдаёт **только живые** терминалы.
   *
   * Если выборка уже развёрнута (догружены страницы), запрос просит то же
   * окно — иначе поллинг сузил бы окно до первой страницы и «Показать ещё»
   * сбрасывалось бы каждые 5 с.
   */
  load: (options?: TerminalListOptions) => Promise<void>
  /**
   * Догрузить следующую страницу выборки (`offset = nextOffset`).
   *
   * Записи дописываются в общий реестр и в срез выборки (`queryIds[key]`),
   * метаданные выборки обновляются. Промис резолвится **после** обновления
   * стора (этого ждёт цикл догрузки `usePanelPagination`).
   */
  loadMore: (options?: TerminalListOptions) => Promise<void>
  /** Создать терминал (вернёт DTO или `null` при ошибке). */
  create: (input: CreateTerminalInput) => Promise<TerminalDto | null>
  /** Закрыть терминал (сервер убивает PTY). `true` — терминал закрыт. */
  close: (id: string) => Promise<boolean>
  /** Отправить ввод пользователя. */
  sendInput: (id: string, data: string) => Promise<void>
  /** Сообщить серверу новую геометрию терминала. */
  resize: (id: string, cols: number, rows: number) => Promise<void>
  /** Точечная правка (переименование / привязка к сессии). */
  patch: (id: string, patch: TerminalPatch) => Promise<void>
  /**
   * Переименовать терминал (`PATCH /terminals/:id { title }`).
   *
   * Пустое имя — **сброс** заголовка (`title: null`): терминал снова называется
   * оболочкой/id. Возвращает обновлённый снимок терминала либо `null` при
   * ошибке (ошибка также попадает в `error`).
   */
  rename: (id: string, title: string | null) => Promise<TerminalDto | null>
  /** Применить live-событие `terminal.*` (только метаданные). */
  applyEvent: (type: string, payload: Record<string, unknown>) => void
  /** Очистить реестр (смена пользователя/инстанса). */
  clear: () => void
}

/**
 * Порядок терминалов: свежие сверху, по `lastActivityAt`.
 *
 * Сортируются **все** записи реестра (выборки сливаются), а не только строки
 * последнего ответа.
 */
function sortOrder(byId: Record<string, TerminalDto>): string[] {
  return Object.keys(byId)
    .sort((a, b) => {
      const left = byId[a]?.lastActivityAt ?? 0
      const right = byId[b]?.lastActivityAt ?? 0
      if (left === right) return a < b ? 1 : -1
      return left < right ? 1 : -1
    })
}

/** Ключ выборки списка терминалов (по проекту / по сессии / по всему). */
export function terminalsQueryKey(options?: TerminalListOptions): string {
  if (options?.sessionId) return `session:${options.sessionId}`
  if (options?.projectId) return `project:${options.projectId}`
  return 'all'
}

/** id терминала из payload события (`terminal_id`). */
function eventTerminalId(payload: Record<string, unknown>): string {
  const value = payload['terminal_id'] ?? payload['terminalId'] ?? payload['id']
  return typeof value === 'string' ? value : ''
}

export const useTerminalsStore = create<TerminalsState>()((set, get) => ({
  terminalsById: {},
  order: [],
  queryIds: {},
  pageMeta: {},
  loading: false,
  error: null,

  load: async (options) => {
    set({ loading: true, error: null })
    try {
      const key = terminalsQueryKey(options)
      const loadedIds = get().queryIds[key]?.length ?? 0
      // Развёрнутое окно: пользователь уже догружал страницы — перечитываем
      // столько же, чтобы поллинг не сбрасывал «Показать ещё». Срез длиннее
      // потолка страницы сервера — берём потолок (хвост не вычищаем ниже).
      const request =
        loadedIds > LIST_PAGE_DEFAULT
          ? { ...options, limit: Math.min(loadedIds, LIST_PAGE_MAX) }
          : options
      const page = await terminalsApi.list(request)
      const fetchedIds = page.terminals.map((terminal) => terminal.id)
      set((state) => {
        const terminalsById = { ...state.terminalsById }
        const fetched = new Set(fetchedIds)
        for (const terminal of page.terminals) {
          terminalsById[terminal.id] = terminal
        }
        const prevIds = state.queryIds[key] ?? []
        // Окно покрывает весь загруженный срез → записи среза, которых сервер
        // больше не отдаёт, убираем. Окно меньше среза (срез длиннее потолка
        // страницы) → не вычищаем: догруженные страницы не должны пропадать на
        // поллинге (об исчезновении сообщают live-события `terminal.*`).
        const windowEnd = (page.offset ?? 0) + (page.limit ?? 0)
        const prune = windowEnd >= prevIds.length
        if (prune) {
          // Вычищаем только записи **этой** выборки: чужой срез (другой проект
          // или другая сессия) не трогаем — он ещё нужен другому потребителю.
          for (const id of prevIds) {
            if (fetched.has(id)) continue
            const record = terminalsById[id]
            // Завершённый терминал по «живой» выборке не удаляем: он мог
            // прийти в другой срез (`include_exited` — восстановленные после
            // рестарта ядра) — иначе он «мигает» между списками.
            if (!options?.includeExited && record?.status === 'exited') continue
            delete terminalsById[id]
          }
        }
        const nextIds = prune
          ? fetchedIds
          : [...prevIds, ...fetchedIds.filter((id) => !prevIds.includes(id))]
        const nextOffset =
          page.nextOffset === null ? null : Math.max(page.nextOffset, nextIds.length)
        return {
          terminalsById,
          order: sortOrder(terminalsById),
          queryIds: { ...state.queryIds, [key]: nextIds },
          pageMeta: {
            ...(state.pageMeta ?? {}),
            [key]: { total: page.total, nextOffset, loadingMore: false },
          },
          loading: false,
        }
      })
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  loadMore: async (options) => {
    const key = terminalsQueryKey(options)
    const meta = get().pageMeta?.[key]
    const offset = meta?.nextOffset
    // Страниц больше нет (или выборку ещё не читали) — догружать нечего.
    if (offset === null || offset === undefined) return
    set((state) => ({
      pageMeta: {
        ...(state.pageMeta ?? {}),
        [key]: { total: meta.total, nextOffset: offset, loadingMore: true },
      },
      error: null,
    }))
    try {
      const page = await terminalsApi.list({ ...options, offset })
      const fetchedIds = page.terminals.map((terminal) => terminal.id)
      set((state) => {
        const terminalsById = { ...state.terminalsById }
        for (const terminal of page.terminals) {
          terminalsById[terminal.id] = terminal
        }
        const prevIds = state.queryIds[key] ?? []
        const seen = new Set(prevIds)
        // Догруженная страница дописывается в конец среза: порядок среза —
        // серверный (страницы идут одна за другой), по нему считается окно.
        const nextIds = [...prevIds, ...fetchedIds.filter((id) => !seen.has(id))]
        const nextOffset =
          page.nextOffset === null ? null : Math.max(page.nextOffset, nextIds.length)
        return {
          terminalsById,
          order: sortOrder(terminalsById),
          queryIds: { ...state.queryIds, [key]: nextIds },
          pageMeta: {
            ...(state.pageMeta ?? {}),
            [key]: { total: page.total, nextOffset, loadingMore: false },
          },
        }
      })
    } catch (err) {
      set((state) => ({
        error: err instanceof Error ? err.message : String(err),
        pageMeta: {
          ...(state.pageMeta ?? {}),
          [key]: { total: meta.total, nextOffset: meta.nextOffset, loadingMore: false },
        },
      }))
    }
  },

  create: async (input) => {
    set({ error: null })
    try {
      const terminal = await terminalsApi.create(input)
      set((state) => {
        const terminalsById = { ...state.terminalsById, [terminal.id]: terminal }
        const order = [terminal.id, ...state.order.filter((id) => id !== terminal.id)]
        return { terminalsById, order }
      })
      return terminal
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
      return null
    }
  },

  close: async (id) => {
    set({ error: null })
    try {
      await terminalsApi.close(id)
      get().applyEvent('terminal.deleted', { terminal_id: id })
      return true
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
      return false
    }
  },

  sendInput: async (id, data) => {
    try {
      await terminalsApi.input(id, data)
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  resize: async (id, cols, rows) => {
    try {
      await terminalsApi.resize(id, cols, rows)
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  patch: async (id, patch) => {
    set({ error: null })
    try {
      const terminal = await terminalsApi.update(id, patch)
      set((state) => ({
        terminalsById: { ...state.terminalsById, [terminal.id]: terminal },
      }))
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  rename: async (id, title) => {
    set({ error: null })
    try {
      const terminal = await terminalsApi.update(id, { title })
      set((state) => ({
        terminalsById: {
          ...state.terminalsById,
          // Ответ сервера — полный снимок; прежние поля сохраняем, чтобы
          // правка не «затирала» локальные поля, которых сервер не отдаёт.
          [terminal.id]: { ...state.terminalsById[terminal.id], ...terminal },
        },
      }))
      return terminal
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
      return null
    }
  },

  applyEvent: (type, payload) => {
    // Потока вывода по шине нет (сервер его не публикует) — в сторе только
    // метаданные терминала.
    if (type === 'terminal.deleted') {
      const terminalId = eventTerminalId(payload)
      if (!terminalId) return
      set((state) => {
        const terminalsById = { ...state.terminalsById }
        delete terminalsById[terminalId]
        return {
          terminalsById,
          order: state.order.filter((id) => id !== terminalId),
        }
      })
      return
    }

    if (type === 'terminal.exited') {
      const terminalId = eventTerminalId(payload)
      if (!terminalId) return
      const patch = toTerminalPatch(payload)
      set((state) => {
        const existing = state.terminalsById[terminalId]
        if (!existing) return state
        return {
          terminalsById: {
            ...state.terminalsById,
            [terminalId]: { ...existing, ...patch, id: terminalId, status: 'exited' },
          },
        }
      })
      return
    }

    if (type === 'terminal.created' || type === 'terminal.updated') {
      // Payload события плоский и несёт только изменившиеся поля — это патч.
      // Обёртка `{ terminal }` тоже принимается (как у HTTP-ответа).
      const source = (payload['terminal'] ?? payload) as Record<string, unknown>
      const patch = toTerminalPatch(source)
      const terminalId = patch.id ?? eventTerminalId(payload)
      if (!terminalId) return
      set((state) => {
        const existing = state.terminalsById[terminalId]
        const merged: TerminalDto = existing
          ? { ...existing, ...patch, id: terminalId }
          : { ...toTerminalDto(undefined), ...patch, id: terminalId }
        const terminalsById = { ...state.terminalsById, [terminalId]: merged }
        const order = state.order.includes(terminalId)
          ? state.order
          : [terminalId, ...state.order]
        return { terminalsById, order }
      })
    }
  },

  clear: () => {
    set({ terminalsById: {}, order: [], queryIds: {}, pageMeta: {}, error: null })
  },
}))

/** Селектор: терминал по id. */
export function selectTerminal(state: TerminalsState, terminalId: string): TerminalDto | undefined {
  return state.terminalsById[terminalId]
}

/** Селектор: упорядоченный список терминалов. */
export function selectTerminalList(state: TerminalsState): TerminalDto[] {
  const result: TerminalDto[] = []
  for (const id of state.order) {
    const terminal = state.terminalsById[id]
    if (terminal) result.push(terminal)
  }
  return result
}

/** Селектор: терминалы проекта. */
export function selectProjectTerminals(
  state: TerminalsState,
  projectId: string | undefined,
): TerminalDto[] {
  return selectTerminalList(state).filter((terminal) =>
    projectId ? terminal.projectId === projectId : true,
  )
}

/**
 * Живые терминалы сессии (привязанные к ней и ещё не завершённые).
 *
 * «Живой» = статус не `exited`: завершённый терминал вкладку держит, но
 * плавающую кнопку и переход «терминал → сессия» показывать не о чем.
 */
export function selectLiveTerminalsForSession(
  state: TerminalsState,
  sessionId: string | undefined,
): TerminalDto[] {
  if (!sessionId) return []
  return selectTerminalList(state).filter(
    (terminal) => terminal.sessionId === sessionId && terminal.status !== 'exited',
  )
}

/** Селектор: первый живой терминал сессии (свежий сверху). */
export function selectLiveTerminalForSession(
  state: TerminalsState,
  sessionId: string | undefined,
): TerminalDto | undefined {
  return selectLiveTerminalsForSession(state, sessionId)[0]
}
