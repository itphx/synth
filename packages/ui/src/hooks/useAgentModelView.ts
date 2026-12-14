/**
 * Показ модели, заданной **агентом** сессии, в композере.
 *
 * Пара `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею
 * настройки сессии, роутер и балансир. Поэтому композер показывает именно её, а
 * селектор модели отключает; причина — в подсказке.
 *
 * Хук собирает всё, что для этого нужно: поле `agent_model` из DTO сессии, имя
 * агента из реестра, запись каталога (видимое имя `displayName`) и тексты i18n.
 *
 * Каталог в композере грузится **лениво** (при первом открытии списка), а
 * дропдаун при паре агента вообще не открывается — поэтому запись пары
 * догружается точечно (`useEnsureModelsLoaded` → `GET /models?search=…`), иначе
 * подпись осталась бы техническим именем навсегда.
 *
 * Вынесено из `ModelSelector`: у файла свой потолок размера
 * (`scripts/size-budget.json`, ADR-095), а правило показа — одна забота.
 */
import { useMemo } from 'react'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useEnsureModelsLoaded } from '@/hooks/useEnsureModelsLoaded'
import { useI18n } from '@/lib/i18n'
import type { ModelInfo } from '@/lib/api/models'
import { buildAgentModelView, type AgentModelView } from '@/lib/agentModel'

/**
 * @param sessionId сессия композера (без неё пары агента нет)
 * @param agentRole эффективный агент сессии (`useComposerSelection().agentRole`)
 * @param projectId проект сессии (п.13: точечный запрос идёт с `?project_id=`)
 * @returns `null` — агент пару не задаёт (селектор работает как прежде)
 */
export function useAgentModelView(
  sessionId: string | undefined,
  agentRole: string | undefined,
  projectId?: string,
): AgentModelView | null {
  const { t } = useI18n()
  const sessionAgentModel = useSessionsStore(
    (s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.agent_model : undefined) ?? null,
  )
  const agents = useAgentsStore((s) => s.agents)
  const agentDisplayName = agents.find((a) => a.id === agentRole)?.display_name ?? null
  const catalogModels = useProvidersStore((s) => s.catalogModels)
  const pageModels = useProvidersStore((s) => s.models)

  // Точечная догрузка пары агента: полный каталог здесь не нужен (и не грузится).
  useEnsureModelsLoaded(
    [sessionAgentModel?.provider && sessionAgentModel.model
      ? `${sessionAgentModel.provider}/${sessionAgentModel.model}`
      : null],
    projectId ? { projectId } : undefined,
  )

  /**
   * Каталог + страница: точечно догруженная запись попадает в `models`, а не в
   * `catalogModels`, поэтому ищем в обоих (дедуп по `id`, мемо на массивах —
   * они меняются редко).
   */
  const lookupModels = useMemo((): ReadonlyArray<ModelInfo> => {
    if (pageModels.length === 0) return catalogModels
    if (catalogModels.length === 0) return pageModels
    const seen = new Set(catalogModels.map((m) => m.id))
    return [...catalogModels, ...pageModels.filter((m) => !seen.has(m.id))]
  }, [catalogModels, pageModels])

  return useMemo(
    () => (sessionAgentModel
      ? buildAgentModelView(sessionAgentModel, agentDisplayName, lookupModels, {
        fixed: t('chat.modelControls.agentModelFixed'),
        agent: (name) => t('chat.modelControls.agentModelAgent', { name }),
        technical: t('chat.modelControls.technicalName'),
        contextLabel: t('rightPanel.stats.contextWindow'),
        failure: (code) => t(
          code === 'agent_model_ambiguous'
            ? 'chat.modelControls.agentModelAmbiguous'
            : code === 'agent_provider_unknown'
              ? 'chat.modelControls.agentProviderUnknown'
              : 'chat.modelControls.agentModelUnknown',
        ),
      })
      : null),
    [sessionAgentModel, agentDisplayName, lookupModels, t],
  )
}
