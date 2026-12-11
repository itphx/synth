// ADR-156: раздел «Балансиры» — модель-группы (несколько пар провайдер+модель
// под одним именем в селекте чата).
//
// ## Почему отдельная страница настроек, а не секция в «Моделях»
//
// `ModelsPanel` — один `SettingsPanel` без внутренних вкладок (кит знает
// `SegmentedControl` только внутри диалогов), и у него своё состояние списка:
// поиск, фильтр по провайдеру/модальности, страница каталога, выбор строк для
// массового редактирования. Вторая сущность в той же панели неизбежно делит это
// состояние (поиск по моделям фильтровал бы балансиры, а «выбрать все» тянуло бы
// два разных множества) — либо требует второго набора всех этих контролов.
// Отдельный раздел в группе «AI и модели» даёт своё состояние, свой заголовок в
// каталоге настроек (поиск и переход) и не трогает рабочий список моделей.
//
// ## Что показывает
//
// Список: `displayName ?? id`, бейдж стратегии, число вариантов, признак
// «ограничена» (ACL группы непустая) и кнопки правки/удаления/«Проверить».
// «Проверить» — диагностика сервера (`GET /:id/resolution`): какие варианты
// сейчас живы и почему остальные нет (`provider_disabled`/`model_missing`/
// `access_denied`/`project_forbidden`/деградация).
//
// ## Валидация
//
// Черновик проверяется **до** отправки теми же правилами, что сервер
// (`validateModelGroupDraft` из `lib/api/modelGroups`, контракт shared): slug,
// 1..16 вариантов, уникальные пары, границы priority/weight. Ошибки — по-строчно
// (`variants.<i>.provider`), у строки варианта подписано своё поле.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  synthApi,
  emptyModelAccessDraft,
  emptyModelGroupDraft,
  emptyVariantDraft,
  modelAccessBody,
  modelAccessDraftOf,
  modelGroupDraftOf,
  modelGroupInputOf,
  modelGroupTitle,
  validateModelGroupDraft,
  type ModelAccessDraft,
  type ModelGroupDoc,
  type ModelGroupDraft,
  type ModelGroupDraftErrors,
  type ModelGroupResolution,
  type ModelGroupStrategy,
} from '@/lib/api/synthApi'
// Subpath `/types`, не корень: корень пакета реэкспортирует `config/`
// (`node:os`/`node:fs`) — в браузерном бандле это валит UI.
import { MODEL_GROUP_MAX_VARIANTS, MODEL_GROUP_STRATEGIES } from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { useGroupsCatalog } from '@/hooks/useGroupsCatalog'
import { useUsersDirectory } from '@/hooks/useUsersDirectory'
import { useInstanceCapabilitiesStore, selectHasFeature } from '@/stores/instanceCapabilitiesStore'
import { useProvidersStore } from '@/stores/providersStore'
import { confirm } from '@/lib/confirm'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'
import { Icon } from '../icon/Icon'
import { SelectContent, SelectItem } from '../ui/select'
import { TooltipProvider } from '../ui/tooltip'
import {
  FieldTooltip,
  ModelPairSelect,
  NumberField,
  SettingsActions,
  SettingsPanel,
  SettingsSection,
  SelectField,
  TextArea,
  TextField,
  ToggleField,
} from '../ui/settings'
import { ModelAccessFields, accessOptions } from './ModelAccessFields'

/** Размер страницы реестра (сервер: по умолчанию 100, потолок 200). */
const GROUPS_PAGE_LIMIT = 100

/** Плоский список строк: элемент таблицы (модели-группы). */
type GroupRow = ModelGroupDoc

/**
 * Тип ошибки записи с полем (`400 VALIDATION_ERROR` + `details.field`): сервер
 * возвращает его, когда форма прошла клиентскую проверку, но пара не найдена в
 * каталоге (`details.field:'variants'` + `provider`/`model`).
 */
interface FieldError {
  message: string
  field?: string
  provider?: string
  model?: string
}

function fieldErrorOf(err: unknown): FieldError {
  const e = err as { message?: unknown; details?: unknown } | null
  const details = (e?.details && typeof e.details === 'object' ? e.details : {}) as Record<string, unknown>
  return {
    message: typeof e?.message === 'string' ? e.message : '',
    ...(typeof details.field === 'string' ? { field: details.field } : {}),
    ...(typeof details.provider === 'string' ? { provider: details.provider } : {}),
    ...(typeof details.model === 'string' ? { model: details.model } : {}),
  }
}

/** Подпись причины отказа варианта (код → i18n; неизвестный код — как есть). */
function rejectionLabel(
  rejection: { code: string; reason: string },
  t: (key: string) => string,
): string {
  const key = `admin.modelGroups.rejection.${rejection.code}`
  const label = t(key)
  return label === key ? rejection.reason || rejection.code : label
}

export const ModelGroupsPanel = () => {
  const { t } = useI18n()
  const { deviceType } = useDevice()
  const isPhone = deviceType === 'phone'

  const scrollRef = useRef<HTMLElement | null>(null)

  const [groups, setGroups] = useState<GroupRow[]>([])
  const [total, setTotal] = useState(0)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState('')

  // Форма (создание/правка) — один черновик на панель: одновременно правится
  // одна группа.
  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<ModelGroupDraft>(() => emptyModelGroupDraft())
  const [accessDraft, setAccessDraft] = useState<ModelAccessDraft>(() => emptyModelAccessDraft())
  const [errors, setErrors] = useState<ModelGroupDraftErrors>({})
  const [formError, setFormError] = useState<FieldError | null>(null)
  const [saving, setSaving] = useState(false)

  // Диагностика «Проверить»: id группы + результат (по одной за раз — панель
  // показывает раскрытый блок под списком).
  const [probingId, setProbingId] = useState<string | null>(null)
  const [resolution, setResolution] = useState<{ id: string; data: ModelGroupResolution } | null>(null)
  const [resolutionError, setResolutionError] = useState<{ id: string; message: string } | null>(null)

  const [deleteError, setDeleteError] = useState('')

  /**
   * Каталоги для ACL — тот же источник, что у формы модели
   * (`useUsersDirectory`/`useGroupsCatalog`, фича `users`): пока форма
   * закрыта, каталоги не грузятся.
   */
  const hasUsersFeature = useInstanceCapabilitiesStore(selectHasFeature('users'))
  const usersDirectory = useUsersDirectory(formOpen && hasUsersFeature)
  const groupsCatalog = useGroupsCatalog(formOpen && hasUsersFeature)

  /** Провайдеры/модели для каскада «провайдер → модель» в строке варианта. */
  const providers = useProvidersStore((s) => s.providers)
  const catalogModels = useProvidersStore((s) => s.catalogModels)
  const loadProviders = useProvidersStore((s) => s.loadProviders)
  const loadCatalogModels = useProvidersStore((s) => s.loadCatalogModels)
  const catalogModelsLoaded = useProvidersStore((s) => s.catalogLoaded)

  /** Загрузка первой страницы реестра (и перечитывание по событию каталога). */
  const load = useCallback(async () => {
    setLoading(true)
    setListError('')
    try {
      const page = await synthApi.listModelGroups({ limit: GROUPS_PAGE_LIMIT })
      setGroups(page.groups)
      setTotal(page.total)
      setNextOffset(page.next_offset)
    } catch (err) {
      setListError(err instanceof Error ? err.message : t('admin.modelGroups.loadError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * Каталог изменился (`models.updated`, `action:'group'`) — перечитываем
   * реестр. Стор поднимает `revision` на каждое событие; первый рендер грузит
   * данные своим эффектом выше, поэтому реакция — только на изменение счётчика.
   */
  const catalogRevision = useProvidersStore((s) => s.revision)
  const revisionRef = useRef(catalogRevision)
  useEffect(() => {
    if (revisionRef.current === catalogRevision) return
    revisionRef.current = catalogRevision
    void load()
  }, [catalogRevision, load])

  // Провайдеры нужны для иконок и каскада — грузим при открытии формы.
  useEffect(() => {
    if (!formOpen) return
    if (providers.length === 0) void loadProviders()
    if (!catalogModelsLoaded) void loadCatalogModels()
  }, [formOpen, providers.length, catalogModelsLoaded, loadProviders, loadCatalogModels])

  const loadMore = async () => {
    if (nextOffset === null || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await synthApi.listModelGroups({ limit: GROUPS_PAGE_LIMIT, offset: nextOffset })
      setGroups((prev) => {
        const known = new Set(prev.map((group) => group.id))
        return [...prev, ...page.groups.filter((group) => !known.has(group.id))]
      })
      setTotal(page.total)
      setNextOffset(page.next_offset)
    } catch (err) {
      setListError(err instanceof Error ? err.message : t('admin.modelGroups.loadError'))
    } finally {
      setLoadingMore(false)
    }
  }

  const openCreate = () => {
    setEditingId(null)
    setDraft(emptyModelGroupDraft())
    setAccessDraft(emptyModelAccessDraft())
    setErrors({})
    setFormError(null)
    setFormOpen(true)
  }

  const openEdit = (group: ModelGroupDoc) => {
    setEditingId(group.id)
    setDraft(modelGroupDraftOf(group))
    setAccessDraft(modelAccessDraftOf(group.access))
    setErrors({})
    setFormError(null)
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditingId(null)
    setErrors({})
    setFormError(null)
  }

  const patchVariant = (index: number, patch: Partial<ModelGroupDraft['variants'][number]>) => {
    setDraft((prev) => ({
      ...prev,
      variants: prev.variants.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    }))
  }

  const addVariant = () => {
    setDraft((prev) => ({
      ...prev,
      variants: [...prev.variants, emptyVariantDraft()].slice(0, MODEL_GROUP_MAX_VARIANTS),
    }))
  }

  const removeVariant = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      // Последнюю строку не убираем: пустой список сервер отвергнет
      // (`Нужен хотя бы один вариант`), и человек остался бы без поля.
      variants: prev.variants.length <= 1
        ? prev.variants
        : prev.variants.filter((_, i) => i !== index),
    }))
  }

  const save = async () => {
    const nextErrors = validateModelGroupDraft(draft, { allowIdEdit: editingId === null })
    setErrors(nextErrors)
    setFormError(null)
    if (Object.keys(nextErrors).length > 0) return

    setSaving(true)
    try {
      const input = modelGroupInputOf(draft, { access: modelAccessBody(accessDraft) })
      if (editingId === null) {
        await synthApi.saveModelGroup(input)
      } else {
        // `PATCH` — id из пути неизменяем: тело без `id`.
        const { id: _id, ...patch } = input
        await synthApi.updateModelGroup(editingId, patch)
      }
      closeForm()
      await load()
    } catch (err) {
      setFormError(fieldErrorOf(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (group: ModelGroupDoc) => {
    const title = modelGroupTitle(group)
    const ok = await confirm({
      title: t('admin.modelGroups.deleteTitle'),
      message: t('admin.modelGroups.deleteMessage', { title }),
      confirmLabel: t('common.delete'),
      variant: 'danger',
    })
    if (!ok) return
    setDeleteError('')
    try {
      await synthApi.deleteModelGroup(group.id)
      if (resolution?.id === group.id) setResolution(null)
      if (probingId === group.id) setProbingId(null)
      await load()
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : t('admin.modelGroups.deleteError'))
    }
  }

  const probe = async (group: ModelGroupDoc) => {
    // Повторный клик по той же группе закрывает диагностику.
    if (probingId === group.id && resolution?.id === group.id) {
      setProbingId(null)
      setResolution(null)
      setResolutionError(null)
      return
    }
    setProbingId(group.id)
    setResolution(null)
    setResolutionError(null)
    try {
      const data = await synthApi.resolveModelGroup(group.id)
      setResolution({ id: group.id, data })
    } catch (err) {
      setResolutionError({
        id: group.id,
        message: err instanceof Error ? err.message : t('admin.modelGroups.resolveError'),
      })
    }
  }

  /** Провайдеры для каскада строки: `ModelPairSelect` фильтрует сам. */
  const pairProviders = useMemo(
    () => providers.map((p) => ({ name: p.name, enabled: p.enabled })),
    [providers],
  )
  const pairModels = useMemo(
    () => catalogModels.map((m) => ({ name: m.name, provider: m.provider, enabled: m.enabled })),
    [catalogModels],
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
  const usersFallback = !hasUsersFeature || usersDirectory.failed || usersDirectory.users.length === 0
  const groupsFallback = !hasUsersFeature || groupsCatalog.failed || groupsCatalog.groups.length === 0

  /** Ограничение ACL задано (группа не «доступна всем»). */
  const isRestricted = (group: ModelGroupDoc): boolean => {
    const access = group.access
    if (!access) return false
    return (
      (access.allowRoles?.length ?? 0) > 0
      || (access.allowUsers?.length ?? 0) > 0
      || (access.allowGroups?.length ?? 0) > 0
      || (access.denyRoles?.length ?? 0) > 0
    )
  }

  /** Подпись стратегии (`priority`/`least_busy`/`round_robin`). */
  const strategyLabel = (strategy: string): string => t(`admin.modelGroups.strategy.${strategy}`)

  return (
    <TooltipProvider>
      <SettingsPanel
        title={t('admin.modelGroups.title')}
        description={t('admin.modelGroups.description')}
        meta={t('admin.modelGroups.count', { visible: groups.length, total })}
        scrollRef={scrollRef}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={() => void load()} disabled={loading}>
              <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
              {t('admin.modelGroups.refresh')}
            </Button>
            <Button onClick={openCreate} data-testid="model-groups-add">
              <Icon name="add" className="size-3.5" />
              {t('admin.modelGroups.add')}
            </Button>
          </div>
        }
      >
        {listError && (
          <div
            data-testid="model-groups-load-error"
            role="alert"
            className="flex items-start gap-2 bg-status-error/10 border border-status-error/30 rounded-lg p-3 text-sm text-status-error min-w-0 break-words"
          >
            <Icon name="error-warning" className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">{listError}</span>
          </div>
        )}
        {deleteError && (
          <div
            data-testid="model-groups-delete-error"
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

        {/* Форма: создание/правка. Секция монтируется по кнопке — так же, как
            форма модели, и не занимает место в списке. */}
        {formOpen && (
          <SettingsSection
            id="model-groups-form"
            title={editingId ? t('admin.modelGroups.editTitle') : t('admin.modelGroups.createTitle')}
            description={t('admin.modelGroups.formHint')}
          >
            {formError && (
              <div
                data-testid="model-groups-form-error"
                role="alert"
                className="bg-status-error/10 border border-status-error/30 rounded-lg p-2 text-xs text-status-error min-w-0 break-words"
              >
                {formError.message || t('admin.modelGroups.saveError')}
                {/* Причина «пары нет в каталоге» приходит полем — показываем,
                    какая именно, иначе человек не поймёт, что править. */}
                {formError.provider && formError.model && (
                  <span className="ml-1 font-mono">
                    {formError.provider}/{formError.model}
                  </span>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <TextField
                label={t('admin.modelGroups.idLabel')}
                tooltip={t('admin.modelGroups.idHint')}
                value={draft.id}
                onChange={(e) => setDraft((prev) => ({ ...prev, id: e.target.value }))}
                placeholder="fast-chat"
                mono
                // Правка: id — ключ записи и путь API, переименование запрещено
                // (сервер отвергнет смену id тела).
                disabled={editingId !== null}
                error={errors.id ? t(errors.id) : undefined}
                data-testid="model-group-id-input"
              />
              <TextField
                label={t('admin.modelGroups.displayName')}
                tooltip={t('admin.modelGroups.displayNameHint')}
                value={draft.displayName}
                onChange={(e) => setDraft((prev) => ({ ...prev, displayName: e.target.value }))}
                placeholder={draft.id || t('admin.modelGroups.displayNamePlaceholder')}
                data-testid="model-group-display-name-input"
              />
            </div>

            <TextArea
              label={t('admin.modelGroups.groupDescription')}
              value={draft.description}
              onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
              rows={2}
              placeholder={t('admin.modelGroups.groupDescriptionPlaceholder')}
              data-testid="model-group-description-input"
            />

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <SelectField
                label={t('admin.modelGroups.strategyLabel')}
                tooltip={t('admin.modelGroups.strategyHint')}
                value={draft.strategy}
                onValueChange={(value) => {
                  // Неизвестное значение не подставляем: `Select` отдаёт только
                  // свои пункты, но защита не лишняя — стратегия меняет поведение.
                  if (!(MODEL_GROUP_STRATEGIES as readonly string[]).includes(value)) return
                  setDraft((prev) => ({ ...prev, strategy: value as ModelGroupStrategy }))
                }}
                ariaLabel={t('admin.modelGroups.strategyLabel')}
                triggerTestId="model-group-strategy"
              >
                <SelectContent>
                  {MODEL_GROUP_STRATEGIES.map((option) => (
                    <SelectItem key={option} value={option}>
                      {t(`admin.modelGroups.strategy.${option}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectField>
              <ToggleField
                label={t('admin.modelGroups.enabled')}
                description={t('admin.modelGroups.enabledHint')}
                enabled={draft.enabled}
                onToggle={() => setDraft((prev) => ({ ...prev, enabled: !prev.enabled }))}
              />
            </div>
            {/* Пояснение выбранной стратегии — словами, а не только в подсказке:
                от неё зависит, какой вариант уйдёт в ход. */}
            <p
              className="text-xs text-muted-foreground min-w-0 break-words"
              data-testid="model-group-strategy-help"
            >
              {t(`admin.modelGroups.strategyHelp.${draft.strategy}`)}
            </p>

            {/* Варианты: повторяемые строки «провайдер → модель» + priority/weight. */}
            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-sm font-medium text-foreground">
                  {t('admin.modelGroups.variants')}
                </span>
                <FieldTooltip text={t('admin.modelGroups.variantsHint')} />
                <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                  {t('admin.modelGroups.variantsCount', {
                    count: draft.variants.length,
                    max: MODEL_GROUP_MAX_VARIANTS,
                  })}
                </span>
              </div>
              {errors.variants && (
                <p className="text-xs text-status-error min-w-0 break-words" role="alert">
                  {t(errors.variants)}
                </p>
              )}
              {draft.variants.map((row, index) => (
                <div
                  key={index}
                  data-testid={`model-group-variant-${index}`}
                  className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3"
                >
                  <ModelPairSelect
                    label={t('admin.modelGroups.variantLabel', { index: index + 1 })}
                    provider={row.provider}
                    model={row.model}
                    providers={pairProviders}
                    models={pairModels}
                    providerLabel={t('admin.modelGroups.provider')}
                    modelLabel={t('admin.modelGroups.model')}
                    filterOptions
                    onProviderChange={(provider) => patchVariant(index, { provider, model: '' })}
                    onModelChange={(model) => patchVariant(index, { model })}
                    providerTestId={`model-group-variant-${index}-provider`}
                    modelTestId={`model-group-variant-${index}-model`}
                  />
                  {(errors[`variants.${index}.provider`] || errors[`variants.${index}.model`]) && (
                    <p
                      className="text-xs text-status-error min-w-0 break-words"
                      data-testid={`model-group-variant-${index}-error`}
                      role="alert"
                    >
                      {t(errors[`variants.${index}.provider`] ?? errors[`variants.${index}.model`]!)}
                    </p>
                  )}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <NumberField
                      label={t('admin.modelGroups.priority')}
                      tooltip={t('admin.modelGroups.priorityHint')}
                      value={row.priority}
                      onChange={(e) => patchVariant(index, { priority: e.target.value })}
                      placeholder="0"
                      step={1}
                      min={0}
                      error={errors[`variants.${index}.priority`]
                        ? t(errors[`variants.${index}.priority`]!)
                        : undefined}
                      data-testid={`model-group-variant-${index}-priority`}
                    />
                    <NumberField
                      label={t('admin.modelGroups.weight')}
                      tooltip={t('admin.modelGroups.weightHint')}
                      value={row.weight}
                      onChange={(e) => patchVariant(index, { weight: e.target.value })}
                      placeholder="1"
                      step={0.01}
                      min={0}
                      error={errors[`variants.${index}.weight`]
                        ? t(errors[`variants.${index}.weight`]!)
                        : undefined}
                      data-testid={`model-group-variant-${index}-weight`}
                    />
                    <div className="flex items-end">
                      <Button
                        variant="ghost"
                        onClick={() => removeVariant(index)}
                        disabled={draft.variants.length <= 1}
                        data-testid={`model-group-variant-${index}-remove`}
                      >
                        <Icon name="delete-bin" className="size-3.5" />
                        {t('admin.modelGroups.removeVariant')}
                      </Button>
                    </div>
                  </div>
                </div>
              ))}
              <div>
                <Button
                  variant="outline"
                  onClick={addVariant}
                  disabled={draft.variants.length >= MODEL_GROUP_MAX_VARIANTS}
                  className="border-dashed hover:border-solid hover:bg-muted"
                  data-testid="model-group-variant-add"
                >
                  <Icon name="add" className="size-3.5" />
                  {t('admin.modelGroups.addVariant')}
                </Button>
              </div>
            </div>

            {/* ACL — тот же компонент, что у модели (`ModelAccessFields`). */}
            <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3">
              <span className="inline-flex w-fit max-w-full items-center gap-1.5 text-sm font-medium text-foreground">
                {t('admin.modelGroups.accessTitle')}
                <FieldTooltip text={t('admin.modelGroups.accessHint')} />
              </span>
              <ModelAccessFields
                draft={accessDraft}
                onChange={setAccessDraft}
                testIdPrefix="model-group-access"
                userOptions={accessUserOptions}
                groupOptions={accessGroupOptions}
                usersFallback={usersFallback}
                groupsFallback={groupsFallback}
                usersLoadFailed={hasUsersFeature && usersDirectory.failed}
                groupsLoadFailed={hasUsersFeature && groupsCatalog.failed}
              />
            </div>

            <SettingsActions
              onSave={() => void save()}
              onCancel={closeForm}
              saving={saving}
              saveLabel={editingId ? t('admin.modelGroups.save') : t('admin.modelGroups.create')}
              cancelLabel={t('common.cancel')}
              saveTestId="model-group-save"
              cancelTestId="model-group-cancel"
            />
          </SettingsSection>
        )}

        {/* Список групп. */}
        {loading && groups.length === 0 ? (
          <SettingsSection>
            <div
              className="flex items-center gap-2 py-4 text-sm text-muted-foreground"
              aria-busy="true"
              data-testid="model-groups-loading"
            >
              <Icon name="loader-2" className="size-4 animate-spin" />
              {t('admin.modelGroups.loading')}
            </div>
          </SettingsSection>
        ) : groups.length === 0 ? (
          <SettingsSection>
            <p className="py-4 text-center text-muted-foreground" data-testid="model-groups-empty">
              {t('admin.modelGroups.empty')}
            </p>
          </SettingsSection>
        ) : (
          <SettingsSection
            id="model-groups-list"
            title={t('admin.modelGroups.listTitle')}
            description={t('admin.modelGroups.listHint')}
          >
            <div
              className="flex min-w-0 flex-col gap-2"
              data-testid="model-groups-list"
              aria-busy={loading || undefined}
            >
              {groups.map((group) => {
                const title = modelGroupTitle(group)
                const restricted = isRestricted(group)
                const probing = probingId === group.id
                return (
                  <div
                    key={group.id}
                    data-testid={`model-group-row-${group.id}`}
                    // Телефон: карточка (заголовок, метаданные, кнопки в ряд);
                    // планшет/десктоп: строка списка. Горизонтального скролла нет.
                    className={cn(
                      'flex min-w-0 gap-2 rounded-lg border border-border p-3',
                      isPhone ? 'flex-col' : 'flex-row items-center',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          className="min-w-0 truncate text-sm font-medium text-foreground"
                          data-testid={`model-group-title-${group.id}`}
                        >
                          {title}
                        </span>
                        {group.enabled === false && (
                          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                            {t('admin.modelGroups.disabledBadge')}
                          </span>
                        )}
                        <span
                          className="shrink-0 rounded-md bg-primary/10 px-1.5 py-0.5 text-[0.625rem] text-primary"
                          data-testid={`model-group-strategy-badge-${group.id}`}
                        >
                          {strategyLabel(group.strategy)}
                        </span>
                        {restricted && (
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[0.625rem] text-muted-foreground"
                            data-testid={`model-group-restricted-${group.id}`}
                            title={t('admin.modelGroups.restrictedHint')}
                          >
                            <Icon name="shield-check" className="size-3" />
                            {t('admin.modelGroups.restricted')}
                          </span>
                        )}
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[0.6875rem] text-muted-foreground">
                        <span className="font-mono">{group.id}</span>
                        <span aria-hidden="true">·</span>
                        <span data-testid={`model-group-variants-count-${group.id}`}>
                          {t('admin.modelGroups.variantCount', { count: group.variants?.length ?? 0 })}
                        </span>
                        {/* Состав — подсказкой: список из 16 пар в строке не читается. */}
                        <span className="min-w-0 break-words" data-testid={`model-group-variants-${group.id}`}>
                          {(group.variants ?? [])
                            .map((variant) => `${variant.provider}/${variant.model}`)
                            .join(', ')}
                        </span>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      <Button
                        variant="outline"
                        onClick={() => void probe(group)}
                        aria-pressed={probing}
                        data-testid={`model-group-probe-${group.id}`}
                      >
                        <Icon name="play" className="size-3.5" />
                        {t('admin.modelGroups.probe')}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => openEdit(group)}
                        data-testid={`model-group-edit-${group.id}`}
                      >
                        <Icon name="edit-2" className="size-3.5" />
                        {t('admin.modelGroups.edit')}
                      </Button>
                      <Button
                        variant="ghost"
                        onClick={() => void remove(group)}
                        data-testid={`model-group-delete-${group.id}`}
                      >
                        <Icon name="delete-bin" className="size-3.5" />
                        {t('common.delete')}
                      </Button>
                    </div>

                    {/* Диагностика резолва — под строкой группы (на телефоне и на
                        десктопе одинаково: это отдельный блок, не колонка). */}
                    {probing && (
                      <div
                        className="w-full min-w-0 rounded-lg border border-border/60 bg-muted/40 p-3"
                        data-testid={`model-group-resolution-${group.id}`}
                        aria-busy={!resolution && !resolutionError ? true : undefined}
                        aria-live="polite"
                      >
                        {!resolution && !resolutionError && (
                          <p className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Icon name="loader-2" className="size-3.5 animate-spin" />
                            {t('admin.modelGroups.resolving')}
                          </p>
                        )}
                        {resolutionError?.id === group.id && (
                          <p
                            className="text-xs text-status-error min-w-0 break-words"
                            role="alert"
                            data-testid={`model-group-resolution-error-${group.id}`}
                          >
                            {resolutionError.message}
                          </p>
                        )}
                        {resolution?.id === group.id && (
                          <div className="flex min-w-0 flex-col gap-1.5">
                            <p
                              className={cn(
                                'text-xs font-medium min-w-0 break-words',
                                resolution.data.ok ? 'text-status-success' : 'text-status-error',
                              )}
                            >
                              {resolution.data.ok
                                ? t('admin.modelGroups.resolutionOk', {
                                    provider: resolution.data.variant?.provider ?? '—',
                                    model: resolution.data.variant?.model ?? '—',
                                  })
                                : t('admin.modelGroups.resolutionExhausted')}
                            </p>
                            {resolution.data.degraded && (
                              <p className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
                                {t('admin.modelGroups.resolutionDegraded')}
                              </p>
                            )}
                            {resolution.data.rejections.length > 0 && (
                              <ul className="flex min-w-0 flex-col gap-0.5 text-[0.6875rem]">
                                {resolution.data.rejections.map((rejection, index) => (
                                  <li
                                    key={`${rejection.code}-${rejection.provider ?? ''}-${rejection.model ?? ''}-${index}`}
                                    className="min-w-0 break-words text-muted-foreground"
                                    data-testid={`model-group-rejection-${group.id}-${index}`}
                                  >
                                    {rejection.provider && rejection.model && (
                                      <span className="font-mono text-foreground">{rejection.provider}/{rejection.model}</span>
                                    )}
                                    {rejection.provider && rejection.model ? ' — ' : ''}
                                    {rejectionLabel(rejection, t)}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
              {nextOffset !== null && (
                <div className="flex justify-center">
                  <Button
                    variant="outline"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                    aria-busy={loadingMore || undefined}
                    data-testid="model-groups-load-more"
                  >
                    {loadingMore && <Icon name="loader-2" className="size-3.5 animate-spin" />}
                    {t('admin.modelGroups.loadMore')}
                  </Button>
                </div>
              )}
            </div>
          </SettingsSection>
        )}
      </SettingsPanel>
    </TooltipProvider>
  )
}
