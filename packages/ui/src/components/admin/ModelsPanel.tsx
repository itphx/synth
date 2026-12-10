import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  synthApi,
  MAX_BULK_MODELS,
  MODEL_ACCESS_ROLES,
  emptyModelAccessDraft,
  mergeModelGroups,
  modelAccessBody,
  modelAccessDraftOf,
  modelAccessKey,
  modelAccessSummaryOf,
  type BulkModelUpdateSkip,
  type DefaultModelPair,
  type ModelAccessDraft,
  type ModelGroup,
  type ModelFetchErrorDetail,
  type ModelInUseRef,
  type ModelInfo,
  type ModelUpdatePatch,
  type ModelsQuery,
} from '@/lib/api/synthApi'
import { CURRENCY_OPTIONS, currencySymbol, formatMoney, type Currency } from '@/lib/currency'
import { selectHasFeature, useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { useGroupsCatalog } from '@/hooks/useGroupsCatalog'
import { useUsersDirectory } from '@/hooks/useUsersDirectory'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { Icon } from '@/components/icon/Icon'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { confirm } from '@/lib/confirm'
import { SelectContent, SelectItem } from '@/components/ui/select'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Button } from '../ui/button'
import { ProviderIcon } from './ProviderIcon'
import { CurrencyPicker } from './CurrencyPicker'
import { useProvidersStore } from '@/stores/providersStore'
import {
  FieldTooltip,
  MultiSelectField,
  NumberField,
  SegmentedControl,
  SettingsActions,
  SettingsPanel,
  SettingsSection,
  SelectField,
  TextArea,
  TextField,
  ToggleField,
} from '../ui/settings'
import { CompatibilityFields } from './CompatibilityFields'
import {
  buildCompatibilityPayload,
  draftFromCompatibility,
  emptyCompatibilityDraft,
  isCompatibilitySaved,
  type CompatibilityDraft,
} from '@/lib/api/compatibility'

type EditingPrices = Record<string, {
  inputPrice: string
  outputPrice: string
  cacheReadPrice: string
  cacheWritePrice: string
}>

/** Группа крупнее порога стартует свёрнутой — не строим тысячи строк DOM сразу. */
const LARGE_GROUP_THRESHOLD = 50

/** Модальности входа модели — фильтр каталога (ADR-115). */
const MODEL_MODALITIES = ['text', 'image', 'pdf', 'audio', 'video'] as const

/**
 * Оценки высоты строк виртуального списка (px) — до замера ResizeObserver'ом.
 * На телефоне строка модели — карточка (название / контекст+вкл / цены),
 * поэтому она заметно выше табличной строки.
 */
const MODEL_ROW_HEIGHT = 33
const PHONE_MODEL_ROW_HEIGHT = 168
const GROUP_ROW_HEIGHT = 48
const PHONE_GROUP_ROW_HEIGHT = 64
const SPACER_ROW_HEIGHT = 8

type ProviderGroup = ModelGroup['provider']

/**
 * Ссылки на модель из `409 MODEL_IN_USE` (`error.details.refs`) или `null`,
 * если отказ другой: только по машинному коду `code`, а не по тексту сообщения.
 */
function modelInUseRefs(err: unknown): ModelInUseRef[] | null {
  const e = err as { code?: unknown; details?: unknown } | null
  if (e?.code !== 'MODEL_IN_USE') return null
  const raw = (e.details as { refs?: unknown } | undefined)?.refs
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (r): r is ModelInUseRef =>
      !!r &&
      typeof r === 'object' &&
      typeof (r as { kind?: unknown }).kind === 'string' &&
      typeof (r as { id?: unknown }).id === 'string',
  )
}

/** Подпись модели для человека: отображаемое имя, иначе идентификатор. */
function modelTitle(model: ModelInfo): string {
  const display = (model.displayName ?? '').trim()
  return display === '' ? model.name : display
}

/** Плоский список для виртуализации: заголовок группы / строка модели / отступ. */
type ModelListItem =
  | { kind: 'group'; key: string; provider: ProviderGroup; shown: number; total: number; collapsed: boolean }
  | { kind: 'model'; key: string; model: ModelInfo; provider: ProviderGroup }
  | { kind: 'spacer'; key: string }

/** Вариант мульти-выбора (пользователь/группа) для секции «Доступ». */
interface AccessOption {
  value: string
  label: string
}

interface ModelAccessFieldsProps {
  draft: ModelAccessDraft
  onChange: (next: ModelAccessDraft) => void
  /** Префикс `data-testid`: `<prefix>-allow-role-USER`, `<prefix>-user-input`. */
  testIdPrefix: string
  /** Каталог пользователей + уже выбранные id вне загруженной страницы. */
  userOptions: AccessOption[]
  /** Каталог групп + уже выбранные имена вне загруженной страницы. */
  groupOptions: AccessOption[]
  /** Каталог недоступен/пуст — id добавляется вводом с Enter. */
  usersFallback: boolean
  groupsFallback: boolean
  usersLoadFailed: boolean
  groupsLoadFailed: boolean
}

/**
 * Секция ACL модели (кому она доступна) — одна на форму модели и на диалог
 * массового редактирования, чтобы правила читались одинаково.
 *
 * «Пусто» = ограничения по этой оси нет. Роли — чипы из фиксированного набора
 * (`MODEL_ACCESS_ROLES`, кит `MultiSelectField`); пользователи и группы —
 * чипы из каталога инстанса, а когда каталога нет (standalone, ошибка, пустая
 * страница) — поле ввода id с добавлением по Enter: выбирать иначе нечего.
 */
function ModelAccessFields({
  draft,
  onChange,
  testIdPrefix,
  userOptions,
  groupOptions,
  usersFallback,
  groupsFallback,
  usersLoadFailed,
  groupsLoadFailed,
}: ModelAccessFieldsProps) {
  const { t } = useI18n()
  const [userInput, setUserInput] = useState('')
  const [groupInput, setGroupInput] = useState('')

  const roleOptions = MODEL_ACCESS_ROLES.map((role) => ({
    value: role as string,
    label: t(`admin.models.access.role.${role}`),
  }))

  const addEntry = (field: 'allowUsers' | 'allowGroups', raw: string) => {
    const value = raw.trim()
    if (value === '' || draft[field].includes(value)) return
    onChange({ ...draft, [field]: [...draft[field], value] })
  }

  /** Enter в поле id — добавление в список (форма не отправляется). */
  const handleEnter = (
    field: 'allowUsers' | 'allowGroups',
    raw: string,
    clear: (value: string) => void,
  ) => (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    addEntry(field, raw)
    clear('')
  }

  return (
    <div className="flex flex-col gap-3 min-w-0" data-testid={testIdPrefix}>
      {/* Семантика ACL словами — иначе «пусто» читается как «никому». */}
      <p className="text-xs text-muted-foreground min-w-0 break-words">
        {t('admin.models.access.hint')}
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <MultiSelectField
          label={t('admin.models.access.allowRoles')}
          values={draft.allowRoles}
          options={roleOptions}
          onChange={(next) => onChange({ ...draft, allowRoles: next })}
          testIdPrefix={`${testIdPrefix}-allow-role`}
          emptyText={t('admin.models.access.anyRole')}
        />
        <MultiSelectField
          label={t('admin.models.access.denyRoles')}
          values={draft.denyRoles}
          options={roleOptions}
          onChange={(next) => onChange({ ...draft, denyRoles: next })}
          testIdPrefix={`${testIdPrefix}-deny-role`}
          emptyText={t('admin.models.access.nothingDenied')}
        />
      </div>

      <MultiSelectField
        label={t('admin.models.access.users')}
        tooltip={t('settings.help.models.accessUsers')}
        values={draft.allowUsers}
        options={userOptions}
        onChange={(next) => onChange({ ...draft, allowUsers: next })}
        testIdPrefix={`${testIdPrefix}-user`}
        emptyText={t('admin.models.access.usersEmpty')}
      />
      {usersLoadFailed && (
        <p
          className="text-[0.625rem] text-muted-foreground"
          data-testid={`${testIdPrefix}-users-error`}
        >
          {t('admin.models.access.usersLoadError')}
        </p>
      )}
      {usersFallback && (
        <TextField
          label={t('admin.models.access.addUser')}
          tooltip={t('settings.help.models.accessUsers')}
          value={userInput}
          onChange={(e) => setUserInput(e.target.value)}
          onKeyDown={handleEnter('allowUsers', userInput, setUserInput)}
          placeholder={t('admin.models.access.userIdPlaceholder')}
          mono
          data-testid={`${testIdPrefix}-user-input`}
        />
      )}

      <MultiSelectField
        label={t('admin.models.access.groups')}
        tooltip={t('settings.help.models.accessGroups')}
        values={draft.allowGroups}
        options={groupOptions}
        onChange={(next) => onChange({ ...draft, allowGroups: next })}
        testIdPrefix={`${testIdPrefix}-group`}
        emptyText={t('admin.models.access.groupsEmpty')}
      />
      {groupsLoadFailed && (
        <p
          className="text-[0.625rem] text-muted-foreground"
          data-testid={`${testIdPrefix}-groups-error`}
        >
          {t('admin.models.access.groupsLoadError')}
        </p>
      )}
      {groupsFallback && (
        <TextField
          label={t('admin.models.access.addGroup')}
          tooltip={t('settings.help.models.accessGroups')}
          value={groupInput}
          onChange={(e) => setGroupInput(e.target.value)}
          onKeyDown={handleEnter('allowGroups', groupInput, setGroupInput)}
          placeholder={t('admin.models.access.groupIdPlaceholder')}
          mono
          data-testid={`${testIdPrefix}-group-input`}
        />
      )}
    </div>
  )
}

/**
 * Опции мульти-выбора из каталога: выбранные значения, которых нет на
 * загруженной странице, **добавляются** своими id — иначе чип не отрисовался
 * бы, а `MultiSelectField` при переключении выбросил бы значение из набора.
 */
function accessOptions(
  catalog: Array<{ value: string; label: string }>,
  selected: string[],
): AccessOption[] {
  const options = [...catalog]
  const known = new Set(options.map((option) => option.value))
  for (const value of selected) {
    if (known.has(value)) continue
    known.add(value)
    options.push({ value, label: value })
  }
  return options
}

export const ModelsPanel = () => {
  const { t, locale } = useI18n()
  // Телефон (≤768px): таблица моделей не помещается в ширину панели, поэтому
  // строка перестраивается в карточку (ADR-044). Планшет и десктоп —
  // без изменений: те же колонки, тот же порядок, те же ширины.
  const { deviceType } = useDevice()
  const isPhone = deviceType === 'phone'
  // Кэш стора: если модели уже загружены где-то в приложении — показываем сразу,
  // без скелетона, и обновляем в фоне.
  const cachedGroups = useProvidersStore((s) => s.modelGroups)
  const providersList = useProvidersStore((s) => s.providers)
  const allProviders = useMemo(() => providersList.map((p) => p.name), [providersList])
  const [groups, setGroups] = useState<ModelGroup[]>(cachedGroups)
  const [loading, setLoading] = useState(cachedGroups.length === 0)
  const [loadingMore, setLoadingMore] = useState(false)
  // Каталог постраничный: поиск и фильтры — на сервере, в UI держим только
  // страницу (несколько тысяч моделей грузить нельзя).
  const [total, setTotal] = useState(0)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [filterProvider, setFilterProvider] = useState('')
  const [filterModality, setFilterModality] = useState('')
  const [onlyEnabled, setOnlyEnabled] = useState(false)
  const [search, setSearch] = useState('')
  // Последний применённый запрос каталога — для «Показать ещё».
  const queryRef = useRef<ModelsQuery>({})
  const [fetching, setFetching] = useState<string | null>(null)
  const [fetchMsg, setFetchMsg] = useState('')
  const [fetchError, setFetchError] = useState('')
  // Свёрнутость считается прямо в рендере: крупные группы свёрнуты по умолчанию
  // с первого кадра (без эффекта-инициализации), маленькие — раскрыты.
  // `expandedGroups` — явно раскрытые пользователем/фильтром,
  // `collapsedGroups` — явно свёрнутые (для маленьких групп).
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  // Список моделей — виртуализированный. Скролл-контейнер — тело панели
  // настроек (ADR-072: один вертикальный скролл), поэтому у таблицы нет
  // собственного `overflow`/`max-h`.
  const tableRef = useRef<HTMLDivElement>(null)
  const virtualListRef = useRef<HTMLDivElement>(null)
  // Скролл-контейнер панели (тело) — его отдаёт `SettingsPanel` через проп.
  const scrollRef = useRef<HTMLElement | null>(null)
  // Смещение виртуального списка относительно тела панели: строки позиционируются
  // от его начала, а не от начала скролл-контейнера.
  const [scrollMargin, setScrollMargin] = useState(0)
  const [defaultModel, setDefaultModel] = useState<DefaultModelPair | null>(null)
  const [defaultsPair, setDefaultsPair] = useState<DefaultModelPair | null>(null)
  const [isOverridden, setIsOverridden] = useState(false)
  const [defaultSaving, setDefaultSaving] = useState(false)
  const [defaultError, setDefaultError] = useState('')
  const [editingPrices, setEditingPrices] = useState<EditingPrices>({})
  const [showAddForm, setShowAddForm] = useState(false)
  const [addProvider, setAddProvider] = useState('')
  const [addName, setAddName] = useState('')
  const [addDisplayName, setAddDisplayName] = useState('')
  const [addDescription, setAddDescription] = useState('')
  const [addCtx, setAddCtx] = useState('')
  const [addInPrice, setAddInPrice] = useState('')
  const [addOutPrice, setAddOutPrice] = useState('')
  const [addSaving, setAddSaving] = useState(false)
  const [addError, setAddError] = useState('')
  // Редактируемая модель (null — форма создаёт новую). Форма одна: при
  // редактировании она предзаполняется, provider/name блокируются.
  const [editingModel, setEditingModel] = useState<ModelInfo | null>(null)
  // Слой совместимости: черновик контролов + признак «уже сохранены параметры»
  // (различает «не отправлять поле» и явный сброс `compatibility: null`).
  const [compatibility, setCompatibility] = useState<CompatibilityDraft>(emptyCompatibilityDraft)
  const [hadCompatibility, setHadCompatibility] = useState(false)
  // ACL модели: черновик секции «Доступ» (четыре списка; пустой = доступна всем).
  const [accessDraft, setAccessDraft] = useState<ModelAccessDraft>(() => emptyModelAccessDraft())
  // Выбор строк для массового редактирования (id, порядок выбора сохраняется).
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  // Массовое редактирование: диалог, режим («только доступ» / «выбранные поля»),
  // черновик ACL диалога, выбранные `enabled`/`currency` и состояние запроса.
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkMode, setBulkMode] = useState<'access' | 'fields'>('access')
  const [bulkAccess, setBulkAccess] = useState<ModelAccessDraft>(() => emptyModelAccessDraft())
  const [bulkEnabled, setBulkEnabled] = useState<'' | 'on' | 'off'>('')
  const [bulkCurrency, setBulkCurrency] = useState('')
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkResult, setBulkResult] = useState<{ updated: number; skipped: BulkModelUpdateSkip[] } | null>(null)
  const [bulkError, setBulkError] = useState('')
  // Якорь Shift-клика: диапазон выделяется по видимому порядку строк.
  const selectAnchorRef = useRef<number | null>(null)
  // Удаление: `deletingId` — на какой модели висит запрос (спиннер + блокировка
  // повтора), `deleteError` — видимый в панели отказ (не тост-однодневка).
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const debounceTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())

  // Каталоги для ACL (пользователи/группы) — по признаку `features.users`
  // от сервера: в standalone этих эндпоинтов нет, тогда id вводится вручную.
  const hasUsersFeature = useInstanceCapabilitiesStore(selectHasFeature('users'))
  const accessCatalogsNeeded = showAddForm || bulkOpen
  useEffect(() => {
    if (!accessCatalogsNeeded) return
    void useInstanceCapabilitiesStore.getState().load()
  }, [accessCatalogsNeeded])
  const usersDirectory = useUsersDirectory(accessCatalogsNeeded && hasUsersFeature)
  const groupsCatalog = useGroupsCatalog(accessCatalogsNeeded && hasUsersFeature)

  const loadDefault = useCallback(async () => {
    try {
      // Старое ядро без пары default-model не должно ломать панель моделей.
      const info = await synthApi.getDefaultModel().catch(() => null)
      if (!info) return
      setDefaultModel(info.defaultModel ?? null)
      setDefaultsPair(info.defaults ?? null)
      setIsOverridden(info.isOverridden)
    } catch {
      /* дефолтная пара не критична для списка */
    }
  }, [])

  /** Загрузка страницы каталога (поиск/фильтры — на сервере). */
  const load = useCallback(async (query: ModelsQuery = {}) => {
    // Данные уже в сторе — не закрываем панель скелетоном, обновляем в фоне.
    if (useProvidersStore.getState().modelGroups.length === 0) setLoading(true)
    try {
      const { groups: nextGroups, page } = await synthApi.getModelGroups(query)
      setGroups(nextGroups)
      setTotal(page.total)
      setNextOffset(page.next_offset)
      // Выбор переживает перечитывание по id: снимаем только те модели, которых
      // в каталоге больше нет (удалили в другом клиенте/тулом из чата).
      const known = new Set(nextGroups.flatMap((g) => g.models.map((m) => m.id)))
      setSelectedIds((prev) => {
        if (prev.length === 0) return prev
        const next = prev.filter((id) => known.has(id))
        return next.length === prev.length ? prev : next
      })
      // Список — страница каталога: выбор модели по нему не проверяем.
      useProvidersStore.getState().applyModelGroups(nextGroups, { authoritative: false })
    } finally {
      setLoading(false)
    }
  }, [])

  /** Догрузка следующей страницы каталога («Показать ещё»). */
  const loadMore = useCallback(async () => {
    if (nextOffset === null || loadingMore) return
    setLoadingMore(true)
    try {
      const { groups: more, page } = await synthApi.getModelGroups({
        ...queryRef.current,
        offset: nextOffset,
      })
      const merged = mergeModelGroups(groups, more)
      setGroups(merged)
      setNextOffset(page.next_offset)
      useProvidersStore.getState().applyModelGroups(merged, { authoritative: false })
    } catch {
      /* страница не загрузилась — курсор остаётся прежним */
    } finally {
      setLoadingMore(false)
    }
  }, [groups, nextOffset, loadingMore])

  /**
   * Автоподгрузка страниц при скролле: sentinel в конце списка пересекается с
   * телом панели (`scrollRef` — единственный скролл, ADR-072) → грузим следующую
   * страницу. Кнопки «Показать ещё» больше нет.
   */
  const loadMoreRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (nextOffset === null || loadingMore || loading) return
    // Старые браузеры/jsdom без IntersectionObserver — просто без автоподгрузки.
    if (typeof IntersectionObserver === 'undefined') return
    const root = scrollRef.current
    const target = loadMoreRef.current
    if (!root || !target) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore()
      },
      { root, rootMargin: '600px 0px' },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [loadMore, nextOffset, loading, loadingMore])

  /** Текущий запрос каталога: поиск + фильтры (уходят на сервер). */
  const buildQuery = useCallback((): ModelsQuery => {
    const term = search.trim()
    return {
      ...(term ? { search: term } : {}),
      ...(filterProvider ? { provider: filterProvider } : {}),
      ...(filterModality ? { modality: filterModality } : {}),
      ...(onlyEnabled ? { enabled: true } : {}),
    }
  }, [search, filterProvider, filterModality, onlyEnabled])

  // Список провайдеров — для фильтра (в каталоге моделей он неполный).
  useEffect(() => {
    if (useProvidersStore.getState().providers.length === 0) {
      void useProvidersStore.getState().loadProviders()
    }
  }, [])

  useEffect(() => { void loadDefault() }, [loadDefault])

  /**
   * Каталог изменился на сервере (событие шины `models.updated`): модель
   * добавлена/удалена/сделана дефолтной в другом клиенте или тулом из чата.
   * Перечитываем свою страницу и дефолтную пару — но только на **изменение**
   * счётчика: первый рендер уже грузит данные своими эффектами выше (иначе
   * был бы двойной запрос), а черновики форм не трогаем (это отдельный
   * `useState`, перезагрузка списка его не сбрасывает).
   */
  const catalogRevision = useProvidersStore((s) => s.revision)
  const catalogRevisionRef = useRef(catalogRevision)
  useEffect(() => {
    if (catalogRevisionRef.current === catalogRevision) return
    catalogRevisionRef.current = catalogRevision
    void load(queryRef.current)
    void loadDefault()
  }, [catalogRevision, load, loadDefault])

  // Поиск/фильтры → новая страница каталога. Поиск — с задержкой, чтобы не
  // дёргать сервер на каждое нажатие.
  useEffect(() => {
    const query = buildQuery()
    queryRef.current = query
    // Новый запрос — своя первая страница: старый курсор не должен догружать
    // «следующую» страницу прежней выборки, пока ответ ещё не пришёл.
    setNextOffset(null)
    const timer = setTimeout(() => { void load(query) }, search.trim() ? 300 : 0)
    return () => clearTimeout(timer)
  }, [buildQuery, load, search])

  // Debounce-таймеры сохранения цен: чистим при размонтировании, чтобы
  // отложенный колбэк не дёрнул setState/API после ухода панели.
  useEffect(() => {
    const timers = debounceTimers.current
    return () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  /**
   * Причина отказа синхронизации словами: машинный код `kind` (иначе — как есть),
   * HTTP-статус и очищенное бэкендом сообщение провайдера.
   */
  const describeFetchError = (detail: ModelFetchErrorDetail): string => {
    const kindKey = `admin.models.fetchErrorKind.${detail.kind}`
    const kind = t(kindKey)
    const label = kind === kindKey ? detail.kind : kind
    const status = detail.status !== undefined ? ` (HTTP ${detail.status})` : ''
    return `${detail.provider}: ${label}${status} — ${detail.message}`
  }

  const handleFetch = async (providerName?: string) => {
    setFetching(providerName || 'all')
    setFetchMsg('')
    setFetchError('')
    try {
      const data = await synthApi.fetchModels(providerName)
      const parts = [t('admin.models.syncResult', { fetched: data.fetched })]
      if (data.new > 0) parts.push(t('admin.models.newModels', { count: data.new }))
      if (data.enriched > 0) parts.push(t('admin.models.enriched', { count: data.enriched }))
      if (data.priced) parts.push(t('admin.models.priced', { count: data.priced }))
      if (data.limited) parts.push(t('admin.models.limited', { count: data.limited }))
      // Модели, удалённые вручную, синхронизация не воссоздаёт (tombstone):
      // без этой строки «синхронизировано N» выглядело бы полным успехом.
      if (data.skipped_removed) {
        parts.push(t('admin.models.skippedRemoved', { count: data.skipped_removed }))
      }
      setFetchMsg(parts.join(', '))
      // Причины отказа по провайдерам — машинным кодом, если сервер его отдал
      // (`error_details`); строковый `errors[]` — фоллбек старого ядра.
      const details = data.error_details ?? []
      if (details.length > 0) {
        setFetchError(details.map((detail) => describeFetchError(detail)).join('; '))
      } else if (data.errors?.length) {
        setFetchError(data.errors.join('; '))
      }
      await load(queryRef.current)
    } catch (err) {
        setFetchError(err instanceof Error ? err.message : t('admin.models.syncError'))
    } finally {
      setFetching(null)
    }
  }

  const saveModel = async (modelId: string, updates: Partial<ModelInfo>) => {
    try {
      await synthApi.saveModel({ id: modelId, ...updates })
    } catch { /* ignore */ }
  }

  const toggleEnabled = async (model: ModelInfo) => {
    // Оптимистичное обновление
    const nextGroups = groups.map((g) => ({
      ...g,
      models: g.models.map((m) => (m.id === model.id ? { ...m, enabled: !m.enabled } : m)),
    }))
    setGroups(nextGroups)
    // Селекторы (чат/настройки/роутинг) живут на сторе — обновляем их сразу.
    // Список — страница каталога: выбор модели по нему не проверяем.
    useProvidersStore.getState().applyModelGroups(nextGroups, { authoritative: false })
    await saveModel(model.id, { enabled: !model.enabled } as ModelInfo)
  }

  const setCurrency = async (model: ModelInfo, currency: Currency) => {
    // Оптимистичное обновление
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        models: g.models.map((m) => (m.id === model.id ? { ...m, currency } : m)),
      }))
    )
    await saveModel(model.id, { currency })
  }

  /** Задать пару «провайдер + модель» уровня инстанса (дефолт новых сессий). */
  const saveDefaultPair = async (next: DefaultModelPair) => {
    const prevPair = defaultModel
    const prevOverridden = isOverridden
    // Оптимистично: звёздочка/пушпин и селекты переключаются сразу.
    setDefaultModel(next)
    setIsOverridden(true)
    setDefaultError('')
    setDefaultSaving(true)
    try {
      await synthApi.setDefaultModel(next)
      await load(queryRef.current)
    } catch (err) {
      setDefaultModel(prevPair)
      setIsOverridden(prevOverridden)
      setDefaultError(err instanceof Error ? err.message : t('admin.models.saveDefaultError'))
    } finally {
      setDefaultSaving(false)
    }
  }

  const enabledModelsOf = (providerName: string): ModelInfo[] =>
    (groups.find((g) => g.provider.name === providerName)?.models ?? []).filter((m) => m.enabled)

  /**
   * Модели провайдера для селекта «модель по умолчанию». Каталог постраничный,
   * поэтому модели нужного провайдера могут не попасть в загруженную страницу —
   * берём их отдельным запросом (только включённые).
   */
  const [pairProviderModels, setPairProviderModels] = useState<ModelInfo[]>([])

  useEffect(() => {
    const provider = defaultModel?.provider || defaultsPair?.provider || ''
    if (!provider) {
      setPairProviderModels([])
      return
    }
    let cancelled = false
    synthApi
      .getModelGroups({ provider, enabled: true, limit: 100 })
      .then(({ page }) => {
        if (!cancelled) setPairProviderModels(page.models)
      })
      .catch(() => {
        if (!cancelled) setPairProviderModels([])
      })
    return () => { cancelled = true }
  }, [defaultModel?.provider, defaultsPair?.provider])

  const handleDefaultProviderChange = async (providerName: string) => {
    // У провайдера нет включённых моделей — сохранять нечего, просто показываем выбор.
    setDefaultModel(providerName ? { provider: providerName, model: '' } : null)
    if (!providerName) return
    try {
      const { page } = await synthApi.getModelGroups({
        provider: providerName,
        enabled: true,
        limit: 100,
      })
      const first = page.models[0]
      if (!first) return
      await saveDefaultPair({ provider: providerName, model: first.name })
    } catch {
      /* провайдер без моделей — выбор остаётся пустым */
    }
  }

  const handleDefaultModelChange = async (modelName: string) => {
    const provider =
      defaultModel?.provider || defaultsPair?.provider || groups[0]?.provider.name || ''
    if (!provider || !modelName) return
    await saveDefaultPair({ provider, model: modelName })
  }

  const handleResetDefaultModel = async () => {
    setDefaultSaving(true)
    setDefaultError('')
    try {
      const res = await synthApi.resetDefaultModel()
      setDefaultModel(res.defaultModel ?? null)
      setDefaultsPair(res.defaults ?? null)
      setIsOverridden(res.isOverridden ?? false)
      await load(queryRef.current)
    } catch (err) {
      setDefaultError(err instanceof Error ? err.message : t('admin.models.saveDefaultError'))
    } finally {
      setDefaultSaving(false)
    }
  }

  const setAsDefault = async (model: ModelInfo) => {
    // Выключенную модель нельзя назначить по умолчанию: новая сессия получила бы
    // недоступную модель. UI-кнопка тоже disabled — это защита от вызова не из UI.
    if (!model.enabled) return
    const prevPair = defaultModel
    const prevOverridden = isOverridden
    // Оптимистичное обновление
    setDefaultModel({ provider: model.provider, model: model.name })
    setIsOverridden(true)
    setDefaultError('')
    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        models: g.models.map((m) => ({ ...m, isDefault: m.id === model.id })),
      }))
    )
    try {
      await synthApi.setDefaultModel({ provider: model.provider, model: model.name })
      await load(queryRef.current)
    } catch (err) {
      setDefaultModel(prevPair)
      setIsOverridden(prevOverridden)
      setDefaultError(err instanceof Error ? err.message : t('admin.models.saveDefaultError'))
      await load(queryRef.current)
    }
  }

  const startEditPrice = (model: ModelInfo) => {
    setEditingPrices((prev) => ({
      ...prev,
      [model.id]: {
        inputPrice: String(model.input_price ?? ''),
        outputPrice: String(model.output_price ?? ''),
        cacheReadPrice: String(model.cache_read_price ?? ''),
        cacheWritePrice: String(model.cache_write_price ?? ''),
      },
    }))
  }

  const updatePriceField = (modelId: string, field: string, value: string) => {
    setEditingPrices((prev) => ({
      ...prev,
      [modelId]: { ...prev[modelId], [field]: value },
    }))

    // Debounce save
    const timerKey = `${modelId}:${field}`
    const existing = debounceTimers.current.get(timerKey)
    if (existing) clearTimeout(existing)

    const timer = setTimeout(async () => {
      // Пустое поле → явный null: иначе undefined исчезает из JSON, и сервер
      // сохраняет прежнюю цену (очистка не работала).
      const num = value === '' ? null : parseFloat(value)
      if (num !== null && isNaN(num)) return

      try {
        const fieldMap: Record<string, string> = {
          inputPrice: 'input_price',
          outputPrice: 'output_price',
          cacheReadPrice: 'cache_read_price',
          cacheWritePrice: 'cache_write_price',
        }
        await synthApi.saveModel({ id: modelId, [fieldMap[field]!]: num })
        // Refresh model data
        setGroups((prev) =>
          prev.map((g) => ({
            ...g,
            models: g.models.map((m) =>
              m.id === modelId ? { ...m, [fieldMap[field]]: num ?? undefined } : m,
            ),
          }))
        )
      } catch { /* ignore */ }
    }, 500)

    debounceTimers.current.set(timerKey, timer)
  }

  const handleContextEdit = async (model: ModelInfo, value: string) => {
    const num = value === '' ? undefined : parseInt(value, 10)
    if (value !== '' && (isNaN(num!) || num! < 0)) return

    // Ручной ввод (не пустое значение) — всегда помечаем как manual, чтобы
    // следующий fetch не затёр значение провайдером. Очистка поля — сброс к
    // unknown (context_window: null удаляет сохранённое окно на бэкенде).
    const contextWindow = num !== undefined ? num : null
    const contextSource = num !== undefined ? 'manual' : 'unknown'

    setGroups((prev) =>
      prev.map((g) => ({
        ...g,
        models: g.models.map((m) =>
          m.id === model.id ? { ...m, context_window: contextWindow ?? undefined, context_source: contextSource } : m,
        ),
      }))
    )

    try {
      await synthApi.saveModel({
        id: model.id,
        context_window: contextWindow,
        context_source: contextSource,
      })
    } catch { /* ignore */ }
  }

  /**
   * Ссылки на модель человекочитаемо: агент / дефолт провайдера / дефолт инстанса.
   * Показываются в диалоге подтверждения (без технической нотации `kind:id`).
   */
  const describeModelRefs = (refs: readonly ModelInUseRef[]): string =>
    refs
      .map((ref) => {
        if (ref.kind === 'agent') return t('admin.models.refAgent', { id: ref.id })
        if (ref.kind === 'provider-default') return t('admin.models.refProviderDefault', { id: ref.id })
        return t('admin.models.refInstanceDefault', { id: ref.id })
      })
      .join('; ')

  /**
   * Удаление модели: подтверждение → `DELETE` → при `409 MODEL_IN_USE` показ
   * ссылок и повтор с `?force=1` (по явному согласию).
   *
   * Ошибки больше не глотаются: отказ виден блоком в панели, а «в процессе» всё
   * это время блокирует повторное удаление и рисует спиннер на строке.
   */
  const handleDelete = async (model: ModelInfo) => {
    if (deletingId !== null) return
    if (!(await confirm({ title: t('admin.models.confirmDelete', { id: modelTitle(model) }), variant: 'danger' }))) return
    setDeleteError('')
    setDeletingId(model.id)
    try {
      try {
        await synthApi.deleteModel(model.id)
      } catch (err) {
        const refs = modelInUseRefs(err)
        if (refs === null) throw err
        // Модель используется — показываем кто/что на неё ссылается и предлагаем
        // явное «удалить всё равно» (сервер очистит ссылки и удалит запись).
        const confirmed = await confirm({
          title: t('admin.models.deleteConflictTitle'),
          message: t('admin.models.deleteConflictMessage', {
            refs: describeModelRefs(refs),
            hint: t('admin.models.deleteConflictHint'),
          }),
          confirmLabel: t('admin.models.deleteAnyway'),
          cancelLabel: t('common.cancel'),
          variant: 'danger',
        })
        if (!confirmed) return
        await synthApi.deleteModel(model.id, { force: true })
      }
      await load(queryRef.current)
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : t('admin.models.deleteError'))
    } finally {
      setDeletingId(null)
    }
  }

  /** Открыть пустую форму создания модели (сбрасывает режим редактирования). */
  const openAddForm = () => {
    setEditingModel(null)
    setAddProvider('')
    setAddName('')
    setAddDisplayName('')
    setAddDescription('')
    setAddCtx('')
    setAddInPrice('')
    setAddOutPrice('')
    setCompatibility(emptyCompatibilityDraft())
    setHadCompatibility(false)
    setAccessDraft(emptyModelAccessDraft())
    setAddError('')
    setShowAddForm(true)
  }

  /**
   * Открыть форму для существующей модели (создание/редактирование — одна форма).
   * Значения переносятся как есть, чтобы сохранение без правок не меняло запись.
   */
  const openEditModel = (model: ModelInfo) => {
    setEditingModel(model)
    setAddProvider(model.provider)
    setAddName(model.name)
    setAddDisplayName(model.displayName ?? '')
    setAddDescription(model.description ?? '')
    setAddCtx(model.context_window !== undefined ? String(model.context_window) : '')
    setAddInPrice(model.input_price !== undefined ? String(model.input_price) : '')
    setAddOutPrice(model.output_price !== undefined ? String(model.output_price) : '')
    setCompatibility(draftFromCompatibility(model.compatibility))
    setHadCompatibility(isCompatibilitySaved(model.compatibility))
    setAccessDraft(modelAccessDraftOf(model.access))
    setAddError('')
    setShowAddForm(true)
  }

  const closeAddForm = () => {
    setShowAddForm(false)
    setEditingModel(null)
    setAddError('')
  }

  // Форма живёт над списком: при открытии/смене модели прокручиваем к ней,
  // иначе редактирование строки из глубины списка выглядит как «ничего не произошло».
  useEffect(() => {
    if (!showAddForm) return
    const section = document.querySelector('[data-settings-section="models-add-manual"]')
    ;(section as HTMLElement | null)?.scrollIntoView?.({ block: 'start' })
  }, [showAddForm, editingModel])

  /**
   * Создание (`POST /models`) и правка (`PATCH /models/:id`) — две разные
   * операции.
   *
   * Правка отправляет **только изменённые** поля: `POST` — upsert всей записи,
   * и форма, в которой нет `maxOutputTokens`/`cacheRead,WritePrice`/`modalities`/
   * `requiresReasoning`/`enabled`, затирала бы их при каждом сохранении.
   */
  const handleAddModel = async () => {
    setAddError('')
    if (!editingModel && (!addProvider || !addName.trim())) {
      setAddError(t('admin.models.selectProviderAndName'))
      return
    }
    setAddSaving(true)
    try {
      const compatibilityPayload = buildCompatibilityPayload(compatibility, hadCompatibility)
      if (editingModel) {
        await patchModel(editingModel, { compatibilityPayload })
      } else {
        const body: Record<string, unknown> = {
          id: `${addProvider}/${addName.trim()}`,
          name: addName.trim(),
          provider: addProvider,
          enabled: true,
        }
        const displayName = addDisplayName.trim()
        if (displayName !== '') body.display_name = displayName
        const description = addDescription.trim()
        if (description !== '') body.description = description
        if (addCtx !== '') {
          const w = parseInt(addCtx, 10)
          if (!isNaN(w)) { body.context_window = w; body.context_source = 'manual' }
        }
        if (addInPrice !== '') { const v = parseFloat(addInPrice); if (!isNaN(v)) body.input_price = v }
        if (addOutPrice !== '') { const v = parseFloat(addOutPrice); if (!isNaN(v)) body.output_price = v }
        if (compatibilityPayload !== undefined) body.compatibility = compatibilityPayload
        // ACL новой модели: у создания снимать нечего, поэтому пустой черновик
        // просто не отправляется (в форме `POST` — upsert всей записи).
        const accessBody = modelAccessBody(accessDraft)
        if (accessBody) body.access = accessBody
        await synthApi.saveModel(body)
      }
      setShowAddForm(false)
      setEditingModel(null)
      setAddName('')
      setAddDisplayName('')
      setAddDescription('')
      setAddCtx('')
      setAddInPrice('')
      setAddOutPrice('')
      await load(queryRef.current)
    } catch (err) {
      setAddError(err instanceof Error ? err.message : t('admin.models.createError'))
    } finally {
      setAddSaving(false)
    }
  }

  /**
   * `PATCH`-патч по черновику формы: попадают только изменённые значения (пустое
   * поле возвращает исходную подпись обратно — сравнение идёт с исходником).
   * Ничего не менялось — запроса нет (иначе сохранялась бы «пустая» правка).
   */
  const patchModel = async (
    model: ModelInfo,
    extra: { compatibilityPayload?: ModelUpdatePatch['compatibility'] },
  ) => {
    const patch: ModelUpdatePatch = {}

    const displayName = addDisplayName.trim()
    if (displayName !== (model.displayName ?? '')) {
      // Пустое поле — сброс подписи: в списке снова будет `name`.
      patch.displayName = displayName === '' ? null : displayName
    }
    const description = addDescription.trim()
    if (description !== (model.description ?? '')) patch.description = description

    // Контекст/цены — только при реальном изменении: иначе неизменённая форма
    // переписала бы источник контекста (`reference` → `manual`).
    const ctxOriginal = model.context_window !== undefined ? String(model.context_window) : ''
    if (addCtx !== ctxOriginal) {
      if (addCtx === '') {
        patch.context_window = null
        patch.context_source = 'unknown'
      } else {
        const w = parseInt(addCtx, 10)
        if (!isNaN(w)) { patch.context_window = w; patch.context_source = 'manual' }
      }
    }
    const priceOriginal = (value?: number) => (value === undefined ? '' : String(value))
    const pricePatch = (raw: string, original: string): number | null | undefined => {
      if (raw === original) return undefined
      if (raw === '') return null
      const value = parseFloat(raw)
      return isNaN(value) ? undefined : value
    }
    const inputPrice = pricePatch(addInPrice, priceOriginal(model.input_price))
    if (inputPrice !== undefined) patch.input_price = inputPrice
    const outputPrice = pricePatch(addOutPrice, priceOriginal(model.output_price))
    if (outputPrice !== undefined) patch.output_price = outputPrice

    if (extra.compatibilityPayload !== undefined) patch.compatibility = extra.compatibilityPayload

    // ACL: отправляется только при реальном изменении черновика. Полная очистка
    // уходит как `access: null` — это и есть «снять ограничение» по контракту.
    if (modelAccessKey(accessDraft) !== modelAccessKey(model.access)) {
      patch.access = modelAccessBody(accessDraft)
    }

    if (Object.keys(patch).length === 0) return
    await synthApi.updateModel(model.id, patch)
  }

  /** Переключить пользовательский выбор группы; состояние приходит из рендера. */
  const toggleGroup = (providerName: string, isCollapsed: boolean) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (isCollapsed) next.delete(providerName)
      else next.add(providerName)
      return next
    })
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (isCollapsed) next.add(providerName)
      else next.delete(providerName)
      return next
    })
  }

  const expandGroup = (providerName: string) => {
    setCollapsedGroups((prev) => {
      if (!prev.has(providerName)) return prev
      const next = new Set(prev)
      next.delete(providerName)
      return next
    })
    // Явное раскрытие запоминаем, чтобы после сброса фильтра группа не свернулась.
    setExpandedGroups((prev) => {
      if (prev.has(providerName)) return prev
      const next = new Set(prev)
      next.add(providerName)
      return next
    })
  }

  /** Фильтр по провайдеру раскрывает его группу — иначе выбранное не найти. */
  const handleFilterProviderChange = (value: string) => {
    setFilterProvider(value)
    if (value) expandGroup(value)
  }

  const totalModels = total
  const searchTerm = search.trim().toLowerCase()
  const searchActive = searchTerm.length > 0
  /**
   * Поиск и фильтры — на сервере, но подпись модели (`displayName`) в серверный
   * haystack не входит (там `id`/`name`/`provider`). Дополнительно сверяем
   * видимые строки по `displayName`: иначе модель, найденная по имени для
   * человека, отфильтровалась бы как «несовпадение» на самом деле не теряется —
   * условие ниже расширяет, а не сужает: любая модель, пришедшая с сервера,
   * совпадает по `name`/`id`/`provider` и остаётся видимой.
   */
  const matchesSearch = (model: ModelInfo): boolean => {
    if (!searchActive) return true
    const display = (model.displayName ?? '').toLowerCase()
    return (
      display.includes(searchTerm) ||
      model.name.toLowerCase().includes(searchTerm) ||
      model.id.toLowerCase().includes(searchTerm) ||
      model.provider.toLowerCase().includes(searchTerm)
    )
  }
  const filteredGroups = groups
    .map((g) => ({
      provider: g.provider,
      models: g.models.filter(matchesSearch),
      total: g.models.length,
    }))
    .filter((g) => g.models.length > 0)
  const visibleCount = filteredGroups.reduce((sum, g) => sum + g.models.length, 0)

  /**
   * Провайдеры, которых нет в каталоге (`GET /providers`), но чьи модели есть в
   * списке: они осиротели после удаления провайдера. Отдельный пункт фильтра
   * (значение — имя провайдера: серверный фильтр работает по полю модели).
   */
  const orphanProviderNames = useMemo(() => {
    const known = new Set(providersList.map((p) => p.name))
    const extra = new Set<string>()
    for (const group of groups) {
      if (!known.has(group.provider.name)) extra.add(group.provider.name)
    }
    return [...extra].sort((a, b) => a.localeCompare(b, 'ru'))
  }, [groups, providersList])

  const isGroupCollapsed = (group: (typeof filteredGroups)[number]) =>
    !filterProvider && !searchActive && (collapsedGroups.has(group.provider.name)
      || (group.models.length > LARGE_GROUP_THRESHOLD && !expandedGroups.has(group.provider.name)))

  // ===== Массовое редактирование (п.14): выбор строк и `POST /models/bulk` =====

  /** Модели текущей страницы (после фильтра/поиска) — «страница» для выбора. */
  const pageModels = filteredGroups.flatMap((group) => group.models)
  const pageIds = pageModels.map((model) => model.id)
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.includes(id))

  /**
   * Переключение выбора строки. Shift-клик расширяет диапазон от прошлого клика
   * по видимому порядку — как в файловом менеджере (клавиатура: Enter/Space на
   * чекбоксе, `role="checkbox"`).
   */
  const toggleSelect = (modelId: string, shiftKey: boolean) => {
    const index = pageIds.indexOf(modelId)
    const anchor = selectAnchorRef.current
    if (shiftKey && anchor !== null && anchor >= 0 && index >= 0 && anchor !== index) {
      const [from, to] = anchor < index ? [anchor, index] : [index, anchor]
      const range = pageIds.slice(from, to + 1)
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const id of range) next.add(id)
        return [...next]
      })
      return
    }
    selectAnchorRef.current = index
    setSelectedIds((prev) =>
      prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId],
    )
  }

  /** Чекбокс в шапке: выбрать все модели страницы / снять их выбор. */
  const toggleSelectAll = () => {
    selectAnchorRef.current = null
    if (allSelected) {
      setSelectedIds((prev) => prev.filter((id) => !pageIds.includes(id)))
      return
    }
    setSelectedIds((prev) => [...new Set([...prev, ...pageIds])])
  }

  /** Причина пропуска модели в ответе батча — машинный код словами. */
  const describeSkipReason = (reason: string): string => {
    if (reason === '') return t('admin.models.bulk.errorUnknownReason')
    const key = `admin.models.bulk.skipReason.${reason}`
    const text = t(key)
    return text === key ? reason : text
  }

  /**
   * Текст отказа батча. `400` несёт `details{id, reason}` — показываем **какая**
   * модель и почему (атомарность: не записано ничего), иначе — сообщение сервера.
   */
  const describeBulkError = (err: unknown): string => {
    const details = (err as { details?: unknown } | null)?.details
    if (details && typeof details === 'object') {
      const id = (details as { id?: unknown }).id
      const reason = (details as { reason?: unknown }).reason
      if (typeof id === 'string' || typeof reason === 'string') {
        return t('admin.models.bulk.errorDetailed', {
          id: typeof id === 'string' ? id : '—',
          reason: typeof reason === 'string' ? reason : t('admin.models.bulk.errorUnknownReason'),
        })
      }
    }
    const message = err instanceof Error ? err.message : ''
    return message !== ''
      ? t('admin.models.bulk.error', { message })
      : t('admin.models.bulk.errorGeneric')
  }

  /**
   * Один `POST /models/bulk` на действие (сервер атомарен).
   *
   * Успех: показываем «обновлено N, пропущено M» с причинами и сбрасываем выбор
   * (событие `models.updated` перечитает список своим эффектом). Ошибка: выбор
   * **сохраняется** — человек правит и повторяет, ничего не потеряно.
   */
  const runBulk = async (patch: ModelUpdatePatch) => {
    if (bulkBusy || selectedIds.length === 0) return
    // Предел батча — серверный (атомарность): за один запрос не больше 200.
    if (selectedIds.length > MAX_BULK_MODELS) {
      setBulkError(t('admin.models.bulk.tooMany', { max: MAX_BULK_MODELS }))
      return
    }
    setBulkBusy(true)
    setBulkError('')
    setBulkResult(null)
    try {
      const result = await synthApi.bulkUpdateModels(selectedIds, patch)
      setBulkResult({ updated: result.updated, skipped: result.skipped })
      setSelectedIds([])
      setBulkOpen(false)
      await load(queryRef.current)
    } catch (err) {
      setBulkError(describeBulkError(err))
    } finally {
      setBulkBusy(false)
    }
  }

  /** Открыть диалог «Изменить выбранные» в нужном режиме. */
  const openBulkDialog = (mode: 'access' | 'fields') => {
    setBulkMode(mode)
    setBulkAccess(emptyModelAccessDraft())
    setBulkEnabled('')
    setBulkCurrency('')
    setBulkError('')
    setBulkResult(null)
    setBulkOpen(true)
  }

  /**
   * Применить диалог. «Только доступ» — уходит `access` (пустой черновик =
   * `null`, снятие ограничения). «Выбранные поля» — только заполненные поля:
   * `enabled`, `currency` и ACL, если он задан (пустой ACL поле не трогает).
   */
  const applyBulkDialog = () => {
    const accessBody = modelAccessBody(bulkAccess)
    const patch: ModelUpdatePatch = {}
    if (bulkMode === 'access') {
      patch.access = accessBody
    } else {
      if (bulkEnabled === 'on') patch.enabled = true
      if (bulkEnabled === 'off') patch.enabled = false
      if (bulkCurrency !== '') patch.currency = bulkCurrency
      if (accessBody) patch.access = accessBody
    }
    if (Object.keys(patch).length === 0) {
      setBulkError(t('admin.models.bulk.nothingSelected'))
      return
    }
    void runBulk(patch)
  }

  // Варианты ACL диалога — тот же каталог, что у формы модели.
  const bulkUserOptions = accessOptions(
    usersDirectory.users.map((user) => ({
      value: user.id,
      label: user.display_name || user.username,
    })),
    [...accessDraft.allowUsers, ...bulkAccess.allowUsers],
  )
  const bulkGroupOptions = accessOptions(
    groupsCatalog.groups.map((group) => ({ value: group.name, label: group.name })),
    [...accessDraft.allowGroups, ...bulkAccess.allowGroups],
  )
  const accessUserOptions = accessOptions(
    usersDirectory.users.map((user) => ({
      value: user.id,
      label: user.display_name || user.username,
    })),
    accessDraft.allowUsers,
  )
  const accessGroupOptions = accessOptions(
    groupsCatalog.groups.map((group) => ({ value: group.name, label: group.name })),
    accessDraft.allowGroups,
  )
  /** Каталога нет/пуст — id и имя группы добавляются вводом с Enter. */
  const usersFallback = !hasUsersFeature || usersDirectory.failed || usersDirectory.users.length === 0
  const groupsFallback = !hasUsersFeature || groupsCatalog.failed || groupsCatalog.groups.length === 0

  // Плоский список: шапка колонок статична и в items не входит.
  const items: ModelListItem[] = []
  filteredGroups.forEach((group, index) => {
    items.push({
      kind: 'group',
      key: `group:${group.provider.name}`,
      provider: group.provider,
      shown: group.models.length,
      total: group.total,
      collapsed: isGroupCollapsed(group),
    })
    if (!isGroupCollapsed(group)) {
      for (const model of group.models) {
        items.push({
          kind: 'model',
          key: `model:${model.id}`,
          model,
          provider: group.provider,
        })
      }
    }
    if (index < filteredGroups.length - 1) {
      items.push({ kind: 'spacer', key: `spacer:${group.provider.name}` })
    }
  })

  // Скролл-элемент виртуализатора — тело панели настроек: таблица не создаёт
  // второго вертикального скролла (ADR-072), а список остаётся виртуализированным.
  const getScrollElement = useCallback(() => scrollRef.current, [])

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement,
    estimateSize: (i) =>
      items[i].kind === 'group'
        ? (isPhone ? PHONE_GROUP_ROW_HEIGHT : GROUP_ROW_HEIGHT)
        : items[i].kind === 'model'
          ? (isPhone ? PHONE_MODEL_ROW_HEIGHT : MODEL_ROW_HEIGHT)
          : SPACER_ROW_HEIGHT,
    overscan: 8,
    getItemKey: (i) => items[i].key,
    scrollMargin,
  })

  // Смещение списка внутри тела панели: строки виртуального списка отсчитываются
  // от его начала, а не от начала скролл-контейнера.
  const syncScrollMargin = useCallback(() => {
    const list = virtualListRef.current
    const scroller = scrollRef.current
    if (!list || !scroller) return
    const margin =
      list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    setScrollMargin((prev) => (Math.abs(prev - margin) < 1 ? prev : margin))
  }, [])

  useLayoutEffect(() => {
    syncScrollMargin()
  })

  // Содержимое над списком меняет высоту (баннеры, секции, форма добавления) —
  // пересчитываем смещение, иначе строки «уезжают» относительно скролла.
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => syncScrollMargin())
    observer.observe(scroller)
    const content = scroller.firstElementChild
    if (content) observer.observe(content)
    return () => observer.disconnect()
  }, [syncScrollMargin])

  // Смена фильтров/поиска — показываем начало списка (иначе окно «уезжает»).
  const filtersInitRef = useRef(true)
  useEffect(() => {
    if (filtersInitRef.current) {
      filtersInitRef.current = false
      return
    }
    const scroller = scrollRef.current
    const table = tableRef.current
    if (!scroller || !table) return
    scroller.scrollTop +=
      table.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  }, [search, filterProvider, onlyEnabled])

  const enabledProviders = useProvidersStore((s) => s.providers)

  // Эффективная пара: override из настроек, иначе дефолт (legacy-пара провайдера).
  // Пара не задана — показываем первого провайдера, чтобы селект модели был доступен.
  const pairProvider = defaultModel?.provider || defaultsPair?.provider || allProviders[0] || ''
  const pairModel = defaultModel?.model || defaultsPair?.model || ''
  const pairModelOptions = pairProviderModels.length > 0
    ? pairProviderModels
    : enabledModelsOf(pairProvider)

  const formatPrice = (price?: number, currency?: string) => {
    if (price === undefined || price === null) return ''
    return formatMoney(price, currency, { locale })
  }

  const renderGroupHeader = (item: Extract<ModelListItem, { kind: 'group' }>) => (
    <div className="flex flex-wrap items-center gap-3 border-b bg-muted/30 px-4 py-3 min-w-0">
      <button
        onClick={() => toggleGroup(item.provider.name, item.collapsed)}
        className={cn(
          'p-0.5 hover:bg-muted rounded transition-colors shrink-0',
          isPhone && 'h-[var(--control-height-touch)] w-[var(--control-height-touch)] flex items-center justify-center',
        )}
        aria-label={item.provider.name}
      >
        <Icon
          name="arrow-right-s"
          className={cn('size-4 text-muted-foreground transition-transform', !item.collapsed && 'rotate-90')}
        />
      </button>
      <ProviderIcon
        icon={item.provider.icon}
        size={18}
        className="shrink-0"
      />
      <span className="font-medium text-sm min-w-0 break-words">{item.provider.name}</span>
      {/* Группа без провайдера в каталоге: модели остались после его удаления. */}
      {orphanProviderNames.includes(item.provider.name) && (
        <span
          data-testid="models-orphaned-group"
          className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-status-notice/15 text-status-notice shrink-0"
          title={t('admin.models.orphanedHint')}
        >
          {t('admin.models.orphanedBadge')}
        </span>
      )}
      <span className="text-xs text-muted-foreground">
        {t('admin.models.modelsCount', { count: item.shown })}
      </span>
      {item.provider.defaultModel && (
        <span className="text-xs text-muted-foreground sm:ml-auto sm:mr-2 min-w-0 break-words">
          {t('admin.models.defaultModel', { model: item.provider.defaultModel })}
        </span>
      )}
      <button
        onClick={() => handleFetch(item.provider.name)}
        disabled={fetching !== null}
        className={cn(
          'flex items-center gap-1 px-2 py-1 rounded text-xs bg-muted hover:bg-interactive-hover disabled:opacity-50 shrink-0',
          isPhone && 'h-[var(--control-height-touch)] px-3',
        )}
      >
        <Icon
          name="refresh"
          className={cn('size-3', fetching === item.provider.name && 'animate-spin')}
        />
        {t('admin.models.refresh')}
      </button>
    </div>
  )

  /** Контекстное окно — одинаковый инпут в обеих раскладках. */
  const renderContextInput = (model: ModelInfo) => (
    <input
      type="number"
      min="0"
      step="1000"
      value={model.context_window ?? ''}
      onChange={(e) => handleContextEdit(model, e.target.value)}
      onFocus={(e) => e.target.select()}
      className={cn(
        'w-full text-center bg-background border rounded px-1.5 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring tabular-nums',
        isPhone && 'h-[var(--control-height-touch)]',
        model.context_source === 'reference' && 'italic text-muted-foreground',
      )}
      title={model.context_window
        ? t('admin.models.contextTitle', {
            k: (model.context_window / 1000).toFixed(0),
            source: model.context_source === 'reference'
              ? t('admin.models.contextRef')
              : model.context_source === 'api'
                ? t('admin.models.contextApi')
                : model.context_source === 'manual'
                  ? t('admin.models.contextManual')
                  : '',
          })
        : ''}
    />
  )

  /** Одно из ценовых полей (вход / выход / чтение кэша / запись кэша). */
  const renderPriceInput = (
    model: ModelInfo,
    placeholder: string,
    value: string,
    onChange: (value: string) => void,
    title: string,
  ) => (
    <input
      type="number"
      min="0"
      step="0.01"
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onFocus={() => !editingPrices[model.id] && startEditPrice(model)}
      className={cn(
        'text-center bg-background border rounded px-1 py-1 text-[0.625rem] focus:outline-none focus:ring-1 focus:ring-ring',
        isPhone ? 'w-full min-w-0 h-[var(--control-height-touch)]' : 'w-[calc(50%-0.125rem)]',
      )}
      title={title}
    />
  )

  /** Тумблер «Вкл/Выкл» — одинаков в обеих раскладках (на телефоне — touch-размер). */
  const renderEnabledButton = (model: ModelInfo) => (
    <button
      onClick={() => toggleEnabled(model)}
      className={cn(
        'rounded text-[0.625rem] font-medium transition-colors cursor-pointer',
        isPhone ? 'h-[var(--control-height-touch)] min-w-[3.25rem] px-3' : 'px-2 py-0.5',
        model.enabled
          ? 'bg-status-success/10 text-status-success hover:bg-status-success/20'
          : 'bg-secondary text-muted-foreground hover:bg-interactive-hover',
      )}
      title={model.enabled ? t('admin.models.disableModel') : t('admin.models.enableModel')}
    >
      {model.enabled ? t('common.on').toUpperCase() : t('common.off').toUpperCase()}
    </button>
  )

  /** Пушпин «модель по умолчанию». */
  const renderDefaultButton = (model: ModelInfo, pinLabel: string) => (
    <button
      onClick={() => setAsDefault(model)}
      disabled={!model.enabled}
      className={cn(
        'rounded transition-colors',
        isPhone ? 'h-[var(--control-height-touch)] w-[var(--control-height-touch)] flex items-center justify-center shrink-0' : 'p-0.5',
        model.isDefault
          ? 'text-primary hover:text-primary/80'
          : 'text-muted-foreground/30 hover:text-primary/70',
        !model.enabled && 'disabled:opacity-30 disabled:cursor-default',
      )}
      aria-label={pinLabel}
      title={pinLabel}
    >
      <Icon name="pushpin" className="size-3.5" />
    </button>
  )

  /** Открыть форму модели для редактирования (в т.ч. слой совместимости). */
  const renderEditButton = (model: ModelInfo) => (
    <button
      onClick={() => openEditModel(model)}
      className={cn(
        'rounded text-muted-foreground/60 hover:text-primary transition-colors',
        isPhone
          ? 'h-[var(--control-height-touch)] w-[var(--control-height-touch)] flex items-center justify-center shrink-0'
          : 'p-0.5',
      )}
      aria-label={t('admin.models.editModel')}
      title={t('admin.models.editModel')}
    >
      <Icon name="edit-2" className="size-3.5" />
    </button>
  )

  /** Бейдж «есть сохранённые расширенные параметры» — иначе это не видно в списке. */
  const renderCompatibilityBadge = (model: ModelInfo) => (
    isCompatibilitySaved(model.compatibility) ? (
      <span
        data-testid="model-compatibility-badge"
        className="px-1 py-0.5 rounded text-[0.625rem] font-medium bg-secondary text-secondary-foreground shrink-0"
        title={t('admin.compatibility.title')}
      >
        {t('admin.compatibility.badgeShort')}
      </span>
    ) : null
  )

  /**
   * Бейдж «ограничена»: ACL модели активен. Тултип перечисляет ограничение
   * словами («только роли: USER; пользователи: 2; группы: 1») — по значку иначе
   * не понять, кому модель доступна.
   */
  const renderAccessBadge = (model: ModelInfo) => {
    const summary = modelAccessSummaryOf(model.access)
    if (!summary) return null
    const parts: string[] = []
    if (summary.allowRoles.length > 0) {
      parts.push(t('admin.models.access.badgeRoles', { roles: summary.allowRoles.join(', ') }))
    }
    if (summary.denyRoles.length > 0) {
      parts.push(t('admin.models.access.badgeDenied', { roles: summary.denyRoles.join(', ') }))
    }
    if (summary.users > 0) parts.push(t('admin.models.access.badgeUsers', { count: summary.users }))
    if (summary.groups > 0) parts.push(t('admin.models.access.badgeGroups', { count: summary.groups }))
    const label = `${t('admin.models.access.badge')}: ${parts.join('; ')}`
    return (
      <span
        data-testid="model-access-badge"
        className="shrink-0 cursor-help text-primary/80 hover:text-primary"
        title={label}
        aria-label={label}
      >
        <Icon name="shield-keyhole" className="size-3.5" />
      </span>
    )
  }

  /** Чекбокс выбора строки для массового редактирования (`role="checkbox"`). */
  const renderSelectCheckbox = (model: ModelInfo) => {
    const checked = selectedIds.includes(model.id)
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={t('admin.models.bulk.selectModel', { id: modelTitle(model) })}
        data-testid={`model-select-${model.id}`}
        onClick={(event) => toggleSelect(model.id, event.shiftKey)}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded transition-colors',
          checked ? 'text-primary' : 'text-muted-foreground/60 hover:text-foreground',
          isPhone ? 'h-[var(--control-height-touch)] w-[var(--control-height-touch)]' : 'p-0.5',
        )}
      >
        <Icon name={checked ? 'checkbox' : 'checkbox-blank'} className="size-3.5" />
      </button>
    )
  }

  /**
   * «Выбрать все на странице» + счётчик выбранных — в шапке таблицы.
   *
   * Фрагмент без обёртки: шапка остаётся набором колонок (первая — «Модель»,
   * внутри неё чекбокс), иначе счётчик колонок разъезжается с ширинами строк.
   */
  const renderSelectAll = () => (
    <>
      <button
        type="button"
        role="checkbox"
        aria-checked={allSelected}
        aria-label={t('admin.models.bulk.selectAll')}
        data-testid="models-select-all"
        onClick={toggleSelectAll}
        disabled={pageIds.length === 0}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded p-0.5 transition-colors disabled:opacity-40',
          allSelected ? 'text-primary' : 'text-muted-foreground/60 hover:text-foreground',
        )}
      >
        <Icon name={allSelected ? 'checkbox' : 'checkbox-blank'} className="size-3.5" />
      </button>
      {selectedIds.length > 0 && (
        <span className="shrink-0 text-[0.625rem] tabular-nums text-primary" data-testid="models-selectall-count">
          {selectedIds.length}
        </span>
      )}
    </>
  )

  /** Бейдж «Без провайдера»: провайдера модели нет в каталоге (`orphaned`). */
  const renderOrphanedBadge = (model: ModelInfo) =>
    model.orphaned ? (
      <span
        data-testid="model-orphaned-badge"
        className="px-1 py-0.5 rounded text-[0.625rem] font-medium bg-status-notice/15 text-status-notice shrink-0"
        title={t('admin.models.orphanedHint')}
      >
        {t('admin.models.orphanedBadge')}
      </span>
    ) : null

  /**
   * Комментарий к модели (`description`). Показывается иконкой с подсказкой:
   * в табличной строке нет места для второй строки текста.
   */
  const renderDescriptionBadge = (model: ModelInfo) => {
    const description = (model.description ?? '').trim()
    if (description === '') return null
    return (
      <span
        data-testid="model-description"
        className="shrink-0 text-muted-foreground/70 hover:text-foreground cursor-help"
        title={description}
        aria-label={description}
      >
        <Icon name="information" className="size-3.5" />
      </span>
    )
  }

  /** Удаление модели: спиннер и блокировка, пока идёт запрос. */
  const renderDeleteButton = (model: ModelInfo) => {
    const busy = deletingId === model.id
    return (
      <Button
        variant="ghost"
        onClick={() => void handleDelete(model)}
        disabled={busy || deletingId !== null}
        data-testid={`model-delete-${model.id}`}
        className={cn(
          'text-muted-foreground/40 hover:bg-status-error/10 hover:text-status-error',
          isPhone ? 'h-[var(--control-height-touch)] w-[var(--control-height-touch)] p-0 shrink-0' : 'p-0.5',
        )}
        aria-label={t('admin.models.deleteModel')}
        aria-busy={busy || undefined}
        title={t('admin.models.deleteModel')}
      >
        <Icon name={busy ? 'loader-2' : 'delete-bin'} className={cn('size-3.5', busy && 'animate-spin')} />
      </Button>
    )
  }

  const renderModelRow = (item: Extract<ModelListItem, { kind: 'model' }>) => {
    const { model, provider } = item
    const editing = editingPrices[model.id]
    // Валюта цен: модель → провайдер → USD.
    const currency = model.currency ?? provider.currency
    // Выключенную модель нельзя закрепить: подсказка объясняет, что сначала включить.
    const pinLabel = !model.enabled
      ? t('admin.models.enableToDefault')
      : model.isDefault
        ? t('admin.models.defaultModelTitle')
        : t('admin.models.makeDefault')
    return (
      <div className="flex gap-2 px-4 py-2 items-center border-b border-dashed bg-surface-inset hover:bg-interactive-hover text-sm">
        {/* Выбор строки для массового редактирования */}
        {renderSelectCheckbox(model)}
        {/* Название модели + иконка */}
        <div className="flex flex-1 min-w-0 items-center gap-2">
          <ProviderIcon
            icon={provider.icon}
            size={14}
            className="shrink-0"
          />
          <div className="min-w-0">
            {/* Подпись — отображаемое имя; `name` остаётся видимым второй
                строкой, потому что это идентификатор у провайдера. */}
            <span
              data-testid="model-title"
              className={cn('font-medium truncate block', !model.enabled && 'opacity-50')}
              title={modelTitle(model)}
            >
              {modelTitle(model)}
            </span>
            {model.displayName && (
              <span
                data-testid="model-technical-name"
                className={cn(
                  'block truncate text-[0.625rem] text-muted-foreground',
                  !model.enabled && 'opacity-50',
                )}
                title={model.name}
              >
                {model.name}
              </span>
            )}
          </div>
          {renderOrphanedBadge(model)}
          {renderDescriptionBadge(model)}
          {renderAccessBadge(model)}
          {renderCompatibilityBadge(model)}
          {renderEditButton(model)}
        </div>

        {/* Контекстное окно */}
        <div className="w-20 shrink-0 text-center">
          {renderContextInput(model)}
        </div>

        {/* Цены */}
        <div className="w-[8.75rem] shrink-0 flex items-center gap-1 text-[0.625rem] tabular-nums">
          <CurrencyPicker
            value={currency}
            onChange={(next) => setCurrency(model, next)}
          />
          <div className="flex flex-1 flex-wrap gap-1">
            {renderPriceInput(
              model,
              'in',
              editing?.inputPrice ?? model.input_price ?? '',
              (value) => updatePriceField(model.id, 'inputPrice', value),
              formatPrice(model.input_price, currency) || t('admin.models.priceInTitle'),
            )}
            {renderPriceInput(
              model,
              'out',
              editing?.outputPrice ?? model.output_price ?? '',
              (value) => updatePriceField(model.id, 'outputPrice', value),
              formatPrice(model.output_price, currency) || t('admin.models.priceOutTitle'),
            )}
            {renderPriceInput(
              model,
              'cr',
              editing?.cacheReadPrice ?? model.cache_read_price ?? '',
              (value) => updatePriceField(model.id, 'cacheReadPrice', value),
              formatPrice(model.cache_read_price, currency) || t('admin.models.priceCrTitle'),
            )}
            {renderPriceInput(
              model,
              'cw',
              editing?.cacheWritePrice ?? model.cache_write_price ?? '',
              (value) => updatePriceField(model.id, 'cacheWritePrice', value),
              formatPrice(model.cache_write_price, currency) || t('admin.models.priceCwTitle'),
            )}
          </div>
        </div>

        {/* Включено / Выключено */}
        <div className="w-[4.375rem] shrink-0 flex justify-center">
          {renderEnabledButton(model)}
        </div>

        {/* По умолчанию (пара provider+model инстанса) */}
        <div className="w-10 shrink-0 flex justify-center">
          {renderDefaultButton(model, pinLabel)}
        </div>

        {/* Удалить */}
        <div className="w-8 shrink-0 flex justify-center">
          {renderDeleteButton(model)}
        </div>
      </div>
    )
  }

  /**
   * Телефон: та же строка, но перестроенная в карточку — название и действия
   * на первой строке, контекст/вкл — на второй, цены — на третьей. Все поля
   * и все действия остаются на экране: горизонтального скролла нет (ADR-072).
   */
  const renderModelRowPhone = (item: Extract<ModelListItem, { kind: 'model' }>) => {
    const { model, provider } = item
    const editing = editingPrices[model.id]
    const currency = model.currency ?? provider.currency
    const pinLabel = !model.enabled
      ? t('admin.models.enableToDefault')
      : model.isDefault
        ? t('admin.models.defaultModelTitle')
        : t('admin.models.makeDefault')
    return (
      <div className="flex flex-col gap-2 px-3 py-2 border-b border-dashed bg-surface-inset hover:bg-interactive-hover text-sm">
        {/* Название модели + действия */}
        <div className="flex items-center gap-1 min-w-0">
          {renderSelectCheckbox(model)}
          <ProviderIcon
            icon={provider.icon}
            size={14}
            className="shrink-0"
          />
          <span
            data-testid="model-title"
            className={cn('font-medium truncate min-w-0 flex-1', !model.enabled && 'opacity-50')}
            title={modelTitle(model)}
          >
            {modelTitle(model)}
          </span>
          {renderOrphanedBadge(model)}
          {renderDescriptionBadge(model)}
          {renderAccessBadge(model)}
          {renderCompatibilityBadge(model)}
          {renderEditButton(model)}
          {renderDefaultButton(model, pinLabel)}
          {renderDeleteButton(model)}
        </div>

        {/* Идентификатор у провайдера и комментарий — второй строкой карточки. */}
        {(model.displayName || (model.description ?? '').trim() !== '') && (
          <div className="-mt-1 min-w-0 space-y-0.5">
            {model.displayName && (
              <p
                data-testid="model-technical-name"
                className="truncate text-[0.625rem] text-muted-foreground"
                title={model.name}
              >
                {model.name}
              </p>
            )}
            {(model.description ?? '').trim() !== '' && (
              <p className="text-[0.625rem] text-muted-foreground break-words">
                {model.description}
              </p>
            )}
          </div>
        )}

        {/* Контекстное окно + включение */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="shrink-0 text-[0.6875rem] text-muted-foreground">
            {t('admin.models.context')}
          </span>
          <div className="w-24 shrink-0">{renderContextInput(model)}</div>
          <span className="ml-auto shrink-0 text-[0.6875rem] text-muted-foreground">
            {t('admin.models.enabledCol')}
          </span>
          {renderEnabledButton(model)}
        </div>

        {/* Цены: подписи полей сохраняют смысл ввода/выхода без тултипа */}
        <div className="flex items-end gap-2 min-w-0">
          <span className="shrink-0 text-[0.6875rem] text-muted-foreground">
            {t('admin.models.prices')}
          </span>
          <CurrencyPicker
            value={currency}
            onChange={(next) => setCurrency(model, next)}
            className="h-[var(--control-height-touch)] w-[var(--control-height-touch)]"
          />
          <div className="flex-1 min-w-0">
            <div className="grid grid-cols-4 gap-1 mb-0.5">
              <span className="truncate text-center text-[0.5625rem] text-muted-foreground">
                {t('admin.models.priceInShort')}
              </span>
              <span className="truncate text-center text-[0.5625rem] text-muted-foreground">
                {t('admin.models.priceOutShort')}
              </span>
              <span className="truncate text-center text-[0.5625rem] text-muted-foreground">
                {t('admin.models.priceCrShort')}
              </span>
              <span className="truncate text-center text-[0.5625rem] text-muted-foreground">
                {t('admin.models.priceCwShort')}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1">
              {renderPriceInput(
                model,
                'in',
                editing?.inputPrice ?? model.input_price ?? '',
                (value) => updatePriceField(model.id, 'inputPrice', value),
                formatPrice(model.input_price, currency) || t('admin.models.priceInTitle'),
              )}
              {renderPriceInput(
                model,
                'out',
                editing?.outputPrice ?? model.output_price ?? '',
                (value) => updatePriceField(model.id, 'outputPrice', value),
                formatPrice(model.output_price, currency) || t('admin.models.priceOutTitle'),
              )}
              {renderPriceInput(
                model,
                'cr',
                editing?.cacheReadPrice ?? model.cache_read_price ?? '',
                (value) => updatePriceField(model.id, 'cacheReadPrice', value),
                formatPrice(model.cache_read_price, currency) || t('admin.models.priceCrTitle'),
              )}
              {renderPriceInput(
                model,
                'cw',
                editing?.cacheWritePrice ?? model.cache_write_price ?? '',
                (value) => updatePriceField(model.id, 'cacheWritePrice', value),
                formatPrice(model.cache_write_price, currency) || t('admin.models.priceCwTitle'),
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <TooltipProvider>
    <SettingsPanel
      title={t('admin.models.title')}
      meta={t('admin.models.count', { visible: visibleCount, total: totalModels, providers: enabledProviders.length })}
      scrollRef={scrollRef}
      actions={
        <Button
          onClick={() => handleFetch()}
          disabled={fetching !== null}
        >
          <Icon name="refresh" className={cn('size-3.5', fetching === 'all' && 'animate-spin')} />
          {t('admin.models.syncAll')}
        </Button>
      }
    >
      {/* Поиск и добавление — базовые элементы панели: видны без раскрытия
          дополнительных настроек и стоят первыми (владелец: «перенести вверх»). */}
      <SettingsSection id="models-filters">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <TextField
            id="models-search"
            label={t('admin.models.search')}
            tooltip={t('settings.help.models.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('admin.models.searchPlaceholder')}
            aria-label={t('admin.models.searchPlaceholder')}
            containerClassName="min-w-0 flex-1"
          />
          <Button
            variant="outline"
            onClick={openAddForm}
            className="shrink-0 border-dashed hover:border-solid hover:bg-muted"
            data-testid="models-add-button"
          >
            <Icon name="add" className="size-3.5" />
            {t('admin.models.add')}
          </Button>
        </div>
      </SettingsSection>

      {/* Сообщения */}
      {fetchMsg && (
        <div className="bg-status-success/10 border border-status-success/30 rounded-lg p-3 text-sm text-status-success min-w-0 break-words">
          {fetchMsg}
        </div>
      )}
      {fetchError && (
        <div className="bg-status-error/10 border border-status-error/30 rounded-lg p-3 text-sm text-status-error min-w-0 break-words">
          {fetchError}
        </div>
      )}
      {/* Ошибка удаления модели — видимый блок в панели, а не тост-однодневка. */}
      {deleteError && (
        <div
          data-testid="models-delete-error"
          role="alert"
          className="flex items-start gap-2 bg-status-error/10 border border-status-error/30 rounded-lg p-3 text-sm text-status-error min-w-0 break-words"
        >
          <Icon name="error-warning" className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{deleteError}</span>
          <button
            onClick={() => setDeleteError('')}
            className="ml-auto size-[var(--control-height)] inline-flex items-center justify-center shrink-0 opacity-70 hover:opacity-100"
            aria-label={t('common.close')}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      )}

      {/* Модель по умолчанию для новых сессий: пара provider+model уровня инстанса */}
      <SettingsSection
        id="models-default"
        title={t('admin.models.defaultModelSection')}
        description={t('admin.models.defaultModelSectionHint')}
        tooltip={t('settings.help.models.section.models-default')}
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <SelectField
            label={t('admin.models.defaultProvider')}
            tooltip={t('settings.help.models.defaultProvider')}
            value={pairProvider}
            onValueChange={handleDefaultProviderChange}
            ariaLabel={t('admin.models.defaultProvider')}
            disabled={defaultSaving}
            triggerTestId="default-model-provider"
          >
            <SelectContent>
              {allProviders.map((p) => (
                <SelectItem key={p} value={p}>{p}</SelectItem>
              ))}
            </SelectContent>
          </SelectField>
          <SelectField
            label={t('admin.models.defaultModelLabel')}
            tooltip={t('settings.help.models.defaultModelLabel')}
            value={pairModel}
            onValueChange={handleDefaultModelChange}
            ariaLabel={t('admin.models.defaultModelLabel')}
            disabled={defaultSaving || !pairProvider}
            triggerTestId="default-model-model"
          >
            <SelectContent>
              {pairModelOptions.map((m) => (
                <SelectItem key={m.id} value={m.name}>{m.name}</SelectItem>
              ))}
            </SelectContent>
          </SelectField>
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Button
            variant="outline"
            onClick={handleResetDefaultModel}
            disabled={!isOverridden || defaultSaving}
            data-testid="default-model-reset"
          >
            {t('admin.models.resetDefault')}
          </Button>
          {defaultError && (
            <span className="text-xs text-status-error min-w-0 break-words">{defaultError}</span>
          )}
        </div>
      </SettingsSection>

      {/* Дополнительные фильтры списка */}
      <SettingsSection id="models-filters-advanced" advanced>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <SelectField
            label={t('admin.models.allProviders')}
            tooltip={t('settings.help.models.filterProvider')}
            value={filterProvider}
            onValueChange={handleFilterProviderChange}
            ariaLabel={t('admin.models.allProviders')}
          >
            <SelectContent>
              <SelectItem value="">{t('admin.models.allProviders')}</SelectItem>
              {allProviders.map((p) => (
                <SelectItem key={p} value={p}>{p}</SelectItem>
              ))}
              {orphanProviderNames.map((p) => (
                <SelectItem key={`orphan:${p}`} value={p} data-testid="models-filter-orphaned">
                  {t('admin.models.orphanedFilterOption', { provider: p })}
                </SelectItem>
              ))}
            </SelectContent>
          </SelectField>
          <SelectField
            label={t('admin.models.modality')}
            tooltip={t('settings.help.models.filterModality')}
            value={filterModality}
            onValueChange={setFilterModality}
            ariaLabel={t('admin.models.modality')}
          >
            <SelectContent>
              <SelectItem value="">{t('admin.models.modalityAny')}</SelectItem>
              {MODEL_MODALITIES.map((m) => (
                <SelectItem key={m} value={m}>{t(`admin.models.modality.${m}`)}</SelectItem>
              ))}
            </SelectContent>
          </SelectField>
          <ToggleField
            label={t('admin.models.onlyEnabled')}
            tooltip={t('settings.help.models.onlyEnabled')}
            enabled={onlyEnabled}
            onToggle={() => setOnlyEnabled((v) => !v)}
          />
        </div>
      </SettingsSection>

      {/* Форма добавления — открывается кнопкой «Добавить модель», поэтому
          не «дополнительная»: секция монтируется только по клику. */}
      {showAddForm && (
        <SettingsSection
          id="models-add-manual"
          title={editingModel ? t('admin.models.editManual') : t('admin.models.addManual')}
        >
          {addError && (
            <div className="bg-status-error/10 border border-status-error/30 rounded p-2 text-xs text-status-error min-w-0 break-words">
              {addError}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <SelectField
              label={t('admin.models.provider')}
              tooltip={t('settings.help.models.provider')}
              value={addProvider}
              onValueChange={setAddProvider}
              ariaLabel={t('admin.models.provider')}
              disabled={!!editingModel}
            >
              <SelectContent>
                <SelectItem value="">—</SelectItem>
                {allProviders.map((p) => (
                  <SelectItem key={p} value={p}>{p}</SelectItem>
                ))}
              </SelectContent>
            </SelectField>
            <TextField
              label={t('admin.models.name')}
              tooltip={t('settings.help.models.name')}
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleAddModel()}
              placeholder="gpt-4o"
              disabled={!!editingModel}
            />
            <TextField
              label={t('admin.models.displayName')}
              tooltip={t('settings.help.models.displayName')}
              value={addDisplayName}
              onChange={(e) => setAddDisplayName(e.target.value)}
              placeholder={addName || 'GPT-4o'}
              maxLength={120}
              data-testid="model-display-name-input"
            />
            <NumberField
              label={t('admin.models.contextK')}
              tooltip={t('settings.help.models.contextK')}
              value={addCtx}
              onChange={(e) => setAddCtx(e.target.value)}
              placeholder="128"
              step={1}
              min={0}
              className="sm:w-full"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
              <NumberField
                label={t('admin.models.priceIn')}
                tooltip={t('settings.help.models.priceIn')}
                value={addInPrice}
                onChange={(e) => setAddInPrice(e.target.value)}
                placeholder="0.15"
                step={0.01}
                min={0}
                className="sm:w-full"
              />
              <NumberField
                label={t('admin.models.priceOut')}
                tooltip={t('settings.help.models.priceOut')}
                value={addOutPrice}
                onChange={(e) => setAddOutPrice(e.target.value)}
                placeholder="0.60"
                step={0.01}
                min={0}
                className="sm:w-full"
              />
            </div>
          </div>
          <CompatibilityFields
            key={editingModel?.id ?? 'new'}
            draft={compatibility}
            onChange={setCompatibility}
            saved={hadCompatibility}
          />
          <TextArea
            label={t('admin.models.description')}
            tooltip={t('settings.help.models.description')}
            value={addDescription}
            onChange={(e) => setAddDescription(e.target.value)}
            rows={2}
            placeholder={t('admin.models.descriptionPlaceholder')}
            data-testid="model-description-input"
          />
          {/* ACL модели: пусто — доступна всем (семантика словами внутри секции).
              Заголовок — `span`, а не `SettingsField`: внутри свои поля кита,
              и вложенный `<label>` дал бы невалидную разметку. */}
          <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3">
            <span className="inline-flex w-fit max-w-full items-center gap-1.5 text-sm font-medium text-foreground">
              {t('admin.models.access.title')}
              <FieldTooltip text={t('settings.help.models.access')} />
            </span>
            <ModelAccessFields
              draft={accessDraft}
              onChange={setAccessDraft}
              testIdPrefix="model-access"
              userOptions={accessUserOptions}
              groupOptions={accessGroupOptions}
              usersFallback={usersFallback}
              groupsFallback={groupsFallback}
              usersLoadFailed={hasUsersFeature && usersDirectory.failed}
              groupsLoadFailed={hasUsersFeature && groupsCatalog.failed}
            />
          </div>
          <SettingsActions
            onSave={handleAddModel}
            onCancel={closeAddForm}
            saving={addSaving}
            saveLabel={editingModel ? t('admin.models.save') : t('admin.models.addButton')}
            cancelLabel={t('admin.models.cancel')}
            saveTestId="model-add-save"
            cancelTestId="model-add-cancel"
          />
        </SettingsSection>
      )}

      {/* Массовое редактирование: панель действий по выбранным строкам.
          Имя модели и провайдер не правятся — это ключ записи. */}
      {selectedIds.length > 0 && (
        <div
          data-testid="models-bulk-bar"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-surface-card px-3 py-2 min-w-0"
        >
          <span className="text-xs font-medium text-foreground" data-testid="models-bulk-count">
            {t('admin.models.bulk.selected', { count: selectedIds.length })}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              onClick={() => void runBulk({ enabled: true })}
              disabled={bulkBusy}
              data-testid="models-bulk-enable"
            >
              {t('admin.models.bulk.enable')}
            </Button>
            <Button
              variant="outline"
              onClick={() => void runBulk({ enabled: false })}
              disabled={bulkBusy}
              data-testid="models-bulk-disable"
            >
              {t('admin.models.bulk.disable')}
            </Button>
            <Button
              variant="outline"
              onClick={() => openBulkDialog('access')}
              disabled={bulkBusy}
              data-testid="models-bulk-access"
            >
              {t('admin.models.bulk.access')}
            </Button>
            <Button
              variant="outline"
              onClick={() => openBulkDialog('fields')}
              disabled={bulkBusy}
              data-testid="models-bulk-currency"
            >
              {t('admin.models.bulk.currency')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => { setSelectedIds([]); selectAnchorRef.current = null }}
              disabled={bulkBusy}
              data-testid="models-bulk-clear"
            >
              {t('admin.models.bulk.clear')}
            </Button>
          </div>
          <p className="w-full text-[0.625rem] text-muted-foreground min-w-0 break-words">
            {t('admin.models.bulk.keyHint')}
          </p>
        </div>
      )}

      {/* Результат батча: «обновлено N, пропущено M» + причины по каждой модели. */}
      {bulkResult && (
        <div
          data-testid="models-bulk-result"
          role="status"
          aria-live="polite"
          className="flex flex-col gap-1 bg-status-success/10 border border-status-success/30 rounded-lg p-3 text-sm text-status-success min-w-0 break-words"
        >
          <div className="flex items-start gap-2 min-w-0">
            <span className="min-w-0 break-words">
              {t('admin.models.bulk.result', {
                updated: bulkResult.updated,
                skipped: bulkResult.skipped.length,
              })}
            </span>
            <button
              onClick={() => setBulkResult(null)}
              className="ml-auto size-[var(--control-height)] inline-flex items-center justify-center shrink-0 opacity-70 hover:opacity-100"
              aria-label={t('common.close')}
            >
              <Icon name="close" className="size-4" />
            </button>
          </div>
          {bulkResult.skipped.length > 0 && (
            <ul className="flex flex-col gap-0.5 text-[0.6875rem] min-w-0">
              {bulkResult.skipped.map((entry) => (
                <li key={entry.id} data-testid={`models-bulk-skipped-${entry.id}`} className="min-w-0 break-words">
                  {t('admin.models.bulk.skippedEntry', {
                    id: entry.id,
                    reason: describeSkipReason(entry.reason),
                  })}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {/* Отказ батча: при `400` сервер не записал ничего, выбор сохранён. */}
      {bulkError && (
        <div
          data-testid="models-bulk-error"
          role="alert"
          className="flex items-start gap-2 bg-status-error/10 border border-status-error/30 rounded-lg p-3 text-sm text-status-error min-w-0 break-words"
        >
          <Icon name="error-warning" className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{bulkError}</span>
          <button
            onClick={() => setBulkError('')}
            className="ml-auto size-[var(--control-height)] inline-flex items-center justify-center shrink-0 opacity-70 hover:opacity-100"
            aria-label={t('common.close')}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      )}

      {/* Диалог «Изменить выбранные»: те же поля ACL + `enabled`/`currency`,
          режим — «только доступ» или «выбранные поля». */}
      <Dialog
        open={bulkOpen}
        onOpenChange={(open) => {
          if (!open) setBulkOpen(false)
        }}
      >
        <DialogContent data-testid="models-bulk-dialog" className="sm:max-w-2xl">
          <div className="flex flex-col gap-1 min-w-0">
            <h2 className="text-sm font-medium text-foreground min-w-0 break-words">
              {t('admin.models.bulk.dialogTitle', { count: selectedIds.length })}
            </h2>
            <p className="text-xs text-muted-foreground min-w-0 break-words">
              {t('admin.models.bulk.keyHint')}
            </p>
          </div>
          {/* Режим — как в остальных местах кита: подпись `span`, а не `<label>`
              (иначе клик по сегменту уходил бы в первый контрол группы). */}
          <div className="flex flex-col gap-1 min-w-0">
            <span className="text-xs font-medium text-foreground">
              {t('admin.models.bulk.modeLabel')}
            </span>
            <SegmentedControl
              value={bulkMode}
              options={[
                { value: 'access', label: t('admin.models.bulk.mode.access') },
                { value: 'fields', label: t('admin.models.bulk.mode.fields') },
              ]}
              onChange={(mode) => setBulkMode(mode)}
              ariaLabel={t('admin.models.bulk.modeLabel')}
              className="w-full"
            />
          </div>
          {bulkMode === 'fields' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <SelectField
                label={t('admin.models.bulk.enabledLabel')}
                value={bulkEnabled}
                onValueChange={(value) => setBulkEnabled(value as '' | 'on' | 'off')}
                ariaLabel={t('admin.models.bulk.enabledLabel')}
                triggerTestId="models-bulk-enabled"
              >
                <SelectContent>
                  <SelectItem value="">{t('admin.models.bulk.enabledKeep')}</SelectItem>
                  <SelectItem value="on">{t('admin.models.bulk.enable')}</SelectItem>
                  <SelectItem value="off">{t('admin.models.bulk.disable')}</SelectItem>
                </SelectContent>
              </SelectField>
              <SelectField
                label={t('admin.models.bulk.currencyLabel')}
                value={bulkCurrency}
                onValueChange={setBulkCurrency}
                ariaLabel={t('admin.models.bulk.currencyLabel')}
                triggerTestId="models-bulk-currency-select"
              >
                <SelectContent>
                  <SelectItem value="">{t('admin.models.bulk.currencyKeep')}</SelectItem>
                  {CURRENCY_OPTIONS.map((currency) => (
                    <SelectItem key={currency} value={currency}>
                      {currencySymbol(currency)} {t(`admin.models.currency.${currency}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectField>
            </div>
          )}
          <ModelAccessFields
            draft={bulkAccess}
            onChange={setBulkAccess}
            testIdPrefix="models-bulk-access-field"
            userOptions={bulkUserOptions}
            groupOptions={bulkGroupOptions}
            usersFallback={usersFallback}
            groupsFallback={groupsFallback}
            usersLoadFailed={hasUsersFeature && usersDirectory.failed}
            groupsLoadFailed={hasUsersFeature && groupsCatalog.failed}
          />
          <SettingsActions
            onSave={applyBulkDialog}
            onCancel={() => setBulkOpen(false)}
            saving={bulkBusy}
            saveLabel={t('admin.models.bulk.apply')}
            cancelLabel={t('common.cancel')}
            saveTestId="models-bulk-apply"
            cancelTestId="models-bulk-cancel"
          />
        </DialogContent>
      </Dialog>

      {/* Содержимое */}
      {loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="bg-background rounded-lg border p-4 animate-pulse">
              <div className="h-4 bg-muted rounded w-32 mb-3" />
              <div className="space-y-2">
                {[1, 2].map((j) => (
                  <div key={j} className="h-3 bg-muted rounded w-64" />
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <SettingsSection>
          <p className="py-4 text-center text-muted-foreground">
            {searchActive
              ? t('admin.models.searchEmpty', { query: search.trim() })
              : t('admin.models.empty')}
          </p>
        </SettingsSection>
      ) : (
        // Таблица без собственного скролла: вертикальный скролл — тело панели
        // (ADR-072). Шапка колонок — sticky относительно тела панели.
        <div
          ref={tableRef}
          data-testid="models-scroll"
          className="min-w-0 rounded-lg border border-border"
        >
          <div className={cn(!isPhone && 'min-w-[35rem]')}>
            {/* Шапка колонок — одна на всю таблицу. На телефоне колонки
                перестроены в карточку, поэтому шапка — компактная легенда. */}
            {isPhone ? (
              <div className="sticky top-0 z-10 flex items-center gap-2 rounded-t-lg px-3 py-2 text-[0.6875rem] font-medium text-muted-foreground border-b bg-muted">
                {renderSelectAll()}
                <span className="flex-1 min-w-0 truncate">{t('admin.models.model')}</span>
                <span className="min-w-0 shrink truncate text-right">
                  {t('admin.models.context')} · {t('admin.models.prices')} · {t('admin.models.enabledCol')}
                </span>
              </div>
            ) : (
              <div className="sticky top-0 z-10 flex gap-2 rounded-t-lg px-4 py-2 text-[0.6875rem] font-medium text-muted-foreground border-b bg-muted">
                <span className="flex flex-1 min-w-0 items-center gap-2 pl-1">
                  {renderSelectAll()}
                  <span className="min-w-0 truncate">{t('admin.models.model')}</span>
                </span>
                <span className="w-20 shrink-0 text-center">{t('admin.models.context')}</span>
                <span className="w-[8.75rem] shrink-0 text-center">{t('admin.models.prices')}</span>
                <span className="w-[4.375rem] shrink-0 text-center">{t('admin.models.enabledCol')}</span>
                <span className="w-10 shrink-0 text-center">{t('admin.models.defaultCol')}</span>
                <span className="w-8 shrink-0" />
              </div>
            )}
            <div
              ref={virtualListRef}
              data-testid="models-virtual-list"
              className="relative"
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                const item = items[vItem.index]!
                return (
                  <div
                    key={vItem.key}
                    data-index={vItem.index}
                    ref={virtualizer.measureElement}
                    className="absolute left-0 top-0 w-full"
                    style={{ transform: `translateY(${vItem.start - scrollMargin}px)` }}
                  >
                    {item.kind === 'group'
                      ? renderGroupHeader(item)
                      : item.kind === 'model'
                        ? (isPhone ? renderModelRowPhone(item) : renderModelRow(item))
                        : null}
                  </div>
                )
              })}
            </div>
          </div>
          {/* Sentinel автоподгрузки: следующий offset подгружается при
              приближении к концу списка (IntersectionObserver ниже). */}
          {nextOffset !== null && (
            <div
              ref={loadMoreRef}
              data-testid="models-auto-load-sentinel"
              aria-busy={loadingMore || undefined}
              className="flex min-h-4 items-center justify-center gap-1.5 py-1.5 text-xs text-muted-foreground"
            >
              {loadingMore && (
                <>
                  <Icon name="loader-2" className="size-3.5 animate-spin" />
                  {t('admin.models.loadingMore')}
                </>
              )}
            </div>
          )}
        </div>
      )}

    </SettingsPanel>
    </TooltipProvider>
  )
}
