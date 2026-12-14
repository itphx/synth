import { useEffect } from 'react'

import { useProvidersStore } from '@/stores/providersStore'

/**
 * Догружает метаданные моделей, которых нет на загруженной странице каталога.
 *
 * Каталог моделей постраничный (`GET /models` → страница), поэтому модель,
 * выбранная в сессии или в настройках, может лежать на другой странице. Без
 * догрузки её окно контекста неизвестно, а селекты выглядели бы пустыми.
 *
 * Ссылка на модель — `provider/model` либо просто имя модели.
 *
 * `opts.projectId` (п.13) — проектный контекст: точечный запрос идёт с
 * `?project_id=`, как и загрузка каталога (иначе догрузка обходила бы allowlist
 * проекта).
 */
export function useEnsureModelsLoaded(
  refs: Array<string | null | undefined>,
  opts?: { projectId?: string },
): void {
  const ensureModelLoaded = useProvidersStore((s) => s.ensureModelLoaded)
  const projectId = opts?.projectId
  // Ключ — состав ссылок: эффект перезапускается только при его изменении.
  const key = refs.filter((r): r is string => !!r).join('|')

  useEffect(() => {
    for (const ref of refs) {
      if (!ref) continue
      void ensureModelLoaded(ref, projectId ? { projectId } : undefined)
    }
  }, [key, ensureModelLoaded, projectId])
}
