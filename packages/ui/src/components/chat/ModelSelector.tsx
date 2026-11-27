import { useState, useMemo, useEffect, useRef, useCallback, memo } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useProvidersStore } from '@/stores/providersStore'
import { useChatStore } from '@/stores/chatStore'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { useUIStore } from '@/stores/useUIStore'
import { useComposerSelection } from '@/lib/composerSelection'
import { synthApi } from '@/lib/api/synthApi'
import { ProviderIcon } from '@/components/admin/ProviderIcon'
import { Icon } from '../icon/Icon'
import { isSelectableModel, selectableProvidersByName } from '@/lib/modelOptions'
import { OverlayScrollbar } from '../ui/OverlayScrollbar'
import { Divider } from '../ui/Divider'
import { SelectorSearchRow } from './SelectorSearchRow'
import { modelTooltipLines, modelTooltipText } from '@/lib/composerTooltips'
import {
  MobileMenuSheet,
  sheetTriggerHandlers,
  sheetTriggerOpenProps,
  useTriggerGap,
} from '../ui/MobileMenuSheet'
import type { ModelInfo, ProviderInfo } from '@/lib/api/synthApi'

type DropdownItem =
  | { type: 'empty'; text: string; id: string }
  | { type: 'label'; text: string; icon: string; id: string; isProvider?: boolean; collapsed?: boolean; providerUrl?: string }
  | { type: 'separator'; id: string }
  | { type: 'model'; model: ModelInfo; provider: ProviderInfo; isFavorite: boolean; id: string }

export function ModelSelector({ compact = false, sessionId, alwaysShowLabel = false }: { compact?: boolean; sessionId?: string; alwaysShowLabel?: boolean }) {
  const providers = useProvidersStore(s => s.providers)
  /**
   * Селектор чата работает по **полному каталогу** (`catalogModels`):
   * пагинация и серверный поиск не нужны — фильтрация локальная, поэтому
   * модель со «второй страницы» находится сразу. Каталог грузится лениво
   * при первом открытии дропдауна (`loadCatalogModels`), а не на монтировании.
   */
  const catalogModels = useProvidersStore(s => s.catalogModels)
  const catalogLoading = useProvidersStore(s => s.catalogLoading)
  const catalogLoaded = useProvidersStore(s => s.catalogLoaded)
  const loadCatalogModels = useProvidersStore(s => s.loadCatalogModels)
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
  // Пара — по единому правилу (`lib/composerSelection`): настройки сессии →
  // глобальный выбор (фоллбек для новой/незагруженной сессии).
  const composerSelection = useComposerSelection(sessionId)
  const selectedProviderName = composerSelection.provider ?? ''
  const selectedModelName = composerSelection.model ?? ''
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
  const isMobile = deviceType !== 'desktop' || centralNarrow
  const [searchQuery, setSearchQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [collapsedProviders, setCollapsedProviders] = useState<Set<string>>(new Set())

  const currentProvider = providers.find((p) => p.name === selectedProviderName)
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
    if (!catalogLoaded && !catalogLoading) void loadCatalogModels()
  }, [catalogLoaded, catalogLoading, loadCatalogModels])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next)
      if (next) requestCatalog()
    },
    [requestCatalog],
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

  const handleRefresh = async () => {
    await refreshCatalog()
    await loadCatalogModels()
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

  if (compact) {
    const compactModels = catalogModels.filter(selectable).slice(0, 10)
    return (
      <DropdownMenu.Root
        onOpenChange={(next) => {
          if (next) requestCatalog()
        }}
      >
        <DropdownMenu.Trigger asChild>
          <button className="model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0">
            <ProviderIcon icon={currentProvider?.icon ?? ''} baseUrl={currentProvider?.url} size={14} className="text-muted-foreground shrink-0" />
            <span className="font-medium text-foreground text-xs truncate">
              {selectedModelName || currentProvider?.model || '—'}
            </span>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            side="top"
            sideOffset={4}
            className="min-w-[12.5rem] p-1 bg-popover text-popover-foreground rounded-xl ring-1 ring-foreground/10 shadow-lg z-50"
            align="end"
            collisionPadding={8}
          >
            {compactModels.length === 0 ? (
              <div className="px-2 py-1.5 text-xs text-muted-foreground">
                {catalogLoading
                  ? t('chat.modelControls.loadingMore')
                  : modelsError && catalogModels.length === 0
                    ? modelsError
                    : t('chat.modelControls.noModelsFound')}
              </div>
            ) : compactModels.map((m) => {
              const p = providers.find((pv) => pv.name === m.provider)
              return (
              <DropdownMenu.Item
                key={`${m.provider}:${m.name}`}
                onClick={() => {
                  setSelectedProvider(m.provider)
                  setSelectedModel(m.name)
                }}
                className="text-xs flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer hover:bg-interactive-hover data-[highlighted]:bg-interactive-selection outline-none"
              >
                <ProviderIcon icon={p?.icon ?? ''} baseUrl={p?.url} size={14} className="text-muted-foreground shrink-0" />
                <span className="font-medium truncate flex-1">{m.name}</span>
                {selectedModelName === m.name && (
                  <Icon name="check" className="size-3.5 text-primary shrink-0" />
                )}
              </DropdownMenu.Item>
            )})}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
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
    // серверного поиска (id/имя/провайдер), но без задержки.
    return filteredModels.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q),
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
  }, [favoriteModels, recentModels, groupedByProvider, searchQuery, isFavorite, collapsedProviders, catalogLoading, catalogModels.length, modelsError, error, providers.length, t])

  /**
   * Смена модели/провайдера сессии (PATCH `settings`) + свежая занятость
   * контекста из ответа.
   *
   * ADR-119: после смены модели кэш занятости в записи сессии сбрасывается
   * (окно другое) и ответ несёт `context_usage`, посчитанный **по новой**
   * модели. Без применения этого значения индикатор ещё долго показывал бы
   * замер прежней модели против прежнего окна.
   */
  const patchSessionModel = useCallback(
    (providerName: string, modelName: string) => {
      if (!sessionId) return
      synthApi.updateSession(sessionId, {
        settings: { provider: providerName, model: modelName },
      })
        .then((updated) => {
          if (updated.context_usage) {
            useChatStore.getState().setContextUsage(sessionId, updated.context_usage)
          }
        })
        .catch(() => {})
    },
    [sessionId],
  )

  const handleSelectModel = useCallback(
    (model: ModelInfo, provider: ProviderInfo) => {
      setSelectedProvider(provider.name)
      setSelectedModel(model.name)
      patchSessionModel(provider.name, model.name)
      setOpen(false)
      setSearchQuery('')
    },
    [setSelectedProvider, setSelectedModel, patchSessionModel],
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
  const showResetModel =
    !!defaultModel
    && !(selectedProviderName === defaultModel.provider && selectedModelName === defaultModel.name)

  const handleResetModel = useCallback(() => {
    if (!defaultModel) return
    setSelectedProvider(defaultModel.provider)
    setSelectedModel(defaultModel.name)
    patchSessionModel(defaultModel.provider, defaultModel.name)
    // Выбор сделан — список закрывается, как при выборе пункта (и как у агента):
    // на мобильном лист иначе остаётся открытым, хотя сброс уже выполнен.
    setOpen(false)
    setSearchQuery('')
  }, [defaultModel, setSelectedProvider, setSelectedModel, patchSessionModel])

  /**
   * Строка поиска — общая для селекторов композера (`SelectorSearchRow`):
   * иконка, поле и группа кнопок справа. Набор действий у модели шире:
   * наверх, обновить, сброс на модель по умолчанию, свернуть/развернуть.
   */
  const searchHeader = (
    <div className="p-2">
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
                icon: 'arrow-go-back',
                title: t('chat.modelControls.resetModelToDefault'),
                testId: 'models-reset-default',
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
          const iconName = item.icon as string
          if (item.isProvider) {
            return (
              <div key={item.id} style={style} className="flex flex-col">
                <div
                  onClick={() => toggleCollapse(item.text)}
                  className="flex flex-1 items-center gap-2 px-2 py-1.5 cursor-pointer hover:bg-interactive-hover rounded-none"
                >
                  <ProviderIcon icon={item.icon} baseUrl={item.providerUrl} size={16} />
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
                <Icon name={iconName as 'star-fill' | 'time'} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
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
            <div key={item.id} style={style}>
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

        return null
      })}
    </div>
  )

  /**
   * Данные для подсказки кнопки выбора модели. Каталог грузится лениво при
   * открытии списка, поэтому до первой загрузки размер контекста неизвестен —
   * запрос ради тултипа не дёргаем.
   */
  const selectedModelInfo = useMemo(
    () => catalogModels.find((m) => m.provider === selectedProviderName && m.name === selectedModelName) ?? null,
    [catalogModels, selectedProviderName, selectedModelName],
  )
  const modelLabel = selectedModelName || currentProvider?.model || ''
  /**
   * Подсказка кнопки — через `title`: её показывает общий `TitleTooltipBridge`
   * (тот же вид, что у соседних кнопок тулбара). Многострочно: провайдер,
   * модель, размер контекстного окна (если задан).
   */
  const tooltipText = modelTooltipText({
    providerName: currentProvider?.name ?? selectedProviderName,
    modelName: modelLabel,
    contextWindow: selectedModelInfo?.context_window ?? null,
    contextLabel: t('rightPanel.stats.contextWindow'),
  })
  /** Строки для общего тултипа: модель — обычная, провайдер и окно — приглушённые. */
  const tooltipLines = JSON.stringify(
    modelTooltipLines({
      providerName: currentProvider?.name ?? selectedProviderName,
      modelName: modelLabel,
      contextWindow: selectedModelInfo?.context_window ?? null,
      contextLabel: t('rightPanel.stats.contextWindow'),
    }),
  )

  /** Содержимое триггера: одинаковое для дропдауна и мобильной панели. */
  const triggerInner = (
    <>
      <ProviderIcon icon={currentProvider?.icon ?? ''} baseUrl={currentProvider?.url} size={14} className="text-muted-foreground shrink-0" />
      {(!isMobile || alwaysShowLabel) && (
        <>
          {alwaysShowLabel && currentProvider?.name && (
            <span className="min-w-0 max-w-[7.5rem] truncate text-xs text-muted-foreground">
              {currentProvider.name}
            </span>
          )}
          <span className="min-w-0 font-medium text-xs text-foreground whitespace-nowrap max-w-[12.5rem] truncate">
            {selectedModelName || currentProvider?.model || '—'}
          </span>
        </>
      )}
    </>
  )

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
        className="model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0"
        aria-label={selectedModelName || currentProvider?.model || t('chat.modelControls.searchModels')}
        title={tooltipText || undefined}
        data-title-tip-lines={tooltipLines}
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
          className={`model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0${triggerOpen.className ? ` ${triggerOpen.className}` : ''}`}
          aria-label={selectedModelName || currentProvider?.model || t('chat.modelControls.searchModels')}
          aria-haspopup="menu"
          aria-expanded={open}
          title={tooltipText || undefined}
          data-title-tip-lines={tooltipLines}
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
          className="w-[min(380px,calc(100vw-2rem))] p-0 flex flex-col bg-popover text-popover-foreground rounded-xl ring-1 ring-foreground/10 shadow-lg z-50"
          align="end"
          alignOffset={-40}
          collisionPadding={8}
        >
          {searchHeader}

          <Divider inset tone="raised" />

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

interface ModelRowProps {
  model: ModelInfo
  provider: ProviderInfo
  isSelected: boolean
  isFavorite: boolean
  onToggleFavorite: () => void
  onSelect: () => void
}

const VirtualModelRow = memo(function VirtualModelRow({
  model,
  provider,
  isSelected,
  isFavorite,
  onToggleFavorite,
  onSelect,
}: ModelRowProps) {
  const { t } = useI18n()
  const favoriteLabel = isFavorite
    ? t('chat.modelControls.removeFromFavorites')
    : t('chat.modelControls.addToFavorites')
  return (
    <div
      onClick={onSelect}
      className="text-xs group flex items-center gap-2 pl-4 pr-2 py-1.5 rounded-lg cursor-pointer hover:bg-interactive-hover outline-none"
    >
      <ProviderIcon icon={provider.icon || ''} baseUrl={provider.url} size={14} className="text-muted-foreground shrink-0" />
      <span className="font-medium truncate flex-1">{model.name}</span>
      {isSelected && <Icon name="check" className="h-3.5 w-3.5 text-primary shrink-0" />}
      {model.context_window != null && model.context_window > 0 && (
        <span className="text-[0.625rem] text-muted-foreground shrink-0">{model.context_window}</span>
      )}
      <button
        onClick={(e) => {
          e.stopPropagation()
          onToggleFavorite()
        }}
        aria-label={favoriteLabel}
        title={favoriteLabel}
        className={`shrink-0 p-0.5 hover:text-primary transition-opacity ${
          isFavorite ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
        }`}
      >
        <Icon
          name={isFavorite ? 'star-fill' : 'star'}
          className={`h-3 w-3 ${isFavorite ? 'text-primary' : 'text-muted-foreground'}`}
        />
      </button>
    </div>
  )
})
