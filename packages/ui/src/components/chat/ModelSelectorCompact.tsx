/**
 * Компактный триггер выбора модели (`ModelSelector compact`).
 *
 * Вынесено из `ModelSelector`: у файла свой потолок размера
 * (`scripts/size-budget.json`, ADR-095). Узкие места — панель сессии, мобильная
 * шапка: короткий список (первые 10 моделей каталога) и маленький триггер.
 */
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useI18n } from '@/lib/i18n'
import { ProviderIcon } from '@/components/admin/ProviderIcon'
import { Icon } from '../icon/Icon'
import { modelHasDistinctDisplayName, modelTechnicalName, modelVisibleName } from '@/lib/modelLabel'
import { AgentModelTrigger } from './AgentModelTrigger'
import type { AgentModelView } from '@/lib/agentModel'
import type { ModelInfo, ProviderInfo } from '@/lib/api/synthApi'

export interface ModelSelectorCompactProps {
  /** Модели компактного списка (уже отфильтрованы и ограничены). */
  models: ModelInfo[]
  providers: ProviderInfo[]
  catalogLoading: boolean
  modelsError: string | null
  hasCatalog: boolean
  selectedProviderName: string
  selectedModelName: string
  /** Подпись триггера (имя балансира или видимое имя модели). */
  label: string
  agentModelView: AgentModelView | null
  agentProviderInfo: ProviderInfo | null
  onRequestCatalog: () => void
  onSelect: (model: ModelInfo) => void
}

export function ModelSelectorCompact({
  models,
  providers,
  catalogLoading,
  modelsError,
  hasCatalog,
  selectedProviderName,
  selectedModelName,
  label,
  agentModelView,
  agentProviderInfo,
  onRequestCatalog,
  onSelect,
}: ModelSelectorCompactProps) {
  const { t } = useI18n()
  /**
   * Компактный триггер (узкие места: панель сессии, мобильная шапка).
   * Модель агента авторитетна — показываем её и **не** даём открыть список;
   * иначе — имя балансира либо видимое имя модели сессии.
   */
  if (agentModelView) {
    return <AgentModelTrigger view={agentModelView} compact provider={agentProviderInfo} />
  }
  const currentProvider = providers.find((p) => p.name === selectedProviderName)
  return (
    <DropdownMenu.Root
      onOpenChange={(next) => {
        if (next) onRequestCatalog()
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button className="model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0">
          <ProviderIcon icon={currentProvider?.icon ?? ''} iconUrl={currentProvider?.icon_url} enabled={currentProvider?.enabled !== false} baseUrl={currentProvider?.url} size={14} className="text-muted-foreground shrink-0" />
          <span className="font-medium text-foreground text-xs truncate">
            {/* ADR-156: выбран балансир — в компактном триггере его имя. */}
            {label}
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
          {models.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">
              {catalogLoading
                ? t('chat.modelControls.loadingMore')
                : modelsError && !hasCatalog
                  ? modelsError
                  : t('chat.modelControls.noModelsFound')}
            </div>
          ) : models.map((m) => {
            const p = providers.find((pv) => pv.name === m.provider)
            return (
              <DropdownMenu.Item
                key={`${m.provider}:${m.name}`}
                onClick={() => onSelect(m)}
                className="text-xs flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer hover:bg-interactive-hover data-[highlighted]:bg-interactive-selection outline-none"
              >
                <ProviderIcon icon={p?.icon ?? ''} iconUrl={p?.icon_url} enabled={p?.enabled !== false} baseUrl={p?.url} size={14} className="text-muted-foreground shrink-0" />
                <span
                  className="font-medium truncate flex-1"
                  title={modelHasDistinctDisplayName(m) ? modelTechnicalName(m) : undefined}
                >
                  {modelVisibleName(m)}
                </span>
                {selectedModelName === m.name && (
                  <Icon name="check" className="size-3.5 text-primary shrink-0" />
                )}
              </DropdownMenu.Item>
            )
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
