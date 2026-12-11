import { useEffect } from 'react'

import { useProvidersStore } from '@/stores/providersStore'

/**
 * Полный каталог моделей для **списков выбора** (панель сессии, роутинг,
 * decision, aux-модели, аналитика).
 *
 * Каталог на сервере постраничный; админка и чат используют страницу/поиск, а
 * селекторам нужен весь набор — иначе модель вне загруженной страницы
 * недоступна. `loadCatalogModels` грузит все страницы один раз (до 5000
 * моделей), после чего `catalogModels` — полный список. До загрузки/при ошибке
 * возвращается текущая страница (`models`) — поведение не хуже прежнего.
 *
 * **Авто-загрузка не зацикливается.** При ошибке стор снимает `catalogLoading`,
 * но оставляет `catalogLoaded: false` — без паузы эффект звал бы загрузку на
 * каждом рендере (цикл «ошибка → рендер → запрос», запросы молотили сервер и
 * вешали тесты). Поэтому повтор — не раньше `catalogRetryAt`; любая
 * инвалидация (`models.updated`, `refreshCatalog`) паузу сбрасывает.
 */
export function useCatalogModels() {
  const catalog = useProvidersStore((s) => s.catalogModels) ?? []
  const page = useProvidersStore((s) => s.models) ?? []
  const loaded = useProvidersStore((s) => s.catalogLoaded) ?? false
  const loading = useProvidersStore((s) => s.catalogLoading) ?? false
  const retryAt = useProvidersStore((s) => s.catalogRetryAt) ?? 0
  const load = useProvidersStore((s) => s.loadCatalogModels)

  useEffect(() => {
    if (typeof load !== 'function') return
    if (loaded || loading) return
    if (Date.now() < retryAt) return
    void load()
  }, [loaded, loading, retryAt, load])

  return catalog.length > 0 ? catalog : page
}
