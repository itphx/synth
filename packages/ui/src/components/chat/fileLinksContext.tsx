/**
 * Контекст кликабельных путей к файлам в чате.
 *
 * Провайдер живёт в `MessageList` и оборачивает и `ChatMessage` (markdown-
 * ответы/реплики), и `ToolCallPart` (результаты файловых тулов). Значение —
 * проект сессии и открытие файла: клик открывает **preview-вкладку**
 * (`file-viewer`, `preview: true`) сразу справа от активной вкладки
 * (`openFilePreviewTab` → `insertAfterActive`).
 *
 * Без проекта (сессия без проекта/неизвестна) контекст неактивен (`null`) —
 * ссылки не создаются, прежнее поведение сохраняется.
 */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react'
import { openFilePreviewTab, type OpenTab } from '@/lib/fileTabs'
import { useScopeSessionId } from '@/lib/sessionWorktree'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUIStore } from '@/stores/useUIStore'

export interface ChatFileLinks {
  projectId: string
  /** Эффективная сессия: только при привязанном worktree (иначе путь проектный). */
  sessionId?: string
  /** Открыть путь в preview-вкладке справа от активной. */
  openPath: (path: string) => void
}

const ChatFileLinksContext = createContext<ChatFileLinks | null>(null)

/** Адаптер `openTab` из стора к `OpenTab` (`useUIStore.getState()` — вне рендера). */
const openCenterTab: OpenTab = (tab, options) => {
  useUIStore.getState().openTab(tab, options)
}

interface ChatFileLinksProviderProps {
  sessionId?: string
  /** Проект сессии у вызывающего (если не передан — ищется в `useSessionsStore`). */
  projectId?: string
  children: ReactNode
}

export function ChatFileLinksProvider({
  sessionId,
  projectId,
  children,
}: ChatFileLinksProviderProps) {
  const storedProjectId = useSessionsStore((s) =>
    sessionId ? (s.sessions.find((item) => item.id === sessionId)?.project_id ?? null) : null,
  )
  // Session-scoped только при привязанном worktree: обычная сессия открывает
  // проектные вкладки (без дубля и скрытого diff).
  const effectiveSessionId = useScopeSessionId(sessionId)
  const resolvedProjectId = projectId ?? storedProjectId ?? null
  const openPath = useCallback(
    (path: string) => {
      if (!resolvedProjectId || !path) return
      openFilePreviewTab(openCenterTab, {
        projectId: resolvedProjectId,
        filePath: path,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      })
    },
    [resolvedProjectId, effectiveSessionId],
  )
  const value = useMemo<ChatFileLinks | null>(
    () =>
      resolvedProjectId
        ? {
            projectId: resolvedProjectId,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            openPath,
          }
        : null,
    [resolvedProjectId, effectiveSessionId, openPath],
  )
  return <ChatFileLinksContext.Provider value={value}>{children}</ChatFileLinksContext.Provider>
}

/** Значение контекста кликабельных путей (`null` — не в провайдере/без проекта). */
export function useChatFileLinks(): ChatFileLinks | null {
  return useContext(ChatFileLinksContext)
}
