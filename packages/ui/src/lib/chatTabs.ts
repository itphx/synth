/**
 * chatTabs: единая точка сборки вкладки чата (`CenterTab` типа `chat`).
 *
 * Id вкладки — `chat-<sessionId>`: на него завязаны дерево сессий, поиск,
 * под-агенты, транспорт и уведомления. Литерал в разных местах разошёлся бы,
 * и повторное открытие не находило бы уже открытую вкладку (она бы дублировалась),
 * поэтому «Открыть в соседней колонке» из дерева собирает тот же таб, что и клик.
 */
import { useUIStore, type CenterTab } from '@/stores/useUIStore'

/** Минимум полей сессии, нужный для сборки вкладки чата. */
export interface ChatTabSession {
  id: string
  name?: string | null
  project_id?: string | null
}

/** Id вкладки чата сессии. */
export function chatTabId(sessionId: string): string {
  return `chat-${sessionId}`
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

/**
 * Сделать вкладку сессии постоянной, если она открыта временной (preview).
 *
 * Страж перед вызовом экшена: без него `makeTabPermanent` вызывал бы `set`
 * стора (и запись в persist) на каждый ввод даже когда вкладка уже постоянная.
 */
export function makeChatTabPermanent(sessionId: string): void {
  const state = useUIStore.getState()
  const id = chatTabId(sessionId)
  if (state.centerTabs.some((tab) => tab.id === id && tab.preview === true)) {
    state.makeTabPermanent(id)
  }
}
