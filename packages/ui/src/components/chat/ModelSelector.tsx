import { useState, useMemo, useEffect, useRef, useCallback } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useProvidersStore } from '@/stores/providersStore'
import { useChatStore } from '@/stores/chatStore'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { useUIStore } from '@/stores/useUIStore'
import { usePaneCompact } from '@/components/layout/PaneNarrowContext'
import { useComposerSelection } from '@/lib/composerSelection'
import { useSessionsStore } from '@/stores/sessionsStore'
import { synthApi } from '@/lib/api/synthApi'
import { ProviderIcon } from '@/components/admin/ProviderIcon'
import { Icon } from '../icon/Icon'
import type { IconName } from '../icon/Icon'
import { isSelectableModel, selectableProvidersByName } from '@/lib/modelOptions'
import { OverlayScrollbar } from '../ui/OverlayScrollbar'
import { Divider } from '../ui/Divider'
import { SelectorSearchRow } from './SelectorSearchRow'
import { balancerTooltipLines, balancerTooltipText, modelTooltipLines, modelTooltipText } from '@/lib/composerTooltips'
import { modelTechnicalName } from '@/lib/modelLabel'
import { useAgentModelView } from '@/hooks/useAgentModelView'
import { useSelectedModelInfo } from '@/hooks/useSelectedModelInfo'
import { AgentModelTrigger } from './AgentModelTrigger'
import {
  MobileMenuSheet,
  sheetTriggerHandlers,
  sheetTriggerOpenProps,
  useTriggerGap,
} from '../ui/MobileMenuSheet'
import type { ModelGroupDoc, ModelInfo, ProviderInfo } from '@/lib/api/synthApi'
import { modelGroupTitle } from '@/lib/api/synthApi'
import {
  VirtualBalancerRow,
  VirtualModelRow,
  modelGroupComposition,
  type DropdownItem,
} from './ModelSelectorRows'
import { ModelSelectorCompact } from './ModelSelectorCompact'

export { modelGroupComposition } from './ModelSelectorRows'

export interface ModelSelectorValue {
  provider: string
  model: string
}

export interface ModelSelectorProps {
  /** Компактный триггер (панель сессии, мобильная шапка). */
  compact?: boolean
  /** Сессия композера (обычный режим). В управляемом режиме не используется. */
  sessionId?: string
  /** Показывать подпись провайдера и на мобильном. */
  alwaysShowLabel?: boolean
  /**
   * Управляемый режим: выбранная пара (`null` — не задано).
   *
   * Если задан `onChange`, компонент **управляемый**: значение берётся отсюда,
   * сессия не читается и не пишется, глобальный выбор `providersStore` не меняется.
   */
  value?: ModelSelectorValue | null
  /**
   * Управляемый режим: вызывается при выборе пары или сбросе.
   *
   * Задан — компонент управляемый: `synthApi.updateSession` не зовётся,
   * `setSelectedProvider`/`setSelectedModel` не вызываются.
   */
  onChange?: (next: ModelSelectorValue | null) => void
  /** Контекст каталога (как у сессии: `?project_id=`). Не задан — каталог инстанса. */
  projectId?: string
  /** Пункт «не задано» в начале списка (`null`) и действие «сбросить» в шапке. */
  allowClear?: boolean
  /** Подпись триггера, когда значения нет (по умолчанию `—`). */
  placeholder?: string
  /** Отключить триггер. */
  disabled?: boolean
  /** Доступное имя триггера (`aria-label`). */
  ariaLabel?: string
  /** `data-testid` триггера. */
  testId?: string
}

/**
 * Значение настройки сессии **без глобального фоллбека**.
 *
 * `useComposerSelection` подставляет глобальную пару, когда в настройках сессии
 * пусто — для показа выбранной модели это верно, но для «фактической пары
 * балансира» нет: после выбора группы пара очищена, и глобальный выбор выдал бы
 * пару, которую движок ещё не резолвил.
 */
function sessionSettingOf(
  sessions: ReadonlyArray<{ id: string; settings: Record<string, unknown> }>,
  sessionId: string | undefined,
  key: 'provider' | 'model',
): string {
  if (!sessionId) return ''
  const value = sessions.find((session) => session.id === sessionId)?.settings?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** Пустой каталог проекта — стабильная ссылка (селектор стора без лишних рендеров). */
const EMPTY_MODELS: ModelInfo[] = []

/**
 * Проект сессии — контекст каталога (п.13).
 *
 * `?project_id=` сужает каталог до пересечения с `project.llm.allowedModels`:
 * селект не должен предлагать пару, которую приём промпта отклонит
 * `403 MODEL_FORBIDDEN`. Сессия без проекта — базовый каталог инстанса.
 */
function projectIdOfSession(
  sessions: ReadonlyArray<{ id: string; project_id?: string | null }>,
  sessionId: string | undefined,
): string {
  if (!sessionId) return ''
  return sessions.find((session) => session.id === sessionId)?.project_id ?? ''
}

export function ModelSelector({
  compact = false,
  sessionId,
  alwaysShowLabel = false,
  value,
  onChange,
  projectId: projectIdProp,
  allowClear = false,
  placeholder = '—',
  disabled = false,
  ariaLabel,
  testId,
}: ModelSelectorProps) {
  /** Управляемый режим: `onChange` задан — сессия и глобальный выбор не трогаются. */
  const controlled = typeof onChange === 'function'
  const providers = useProvidersStore(s => s.providers)
  /** п.13: проект сессии — каталог модели запрашивается с `?project_id=`. */
  const sessionProjectId = useSessionsStore((s) => projectIdOfSession(s.sessions, sessionId))
  /** Управляемый режим: проект приходит пропом; иначе — проект сессии. */
  const projectId = controlled ? (projectIdProp ?? '') : sessionProjectId
  /**
   * Селектор чата работает по **полному каталогу** (`catalogModels`):
   * пагинация и серверный поиск не нужны — фильтрация локальная, поэтому
   * модель со «второй страницы» находится сразу. Каталог грузится лениво
   * при первом открытии дропдауна (`loadCatalogModels`), а не на монтировании.
   *
   * В сессии проекта берётся каталог **этого проекта** (кеш по `project_id`,
   * п.13): общий каталог показал бы модели вне проектного allowlist.
   */
  const instanceCatalogModels = useProvidersStore(s => s.catalogModels)
  const projectCatalogModels = useProvidersStore((s) =>
    projectId ? s.catalogModelsByProject[projectId] ?? EMPTY_MODELS : EMPTY_MODELS,
  )
  const catalogModels = projectId ? projectCatalogModels : instanceCatalogModels
  const catalogLoading = useProvidersStore((s) =>
    projectId ? s.catalogLoadingByProject[projectId] ?? false : s.catalogLoading,
  )
  const catalogLoaded = useProvidersStore((s) =>
    projectId ? s.catalogLoadedByProject[projectId] ?? false : s.catalogLoaded,
  )
  const loadCatalogModels = useProvidersStore(s => s.loadCatalogModels)
  // Пауза после неудачной загрузки каталога (иначе «ошибка → рендер → запрос» крутится).
  const catalogRetryAt = useProvidersStore((s) =>
    projectId ? s.catalogRetryAtByProject[projectId] ?? 0 : s.catalogRetryAt,
  )
  const invalidateProjectCatalog = useProvidersStore(s => s.invalidateProjectCatalog)
  const refreshCatalog = useProvidersStore(s => s.refreshCatalog)
  /**
   * Счётчик изменений каталога (событие шины `models.updated`).
   *
   * Каталог грузится лениво один раз (guard `catalogLoaded` в сторе). Стор на
   * событие снимает guard и сам перечитывает загруженное; счётчик нужен
   * открытому дропдауну: после события он обязан показать новый состав
   * (а без открытого дропдауна каталог догрузится при следующем открытии).
   */
  const revision = useProvidersStore(s => s.revision)
  const modelsError = useProvidersStore(s => s.modelsError)
  /**
   * ADR-156: реестр балансиров — отдельный запрос (`GET /model-groups`), лениво
   * при первом открытии списка, как и каталог моделей. Пагинация не нужна:
   * групп десятки (потолок сервера — 200 за страницу), но событие
   * `models.updated` (`action:'group'`) их сбрасывает так же, как каталог.
   */
  const [balancers, setBalancers] = useState<ModelGroupDoc[]>([])
  const [balancersLoaded, setBalancersLoaded] = useState(false)
  const [balancersLoading, setBalancersLoading] = useState(false)
  // Пара — по единому правилу (`lib/composerSelection`): настройки сессии →
  // глобальный выбор (фоллбек для новой/незагруженной сессии).
  const composerSelection = useComposerSelection(controlled ? undefined : sessionId)
  const selectedProviderName = controlled ? (value?.provider ?? '') : (composerSelection.provider ?? '')
  const selectedModelName = controlled ? (value?.model ?? '') : (composerSelection.model ?? '')
  /**
   * ADR-156: выбранный балансир (`session.settings.modelGroup`). Задан — в
   * триггере показывается **имя группы**, а пара `provider/model` из настроек
   * сессии — фактический результат последнего резолва (её пишет движок на
   * границе хода), поэтому показываем её вторичной подписью/подсказкой.
   */
  const selectedGroupId = controlled ? '' : (composerSelection.modelGroup ?? '')
  const selectedGroup = balancers.find((group) => group.id === selectedGroupId) ?? null
  /**
   * Фактическая пара резолва (`session.settings.provider/model`) — **без**
   * глобального фоллбека (см. `sessionSettingOf`). Две подписки на примитивы, а
   * не на объект настроек: `session.updated` не перерисовывает композер целиком.
   */
  const sessionProviderSetting = useSessionsStore((s) => sessionSettingOf(s.sessions, sessionId, 'provider'))
  const sessionModelSetting = useSessionsStore((s) => sessionSettingOf(s.sessions, sessionId, 'model'))
  /**
   * Модель, заданная **агентом** сессии (`agent_model` в DTO).
   *
   * Пара агента авторитетна: движок перекрывает ею настройки сессии, роутер и
   * балансир, поэтому при заданной паре триггер показывает **её**, а селектор
   * отключается (иначе человек видел бы модель, которой ход не пойдёт).
   * Правило достройки половины пары — серверное (`resolveAgentModelPair`).
   */
  // Управляемый режим: пара агента не применяется (значение задаёт вызывающий).
  const agentModelView = useAgentModelView(
    controlled ? undefined : sessionId,
    controlled ? undefined : composerSelection.agentRole,
    projectId || undefined,
  )
  /**
   * Основная подпись балансира: `displayName`, иначе `id`. Пока реестр групп не
   * загружен (или группа удалена), честно показываем сам id — пустая подпись
   * выглядела бы как «модель не выбрана».
   */
  const groupLabel = selectedGroupId
    ? (selectedGroup ? modelGroupTitle(selectedGroup) : selectedGroupId)
    : ''
  const setSelectedProvider = useProvidersStore(s => s.setSelectedProvider)
  const setSelectedModel = useProvidersStore(s => s.setSelectedModel)
  const favorites = useProvidersStore(s => s.favorites)
  const recents = useProvidersStore(s => s.recents)
  const toggleFavorite = useProvidersStore(s => s.toggleFavorite)
  const loadProviders = useProvidersStore(s => s.loadProviders)
  const loading = useProvidersStore(s => s.loading)
  const error = useProvidersStore(s => s.error)
  const { t } = useI18n()
  const { deviceType } = useDevice()
  const centralNarrow = useUIStore((s) => s.centralNarrow)
  // PROP-165: узкая колонка центра (две колонки) — тот же мобильный режим.
  const paneCompact = usePaneCompact()
  const isMobile = deviceType !== 'desktop' || centralNarrow || paneCompact
  const [searchQuery, setSearchQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [collapsedProviders, setCollapsedProviders] = useState<Set<string>>(new Set())

  const currentProvider = providers.find((p) => p.name === selectedProviderName)
  /** Провайдер пары агента — иконка мобильного триггера (подписи в мобильном нет). */
  const agentProviderInfo = agentModelView?.provider
    ? providers.find((p) => p.name === agentModelView.provider) ?? null
    : null
  /**
   * Запись каталога выбранной пары и её видимое имя (`displayName`, иначе
   * `name`). Точечная догрузка — в хуке: подпись не должна ждать полного
   * каталога (он грузится лениво при первом открытии списка).
   */
  const { info: selectedModelInfo, label: modelLabel } = useSelectedModelInfo(
    selectedProviderName,
    selectedModelName,
    projectId || undefined,
  )
  const scrollContainerRef = useRef<HTMLElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  /**
   * `sideOffset` десктопного дропдауна = зазор под кнопкой (замер при открытии):
   * интервал над кнопкой делается равным интервалу под ней, как в мобильном листе.
   * Мобильной ветке значение не нужно — там зазор считает сам `MobileMenuSheet`
   * по той же формуле.
   */
  const triggerGap = useTriggerGap(open && !isMobile, triggerRef)

  /**
   * Списки выбора не показывают модели отключённых провайдеров (и отключённые
   * модели). Данные стора остаются полными: выбранная отключённая пара
   * остаётся в триггере — фильтр только на рендере списка, иначе выбор
   * сбросился бы и ошибка отправки стала бы недостижимой.
   */
  const providersByName = useMemo(() => selectableProvidersByName(providers), [providers])
  const selectable = useCallback(
    (m: ModelInfo) => isSelectableModel(m, providersByName),
    [providersByName],
  )

  // На монтировании грузим только провайдеров (нужны для иконок/триггера).
  // Модели — полный каталог, лениво при первом открытии дропдауна.
  useEffect(() => {
    if (providers.length === 0) void loadProviders()
  }, [providers.length, loadProviders])

  /** Запросить полный каталог (идемпотентно; повторный вызов — no-op). */
  const requestCatalog = useCallback(() => {
    if (catalogLoaded || catalogLoading) return
    // Ошибка недавней загрузки — пауза: без неё открытый дропдаун зацикливает запросы.
    if (Date.now() < catalogRetryAt) return
    // п.13: в сессии проекта каталог запрашивается сразу с `?project_id=` —
    // сервер отдаёт пересечение с allowlist проекта.
    void loadCatalogModels(projectId || undefined)
  }, [catalogLoaded, catalogLoading, catalogRetryAt, loadCatalogModels, projectId])

  /**
   * Запросить реестр балансиров. Идемпотентно (`balancersLoaded`) и **не**
   * блокирует список моделей: группы — дополнительная секция, а не замена.
   * Ошибка не показывается плашкой: список моделей остался рабочим (в чате
   * остаётся явная пара), поэтому молча не показываем секцию.
   */
  const requestBalancers = useCallback(() => {
    // Управляемый режим: вопрос про явную пару — секция балансиров не нужна.
    if (controlled) return
    if (balancersLoaded || balancersLoading) return
    setBalancersLoading(true)
    synthApi.listModelGroups({ limit: 200 })
      .then((page) => {
        setBalancers(page.groups.filter((group) => group.enabled !== false))
        setBalancersLoaded(true)
      })
      .catch(() => {
        // Каталог групп недоступен — секция просто не показывается (fail-soft):
        // выбор явной модели от этого не страдает.
      })
      .finally(() => {
        setBalancersLoading(false)
      })
  }, [controlled, balancersLoaded, balancersLoading])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (disabled && next) return
      setOpen(next)
      if (next) {
        requestCatalog()
        requestBalancers()
      }
    },
    [disabled, requestCatalog, requestBalancers],
  )

  /** Закрытие мобильной панели (Escape/тап вне/выбор пункта идут одним путём). */
  const closeSheet = useCallback(() => handleOpenChange(false), [handleOpenChange])

  // Каталог изменился на сервере (событие `models.updated`: провайдер/модель
  // добавлены, удалены или сделаны дефолтными в другом клиенте/тулом из чата).
  // Открытый дропдаун перечитывает каталог: guard `catalogLoaded` в сторе уже
  // снят, `requestCatalog` идемпотентен (идёт загрузка — no-op).
  useEffect(() => {
    if (open) requestCatalog()
    // `revision` — сам сигнал; `requestCatalog` меняется вместе с флагами стора.
  }, [revision, open, requestCatalog])

  // Группы — часть каталога выбора модели (ADR-156): событие `models.updated`
  // (`action:'group'`) снимает снимок реестра, открытый список перечитывает.
  useEffect(() => {
    setBalancersLoaded(false)
  }, [revision])

  useEffect(() => {
    if (open) requestBalancers()
  }, [revision, open, requestBalancers])

  const handleRefresh = async () => {
    await refreshCatalog()
    // Каталог проекта — отдельный кеш: снимаем guard и перечитываем его тоже.
    if (projectId) invalidateProjectCatalog(projectId)
    await loadCatalogModels(projectId || undefined)
  }

  const toggleCollapse = (providerName: string) => {
    setCollapsedProviders((prev) => {
      const next = new Set(prev)
      if (next.has(providerName)) {
        next.delete(providerName)
      } else {
        next.add(providerName)
      }
      return next
    })
  }

  // Управляемый режим всегда работает по полному (десктопному/мобильному) триггеру.
  if (compact && !controlled) {
    const compactModels = catalogModels.filter(selectable).slice(0, 10)
    return (
      <ModelSelectorCompact
        models={compactModels}
        providers={providers}
        catalogLoading={catalogLoading}
        modelsError={modelsError}
        hasCatalog={catalogModels.length > 0}
        selectedProviderName={selectedProviderName}
        selectedModelName={selectedModelName}
        label={groupLabel || modelLabel || placeholder}
        agentModelView={agentModelView}
        agentProviderInfo={agentProviderInfo}
        onRequestCatalog={requestCatalog}
        onSelect={(m) => {
          setSelectedProvider(m.provider)
          setSelectedModel(m.name)
        }}
      />
    )
  }

  const filteredModels = useMemo(
    () => catalogModels.filter(selectable),
    [catalogModels, selectable],
  )

  const filteredBySearch = useMemo(() => {
    if (!searchQuery.trim()) return filteredModels
    const q = searchQuery.trim().toLowerCase()
    // Локальная фильтрация по полному каталогу — те же поля, что и у
    // серверного поиска (id/имя/провайдер/**видимое имя**), но без задержки.
    // `displayName` обязателен: человек ищет модель так, как она подписана в
    // интерфейсе, а не по техническому имени у провайдера.
    return filteredModels.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q) ||
        (m.displayName ?? '').toLowerCase().includes(q),
    )
  }, [filteredModels, searchQuery])

  const favoriteModels = useMemo(() => {
    return favorites
      .map((fav) => {
        const [prov, ...nameParts] = fav.split(':')
        const name = nameParts.join(':')
        const model = catalogModels.find((m) => m.provider === prov && m.name === name)
        const provider = providers.find((p) => p.name === prov)
        return model && provider && selectable(model) ? { model, provider } : null
      })
      .filter(Boolean) as { model: ModelInfo; provider: ProviderInfo }[]
  }, [favorites, catalogModels, providers, selectable])

  const recentModels = useMemo(() => {
    return recents
      .slice(0, 5)
      .map((rec) => {
        const [prov, ...nameParts] = rec.split(':')
        const name = nameParts.join(':')
        const model = catalogModels.find((m) => m.provider === prov && m.name === name)
        const provider = providers.find((p) => p.name === prov)
        return model && provider && selectable(model) ? { model, provider } : null
      })
      .filter(Boolean) as { model: ModelInfo; provider: ProviderInfo }[]
  }, [recents, catalogModels, providers, selectable])

  const groupedByProvider = useMemo(() => {
    const groups: Record<string, { provider: ProviderInfo; models: ModelInfo[] }> = {}
    for (const model of filteredBySearch) {
      const provider = providers.find((p) => p.name === model.provider)
      if (!provider) continue
      if (!groups[provider.name]) {
        groups[provider.name] = { provider, models: [] }
      }
      groups[provider.name].models.push(model)
    }
    return Object.values(groups)
  }, [filteredBySearch, providers])

  const isFavorite = useCallback(
    (model: ModelInfo) => favorites.includes(`${model.provider}:${model.name}`),
    [favorites],
  )

  /**
   * Балансиры под поиском: фильтр по **видимому** имени (`displayName`) и `id`.
   * Состав (`provider/model`) в поиск не входит — искать варианты по имени
   * модели человек будет в списке моделей, а строка группы отвечает за выбор
   * группы. Регистр — как у поиска моделей (local lowercase).
   */
  const searchedBalancers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return balancers
    return balancers.filter(
      (group) => modelGroupTitle(group).toLowerCase().includes(q) || group.id.toLowerCase().includes(q),
    )
  }, [balancers, searchQuery])

  const listItems = useMemo((): DropdownItem[] => {
    const items: DropdownItem[] = []
    const hasSearch = searchQuery.trim().length > 0
    /**
     * Ключ строки списка. В каталоге встречаются две модели одного провайдера с
     * одинаковым именем (разные id — например `omn/qwen3.8:27b-256k` и
     * `qwen3.8:27b-256k`). Ключ из `provider:name` давал **дубли `key`**: React
     * ругался и при любом пересчёте (ресайз, закрытие клавиатуры) пересобирал
     * такие строки — список «мигал» и мог терять пункт. Поэтому ключ строится из
     * `model.id` (уникален), а на случай повтора в том же списке (избранное/
     * недавние) страхуется счётчиком: ключи уникальны и стабильны между рендерами.
     */
    const usedIds = new Set<string>()
    const uniqueId = (base: string): string => {
      let id = base
      let suffix = 2
      while (usedIds.has(id)) {
        id = `${base}#${suffix}`
        suffix += 1
      }
      usedIds.add(id)
      return id
    }

    // Управляемый режим: пункт «не задано» — в начале списка.
    if (controlled && allowClear) {
      items.push({
        type: 'clear',
        text: t('chat.modelControls.notSet'),
        isSelected: !selectedProviderName && !selectedModelName,
        id: uniqueId('clear'),
      })
    }

    if (!hasSearch && favoriteModels.length > 0) {
      items.push({ type: 'label', text: t('chat.modelControls.favorites'), icon: 'star-fill', id: uniqueId('label-fav') })
      for (const { model, provider } of favoriteModels) {
        items.push({
          type: 'model',
          model,
          provider,
          isFavorite: true,
          id: uniqueId(`fav-${model.id}`),
        })
      }
    }

    if (!hasSearch && recentModels.length > 0) {
      if (items.length > 0) {
        items.push({ type: 'separator', id: uniqueId('sep-recent') })
      }
      items.push({ type: 'label', text: t('chat.modelControls.recent'), icon: 'time', id: uniqueId('label-recent') })
      for (const { model, provider } of recentModels) {
        items.push({
          type: 'model',
          model,
          provider,
          isFavorite: isFavorite(model),
          id: uniqueId(`recent-${model.id}`),
        })
      }
    }

    /**
     * ADR-156: секция «Балансиры» — **одна** строка на группу (не перечисляем
     * варианты: их выбор — дело движка). Место — после избранного/недавних и
     * перед группировкой по провайдерам: сверху то, что человек выбирал сам,
     * внизу — весь каталог. В поиске секция фильтруется по имени группы.
     */
    if (!controlled && searchedBalancers.length > 0) {
      if (items.length > 0) {
        items.push({ type: 'separator', id: uniqueId('sep-balancers') })
      }
      items.push({
        type: 'label',
        text: t('chat.modelControls.balancers'),
        icon: 'git-branch',
        id: uniqueId('label-balancers'),
      })
      for (const group of searchedBalancers) {
        items.push({
          type: 'balancer',
          group,
          isSelected: selectedGroupId === group.id,
          id: uniqueId(`group-${group.id}`),
        })
      }
    }

    if (groupedByProvider.length > 0) {
      if (items.length > 0) {
        items.push({ type: 'separator', id: uniqueId('sep-groups') })
      }
      for (const { provider, models: pModels } of groupedByProvider) {
        const collapsed = collapsedProviders.has(provider.name)
        items.push({
          type: 'label',
          text: provider.name,
          icon: provider.icon || '',
          id: uniqueId(`label-${provider.name}`),
          isProvider: true,
          collapsed,
          providerUrl: provider.url,
          providerIconUrl: provider.icon_url,
          providerEnabled: provider.enabled !== false,
        })
        if (!collapsed) {
          for (const model of pModels) {
            items.push({
              type: 'model',
              model,
              provider,
              isFavorite: isFavorite(model),
              id: uniqueId(model.id),
            })
          }
        }
      }
    }

    if (items.length === 0) {
      if (catalogLoading) {
        items.push({ type: 'empty', text: t('chat.modelControls.loadingMore'), id: uniqueId('loading') })
      } else if (modelsError && catalogModels.length === 0) {
        items.push({ type: 'empty', text: modelsError, id: uniqueId('error') })
      } else if (error && providers.length === 0) {
        items.push({ type: 'empty', text: error, id: uniqueId('error') })
      } else {
        items.push({ type: 'empty', text: t('chat.modelControls.noModelsFound'), id: uniqueId('empty') })
      }
      return items
    }

    return items
  }, [controlled, allowClear, selectedProviderName, selectedModelName, favoriteModels, recentModels, searchedBalancers, selectedGroupId, groupedByProvider, searchQuery, isFavorite, collapsedProviders, catalogLoading, catalogModels.length, modelsError, error, providers.length, t])

  /**
   * Записать выбор модели в сессию (PATCH `settings`) и применить ответ.
   *
   * Выбор модели и выбор балансира — **взаимоисключающие**: уходит ровно одно
   * из двух, второе очищается пустой строкой (иначе группа и явная пара
   * остались бы в настройках одновременно, и что из них сильнее — вопрос
   * движка, а не человека). Фактическую пару балансира пишет движок на границе
   * хода, композер её только показывает.
   *
   * ADR-119: после смены модели кэш занятости в записи сессии сбрасывается
   * (окно другое) и ответ несёт `context_usage`, посчитанный **по новой**
   * модели. Без применения этого значения индикатор ещё долго показывал бы
   * замер прежней модели против прежнего окна.
   *
   * `upsertSession` — чтобы триггер показал выбор сразу по ответу сервера:
   * у балансира нет глобального фоллбека (в отличие от пары), и до прихода
   * события `session.updated` показывать было бы нечего.
   */
  const patchSessionSelection = useCallback(
    (settings: Record<string, unknown>) => {
      if (controlled || !sessionId) return
      synthApi.updateSession(sessionId, { settings })
        .then((updated) => {
          if (updated && typeof updated.id === 'string') {
            useSessionsStore.getState().upsertSession(updated)
          }
          if (updated?.context_usage) {
            useChatStore.getState().setContextUsage(sessionId, updated.context_usage)
          }
        })
        .catch(() => {})
    },
    [controlled, sessionId],
  )

  /** Выбор явной пары: группа снимается (`modelGroup: ''`). */
  const patchSessionModel = useCallback(
    (providerName: string, modelName: string) => {
      patchSessionSelection({ modelGroup: '', provider: providerName, model: modelName })
    },
    [patchSessionSelection],
  )

  const handleSelectModel = useCallback(
    (model: ModelInfo, provider: ProviderInfo) => {
      if (controlled) {
        // Управляемый режим: только колбэк — сессия и глобальный выбор не трогаются.
        onChange?.({ provider: provider.name, model: model.name })
      } else {
        setSelectedProvider(provider.name)
        setSelectedModel(model.name)
        patchSessionModel(provider.name, model.name)
      }
      setOpen(false)
      setSearchQuery('')
    },
    [controlled, onChange, setSelectedProvider, setSelectedModel, patchSessionModel],
  )

  /** Сброс значения (управляемый режим, пункт «не задано»). */
  const handleClear = useCallback(() => {
    onChange?.(null)
    setOpen(false)
    setSearchQuery('')
  }, [onChange])

  /**
   * Выбор балансира: в настройках остаётся **только** `modelGroup`, пара
   * очищается (`provider: '', model: ''`) — иначе прежняя явная пара
   * конкурировала бы с группой.
   */
  const handleSelectGroup = useCallback(
    (group: ModelGroupDoc) => {
      // Управляемый режим: балансиры не показываются и не выбираются.
      if (controlled) return
      patchSessionSelection({ modelGroup: group.id, provider: '', model: '' })
      setOpen(false)
      setSearchQuery('')
    },
    [controlled, patchSessionSelection],
  )

  const getItemSize = useCallback(
    (index: number) => {
      const item = listItems[index]
      if (!item) return 28
      switch (item.type) {
        case 'empty': return 44
        case 'label': return item.isProvider ? 32 : 26
        case 'separator': return 9
        case 'model': return 28
        // Балансир (ADR-156) — строка модели с меткой; высота как у модели.
        case 'balancer': return 28
        // Пункт «не задано» (управляемый режим) — строка модели.
        case 'clear': return 28
      }
    },
    [listItems],
  )

  const virtualizer = useVirtualizer({
    count: listItems.length,
    getScrollElement: useCallback(() => scrollContainerRef.current, [open]),
    estimateSize: getItemSize,
    overscan: 8,
  })

  /**
   * Пересчёт виртуализатора — **только при открытии и при смене набора
   * элементов** (длина списка), но **не на каждый resize**.
   *
   * На ресайз окна/вьюпорта (скрытие клавиатуры, изменение высоты панели)
   * `useVirtualizer` пересчитывается сам — он слушает `ResizeObserver`
   * скролл-элемента; явный `measure()` там только сбросил бы кеш замеров и
   * заставил строки пересобираться (мигание). Вызов схлопывается в один тик
   * (`setTimeout(0)`): сначала React коммитит разметку, затем меряем. Вариант с
   * `requestAnimationFrame` в jsdom-тестах даёт пустой первый рендер строк.
   */
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      virtualizer.measure()
      virtualizer.scrollToIndex(0, { align: 'start' })
    }, 0)
    return () => clearTimeout(timer)
  }, [open, listItems.length, virtualizer])

  useEffect(() => {
    virtualizer.scrollToIndex(0, { align: 'start' })
  }, [searchQuery])

  /**
   * Шапка с поиском и кнопками управления — общая для дропдауна и мобильной
   * панели; не скроллится вместе со списком.
   */
  /** Дефолтная модель инстанса (для кнопки «Сбросить на модель по умолчанию»). */
  const defaultModel = useMemo(
    () => catalogModels.find((m) => m.isDefault && m.enabled) ?? null,
    [catalogModels],
  )
  const hasValue = !!(selectedProviderName || selectedModelName)
  /**
   * Кнопка сброса в строке поиска:
   * - обычный режим — на модель по умолчанию;
   * - управляемый (`allowClear`) — сброс значения, если оно задано.
   */
  const showResetModel = controlled
    ? (allowClear && hasValue)
    : (!!defaultModel
      && !(selectedProviderName === defaultModel.provider && selectedModelName === defaultModel.name))

  const handleResetModel = useCallback(() => {
    if (controlled) {
      onChange?.(null)
      setOpen(false)
      setSearchQuery('')
      return
    }
    if (!defaultModel) return
    setSelectedProvider(defaultModel.provider)
    setSelectedModel(defaultModel.name)
    patchSessionModel(defaultModel.provider, defaultModel.name)
    // Выбор сделан — список закрывается, как при выборе пункта (и как у агента):
    // на мобильном лист иначе остаётся открытым, хотя сброс уже выполнен.
    setOpen(false)
    setSearchQuery('')
  }, [controlled, onChange, defaultModel, setSelectedProvider, setSelectedModel, patchSessionModel])

  /**
   * Строка поиска — общая для селекторов композера (`SelectorSearchRow`):
   * иконка, поле и группа кнопок справа. Набор действий у модели шире:
   * наверх, обновить, сброс на модель по умолчанию, свернуть/развернуть.
   */
  const searchHeader = (
    <div className="p-2 shrink-0">
      <SelectorSearchRow
        value={searchQuery}
        placeholder={t('chat.modelControls.searchModels')}
        onChange={setSearchQuery}
        onClear={() => setSearchQuery('')}
        clearTitle={t('chat.modelControls.clearSearch')}
        autoFocus={!isMobile}
        actions={[
          ...((virtualizer.scrollOffset ?? 0) > 0
            ? [{
                icon: 'arrow-up-s',
                title: t('chat.modelControls.scrollToTop'),
                testId: 'models-scroll-top',
                onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
                  event.stopPropagation()
                  virtualizer.scrollToIndex(0, { align: 'start' })
                },
              }]
            : []),
          {
            icon: 'refresh',
            title: t('chat.modelControls.refresh'),
            testId: 'models-refresh',
            disabled: loading || catalogLoading,
            spinning: loading || catalogLoading,
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation()
              void handleRefresh()
            },
          },
          ...(showResetModel
            ? [{
                icon: controlled ? 'close' : 'arrow-go-back',
                title: controlled ? t('chat.modelControls.clear') : t('chat.modelControls.resetModelToDefault'),
                testId: controlled ? 'models-clear' : 'models-reset-default',
                onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
                  event.stopPropagation()
                  handleResetModel()
                },
              }]
            : []),
          {
            icon: collapsedProviders.size === groupedByProvider.length ? 'arrow-down-s' : 'arrow-up-s',
            title: collapsedProviders.size === groupedByProvider.length
              ? t('chat.modelControls.expandAll')
              : t('chat.modelControls.collapseAll'),
            testId: 'models-collapse-toggle',
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation()
              const allCollapsed = collapsedProviders.size === groupedByProvider.length
              if (allCollapsed) {
                setCollapsedProviders(new Set())
              } else {
                setCollapsedProviders(new Set(groupedByProvider.map((g) => g.provider.name)))
              }
            },
          },
        ]}
      />
    </div>
  )

  /**
   * Тело списка (виртуализированные строки) — общее для дропдауна и панели.
   * Скролл-контейнер здесь не рендерится: на десктопе это `div` внутри
   * `DropdownMenu.Content`, на мобильном — контейнер `MobileMenuSheet`;
   * `scrollContainerRef` вешается в каждой ветке отдельно.
   */
  const listBody = (
    <div
      style={{
        height: virtualizer.getTotalSize(),
        position: 'relative',
      }}
    >
      {virtualizer.getVirtualItems().map((vItem) => {
        const item = listItems[vItem.index]
        if (!item) return null

        const style: React.CSSProperties = {
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          height: vItem.size,
          transform: `translateY(${vItem.start}px)`,
        }

        if (item.type === 'empty') {
          return (
            <div key={item.id} style={style} className="flex items-center justify-center px-2 text-xs text-muted-foreground">
              {item.text}
            </div>
          )
        }

        if (item.type === 'label') {
          if (item.isProvider) {
            return (
              <div key={item.id} style={style} className="flex flex-col">
                <div
                  onClick={() => toggleCollapse(item.text)}
                  className="flex flex-1 items-center gap-2 px-2 py-1.5 cursor-pointer hover:bg-interactive-hover rounded-none"
                >
                  <ProviderIcon
                    icon={item.icon}
                    iconUrl={item.providerIconUrl}
                    enabled={item.providerEnabled}
                    baseUrl={item.providerUrl}
                    size={16}
                  />
                  <span className="font-semibold text-xs text-foreground flex-1">{item.text}</span>
                  <Icon
                    name={item.collapsed ? 'arrow-right-s' : 'arrow-down-s'}
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                  />
                </div>
                <Divider inset tone="raised" />
              </div>
            )
          }
          return (
            <div key={item.id} style={style} className="flex flex-col">
              <div className="flex flex-1 items-center gap-2 px-3 py-1.5">
                <Icon name={item.icon as IconName} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="text-[0.625rem] font-semibold text-muted-foreground uppercase tracking-wider">{item.text}</span>
              </div>
              <Divider inset tone="raised" />
            </div>
          )
        }

        if (item.type === 'separator') {
          return <div key={item.id} style={style} className="flex items-center px-2"><Divider tone="raised" className="w-full" /></div>
        }

        if (item.type === 'model') {
          return (
            <div key={item.id} style={style} data-testid={`model-row-${item.model.id}`}>
              <VirtualModelRow
                model={item.model}
                provider={item.provider}
                isSelected={selectedModelName === item.model.name && selectedProviderName === item.provider.name}
                isFavorite={item.isFavorite}
                onToggleFavorite={() => toggleFavorite(item.model)}
                onSelect={() => handleSelectModel(item.model, item.provider)}
              />
            </div>
          )
        }

        if (item.type === 'balancer') {
          return (
            <div key={item.id} style={style}>
              <VirtualBalancerRow
                group={item.group}
                isSelected={item.isSelected}
                onSelect={() => handleSelectGroup(item.group)}
              />
            </div>
          )
        }

        if (item.type === 'clear') {
          return (
            <div key={item.id} style={style} data-testid="model-selector-clear">
              <div
                onClick={handleClear}
                className="text-xs flex items-center gap-2 px-4 py-1.5 rounded-lg cursor-pointer hover:bg-interactive-hover outline-none"
              >
                <span className="font-medium truncate flex-1 text-muted-foreground">{item.text}</span>
                {item.isSelected && <Icon name="check" className="h-3.5 w-3.5 text-primary shrink-0" />}
              </div>
            </div>
          )
        }

        return null
      })}
    </div>
  )

  /**
   * п.13: выбранная пара **вне allowlist проекта** (проект ограничили позже).
   *
   * Сервер уже мягко подменяет пару дефолтом проекта при ходе; UI объясняет
   * происходящее, а не молчит: иначе триггер показывал бы модель, которая не
   * применится. Признак считается только когда каталог проекта реально
   * загружен (иначе «не найдено» было бы враньём), и не применяется к
   * балансиру (там пара — результат резолва движка) и к паре агента (она
   * авторитетна: плашка «модель вне allowlist» считалась бы по паре сессии и
   * врала бы).
   */
  const projectModelUnavailable =
    !!projectId
    && catalogLoaded
    && !selectedGroupId
    && !agentModelView
    && !!selectedModelName
    && !catalogModels.some(
      (m) =>
        m.name === selectedModelName
        && (!selectedProviderName || m.provider === selectedProviderName),
    )
  const projectNotice = projectModelUnavailable ? (
    <div
      role="status"
      data-testid="model-selector-project-notice"
      className="min-w-0 break-words shrink-0 border-b border-border/60 bg-status-warning/10 px-2 py-1.5 text-[0.6875rem] text-status-warning"
    >
      {t('chat.modelControls.projectModelForbidden', {
        pair: `${selectedProviderName || '—'}/${selectedModelName}`,
      })}
    </div>
  ) : null
  /**
   * ADR-156: показ выбранного балансира в триггере.
   *
   * Основная подпись — имя группы (`groupLabel`). Вторичная — фактическая пара
   * резолва, если движок её уже записал, иначе «пара определится после первого
   * хода»: до первого хода пары физически нет, и показывать глобальную было бы
   * враньём.
   */
  const groupResolvedPair =
    sessionProviderSetting && sessionModelSetting
      ? `${sessionProviderSetting}/${sessionModelSetting}`
      : ''
  const groupCaption = selectedGroupId
    ? (groupResolvedPair || t('chat.modelControls.groupPairPending'))
    : ''
  const groupComposition = selectedGroup ? modelGroupComposition(selectedGroup) : ''
  /**
   * Основная подпись триггера: модель агента (пара авторитетна) → имя группы
   * (балансир) → видимое имя модели сессии.
   */
  const triggerLabel = agentModelView
    ? agentModelView.label
    : selectedGroupId
      ? groupLabel
      : (modelLabel || placeholder)
  /** Есть ли какое-то значение в триггере (для aria и пункта «не задано»). */
  const hasSelection = !!(modelLabel || selectedGroupId || agentModelView)
  /** Доступное имя триггера: явный `ariaLabel` важнее вычисленного. */
  const triggerAriaLabel = ariaLabel ?? (
    hasSelection
      ? triggerLabel
      : (placeholder !== '—' ? placeholder : t('chat.modelControls.searchModels'))
  )
  /**
   * Подсказка кнопки — через `title`: её показывает общий `TitleTooltipBridge`
   * (тот же вид, что у соседних кнопок тулбара). Многострочно: провайдер,
   * видимое имя модели, техническое имя (если отличается), размер контекстного
   * окна (если задан); у балансира — метка, статус пары и состав группы; у
   * модели агента — причина, агент и предупреждение об отказе пары.
   */
  const tooltipText = agentModelView
    ? agentModelView.text
    : selectedGroupId
      ? balancerTooltipText({
          label: groupLabel,
          badge: t('chat.modelControls.balancerBadge'),
          caption: groupCaption,
          compositionLabel: t('chat.modelControls.balancerComposition'),
          composition: groupComposition,
        })
      : modelTooltipText({
          providerName: currentProvider?.name ?? selectedProviderName,
          modelName: modelLabel,
          technicalName: selectedModelInfo ? modelTechnicalName(selectedModelInfo) : null,
          technicalLabel: t('chat.modelControls.technicalName'),
          contextWindow: selectedModelInfo?.context_window ?? null,
          contextLabel: t('rightPanel.stats.contextWindow'),
        })
  /** Строки для общего тултипа: модель — обычная, провайдер и окно — приглушённые. */
  const tooltipLines = JSON.stringify(
    agentModelView
      ? agentModelView.lines
      : selectedGroupId
        ? balancerTooltipLines({
            label: groupLabel,
            badge: t('chat.modelControls.balancerBadge'),
            caption: groupCaption,
            compositionLabel: t('chat.modelControls.balancerComposition'),
            composition: groupComposition,
          })
        : modelTooltipLines({
            providerName: currentProvider?.name ?? selectedProviderName,
            modelName: modelLabel,
            technicalName: selectedModelInfo ? modelTechnicalName(selectedModelInfo) : null,
            technicalLabel: t('chat.modelControls.technicalName'),
            contextWindow: selectedModelInfo?.context_window ?? null,
            contextLabel: t('rightPanel.stats.contextWindow'),
          }),
  )

  /** Содержимое триггера: одинаковое для дропдауна и мобильной панели. */
  const triggerInner = (
    <>
      {agentModelView ? (
        // Модель агента — не выбор человека: иконка фиксации (щит), а не логотип
        // провайдера (провайдер пары может быть не разрешён в каталоге).
        <Icon name="shield-keyhole" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      ) : selectedGroupId ? (
        // Балансир — не один провайдер: иконка группы, а не логотип провайдера.
        <Icon name="git-branch" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <ProviderIcon icon={currentProvider?.icon ?? ''} iconUrl={currentProvider?.icon_url} enabled={currentProvider?.enabled !== false} baseUrl={currentProvider?.url} size={14} className="text-muted-foreground shrink-0" />
      )}
      {(!isMobile || alwaysShowLabel) && (
        <>
          {!agentModelView && !selectedGroupId && alwaysShowLabel && currentProvider?.name && (
            <span className="min-w-0 max-w-[7.5rem] truncate text-xs text-muted-foreground">
              {currentProvider.name}
            </span>
          )}
          <span className="min-w-0 font-medium text-xs text-foreground whitespace-nowrap max-w-[12.5rem] truncate">
            {triggerLabel}
          </span>
          {groupCaption && !agentModelView && (
            <span
              data-testid="model-selector-group-caption"
              className="min-w-0 max-w-[9rem] truncate text-[0.6875rem] text-muted-foreground whitespace-nowrap"
            >
              {groupCaption}
            </span>
          )}
        </>
      )}
    </>
  )

  /**
   * Модель задана агентом — селектор **отключён**: дропдаун не открывается ни на
   * десктопе, ни на мобильном (иначе человек выбрал бы пару, которую движок
   * проигнорирует). Причина — в подсказке (`title` + строки для общего тултипа).
   * На мобильном — как у незафиксированной модели: только иконка провайдера
   * (`!isMobile || alwaysShowLabel` — то же правило, что у обычного триггера).
   */
  if (agentModelView) {
    return <AgentModelTrigger view={agentModelView} provider={agentProviderInfo} showLabel={!isMobile || alwaysShowLabel} triggerRef={triggerRef} />
  }

  /**
   * Кнопка выбора модели с подсказкой (наведение мышью): провайдер, название
   * модели и размер контекстного окна, если он известен. Каталог моделей грузится
   * лениво — при первом наведении карточка уже могла не быть загружена, поэтому
   * окно появится после первого открытия списка (отдельный запрос не гоняем).
   */
  const modelTrigger = (
    <DropdownMenu.Trigger asChild>
      <button
        ref={triggerRef}
        className="model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:opacity-50"
        aria-label={triggerAriaLabel}
        title={tooltipText || undefined}
        data-title-tip-lines={tooltipLines}
        data-testid={testId}
        disabled={disabled}
      >
        {triggerInner}
      </button>
    </DropdownMenu.Trigger>
  )

  /**
   * Мобильная зона (телефон/планшет, а также узкая центральная колонка —
   * `centralNarrow`): вместо Radix-поппера `side="top"` тот же список живёт в
   * общем мобильном листе (`MobileMenuSheet`): панель растёт **вверх от кнопки**
   * (зазор над кнопкой равен зазору под ней), ширина — на всю ширину поля ввода.
   * Осознанно и для `centralNarrow`: поппер шириной 380px в узком столбце
   * перекрывает поле ввода и уходит за верхний край, а лист ведёт себя
   * предсказуемо. Широкая десктопная колонка остаётся на дропдауне (ниже).
   */
  if (isMobile) {
    const triggerOpen = sheetTriggerOpenProps(open)
    // Переключение по `pointerdown` с подавлением парного `click`: `click` на
    // Android при скрытии клавиатуры мог не прийти, а после закрытия по
    // backdrop открывал список заново («моргание»).
    const triggerHandlers = sheetTriggerHandlers({
      open,
      onOpen: () => handleOpenChange(true),
      onClose: closeSheet,
    })
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className={`model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0 disabled:opacity-50 disabled:cursor-not-allowed${triggerOpen.className ? ` ${triggerOpen.className}` : ''}`}
          aria-label={triggerAriaLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          title={tooltipText || undefined}
          data-title-tip-lines={tooltipLines}
          data-testid={testId}
          disabled={disabled}
          // Маркер открытого листа: подсветка триггера читается программно.
          data-sheet-open={triggerOpen['data-sheet-open']}
          {...triggerHandlers}
        >
          {triggerInner}
        </button>
        <MobileMenuSheet
          open={open}
          onClose={closeSheet}
          anchorRef={triggerRef}
          ariaLabel={t('chat.modelControls.searchModels')}
          scrollRef={scrollContainerRef}
          header={
            <>
              {searchHeader}
              <Divider inset tone="raised" />
            </>
          }
        >
          {projectNotice}
          {listBody}
        </MobileMenuSheet>
      </>
    )
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={handleOpenChange}>
      {modelTrigger}

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side="top"
          sideOffset={triggerGap}
          className="w-[min(380px,calc(100vw-2rem))] p-0 flex flex-col min-h-0 overflow-hidden bg-popover text-popover-foreground rounded-xl ring-1 ring-foreground/10 shadow-lg z-50"
          style={{ maxHeight: 'var(--radix-dropdown-menu-content-available-height, min(800px, calc(100dvh - 12rem)))' }}
          align="end"
          alignOffset={-40}
          collisionPadding={8}
        >
          {searchHeader}

          <Divider inset tone="raised" />

          {projectNotice}

          <div className="relative flex flex-col flex-1 min-h-0 w-full max-h-[min(400px,calc(100dvh-12rem))]">
            <div
              ref={(el) => {
                scrollContainerRef.current = el
              }}
              className="overlay-scrollbar-target flex-1 min-h-0 w-full overflow-auto"
            >
              {listBody}
            </div>
            <OverlayScrollbar
              containerRef={scrollContainerRef as React.RefObject<HTMLElement>}
              minThumbSize={24}
              hideDelayMs={1000}
            />
          </div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

