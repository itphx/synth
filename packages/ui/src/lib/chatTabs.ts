/**
 * chatTabs: единая точка сборки вкладки чата (`CenterTab` типа `chat`).
 *
 * Id вкладки — `chat-<sessionId>`: на него завязаны дерево сессий, поиск,
 * под-агенты, транспорт и уведомления. Литерал в разных местах разошёлся бы,
 * и повторное открытие не находило бы уже открытую вкладку (она бы дублировалась),
 * поэтому «Открыть в соседней колонке» из дерева собирает тот же таб, что и клик.
 */
import type { CenterTab } from '@/stores/useUIStore'

/** Минимум полей сессии, нужный для сборки вкладки чата. */
export interface ChatTabSession {
  id: string
  name?: string | null
  project_id?: string | null
}

/** Вкладка чата сессии (`id: chat-<sessionId>`). */
export function sessionChatTab(session: ChatTabSession): CenterTab {
  return {
    id: `chat-${session.id}`,
    type: 'chat',
    title: session.name || session.id,
    data: {
      sessionId: session.id,
      projectId: session.project_id || undefined,
    },
  }
}
