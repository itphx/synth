/**
 * Session-scoped файловые операции (`session_id` в API и `file-s:<id>/…`
 * вкладки) — **только для сессии с привязанным worktree** (ADR-114).
 *
 * У обычной сессии рабочий каталог — `project.workspace`: session-scoped
 * вкладка дала бы дубль проектной (скрытый diff, отдельные черновики, чужой
 * ремап путей). Поэтому эффективный sessionId — `session_id` лишь при
 * непустой привязке `session.worktree`, иначе `undefined` (проектный режим).
 */
import type { SessionData } from '@/lib/api/sessions'
import { useSessionsStore } from '@/stores/sessionsStore'

/** Сессия привязана к worktree (её рабочий каталог — каталог worktree). */
export function isWorktreeBound(
  session: Pick<SessionData, 'worktree'> | null | undefined,
): boolean {
  return Boolean(session?.worktree)
}

/**
 * Эффективный session-scoped id для файловых API и вкладок: `session.id` у
 * worktree-сессии, иначе `undefined` (проектные вкладки/пути).
 */
export function scopeSessionId(
  session: Pick<SessionData, 'id' | 'worktree'> | null | undefined,
): string | undefined {
  return session && isWorktreeBound(session) ? session.id : undefined
}

/**
 * Реактивный селектор эффективного sessionId по id сессии из стора:
 * `session.id` при привязанном worktree, иначе `undefined`.
 */
export function useScopeSessionId(sessionId: string | null | undefined): string | undefined {
  return useSessionsStore((s) =>
    sessionId ? scopeSessionId(s.sessions.find((item) => item.id === sessionId)) : undefined,
  )
}
