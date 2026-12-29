/**
 * Строки списка выбора модели (`ModelSelector`) и типы его пунктов.
 *
 * Вынесено из `ModelSelector`: у файла свой потолок размера
 * (`scripts/size-budget.json`, ADR-095), а строки — самостоятельная забота.
 */
import { memo } from 'react'
import { useI18n } from '@/lib/i18n'
import { ProviderIcon } from '@/components/admin/ProviderIcon'
import { Icon } from '../icon/Icon'
import { modelHasDistinctDisplayName, modelTechnicalName, modelVisibleName } from '@/lib/modelLabel'
import type { ModelGroupDoc, ModelInfo, ProviderInfo } from '@/lib/api/synthApi'
import { modelGroupTitle } from '@/lib/api/synthApi'

export type DropdownItem =
  | { type: 'empty'; text: string; id: string }
  // ADR-156: балансир — **одна** строка вместо перечисления его вариантов.
  | { type: 'balancer'; group: ModelGroupDoc; isSelected: boolean; id: string }
  | { type: 'label'; text: string; icon: string; id: string; isProvider?: boolean; collapsed?: boolean; providerUrl?: string; providerIconUrl?: string; providerEnabled?: boolean }
  | { type: 'separator'; id: string }
  | { type: 'model'; model: ModelInfo; provider: ProviderInfo; isFavorite: boolean; id: string }
  // Управляемый режим: пункт «не задано» (сброс значения).
  | { type: 'clear'; text: string; isSelected: boolean; id: string }

/**
 * Состав балансира для подсказки: `provider/model, provider/model, …`.
 *
 * Показывается в `title` строки и в подсказке триггера: одна строка «Балансир»
 * без состава не отвечает на главный вопрос — какие пары за ней стоят.
 */
export function modelGroupComposition(group: Pick<ModelGroupDoc, 'variants'>): string {
  return (group.variants ?? [])
    .map((variant) => `${variant.provider}/${variant.model}`)
    .join(', ')
}

interface ModelRowProps {
  model: ModelInfo
  provider: ProviderInfo
  isSelected: boolean
  isFavorite: boolean
  onToggleFavorite: () => void
  onSelect: () => void
}

export const VirtualModelRow = memo(function VirtualModelRow({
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
      <ProviderIcon icon={provider.icon || ''} iconUrl={provider.icon_url} enabled={provider.enabled !== false} baseUrl={provider.url} size={14} className="text-muted-foreground shrink-0" />
      {/* Подпись — видимое имя (`displayName`), техническое — в подсказке строки. */}
      <span
        className="font-medium truncate flex-1"
        title={modelHasDistinctDisplayName(model) ? modelTechnicalName(model) : undefined}
      >
        {modelVisibleName(model)}
      </span>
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

interface BalancerRowProps {
  group: ModelGroupDoc
  isSelected: boolean
  onSelect: () => void
}

/**
 * Строка балансира в селекте модели (ADR-156).
 *
 * Одна строка на группу — варианты не перечисляются: их выбирает движок на
 * границе хода, а человеку важно только «какая это модель». Иконка — `git-branch`
 * (ветвление вариантов), метка «балансир» отличает группу от обычной модели,
 * `title` показывает **состав** (`provider/model, …`): без него непонятно, что
 * за парой стоит, пока админка закрыта.
 */
export const VirtualBalancerRow = memo(function VirtualBalancerRow({
  group,
  isSelected,
  onSelect,
}: BalancerRowProps) {
  const { t } = useI18n()
  const title = modelGroupTitle(group)
  const composition = modelGroupComposition(group)
  return (
    <div
      onClick={onSelect}
      data-testid={`balancer-row-${group.id}`}
      title={composition || undefined}
      className="text-xs group flex items-center gap-2 pl-4 pr-2 py-1.5 rounded-lg cursor-pointer hover:bg-interactive-hover outline-none"
    >
      <Icon name="git-branch" className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
      <span className="font-medium truncate flex-1">{title}</span>
      <span
        data-testid="balancer-badge"
        className="shrink-0 text-[0.625rem] uppercase tracking-wider text-muted-foreground"
      >
        {t('chat.modelControls.balancerBadge')}
      </span>
      {isSelected && <Icon name="check" className="h-3.5 w-3.5 text-primary shrink-0" />}
    </div>
  )
})
