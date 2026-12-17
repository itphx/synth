import { create } from 'zustand'
import { synthApi, type InstructionsInfo } from '../lib/api/synthApi'

/**
 * ADR-069 §9.3: снимки проектных инструкций по сессиям для UI-индикатора.
 *
 * Два независимых среза:
 *   • `infoBySession` — **скан** каталога (`GET /context/instructions`): какие
 *     файлы вообще есть и что с ними стало. Загружается по запросу панели.
 *   • `usedBySession`/`totalBySession` — **фактически использованные** файлы из
 *     события `context.instructions_loaded` (initial/lazy): что реально попало в
 *     контекст, сколько символов и что обрезано. Это единственный честный
 *     источник для таблицы «Статистика» и баннера над композером: скан не знает,
 *     какие файлы выбрал движок.
 */

/** Файл инструкций, фактически попавший в контекст (из события шины). */
export interface UsedInstructionFile {
  /** Путь относительно workspace (`./AGENTS.md`, `../AGENTS.md`) или URL. */
  path: string
  /** Сколько символов файла попало в контекст. */
  chars: number
  /** Файл обрезан лимитом (`maxChars`/`lazyMaxChars`). */
  truncated: boolean
  /** Файл заблокирован threat-scan (ADR-036) и в контекст не попал. */
  blocked: boolean
  /** Когда файл загружен: в начале хода (`initial`) или лениво (`lazy`). */
  source: 'initial' | 'lazy'
  /** Тул, чьим результатом подгружены ленивые инструкции. */
  tool?: string
}

/** Payload события `context.instructions_loaded` (поля терпимы к форме). */
export interface InstructionsLoadedPayload {
  session_id?: string
  source?: 'initial' | 'lazy'
  agent?: string
  tool?: string
  files?: Array<{
    path?: string
    chars?: number
    truncated?: boolean
    scanned?: boolean
    blocked?: boolean
  }>
  total_chars?: number
  /** Суммарный объём до обрезки (символы). */
  total_raw_chars?: number
  /** Жёсткий лимит `totalMaxChars` сработал (обрезка по суммарному объёму). */
  total_limited?: boolean
}

export interface InstructionsStore {
  infoBySession: Record<string, InstructionsInfo | null>
  loadingBySession: Record<string, boolean>
  errorBySession: Record<string, string | null>
  /** Фактически использованные файлы по сессиям (мёрж по пути). */
  usedBySession: Record<string, UsedInstructionFile[]>
  /** Суммарный объём использованных инструкций по сессиям (символы). */
  totalBySession: Record<string, number>
  /** Сработал жёсткий лимит `totalMaxChars` (баннер над композером). */
  totalLimitedBySession: Record<string, boolean>

  load: (sessionId: string) => Promise<void>
  /** Применить событие `context.instructions_loaded` к срезу «использовано». */
  applyLoaded: (sessionId: string, payload: InstructionsLoadedPayload) => void
  clear: (sessionId: string) => void
}

/** Нормализует файл из payload: мусорные записи отбрасываются. */
function normalizeFile(
  raw: NonNullable<InstructionsLoadedPayload['files']>[number],
  source: 'initial' | 'lazy',
  tool: string | undefined,
): UsedInstructionFile | null {
  const path = typeof raw?.path === 'string' ? raw.path.trim() : ''
  if (!path) return null
  const chars = typeof raw.chars === 'number' && Number.isFinite(raw.chars) ? raw.chars : 0
  return {
    path,
    chars,
    truncated: raw.truncated === true,
    blocked: raw.blocked === true,
    source,
    ...(tool ? { tool } : {}),
  }
}

export const useInstructionsStore = create<InstructionsStore>((set) => ({
  infoBySession: {},
  loadingBySession: {},
  errorBySession: {},
  usedBySession: {},
  totalBySession: {},
  totalLimitedBySession: {},

  load: async (sessionId) => {
    if (!sessionId) return
    set((s) => ({
      loadingBySession: { ...s.loadingBySession, [sessionId]: true },
      errorBySession: { ...s.errorBySession, [sessionId]: null },
    }))
    try {
      const info = await synthApi.getSessionInstructions(sessionId)
      set((s) => ({
        infoBySession: { ...s.infoBySession, [sessionId]: info },
        loadingBySession: { ...s.loadingBySession, [sessionId]: false },
      }))
    } catch (e) {
      set((s) => ({
        loadingBySession: { ...s.loadingBySession, [sessionId]: false },
        errorBySession: {
          ...s.errorBySession,
          [sessionId]: e instanceof Error ? e.message : String(e),
        },
      }))
    }
  },

  /**
   * Мёрж по пути: последняя запись побеждает (файл мог быть загружен в начале
   * хода, а затем перезагружен лениво — актуальна последняя). `total` берётся из
   * `total_chars` события: сервер считает его по всему контексту, включая файлы,
   * которые в `files` не перечислены.
   */
  applyLoaded: (sessionId, payload) => {
    if (!sessionId) return
    const source: 'initial' | 'lazy' = payload?.source === 'lazy' ? 'lazy' : 'initial'
    const tool = typeof payload?.tool === 'string' && payload.tool ? payload.tool : undefined
    const incoming: UsedInstructionFile[] = []
    for (const raw of Array.isArray(payload?.files) ? payload.files : []) {
      const file = normalizeFile(raw, source, tool)
      if (file) incoming.push(file)
    }

    set((s) => {
      const previous = s.usedBySession[sessionId] ?? []
      const merged = [...previous]
      for (const file of incoming) {
        const index = merged.findIndex((item) => item.path === file.path)
        if (index === -1) merged.push(file)
        else merged[index] = file
      }
      const total =
        typeof payload?.total_chars === 'number' && Number.isFinite(payload.total_chars)
          ? payload.total_chars
          : merged.reduce((sum, file) => sum + file.chars, 0)
      // Баннер — только по merged-цепочке (`initial`): lazy-блок — временный
      // (один на assistant-сообщение) и не отражает объём системного промпта.
      const limited = source === 'initial' ? payload?.total_limited === true : undefined
      return {
        usedBySession: { ...s.usedBySession, [sessionId]: merged },
        totalBySession: { ...s.totalBySession, [sessionId]: total },
        ...(limited === undefined
          ? {}
          : { totalLimitedBySession: { ...s.totalLimitedBySession, [sessionId]: limited } }),
      }
    })
  },

  clear: (sessionId) =>
    set((s) => {
      const infoBySession = { ...s.infoBySession }
      const loadingBySession = { ...s.loadingBySession }
      const errorBySession = { ...s.errorBySession }
      const usedBySession = { ...s.usedBySession }
      const totalBySession = { ...s.totalBySession }
      const totalLimitedBySession = { ...s.totalLimitedBySession }
      delete infoBySession[sessionId]
      delete loadingBySession[sessionId]
      delete errorBySession[sessionId]
      delete usedBySession[sessionId]
      delete totalBySession[sessionId]
      delete totalLimitedBySession[sessionId]
      return {
        infoBySession,
        loadingBySession,
        errorBySession,
        usedBySession,
        totalBySession,
        totalLimitedBySession,
      }
    }),
}))
