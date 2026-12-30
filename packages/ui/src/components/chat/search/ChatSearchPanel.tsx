// Плавающая панель полнотекстового поиска (серверный, глобальный).
//
// Три области: «Сессия» (по истории активного чата), «Проект» и «Везде»
// (глобальный поиск по проектам/сессиям/сообщениям). В области «Сессия»
// результаты — вхождения в ленте (подсветка + переход), в «Проект»/«Везде» —
// выпадающий список под панелью.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '@/components/icon/Icon'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { synthApi } from '@/lib/api/synthApi'
import type {
  GlobalSearchMessageHit,
  GlobalSearchProjectHit,
  GlobalSearchResponse,
  GlobalSearchSessionHit,
  SessionSearchHit,
} from '@/lib/api/search'
import { useUIStore, type ChatSearchScope } from '@/stores/useUIStore'
import { getChatSearchBridge } from './chatSearchBridge'
import {
  clearSearchHighlights,
  findTermRanges,
  paintSearchHighlights,
  toHighlightTerms,
} from './chatSearchHighlight'
import { scrollToMessageWithLoad } from './chatSearchNavigate'

/** Задержка перед запросом (мс). */
const DEBOUNCE_MS = 200
/** Размер страницы поиска по истории сессии. */
const SESSION_LIMIT = 50
/** Размер страницы глобального поиска. */
const GLOBAL_LIMIT = 20

const SCOPES: ReadonlyArray<ChatSearchScope> = ['session', 'project', 'all']

type SearchStatus = 'idle' | 'too-short' | 'loading' | 'ready' | 'error'

type GlobalRow =
  | { kind: 'project'; key: string; project: GlobalSearchProjectHit }
  | { kind: 'session'; key: string; session: GlobalSearchSessionHit }
  | { kind: 'message'; key: string; message: GlobalSearchMessageHit }

export interface ChatSearchPanelProps {
  /** Сессия активной вкладки чата (`null` — вкладка не чат). */
  sessionId: string | null
  /** Проект активного контекста (`null` — проекта нет). */
  projectId: string | null
  onClose?: () => void
  /** Контейнер прокрутки ленты (для подсветки); по умолчанию — `.chat-scroll-container`. */
  getContainer?: () => HTMLElement | null
}

function defaultGetContainer(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLElement>('.chat-scroll-container')
}

/** Экранирование значения в селекторе атрибута (`[data-message-id="..."]`). */
function attrValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&')
}

const ICON_BUTTON_CLASS =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground'

export function ChatSearchPanel({
  sessionId,
  projectId,
  onClose,
  getContainer = defaultGetContainer,
}: ChatSearchPanelProps) {
  const { t } = useI18n()
  // Телефон: панель узкая — поле ввода выносится на отдельную строку над
  // кнопками (в одну строку оно сжималось до нуля и его не было видно).
  const { deviceType } = useDevice()
  const isPhone = deviceType === 'phone'
  const scope = useUIStore((s) => s.chatSearchScope)
  const setScope = useUIStore((s) => s.setChatSearchScope)
  const focusRequest = useUIStore((s) => s.chatSearchFocusRequest)

  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<SearchStatus>('idle')
  const [hits, setHits] = useState<SessionSearchHit[]>([])
  const [sessionHasMore, setSessionHasMore] = useState(false)
  const [occurrenceIndex, setOccurrenceIndex] = useState(0)
  const [globalResult, setGlobalResult] = useState<GlobalSearchResponse | null>(null)
  const [activeRow, setActiveRow] = useState(0)

  const inputRef = useRef<HTMLInputElement>(null)

  const close = useCallback(() => {
    if (onClose) onClose()
    else useUIStore.getState().closeChatSearch()
  }, [onClose])

  // Область: недоступная (нет сессии/проекта) откатывается к ближайшей доступной.
  const effectiveScope: ChatSearchScope = useMemo(() => {
    if (scope === 'session' && !sessionId) return projectId ? 'project' : 'all'
    if (scope === 'project' && !projectId) return 'all'
    return scope
  }, [scope, sessionId, projectId])

  const isScopeAvailable = useCallback(
    (candidate: ChatSearchScope): boolean => {
      if (candidate === 'session') return !!sessionId
      if (candidate === 'project') return !!projectId
      return true
    },
    [sessionId, projectId],
  )

  // Автофокус при каждом открытии панели (nonce растёт в `openChatSearch`).
  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [focusRequest])

  // Запрос: debounce 200 мс, отмена предыдущего через AbortController.
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setStatus('idle')
      setHits([])
      setGlobalResult(null)
      setSessionHasMore(false)
      clearSearchHighlights()
      return
    }
    if (toHighlightTerms(query).length === 0) {
      setStatus('too-short')
      setHits([])
      setGlobalResult(null)
      setSessionHasMore(false)
      clearSearchHighlights()
      return
    }
    setStatus('loading')
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      const run = async () => {
        try {
          if (effectiveScope === 'session' && sessionId) {
            const res = await synthApi.searchSessionMessages(sessionId, {
              q: query,
              limit: SESSION_LIMIT,
              signal: controller.signal,
            })
            if (controller.signal.aborted) return
            setHits(res.hits ?? [])
            setSessionHasMore(res.has_more === true)
            setOccurrenceIndex(0)
            setStatus('ready')
            return
          }
          const res = await synthApi.searchGlobal({
            q: query,
            scope: effectiveScope === 'project' ? 'project' : 'all',
            ...(effectiveScope === 'project' && projectId ? { projectId } : {}),
            limit: GLOBAL_LIMIT,
            signal: controller.signal,
          })
          if (controller.signal.aborted) return
          setGlobalResult(res)
          setActiveRow(0)
          setStatus('ready')
        } catch (error) {
          if (controller.signal.aborted) return
          if ((error as { name?: string } | null)?.name === 'AbortError') return
          setStatus('error')
        }
      }
      void run()
    }, DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [query, effectiveScope, sessionId, projectId])

  // Вхождения области «Сессия»: хит × `match_count`.
  const occurrences = useMemo(() => {
    const out: Array<{ hit: SessionSearchHit; index: number }> = []
    for (const hit of hits) {
      const count = Math.max(1, hit.match_count || 1)
      for (let i = 0; i < count; i += 1) out.push({ hit, index: i })
    }
    return out
  }, [hits])

  useEffect(() => {
    setOccurrenceIndex((i) => (occurrences.length === 0 ? 0 : Math.min(i, occurrences.length - 1)))
  }, [occurrences.length])

  // Строки выпадающего списка глобального поиска (проекты → сессии → сообщения).
  const rows = useMemo<GlobalRow[]>(() => {
    if (!globalResult) return []
    return [
      ...globalResult.projects.map((project) => ({
        kind: 'project' as const,
        key: `p:${project.id}`,
        project,
      })),
      ...globalResult.sessions.map((session) => ({
        kind: 'session' as const,
        key: `s:${session.id}`,
        session,
      })),
      ...globalResult.messages.map((message) => ({
        kind: 'message' as const,
        key: `m:${message.session_id}:${message.message_id}`,
        message,
      })),
    ]
  }, [globalResult])

  useEffect(() => {
    setActiveRow((i) => (rows.length === 0 ? 0 : Math.min(i, rows.length - 1)))
  }, [rows.length])

  // Подсветка: все вхождения в сообщениях-хитах, текущее — вхождение текущего хита.
  const paint = useCallback(() => {
    const container = getContainer()
    const terms = toHighlightTerms(query)
    if (!container || terms.length === 0 || hits.length === 0) {
      clearSearchHighlights()
      return
    }
    const all: Range[] = []
    const perHit = new Map<string, Range[]>()
    for (const hit of hits) {
      const el = container.querySelector(`[data-message-id="${attrValue(hit.message_id)}"]`)
      if (!el) continue
      const ranges = findTermRanges(el, terms)
      perHit.set(hit.message_id, ranges)
      all.push(...ranges)
    }
    const occ = occurrences[occurrenceIndex]
    let current: Range[] = []
    if (occ) {
      const ranges = perHit.get(occ.hit.message_id) ?? []
      if (ranges.length > 0) {
        const pick = ranges[Math.min(occ.index, ranges.length - 1)]
        if (pick) current = [pick]
      }
    }
    paintSearchHighlights(all, current)
  }, [getContainer, query, hits, occurrences, occurrenceIndex])

  // Переход к текущему вхождению: прокрутка (с догрузкой старых страниц) + подсветка.
  useEffect(() => {
    if (effectiveScope !== 'session' || status !== 'ready') return
    const occ = occurrences[occurrenceIndex]
    if (!occ) {
      clearSearchHighlights()
      return
    }
    let cancelled = false
    const run = async () => {
      const bridge = getChatSearchBridge()
      if (bridge && bridge.sessionId === sessionId) {
        await scrollToMessageWithLoad(bridge, occ.hit.message_id, {
          isCancelled: () => cancelled,
        })
      }
      if (cancelled) return
      paint()
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [effectiveScope, status, occurrences, occurrenceIndex, sessionId, paint])

  // Виртуализация меняет DOM — перерисовываем подсветку на мутациях ленты.
  useEffect(() => {
    if (effectiveScope !== 'session' || status !== 'ready' || hits.length === 0) return
    const container = getContainer()
    if (!container || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      paint()
    })
    observer.observe(container, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [effectiveScope, status, hits, getContainer, paint])

  // Снятие подсветки при уходе из области «Сессия» и при размонтировании.
  useEffect(() => {
    if (effectiveScope !== 'session') clearSearchHighlights()
  }, [effectiveScope])
  useEffect(() => () => clearSearchHighlights(), [])

  const activateRow = useCallback(
    (row: GlobalRow) => {
      const ui = useUIStore.getState()
      if (row.kind === 'project') {
        ui.selectProject(row.project.id)
      } else if (row.kind === 'session') {
        ui.openTab({
          id: `chat-${row.session.id}`,
          type: 'chat',
          title: row.session.title || row.session.id,
          data: {
            sessionId: row.session.id,
            ...(row.session.project_id ? { projectId: row.session.project_id } : {}),
          },
          preview: true,
        })
      } else {
        const sid = row.message.session_id
        ui.setPendingMessageFocus({ sessionId: sid, messageId: row.message.message_id })
        ui.openTab({
          id: `chat-${sid}`,
          type: 'chat',
          title: row.message.session_title || sid,
          data: {
            sessionId: sid,
            ...(row.message.project_id ? { projectId: row.message.project_id } : {}),
          },
          preview: true,
        })
      }
      close()
    },
    [close],
  )

  const goNext = useCallback(() => {
    if (effectiveScope === 'session') {
      if (occurrences.length === 0) return
      setOccurrenceIndex((i) => (i + 1) % occurrences.length)
      return
    }
    if (rows.length === 0) return
    setActiveRow((i) => Math.min(rows.length - 1, i + 1))
  }, [effectiveScope, occurrences.length, rows.length])

  const goPrev = useCallback(() => {
    if (effectiveScope === 'session') {
      if (occurrences.length === 0) return
      setOccurrenceIndex((i) => (i - 1 + occurrences.length) % occurrences.length)
      return
    }
    if (rows.length === 0) return
    setActiveRow((i) => Math.max(0, i - 1))
  }, [effectiveScope, occurrences.length, rows.length])

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (effectiveScope === 'session') {
        if (event.shiftKey) goPrev()
        else goNext()
        return
      }
      const row = rows[activeRow]
      if (row) activateRow(row)
      return
    }
    if (effectiveScope !== 'session') {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        goNext()
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        goPrev()
      }
    }
  }

  const statusText = useMemo(() => {
    if (status === 'loading') return t('chat.search.searching')
    if (status === 'too-short') return t('chat.search.tooShort')
    if (status === 'error') return t('chat.search.error')
    if (status === 'idle') return ''
    if (effectiveScope === 'session') {
      if (occurrences.length === 0) return t('chat.search.empty')
      return t('chat.search.counter', {
        current: occurrenceIndex + 1,
        total: occurrences.length,
      })
    }
    if (rows.length === 0) return t('chat.search.empty')
    return t('chat.search.counter', { current: activeRow + 1, total: rows.length })
  }, [status, effectiveScope, occurrences.length, occurrenceIndex, rows.length, activeRow, t])

  const canNavigate =
    effectiveScope === 'session' ? occurrences.length > 0 : rows.length > 0
  const showDropdown = effectiveScope !== 'session' && status === 'ready' && rows.length > 0
  const truncated = effectiveScope === 'session' ? sessionHasMore : globalResult?.has_more === true

  const closeButton = (
    <button
      type="button"
      aria-label={t('chat.search.close')}
      title={t('chat.search.close')}
      data-testid="chat-search-close"
      onClick={close}
      className={ICON_BUTTON_CLASS}
    >
      <Icon name="close" className="h-4 w-4" />
    </button>
  )

  return (
    <div
      role="search"
      data-testid="chat-search-panel"
      onKeyDown={handleKeyDown}
      className="pointer-events-auto w-[min(44rem,calc(100vw-2rem))] rounded-lg border border-border bg-popover text-popover-foreground shadow-lg"
    >
      <div className={cn('flex gap-1.5 px-2 py-1.5', isPhone ? 'flex-col' : 'items-center')}>
        {/* Строка ввода: на телефоне — своя строка во всю ширину (в одну строку
            с кнопками поле сжималось до нуля и его не было видно). */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Icon name="search" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('chat.search.placeholder')}
            aria-label={t('chat.search.aria')}
            data-testid="chat-search-input"
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
          {isPhone && closeButton}
        </div>

        <div className={cn('flex items-center gap-1.5', isPhone ? 'flex-wrap' : 'shrink-0')}>
          <div
            role="group"
            aria-label={t('chat.search.scope.aria')}
            className="flex shrink-0 items-center rounded-md border border-border/60 p-0.5"
          >
            {SCOPES.map((candidate) => {
              const available = isScopeAvailable(candidate)
              const active = effectiveScope === candidate
              return (
                <button
                  key={candidate}
                  type="button"
                  data-testid={`chat-search-scope-${candidate}`}
                  aria-pressed={active}
                  disabled={!available}
                  onClick={() => setScope(candidate)}
                  className={cn(
                    'rounded px-1.5 py-0.5 text-[11px] transition-colors',
                    active
                      ? 'bg-interactive-hover text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                    !available && 'cursor-default opacity-40 hover:text-muted-foreground',
                  )}
                >
                  {t(`chat.search.scope.${candidate}`)}
                </button>
              )
            })}
          </div>

          <span
            role="status"
            aria-live="polite"
            data-testid="chat-search-status"
            className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground"
          >
            {statusText}
          </span>

          {truncated && status === 'ready' && (
            <span
              data-testid="chat-search-truncated"
              className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground/70"
            >
              {t('chat.search.truncated', {
                count: effectiveScope === 'session' ? occurrences.length : rows.length,
              })}
            </span>
          )}

          <div className={cn('flex shrink-0 items-center gap-1.5', isPhone && 'ml-auto')}>
            <button
              type="button"
              aria-label={t('chat.search.prev')}
              title={t('chat.search.prev')}
              data-testid="chat-search-prev"
              onClick={goPrev}
              disabled={!canNavigate}
              className={ICON_BUTTON_CLASS}
            >
              <Icon name="arrow-up-s" className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label={t('chat.search.next')}
              title={t('chat.search.next')}
              data-testid="chat-search-next"
              onClick={goNext}
              disabled={!canNavigate}
              className={ICON_BUTTON_CLASS}
            >
              <Icon name="arrow-down-s" className="h-4 w-4" />
            </button>
            {!isPhone && closeButton}
          </div>
        </div>
      </div>

      {showDropdown && (
        <div
          role="listbox"
          aria-label={t('chat.search.aria')}
          data-testid="chat-search-results"
          className="max-h-[min(60vh,24rem)] overflow-y-auto border-t border-border/50 py-1"
        >
          {globalResult && globalResult.projects.length > 0 && (
            <div>
              <div className="px-3 py-1 text-[11px] font-medium text-muted-foreground">
                {t('chat.search.projects')}
              </div>
              {globalResult.projects.map((project) => {
                const index = rows.findIndex((row) => row.key === `p:${project.id}`)
                return (
                  <div
                    key={`p:${project.id}`}
                    role="option"
                    aria-selected={index === activeRow}
                    data-testid="chat-search-result-project"
                    data-row-index={index}
                    onMouseEnter={() => setActiveRow(index)}
                    onClick={() => activateRow({ kind: 'project', key: `p:${project.id}`, project })}
                    className={cn(
                      'cursor-pointer px-3 py-1.5 text-xs',
                      index === activeRow && 'bg-accent',
                    )}
                  >
                    <div className="truncate font-medium">{project.name}</div>
                    {project.description && (
                      <div className="truncate text-[11px] text-muted-foreground">
                        {project.description}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {globalResult && globalResult.sessions.length > 0 && (
            <div>
              <div className="px-3 py-1 text-[11px] font-medium text-muted-foreground">
                {t('chat.search.sessions')}
              </div>
              {globalResult.sessions.map((session) => {
                const index = rows.findIndex((row) => row.key === `s:${session.id}`)
                return (
                  <div
                    key={`s:${session.id}`}
                    role="option"
                    aria-selected={index === activeRow}
                    data-testid="chat-search-result-session"
                    data-row-index={index}
                    onMouseEnter={() => setActiveRow(index)}
                    onClick={() => activateRow({ kind: 'session', key: `s:${session.id}`, session })}
                    className={cn(
                      'cursor-pointer px-3 py-1.5 text-xs',
                      index === activeRow && 'bg-accent',
                    )}
                  >
                    <div className="truncate font-medium">{session.title || session.id}</div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {t('chat.search.matchCount', { count: session.match_count })}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {globalResult && globalResult.messages.length > 0 && (
            <div>
              <div className="px-3 py-1 text-[11px] font-medium text-muted-foreground">
                {t('chat.search.messages')}
              </div>
              {globalResult.messages.map((message) => {
                const key = `m:${message.session_id}:${message.message_id}`
                const index = rows.findIndex((row) => row.key === key)
                return (
                  <div
                    key={key}
                    role="option"
                    aria-selected={index === activeRow}
                    data-testid="chat-search-result-message"
                    data-row-index={index}
                    onMouseEnter={() => setActiveRow(index)}
                    onClick={() => activateRow({ kind: 'message', key, message })}
                    className={cn(
                      'cursor-pointer px-3 py-1.5 text-xs',
                      index === activeRow && 'bg-accent',
                    )}
                  >
                    <div className="truncate">{message.snippet}</div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {message.session_title || message.session_id}
                      {message.author ? ` · ${message.author}` : ''}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
