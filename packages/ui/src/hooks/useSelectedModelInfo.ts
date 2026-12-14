/**
 * Запись каталога для выбранной пары `provider`/`model` и её видимое имя.
 *
 * Каталог в композере грузится **лениво** (при первом открытии списка), поэтому
 * подпись не должна зависеть от него: точечная догрузка выбранной пары
 * (`useEnsureModelsLoaded` → `GET /models?search=…`) кладёт запись в `models`,
 * и подпись становится видимой сразу, без полного каталога.
 *
 * Вынесено из `ModelSelector`: у файла свой потолок размера
 * (`scripts/size-budget.json`, ADR-095).
 */
import { useMemo } from 'react'
import { useProvidersStore } from '@/stores/providersStore'
import { useEnsureModelsLoaded } from '@/hooks/useEnsureModelsLoaded'
import { modelVisibleName } from '@/lib/modelLabel'
import type { ModelInfo } from '@/lib/api/models'

export interface SelectedModelInfo {
  /** Запись каталога (окно контекста, `displayName`); нет — `null`. */
  info: ModelInfo | null
  /** Подпись для человека: `displayName`, иначе техническое имя. */
  label: string
}

/**
 * @param provider провайдер выбранной пары (пусто — пара не выбрана)
 * @param model модель выбранной пары
 * @param projectId проект сессии (п.13: точечный запрос идёт с `?project_id=`)
 * @param extraRefs дополнительные ссылки для догрузки (например, пара агента)
 */
export function useSelectedModelInfo(
  provider: string | undefined,
  model: string | undefined,
  projectId?: string,
  extraRefs: Array<string | null | undefined> = [],
): SelectedModelInfo {
  const catalogModels = useProvidersStore((s) => s.catalogModels)
  const pageModels = useProvidersStore((s) => s.models)
  useEnsureModelsLoaded(
    [provider && model ? `${provider}/${model}` : null, ...extraRefs],
    projectId ? { projectId } : undefined,
  )
  const info = useMemo(() => {
    if (!model) return null
    const match = (m: ModelInfo) => m.name === model && (!provider || m.provider === provider)
    return catalogModels.find(match) ?? pageModels.find(match) ?? null
  }, [catalogModels, pageModels, provider, model])
  return { info, label: info ? modelVisibleName(info) : (model ?? '') }
}
