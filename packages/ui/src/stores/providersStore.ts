import { create } from 'zustand'
import {
  synthApi,
  mergeModelGroups,
  type ProviderInfo,
  type ModelInfo,
  type ModelGroup,
  type ModelsQuery,
} from '@/lib/api/synthApi'
import { api, type UserPreferences } from '@/lib/api/client'

interface ProvidersStore {
  providers: ProviderInfo[]
  modelGroups: ModelGroup[]
  models: ModelInfo[]
  /** Всего моделей в каталоге (после фильтров) — из последней страницы. */
  modelsTotal: number
  /** Курсор следующей страницы каталога; `null` — страница последняя. */
  modelsNextOffset: number | null
  /** Каталог моделей грузится (первая страница/поиск/догрузка). */
  modelsLoading: boolean
  /** Ошибка загрузки каталога моделей. */
  modelsError: string | null
  /** Последний применённый запрос каталога (поиск/фильтры) — для «Показать ещё». */
  modelsQuery: ModelsQuery
  /**
   * Полный каталог для селекторов моделей (панель сессии/настройки/аналитика):
   * каталог постраничный, но спискам выбора нужен весь набор — иначе модель
   * вне текущей страницы недоступна. Грузится один раз (`loadCatalogModels`).
   */
  catalogModels: ModelInfo[]
  catalogLoading: boolean
  catalogLoaded: boolean
  /**
   * Момент, до которого повторная авто-загрузка каталога не нужна (мс, `Date.now()`).
   *
   * `loadCatalogModels` при ошибке оставляет `catalogLoaded: false` (каталога нет),
   * а потребители (`useCatalogModels`) грузят его из эффекта — без паузы ошибка
   * превращается в бесконечный цикл «рендер → запрос → ошибка → рендер»
   * (запросы молотили сервер и вешали тесты). После неудачи — пауза
   * `CATALOG_RETRY_DELAY_MS`; любая инвалидация (`models.updated`,
   * `refreshCatalog`) паузу сбрасывает.
   */
  catalogRetryAt: number
  /** То же для каталогов в контексте проекта (ключ — id проекта). */
  catalogRetryAtByProject: Record<string, number>
  /**
   * п.13: каталог **в контексте проекта** (`?project_id=`) — пересечение с
   * allowlist проекта. Кеш по проекту: у проекта свой allowlist, общий
   * каталог показал бы пару, которую `POST /sessions` отклонит
   * `403 MODEL_FORBIDDEN`. Ключ — id проекта; проекта нет — базовый
   * `catalogModels`.
   */
  catalogModelsByProject: Record<string, ModelInfo[]>
  /** Загрузка каталога проекта идёт (ключ — id проекта). */
  catalogLoadingByProject: Record<string, boolean>
  /** Каталог проекта уже загружен (guard идемпотентности). */
  catalogLoadedByProject: Record<string, boolean>
  loading: boolean
  error: string | null
  selectedProviderName: string | null
  selectedModelName: string | null
  favorites: string[]
  recents: string[]
  /**
   * Счётчик изменений каталога (событие шины `models.updated`).
   *
   * Растёт на каждое серверное событие; сам `applyEvent` перечитывает
   * загруженное. По счётчику перечитывают своё те компоненты, у которых есть
   * собственный список (`ModelsPanel`, `ProvidersPanel`), и открытый дропдаун
   * `ModelSelector`.
   */
  revision: number

  loadProviders: () => Promise<void>
  /** Загрузить страницу каталога моделей (поиск/фильтры — на сервере). */
  loadModels: (query?: ModelsQuery) => Promise<void>
  /** Догрузить следующую страницу каталога (кнопка «Показать ещё»). */
  loadMoreModels: () => Promise<void>
  /**
   * Загрузить **полный** каталог для селекторов (все страницы, 500 за раз,
   * не более 10 страниц). Идемпотентно: повторный вызов — no-op.
   *
   * `projectId` (п.13) — каталог в контексте проекта (пересечение с
   * `project.llm.allowedModels`), кеш — отдельный по каждому проекту.
   */
  loadCatalogModels: (projectId?: string) => Promise<void>
  /**
   * п.13: сбросить кеш каталога проекта (изменился его allowlist).
   * `undefined` — сбросить кеши всех проектов (событие `models.updated`).
   */
  invalidateProjectCatalog: (projectId?: string) => void
  /** Перечитать провайдеров и модели одним заходом (после мутаций каталога). */
  refreshCatalog: () => Promise<void>
  /** Применить свежий список провайдеров; выбор провайдера — только если он стал невалиден. */
  applyProviders: (providers: ProviderInfo[]) => void
  /**
   * Применить свежие группы моделей; выбор модели — только если он стал невалиден.
   * `authoritative: false` — список неполный (страница/поиск): выбор не проверяем,
   * модель может лежать на другой странице каталога.
   */
  applyModelGroups: (groups: ModelGroup[], opts?: { authoritative?: boolean }) => void
  /** Догрузить модели выбранной пары, если её нет в загруженной странице. */
  ensureSelectedModelVisible: () => Promise<void>
  /**
   * Точечно догрузить модель по ссылке (`provider/model` или имя): каталог
   * постраничный, нужная модель может быть не на загруженной странице.
   * Возвращает найденную модель (или `null`).
   *
   * `opts.projectId` (п.13) — проектный контекст запроса (allowlist проекта).
   */
  ensureModelLoaded: (modelRef: string, opts?: { projectId?: string }) => Promise<ModelInfo | null>
  setSelectedProvider: (name: string | null) => void
  setSelectedModel: (name: string | null) => void
  /**
   * Каталог провайдеров/моделей изменился на сервере (событие `models.updated`:
   * провайдер создан/изменён/удалён, модель сохранена/удалена/сделана
   * дефолтной, каталог синхронизирован с провайдером): поднять `revision`,
   * сбросить guard `catalogLoaded` и перечитать уже загруженное.
   */
  applyEvent: () => void
  toggleFavorite: (model: ModelInfo) => void
  addRecent: (model: ModelInfo) => void
  loadFavoritesFromProfile: (prefs: UserPreferences | undefined) => void
}

/**
 * Точечный поиск модели по ссылке: `ref` — точное имя/id (сервер ищет
 * подстрокой по id/имени/провайдеру), `provider` — необязательный фильтр.
 *
 * Возвращает модель только при **точном** совпадении id или имени: подстрочный
 * поиск иначе подсунул бы чужую модель (например, `gemini` → `gemini-2.5`).
 *
 * `projectId` (п.13) — проектный контекст: запрос идёт с `?project_id=`, как и
 * загрузка каталога, иначе точечная догрузка обходила бы allowlist проекта.
 */
async function findModelByRef(ref: string, provider?: string, projectId?: string): Promise<ModelInfo | null> {
  try {
    const { page } = await synthApi.getModelGroups({
      search: ref,
      ...(provider ? { provider } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      limit: 5,
    })
    return (
      page.models.find(
        (m) => m.id === ref || (m.name === ref && (!provider || m.provider === provider)),
      ) ?? null
    )
  } catch {
    return null
  }
}

/**
 * Выбор провайдера при обновлении каталога (только когда текущий невалиден/пуст):
 * включённый провайдер с непустым `model` → первый включённый → первый.
 * Отключённый провайдер не становится выбором «по умолчанию» — если только его
 * модель не задана как модель инстанса (`applyModelGroups` берёт `isDefault`
 * из каталога): такая пара остаётся видимой, а отправка отклоняется сервером
 * с понятной ошибкой (см. `POST /sessions/:id/prompt`).
 */
function pickProvider(providers: ProviderInfo[]): string | null {
  if (providers.length === 0) return null
  const preferred =
    providers.find((p) => !!p.model && p.enabled !== false)
    ?? providers.find((p) => p.enabled !== false)
    ?? providers[0]
  return preferred?.name ?? null
}

/**
 * Запрошено перечитывание каталога, пока предыдущая загрузка ещё шла.
 *
 * Событие `models.updated` могло прийти во время `loadCatalogModels`: снимок
 * идущей выборки прочитан **до** события, поэтому после неё нужен ещё один
 * заход — иначе guard `catalogLoaded`/`catalogLoading` проглотил бы сигнал.
 */
let catalogReloadPending = false

/**
 * п.13: отложенные перечитывания каталогов проектов (аналог
 * `catalogReloadPending` для базового каталога). Ключ — id проекта.
 *
 * Событие `models.updated`/`project.updated` могло прийти во время загрузки
 * каталога проекта: снимок идущей выборки прочитан **до** события, поэтому
 * после неё нужен ещё один заход — иначе guard проглотил бы сигнал.
 */
const projectCatalogReloadPending = new Set<string>()

/**
 * Пауза после неудачной загрузки каталога, прежде чем потребители попробуют
 * снова (мс). Без неё `useCatalogModels` зацикливается: ошибка снимает
 * `catalogLoading`, эффект видит «не загружено и не грузится» и сразу зовёт
 * загрузку снова — рендер → запрос → ошибка → рендер.
 */
export const CATALOG_RETRY_DELAY_MS = 30_000

/**
 * Загрузить все страницы каталога (500 за раз, не более 10 страниц).
 *
 * `projectId` передаётся как `?project_id=` — сервер сам отдаёт пересечение с
 * allowlist проекта; клиент ничего не дофильтровывает (правило одно — на
 * сервере, иначе селект и приём промпта разойдутся).
 */
async function fetchFullCatalog(projectId?: string): Promise<ModelInfo[]> {
  const byId = new Map<string, ModelInfo>()
  let offset = 0
  for (let page = 0; page < 10; page += 1) {
    const { page: chunk } = await synthApi.getModelGroups({
      limit: 500,
      offset,
      ...(projectId ? { project_id: projectId } : {}),
    })
    for (const model of chunk.models) {
      if (!model.enabled || byId.has(model.id)) continue
      byId.set(model.id, model)
    }
    if (chunk.next_offset === null || chunk.models.length === 0) break
    offset = chunk.next_offset
  }
  return [...byId.values()]
}

export const useProvidersStore = create<ProvidersStore>((set, get) => ({
  providers: [],
  modelGroups: [],
  models: [],
  modelsTotal: 0,
  modelsNextOffset: null,
  modelsLoading: false,
  modelsError: null,
  modelsQuery: {},
  catalogModels: [],
  catalogLoading: false,
  catalogLoaded: false,
  catalogModelsByProject: {},
  catalogLoadingByProject: {},
  catalogLoadedByProject: {},
  catalogRetryAt: 0,
  catalogRetryAtByProject: {},
  loading: false,
  error: null,
  selectedProviderName: null,
  selectedModelName: null,
  favorites: [],
  recents: [],
  revision: 0,

  applyProviders: (providers) => {
    set({ providers })
    const current = get().selectedProviderName
    if (current && providers.some((p) => p.name === current)) return
    set({ selectedProviderName: pickProvider(providers) })
  },

  applyModelGroups: (groups, opts) => {
    const allModels: ModelInfo[] = []
    let defaultModel: ModelInfo | undefined
    for (const g of groups) {
      for (const m of g.models) {
        if (!m.enabled) continue
        allModels.push(m)
        if (m.isDefault && !defaultModel) defaultModel = m
      }
    }
    set({ modelGroups: groups, models: allModels })

    const { selectedModelName, selectedProviderName } = get()

    // Выбора ещё нет — берём дефолтную модель (или первую модель провайдера).
    if (!selectedModelName) {
      const providerModel = selectedProviderName
        ? allModels.find((m) => m.provider === selectedProviderName)
        : undefined
      const next = defaultModel ?? providerModel ?? allModels[0]
      set(
        next
          ? { selectedModelName: next.name, selectedProviderName: next.provider }
          : { selectedModelName: null },
      )
      return
    }

    // Список неполный (страница каталога/поиск) — модель может лежать на другой
    // странице, поэтому выбор не проверяем и не сбрасываем.
    if (opts?.authoritative === false) return

    // Существующий валидный выбор не перезаписываем (модель может быть задана сессией).
    // Валидность — в паре с провайдером: одинаковое имя модели у разных провайдеров
    // не делает текущую пару корректной.
    const selectionValid = allModels.some(
      (m) =>
        m.name === selectedModelName &&
        (!selectedProviderName || m.provider === selectedProviderName),
    )
    if (selectionValid) return

    const providerModel = selectedProviderName
      ? allModels.find((m) => m.provider === selectedProviderName)
      : undefined
    const next = defaultModel ?? providerModel ?? allModels[0]
    // Пара выставляется целиком: иначе провайдер остаётся прежним, а модель — из
    // другого провайдера, и отправка уйдёт с неверной парой.
    set(
      next
        ? { selectedModelName: next.name, selectedProviderName: next.provider }
        : { selectedModelName: null },
    )
  },

  loadProviders: async () => {
    set({ loading: true, error: null })
    try {
      const { providers } = await synthApi.getProviders()
      set({ loading: false })
      get().applyProviders(providers)
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : 'Ошибка загрузки провайдеров' })
    }
  },

  loadModels: async (query) => {
    const effective = query ?? get().modelsQuery
    set({ modelsLoading: true, modelsError: null })
    try {
      const { groups, page } = await synthApi.getModelGroups(effective)
      set({
        modelsQuery: effective,
        modelsTotal: page.total,
        modelsNextOffset: page.next_offset,
        modelsLoading: false,
      })
      // Список — страница каталога, поэтому выбор модели по нему не проверяем.
      get().applyModelGroups(groups, { authoritative: false })
      await get().ensureSelectedModelVisible()
    } catch (e) {
      set({
        modelsLoading: false,
        modelsError: e instanceof Error ? e.message : 'Ошибка загрузки моделей',
      })
    }
  },

  loadMoreModels: async () => {
    const { modelsQuery, modelsNextOffset, modelsLoading } = get()
    if (modelsNextOffset === null || modelsLoading) return
    set({ modelsLoading: true })
    try {
      const { groups, page } = await synthApi.getModelGroups({
        ...modelsQuery,
        offset: modelsNextOffset,
      })
      set({ modelsNextOffset: page.next_offset, modelsLoading: false })
      // Догружаем страницу в уже загруженные группы (по id моделей — без дублей).
      get().applyModelGroups(mergeModelGroups(get().modelGroups, groups), { authoritative: false })
    } catch (e) {
      set({
        modelsLoading: false,
        modelsError: e instanceof Error ? e.message : 'Ошибка загрузки моделей',
      })
    }
  },

  ensureModelLoaded: async (modelRef, opts) => {
    if (!modelRef) return null
    const projectId = opts?.projectId
    const { modelGroups } = get()
    const known = modelGroups
      .flatMap((g) => g.models)
      .find((m) => m.id === modelRef || m.name === modelRef)
    if (known) return known

    // 1. Ссылка **целиком**, без фильтра по провайдеру: имя модели бывает
    // namespaced (`GigaChat/GigaChat-4-708B-A41`), и разбор по первой косой
    // черте выдал бы несуществующего провайдера `GigaChat` → пустой поиск →
    // модель не попадает в список, а окно контекста остаётся «неизвестным»
    // (фолбэк 200 000 при реальном 1 000 000).
    let model = await findModelByRef(modelRef, undefined, projectId)

    // 2. Не нашлось — значит ссылка, вероятно, `provider/name`: отделяем
    // провайдера по первой косой черте и ищем имя целиком (с фильтром).
    if (!model) {
      const slash = modelRef.indexOf('/')
      if (slash > 0) {
        model = await findModelByRef(modelRef.slice(slash + 1), modelRef.slice(0, slash), projectId)
      }
    }
    if (!model) return null

    const found: ModelInfo = model
    const groups = [...get().modelGroups]
    const group = groups.find((g) => g.provider.name === found.provider)
    if (group) {
      if (!group.models.some((m) => m.id === found.id)) group.models.push(found)
    } else {
      groups.push({
        provider: { name: found.provider, type: '', icon: '', defaultModel: '' },
        models: [found],
      })
    }
    get().applyModelGroups(groups, { authoritative: false })
    return found
  },

  ensureSelectedModelVisible: async () => {
    const { selectedModelName, selectedProviderName, modelGroups } = get()
    if (!selectedModelName) return
    const present = modelGroups.some((g) =>
      g.models.some(
        (m) =>
          m.name === selectedModelName &&
          (!selectedProviderName || m.provider === selectedProviderName),
      ),
    )
    if (present) return
    try {
      // Точечный запрос по имени: модель могла оказаться не на первой странице.
      const { page } = await synthApi.getModelGroups({
        search: selectedModelName,
        provider: selectedProviderName ?? undefined,
        limit: 5,
      })
      const found = page.models.find(
        (m) =>
          m.name === selectedModelName &&
          (!selectedProviderName || m.provider === selectedProviderName),
      )
      if (!found) return
      const groups = [...get().modelGroups]
      const group = groups.find((g) => g.provider.name === found.provider)
      if (group) {
        if (!group.models.some((m) => m.id === found.id)) group.models.push(found)
      } else {
        groups.push({
          provider: { name: found.provider, type: '', icon: '', defaultModel: '' },
          models: [found],
        })
      }
      get().applyModelGroups(groups, { authoritative: false })
    } catch {
      // Модель не нашлась — выбор остаётся как есть (список пуст, выбор виден в шапке).
    }
  },

  loadCatalogModels: async (projectId) => {
    /** Каталог проекта (п.13) — отдельный кеш и отдельные guard-флаги. */
    if (projectId) {
      const loaded = get().catalogLoadedByProject[projectId] ?? false
      const loading = get().catalogLoadingByProject[projectId] ?? false
      if (loaded) return
      if (loading) {
        projectCatalogReloadPending.add(projectId)
        return
      }
      set((s) => ({
        catalogLoadingByProject: { ...s.catalogLoadingByProject, [projectId]: true },
      }))
      try {
        const models = await fetchFullCatalog(projectId)
        set((s) => ({
          catalogModelsByProject: { ...s.catalogModelsByProject, [projectId]: models },
          catalogLoadedByProject: { ...s.catalogLoadedByProject, [projectId]: true },
          catalogLoadingByProject: { ...s.catalogLoadingByProject, [projectId]: false },
          catalogRetryAtByProject: { ...s.catalogRetryAtByProject, [projectId]: 0 },
        }))
      } catch (e) {
        set((s) => ({
          catalogLoadingByProject: { ...s.catalogLoadingByProject, [projectId]: false },
          catalogRetryAtByProject: {
            ...s.catalogRetryAtByProject,
            [projectId]: Date.now() + CATALOG_RETRY_DELAY_MS,
          },
          modelsError: e instanceof Error ? e.message : 'Ошибка загрузки каталога моделей',
        }))
      } finally {
        if (projectCatalogReloadPending.delete(projectId)) {
          // Снимок только что завершённой загрузки мог быть до события.
          set((s) => ({
            catalogLoadedByProject: { ...s.catalogLoadedByProject, [projectId]: false },
          }))
          void get().loadCatalogModels(projectId)
        }
      }
      return
    }

    const { catalogLoaded, catalogLoading } = get()
    // Уже загружен — повторный вызов no-op (идемпотентность).
    if (catalogLoaded) return
    if (catalogLoading) {
      // Загрузка уже идёт: её снимок мог быть прочитан **до** события
      // `models.updated`, поэтому после неё нужен ещё один заход (guard не
      // должен проглотить сигнал).
      catalogReloadPending = true
      return
    }
    set({ catalogLoading: true })
    try {
      // Каталог постраничный; селекторам нужен весь набор. 500 — потолок
      // страницы, 10 страниц — предохранитель (5000 моделей).
      set({
        catalogModels: await fetchFullCatalog(),
        catalogLoaded: true,
        catalogLoading: false,
        catalogRetryAt: 0,
      })
    } catch (e) {
      set({
        catalogLoading: false,
        // Пауза перед автоповтором: иначе `useCatalogModels` крутит цикл
        // «ошибка → рендер → загрузка» с частотой рендеров.
        catalogRetryAt: Date.now() + CATALOG_RETRY_DELAY_MS,
        modelsError: e instanceof Error ? e.message : 'Ошибка загрузки каталога моделей',
      })
    } finally {
      if (catalogReloadPending) {
        catalogReloadPending = false
        // Снимок только что завершённой загрузки мог быть до события.
        set({ catalogLoaded: false })
        void get().loadCatalogModels()
      }
    }
  },

  invalidateProjectCatalog: (projectId) => {
    // `revision` растёт в обоих случаях: это сигнал «перечитай» для открытых
    // списков (селект модели перезапрашивает каталог при изменении счётчика).
    if (!projectId) {
      // Сигнал `models.updated` — изменился сам каталог: снимаем guard у всех
      // проектных каталогов, данные оставляем (пока перечитываются — показываем
      // прежний состав, а не пустоту). Паузы повтора тоже снимаются: сигнал
      // важнее прошлой ошибки.
      set((s) => {
        const next: Record<string, boolean> = {}
        for (const key of Object.keys(s.catalogLoadedByProject)) next[key] = false
        const retry: Record<string, number> = {}
        for (const key of Object.keys(s.catalogRetryAtByProject)) retry[key] = 0
        return {
          revision: s.revision + 1,
          catalogLoadedByProject: next,
          catalogRetryAt: 0,
          catalogRetryAtByProject: retry,
        }
      })
      return
    }
    set((s) => ({
      revision: s.revision + 1,
      catalogLoadedByProject: { ...s.catalogLoadedByProject, [projectId]: false },
      catalogRetryAtByProject: { ...s.catalogRetryAtByProject, [projectId]: 0 },
    }))
  },

  refreshCatalog: async () => {
    // Ручной refresh — явное намерение: пауза после прошлой ошибки снимается,
    // иначе пользователь не дождётся повтора (30 с) после нажатия.
    set({ catalogModels: [], catalogLoaded: false, catalogRetryAt: 0, catalogRetryAtByProject: {} })
    await Promise.all([get().loadProviders(), get().loadModels()])
  },

  setSelectedProvider: (name) => set({ selectedProviderName: name }),

  setSelectedModel: (name) => set({ selectedModelName: name }),

  applyEvent: () => {
    const { providers, modelGroups, catalogLoaded, catalogLoading } = get()
    // Поднимаем счётчик и снимаем guard `catalogLoaded`: без этого селект
    // модели чата остался бы на снимке, прочитанном один раз при первом
    // открытии дропдауна, и новая/удалённая модель из другого клиента (или
    // тулом из чата) не появилась бы без перезагрузки страницы.
    set((s) => ({ revision: s.revision + 1, catalogLoaded: false }))
    // Каталог для селекторов перечитываем только если он уже был загружен (или
    // грузится прямо сейчас): иначе он загрузится лениво при первом открытии
    // дропдауна — холостой обход всех страниц не нужен.
    if (catalogLoaded || catalogLoading) void get().loadCatalogModels()
    // п.13: то же для каталогов **в контексте проектов** — событие каталога
    // касается и пересечений с allowlist'ами (модель могли добавить/удалить).
    // Счётчик `revision` здесь уже поднят выше: `invalidateProjectCatalog` без
    // аргумента поднимет его ещё раз, поэтому зовём его только когда есть что
    // сбрасывать.
    const projectKeys = Object.keys(get().catalogModelsByProject)
    if (projectKeys.length > 0) {
      const loadedByProject = get().catalogLoadedByProject
      const loadingByProject = get().catalogLoadingByProject
      set((s) => {
        const next: Record<string, boolean> = {}
        for (const key of Object.keys(s.catalogLoadedByProject)) next[key] = false
        return { catalogLoadedByProject: next }
      })
      for (const projectId of projectKeys) {
        if (loadedByProject[projectId] || loadingByProject[projectId]) {
          void get().loadCatalogModels(projectId)
        }
      }
    }
    // Провайдеры нужны любому селекту (иконки/группировка) — обновляем только
    // уже загруженный список, не тянем его тому, кто ещё не обращался.
    if (providers.length > 0) void get().loadProviders()
    // Группы каталога (панели/страницы) — тоже только если уже загружены.
    if (modelGroups.length > 0) void get().loadModels()
  },

  toggleFavorite: (model) => {
    const key = `${model.provider}:${model.name}`
    const { favorites } = get()
    const newFavorites = favorites.includes(key)
      ? favorites.filter((f) => f !== key)
      : [...favorites, key]
    set({ favorites: newFavorites })
    api.updatePreferences({ favoriteModels: newFavorites }).catch(() => {})
  },

  addRecent: (model) => {
    const key = `${model.provider}:${model.name}`
    const { recents } = get()
    const filtered = recents.filter((r) => r !== key)
    const newRecents = [key, ...filtered].slice(0, 5)
    set({ recents: newRecents })
    api.updatePreferences({ recentModels: newRecents }).catch(() => {})
  },

  loadFavoritesFromProfile: (prefs) => {
    if (!prefs) return
    if (Array.isArray(prefs.favoriteModels) && prefs.favoriteModels.length > 0) {
      set({ favorites: prefs.favoriteModels })
    }
    if (Array.isArray(prefs.recentModels) && prefs.recentModels.length > 0) {
      set({ recents: prefs.recentModels })
    }
  },
}))
