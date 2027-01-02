// `@`-пикер композера: участники сессии (`@user`) и поиск файлов workspace
// (`@file`) — ADR-126 §2.
//
// Почему поиск серверный, а не застывший листинг: листинг глубины 2 давал
// «странный ограниченный список, который не меняется» (кэш на всё время
// компонента, без подписок). Здесь файлы ищет сервер (`GET /api/v2/fs/search`):
// поиск по всему workspace с ранжированием, запрос — при каждом открытии
// пикера (сразу) и при изменении текста после `@` (короткий debounce), кэша
// между открытиями нет — список всегда актуален.
//
// Устойчивость: во время запроса держим предыдущие результаты (нет мигания),
// последний запрос выигрывает (ответы обгоняющих запросов отбрасываются),
// ошибка поиска не ломает пикер (файлов просто нет, `@agent`/`@user` работают).

import { useCallback, useEffect, useRef, useState } from 'react'

import { synthApi } from '@/lib/api/synthApi'
import { useScopeSessionId } from '@/lib/sessionWorktree'
import type { MentionFileEntry, MentionUserEntry } from '@/components/chat/MentionPopup'
import { useFilesStore } from '@/stores/filesStore'

/** Лимит выдачи поиска файлов `@`-пикера (сервер клэмпит в 1..200). */
export const MENTION_FILES_LIMIT = 50

/** Задержка поиска при вводе после `@`: запрос не на каждый символ (мс). */
export const MENTION_SEARCH_DEBOUNCE_MS = 150

/** Состояние данных `@`-пикера. */
export interface ChatMentionSearch {
  /** Участники сессии (`participants` снимка сессии) — секция «Пользователи». */
  users: MentionUserEntry[]
  /** Файлы workspace по текущему запросу — секция «Файлы». */
  files: MentionFileEntry[]
  /** Проект сессии: workspace для поиска файлов и project-сниппетов композера. */
  projectId: string | null
  /** Идёт ли поиск файлов. */
  loading: boolean
}

/** Снимок сессии для `@`-пикера: чей он — сессия, проект и участники. */
interface MentionSnapshot {
  sessionId: string
  projectId: string | null
  users: MentionUserEntry[]
}

/**
 * Вызов API без права на синхронный бросок: необъявленный метод клиента
 * (урезанные моки, старый клиент) становится отказом промиса, а не падением эффекта.
 */
function callSafe<T>(call: () => Promise<T>): Promise<T> {
  try {
    return call()
  } catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Загрузка данных `@`-пикера.
 *
 * `sessionId` — сессия композера (её снимок несёт `participants` и `project_id`);
 * `query` — текст после `@` либо `null`, когда пикер закрыт. Смена сессии/проекта
 * сбрасывает состояние целиком (включая ответы летящих запросов).
 */
export function useChatMentionSearch(sessionId: string, query: string | null): ChatMentionSearch {
  const [snapshot, setSnapshot] = useState<MentionSnapshot | null>(null)
  const [files, setFiles] = useState<MentionFileEntry[]>([])
  const [loading, setLoading] = useState(false)
  /** Номер последнего запроса: ответ обгоняющего запроса не применяется. */
  const seqRef = useRef(0)
  /** Пикер уже открыт — первый запрос эпизода уходит сразу, дальше с debounce. */
  const openRef = useRef(false)
  /**
   * Снимок: для какой сессии он запрошен и чем закончился.
   * `loaded` — успешный снимок (повторно не запрашиваем), `pending` — запрос в
   * полёте (второй не нужен), `failed` — ошибка: повтор только при следующем
   * открытии пикера (`query !== null`).
   */
  const snapshotRef = useRef<{
    sessionId: string
    status: 'pending' | 'loaded' | 'failed'
  } | null>(null)
  /** Номер последнего запроса снимка: ответ устаревшего не применяется. */
  const snapshotSeqRef = useRef(0)

  // Смена сессии обесценивает прежние данные и летящие ответы (снимок и поиск).
  useEffect(() => {
    seqRef.current += 1
    snapshotSeqRef.current += 1
    openRef.current = false
    snapshotRef.current = null
    if (!sessionId) return
    setSnapshot(null)
    setFiles([])
    setLoading(false)
  }, [sessionId])

  // Снимок сессии: участники (`@user`) и проект (workspace для файлов).
  // Успешный снимок грузится один раз на `sessionId`; ошибка признак «загружено»
  // не ставит — следующее открытие пикера (`query !== null`) повторит запрос.
  const pickerOpen = query !== null
  useEffect(() => {
    if (!sessionId) return
    const previous = snapshotRef.current
    // Снимок уже в полёте или получен — второй запрос не нужен; после ошибки
    // повторяем только при открытии пикера.
    if (previous?.sessionId === sessionId && (previous.status !== 'failed' || !pickerOpen)) return
    const seq = ++snapshotSeqRef.current
    snapshotRef.current = { sessionId, status: 'pending' }
    callSafe(() => synthApi.getSession(sessionId)).then(
      (session) => {
        if (seq !== snapshotSeqRef.current) return
        snapshotRef.current = { sessionId, status: 'loaded' }
        setSnapshot({
          sessionId,
          projectId: session.project_id ?? null,
          users: (session.participants ?? [])
            .map((participant) => ({ id: participant.user_id, label: participant.user_id }))
            .filter((user) => user.id.length > 0),
        })
      },
      () => {
        if (seq !== snapshotSeqRef.current) return
        // Снимок недоступен — пользователей и файлов нет; `@agent` работает.
        // Признак «загружено» не ставим: следующее открытие пикера повторит запрос.
        snapshotRef.current = { sessionId, status: 'failed' }
        setSnapshot(null)
      },
    )
  }, [sessionId, pickerOpen])

  const current = snapshot && snapshot.sessionId === sessionId ? snapshot : null
  const projectId = current?.projectId ?? null
  const users = current?.users ?? []
  // `session_id` — поиск по рабочему каталогу сессии, но только если сессия
  // привязана к worktree; у обычной сессии каталог = `project.workspace`.
  const scopedSessionId = useScopeSessionId(sessionId)

  const search = useCallback((pid: string, sid: string | undefined, text: string): void => {
    const seq = ++seqRef.current
    setLoading(true)
    callSafe(() =>
      sid
        ? synthApi.searchFiles(pid, text, MENTION_FILES_LIMIT, sid)
        : synthApi.searchFiles(pid, text, MENTION_FILES_LIMIT),
    ).then(
      (result) => {
        if (seq !== seqRef.current) return
        setFiles((result.entries ?? []).map((entry) => ({ path: entry.path, label: entry.path })))
        setLoading(false)
      },
      () => {
        if (seq !== seqRef.current) return
        // Ошибка поиска не ломает пикер: файлов нет, остальные секции на месте.
        setFiles([])
        setLoading(false)
      },
    )
  }, [])

  // Поиск по открытию пикера (сразу) и по вводу после `@` (debounce).
  useEffect(() => {
    if (!sessionId || query === null || !projectId) {
      openRef.current = false
      // Закрытие пикера обесценивает летящие запросы: их ответы уже не актуальны
      // и не должны перетирать состояние (ответ, пришедший после закрытия, отброшен).
      if (query === null) {
        seqRef.current += 1
        setLoading(false)
      }
      return
    }
    if (!openRef.current) {
      openRef.current = true
      search(projectId, scopedSessionId, query)
      return
    }
    const timer = setTimeout(
      () => search(projectId, scopedSessionId, query),
      MENTION_SEARCH_DEBOUNCE_MS,
    )
    return () => clearTimeout(timer)
  }, [sessionId, scopedSessionId, query, projectId, search])

  // `fs.changed`: ревизия дерева проекта обновлена — при открытом пикере
  // перезапрашиваем файлы, чтобы список не устарел, пока человек выбирает.
  const revision = useFilesStore((state) =>
    projectId ? (state.revisionByProject[projectId] ?? 0) : 0,
  )
  const revisionRef = useRef<{ pid: string | null; rev: number } | null>(null)
  useEffect(() => {
    const prev = revisionRef.current
    revisionRef.current = { pid: projectId, rev: revision }
    if (!projectId || query === null) return
    // Тот же проект и новая ревизия дерева (`fs.changed`) — перезапрашиваем файлы.
    // Смена проекта уже сама вызывает поиск (открытие пикера/смена `projectId`).
    if (prev && prev.pid === projectId && prev.rev !== revision) {
      search(projectId, scopedSessionId, query)
    }
  }, [projectId, sessionId, scopedSessionId, revision, query, search])

  return { users, files, projectId, loading }
}
