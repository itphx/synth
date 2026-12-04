import { useCallback, useEffect, useRef, useState } from 'react'
import { synthApi, type ProviderInfo } from '@/lib/api/synthApi'
import { Icon } from '@/components/icon/Icon'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { SelectContent, SelectItem } from '@/components/ui/select'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Button } from '../ui/button'
import {
  SettingsActions,
  SettingsField,
  SettingsItem,
  SettingsPanel,
  SettingsSection,
  SelectField,
  TextField,
  ToggleField,
} from '../ui/settings'
import { ProviderIcon, describeProviderIcon, PROVIDER_RI_ICONS, PROVIDER_BRAND_NAMES } from './ProviderIcon'
import { CompatibilityFields } from './CompatibilityFields'
import { downscaleIconDataUrl, isOversizedIcon } from '@/lib/imageIcon'
import { CURRENCY_OPTIONS, currencySymbol } from '@/lib/currency'
import { useProvidersStore } from '@/stores/providersStore'
import {
  buildCompatibilityPayload,
  draftFromCompatibility,
  emptyCompatibilityDraft,
  isCompatibilitySaved,
  type CompatibilityDraft,
} from '@/lib/api/compatibility'

interface FetchIconResult {
  icon?: string | null
  error?: string
  source?: string
}

const IconPickerSection = ({ title, children }: { title: string; children: React.ReactNode }) => {
  const [open, setOpen] = useState(false)
  return (
    <div className="min-w-0">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <Icon name={open ? 'arrow-down-s' : 'arrow-right-s'} className="size-3" />
        {title}
      </button>
      {open && <div className="mt-1.5 min-w-0">{children}</div>}
    </div>
  )
}

export const ProvidersPanel = () => {
  const { t } = useI18n()
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [editName, setEditName] = useState('')
  const [form, setForm] = useState<{
    name: string;
    type: string;
    base_url: string;
    api_key: string;
    default_model: string;
    timeout: number;
    retries: number;
    num_ctx: string;
    enabled: boolean;
    icon: string;
    currency: string;
  }>({
    name: '', type: 'generic', base_url: '', api_key: '', default_model: '', timeout: 120,
    retries: 3, num_ctx: '', enabled: true, icon: '', currency: 'USD',
  })
  const [error, setError] = useState('')
  // Слой совместимости: черновик контролов + признак «у сущности уже сохранены
  // параметры» (нужен, чтобы отличить «ничего не отправлять» от `compatibility: null`).
  const [compatibility, setCompatibility] = useState<CompatibilityDraft>(emptyCompatibilityDraft)
  const [hadCompatibility, setHadCompatibility] = useState(false)
  const [fetchingIcon, setFetchingIcon] = useState(false)
  const [fetchedIcon, setFetchedIcon] = useState<FetchIconResult | null>(null)
  const [iconUncompressed, setIconUncompressed] = useState(false)
  const [testResult, setTestResult] = useState<{ id?: string; status?: string; error?: string; models?: string[] } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await synthApi.getProviders()
      const list = data.providers || []
      setProviders(list)
      // Синхронизируем общий стор: селекторы провайдеров обновляются без перезагрузки.
      useProvidersStore.getState().applyProviders(list)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  /**
   * Каталог провайдеров/моделей изменился на сервере (событие шины
   * `models.updated`): провайдер создан/изменён/удалён в другом клиенте.
   * Перечитываем список — но только на **изменение** счётчика: первый рендер
   * уже загружает его эффектом выше (без этого был бы двойной запрос),
   * а открытая форма с черновиком живёт в своём стейте и не сбрасывается.
   */
  const catalogRevision = useProvidersStore((s) => s.revision)
  const catalogRevisionRef = useRef(catalogRevision)
  useEffect(() => {
    if (catalogRevisionRef.current === catalogRevision) return
    catalogRevisionRef.current = catalogRevision
    void load()
  }, [catalogRevision, load])

  // Единая точка установки иконки в форме: значение и признак «сжать не удалось» всегда синхронны.
  const setIcon = (value: string) => {
    setForm((prev) => ({ ...prev, icon: value }))
    setIconUncompressed(isOversizedIcon(value))
  }

  const resetForm = (p?: ProviderInfo) => {
    if (p) {
      const heavy = isOversizedIcon(p.icon)
      setEditName(p.name)
      setForm({ name: p.name, type: p.type, base_url: p.url, api_key: '', default_model: p.model, timeout: p.timeout ?? 120, retries: p.retry?.maxAttempts ?? 3, num_ctx: p.num_ctx === undefined ? '' : String(p.num_ctx), enabled: p.enabled !== false, icon: p.icon || '', currency: p.currency || 'USD' })
      setCompatibility(draftFromCompatibility(p.compatibility))
      setHadCompatibility(isCompatibilitySaved(p.compatibility))
      setIconUncompressed(false)
      if (heavy && p.icon) {
        // Сжимаем тяжёлую иконку сразу в форме — обычное «Сохранить» мигрирует запись.
        // Флаг поднимем только если сжать не удалось (результат всё ещё тяжёлый).
        void downscaleIconDataUrl(p.icon).then(setIcon)
      }
    } else {
      setEditName('')
      setForm({ name: '', type: 'openai', base_url: '', api_key: '', default_model: '', timeout: 120, retries: 3, num_ctx: '', enabled: true, icon: '', currency: 'USD' })
      setCompatibility(emptyCompatibilityDraft())
      setHadCompatibility(false)
      setIconUncompressed(false)
    }
    setShowForm(true)
    setError('')
    setFetchedIcon(null)
  }

  const handleCreate = () => resetForm()
  const handleEdit = (p: ProviderInfo) => resetForm(p)

  const handleSave = async () => {
    if (!form.name.trim()) { setError(t('common.nameRequired')); return }
    try {
      const compatibilityPayload = buildCompatibilityPayload(compatibility, hadCompatibility)
      // Пакет «индивидуальные параметры провайдера»: timeout — целое 1..3600
      // (сек; пусто → не задано, API валидирует границы), num_ctx — только
      // когда задан (пусто = «не задано»), retry — только когда число попыток
      // отличается от дефолта 3 (создание без изменений не плодит запись;
      // при редактировании форма всегда показывает фактическое значение, так
      // что сохранение не затирает timeout и не сбрасывает retry).
      const timeout = Number(form.timeout)
      const numCtx = form.num_ctx === '' ? undefined : Number(form.num_ctx)
      const body: Record<string, unknown> = {
        name: form.name.trim(),
        type: form.type,
        base_url: form.base_url,
        api_key: form.api_key || undefined,
        default_model: form.default_model,
        ...(timeout !== undefined ? { timeout } : {}),
        ...(form.retries !== 3 ? { retry: { maxAttempts: form.retries } } : {}),
        ...(numCtx !== undefined ? { num_ctx: numCtx } : {}),
        enabled: form.enabled,
        icon: form.icon,
        currency: form.currency,
        // Поле отправляем только когда оно что-то значит: у новой сущности без
        // настроек — не отправляем вовсе, при полной очистке — явный `null`.
        ...(compatibilityPayload !== undefined ? { compatibility: compatibilityPayload } : {}),
      }
      await (editName ? synthApi.updateProvider(editName, body) : synthApi.createProvider(body))
      setShowForm(false)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.saveError'))
    }
  }

  const handleDelete = async (name: string) => {
    if (!(await confirm({ title: t('admin.providers.confirmDelete', { name }), variant: 'danger' }))) return
    try {
      await synthApi.deleteProvider(name)
      await load()
    } catch {
      // ignore
    }
  }

  const handleTest = async (name: string) => {
    setTestResult({ id: name, status: 'testing' })
    try {
      const data = await synthApi.testProvider(name)
      setTestResult(data)
    } catch (err) {
      setTestResult({ status: 'error', error: err instanceof Error ? err.message : t('common.error') })
    }
  }

  const handleFetchIcon = async () => {
    if (!form.base_url) return
    setFetchingIcon(true)
    setFetchedIcon(null)
    try {
      const data = await synthApi.fetchProviderIcon(form.base_url)
      // Сжимаем сразу — и превью, и применяемое значение будут уже лёгкими.
      const icon = data?.icon ? await downscaleIconDataUrl(data.icon) : data?.icon
      setFetchedIcon({ ...data, icon })
    } catch (err) {
      setFetchedIcon({ error: err instanceof Error ? err.message : t('common.error') })
    } finally {
      setFetchingIcon(false)
    }
  }

  const applyFetchedIcon = async () => {
    if (fetchedIcon?.icon) {
      const icon = await downscaleIconDataUrl(fetchedIcon.icon)
      setIcon(icon)
      setFetchedIcon(null)
    }
  }

  const resetIcon = () => {
    setIcon('')
    setFetchedIcon(null)
  }

  // Человекочитаемая подпись иконки: сырое значение (особенно data-URL на десятки КБ)
  // в форме не показываем, полное — только в title там, где это осмысленно.
  const iconInfo = describeProviderIcon(form.icon)
  let iconLabel = form.icon
  let iconTitle: string | undefined
  if (iconInfo.kind === 'none') {
    iconLabel = t('admin.providers.notSelected')
  } else if (iconInfo.kind === 'image') {
    iconLabel = t('admin.providers.iconImage')
    iconTitle = iconInfo.value
  } else if (iconInfo.kind === 'url') {
    iconLabel = iconInfo.value
    iconTitle = form.icon
  } else if (iconInfo.kind === 'unknown') {
    iconLabel = `${iconInfo.value.slice(0, 40)}${iconInfo.value.length > 40 ? '…' : ''}`
    iconTitle = form.icon
  }

  // Провайдер по умолчанию отключён: новые сессии не смогут использовать его
  // модель — предупреждаем администратора вверху панели.
  const defaultDisabledProvider =
    providers.find((p) => p.is_default === true && p.enabled === false) ?? null

  return (
    <TooltipProvider>
      <SettingsPanel
        title={t('admin.providers.title')}
      meta={t('admin.providers.count', { count: providers.length })}
      actions={
        <Button onClick={handleCreate}>
          <Icon name="add" className="size-3.5" />{t('admin.providers.add')}
        </Button>
      }
    >
      {defaultDisabledProvider && (
        <div
          data-testid="providers-default-disabled-warning"
          className="flex items-start gap-2 rounded-lg border border-status-notice/40 bg-status-notice/10 px-3 py-2 text-xs text-foreground"
        >
          <Icon name="error-warning" className="mt-0.5 size-3.5 shrink-0 text-status-notice" />
          <span>
            {t('admin.providers.defaultDisabledWarning', { provider: defaultDisabledProvider.name })}
          </span>
        </div>
      )}

      {showForm && (
        <SettingsSection
          id="providers-form"
          title={editName ? t('admin.providers.edit') : t('admin.providers.new')}
          tooltip={t('settings.help.providers.section.providers-form')}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <TextField
              label={t('admin.providers.name')}
              tooltip={t('settings.help.providers.name')}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              disabled={!!editName}
            />
            <SelectField
              label={t('admin.providers.type')}
              tooltip={t('settings.help.providers.type')}
              value={form.type}
              onValueChange={(value) => setForm({ ...form, type: value })}
              ariaLabel={t('admin.providers.type')}
            >
              <SelectContent>
                <SelectItem value="openai">OpenAI</SelectItem>
                <SelectItem value="anthropic">Anthropic</SelectItem>
                <SelectItem value="ollama">Ollama</SelectItem>
                <SelectItem value="decision">Decision (RouterAI)</SelectItem>
                <SelectItem value="systemone">System One (Ollama)</SelectItem>
              </SelectContent>
            </SelectField>
            <div className="sm:col-span-2">
              <TextField
                label={t('admin.providers.url')}
                tooltip={t('settings.help.providers.url')}
                value={form.base_url}
                onChange={(e) => setForm({ ...form, base_url: e.target.value })}
                placeholder="https://api.example.com/v1"
              />
            </div>
            <TextField
              id="admin-provider-api-key"
              name="providerApiKey"
              label={t('admin.providers.apiKey')}
              tooltip={t('settings.help.providers.apiKey')}
              type="password"
              value={form.api_key}
              onChange={(e) => setForm({ ...form, api_key: e.target.value })}
              placeholder={editName ? t('admin.providers.notChange') : 'sk-...'}
              autoComplete="off"
              data-1p-ignore=""
              data-lpignore="true"
              data-bwignore=""
              data-form-type="other"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
            />
            <TextField
              label={t('admin.providers.defaultModel')}
              tooltip={t('admin.providers.defaultModelHint')}
              value={form.default_model}
              onChange={(e) => setForm({ ...form, default_model: e.target.value })}
            />
            <TextField
              label={t('admin.providers.timeout')}
              tooltip={t('settings.help.providers.timeout')}
              type="number"
              min={1}
              max={3600}
              step={1}
              value={form.timeout}
              onChange={(e) => setForm({ ...form, timeout: Number(e.target.value) || 0 })}
            />
            <SelectField
              label={t('admin.providers.retries')}
              tooltip={t('settings.help.providers.retries')}
              value={String(form.retries)}
              onValueChange={(value) => setForm({ ...form, retries: Number(value) })}
              ariaLabel={t('admin.providers.retries')}
            >
              <SelectContent>
                {Array.from({ length: 11 }, (_, i) => (
                  <SelectItem key={i} value={String(i)}>{i === 3 ? `${i} (${t('admin.providers.retriesDefault')})` : i}</SelectItem>
                ))}
              </SelectContent>
            </SelectField>
            <TextField
              label={t('admin.providers.numCtx')}
              tooltip={t('settings.help.providers.numCtx')}
              type="number"
              min={1}
              step={1}
              value={form.num_ctx}
              onChange={(e) => setForm({ ...form, num_ctx: e.target.value })}
              placeholder={t('admin.providers.numCtxPlaceholder')}
            />
            <SelectField
              label={t('admin.providers.currency')}
              tooltip={t('settings.help.providers.currency')}
              value={form.currency}
              onValueChange={(value) => setForm({ ...form, currency: value })}
              ariaLabel={t('admin.providers.currency')}
            >
              <SelectContent>
                {CURRENCY_OPTIONS.map((currency) => (
                  <SelectItem key={currency} value={currency}>
                    {currencySymbol(currency)} — {t(`admin.providers.currency.${currency}`)}
                    {currency === 'USD' ? ` (${t('admin.providers.currencyDefault')})` : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </SelectField>
          </div>

          <ToggleField
            label={t('admin.providers.enabled')}
            tooltip={t('settings.help.providers.enabled')}
            enabled={form.enabled}
            onToggle={() => setForm({ ...form, enabled: !form.enabled })}
          />

          <CompatibilityFields
            key={editName || 'new'}
            draft={compatibility}
            onChange={setCompatibility}
            saved={hadCompatibility}
          />

          {/* Иконка */}
          <SettingsField label={t('admin.providers.icon')} tooltip={t('settings.help.providers.icon')}>
            <div className="border-t border-border pt-3 space-y-2 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <ProviderIcon icon={form.icon} baseUrl={form.base_url} size={20} />
                  <span className="text-xs text-muted-foreground min-w-0 truncate" title={iconTitle}>{iconLabel}</span>
                  {iconUncompressed && (
                    <span className="text-xs text-status-info">{t('admin.providers.iconUncompressed')}</span>
                  )}
                </div>
                {form.icon && (
                  <Button
                    variant="ghost"
                    onClick={resetIcon}
                    className="text-muted-foreground hover:bg-status-error/10 hover:text-status-error"
                  >
                    {t('admin.providers.reset')}
                  </Button>
                )}
              </div>

              <IconPickerSection title={t('admin.providers.autoDetectFavicon')}>
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Button
                    onClick={handleFetchIcon}
                    disabled={fetchingIcon || !form.base_url}
                  >
                    {fetchingIcon ? t('admin.providers.searchIcon') : t('admin.providers.detect')}
                  </Button>
                  {fetchedIcon?.icon && (
                    <>
                      <img src={fetchedIcon.icon} width={20} height={20} className="rounded" alt="" />
                      <span className="text-xs text-status-success">{t('admin.providers.found')}</span>
                      <button onClick={applyFetchedIcon} className="h-[var(--control-height)] px-2 rounded text-xs inline-flex items-center bg-status-success/10 text-status-success hover:bg-status-success/20">
                        {t('admin.providers.use')}
                      </button>
                    </>
                  )}
                  {fetchedIcon?.error && (
                    <span className="text-xs text-status-error min-w-0 break-words">{fetchedIcon.error}</span>
                  )}
                </div>
              </IconPickerSection>

              <IconPickerSection title="Remixicon">
                <div className="flex flex-wrap gap-1">
                  {PROVIDER_RI_ICONS.map((riName) => (
                    <button
                      key={riName}
                      onClick={() => setIcon(`ri:${riName}`)}
                      title={riName}
                      className={cn(
                        'size-[var(--control-height)] inline-flex items-center justify-center p-1.5 rounded-md border',
                        form.icon === `ri:${riName}`
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-surface-inset hover:bg-interactive-hover',
                      )}
                    >
                      <Icon name={riName} className="size-4" />
                    </button>
                  ))}
                </div>
              </IconPickerSection>

              <IconPickerSection title={t('admin.providers.brand')}>
                <div className="flex flex-wrap gap-1">
                  {PROVIDER_BRAND_NAMES.map((brand) => (
                    <button
                      key={brand}
                      onClick={() => setIcon(`brand:${brand}`)}
                      title={brand}
                      className={cn(
                        'size-[var(--control-height)] inline-flex items-center justify-center p-1.5 rounded-md border',
                        form.icon === `brand:${brand}`
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-surface-inset hover:bg-interactive-hover',
                      )}
                    >
                      <img src={`/assets/providers/${brand}.svg`} width={16} height={16} alt={brand} />
                    </button>
                  ))}
                </div>
              </IconPickerSection>
            </div>
          </SettingsField>

          {error && <p className="text-xs text-status-error min-w-0 break-words">{error}</p>}
          <SettingsActions
            onSave={handleSave}
            onCancel={() => setShowForm(false)}
            saveLabel={t('admin.providers.save')}
            cancelLabel={t('admin.providers.cancel')}
            saveTestId="provider-save"
            cancelTestId="provider-cancel"
          />
        </SettingsSection>
      )}

      {testResult && (
        <div className={cn(
          'rounded-lg border p-4 text-sm min-w-0 break-words',
          testResult.status === 'testing' ? 'bg-status-info/10 border-status-info/30 text-status-info' :
          testResult.status === 'ok' ? 'bg-status-success/10 border-status-success/30 text-status-success' :
          testResult.status === 'disabled' ? 'bg-muted border-border text-muted-foreground' :
          'bg-status-error/10 border-status-error/30 text-status-error'
        )}>
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="font-medium min-w-0 break-words">{testResult.id}</span>
            <button onClick={() => setTestResult(null)} className="size-[var(--control-height)] inline-flex items-center justify-center shrink-0 text-current opacity-50 hover:opacity-100" aria-label={t('common.close')}><Icon name="close" className="size-4" /></button>
          </div>
          {testResult.status === 'testing' && <p className="mt-1">{t('admin.providers.testing')}</p>}
          {testResult.status === 'ok' && (
            <div className="mt-1">
              <p>{t('admin.providers.connectedSuccess')}</p>
              {testResult.models && (() => {
                const modelsPart = testResult.models.slice(0, 10).join(', ') + (testResult.models.length > 10 ? t('admin.providers.moreModels', { count: testResult.models.length - 10 }) : '')
                return <p className="text-xs mt-1 min-w-0 break-words">{t('admin.providers.modelsList', { list: modelsPart })}</p>
              })()}
            </div>
          )}
          {testResult.status === 'disabled' && <p className="mt-1">{t('admin.providers.providerDisabled')}</p>}
          {testResult.status === 'error' && <p className="mt-1 min-w-0 break-words">{testResult.error}</p>}
        </div>
      )}

      {loading ? (
        <div className="space-y-2">{[1,2].map(i => <div key={i} className="bg-background rounded-lg border p-4 animate-pulse"><div className="h-4 bg-muted rounded w-48" /></div>)}</div>
      ) : providers.length === 0 ? (
        <SettingsSection>
          <p className="py-4 text-center text-muted-foreground">{t('admin.providers.noProviders')}</p>
        </SettingsSection>
      ) : (
        <SettingsSection id="providers-list">
          {providers.map((p) => (
            <SettingsItem key={p.name} className={cn(p.enabled === false && 'opacity-50')}>
              <div className="flex flex-wrap items-center justify-between gap-3 min-w-0">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <ProviderIcon icon={p.icon} baseUrl={p.url} size={22} title={p.name} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="font-medium text-sm min-w-0 break-words">{p.name}</span>
                      <span className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-secondary text-secondary-foreground">{p.type}</span>
                      {p.enabled === false && (
                        <span className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-secondary text-muted-foreground">{t('admin.providers.off')}</span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1 truncate max-w-md">{p.url}</p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1 shrink-0">
                  <Button variant="ghost" onClick={() => handleTest(p.name)}>{t('admin.providers.test')}</Button>
                  <Button variant="ghost" onClick={() => handleEdit(p)} className="size-[var(--control-height)] p-0" aria-label={t('admin.providers.edit')}><Icon name="edit-2" className="size-3.5" /></Button>
                  <Button
                    variant="ghost"
                    onClick={() => handleDelete(p.name)}
                    className="size-[var(--control-height)] p-0 hover:bg-status-error/10 hover:text-status-error"
                    aria-label={t('common.delete')}
                  >
                    <Icon name="delete-bin" className="size-3.5" />
                  </Button>
                </div>
              </div>
            </SettingsItem>
          ))}
        </SettingsSection>
      )}
    </SettingsPanel>
    </TooltipProvider>
  )
}
