import { create } from 'zustand'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'

interface AgentsStore {
  agents: AgentInfo[]
  activeAgentId: string | null
  defaultAgentId: string | null
  loading: boolean
  /**
   * Счётчик изменений реестра агентов (событие шины `agents.updated`).
   *
   * Растёт на каждое серверное событие — по нему перечитывают состав те
   * компоненты, у которых своего списка нет (`AgentsPanel` → `GET /agents/all`).
   * Сам стор тоже перечитывает `GET /agents` (селекты агента в чате/настройках).
   */
  revision: number
  /**
   * п.13: контекст последней загрузки реестра — сессия и проект.
   *
   * Нужен для перечитывания: событие `agents.updated` (или `project.updated`
   * по этому проекту) перезапрашивает тот же контекст, иначе список
   * вернулся бы к инстансному (без `?project_id=`) и селект агента показал бы
   * роли вне allowlist'а проекта.
   */
  lastQuery: { sessionId?: string; projectId?: string }
  /**
   * Загрузить реестр агентов (`GET /agents`). `projectId` (п.13) — проектный
   * allowlist: сервер отдаёт пересечение с `project.llm.allowedAgents`.
   */
  loadAgents: (sessionId?: string, projectId?: string) => Promise<void>
  setActiveAgentId: (id: string | null) => void
  /**
   * Реестр агентов изменился на сервере (агент создан/обновлён/удалён/
   * включён-выключен): поднять `revision` и перечитать состав.
   */
  applyEvent: () => void
  /**
   * п.13: у проекта изменился LLM-скоуп (`allowedAgents`) — если список был
   * загружен в контексте этого проекта, он устарел: перечитываем.
   * Чужой проект список не трогает.
   */
  invalidateProject: (projectId: string) => void
}

export const useAgentsStore = create<AgentsStore>((set, get) => ({
  agents: [],
  activeAgentId: null,
  defaultAgentId: null,
  loading: false,
  revision: 0,
  lastQuery: {},

  loadAgents: async (sessionId?: string, projectId?: string) => {
    set({ loading: true, lastQuery: { ...(sessionId ? { sessionId } : {}), ...(projectId ? { projectId } : {}) } })
    try {
      const { agents, default_agent } = await synthApi.getAgents(
        sessionId,
        projectId ? { projectId } : undefined,
      )
      // Не затираем уже выбранного агента: при перезагрузке списка (в т.ч. при
      // перемонтировании ChatInput) сохраняем выбор; ChatTab выставляет агента
      // из session.settings.agentRole при переключении сессии.
      set((s) => ({ agents, loading: false, defaultAgentId: default_agent, activeAgentId: s.activeAgentId ?? default_agent }))
    } catch {
      set({ loading: false })
    }
  },

  setActiveAgentId: (id) => set({ activeAgentId: id }),

  applyEvent: () => {
    set((s) => ({ revision: s.revision + 1 }))
    const { sessionId, projectId } = get().lastQuery
    void get()
      .loadAgents(sessionId, projectId)
      .then(() => {
        // Выбранный агент мог исчезнуть из нового списка (удалён/выключен):
        // оставлять его активным нельзя — селект показывал бы несуществующую
        // роль. Откат — на дефолтного агента. Пустой список (ошибка загрузки
        // или реестр без агентов) выбор не трогает.
        const s = get()
        if (s.agents.length === 0) return
        if (s.activeAgentId && s.agents.every((a) => a.id !== s.activeAgentId)) {
          set({ activeAgentId: s.defaultAgentId })
        }
      })
  },

  invalidateProject: (projectId) => {
    if (!projectId) return
    const { projectId: current } = get().lastQuery
    // Список загружен в контексте другого проекта (или без проекта) — его
    // allowlist к этому изменению отношения не имеет.
    if (current !== projectId) return
    set((s) => ({ revision: s.revision + 1 }))
    const { sessionId } = get().lastQuery
    void get().loadAgents(sessionId, projectId)
  },
}))
